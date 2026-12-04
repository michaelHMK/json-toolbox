import { appendJsonPath } from './json-path.js';
import { stringifyJsonData } from './json.js';
import { errorLocationAtPosition } from './parse-error.js';
import { canUseBlockScalar, classifyYamlRange, emitBlockScalar, emitYaml, formatSingleLineString, quoteDoubleString } from './yaml-emit.js';

export const PROPERTIES_MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_LENGTH = 0x1fffffe8;
const UTF16_DECODE_CHUNK = 16 * 1024 * 1024;
const UTF16_ENCODING = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 'utf-16le' : 'utf-16be';
const CHUNK_FLUSH_SIZE = 65536;
const MAX_ARRAY_INDEX = 10000;
const MAX_PATH_DEPTH = 1000;
const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;
const UNSET_SLOT = Symbol('unset');

function maxTypedOutputLength(wide) {
  return wide ? Math.min(MAX_OUTPUT_LENGTH, 0x0ffffff4) : MAX_OUTPUT_LENGTH;
}

function decodeTypedOutput(output, used, wide) {
  const view = output.subarray(0, used);
  const decoder = new TextDecoder(wide ? UTF16_ENCODING : 'utf-8');
  if (!wide || used <= UTF16_DECODE_CHUNK) return decoder.decode(view);
  let result = '';
  for (let offset = 0; offset < used; offset += UTF16_DECODE_CHUNK) {
    const end = Math.min(used, offset + UTF16_DECODE_CHUNK);
    result += decoder.decode(view.subarray(offset, end), { stream: end < used });
  }
  return result;
}

