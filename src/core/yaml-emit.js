import { appendJsonPath } from './json-path.js';

const MAX_OUTPUT_LENGTH = 0x1fffffe8;
const UTF16_DECODE_CHUNK = 16 * 1024 * 1024;
const UTF16_ENCODING = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 'utf-16le' : 'utf-16be';
const CHUNK_FLUSH_SIZE = 65536;

// Numeric-looking scalars across YAML 1.1 and 1.2 (including underscores, leading zeros, octals, hex, binary, sexagesimal, inf/nan).
const NUMERIC_SCALAR_RE = /^[+-]?(?:0|[1-9][0-9_]*|0[0-9_]+)(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?$|^[+-]?\.[0-9_]+(?:[eE][+-]?[0-9_]+)?$|^[+-]?0[xXoObB][0-9a-fA-F_]+$|^[+-]?\.(?:inf|infinity|nan)$|^[+-]?[0-9]+(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/i;
// YAML 1.1 timestamp strings (PyYAML resolves unquoted ISO dates/times to datetime objects).
const TIMESTAMP_SCALAR_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:[tT \t]\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d{2})?))?)?$/;

// Fast ASCII lookup table for YAML indicator start chars.
const INDICATOR_START_TABLE = new Uint8Array(128);
for (const ch of "-?:,[]{}#&*!|>'\"%@`") INDICATOR_START_TABLE[ch.charCodeAt(0)] = 1;

function isWhitespaceCode(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
    || code === 0x0b || code === 0x0c || code === 0x00a0
    || code === 0x2028 || code === 0x2029 || code === 0xfeff;
}

function quoteDoubleString(str) {
  let out = '"';
  let runStart = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    let esc = null;
    if (code === 34) esc = '\\"';
    else if (code === 92) esc = '\\\\';
    else if (code === 0) esc = '\\0';
    else if (code === 7) esc = '\\a';
    else if (code === 8) esc = '\\b';
    else if (code === 9) esc = '\\t';
    else if (code === 10) esc = '\\n';
    else if (code === 11) esc = '\\v';
    else if (code === 12) esc = '\\f';
    else if (code === 13) esc = '\\r';
    else if (code === 0x1b) esc = '\\e';
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
      || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
      esc = '\\u' + code.toString(16).padStart(4, '0');
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
          continue;
        }
      }
      esc = '\\u' + code.toString(16).padStart(4, '0');
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      esc = '\\u' + code.toString(16).padStart(4, '0');
    }
    if (esc !== null) {
      if (i > runStart) out += str.slice(runStart, i);
      out += esc;
      runStart = i + 1;
    }
  }
  if (runStart < str.length) out += str.slice(runStart);
  return out + '"';
}

function lowerAscii(c) {
  return c >= 65 && c <= 90 ? c + 32 : c;
}

// Zero-allocation check for YAML 1.1 + 1.2 reserved words:
// true, false, null, yes, no, on, off, y, n, ~, =, <<
function isReservedYamlWord(text, start, len) {
  const c0 = text.charCodeAt(start);
  if (len === 1) {
    return c0 === 126 || c0 === 61 || c0 === 121 || c0 === 89 || c0 === 110 || c0 === 78;
  }
  if (len === 2) {
    if (c0 === 60) return text.charCodeAt(start + 1) === 60;
    const l0 = lowerAscii(c0);
    const l1 = lowerAscii(text.charCodeAt(start + 1));
    return (l0 === 110 && l1 === 111) || (l0 === 111 && l1 === 110); // no, on
  }
  if (len === 3) {
    const l0 = lowerAscii(c0);
    if (l0 === 121) return lowerAscii(text.charCodeAt(start + 1)) === 101 && lowerAscii(text.charCodeAt(start + 2)) === 115; // yes
    if (l0 === 111) return lowerAscii(text.charCodeAt(start + 1)) === 102 && lowerAscii(text.charCodeAt(start + 2)) === 102; // off
    return false;
  }
  if (len === 4) {
    const l0 = lowerAscii(c0);
    if (l0 === 116) { // true
      return lowerAscii(text.charCodeAt(start + 1)) === 114
        && lowerAscii(text.charCodeAt(start + 2)) === 117
        && lowerAscii(text.charCodeAt(start + 3)) === 101;
    }
    if (l0 === 110) { // null
      return lowerAscii(text.charCodeAt(start + 1)) === 117
        && lowerAscii(text.charCodeAt(start + 2)) === 108
        && lowerAscii(text.charCodeAt(start + 3)) === 108;
    }
    return false;
  }
  if (len === 5) {
    return lowerAscii(c0) === 102 // false
      && lowerAscii(text.charCodeAt(start + 1)) === 97
      && lowerAscii(text.charCodeAt(start + 2)) === 108
      && lowerAscii(text.charCodeAt(start + 3)) === 115
      && lowerAscii(text.charCodeAt(start + 4)) === 101;
  }
  return false;
}

