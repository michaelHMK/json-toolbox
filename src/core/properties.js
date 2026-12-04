import { appendJsonPath } from './json-path.js';
import { stringifyJsonData } from './json.js';
import { errorLocationAtPosition } from './parse-error.js';
import { emitYaml } from './yaml-emit.js';

export const PROPERTIES_MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_LENGTH = 0x1fffffe8;
const CHUNK_FLUSH_SIZE = 65536;
const MAX_ARRAY_INDEX = 10000;
const MAX_PATH_DEPTH = 1000;
const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;
const JSON_NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const UNSET_SLOT = Symbol('unset');

function exceedsUtf8Bytes(str, maxBytes) {
  if (str.length > maxBytes) return true;
  if (str.length <= Math.floor(maxBytes / 3)) return false;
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

function parsePlainKeySegments(text, keyStartPos, keyEnd, segTypes, segValues) {
  if (keyStartPos >= keyEnd) {
    throw propertiesError(text, keyStartPos, 'INVALID_PROPERTIES', 'Missing property key');
  }

  let segCount = 0;
  let segStart = keyStartPos;
  let afterBracket = false;
  let trailingDot = false;

  for (let k = keyStartPos; k < keyEnd; k++) {
    const code = text.charCodeAt(k);
    if (code === 46) { // '.'
      if (k > segStart) {
        segTypes[segCount] = 0;
        segValues[segCount++] = text.slice(segStart, k);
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
      segStart = k + 1;
      continue;
    }

    if (code === 91) { // '['
      if (k > segStart) {
        segTypes[segCount] = 0;
        segValues[segCount++] = text.slice(segStart, k);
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
        segValues[segCount++] = index;
      } else {
        segTypes[segCount] = 0;
        segValues[segCount++] = text.slice(k + 1, closePos);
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
    segValues[segCount++] = text.slice(segStart, keyEnd);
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

function assignSegments(rootRef, segTypes, segValues, segCount, value, numberLiteral, numberLiterals, sparseArrays, text, keyStartPos) {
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

  let current = rootRef.data;
  const lastIdx = segCount - 1;

  for (let s = 0; s < segCount; s++) {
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
        if (numberLiteral !== null) {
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
        if (numberLiteral !== null) {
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
      }
    }
  }
}

/**
 * Parse Java / Spring `.properties` text into a structured JS object/array plus
 * preserved `numberLiterals` keyed by JSON Pointer.
 */
export function parseProperties(text, { inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  if (typeof text === 'string' && exceedsUtf8Bytes(text, maxInputBytes)) {
    throw propertiesError(text, 0, 'PROPERTIES_INPUT_TOO_LARGE', 'Properties input exceeds the maximum supported size');
  }

  const len = text.length;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;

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
  const numberLiterals = Object.create(null);
  const sparseArrays = new Set();
  const segTypes = [];
  const segValues = [];

  while (i < len) {
    // Skip leading whitespace on physical line.
    while (i < len && isInlineWs(text.charCodeAt(i))) i++;
    if (i >= len) break;
    if (skipLineBreak()) continue;

    // Comment lines starting with # or ! ignore trailing backslashes per Java Properties spec.
    const first = text.charCodeAt(i);
    if (first === 35 || first === 33) {
      while (i < len && !isLineBreak(text.charCodeAt(i))) i++;
      skipLineBreak();
      continue;
    }

    const keyStartPos = i;
    let hasKeyEscape = false;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 10 || code === 13 || code === 32 || code === 9 || code === 12 || code === 61 || code === 58) break;
      if (code === 92) {
        hasKeyEscape = true;
        break;
      }
      i++;
    }

    let segCount;
    if (!hasKeyEscape) {
      segCount = parsePlainKeySegments(text, keyStartPos, i, segTypes, segValues);
    } else {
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
      segCount = parseEscapedKeySegments(keyChars, keyEscs, keyPos, keyStartPos, text, segTypes, segValues);
    }

    // Skip whitespace (and line continuations) before optional '=' or ':' separator.
    while (i < len) {
      if (isInlineWs(text.charCodeAt(i))) {
        i++;
        continue;
      }
      if (skipContinuationIfPresent()) continue;
      break;
    }

    if (i < len && (text.charCodeAt(i) === 61 || text.charCodeAt(i) === 58)) {
      i++; // consume single separator
      while (i < len) {
        if (isInlineWs(text.charCodeAt(i))) {
          i++;
          continue;
        }
        if (skipContinuationIfPresent()) continue;
        break;
      }
    }

    // Read value until end of logical line.
    let rawValue = '';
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

    let value = rawValue;
    let numberLiteral = null;
    if (inferTypes && rawValue.length > 0) {
      const c0 = rawValue.charCodeAt(0);
      if (c0 === 116 && rawValue === 'true') {
        value = true;
      } else if (c0 === 102 && rawValue === 'false') {
        value = false;
      } else if (c0 === 110 && rawValue === 'null') {
        value = null;
      } else if (((c0 >= 48 && c0 <= 57) || c0 === 45) && JSON_NUMBER_RE.test(rawValue)) {
        const num = Number(rawValue);
        value = num;
        if (!Number.isFinite(num) || rawValue !== String(num)) numberLiteral = rawValue;
      }
    }

    assignSegments(rootRef, segTypes, segValues, segCount, value, numberLiteral, numberLiterals, sparseArrays, text, keyStartPos);
  }

  for (const arr of sparseArrays) {
    for (let k = 0; k < arr.length; k++) {
      if (arr[k] === UNSET_SLOT) arr[k] = null;
    }
  }

  return {
    data: rootRef.data === null ? {} : rootRef.data,
    numberLiterals,
  };
}

/**
 * Parse `.properties` text and serialize to formatted JSON preserving number literals.
 */
export function propertiesToJson(text, { indent = '2', inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  const { data, numberLiterals } = parseProperties(text, { inferTypes, maxInputBytes });
  return {
    text: stringifyJsonData(data, { indent, numberLiterals }),
  };
}

/**
 * Parse `.properties` text and emit clean YAML 1.2 preserving number literals.
 */
export function propertiesToYaml(text, { inferTypes = true, maxInputBytes = PROPERTIES_MAX_INPUT_BYTES } = {}) {
  const { data, numberLiterals } = parseProperties(text, { inferTypes, maxInputBytes });
  return {
    text: emitYaml(data, { numberLiterals }),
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