function exceedsUtf8Bytes(str, maxBytes) {
  if (str.length > maxBytes) return true;
  if (str.length <= Math.floor(maxBytes / 3)) return false;
  if (!/[^\x00-\x7f]/.test(str)) return false;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

function propertiesError(text, position, code, message) {
  const safePos = typeof position === 'number'
    ? Math.max(0, Math.min(position, text.length))
    : 0;
  const loc = errorLocationAtPosition(text, safePos);
  const error = new SyntaxError(message);
  error.code = code;
  error.position = loc.position;
  error.line = loc.line;
  error.column = loc.column;
  return error;
}

function isInlineWs(code) {
  return code === 0x20 || code === 0x09 || code === 0x0c;
}

function isLineBreak(code) {
  return code === 0x0a || code === 0x0d;
}

function hexValue(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function setOwnProperty(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function parsePlainArrayIndex(text, start, end) {
  const len = end - start;
  if (len === 0) return -1;
  const first = text.charCodeAt(start);
  if (first < 48 || first > 57) return -1;
  if (len === 1) return first - 48;
  if (first === 48) return -1;
  let value = first - 48;
  for (let i = start + 1; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return -1;
    if (value <= MAX_ARRAY_INDEX) value = value * 10 + (code - 48);
  }
  return value;
}

function parsePlainKeySegments(text, keyStartPos, keyEnd, segTypes, segValues, startSegCount = 0, segDotAfter = null) {
  if (keyStartPos >= keyEnd) {
    throw propertiesError(text, keyStartPos, 'INVALID_PROPERTIES', 'Missing property key');
  }

  let segCount = startSegCount;
  let segStart = keyStartPos;
  let afterBracket = false;
  let trailingDot = false;

  for (let k = keyStartPos; k < keyEnd; k++) {
    const code = text.charCodeAt(k);
    if (code === 46) { // '.'
      if (k > segStart) {
        segTypes[segCount] = 0;
        segValues[segCount] = text.slice(segStart, k);
        if (segDotAfter) segDotAfter[segCount] = k + 1;
        segCount++;
        afterBracket = false;
        trailingDot = true;
      } else if (afterBracket) {
        if (segDotAfter && segCount > startSegCount) segDotAfter[segCount - 1] = k + 1;
        afterBracket = false;
        trailingDot = true;
      } else {
        segTypes[segCount] = 0;
        segValues[segCount] = '';
        if (segDotAfter) segDotAfter[segCount] = k + 1;
        segCount++;
        trailingDot = true;
      }
      segStart = k + 1;
      continue;
    }

    if (code === 91) { // '['
      if (k > segStart) {
        segTypes[segCount] = 0;
        segValues[segCount] = text.slice(segStart, k);
        if (segDotAfter) segDotAfter[segCount] = 0;
        segCount++;
      }
      afterBracket = false;
      trailingDot = false;
      const openPos = k;
      const closePos = text.indexOf(']', k + 1);
      if (closePos === -1 || closePos >= keyEnd) {
        throw propertiesError(text, openPos, 'INVALID_PROPERTIES', 'Unclosed "[" in property key');
      }
      const index = parsePlainArrayIndex(text, k + 1, closePos);
      if (index >= 0) {
        if (index > MAX_ARRAY_INDEX) {
          const rawIndex = text.slice(k + 1, closePos);
          throw propertiesError(
            text,
            openPos,
            'PROPERTIES_ARRAY_INDEX_LIMIT',
            `Array index ${rawIndex} exceeds the supported limit (${MAX_ARRAY_INDEX})`,
          );
        }
        segTypes[segCount] = 1;
        segValues[segCount] = index;
        if (segDotAfter) segDotAfter[segCount] = 0;
        segCount++;
      } else {
        segTypes[segCount] = 0;
        segValues[segCount] = text.slice(k + 1, closePos);
        if (segDotAfter) segDotAfter[segCount] = 0;
        segCount++;
      }
      afterBracket = true;
      const next = closePos + 1;
      if (next < keyEnd) {
        const nextCode = text.charCodeAt(next);
        if (nextCode !== 46 && nextCode !== 91) {
          throw propertiesError(
            text,
            next,
            'INVALID_PROPERTIES',
            'Expected "." or "[" after "]" in property key',
          );
        }
      }
      k = closePos;
      segStart = next;
      continue;
    }

    if (code === 93) { // ']'
      throw propertiesError(text, k, 'INVALID_PROPERTIES', 'Unexpected "]" in property key');
    }

    trailingDot = false;
  }

  if (keyEnd > segStart) {
    segTypes[segCount] = 0;
    segValues[segCount] = text.slice(segStart, keyEnd);
    if (segDotAfter) segDotAfter[segCount] = 0;
    segCount++;
  } else if (trailingDot) {
    segTypes[segCount] = 0;
    segValues[segCount] = '';
    if (segDotAfter) segDotAfter[segCount] = 0;
    segCount++;
  }

  if (segCount > MAX_PATH_DEPTH) {
    throw propertiesError(
      text,
      keyStartPos,
      'INVALID_PROPERTIES',
      `Property key nesting depth exceeds the supported limit (${MAX_PATH_DEPTH})`,
    );
  }

  return segCount;
}

function parseEscapedKeySegments(chars, escs, positions, keyStartPos, text, segTypes, segValues) {
  const len = chars.length;
  if (len === 0) {
    throw propertiesError(text, keyStartPos, 'INVALID_PROPERTIES', 'Missing property key');
  }

  let segCount = 0;
  let buf = '';
  let hasBuf = false;
  let afterBracket = false;
  let trailingDot = false;

  for (let k = 0; k < len; k++) {
    const ch = chars[k];
    const esc = escs[k];

    if (!esc && ch === '.') {
      if (hasBuf) {
        segTypes[segCount] = 0;
        segValues[segCount++] = buf;
        buf = '';
        hasBuf = false;
        afterBracket = false;
        trailingDot = true;
      } else if (afterBracket) {
        afterBracket = false;
        trailingDot = true;
      } else {
        segTypes[segCount] = 0;
        segValues[segCount++] = '';
        trailingDot = true;
      }
      continue;
    }

    if (!esc && ch === '[') {
      if (hasBuf) {
        segTypes[segCount] = 0;
        segValues[segCount++] = buf;
        buf = '';
        hasBuf = false;
      }
      afterBracket = false;
      trailingDot = false;
      const openPos = positions[k];
      let inner = '';
      let innerHasEsc = false;
      let closed = false;
      k++;
      while (k < len) {
        if (!escs[k] && chars[k] === ']') {
          closed = true;
          break;
        }
        if (escs[k]) innerHasEsc = true;
        inner += chars[k];
        k++;
      }
      if (!closed) {
        throw propertiesError(text, openPos, 'INVALID_PROPERTIES', 'Unclosed "[" in property key');
      }
      if (!innerHasEsc && ARRAY_INDEX_RE.test(inner)) {
        const index = Number(inner);
        if (index > MAX_ARRAY_INDEX) {
          throw propertiesError(
            text,
            openPos,
            'PROPERTIES_ARRAY_INDEX_LIMIT',
            `Array index ${index} exceeds the supported limit (${MAX_ARRAY_INDEX})`,
          );
        }
        segTypes[segCount] = 1;
        segValues[segCount++] = index;
      } else {
        segTypes[segCount] = 0;
        segValues[segCount++] = inner;
      }
      afterBracket = true;
      if (k + 1 < len && (escs[k + 1] || (chars[k + 1] !== '.' && chars[k + 1] !== '['))) {
        throw propertiesError(
          text,
          positions[k + 1],
          'INVALID_PROPERTIES',
          'Expected "." or "[" after "]" in property key',
        );
      }
      continue;
    }

    if (!esc && ch === ']') {
      throw propertiesError(text, positions[k], 'INVALID_PROPERTIES', 'Unexpected "]" in property key');
    }

    buf += ch;
    hasBuf = true;
    trailingDot = false;
  }

  if (hasBuf) {
    segTypes[segCount] = 0;
    segValues[segCount++] = buf;
  } else if (trailingDot) {
    segTypes[segCount] = 0;
    segValues[segCount++] = '';
  }

  if (segCount > MAX_PATH_DEPTH) {
    throw propertiesError(
      text,
      keyStartPos,
      'INVALID_PROPERTIES',
      `Property key nesting depth exceeds the supported limit (${MAX_PATH_DEPTH})`,
    );
  }

  return segCount;
}

function buildSegmentPath(segValues, count) {
  let path = '';
  for (let s = 0; s < count; s++) {
    path = appendJsonPath(path, segValues[s]);
  }
  return path;
}

function isContainer(value) {
  return value !== null && typeof value === 'object';
}

function regionMatches(text, aStart, bStart, len) {
  for (let k = 0; k < len; k++) {
    if (text.charCodeAt(aStart + k) !== text.charCodeAt(bStart + k)) return false;
  }
  return true;
}

function recordContainerLiteral(literalContainers, containerList, container, key, literal) {
  let map = literalContainers.get(container);
  if (!map) {
    map = new Map();
    literalContainers.set(container, map);
    containerList.push(container);
  }
  map.set(key, literal);
}

function assignSegments(
  rootRef,
  segTypes,
  segValues,
  segCount,
  startSeg,
  startContainer,
  value,
  numberLiteral,
  numberLiterals,
  literalContainers,
  literalContainerList,
  sparseArrays,
  text,
  keyStartPos,
  outContainers,
) {
  let current = startContainer;
  if (startSeg === 0) {
    const firstIsIndex = segTypes[0] === 1;
    if (rootRef.data === null) {
      rootRef.data = firstIsIndex ? [] : {};
    } else if (Array.isArray(rootRef.data) !== firstIsIndex) {
      throw propertiesError(
        text,
        keyStartPos,
        'PROPERTIES_CONFLICT',
        'Conflicting root container: cannot mix array indices and object keys at root',
      );
    }
    current = rootRef.data;
  }

  const lastIdx = segCount - 1;

  for (let s = startSeg; s < segCount; s++) {
    const isIndex = segTypes[s] === 1;
    const segValue = segValues[s];
    const isLast = s === lastIdx;

    if (isIndex) {
      if (!Array.isArray(current)) {
        throw propertiesError(
          text,
          keyStartPos,
          'PROPERTIES_CONFLICT',
          `Conflicting key path at "${buildSegmentPath(segValues, s + 1)}": expected array`,
        );
      }
      if (current.length <= segValue) {
        if (segValue > current.length) sparseArrays.add(current);
        while (current.length <= segValue) current.push(UNSET_SLOT);
      }
      const existing = current[segValue];
      if (isLast) {
        if (isContainer(existing)) {
          throw propertiesError(
            text,
            keyStartPos,
            'PROPERTIES_CONFLICT',
            `Conflicting key path at "${buildSegmentPath(segValues, segCount)}": cannot overwrite container with scalar`,
          );
        }
        current[segValue] = value;
        if (literalContainers) {
          if (numberLiteral !== null) {
            recordContainerLiteral(literalContainers, literalContainerList, current, segValue, numberLiteral);
            rootRef.hasNumberLiterals = true;
          } else if (rootRef.hasNumberLiterals && existing !== UNSET_SLOT) {
            literalContainers.get(current)?.delete(segValue);
          }
        } else if (numberLiteral !== null) {
          numberLiterals[buildSegmentPath(segValues, segCount)] = numberLiteral;
          rootRef.hasNumberLiterals = true;
        } else if (rootRef.hasNumberLiterals && existing !== UNSET_SLOT) {
          delete numberLiterals[buildSegmentPath(segValues, segCount)];
        }
      } else {
        const nextIsIndex = segTypes[s + 1] === 1;
        if (existing === UNSET_SLOT) {
          const created = nextIsIndex ? [] : {};
          current[segValue] = created;
          current = created;
        } else if (!isContainer(existing) || Array.isArray(existing) !== nextIsIndex) {
          throw propertiesError(
            text,
            keyStartPos,
            'PROPERTIES_CONFLICT',
            `Conflicting key path at "${buildSegmentPath(segValues, s + 1)}"`,
          );
        } else {
          current = existing;
        }
        if (outContainers) outContainers[s] = current;
      }
    } else {
      if (Array.isArray(current)) {
        throw propertiesError(
          text,
          keyStartPos,
          'PROPERTIES_CONFLICT',
          `Conflicting key path at "${buildSegmentPath(segValues, s + 1)}": expected object`,
        );
      }
      const hasOwn = Object.hasOwn(current, segValue);
      const existing = hasOwn ? current[segValue] : undefined;
      if (isLast) {
        if (hasOwn && isContainer(existing)) {
          throw propertiesError(
            text,
            keyStartPos,
            'PROPERTIES_CONFLICT',
            `Conflicting key path at "${buildSegmentPath(segValues, segCount)}": cannot overwrite container with scalar`,
          );
        }
        setOwnProperty(current, segValue, value);
        if (literalContainers) {
          if (numberLiteral !== null) {
            recordContainerLiteral(literalContainers, literalContainerList, current, segValue, numberLiteral);
            rootRef.hasNumberLiterals = true;
          } else if (rootRef.hasNumberLiterals && hasOwn) {
            literalContainers.get(current)?.delete(segValue);
          }
        } else if (numberLiteral !== null) {
          numberLiterals[buildSegmentPath(segValues, segCount)] = numberLiteral;
          rootRef.hasNumberLiterals = true;
        } else if (rootRef.hasNumberLiterals && hasOwn) {
          delete numberLiterals[buildSegmentPath(segValues, segCount)];
        }
      } else {
        const nextIsIndex = segTypes[s + 1] === 1;
        if (!hasOwn) {
          const created = nextIsIndex ? [] : {};
          setOwnProperty(current, segValue, created);
          current = created;
        } else if (!isContainer(existing) || Array.isArray(existing) !== nextIsIndex) {
          throw propertiesError(
            text,
            keyStartPos,
            'PROPERTIES_CONFLICT',
            `Conflicting key path at "${buildSegmentPath(segValues, s + 1)}"`,
          );
        } else {
          current = existing;
        }
        if (outContainers) outContainers[s] = current;
      }
    }
  }
}

function parseJsonNumberFast(raw, out) {
  const len = raw.length;
  let i = 0;
  let neg = false;
  if (raw.charCodeAt(0) === 45) {
    neg = true;
    i = 1;
    if (i >= len) return false;
  }
  const c0 = raw.charCodeAt(i);
  if (c0 === 48) {
    i++;
    if (i < len) {
      const next = raw.charCodeAt(i);
      if (next >= 48 && next <= 57) return false; // leading zero -> string
    }
  } else if (c0 >= 49 && c0 <= 57) {
    i++;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  } else {
    return false;
  }

  let hasDot = false;
  if (i < len && raw.charCodeAt(i) === 46) {
    hasDot = true;
    i++;
    if (i >= len) return false;
    const f0 = raw.charCodeAt(i);
    if (f0 < 48 || f0 > 57) return false;
    i++;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  }

  let hasExp = false;
  if (i < len) {
    const e = raw.charCodeAt(i);
    if (e === 101 || e === 69) {
      hasExp = true;
      i++;
      if (i < len && (raw.charCodeAt(i) === 43 || raw.charCodeAt(i) === 45)) i++;
      if (i >= len) return false;
      const e0 = raw.charCodeAt(i);
      if (e0 < 48 || e0 > 57) return false;
      i++;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  if (i !== len) return false;

  const num = Number(raw);
  out.value = num;
  if (!hasDot && !hasExp && len <= 15 && !(neg && num === 0)) {
    out.literal = null;
  } else {
    out.literal = (!Number.isFinite(num) || raw !== String(num)) ? raw : null;
  }
  return true;
}

function parsePropertiesInternal(text, { inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES, trackContainerLiterals = false } = {}) {
  if (typeof text === 'string' && exceedsUtf8Bytes(text, maxInputBytes)) {
    throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
  }

  const len = text.length;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let nextBackslash = text.indexOf('\\', i);
  let nextCR = text.indexOf('\r', i);
  let nextLF = text.indexOf('\n', i);

  function skipLineBreak() {
    if (i < len && text.charCodeAt(i) === 0x0d) {
      i++;
      if (i < len && text.charCodeAt(i) === 0x0a) i++;
      return true;
    }
    if (i < len && text.charCodeAt(i) === 0x0a) {
      i++;
      return true;
    }
    return false;
  }

  function skipContinuationIfPresent() {
    if (i >= len || text.charCodeAt(i) !== 92) return false;
    if (i + 1 >= len || !isLineBreak(text.charCodeAt(i + 1))) return false;
    i++; // consume backslash
    skipLineBreak();
    while (i < len && isInlineWs(text.charCodeAt(i))) i++;
    return true;
  }

  function decodeEscape() {
    const slashPos = i;
    i++; // consume backslash
    if (i >= len) return null; // trailing lone backslash at EOF
    const code = text.charCodeAt(i);
    if (isLineBreak(code)) {
      skipLineBreak();
      while (i < len && isInlineWs(text.charCodeAt(i))) i++;
      return { continuation: true };
    }
    i++;
    if (code === 116) return { ch: '\t', pos: slashPos };
    if (code === 110) return { ch: '\n', pos: slashPos };
    if (code === 114) return { ch: '\r', pos: slashPos };
    if (code === 102) return { ch: '\f', pos: slashPos };
    if (code === 117) {
      if (i + 4 > len) {
        throw propertiesError(text, slashPos, 'INVALID_PROPERTIES', 'Incomplete \\uXXXX escape sequence');
      }
      let value = 0;
      for (let d = 0; d < 4; d++) {
        const hv = hexValue(text.charCodeAt(i + d));
        if (hv < 0) {
          throw propertiesError(text, slashPos, 'INVALID_PROPERTIES', 'Invalid \\uXXXX escape sequence');
        }
        value = (value << 4) | hv;
      }
      i += 4;
      return { ch: String.fromCharCode(value), pos: slashPos };
    }
    return { ch: String.fromCharCode(code), pos: slashPos };
  }

  const rootRef = { data: null, hasNumberLiterals: false };
  const numberLiterals = trackContainerLiterals ? null : Object.create(null);
  const literalContainers = trackContainerLiterals ? new WeakMap() : null;
  const literalContainerList = trackContainerLiterals ? [] : null;
  const sparseArrays = new Set();
  const segTypes = [];
  const segValues = [];
  const segDotAfter = [];
  const segContainers = [];
  const numOut = { value: 0, literal: null };

  // Ancestor prefix cache for consecutive plain lines sharing leading key segments (dot-terminated).
  let prevKeyStart = 0;
  let cacheCount = 0;
  const cacheCutLen = [];
  const cacheSegDepth = [];
  const cacheContainer = [];

  while (i < len) {
    // Skip leading whitespace on physical line.
    while (i < len && isInlineWs(text.charCodeAt(i))) i++;
    if (i >= len) break;
    if (skipLineBreak()) continue;

    // Comment lines starting with # or ! ignore trailing backslashes per Java Properties spec.
    const first = text.charCodeAt(i);
    if (first === 35 || first === 33) {
      if (nextCR !== -1 && nextCR < i) nextCR = text.indexOf('\r', i);
      if (nextLF !== -1 && nextLF < i) nextLF = text.indexOf('\n', i);
      if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
        i = nextCR + 1 === nextLF ? nextLF + 1 : nextCR + 1;
      } else if (nextLF !== -1) {
        i = nextLF + 1;
      } else {
        i = len;
        break;
      }
      continue;
    }

    if (nextBackslash !== -1 && nextBackslash < i) {
      nextBackslash = text.indexOf('\\', i);
    }
    if (nextCR !== -1 && nextCR < i) {
      nextCR = text.indexOf('\r', i);
    }
    if (nextLF !== -1 && nextLF < i) {
      nextLF = text.indexOf('\n', i);
    }
    let contentEnd;
    let nextLineStart;
    if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
      contentEnd = nextCR;
      nextLineStart = nextCR + 1 === nextLF ? nextLF + 1 : nextCR + 1;
    } else if (nextLF !== -1) {
      contentEnd = nextLF;
      nextLineStart = nextLF + 1;
    } else {
      contentEnd = len;
      nextLineStart = len;
    }
    const hasLineBackslash = nextBackslash !== -1 && nextBackslash < contentEnd;

    const keyStartPos = i;
    let keyEnd = i;
    let hasKeyEscape = false;
    let rawValue = '';

    if (!hasLineBackslash) {
      // Fast zero-backslash physical line path.
      i = nextLineStart;

      let k = keyStartPos;
      while (k < contentEnd) {
        const code = text.charCodeAt(k);
        if (code === 61 || code === 58 || code === 32 || code === 9 || code === 12) break;
        k++;
      }
      keyEnd = k;
      while (k < contentEnd && isInlineWs(text.charCodeAt(k))) k++;
      if (k < contentEnd && (text.charCodeAt(k) === 61 || text.charCodeAt(k) === 58)) {
        k++;
        while (k < contentEnd && isInlineWs(text.charCodeAt(k))) k++;
      }
      rawValue = k < contentEnd ? text.slice(k, contentEnd) : '';
    } else {
      // Full backslash-aware logical line path.
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 10 || code === 13 || code === 32 || code === 9 || code === 12 || code === 61 || code === 58) break;
        if (code === 92) {
          hasKeyEscape = true;
          break;
        }
        i++;
      }
      keyEnd = i;

      if (hasKeyEscape) {
        i = keyStartPos;
        const keyChars = [];
        const keyEscs = [];
        const keyPos = [];
        while (i < len) {
          const code = text.charCodeAt(i);
          if (isLineBreak(code) || isInlineWs(code) || code === 61 || code === 58) break;
          if (code === 92) {
            const decoded = decodeEscape();
            if (decoded === null) break;
            if (decoded.continuation) continue;
            keyChars.push(decoded.ch);
            keyEscs.push(true);
            keyPos.push(decoded.pos);
          } else {
            keyChars.push(text[i]);
            keyEscs.push(false);
            keyPos.push(i);
            i++;
          }
        }
        // Skip whitespace/continuations and optional separator before value.
        while (i < len) {
          if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
          if (skipContinuationIfPresent()) continue;
          break;
        }
        if (i < len && (text.charCodeAt(i) === 61 || text.charCodeAt(i) === 58)) {
          i++;
          while (i < len) {
            if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
            if (skipContinuationIfPresent()) continue;
            break;
          }
        }
        let runStart = i;
        while (i < len) {
          const code = text.charCodeAt(i);
          if (code === 10 || code === 13) break;
          if (code === 92) {
            if (i > runStart) rawValue += text.slice(runStart, i);
            const decoded = decodeEscape();
            runStart = i;
            if (decoded === null) break;
            if (decoded.continuation) continue;
            rawValue += decoded.ch;
          } else {
            i++;
          }
        }
        if (i > runStart) rawValue = rawValue.length === 0 ? text.slice(runStart, i) : rawValue + text.slice(runStart, i);
        skipLineBreak();

        const segCount = parseEscapedKeySegments(keyChars, keyEscs, keyPos, keyStartPos, text, segTypes, segValues);
        cacheCount = 0;

        let value = rawValue;
        let numberLiteral = null;
        if (inferTypes && rawValue.length > 0) {
          const c0 = rawValue.charCodeAt(0);
          if (c0 === 116 && rawValue === 'true') value = true;
          else if (c0 === 102 && rawValue === 'false') value = false;
          else if (c0 === 110 && rawValue === 'null') value = null;
          else if (((c0 >= 48 && c0 <= 57) || c0 === 45) && parseJsonNumberFast(rawValue, numOut)) {
            value = numOut.value;
            numberLiteral = numOut.literal;
          }
        }
        assignSegments(
          rootRef, segTypes, segValues, segCount, 0, null,
          value, numberLiteral, numberLiterals, literalContainers, literalContainerList,
          sparseArrays, text, keyStartPos, null,
        );
        continue;
      }

      // Key itself had no backslash, but separator or value has one.
      while (i < len) {
        if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
        if (skipContinuationIfPresent()) continue;
        break;
      }
      if (i < len && (text.charCodeAt(i) === 61 || text.charCodeAt(i) === 58)) {
        i++;
        while (i < len) {
          if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
          if (skipContinuationIfPresent()) continue;
          break;
        }
      }
      let runStart = i;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 10 || code === 13) break;
        if (code === 92) {
          if (i > runStart) rawValue += text.slice(runStart, i);
          const decoded = decodeEscape();
          runStart = i;
          if (decoded === null) break;
          if (decoded.continuation) continue;
          rawValue += decoded.ch;
        } else {
          i++;
        }
      }
      if (i > runStart) rawValue = rawValue.length === 0 ? text.slice(runStart, i) : rawValue + text.slice(runStart, i);
      skipLineBreak();
    }

    // Infer scalar value without regex overhead.
    let value = rawValue;
    let numberLiteral = null;
    if (inferTypes && rawValue.length > 0) {
      const c0 = rawValue.charCodeAt(0);
      if (c0 === 116 && rawValue === 'true') value = true;
      else if (c0 === 102 && rawValue === 'false') value = false;
      else if (c0 === 110 && rawValue === 'null') value = null;
      else if (((c0 >= 48 && c0 <= 57) || c0 === 45) && parseJsonNumberFast(rawValue, numOut)) {
        value = numOut.value;
        numberLiteral = numOut.literal;
      }
    }

    // Check ancestor prefix cache for plain keys.
    const keyLen = keyEnd - keyStartPos;
    let matchedSlot = -1;
    for (let slot = cacheCount - 1; slot >= 0; slot--) {
      const cutLen = cacheCutLen[slot];
      if (keyLen > cutLen && regionMatches(text, prevKeyStart, keyStartPos, cutLen)) {
        matchedSlot = slot;
        break;
      }
    }

    if (matchedSlot >= 0) {
      const suffixStart = keyStartPos + cacheCutLen[matchedSlot];
      const baseDepth = cacheSegDepth[matchedSlot];
      const baseContainer = cacheContainer[matchedSlot];

      // Ultra-fast leaf path when suffix has no '.', '[', ']' and parent is a plain object.
      let simpleLeaf = !Array.isArray(baseContainer);
      if (simpleLeaf) {
        for (let scan = suffixStart; scan < keyEnd; scan++) {
          const c = text.charCodeAt(scan);
          if (c === 46 || c === 91 || c === 93) {
            simpleLeaf = false;
            break;
          }
        }
      }
      if (simpleLeaf) {
        if (baseDepth + 1 > MAX_PATH_DEPTH) {
          throw propertiesError(
            text,
            keyStartPos,
            'INVALID_PROPERTIES',
            `Property key nesting depth exceeds the supported limit (${MAX_PATH_DEPTH})`,
          );
        }
        const leafKey = text.slice(suffixStart, keyEnd);
        const hasOwn = Object.hasOwn(baseContainer, leafKey);
        if (hasOwn && isContainer(baseContainer[leafKey])) {
          segTypes[baseDepth] = 0;
          segValues[baseDepth] = leafKey;
          throw propertiesError(
            text,
            keyStartPos,
            'PROPERTIES_CONFLICT',
            `Conflicting key path at "${buildSegmentPath(segValues, baseDepth + 1)}": cannot overwrite container with scalar`,
          );
        }
        setOwnProperty(baseContainer, leafKey, value);
        if (literalContainers) {
          if (numberLiteral !== null) {
            recordContainerLiteral(literalContainers, literalContainerList, baseContainer, leafKey, numberLiteral);
            rootRef.hasNumberLiterals = true;
          } else if (rootRef.hasNumberLiterals && hasOwn) {
            literalContainers.get(baseContainer)?.delete(leafKey);
          }
        } else if (numberLiteral !== null) {
          segTypes[baseDepth] = 0;
          segValues[baseDepth] = leafKey;
          numberLiterals[buildSegmentPath(segValues, baseDepth + 1)] = numberLiteral;
          rootRef.hasNumberLiterals = true;
        } else if (rootRef.hasNumberLiterals && hasOwn) {
          segTypes[baseDepth] = 0;
          segValues[baseDepth] = leafKey;
          delete numberLiterals[buildSegmentPath(segValues, baseDepth + 1)];
        }
        cacheCount = matchedSlot + 1;
        continue;
      }

      const segCount = parsePlainKeySegments(text, suffixStart, keyEnd, segTypes, segValues, baseDepth, segDotAfter);
      assignSegments(
        rootRef, segTypes, segValues, segCount, baseDepth, baseContainer,
        value, numberLiteral, numberLiterals, literalContainers, literalContainerList,
        sparseArrays, text, keyStartPos, segContainers,
      );
      prevKeyStart = keyStartPos;
      let nextCache = matchedSlot + 1;
      for (let s = baseDepth; s < segCount - 1; s++) {
        if (segDotAfter[s] > keyStartPos) {
          cacheCutLen[nextCache] = segDotAfter[s] - keyStartPos;
          cacheSegDepth[nextCache] = s + 1;
          cacheContainer[nextCache] = segContainers[s];
          nextCache++;
        }
      }
      cacheCount = nextCache;
    } else {
      const segCount = parsePlainKeySegments(text, keyStartPos, keyEnd, segTypes, segValues, 0, segDotAfter);
      assignSegments(
        rootRef, segTypes, segValues, segCount, 0, null,
        value, numberLiteral, numberLiterals, literalContainers, literalContainerList,
        sparseArrays, text, keyStartPos, segContainers,
      );
      prevKeyStart = keyStartPos;
      let nextCache = 0;
      for (let s = 0; s < segCount - 1; s++) {
        if (segDotAfter[s] > keyStartPos) {
          cacheCutLen[nextCache] = segDotAfter[s] - keyStartPos;
          cacheSegDepth[nextCache] = s + 1;
          cacheContainer[nextCache] = segContainers[s];
          nextCache++;
        }
      }
      cacheCount = nextCache;
    }
  }

  for (const arr of sparseArrays) {
    for (let k = 0; k < arr.length; k++) {
      if (arr[k] === UNSET_SLOT) arr[k] = null;
    }
  }

  return {
    data: rootRef.data === null ? {} : rootRef.data,
    numberLiterals,
    literalContainers,
    literalContainerList,
  };
}