function isNumericOrTimestampRange(text, start, end) {
  const len = end - start;
  const c0 = text.charCodeAt(start);
  if (!((c0 >= 48 && c0 <= 57) || c0 === 43 || c0 === 45 || c0 === 46)) return false;
  // Quick scan to reject strings like IP addresses (10.0.0.1) without slicing or regex.
  let dots = 0;
  let hasNonNumericChar = false;
  let hasDash = false;
  for (let p = start + 1; p < end; p++) {
    const c = text.charCodeAt(p);
    if (c >= 48 && c <= 57) continue;
    if (c === 46) {
      if (++dots > 1) return false;
      continue;
    }
    if (c === 45) { hasDash = true; continue; }
    if (c === 95 || c === 43 || c === 58 || c === 32 || c === 9
      || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      hasNonNumericChar = true;
      continue;
    }
    return false;
  }
  if (dots <= 1 && !hasNonNumericChar && !hasDash && c0 >= 48 && c0 <= 57) {
    // Pure digits with at most one '.' (e.g. 0123, 1.25) is always numeric in YAML.
    return true;
  }
  const slice = text.slice(start, end);
  return NUMERIC_SCALAR_RE.test(slice) || (len >= 8 && c0 >= 48 && c0 <= 57 && TIMESTAMP_SCALAR_RE.test(slice));
}

/**
 * Classify a decoded single-line range `[start, end)` in `text` for YAML quoting without slicing:
 *   0 = safe plain scalar (copy raw range directly)
 *   1 = single-quoted with no internal `'`
 *   2 = single-quoted containing internal `'`
 *   3 = requires double-quoted escaping (control/special/surrogate chars)
 */
export function classifyYamlRange(text, start, end) {
  const len = end - start;
  if (len === 0) return 1;
  const c0 = text.charCodeAt(start);
  const cLast = text.charCodeAt(end - 1);
  let needsQuote = isWhitespaceCode(c0)
    || isWhitespaceCode(cLast)
    || (c0 < 128 && INDICATOR_START_TABLE[c0] === 1)
    || cLast === 58
    || (len >= 3 && ((c0 === 45 && text.charCodeAt(start + 1) === 45 && text.charCodeAt(start + 2) === 45)
      || (c0 === 46 && text.charCodeAt(start + 1) === 46 && text.charCodeAt(start + 2) === 46)));

  let hasSingleQuote = false;
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
      || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
      return 3;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= end) return 3;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return 3;
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return 3;
    if (code === 39) hasSingleQuote = true;
    if (!needsQuote) {
      if (code === 58 && i + 1 < end) {
        const next = text.charCodeAt(i + 1);
        if (next === 32 || next === 9) needsQuote = true;
      } else if ((code === 32 || code === 9) && i + 1 < end && text.charCodeAt(i + 1) === 35) {
        needsQuote = true;
      }
    }
  }

  if (!needsQuote) {
    if (len <= 5 && isReservedYamlWord(text, start, len)) {
      needsQuote = true;
    } else if (isNumericOrTimestampRange(text, start, end)) {
      needsQuote = true;
    }
  }

  if (!needsQuote) return 0;
  return hasSingleQuote ? 2 : 1;
}