/**
 * Parse Java / Spring `.properties` text into a structured JS object/array plus
 * preserved `numberLiterals` keyed by JSON Pointer.
 */
export function parseProperties(text, { inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  const { data, numberLiterals } = parsePropertiesInternal(text, {
    inferTypes,
    maxInputBytes,
    trackContainerLiterals: false,
  });
  return { data, numberLiterals };
}

function normalizeJsonIndentUnit(indent) {
  if (indent === null) return null;
  if (indent === 'tab') return '\t';
  const value = Number(indent) || 2;
  if (value <= 0) return null;
  return ' '.repeat(Math.min(10, Math.floor(value)));
}

function isJsonNumberRange(text, start, end) {
  let i = start;
  if (i >= end) return false;
  if (text.charCodeAt(i) === 45) {
    i++;
    if (i >= end) return false;
  }
  const c0 = text.charCodeAt(i);
  if (c0 === 48) {
    i++;
    if (i < end) {
      const next = text.charCodeAt(i);
      if (next >= 48 && next <= 57) return false;
    }
  } else if (c0 >= 49 && c0 <= 57) {
    i++;
    while (i < end) {
      const c = text.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  } else {
    return false;
  }
  if (i < end && text.charCodeAt(i) === 46) {
    i++;
    if (i >= end) return false;
    const f0 = text.charCodeAt(i);
    if (f0 < 48 || f0 > 57) return false;
    i++;
    while (i < end) {
      const c = text.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  }
  if (i < end) {
    const e = text.charCodeAt(i);
    if (e === 101 || e === 69) {
      i++;
      if (i < end && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i++;
      if (i >= end) return false;
      const e0 = text.charCodeAt(i);
      if (e0 < 48 || e0 > 57) return false;
      i++;
      while (i < end) {
        const c = text.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  return i === end;
}

function isArrayIndexRangeProps(text, start, end) {
  const len = end - start;
  if (len === 0 || len > 10) return false;
  const c0 = text.charCodeAt(start);
  if (c0 < 48 || c0 > 57) return false;
  if (c0 === 48) return len === 1;
  let value = c0 - 48;
  for (let i = start + 1; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
    value = value * 10 + (c - 48);
  }
  return value <= 4294967294;
}

/**
 * Single-pass zero-object streaming `.properties` to JSON or YAML 1.2 fast path.
 * Handles grouped/pre-order `.properties` (including local key/value escapes,
 * line continuations, and CR/LF/CRLF line endings) directly into a typed output buffer
 * without constructing intermediate JS object trees. Conservatively returns `null` to
 * fall back to `parsePropertiesInternal` on out-of-order/merged keys, duplicates,
 * sparse array gaps, array-index object keys, `__proto__`, long YAML keys, or any
 * syntax/conflict error.
 */
function tryStreamProperties(text, { mode, indentUnit = null, inferTypes = true, wide: initialWide = /[^\x00-\x7f]/.test(text) }) {
  const isYaml = mode === 'yaml';
  const pretty = !isYaml && indentUnit !== null;
  const indentCode = indentUnit === '\t' ? 9 : 32;
  const indentWidth = indentUnit ? indentUnit.length : 0;

  const len = text.length;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let nextBackslash = text.indexOf('\\', i);
  let nextCR = text.indexOf('\r', i);
  let nextLF = text.indexOf('\n', i);
  let wide = initialWide;
  let maxLength = maxTypedOutputLength(wide);
  let output = new (wide ? Uint16Array : Uint8Array)(Math.min(maxLength, Math.max(64, Math.ceil(len * (isYaml ? 0.8 : (pretty ? 1.2 : 0.9))))));
  let used = 0;

  function upgradeToWide(neededOutput) {
    wide = true;
    maxLength = maxTypedOutputLength(true);
    if (neededOutput > maxLength) {
      throw new RangeError(isYaml ? 'Formatted YAML exceeds the maximum string length' : 'Formatted JSON exceeds the maximum string length');
    }
    const grown = new Uint16Array(Math.min(maxLength, Math.max(neededOutput, Math.ceil(output.length * 1.5))));
    grown.set(output.subarray(0, used));
    output = grown;
  }

  function reserve(count) {
    const needed = used + count;
    if (needed > maxLength) {
      throw new RangeError(isYaml ? 'Formatted YAML exceeds the maximum string length' : 'Formatted JSON exceeds the maximum string length');
    }
    if (needed <= output.length) return;
    const BufferType = wide ? Uint16Array : Uint8Array;
    const grown = new BufferType(Math.min(maxLength, Math.max(needed, Math.ceil(output.length * 1.5))));
    grown.set(output.subarray(0, used));
    output = grown;
  }

  function writeNewlineIndent(level) {
    if (!pretty) return;
    const count = level * indentWidth;
    reserve(count + 1);
    output[used++] = 10;
    const end = used + count;
    while (used < end) output[used++] = indentCode;
  }

  function writeSpaces(count) {
    if (count === 0) return;
    reserve(count);
    const end = used + count;
    while (used < end) output[used++] = 32;
  }

  function writeString(str) {
    const n = str.length;
    if (!wide) {
      for (let p = 0; p < n; p++) {
        if (str.charCodeAt(p) > 0x7f) {
          upgradeToWide(used + n);
          break;
        }
      }
    }
    reserve(n);
    for (let p = 0; p < n; p++) output[used++] = str.charCodeAt(p);
  }

  function writeJsonStringRange(start, end) {
    reserve(end - start + 2);
    const saved = used;
    output[used++] = 34;
    for (let p = start; p < end; p++) {
      const c = text.charCodeAt(p);
      if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
        used = saved;
        writeString(JSON.stringify(text.slice(start, end)));
        return;
      }
      output[used++] = c;
    }
    output[used++] = 34;
  }

  function writeYamlRange(start, end) {
    const kind = classifyYamlRange(text, start, end);
    if (kind === 0) {
      reserve(end - start);
      for (let p = start; p < end; p++) output[used++] = text.charCodeAt(p);
      return;
    }
    if (kind === 1) {
      reserve(end - start + 2);
      output[used++] = 39;
      for (let p = start; p < end; p++) output[used++] = text.charCodeAt(p);
      output[used++] = 39;
      return;
    }
    if (kind === 2) {
      reserve((end - start) * 2 + 2);
      output[used++] = 39;
      for (let p = start; p < end; p++) {
        const c = text.charCodeAt(p);
        output[used++] = c;
        if (c === 39) output[used++] = 39;
      }
      output[used++] = 39;
      return;
    }
    writeString(quoteDoubleString(text.slice(start, end)));
  }

  function emitObjectKey(s, kS, kE) {
    if (!isYaml) {
      const kLen = kE - kS;
      const indCount = pretty ? (s + 1) * indentWidth : 0;
      reserve(indCount + kLen + 6);
      if (frameCount[s] > 0) output[used++] = 44;
      if (pretty) {
        output[used++] = 10;
        const endInd = used + indCount;
        while (used < endInd) output[used++] = indentCode;
      }
      const saved = used;
      output[used++] = 34;
      let clean = true;
      for (let p = kS; p < kE; p++) {
        const c = text.charCodeAt(p);
        if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
          clean = false;
          break;
        }
        output[used++] = c;
      }
      if (clean) {
        output[used++] = 34;
      } else {
        used = saved;
        writeString(JSON.stringify(text.slice(kS, kE)));
        reserve(2);
      }
      output[used++] = 58;
      if (pretty) output[used++] = 32;
      return true;
    }
    const isInlineFirst = frameCount[s] === 0 && frameInlineFirst[s];
    if (isInlineFirst) {
      reserve(1);
      output[used++] = 32;
    } else {
      writeSpaces(s * 2);
    }
    const keyOutStart = used;
    writeYamlRange(kS, kE);
    if (used - keyOutStart > 1024) return false; // explicit long YAML key -> fallback
    reserve(1);
    output[used++] = 58;
    return true;
  }

  function emitLeafValue(valStart, valEnd) {
    const vLen = valEnd - valStart;
    let isRaw = false;
    if (inferTypes && vLen > 0) {
      const c0 = text.charCodeAt(valStart);
      if (c0 === 116 && vLen === 4
        && text.charCodeAt(valStart + 1) === 114
        && text.charCodeAt(valStart + 2) === 117
        && text.charCodeAt(valStart + 3) === 101) {
        isRaw = true;
      } else if (c0 === 102 && vLen === 5
        && text.charCodeAt(valStart + 1) === 97
        && text.charCodeAt(valStart + 2) === 108
        && text.charCodeAt(valStart + 3) === 115
        && text.charCodeAt(valStart + 4) === 101) {
        isRaw = true;
      } else if (c0 === 110 && vLen === 4
        && text.charCodeAt(valStart + 1) === 117
        && text.charCodeAt(valStart + 2) === 108
        && text.charCodeAt(valStart + 3) === 108) {
        isRaw = true;
      } else if (((c0 >= 48 && c0 <= 57) || c0 === 45) && isJsonNumberRange(text, valStart, valEnd)) {
        isRaw = true;
      }
    }
    if (!isYaml) {
      if (isRaw) {
        reserve(vLen);
        for (let p = valStart; p < valEnd; p++) output[used++] = text.charCodeAt(p);
      } else {
        writeJsonStringRange(valStart, valEnd);
      }
    } else if (isRaw) {
      reserve(vLen + 2);
      output[used++] = 32;
      for (let p = valStart; p < valEnd; p++) output[used++] = text.charCodeAt(p);
      output[used++] = 10;
    } else {
      reserve(1);
      output[used++] = 32;
      writeYamlRange(valStart, valEnd);
      reserve(1);
      output[used++] = 10;
    }
  }

  const INVALID_ESCAPE = Symbol('invalid-escape');
  const CONTINUATION = Symbol('continuation');

  function skipLineBreak() {
    if (i < len && text.charCodeAt(i) === 0x0d) {
      i++;
      if (i < len && text.charCodeAt(i) === 0x0a) i++;
      return true;
    }
    if (i < len && text.charCodeAt(i) === 0x0a) {
      i++;
      return true;
    }
    return false;
  }

  function skipContinuationIfPresent() {
    if (i >= len || text.charCodeAt(i) !== 92) return false;
    if (i + 1 >= len || !isLineBreak(text.charCodeAt(i + 1))) return false;
    i++; // consume backslash
    skipLineBreak();
    while (i < len && isInlineWs(text.charCodeAt(i))) i++;
    return true;
  }

  function decodeEscapeLocal() {
    i++; // consume backslash
    if (i >= len) return null; // trailing lone backslash at EOF
    const code = text.charCodeAt(i);
    if (isLineBreak(code)) {
      skipLineBreak();
      while (i < len && isInlineWs(text.charCodeAt(i))) i++;
      return CONTINUATION;
    }
    i++;
    if (code === 116) return '\t';
    if (code === 110) return '\n';
    if (code === 114) return '\r';
    if (code === 102) return '\f';
    if (code === 117) {
      if (i + 4 > len) return INVALID_ESCAPE;
      let value = 0;
      for (let d = 0; d < 4; d++) {
        const hv = hexValue(text.charCodeAt(i + d));
        if (hv < 0) return INVALID_ESCAPE;
        value = (value << 4) | hv;
      }
      i += 4;
      return String.fromCharCode(value);
    }
    return String.fromCharCode(code);
  }

  function decodeSeparatorAndValue() {
    while (i < len) {
      if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
      if (skipContinuationIfPresent()) continue;
      break;
    }
    if (i < len && (text.charCodeAt(i) === 61 || text.charCodeAt(i) === 58)) {
      i++;
      while (i < len) {
        if (isInlineWs(text.charCodeAt(i))) { i++; continue; }
        if (skipContinuationIfPresent()) continue;
        break;
      }
    }
    let rawValue = '';
    let runStart = i;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 10 || code === 13) break;
      if (code === 92) {
        if (i > runStart) rawValue += text.slice(runStart, i);
        const decoded = decodeEscapeLocal();
        runStart = i;
        if (decoded === INVALID_ESCAPE) return INVALID_ESCAPE;
        if (decoded === null) break;
        if (decoded === CONTINUATION) continue;
        rawValue += decoded;
      } else {
        i++;
      }
    }
    if (i > runStart) rawValue = rawValue.length === 0 ? text.slice(runStart, i) : rawValue + text.slice(runStart, i);
    skipLineBreak();
    return rawValue;
  }

  function emitDecodedObjectKey(s, keyStr) {
    if (!isYaml) {
      const indCount = pretty ? (s + 1) * indentWidth : 0;
      const jsonKey = JSON.stringify(keyStr);
      reserve(indCount + 4);
      if (frameCount[s] > 0) output[used++] = 44;
      if (pretty) {
        output[used++] = 10;
        const endInd = used + indCount;
        while (used < endInd) output[used++] = indentCode;
      }
      writeString(jsonKey);
      reserve(2);
      output[used++] = 58;
      if (pretty) output[used++] = 32;
      return true;
    }
    const formattedKey = keyStr.indexOf('\n') !== -1 ? quoteDoubleString(keyStr) : formatSingleLineString(keyStr);
    if (formattedKey.length > 1024) return false;
    const isInlineFirst = frameCount[s] === 0 && frameInlineFirst[s];
    if (isInlineFirst) {
      reserve(1);
      output[used++] = 32;
    } else {
      writeSpaces(s * 2);
    }
    writeString(formattedKey);
    reserve(1);
    output[used++] = 58;
    return true;
  }

  function emitDecodedLeafValue(valStr, contentIndentLevel) {
    const vLen = valStr.length;
    let isRaw = false;
    if (inferTypes && vLen > 0) {
      const c0 = valStr.charCodeAt(0);
      if ((c0 === 116 && valStr === 'true')
        || (c0 === 102 && valStr === 'false')
        || (c0 === 110 && valStr === 'null')
        || (((c0 >= 48 && c0 <= 57) || c0 === 45) && isJsonNumberRange(valStr, 0, vLen))) {
        isRaw = true;
      }
    }
    if (!isYaml) {
      if (isRaw) {
        writeString(valStr);
      } else {
        writeString(JSON.stringify(valStr));
      }
      return;
    }
    reserve(1);
    output[used++] = 32;
    if (isRaw) {
      writeString(valStr);
      reserve(1);
      output[used++] = 10;
    } else if (valStr.indexOf('\n') !== -1 && canUseBlockScalar(valStr)) {
      writeString(emitBlockScalar(valStr, '  '.repeat(contentIndentLevel)));
    } else {
      writeString(formatSingleLineString(valStr));
      reserve(1);
      output[used++] = 10;
    }
  }

  // Open container stack (parallel arrays)
  const frameIsArray = [];
  const frameCount = [];
  const frameNextIdx = [];
  const frameLastKeyStart = [];
  const frameLastKeyEnd = [];
  const frameLastKeyStr = [];
  const frameKeyCount = [];
  const frameKeySets = [];
  const frameInlineFirst = [];
  const frameCutLen = [0];
  const setPool = [];
  let keyRanges = new Int32Array(32 * 16);
  let depth = 0;
  let prevKeyStart = 0;

  function ensureKeyRangeCapacity(d) {
    const needed = (d + 1) * 32;
    if (needed <= keyRanges.length) return;
    const grown = new Int32Array(Math.max(needed, keyRanges.length * 2));
    grown.set(keyRanges);
    keyRanges = grown;
  }

  function recordKey(d, kStart, kEnd) {
    const set = frameKeySets[d];
    if (set) {
      const str = text.slice(kStart, kEnd);
      if (set.has(str)) return false;
      set.add(str);
      return true;
    }
    const count = frameKeyCount[d];
    const base = d * 32;
    const kLen = kEnd - kStart;
    const k0 = text.charCodeAt(kStart);
    for (let k = 0; k < count; k++) {
      const s = keyRanges[base + k * 2];
      const e = keyRanges[base + k * 2 + 1];
      if (e - s !== kLen || text.charCodeAt(s) !== k0) continue;
      if (kLen <= 1 || regionMatches(text, s + 1, kStart + 1, kLen - 1)) return false;
    }
    if (count < 16) {
      ensureKeyRangeCapacity(d);
      keyRanges[base + count * 2] = kStart;
      keyRanges[base + count * 2 + 1] = kEnd;
      frameKeyCount[d] = count + 1;
      return true;
    }
    const promoted = setPool.length > 0 ? setPool.pop() : new Set();
    for (let k = 0; k < count; k++) {
      promoted.add(text.slice(keyRanges[base + k * 2], keyRanges[base + k * 2 + 1]));
    }
    promoted.add(text.slice(kStart, kEnd));
    frameKeySets[d] = promoted;
    frameKeyCount[d] = count + 1;
    return true;
  }

  function recordDecodedKey(d, keyStr) {
    let set = frameKeySets[d];
    if (!set) {
      set = setPool.length > 0 ? setPool.pop() : new Set();
      const count = frameKeyCount[d];
      const base = d * 32;
      for (let k = 0; k < count; k++) {
        set.add(text.slice(keyRanges[base + k * 2], keyRanges[base + k * 2 + 1]));
      }
      frameKeySets[d] = set;
    }
    if (set.has(keyStr)) return false;
    set.add(keyStr);
    frameKeyCount[d]++;
    return true;
  }

  function closeToDepth(targetDepth) {
    while (depth > targetDepth) {
      depth--;
      if (!isYaml) {
        if (pretty) writeNewlineIndent(depth);
        reserve(1);
        output[used++] = frameIsArray[depth] ? 93 : 125;
      }
      const set = frameKeySets[depth];
      if (set) {
        set.clear();
        setPool.push(set);
        frameKeySets[depth] = null;
      }
    }
  }

  function openFrame(isArray, inlineFirst) {
    frameIsArray[depth] = isArray;
    frameCount[depth] = 0;
    frameNextIdx[depth] = 0;
    frameLastKeyStart[depth] = -1;
    frameLastKeyEnd[depth] = -1;
    frameLastKeyStr[depth] = null;
    frameKeyCount[depth] = 0;
    frameKeySets[depth] = null;
    frameInlineFirst[depth] = inlineFirst;
    depth++;
    if (!isYaml) {
      reserve(1);
      output[used++] = isArray ? 91 : 123;
    }
  }

  // Reusable segment arrays per line (zero allocation)
  const segIsIndex = [];
  const segStart = [];
  const segEnd = [];
  const segIndex = [];
  const segDotAfter = [];
  const escSegTypes = [];
  const escSegValues = [];

  function matchPrefix(keyStart, limitLen) {
    if (depth <= 1) return 0;
    for (let d = depth - 1; d > 0; d--) {
      const cutLen = frameCutLen[d];
      if (cutLen > 0 && cutLen < limitLen
        && text.charCodeAt(keyStart + cutLen - 1) === 46
        && text.charCodeAt(keyStart + cutLen - 2) === text.charCodeAt(prevKeyStart + cutLen - 2)
        && regionMatches(text, prevKeyStart, keyStart, cutLen - 2)) {
        return d;
      }
    }
    return 0;
  }

  while (i < len) {
    while (i < len && isInlineWs(text.charCodeAt(i))) i++;
    if (i >= len) break;
    const first = text.charCodeAt(i);
    if (first === 10) { i++; continue; }
    if (first === 13) {
      i++;
      if (i < len && text.charCodeAt(i) === 10) i++;
      continue;
    }
    if (first === 35 || first === 33) {
      if (nextCR !== -1 && nextCR < i) nextCR = text.indexOf('\r', i);
      if (nextLF !== -1 && nextLF < i) nextLF = text.indexOf('\n', i);
      if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
        i = nextCR + 1 === nextLF ? nextLF + 1 : nextCR + 1;
      } else if (nextLF !== -1) {
        i = nextLF + 1;
      } else {
        i = len;
        break;
      }
      continue;
    }

    const keyStart = i;
    if (nextBackslash !== -1 && nextBackslash < i) nextBackslash = text.indexOf('\\', i);
    if (nextCR !== -1 && nextCR < i) nextCR = text.indexOf('\r', i);
    if (nextLF !== -1 && nextLF < i) nextLF = text.indexOf('\n', i);
    let contentEnd;
    let nextLineStart;
    if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
      contentEnd = nextCR;
      nextLineStart = nextCR + 1 === nextLF ? nextLF + 1 : nextCR + 1;
    } else if (nextLF !== -1) {
      contentEnd = nextLF;
      nextLineStart = nextLF + 1;
    } else {
      contentEnd = len;
      nextLineStart = len;
    }
    const hasLineBackslash = nextBackslash !== -1 && nextBackslash < contentEnd;

    let keyEnd;
    let valStart = 0;
    let valEnd = 0;
    let hasDecodedVal = false;
    let decodedVal = '';
    let matchedDepth = 0;
    let scanStart = keyStart;
    let hasSpecial = false;

    if (!hasLineBackslash) {
      i = nextLineStart;

      // Match deepest cached dot-terminated open container prefix before scanning key.
      matchedDepth = matchPrefix(keyStart, contentEnd - keyStart);
      if (matchedDepth > 0) scanStart = keyStart + frameCutLen[matchedDepth];

      let k = scanStart;
      while (k < contentEnd) {
        const c = text.charCodeAt(k);
        if (c === 61 || c === 58 || c === 32 || c === 9 || c === 12) break;
        if (c === 46 || c === 91 || c === 93) hasSpecial = true;
        k++;
      }
      keyEnd = k;
      if (keyEnd === keyStart) return null; // missing key -> fallback for exact syntax error

      while (k < contentEnd && isInlineWs(text.charCodeAt(k))) k++;
      if (k < contentEnd && (text.charCodeAt(k) === 61 || text.charCodeAt(k) === 58)) {
        k++;
        while (k < contentEnd && isInlineWs(text.charCodeAt(k))) k++;
      }
      valStart = k;
      valEnd = contentEnd;
    } else {
      let k = keyStart;
      while (k < contentEnd) {
        const c = text.charCodeAt(k);
        if (c === 61 || c === 58 || c === 32 || c === 9 || c === 12 || c === 92) break;
        k++;
      }

      if (k < contentEnd && text.charCodeAt(k) === 92) {
        // Escaped key (or line continuation inside/after key) decoded locally without discarding prior output.
        i = keyStart;
        const keyChars = [];
        const keyEscs = [];
        const keyPos = [];
        while (i < len) {
          const code = text.charCodeAt(i);
          if (isLineBreak(code) || isInlineWs(code) || code === 61 || code === 58) break;
          if (code === 92) {
            const slashPos = i;
            const decoded = decodeEscapeLocal();
            if (decoded === INVALID_ESCAPE) return null;
            if (decoded === null) break;
            if (decoded === CONTINUATION) continue;
            keyChars.push(decoded);
            keyEscs.push(true);
            keyPos.push(slashPos);
          } else {
            keyChars.push(text[i]);
            keyEscs.push(false);
            keyPos.push(i);
            i++;
          }
        }
        if (keyChars.length === 0) return null;
        const val = decodeSeparatorAndValue();
        if (val === INVALID_ESCAPE) return null;

        let segCount;
        try {
          segCount = parseEscapedKeySegments(keyChars, keyEscs, keyPos, keyStart, text, escSegTypes, escSegValues);
        } catch {
          return null;
        }
        if (segCount === 0 || segCount > MAX_PATH_DEPTH) return null;

        if (depth === 0) {
          openFrame(escSegTypes[0] === 1, false);
          frameCutLen[0] = 0;
        }

        let match = 0;
        const maxMatch = Math.min(depth - 1, segCount - 1);
        while (match < maxMatch) {
          const childIsArray = escSegTypes[match + 1] === 1;
          if (frameIsArray[match + 1] !== childIsArray) break;
          if (frameIsArray[match]) {
            if (escSegTypes[match] !== 1 || escSegValues[match] !== frameNextIdx[match] - 1) break;
          } else {
            if (escSegTypes[match] !== 0) break;
            const curStr = escSegValues[match];
            const prevStr = frameLastKeyStr[match];
            if (prevStr !== null) {
              if (prevStr !== curStr) break;
            } else {
              const prevS = frameLastKeyStart[match];
              const prevE = frameLastKeyEnd[match];
              if (prevE - prevS !== curStr.length || text.slice(prevS, prevE) !== curStr) break;
            }
          }
          match++;
        }

        closeToDepth(match + 1);

        for (let s = match; s < segCount; s++) {
          const isLast = s === segCount - 1;
          const isArrFrame = frameIsArray[s];
          if (isArrFrame) {
            if (escSegTypes[s] !== 1) return null;
            if (escSegValues[s] !== frameNextIdx[s]) return null;
            frameNextIdx[s]++;
            if (!isYaml) {
              if (frameCount[s] > 0) { reserve(1); output[used++] = 44; }
              if (pretty) writeNewlineIndent(s + 1);
            } else {
              writeSpaces(s * 2);
              reserve(1);
              output[used++] = 45;
            }
            frameCount[s]++;
          } else {
            if (escSegTypes[s] !== 0) return null;
            const kStr = escSegValues[s];
            const kLen = kStr.length;
            const k0 = kLen > 0 ? kStr.charCodeAt(0) : -1;
            if (kLen === 9 && k0 === 95 && kStr === '__proto__') return null;
            if (k0 >= 48 && k0 <= 57 && isArrayIndexRangeProps(kStr, 0, kLen)) return null;
            if (!recordDecodedKey(s, kStr)) return null;
            frameLastKeyStart[s] = -1;
            frameLastKeyEnd[s] = -1;
            frameLastKeyStr[s] = kStr;
            if (!emitDecodedObjectKey(s, kStr)) return null;
            frameCount[s]++;
          }

          if (!isLast) {
            const nextIsArray = escSegTypes[s + 1] === 1;
            const inlineFirst = isYaml && isArrFrame && !nextIsArray;
            if (isYaml && !inlineFirst) {
              reserve(1);
              output[used++] = 10;
            }
            openFrame(nextIsArray, inlineFirst);
            frameCutLen[s + 1] = -1;
          } else {
            emitDecodedLeafValue(val, s + 1);
          }
        }
        continue;
      }

      // Plain key on this line; backslash appears only in separator continuation or value.
      keyEnd = k;
      if (keyEnd === keyStart) return null;
      i = keyEnd;
      decodedVal = decodeSeparatorAndValue();
      if (decodedVal === INVALID_ESCAPE) return null;
      hasDecodedVal = true;

      matchedDepth = matchPrefix(keyStart, keyEnd - keyStart);
      if (matchedDepth > 0) scanStart = keyStart + frameCutLen[matchedDepth];
      for (let p = scanStart; p < keyEnd; p++) {
        const c = text.charCodeAt(p);
        if (c === 46 || c === 91 || c === 93) {
          hasSpecial = true;
          break;
        }
      }
    }

    // Ultra-fast sibling leaf path: same open object frame, no '.', '[', ']' in leaf suffix.
    if (!hasSpecial && matchedDepth === depth - 1 && depth > 0 && !frameIsArray[matchedDepth] && keyEnd > scanStart) {
      const d = matchedDepth;
      const kLen = keyEnd - scanStart;
      const k0 = text.charCodeAt(scanStart);
      if (kLen === 9 && k0 === 95 && text.slice(scanStart, keyEnd) === '__proto__') return null;
      if (k0 >= 48 && k0 <= 57 && isArrayIndexRangeProps(text, scanStart, keyEnd)) return null;
      if (!recordKey(d, scanStart, keyEnd)) return null;
      frameLastKeyStart[d] = scanStart;
      frameLastKeyEnd[d] = keyEnd;
      frameLastKeyStr[d] = null;
      if (!emitObjectKey(d, scanStart, keyEnd)) return null;
      frameCount[d]++;
      if (hasDecodedVal) emitDecodedLeafValue(decodedVal, d + 1);
      else emitLeafValue(valStart, valEnd);
      continue;
    }

    // Parse remaining key suffix [scanStart, keyEnd) into segments starting at matchedDepth.
    let segCount = matchedDepth;
    let sStart = scanStart;
    let afterBracket = false;
    let trailingDot = matchedDepth > 0;
    for (let p = scanStart; p < keyEnd; p++) {
      const c = text.charCodeAt(p);
      if (c === 46) { // '.'
        if (p > sStart) {
          segIsIndex[segCount] = 0;
          segStart[segCount] = sStart;
          segEnd[segCount] = p;
          segDotAfter[segCount] = p + 1;
          segCount++;
          afterBracket = false;
          trailingDot = true;
        } else if (afterBracket) {
          if (segCount > matchedDepth) segDotAfter[segCount - 1] = p + 1;
          afterBracket = false;
          trailingDot = true;
        } else {
          return null; // empty key segment -> fallback
        }
        sStart = p + 1;
        continue;
      }
      if (c === 91) { // '['
        if (p > sStart) {
          segIsIndex[segCount] = 0;
          segStart[segCount] = sStart;
          segEnd[segCount] = p;
          segDotAfter[segCount] = 0;
          segCount++;
        }
        afterBracket = false;
        trailingDot = false;
        const closePos = text.indexOf(']', p + 1);
        if (closePos === -1 || closePos >= keyEnd) return null;
        const idx = parsePlainArrayIndex(text, p + 1, closePos);
        if (idx >= 0) {
          if (idx > MAX_ARRAY_INDEX) return null;
          segIsIndex[segCount] = 1;
          segIndex[segCount] = idx;
          segDotAfter[segCount] = 0;
          segCount++;
        } else {
          if (closePos === p + 1) return null; // empty bracket key -> fallback
          segIsIndex[segCount] = 0;
          segStart[segCount] = p + 1;
          segEnd[segCount] = closePos;
          segDotAfter[segCount] = 0;
          segCount++;
        }
        afterBracket = true;
        const next = closePos + 1;
        if (next < keyEnd) {
          const nc = text.charCodeAt(next);
          if (nc !== 46 && nc !== 91) return null;
        }
        p = closePos;
        sStart = next;
        continue;
      }
      if (c === 93) return null;
      trailingDot = false;
    }
    if (keyEnd > sStart) {
      segIsIndex[segCount] = 0;
      segStart[segCount] = sStart;
      segEnd[segCount] = keyEnd;
      segDotAfter[segCount] = 0;
      segCount++;
    } else if (trailingDot) {
      return null; // trailing empty key -> fallback
    }
    if (segCount === 0 || segCount > MAX_PATH_DEPTH) return null;

    // Open root container on first entry.
    if (depth === 0) {
      openFrame(segIsIndex[0] === 1, false);
      frameCutLen[0] = 0;
    }

    // Match longest already-open container prefix starting from matchedDepth (never matching leaf).
    let match = matchedDepth;
    const maxMatch = Math.min(depth - 1, segCount - 1);
    while (match < maxMatch) {
      const childIsArray = segIsIndex[match + 1] === 1;
      if (frameIsArray[match + 1] !== childIsArray) break;
      if (frameIsArray[match]) {
        if (segIsIndex[match] !== 1 || segIndex[match] !== frameNextIdx[match] - 1) break;
      } else {
        if (segIsIndex[match] !== 0) break;
        const curS = segStart[match];
        const curE = segEnd[match];
        const prevStr = frameLastKeyStr[match];
        if (prevStr !== null) {
          if (prevStr.length !== curE - curS || text.slice(curS, curE) !== prevStr) break;
        } else {
          const prevS = frameLastKeyStart[match];
          const prevE = frameLastKeyEnd[match];
          if (prevE - prevS !== curE - curS || !regionMatches(text, prevS, curS, curE - curS)) break;
        }
      }
      match++;
    }

    // Close deeper containers no longer on the active path.
    closeToDepth(match + 1);

    // Walk remaining segments [match .. segCount - 1], opening intermediate containers and emitting the leaf.
    for (let s = match; s < segCount; s++) {
      const isLast = s === segCount - 1;
      const isArrFrame = frameIsArray[s];
      if (isArrFrame) {
        if (segIsIndex[s] !== 1) return null;
        if (segIndex[s] !== frameNextIdx[s]) return null; // sparse gap or overwrite -> fallback
        frameNextIdx[s]++;
        if (!isYaml) {
          if (frameCount[s] > 0) { reserve(1); output[used++] = 44; }
          if (pretty) writeNewlineIndent(s + 1);
        } else {
          writeSpaces(s * 2);
          reserve(1);
          output[used++] = 45; // '-'
        }
        frameCount[s]++;
      } else {
        if (segIsIndex[s] !== 0) return null;
        const kS = segStart[s];
        const kE = segEnd[s];
        const kLen = kE - kS;
        const k0 = text.charCodeAt(kS);
        if (kLen === 9 && k0 === 95 && text.slice(kS, kE) === '__proto__') return null;
        if (k0 >= 48 && k0 <= 57 && isArrayIndexRangeProps(text, kS, kE)) return null;
        if (!recordKey(s, kS, kE)) return null; // duplicate / out-of-order / conflict -> fallback
        frameLastKeyStart[s] = kS;
        frameLastKeyEnd[s] = kE;
        frameLastKeyStr[s] = null;
        if (!emitObjectKey(s, kS, kE)) return null;
        frameCount[s]++;
      }

      if (!isLast) {
        const nextIsArray = segIsIndex[s + 1] === 1;
        const inlineFirst = isYaml && isArrFrame && !nextIsArray;
        if (isYaml && !inlineFirst) {
          reserve(1);
          output[used++] = 10;
        }
        openFrame(nextIsArray, inlineFirst);
      } else {
        if (hasDecodedVal) emitDecodedLeafValue(decodedVal, s + 1);
        else emitLeafValue(valStart, valEnd);
      }
    }

    prevKeyStart = keyStart;
    for (let s = matchedDepth; s < segCount - 1; s++) {
      frameCutLen[s + 1] = segDotAfter[s] > 0 ? segDotAfter[s] - keyStart : -1;
    }
  }

  if (depth === 0) {
    return isYaml ? '{}\n' : '{}';
  }
  closeToDepth(0);
  return decodeTypedOutput(output, used, wide);
}

/**
 * Parse `.properties` text and serialize to formatted JSON preserving number literals.
 */
export function propertiesToJson(text, { indent = '2', inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  let wide = false;
  if (typeof text === 'string') {
    if (text.length > maxInputBytes) {
      throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
    }
    wide = /[^\x00-\x7f]/.test(text);
    if (wide && exceedsUtf8Bytes(text, maxInputBytes)) {
      throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
    }
  }
  const indentUnit = normalizeJsonIndentUnit(indent);
  if (typeof text === 'string') {
    const fast = tryStreamProperties(text, { mode: 'json', indentUnit, inferTypes, wide });
    if (fast !== null) return { text: fast };
  }
  if (typeof JSON.rawJSON === 'function') {
    const { data, literalContainers, literalContainerList } = parsePropertiesInternal(text, {
      inferTypes,
      maxInputBytes,
      trackContainerLiterals: true,
    });
    for (let c = 0; c < literalContainerList.length; c++) {
      const container = literalContainerList[c];
      const map = literalContainers.get(container);
      for (const [k, lit] of map) {
        setOwnProperty(container, k, JSON.rawJSON(lit));
      }
    }
    try {
      const output = indentUnit === null ? JSON.stringify(data) : JSON.stringify(data, null, indentUnit);
      if (output.length > MAX_OUTPUT_LENGTH
        || (output.length > 0x0ffffff4 && /[^\x00-\x7f]/.test(output))) {
        throw new RangeError('Formatted JSON exceeds the maximum string length');
      }
      return { text: output };
    } catch (error) {
      if (!(error instanceof RangeError) || error.message === 'Formatted JSON exceeds the maximum string length') {
        throw error;
      }
      // Deep nesting overflowed native JSON.stringify; fall back to iterative path-based serializer.
    }
  }
  const { data, numberLiterals } = parseProperties(text, { inferTypes, maxInputBytes });
  return {
    text: stringifyJsonData(data, { indent, numberLiterals }),
  };
}

/**
 * Parse `.properties` text and emit clean YAML 1.2 preserving number literals.
 */
export function propertiesToYaml(text, { inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  let wide = false;
  if (typeof text === 'string') {
    if (text.length > maxInputBytes) {
      throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
    }
    wide = /[^\x00-\x7f]/.test(text);
    if (wide && exceedsUtf8Bytes(text, maxInputBytes)) {
      throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
    }
  }
  if (typeof text === 'string') {
    const fast = tryStreamProperties(text, { mode: 'yaml', inferTypes, wide });
    if (fast !== null) return { text: fast };
  }
  const { data, literalContainers } = parsePropertiesInternal(text, {
    inferTypes,
    maxInputBytes,
    trackContainerLiterals: true,
  });
  return {
    text: emitYaml(data, { literalContainers }),
  };
}

function escapeUnicode(code) {
  return '\\u' + code.toString(16).padStart(4, '0');
}

function escapeControlOrSurrogate(str, i, code) {
  if (code === 9) return { esc: '\\t', advance: 0 };
  if (code === 10) return { esc: '\\n', advance: 0 };
  if (code === 13) return { esc: '\\r', advance: 0 };
  if (code === 12) return { esc: '\\f', advance: 0 };
  if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
    return { esc: escapeUnicode(code), advance: 0 };
  }
  if (code >= 0xd800 && code <= 0xdbff) {
    if (i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) return { esc: null, advance: 1 };
    }
    return { esc: escapeUnicode(code), advance: 0 };
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    return { esc: escapeUnicode(code), advance: 0 };
  }
  return null;
}

export function escapePropertyKey(key, atLineStart) {
  if (key.length === 0) return '[]';
  let out = '';
  let runStart = 0;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    let esc = null;
    if (code === 92) esc = '\\\\';
    else if (code === 46) esc = '\\.';
    else if (code === 91) esc = '\\[';
    else if (code === 93) esc = '\\]';
    else if (code === 61) esc = '\\=';
    else if (code === 58) esc = '\\:';
    else if (code === 32) esc = '\\ ';
    else if (atLineStart && i === 0 && (code === 35 || code === 33)) esc = '\\' + key[i];
    else {
      const special = escapeControlOrSurrogate(key, i, code);
      if (special) {
        if (special.esc !== null) esc = special.esc;
        else {
          i += special.advance;
          continue;
        }
      }
    }
    if (esc !== null) {
      if (i > runStart) out += key.slice(runStart, i);
      out += esc;
      runStart = i + 1;
    }
  }
  if (runStart === 0) return key;
  if (runStart < key.length) out += key.slice(runStart);
  return out;
}

export function escapePropertyValue(str) {
  let out = '';
  let runStart = 0;
  let leadingWs = true;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    let esc = null;
    if (leadingWs && code === 32) {
      esc = '\\ ';
    } else {
      if (!isInlineWs(code)) leadingWs = false;
      if (code === 92) esc = '\\\\';
      else {
        const special = escapeControlOrSurrogate(str, i, code);
        if (special) {
          if (special.esc !== null) esc = special.esc;
          else {
            i += special.advance;
            continue;
          }
        }
      }
    }
    if (esc !== null) {
      if (i > runStart) out += str.slice(runStart, i);
      out += esc;
      runStart = i + 1;
    }
  }
  if (runStart === 0) return str;
  if (runStart < str.length) out += str.slice(runStart);
  return out;
}

/**
 * Flatten a JSON/YAML object or array into Java/Spring `.properties` lines,
 * preserving exact `numberLiterals`. Uses iterative traversal and chunked output.
 */
export function emitProperties(data, { numberLiterals = null } = {}) {
  if (!isContainer(data)) {
    const error = new SyntaxError('Properties output requires a top-level object or array');
    error.code = 'PROPERTIES_NON_CONTAINER';
    throw error;
  }

  const hasLiterals = Boolean(numberLiterals && Object.keys(numberLiterals).length > 0);
  const chunks = [];
  let buf = '';
  let totalLength = 0;

  function pushChunk(text) {
    if (!text) return;
    if (totalLength + text.length > MAX_OUTPUT_LENGTH) {
      throw new RangeError('Formatted Properties exceeds the maximum string length');
    }
    totalLength += text.length;
    if (text.length >= CHUNK_FLUSH_SIZE) {
      if (buf) {
        chunks.push(buf);
        buf = '';
      }
      chunks.push(text);
      return;
    }
    buf += text;
    if (buf.length >= CHUNK_FLUSH_SIZE) {
      chunks.push(buf);
      buf = '';
    }
  }

  const pathSegments = [];
  const encodedPaths = [''];
  let pathLen = 0;
  let encodedLen = 1;

  function setSegment(depth, segment) {
    pathSegments[depth] = segment;
    pathLen = depth + 1;
    if (encodedLen > depth + 1) encodedLen = depth + 1;
  }

  function currentPath() {
    for (let n = encodedLen; n <= pathLen; n++) {
      encodedPaths[n] = appendJsonPath(encodedPaths[n - 1], pathSegments[n - 1]);
    }
    encodedLen = pathLen + 1;
    return encodedPaths[pathLen];
  }

  function formatScalar(value) {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
      if (hasLiterals) {
        const literal = numberLiterals[currentPath()];
        if (literal !== undefined) return literal;
      }
      if (Object.is(value, -0)) return '-0';
      return String(value);
    }
    if (typeof value === 'string') return escapePropertyValue(value);
    return escapePropertyValue(String(value));
  }

  const rootIsArray = Array.isArray(data);
  const rootKeys = rootIsArray ? null : Object.keys(data);
  const rootLength = rootIsArray ? data.length : rootKeys.length;
  if (rootLength === 0) return '';

  // Frame: { value, isArray, keys, index, length, prefix, pathDepth }
  const stack = [{
    value: data,
    isArray: rootIsArray,
    keys: rootKeys,
    index: 0,
    length: rootLength,
    prefix: '',
    pathDepth: 0,
  }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.length) {
      stack.pop();
      if (hasLiterals) {
        pathLen = frame.pathDepth;
        if (encodedLen > pathLen + 1) encodedLen = pathLen + 1;
      }
      continue;
    }

    const idx = frame.index++;
    let child;
    let nextPrefix;

    if (frame.isArray) {
      if (hasLiterals) setSegment(frame.pathDepth, idx);
      child = frame.value[idx];
      nextPrefix = frame.prefix + '[' + idx + ']';
    } else {
      const key = frame.keys[idx];
      if (hasLiterals) setSegment(frame.pathDepth, key);
      child = frame.value[key];
      const escaped = escapePropertyKey(key, frame.prefix.length === 0);
      nextPrefix = frame.prefix.length === 0 ? escaped : frame.prefix + '.' + escaped;
    }

    if (isContainer(child)) {
      const childIsArray = Array.isArray(child);
      const childKeys = childIsArray ? null : Object.keys(child);
      const childLength = childIsArray ? child.length : childKeys.length;
      if (childLength > 0) {
        stack.push({
          value: child,
          isArray: childIsArray,
          keys: childKeys,
          index: 0,
          length: childLength,
          prefix: nextPrefix,
          pathDepth: frame.pathDepth + 1,
        });
      }
    } else {
      pushChunk(nextPrefix + '=' + formatScalar(child) + '\n');
    }
  }

  if (buf) chunks.push(buf);
  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