export function formatSingleLineString(str) {
  const kind = classifyYamlRange(str, 0, str.length);
  if (kind === 0) return str;
  if (kind === 1) return "'" + str + "'";
  if (kind === 2) return "'" + str.replace(/'/g, "''") + "'";
  return quoteDoubleString(str);
}

export { quoteDoubleString, canUseBlockScalar, emitBlockScalar };

function canUseBlockScalar(str) {
  if (!str.includes('\n')) return false;
  // Trailing spaces on any line (and whitespace-only lines with explicit indent)
  // are fragile across YAML parsers and whitespace-trimming editors; use double quotes.
  if (str.endsWith(' ') || str.includes(' \n')) return false;
  let hasVisible = false;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 10) continue;
    // Block scalars chomp trailing whitespace-only lines cleanly only when visible content exists;
    // strings composed purely of spaces and newlines (e.g. " \n", " \n ") fall back to double quotes.
    if (code !== 32) hasVisible = true;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
      || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
      return false;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return false;
      const low = str.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return hasVisible;
}

function emitBlockScalar(str, contentIndentStr) {
  let chomp = '-';
  let body = str;
  if (str.endsWith('\n\n')) {
    chomp = '+';
    body = str.slice(0, -1);
  } else if (str.endsWith('\n')) {
    chomp = '';
    body = str.slice(0, -1);
  }

  const lines = body.split('\n');
  let needsIndentIndicator = false;
  let sawFirstNonEmpty = false;
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (line.length > 0 && !sawFirstNonEmpty) {
      sawFirstNonEmpty = true;
      if (line.charCodeAt(0) === 32) {
        needsIndentIndicator = true;
      }
      break;
    }
  }

  const header = '|' + (needsIndentIndicator ? '2' : '') + chomp;
  const parts = [header, '\n'];
  for (let k = 0; k < lines.length; k++) {
    if (lines[k].length > 0) parts.push(contentIndentStr, lines[k]);
    parts.push('\n');
  }
  return parts.join('');
}

/**
 * Emit YAML 1.2 (also safe for YAML 1.1 readers) from parsed JSON data and
 * preserved `numberLiterals` (or a per-container `literalContainers` WeakMap).
 * Uses iterative traversal and chunked output.
 */