const PROP_KEY_UNSAFE_TABLE = new Uint8Array(128);
for (const ch of '.[]=: #!') PROP_KEY_UNSAFE_TABLE[ch.charCodeAt(0)] = 1;
PROP_KEY_UNSAFE_TABLE[127] = 1;

function skipJsonWs(text, i, len) {
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 10 || c === 13 || c === 9) i++;
    else break;
  }
  return i;
}

function scanStrictJsonStringRange(text, start, len, out) {
  let i = start + 1;
  let escaped = false;
  let safePropVal = true;
  let safePropKey = true;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      out.start = start + 1;
      out.end = i;
      out.escaped = escaped;
      if (!escaped) {
        out.safePropVal = safePropVal && (i === start + 1 || text.charCodeAt(start + 1) !== 32);
        out.safePropKey = safePropKey && i > start + 1;
      } else {
        out.safePropVal = false;
        out.safePropKey = false;
      }
      return i + 1;
    }
    if (c < 0x20) return -1;
    if (c === 92) {
      escaped = true;
      i++;
      if (i >= len) return -1;
      const esc = text.charCodeAt(i);
      if (esc === 34 || esc === 92 || esc === 47 || esc === 98 || esc === 102 || esc === 110 || esc === 114 || esc === 116) {
        i++;
      } else if (esc === 117) {
        if (i + 4 >= len) return -1;
        for (let d = 1; d <= 4; d++) {
          const h = text.charCodeAt(i + d);
          if (!((h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102))) return -1;
        }
        i += 5;
      } else {
        return -1;
      }
      continue;
    }
    if (c < 128) {
      if (PROP_KEY_UNSAFE_TABLE[c]) {
        safePropKey = false;
        if (c === 127) safePropVal = false;
      }
    } else if (c >= 0x2028) {
      if (c === 0x2028 || c === 0x2029 || c === 0xfeff || (c >= 0xd800 && c <= 0xdfff)) {
        safePropVal = false;
        safePropKey = false;
      }
    }
    i++;
  }
  return -1;
}

function scanStrictJsonNumberEnd(text, start, len) {
  let i = start;
  if (i < len && text.charCodeAt(i) === 45) i++;
  if (i >= len) return -1;
  const c0 = text.charCodeAt(i);
  if (c0 === 48) {
    i++;
    if (i < len) {
      const next = text.charCodeAt(i);
      if (next >= 48 && next <= 57) return -1;
    }
  } else if (c0 >= 49 && c0 <= 57) {
    i++;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  } else {
    return -1;
  }
  if (i < len && text.charCodeAt(i) === 46) {
    i++;
    if (i >= len) return -1;
    const f0 = text.charCodeAt(i);
    if (f0 < 48 || f0 > 57) return -1;
    i++;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
  }
  if (i < len) {
    const e = text.charCodeAt(i);
    if (e === 101 || e === 69) {
      i++;
      if (i < len && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i++;
      if (i >= len) return -1;
      const e0 = text.charCodeAt(i);
      if (e0 < 48 || e0 > 57) return -1;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c < 48 || c > 57) break;
        i++;
      }
    }
  }
  return i;
}

/**
 * Single-pass zero-object, zero-slice streaming strict-JSON to `.properties` flattener.
 * Writes directly into a typed byte/code-unit buffer and preserves exact number literals.
 * Returns `null` on invalid/lenient JSON, non-container roots, duplicate object keys, or array-index keys
 * so the caller can fall back to full parsing with identical semantics.
 */