export function emitYaml(data, { numberLiterals = null, literalContainers = null } = {}) {
  const hasPathLiterals = !literalContainers && Boolean(numberLiterals && Object.keys(numberLiterals).length > 0);
  const indentCache = [''];
  function indentOf(level) {
    while (indentCache.length <= level) {
      indentCache.push(indentCache[indentCache.length - 1] + '  ');
    }
    return indentCache[level];
  }

  const chunks = [];
  let buf = '';
  let totalLength = 0;
  function flushBuf() {
    if (totalLength + buf.length > MAX_OUTPUT_LENGTH) {
      throw new RangeError('Formatted YAML exceeds the maximum string length');
    }
    totalLength += buf.length;
    chunks.push(buf);
    buf = '';
  }
  function pushChunk(text) {
    if (!text) return;
    if (text.length >= CHUNK_FLUSH_SIZE) {
      if (buf.length > 0) flushBuf();
      if (totalLength + text.length > MAX_OUTPUT_LENGTH) {
        throw new RangeError('Formatted YAML exceeds the maximum string length');
      }
      totalLength += text.length;
      chunks.push(text);
      return;
    }
    buf += text;
    if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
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

  function formatNumber(value, containerLits, key) {
    if (containerLits) {
      const literal = containerLits.get(key);
      if (literal !== undefined) return literal;
    } else if (hasPathLiterals) {
      const literal = numberLiterals[currentPath()];
      if (literal !== undefined) return literal;
    }
    if (Object.is(value, -0)) return '-0';
    return String(value);
  }

  function emitScalarValue(value, contentIndentLevel, containerLits, key) {
    if (value === null) return 'null\n';
    if (typeof value === 'boolean') return value ? 'true\n' : 'false\n';
    if (typeof value === 'number') return formatNumber(value, containerLits, key) + '\n';
    if (typeof value === 'string') {
      if (value.indexOf('\n') !== -1 && canUseBlockScalar(value)) {
        return emitBlockScalar(value, indentOf(contentIndentLevel));
      }
      return formatSingleLineString(value) + '\n';
    }
    return quoteDoubleString(String(value)) + '\n';
  }

  if (data === null || typeof data !== 'object') {
    return emitScalarValue(data, 1, null, null);
  }
  const rootIsArray = Array.isArray(data);
  const rootKeys = rootIsArray ? null : Object.keys(data);
  const rootLength = rootIsArray ? data.length : rootKeys.length;
  if (rootLength === 0) {
    return rootIsArray ? '[]\n' : '{}\n';
  }

  // Frame: { value, isArray, keys, index, length, indentLevel, pathDepth, inlineFirstKey, lits }
  const stack = [{
    value: data,
    isArray: rootIsArray,
    keys: rootKeys,
    index: 0,
    length: rootLength,
    indentLevel: 0,
    pathDepth: 0,
    inlineFirstKey: false,
    lits: literalContainers ? literalContainers.get(data) || null : null,
  }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.length) {
      stack.pop();
      if (hasPathLiterals) {
        pathLen = frame.pathDepth;
        if (encodedLen > pathLen + 1) encodedLen = pathLen + 1;
      }
      continue;
    }

    const idx = frame.index++;
    const indentStr = indentOf(frame.indentLevel);

    if (frame.isArray) {
      if (hasPathLiterals) setSegment(frame.pathDepth, idx);
      const item = frame.value[idx];
      if (item === null || typeof item !== 'object') {
        pushChunk(indentStr + '- ' + emitScalarValue(item, frame.indentLevel + 1, frame.lits, idx));
      } else {
        const childIsArray = Array.isArray(item);
        const childKeys = childIsArray ? null : Object.keys(item);
        const childLength = childIsArray ? item.length : childKeys.length;
        if (childLength === 0) {
          pushChunk(indentStr + (childIsArray ? '- []\n' : '- {}\n'));
        } else {
          const inlineFirstKey = !childIsArray;
          pushChunk(inlineFirstKey ? indentStr + '-' : indentStr + '-\n');
          stack.push({
            value: item,
            isArray: childIsArray,
            keys: childKeys,
            index: 0,
            length: childLength,
            indentLevel: frame.indentLevel + 1,
            pathDepth: frame.pathDepth + 1,
            inlineFirstKey,
            lits: literalContainers ? literalContainers.get(item) || null : null,
          });
        }
      }
    } else {
      const key = frame.keys[idx];
      if (hasPathLiterals) setSegment(frame.pathDepth, key);
      const child = frame.value[key];
      const formattedKey = key.indexOf('\n') !== -1 ? quoteDoubleString(key) : formatSingleLineString(key);
      const explicitKey = formattedKey.length > 1024;
      const isInlineFirst = idx === 0 && frame.inlineFirstKey;
      const keyPrefix = explicitKey
        ? (isInlineFirst ? '\n' : '') + indentStr + '? ' + formattedKey + '\n' + indentStr + ':'
        : (isInlineFirst ? ' ' + formattedKey + ':' : indentStr + formattedKey + ':');

      if (child === null || typeof child !== 'object') {
        pushChunk(keyPrefix + ' ' + emitScalarValue(child, frame.indentLevel + 1, frame.lits, key));
      } else {
        const childIsArray = Array.isArray(child);
        const childKeys = childIsArray ? null : Object.keys(child);
        const childLength = childIsArray ? child.length : childKeys.length;
        if (childLength === 0) {
          pushChunk(keyPrefix + (childIsArray ? ' []\n' : ' {}\n'));
        } else {
          pushChunk(keyPrefix + '\n');
          stack.push({
            value: child,
            isArray: childIsArray,
            keys: childKeys,
            index: 0,
            length: childLength,
            indentLevel: frame.indentLevel + 1,
            pathDepth: frame.pathDepth + 1,
            inlineFirstKey: false,
            lits: literalContainers ? literalContainers.get(child) || null : null,
          });
        }
      }
    }
  }

  if (buf.length > 0) flushBuf();
  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

function maxYamlOutputLength(wide) {
  return wide ? Math.min(MAX_OUTPUT_LENGTH, 0x0ffffff4) : MAX_OUTPUT_LENGTH;
}

function decodeYamlOutput(output, used, wide) {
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

function isArrayIndexRange(text, start, end) {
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

function isArrayIndexString(str) {
  return isArrayIndexRange(str, 0, str.length);
}

function skipWs(text, i, len) {
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 10 || c === 13 || c === 9) i++;
    else break;
  }
  return i;
}

function scanJsonStringRange(text, start, len, out) {
  let i = start + 1;
  let escaped = false;
  let plainCandidate = true;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      const sStart = start + 1;
      const sLen = i - sStart;
      out.start = sStart;
      out.end = i;
      out.escaped = escaped;
      if (!escaped && plainCandidate && sLen > 0) {
        const c0 = text.charCodeAt(sStart);
        const cLast = text.charCodeAt(i - 1);
        out.plainSafe = c0 !== 32
          && cLast !== 32
          && !(c0 < 128 && INDICATOR_START_TABLE[c0] === 1)
          && !((c0 >= 48 && c0 <= 57) || c0 === 43 || c0 === 45 || c0 === 46)
          && !(sLen <= 5 && isReservedYamlWord(text, sStart, sLen));
      } else {
        out.plainSafe = false;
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
    } else {
      if (plainCandidate) {
        if (c < 128) {
          if (c === 58 || c === 35 || c === 39 || c === 127) plainCandidate = false;
        } else if (c <= 0xa0 || c >= 0x2028) {
          plainCandidate = false;
        }
      }
      i++;
    }
  }
  return -1;
}