export function tryJsonToProperties(text) {
  const len = text.length;
  let i = skipJsonWs(text, 0, len);
  if (i >= len) return null;
  const rootCode = text.charCodeAt(i);
  if (rootCode !== 123 && rootCode !== 91) return null; // non-container root -> fallback throws PROPERTIES_NON_CONTAINER

  let wide = /[^\x00-\x7f]/.test(text);
  let maxLength = maxTypedOutputLength(wide);
  let output = new (wide ? Uint16Array : Uint8Array)(Math.min(maxLength, Math.max(64, Math.ceil(len * 1.9))));
  let used = 0;
  let prefixBuf = new (wide ? Uint16Array : Uint8Array)(4096);
  let currentPrefixLen = 0;

  function upgradeToWide(neededOutput) {
    wide = true;
    maxLength = maxTypedOutputLength(true);
    if (neededOutput > maxLength) {
      throw new RangeError('Formatted Properties exceeds the maximum string length');
    }
    const grownOut = new Uint16Array(Math.min(maxLength, Math.max(neededOutput, Math.ceil(output.length * 1.5))));
    grownOut.set(output.subarray(0, used));
    output = grownOut;
    const widePrefix = new Uint16Array(prefixBuf.length);
    widePrefix.set(prefixBuf);
    prefixBuf = widePrefix;
  }

  function reserve(count) {
    const needed = used + count;
    if (needed > maxLength) {
      throw new RangeError('Formatted Properties exceeds the maximum string length');
    }
    if (needed <= output.length) return;
    const BufferType = wide ? Uint16Array : Uint8Array;
    const grown = new BufferType(Math.min(maxLength, Math.max(needed, Math.ceil(output.length * 1.5))));
    grown.set(output.subarray(0, used));
    output = grown;
  }

  function reservePrefix(needed) {
    if (needed <= prefixBuf.length) return;
    const BufferType = wide ? Uint16Array : Uint8Array;
    const grown = new BufferType(Math.max(needed, prefixBuf.length * 2));
    grown.set(prefixBuf);
    prefixBuf = grown;
  }

  function writePrefixToOutput() {
    if (currentPrefixLen <= 128) {
      for (let p = 0; p < currentPrefixLen; p++) output[used++] = prefixBuf[p];
    } else {
      output.set(prefixBuf.subarray(0, currentPrefixLen), used);
      used += currentPrefixLen;
    }
  }

  function writeStringToPrefix(baseLen, addDot, str) {
    const n = str.length;
    if (!wide) {
      for (let p = 0; p < n; p++) {
        if (str.charCodeAt(p) > 0x7f) {
          upgradeToWide(used);
          break;
        }
      }
    }
    const needed = baseLen + (addDot ? 1 : 0) + n;
    reservePrefix(needed);
    let pos = baseLen;
    if (addDot) prefixBuf[pos++] = 46; // '.'
    for (let p = 0; p < n; p++) prefixBuf[pos++] = str.charCodeAt(p);
    currentPrefixLen = pos;
  }

  function writeStringToOutput(str) {
    const n = str.length;
    if (!wide) {
      for (let p = 0; p < n; p++) {
        if (str.charCodeAt(p) > 0x7f) {
          upgradeToWide(used + n);
          break;
        }
      }
    }
    reserve(n);
    for (let p = 0; p < n; p++) output[used++] = str.charCodeAt(p);
  }

  const digitScratch = new Uint8Array(12);
  function writeArrayIndexToPrefix(baseLen, idx) {
    reservePrefix(baseLen + 14);
    let pos = baseLen;
    prefixBuf[pos++] = 91; // '['
    if (idx < 10) {
      prefixBuf[pos++] = 48 + idx;
    } else if (idx < 100) {
      const tens = (idx / 10) | 0;
      prefixBuf[pos++] = 48 + tens;
      prefixBuf[pos++] = 48 + (idx - tens * 10);
    } else if (idx < 1000) {
      const hundreds = (idx / 100) | 0;
      const rem = idx - hundreds * 100;
      const tens = (rem / 10) | 0;
      prefixBuf[pos++] = 48 + hundreds;
      prefixBuf[pos++] = 48 + tens;
      prefixBuf[pos++] = 48 + (rem - tens * 10);
    } else {
      let d = 0;
      let v = idx;
      while (v > 0) {
        digitScratch[d++] = 48 + (v % 10);
        v = Math.floor(v / 10);
      }
      while (d > 0) prefixBuf[pos++] = digitScratch[--d];
    }
    prefixBuf[pos++] = 93; // ']'
    currentPrefixLen = pos;
  }

  // Parallel arrays for stack frames avoid per-frame object allocation.
  const frameIsArray = [];
  const framePrefixLen = [];
  const frameIndex = [];
  const frameKeyCount = [];
  const frameKeySets = [];
  const setPool = [];
  let keyRanges = new Int32Array(32 * 16);
  let depth = 0;

  function ensureKeyRangeCapacity(d) {
    const needed = (d + 1) * 32;
    if (needed <= keyRanges.length) return;
    const grown = new Int32Array(Math.max(needed, keyRanges.length * 2));
    grown.set(keyRanges);
    keyRanges = grown;
  }

  function recordPlainKey(d, kStart, kEnd) {
    const set = frameKeySets[d];
    if (set) {
      const str = text.slice(kStart, kEnd);
      if (set.has(str)) return false;
      set.add(str);
      return true;
    }
    const count = frameKeyCount[d];
    const base = d * 32;
    const kLen = kEnd - kStart;
    for (let k = 0; k < count; k++) {
      const s = keyRanges[base + k * 2];
      const e = keyRanges[base + k * 2 + 1];
      if (e - s !== kLen) continue;
      if (regionMatches(text, s, kStart, kLen)) return false;
    }
    if (count < 16) {
      ensureKeyRangeCapacity(d);
      keyRanges[base + count * 2] = kStart;
      keyRanges[base + count * 2 + 1] = kEnd;
      frameKeyCount[d] = count + 1;
      return true;
    }
    const promoted = setPool.length > 0 ? setPool.pop() : new Set();
    for (let k = 0; k < count; k++) {
      promoted.add(text.slice(keyRanges[base + k * 2], keyRanges[base + k * 2 + 1]));
    }
    promoted.add(text.slice(kStart, kEnd));
    frameKeySets[d] = promoted;
    frameKeyCount[d] = count + 1;
    return true;
  }

  function recordDecodedKey(d, keyStr) {
    let set = frameKeySets[d];
    if (!set) {
      set = setPool.length > 0 ? setPool.pop() : new Set();
      const count = frameKeyCount[d];
      const base = d * 32;
      for (let k = 0; k < count; k++) {
        set.add(text.slice(keyRanges[base + k * 2], keyRanges[base + k * 2 + 1]));
      }
      frameKeySets[d] = set;
    }
    if (set.has(keyStr)) return false;
    set.add(keyStr);
    frameKeyCount[d]++;
    return true;
  }

  function popFrame() {
    depth--;
    const set = frameKeySets[depth];
    if (set) {
      set.clear();
      setPool.push(set);
      frameKeySets[depth] = null;
    }
  }

  const strOut = { start: 0, end: 0, escaped: false, safePropVal: false, safePropKey: false };
  let state = 0; // 0 = expect value, 1 = expect object key, 2 = after value

  while (true) {
    if (state === 2) {
      i = skipJsonWs(text, i, len);
      if (depth === 0) {
        if (i !== len) return null;
        break;
      }
      const topIdx = depth - 1;
      const ch = i < len ? text.charCodeAt(i) : -1;
      if (ch === 44) { // ','
        i = skipJsonWs(text, i + 1, len);
        if (frameIsArray[topIdx]) {
          writeArrayIndexToPrefix(framePrefixLen[topIdx], ++frameIndex[topIdx]);
          state = 0;
        } else {
          state = 1;
        }
        continue;
      }
      if ((frameIsArray[topIdx] && ch === 93) || (!frameIsArray[topIdx] && ch === 125)) {
        i++;
        popFrame();
        continue;
      }
      return null;
    }

    if (state === 1) {
      if (i >= len || text.charCodeAt(i) !== 34) return null;
      const next = scanStrictJsonStringRange(text, i, len, strOut);
      if (next < 0) return null;
      const topIdx = depth - 1;
      const baseLen = framePrefixLen[topIdx];

      if (!strOut.escaped) {
        const kStart = strOut.start;
        const kEnd = strOut.end;
        const kLen = kEnd - kStart;
        if (kLen > 0) {
          const k0 = text.charCodeAt(kStart);
          if (k0 >= 48 && k0 <= 57 && isArrayIndexRangeProps(text, kStart, kEnd)) return null;
        }
        if (!recordPlainKey(topIdx, kStart, kEnd)) return null;
        i = skipJsonWs(text, next, len);
        if (i >= len || text.charCodeAt(i) !== 58) return null;
        i = skipJsonWs(text, i + 1, len);

        if (strOut.safePropKey) {
          const addDot = baseLen > 0;
          reservePrefix(baseLen + (addDot ? 1 : 0) + kLen);
          let pos = baseLen;
          if (addDot) prefixBuf[pos++] = 46;
          for (let p = kStart; p < kEnd; p++) prefixBuf[pos++] = text.charCodeAt(p);
          currentPrefixLen = pos;
        } else {
          const escaped = escapePropertyKey(text.slice(kStart, kEnd), baseLen === 0);
          writeStringToPrefix(baseLen, baseLen > 0, escaped);
        }
      } else {
        let keyStr;
        try { keyStr = JSON.parse(text.slice(i, next)); } catch { return null; }
        if (keyStr.length > 0) {
          const k0 = keyStr.charCodeAt(0);
          if (k0 >= 48 && k0 <= 57 && isArrayIndexRangeProps(keyStr, 0, keyStr.length)) return null;
        }
        if (!recordDecodedKey(topIdx, keyStr)) return null;
        i = skipJsonWs(text, next, len);
        if (i >= len || text.charCodeAt(i) !== 58) return null;
        i = skipJsonWs(text, i + 1, len);

        const escaped = escapePropertyKey(keyStr, baseLen === 0);
        writeStringToPrefix(baseLen, baseLen > 0, escaped);
      }
      state = 0;
      continue;
    }

    // state === 0: expect value
    if (i >= len) return null;
    const c = text.charCodeAt(i);
    if (c === 123) { // '{'
      i = skipJsonWs(text, i + 1, len);
      if (i < len && text.charCodeAt(i) === 125) {
        i++;
        state = 2;
        continue;
      }
      frameIsArray[depth] = false;
      framePrefixLen[depth] = currentPrefixLen;
      frameIndex[depth] = 0;
      frameKeyCount[depth] = 0;
      frameKeySets[depth] = null;
      depth++;
      state = 1;
      continue;
    }

    if (c === 91) { // '['
      i = skipJsonWs(text, i + 1, len);
      if (i < len && text.charCodeAt(i) === 93) {
        i++;
        state = 2;
        continue;
      }
      frameIsArray[depth] = true;
      framePrefixLen[depth] = currentPrefixLen;
      frameIndex[depth] = 0;
      frameKeyCount[depth] = 0;
      frameKeySets[depth] = null;
      depth++;
      reservePrefix(currentPrefixLen + 3);
      prefixBuf[currentPrefixLen++] = 91; // '['
      prefixBuf[currentPrefixLen++] = 48; // '0'
      prefixBuf[currentPrefixLen++] = 93; // ']'
      state = 0;
      continue;
    }

    if (c === 34) { // '"'
      const next = scanStrictJsonStringRange(text, i, len, strOut);
      if (next < 0) return null;
      if (strOut.safePropVal) {
        const vStart = strOut.start;
        const vEnd = strOut.end;
        reserve(currentPrefixLen + (vEnd - vStart) + 2);
        writePrefixToOutput();
        output[used++] = 61; // '='
        for (let p = vStart; p < vEnd; p++) output[used++] = text.charCodeAt(p);
        output[used++] = 10; // '\n'
      } else {
        let raw;
        if (!strOut.escaped) {
          raw = text.slice(strOut.start, strOut.end);
        } else {
          try { raw = JSON.parse(text.slice(i, next)); } catch { return null; }
        }
        const escapedVal = escapePropertyValue(raw);
        reserve(currentPrefixLen + 1);
        writePrefixToOutput();
        output[used++] = 61; // '='
        writeStringToOutput(escapedVal);
        reserve(1);
        output[used++] = 10; // '\n'
      }
      i = next;
      state = 2;
      continue;
    }

    if (c === 45 || (c >= 48 && c <= 57)) {
      const end = scanStrictJsonNumberEnd(text, i, len);
      if (end < 0) return null;
      reserve(currentPrefixLen + (end - i) + 2);
      writePrefixToOutput();
      output[used++] = 61; // '='
      for (let p = i; p < end; p++) output[used++] = text.charCodeAt(p);
      output[used++] = 10; // '\n'
      i = end;
      state = 2;
      continue;
    }

    if (c === 116 && text.charCodeAt(i + 1) === 114 && text.charCodeAt(i + 2) === 117 && text.charCodeAt(i + 3) === 101) {
      i += 4;
      reserve(currentPrefixLen + 6);
      writePrefixToOutput();
      output[used++] = 61; output[used++] = 116; output[used++] = 114; output[used++] = 117; output[used++] = 101; output[used++] = 10;
      state = 2;
      continue;
    }
    if (c === 102 && text.charCodeAt(i + 1) === 97 && text.charCodeAt(i + 2) === 108 && text.charCodeAt(i + 3) === 115 && text.charCodeAt(i + 4) === 101) {
      i += 5;
      reserve(currentPrefixLen + 7);
      writePrefixToOutput();
      output[used++] = 61; output[used++] = 102; output[used++] = 97; output[used++] = 108; output[used++] = 115; output[used++] = 101; output[used++] = 10;
      state = 2;
      continue;
    }
    if (c === 110 && text.charCodeAt(i + 1) === 117 && text.charCodeAt(i + 2) === 108 && text.charCodeAt(i + 3) === 108) {
      i += 4;
      reserve(currentPrefixLen + 6);
      writePrefixToOutput();
      output[used++] = 61; output[used++] = 110; output[used++] = 117; output[used++] = 108; output[used++] = 108; output[used++] = 10;
      state = 2;
      continue;
    }

    return null;
  }

  if (used === 0) return '';
  return decodeTypedOutput(output, used, wide);
}