function scanJsonNumberEnd(text, start, len) {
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
 * Single-pass zero-object, zero-slice streaming strict-JSON to YAML 1.2 emitter.
 * Writes directly into a typed byte/code-unit buffer and preserves exact number literals.
 * Returns `null` on invalid/lenient JSON, duplicate object keys, or array-index object keys
 * so the caller can fall back to full parsing with identical semantics.
 */
export function tryJsonToYaml(text) {
  const len = text.length;
  let i = skipWs(text, 0, len);
  if (i >= len) return null;

  let wide = /[^\x00-\x7f]/.test(text);
  let maxLength = maxYamlOutputLength(wide);
  let output = new (wide ? Uint16Array : Uint8Array)(Math.min(maxLength, Math.max(64, Math.ceil(len * 1.35))));
  let used = 0;

  function upgradeToWide(needed) {
    wide = true;
    maxLength = maxYamlOutputLength(true);
    if (needed > maxLength) throw new RangeError('Formatted YAML exceeds the maximum string length');
    const grown = new Uint16Array(Math.min(maxLength, Math.max(needed, Math.ceil(output.length * 1.5))));
    grown.set(output.subarray(0, used));
    output = grown;
  }

  function reserve(count) {
    const needed = used + count;
    if (needed > maxLength) throw new RangeError('Formatted YAML exceeds the maximum string length');
    if (needed <= output.length) return;
    const BufferType = wide ? Uint16Array : Uint8Array;
    const grown = new BufferType(Math.min(maxLength, Math.max(needed, Math.ceil(output.length * 1.5))));
    grown.set(output.subarray(0, used));
    output = grown;
  }

  function writeSpaces(count) {
    if (count === 0) return;
    reserve(count);
    const end = used + count;
    while (used < end) output[used++] = 32;
  }

  function copyRange(start, end) {
    const count = end - start;
    reserve(count);
    for (let p = start; p < end; p++) output[used++] = text.charCodeAt(p);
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

  function writeYamlRangeToBuf(start, end) {
    const kind = classifyYamlRange(text, start, end);
    if (kind === 0) {
      copyRange(start, end);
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

  const indentCache = [''];
  function indentOf(level) {
    while (indentCache.length <= level) {
      indentCache.push(indentCache[indentCache.length - 1] + '  ');
    }
    return indentCache[level];
  }

  // Parallel arrays for stack frames avoid per-frame object allocation.
  const frameIsArray = [];
  const frameIndent = [];
  const frameInlineFirst = [];
  const frameKeyCount = [];
  const frameKeySets = [];
  const setPool = [];
  let keyRanges = new Int32Array(32 * 16); // 16 pairs of (start, end) per depth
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
    const k0 = kLen > 0 ? text.charCodeAt(kStart) : -1;
    for (let k = 0; k < count; k++) {
      const s = keyRanges[base + k * 2];
      const e = keyRanges[base + k * 2 + 1];
      if (e - s !== kLen) continue;
      if (kLen > 0 && text.charCodeAt(s) !== k0) continue;
      let match = true;
      for (let p = 1; p < kLen; p++) {
        if (text.charCodeAt(s + p) !== text.charCodeAt(kStart + p)) {
          match = false;
          break;
        }
      }
      if (match) return false;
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
    const str = text.slice(kStart, kEnd);
    promoted.add(str);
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

  const strOut = { start: 0, end: 0, escaped: false, plainSafe: false };
  let state = 0; // 0 = expect value, 1 = expect object key, 2 = after value
  let hasLeading = false;
  let pendingFromArray = false;
  let pendingContentIndent = 1;

  while (true) {
    if (state === 2) {
      i = skipWs(text, i, len);
      if (depth === 0) {
        if (i !== len) return null;
        break;
      }
      const topIdx = depth - 1;
      const ch = i < len ? text.charCodeAt(i) : -1;
      if (ch === 44) { // ','
        i = skipWs(text, i + 1, len);
        if (frameIsArray[topIdx]) {
          const lvl = frameIndent[topIdx];
          reserve(lvl * 2 + 1);
          const endSp = used + lvl * 2;
          while (used < endSp) output[used++] = 32;
          output[used++] = 45; // '-'
          hasLeading = true;
          pendingFromArray = true;
          pendingContentIndent = lvl + 1;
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
      const next = scanJsonStringRange(text, i, len, strOut);
      if (next < 0) return null;
      const topIdx = depth - 1;
      const isInlineFirst = frameKeyCount[topIdx] === 0 && frameInlineFirst[topIdx];
      const lvl = frameIndent[topIdx];

      if (!strOut.escaped) {
        const kStart = strOut.start;
        const kEnd = strOut.end;
        const kLen = kEnd - kStart;
        if (kLen > 0) {
          const k0 = text.charCodeAt(kStart);
          if (k0 >= 48 && k0 <= 57 && isArrayIndexRange(text, kStart, kEnd)) return null;
        }
        if (!recordPlainKey(topIdx, kStart, kEnd)) return null;
        i = skipWs(text, next, len);
        if (i >= len || text.charCodeAt(i) !== 58) return null;
        i = skipWs(text, i + 1, len);

        if (strOut.plainSafe && kLen <= 1024) {
          if (isInlineFirst) {
            reserve(kLen + 2);
            output[used++] = 32;
          } else {
            reserve(lvl * 2 + kLen + 1);
            const endSp = used + lvl * 2;
            while (used < endSp) output[used++] = 32;
          }
          for (let p = kStart; p < kEnd; p++) output[used++] = text.charCodeAt(p);
          output[used++] = 58; // ':'
          hasLeading = true;
          pendingFromArray = false;
          pendingContentIndent = lvl + 1;
          state = 0;
          continue;
        }
        if (kLen <= 1020) {
          // Fast inline path: formatted key cannot exceed 1024 chars (unless heavy quoting, handled below).
          const kind = classifyYamlRange(text, kStart, kEnd);
          if (kind === 0 || (kind === 1 && kLen + 2 <= 1024)) {
            if (isInlineFirst) {
              reserve(kLen + 4);
              output[used++] = 32;
            } else {
              reserve(lvl * 2 + kLen + 3);
              const endSp = used + lvl * 2;
              while (used < endSp) output[used++] = 32;
            }
            if (kind === 1) output[used++] = 39;
            for (let p = kStart; p < kEnd; p++) output[used++] = text.charCodeAt(p);
            if (kind === 1) output[used++] = 39;
            output[used++] = 58; // ':'
            hasLeading = true;
            pendingFromArray = false;
            pendingContentIndent = lvl + 1;
            state = 0;
            continue;
          }
        }
        const keyStr = text.slice(kStart, kEnd);
        const formattedKey = formatSingleLineString(keyStr);
        if (formattedKey.length > 1024) {
          if (isInlineFirst) { reserve(1); output[used++] = 10; }
          writeSpaces(lvl * 2);
          writeString('? ');
          writeString(formattedKey);
          reserve(1); output[used++] = 10;
          writeSpaces(lvl * 2);
          reserve(1); output[used++] = 58;
        } else {
          if (isInlineFirst) { reserve(1); output[used++] = 32; }
          else writeSpaces(lvl * 2);
          writeString(formattedKey);
          reserve(1); output[used++] = 58;
        }
      } else {
        let keyStr;
        try { keyStr = JSON.parse(text.slice(i, next)); } catch { return null; }
        if (keyStr.length > 0) {
          const k0 = keyStr.charCodeAt(0);
          if (k0 >= 48 && k0 <= 57 && isArrayIndexString(keyStr)) return null;
        }
        if (!recordDecodedKey(topIdx, keyStr)) return null;
        i = skipWs(text, next, len);
        if (i >= len || text.charCodeAt(i) !== 58) return null;
        i = skipWs(text, i + 1, len);

        const formattedKey = keyStr.indexOf('\n') !== -1 ? quoteDoubleString(keyStr) : formatSingleLineString(keyStr);
        if (formattedKey.length > 1024) {
          if (isInlineFirst) { reserve(1); output[used++] = 10; }
          writeSpaces(lvl * 2);
          writeString('? ');
          writeString(formattedKey);
          reserve(1); output[used++] = 10;
          writeSpaces(lvl * 2);
          reserve(1); output[used++] = 58;
        } else {
          if (isInlineFirst) { reserve(1); output[used++] = 32; }
          else writeSpaces(lvl * 2);
          writeString(formattedKey);
          reserve(1); output[used++] = 58;
        }
      }
      hasLeading = true;
      pendingFromArray = false;
      pendingContentIndent = lvl + 1;
      state = 0;
      continue;
    }

    // state === 0: expect value
    if (i >= len) return null;
    const c = text.charCodeAt(i);
    if (c === 123) { // '{'
      i = skipWs(text, i + 1, len);
      if (i < len && text.charCodeAt(i) === 125) {
        i++;
        reserve(4);
        if (hasLeading) output[used++] = 32;
        output[used++] = 123;
        output[used++] = 125;
        output[used++] = 10;
        state = 2;
        continue;
      }
      const nextIndent = depth === 0 ? 0 : frameIndent[depth - 1] + 1;
      const inlineFirstKey = pendingFromArray;
      if (hasLeading && !inlineFirstKey) {
        reserve(1);
        output[used++] = 10;
      }
      frameIsArray[depth] = false;
      frameIndent[depth] = nextIndent;
      frameInlineFirst[depth] = inlineFirstKey;
      frameKeyCount[depth] = 0;
      frameKeySets[depth] = null;
      depth++;
      state = 1;
      continue;
    }

    if (c === 91) { // '['
      i = skipWs(text, i + 1, len);
      if (i < len && text.charCodeAt(i) === 93) {
        i++;
        reserve(4);
        if (hasLeading) output[used++] = 32;
        output[used++] = 91;
        output[used++] = 93;
        output[used++] = 10;
        state = 2;
        continue;
      }
      const nextIndent = depth === 0 ? 0 : frameIndent[depth - 1] + 1;
      if (hasLeading) {
        reserve(1);
        output[used++] = 10;
      }
      frameIsArray[depth] = true;
      frameIndent[depth] = nextIndent;
      frameInlineFirst[depth] = false;
      frameKeyCount[depth] = 0;
      frameKeySets[depth] = null;
      depth++;
      reserve(nextIndent * 2 + 1);
      const endSp = used + nextIndent * 2;
      while (used < endSp) output[used++] = 32;
      output[used++] = 45; // '-'
      hasLeading = true;
      pendingFromArray = true;
      pendingContentIndent = nextIndent + 1;
      state = 0;
      continue;
    }

    if (c === 34) { // '"'
      const next = scanJsonStringRange(text, i, len, strOut);
      if (next < 0) return null;
      if (strOut.plainSafe) {
        const sStart = strOut.start;
        const sEnd = strOut.end;
        reserve(sEnd - sStart + 2);
        if (hasLeading) output[used++] = 32;
        for (let p = sStart; p < sEnd; p++) output[used++] = text.charCodeAt(p);
        output[used++] = 10;
      } else if (!strOut.escaped) {
        if (hasLeading) { reserve(1); output[used++] = 32; }
        writeYamlRangeToBuf(strOut.start, strOut.end);
        reserve(1);
        output[used++] = 10;
      } else {
        if (hasLeading) { reserve(1); output[used++] = 32; }
        let val;
        try { val = JSON.parse(text.slice(i, next)); } catch { return null; }
        if (val.indexOf('\n') !== -1 && canUseBlockScalar(val)) {
          writeString(emitBlockScalar(val, indentOf(pendingContentIndent)));
        } else {
          writeString(formatSingleLineString(val));
          reserve(1);
          output[used++] = 10;
        }
      }
      i = next;
      state = 2;
      continue;
    }

    if (c === 45 || (c >= 48 && c <= 57)) {
      const end = scanJsonNumberEnd(text, i, len);
      if (end < 0) return null;
      const count = end - i;
      reserve(count + 2);
      if (hasLeading) output[used++] = 32;
      for (let p = i; p < end; p++) output[used++] = text.charCodeAt(p);
      output[used++] = 10;
      i = end;
      state = 2;
      continue;
    }

    if (c === 116 && text.charCodeAt(i + 1) === 114 && text.charCodeAt(i + 2) === 117 && text.charCodeAt(i + 3) === 101) {
      i += 4;
      reserve(6);
      if (hasLeading) output[used++] = 32;
      output[used++] = 116; output[used++] = 114; output[used++] = 117; output[used++] = 101; output[used++] = 10;
      state = 2;
      continue;
    }
    if (c === 102 && text.charCodeAt(i + 1) === 97 && text.charCodeAt(i + 2) === 108 && text.charCodeAt(i + 3) === 115 && text.charCodeAt(i + 4) === 101) {
      i += 5;
      reserve(7);
      if (hasLeading) output[used++] = 32;
      output[used++] = 102; output[used++] = 97; output[used++] = 108; output[used++] = 115; output[used++] = 101; output[used++] = 10;
      state = 2;
      continue;
    }
    if (c === 110 && text.charCodeAt(i + 1) === 117 && text.charCodeAt(i + 2) === 108 && text.charCodeAt(i + 3) === 108) {
      i += 4;
      reserve(6);
      if (hasLeading) output[used++] = 32;
      output[used++] = 110; output[used++] = 117; output[used++] = 108; output[used++] = 108; output[used++] = 10;
      state = 2;
      continue;
    }

    return null;
  }

  return decodeYamlOutput(output, used, wide);
}
