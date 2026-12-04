import { LineCounter, isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments } from '../vendor/yaml.js';
import { errorLocationAtPosition } from './parse-error.js';
import { parseJsonPreservingNumberLiterals } from './json.js';
import { emitProperties, escapePropertyKey, escapePropertyValue } from './properties.js';

export const YAML_MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_LENGTH = 0x1fffffe8;
const CHUNK_FLUSH_SIZE = 65536;
const MAX_ALIAS_EXPANSIONS = 100;
const JSON_NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const YAML_CORE_HEX_RE = /^0x[0-9a-fA-F]+$/;
const YAML_CORE_OCT_RE = /^0o[0-7]+$/;
const YAML_CORE_NUM_RE = /^([+-])?(?:(\.[0-9]+)|([0-9]+)(?:\.([0-9]*))?)([eE][+-]?[0-9]+)?$/;
const YAML_NON_FINITE_RE = /^(?:[+-]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const ALLOWED_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:seq',
]);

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

function normalizeJsonIndent(indent) {
  if (indent === 'tab') return '\t';
  if (indent === null || indent === undefined || indent === false || indent === '') return null;
  const value = Number(indent);
  if (!Number.isFinite(value) || value <= 0) return null;
  return ' '.repeat(Math.min(10, Math.floor(value)));
}

function yamlError(text, lineCounter, position, code, message) {
  const safePos = typeof position === 'number'
    ? Math.max(0, Math.min(position, text.length))
    : 0;
  let line = 1;
  let column = 1;
  if (lineCounter && safePos <= text.length) {
    const lp = lineCounter.linePos(safePos);
    if (lp && typeof lp.line === 'number') {
      line = lp.line;
      column = lp.col;
    } else {
      const loc = errorLocationAtPosition(text, safePos);
      line = loc.line;
      column = loc.column;
    }
  } else {
    const loc = errorLocationAtPosition(text, safePos);
    line = loc.line;
    column = loc.column;
  }
  const error = new SyntaxError(message);
  error.code = code;
  error.position = safePos;
  error.line = line;
  error.column = column;
  return error;
}

function nodePosition(node) {
  if (!node) return 0;
  if (Array.isArray(node.range) && typeof node.range[0] === 'number') return node.range[0];
  if (node.srcToken && typeof node.srcToken.offset === 'number') return node.srcToken.offset;
  return 0;
}

function unwrapScalarToken(raw, type) {
  const s = raw.trim();
  if (!s) return '';
  if (type === 'PLAIN') return s;
  if (type === 'QUOTE_DOUBLE') {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed.trim() : '';
    } catch {
      return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).trim() : '';
    }
  }
  if (type === 'QUOTE_SINGLE') {
    return s.startsWith("'") && s.endsWith("'")
      ? s.slice(1, -1).replace(/''/g, "'").trim()
      : '';
  }
  return '';
}

function normalizeJsonNumberLiteral(raw, value, text, lineCounter, node) {
  if (Number.isNaN(value)) {
    throw yamlError(
      text,
      lineCounter,
      nodePosition(node),
      'YAML_NON_FINITE',
      'Non-finite number (Infinity/NaN) is not valid in JSON',
    );
  }

  const token = unwrapScalarToken(raw, node?.type);
  if (/^[+-]?\.(?:inf|infinity|nan)$/i.test(token)) {
    throw yamlError(
      text,
      lineCounter,
      nodePosition(node),
      'YAML_NON_FINITE',
      'Non-finite number (Infinity/NaN) is not valid in JSON',
    );
  }

  let candidate = '';
  if (token) {
    const s = token.charCodeAt(0) === 43 ? token.slice(1) : token;
    const neg = s.charCodeAt(0) === 45;
    const unsigned = neg ? s.slice(1) : s;

    if (/^0[xX][0-9a-fA-F]+$/.test(unsigned) || /^0[oO][0-7]+$/.test(unsigned)) {
      const mag = BigInt(unsigned);
      candidate = mag === 0n ? (neg ? '-0' : '0') : ((neg ? '-' : '') + mag.toString(10));
    } else if (/^\.[0-9]+(?:[eE][+-]?[0-9]+)?$/.test(unsigned)) {
      candidate = (neg ? '-' : '') + '0' + unsigned;
    } else {
      const match = /^([0-9]+)(?:\.([0-9]*))?([eE][+-]?[0-9]+)?$/.exec(unsigned);
      if (match) {
        let [, intPart, fracPart, expPart = ''] = match;
        if (intPart.length > 1 && intPart.charCodeAt(0) === 48) {
          intPart = intPart.replace(/^0+/, '') || '0';
        }
        candidate = fracPart !== undefined && fracPart.length > 0
          ? (neg ? '-' : '') + intPart + '.' + fracPart + expPart
          : (neg ? '-' : '') + intPart + expPart;
      }
    }
  }

  if (candidate && JSON_NUMBER_RE.test(candidate)) {
    return candidate;
  }
  if (!Number.isFinite(value)) {
    throw yamlError(
      text,
      lineCounter,
      nodePosition(node),
      'YAML_NON_FINITE',
      'Non-finite number (Infinity/NaN) is not valid in JSON',
    );
  }
  return Object.is(value, -0) ? '-0' : String(value);
}

function rawNodeSlice(node, text) {
  return Array.isArray(node.range) ? text.slice(node.range[0], node.range[1]) : '';
}

function scalarKeyString(node, text, lineCounter) {
  if (node.tag && !ALLOWED_TAGS.has(node.tag)) {
    throw yamlError(text, lineCounter, nodePosition(node), 'YAML_UNSUPPORTED_TAG', `Unsupported YAML tag: ${node.tag}`);
  }
  const value = node.value;
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return normalizeJsonNumberLiteral(rawNodeSlice(node, text), value, text, lineCounter, node);
  }
  return String(value);
}

function createChunkedWriter(indentUnit) {
  const chunks = [];
  let buf = '';
  let totalLength = 0;
  const newlineIndents = indentUnit !== null ? ['\n'] : null;

  function push(str) {
    if (!str) return;
    if (totalLength + str.length > MAX_OUTPUT_LENGTH) {
      throw new RangeError('Formatted JSON exceeds the maximum string length');
    }
    totalLength += str.length;
    if (str.length >= CHUNK_FLUSH_SIZE) {
      if (buf) {
        chunks.push(buf);
        buf = '';
      }
      chunks.push(str);
      return;
    }
    buf += str;
    if (buf.length >= CHUNK_FLUSH_SIZE) {
      chunks.push(buf);
      buf = '';
    }
  }

  function pushNewlineIndent(level) {
    if (!newlineIndents) return;
    while (newlineIndents.length <= level) {
      newlineIndents.push(newlineIndents[newlineIndents.length - 1] + indentUnit);
    }
    push(newlineIndents[level]);
  }

  function finish() {
    if (buf) chunks.push(buf);
    return chunks.length === 1 ? chunks[0] : chunks.join('');
  }

  return { push, pushNewlineIndent, finish };
}

function assertNoDocErrors(doc, text, lineCounter) {
  if (doc.errors?.length) {
    const first = doc.errors[0];
    const pos = Array.isArray(first.pos) && typeof first.pos[0] === 'number' ? first.pos[0] : 0;
    const isAliasLimit = first.code === 'ALIAS_OVERFLOW' || /alias/i.test(first.message);
    throw yamlError(
      text,
      lineCounter,
      pos,
      isAliasLimit ? 'YAML_ALIAS_LIMIT' : 'INVALID_YAML',
      first.message || 'Invalid YAML syntax',
    );
  }
}

function emitDocumentInto(doc, text, lineCounter, writer, startDepth, pretty) {
  if (!doc.contents) {
    writer.push('null');
    return;
  }

  let aliasExpansions = 0;
  const activeNodes = new Set();

  function resolveNode(node) {
    let current = node;
    while (current && isAlias(current)) {
      aliasExpansions++;
      if (aliasExpansions > MAX_ALIAS_EXPANSIONS) {
        throw yamlError(
          text,
          lineCounter,
          nodePosition(current),
          'YAML_ALIAS_LIMIT',
          `YAML alias expansion limit (${MAX_ALIAS_EXPANSIONS}) exceeded`,
        );
      }
      const target = current.resolve(doc);
      if (!target) {
        throw yamlError(text, lineCounter, nodePosition(current), 'INVALID_YAML', 'Unresolved YAML alias');
      }
      if (activeNodes.has(target)) {
        throw yamlError(text, lineCounter, nodePosition(current), 'YAML_ALIAS_LIMIT', 'Circular YAML alias is not supported in JSON');
      }
      current = target;
    }
    return current;
  }

  function validateTag(node) {
    if (node?.tag && !ALLOWED_TAGS.has(node.tag)) {
      throw yamlError(text, lineCounter, nodePosition(node), 'YAML_UNSUPPORTED_TAG', `Unsupported YAML tag: ${node.tag}`);
    }
  }

  function emitScalarValue(node) {
    validateTag(node);
    const value = node.value;
    if (value === null || value === undefined) {
      writer.push('null');
      return;
    }
    if (typeof value === 'boolean') {
      writer.push(value ? 'true' : 'false');
      return;
    }
    if (typeof value === 'number') {
      writer.push(normalizeJsonNumberLiteral(rawNodeSlice(node, text), value, text, lineCounter, node));
      return;
    }
    if (typeof value === 'string') {
      writer.push(JSON.stringify(value));
      return;
    }
    throw yamlError(
      text,
      lineCounter,
      nodePosition(node),
      'YAML_UNSUPPORTED_TAG',
      'Unsupported YAML scalar value for JSON conversion',
    );
  }

  // Iterative stack: { node, isMap, items, index, depth }
  const stack = [];

  function enterNode(rawNode, depth) {
    const node = resolveNode(rawNode);
    if (!node) {
      writer.push('null');
      return;
    }
    validateTag(node);
    if (isScalar(node)) {
      emitScalarValue(node);
      return;
    }
    if (isMap(node)) {
      if (activeNodes.has(node)) {
        throw yamlError(text, lineCounter, nodePosition(node), 'YAML_ALIAS_LIMIT', 'Circular YAML alias is not supported in JSON');
      }
      if (node.items.length === 0) {
        writer.push('{}');
        return;
      }
      activeNodes.add(node);
      writer.push('{');
      stack.push({ node, isMap: true, items: node.items, index: 0, depth });
      return;
    }
    if (isSeq(node)) {
      if (activeNodes.has(node)) {
        throw yamlError(text, lineCounter, nodePosition(node), 'YAML_ALIAS_LIMIT', 'Circular YAML alias is not supported in JSON');
      }
      if (node.items.length === 0) {
        writer.push('[]');
        return;
      }
      activeNodes.add(node);
      writer.push('[');
      stack.push({ node, isMap: false, items: node.items, index: 0, depth });
      return;
    }
    throw yamlError(text, lineCounter, nodePosition(node), 'INVALID_YAML', 'Unsupported YAML node type');
  }

  enterNode(doc.contents, startDepth);

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.items.length) {
      if (pretty) writer.pushNewlineIndent(frame.depth);
      writer.push(frame.isMap ? '}' : ']');
      activeNodes.delete(frame.node);
      stack.pop();
      continue;
    }
    const idx = frame.index++;
    if (idx > 0) writer.push(',');
    if (pretty) writer.pushNewlineIndent(frame.depth + 1);

    if (frame.isMap) {
      const pair = frame.items[idx];
      if (!isPair(pair)) {
        throw yamlError(text, lineCounter, nodePosition(pair), 'INVALID_YAML', 'Invalid YAML mapping pair');
      }
      const keyNode = resolveNode(pair.key);
      if (!keyNode) {
        writer.push(pretty ? '"null": ' : '"null":');
      } else if (!isScalar(keyNode)) {
        throw yamlError(
          text,
          lineCounter,
          nodePosition(keyNode),
          'YAML_COMPLEX_KEY',
          'Complex YAML keys (objects or arrays) cannot be represented in JSON',
        );
      } else {
        writer.push(JSON.stringify(scalarKeyString(keyNode, text, lineCounter)));
        writer.push(pretty ? ': ' : ':');
      }
      enterNode(pair.value, frame.depth + 1);
    } else {
      enterNode(frame.items[idx], frame.depth + 1);
    }
  }
}

function quoteJsonString(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(str);
    }
  }
  return '"' + str + '"';
}

function assertUniqueMapKeys(doc, text, lineCounter) {
  if (!doc.contents) return;
  const visited = new WeakSet();
  const setPool = [];
  const stack = [doc.contents];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);

    if (isMap(node)) {
      const seen = setPool.length > 0 ? setPool.pop() : new Set();
      let seenNodes = null;
      for (let i = 0; i < node.items.length; i++) {
        const pair = node.items[i];
        if (!isPair(pair)) continue;
        const key = pair.key;
        if (isScalar(key)) {
          const val = key.value;
          if (!Number.isNaN(val)) {
            if (seen.has(val)) {
              seen.clear();
              setPool.push(seen);
              throw yamlError(text, lineCounter, nodePosition(key), 'INVALID_YAML', 'Map keys must be unique');
            }
            seen.add(val);
          }
        } else if (key !== null && key !== undefined) {
          if (!seenNodes) seenNodes = new Set();
          if (seenNodes.has(key)) {
            seen.clear();
            setPool.push(seen);
            throw yamlError(text, lineCounter, nodePosition(key), 'INVALID_YAML', 'Map keys must be unique');
          }
          seenNodes.add(key);
        }
        if (pair.value && typeof pair.value === 'object') stack.push(pair.value);
      }
      seen.clear();
      setPool.push(seen);
    } else if (isSeq(node)) {
      for (let i = node.items.length - 1; i >= 0; i--) {
        const item = node.items[i];
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
}

const SCALAR_BAIL = -1;
const SCALAR_NULL = 0;
const SCALAR_BOOL = 1;
const SCALAR_NUM = 2;
const SCALAR_STR = 3;

function skipSpacesTabs(text, i, end) {
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) break;
    i++;
  }
  return i;
}

function isDocMarkerAtZero(text, start, end) {
  const len = end - start;
  if (len < 3) return false;
  const c0 = text.charCodeAt(start);
  if ((c0 === 45 && text.charCodeAt(start + 1) === 45 && text.charCodeAt(start + 2) === 45)
    || (c0 === 46 && text.charCodeAt(start + 1) === 46 && text.charCodeAt(start + 2) === 46)) {
    if (len === 3) return true;
    const next = text.charCodeAt(start + 3);
    return next === 32 || next === 9;
  }
  return false;
}

function classifyPlainScalar(raw, out) {
  const len = raw.length;
  if (len === 0) {
    out.str = 'null';
    out.dedup = null;
    out.preQuoted = null;
    return SCALAR_NULL;
  }
  const c0 = raw.charCodeAt(0);
  if (c0 === 126 && len === 1) { // '~'
    out.str = 'null';
    out.dedup = null;
    out.preQuoted = null;
    return SCALAR_NULL;
  }
  if ((c0 === 110 || c0 === 78) && len === 4 && (raw === 'null' || raw === 'Null' || raw === 'NULL')) {
    out.str = 'null';
    out.dedup = null;
    out.preQuoted = null;
    return SCALAR_NULL;
  }
  if ((c0 === 116 || c0 === 84) && len === 4 && (raw === 'true' || raw === 'True' || raw === 'TRUE')) {
    out.bool = true;
    out.str = 'true';
    out.dedup = true;
    out.preQuoted = null;
    return SCALAR_BOOL;
  }
  if ((c0 === 102 || c0 === 70) && len === 5 && (raw === 'false' || raw === 'False' || raw === 'FALSE')) {
    out.bool = false;
    out.str = 'false';
    out.dedup = false;
    out.preQuoted = null;
    return SCALAR_BOOL;
  }
  if ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46) {
    // Fast zero-regex scan for canonical decimal integers/floats and fast rejection of dates/IPs (e.g. 10.0.0.1, 2026-12-04).
    if (c0 >= 49 && c0 <= 57) {
      let dots = 0;
      let complex = false;
      let notNum = false;
      for (let i = 1; i < len; i++) {
        const c = raw.charCodeAt(i);
        if (c >= 48 && c <= 57) continue;
        if (c === 46) {
          if (++dots > 1 || i === len - 1) {
            if (dots > 1) { notNum = true; break; }
            complex = true;
            break;
          }
          continue;
        }
        if (c === 101 || c === 69) { complex = true; break; }
        notNum = true;
        break;
      }
      if (notNum) {
        out.str = raw;
        out.dedup = raw;
        out.preQuoted = null;
        return SCALAR_STR;
      }
      if (!complex) {
        out.str = raw;
        out.dedup = Number(raw);
        out.preQuoted = null;
        return SCALAR_NUM;
      }
    } else if (c0 === 48 && len === 1) {
      out.str = '0';
      out.dedup = 0;
      out.preQuoted = null;
      return SCALAR_NUM;
    }

    if (c0 === 46 || ((c0 === 43 || c0 === 45) && len > 1 && raw.charCodeAt(1) === 46)) {
      if (YAML_NON_FINITE_RE.test(raw)) return SCALAR_BAIL;
    }
    if (c0 === 48 && len > 2) {
      const c1 = raw.charCodeAt(1);
      if (c1 === 120 && YAML_CORE_HEX_RE.test(raw)) {
        const dec = len <= 13 ? String(parseInt(raw, 16)) : BigInt(raw).toString(10);
        out.str = dec;
        out.dedup = Number(dec);
        out.preQuoted = null;
        return SCALAR_NUM;
      }
      if (c1 === 111 && YAML_CORE_OCT_RE.test(raw)) {
        const dec = len <= 17 ? String(parseInt(raw.slice(2), 8)) : BigInt(raw).toString(10);
        out.str = dec;
        out.dedup = Number(dec);
        out.preQuoted = null;
        return SCALAR_NUM;
      }
    }
    const match = YAML_CORE_NUM_RE.exec(raw);
    if (match) {
      const [, sign, leadDot, intRaw, fracRaw, expRaw = ''] = match;
      const neg = sign === '-';
      let normalized;
      if (leadDot !== undefined) {
        normalized = (neg ? '-' : '') + '0' + leadDot + expRaw;
      } else {
        let intPart = intRaw;
        if (intPart.length > 1 && intPart.charCodeAt(0) === 48) {
          intPart = intPart.replace(/^0+/, '') || '0';
        }
        normalized = fracRaw !== undefined && fracRaw.length > 0
          ? (neg ? '-' : '') + intPart + '.' + fracRaw + expRaw
          : (neg ? '-' : '') + intPart + expRaw;
      }
      out.str = normalized;
      out.dedup = Number(normalized);
      out.preQuoted = null;
      return SCALAR_NUM;
    }
  }
  out.str = raw;
  out.dedup = raw;
  out.preQuoted = null;
  return SCALAR_STR;
}

function parseSingleQuoted(text, start, end, out) {
  let i = start + 1;
  let hasEscapedQuote = false;
  let safeJson = true;
  let safePropVal = true;
  let safePropKey = true;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c === 39) { // '\''
      if (i + 1 < end && text.charCodeAt(i + 1) === 39) {
        hasEscapedQuote = true;
        i += 2;
        continue;
      }
      const raw = text.slice(start + 1, i);
      const str = hasEscapedQuote ? raw.replace(/''/g, "'") : raw;
      out.str = str;
      out.dedup = str;
      out.preQuoted = null;
      out.safeJson = safeJson;
      out.safePropVal = safePropVal && (str.length === 0 || str.charCodeAt(0) !== 32);
      out.safePropKey = safePropKey && str.length > 0;
      return i + 1;
    }
    if (c < 0x20 || c === 34 || c === 92 || c === 0x7f || c >= 0x2028) {
      if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) safeJson = false;
      if (c < 0x20 || c === 92 || c === 0x7f || c === 0x2028 || c === 0x2029 || c === 0xfeff || (c >= 0xd800 && c <= 0xdfff)) {
        safePropVal = false;
        safePropKey = false;
      }
    }
    if (safePropKey && (c === 46 || c === 91 || c === 93 || c === 61 || c === 58 || c === 32 || c === 35 || c === 33)) {
      safePropKey = false;
    }
    i++;
  }
  return -1; // unclosed / multiline -> bail
}

function parseDoubleQuoted(text, start, end, out) {
  let i = start + 1;
  let hasEscape = false;
  let hasNonAsciiOrSurrogate = false;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c === 34) { // '"'
      if (!hasEscape) {
        const str = text.slice(start + 1, i);
        out.str = str;
        out.dedup = str;
        out.preQuoted = hasNonAsciiOrSurrogate ? null : text.slice(start, i + 1);
        out.safeJson = !hasNonAsciiOrSurrogate;
        out.safePropVal = false;
        out.safePropKey = false;
        return i + 1;
      }
      try {
        const slice = text.slice(start, i + 1);
        const parsed = JSON.parse(slice);
        if (typeof parsed !== 'string') return -1;
        out.str = parsed;
        out.dedup = parsed;
        out.preQuoted = hasNonAsciiOrSurrogate ? null : slice;
        out.safeJson = false;
        out.safePropVal = false;
        out.safePropKey = false;
        return i + 1;
      } catch {
        return -1;
      }
    }
    if (c === 92) { // '\\'
      hasEscape = true;
      i++;
      if (i >= end) return -1;
      const esc = text.charCodeAt(i);
      // Only allow JSON-compatible escapes on the fast path; YAML-specific escapes bail to eemeli/yaml.
      if (esc === 34 || esc === 92 || esc === 47 || esc === 98 || esc === 102 || esc === 110 || esc === 114 || esc === 116) {
        i++;
        continue;
      }
      if (esc === 117) { // \uXXXX
        if (i + 4 >= end) return -1;
        for (let d = 1; d <= 4; d++) {
          const h = text.charCodeAt(i + d);
          const isHex = (h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102);
          if (!isHex) return -1;
        }
        hasNonAsciiOrSurrogate = true;
        i += 5;
        continue;
      }
      return -1;
    }
    if (c < 0x20) return -1; // unescaped control char (e.g. raw tab) -> bail
    if (c >= 0xd800 && c <= 0xdfff) hasNonAsciiOrSurrogate = true;
    i++;
  }
  return -1; // unclosed / multiline -> bail
}

function isTrailingCommentOrEmpty(text, pos, end, hadWsBefore) {
  const after = skipSpacesTabs(text, pos, end);
  if (after >= end) return true;
  if (text.charCodeAt(after) === 35 && (hadWsBefore || after > pos)) return true;
  return false;
}

function isDisallowedPlainStart(text, pos, end) {
  const c = text.charCodeAt(pos);
  // Indicators that trigger YAML special syntax or reserved constructs
  if (c === 38 || c === 42 || c === 33 || c === 64 || c === 96 || c === 37
    || c === 44 || c === 91 || c === 93 || c === 123 || c === 125
    || c === 124 || c === 62 || c === 39 || c === 34) {
    return true;
  }
  if (c === 45 || c === 63 || c === 58) { // '-', '?', ':' followed by ws or EOL
    if (pos + 1 >= end) return true;
    const next = text.charCodeAt(pos + 1);
    if (next === 32 || next === 9) return true;
  }
  return false;
}

function parsePlainValueRange(text, start, end, out) {
  if (isDisallowedPlainStart(text, start, end)) return SCALAR_BAIL;
  let stop = end;
  let safeJson = true;
  let safePropVal = true;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 35 && i > start) { // ' #' or '\t#'
      const prev = text.charCodeAt(i - 1);
      if (prev === 32 || prev === 9) {
        stop = i;
        break;
      }
    }
    if (c === 58) { // ':' followed by ws or EOL is invalid/mapping in plain value
      if (i + 1 >= end) return SCALAR_BAIL;
      const next = text.charCodeAt(i + 1);
      if (next === 32 || next === 9) return SCALAR_BAIL;
    }
    if ((c < 0x20 && c !== 9) || c === 0x7f) return SCALAR_BAIL;
    if (c === 9 || c === 34 || c === 92 || c >= 0x2028) {
      if (c === 9 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) safeJson = false;
      if (c === 9 || c === 92 || c === 0x2028 || c === 0x2029 || c === 0xfeff || (c >= 0xd800 && c <= 0xdfff)) safePropVal = false;
    }
  }
  while (stop > start) {
    const prev = text.charCodeAt(stop - 1);
    if (prev !== 32 && prev !== 9) break;
    stop--;
  }
  out.safeJson = safeJson;
  out.safePropVal = safePropVal;
  return classifyPlainScalar(text.slice(start, stop), out);
}

/**
 * Inspect `[start, end)` to determine if it is a YAML mapping entry (`key: [value]`).
 * Returns colon position `>= 0` (filling `keyOut`) when it is a mapping entry,
 * `-1` when it is definitely not a mapping entry (plain/quoted scalar or empty flow),
 * or `false` to bail out to the full parser.
 */
function tryParseMappingKey(text, start, end, keyOut) {
  const c0 = text.charCodeAt(start);
  if (c0 === 39 || c0 === 34) { // quoted key or quoted scalar
    const afterQuote = c0 === 39
      ? parseSingleQuoted(text, start, end, keyOut)
      : parseDoubleQuoted(text, start, end, keyOut);
    if (afterQuote < 0) return false;
    const afterWs = skipSpacesTabs(text, afterQuote, end);
    if (afterWs < end && text.charCodeAt(afterWs) === 58) { // ':'
      if (afterWs + 1 >= end || text.charCodeAt(afterWs + 1) === 32 || text.charCodeAt(afterWs + 1) === 9) {
        return afterWs;
      }
      return false;
    }
    if (afterWs >= end || (afterWs > afterQuote && text.charCodeAt(afterWs) === 35)) {
      return -1; // valid quoted scalar, not a mapping key
    }
    return false;
  }

  if (c0 === 123 || c0 === 91) { // '{' or '['
    if (start + 1 < end && text.charCodeAt(start + 1) === (c0 === 123 ? 125 : 93)) {
      if (isTrailingCommentOrEmpty(text, start + 2, end, false)) return -1;
    }
    return false;
  }
  if (c0 === 124) return -1; // literal block scalar header, not a mapping key
  if (isDisallowedPlainStart(text, start, end)) return false;

  let safeJson = true;
  let safePropKey = true;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 35 && i > start) {
      const prev = text.charCodeAt(i - 1);
      if (prev === 32 || prev === 9) return -1; // comment started before any ':'
    }
    if (c === 58) { // ':'
      if (i + 1 >= end || text.charCodeAt(i + 1) === 32 || text.charCodeAt(i + 1) === 9) {
        let keyEnd = i;
        while (keyEnd > start) {
          const prev = text.charCodeAt(keyEnd - 1);
          if (prev !== 32 && prev !== 9) break;
          keyEnd--;
        }
        if (keyEnd === start) return false; // empty plain key -> bail
        keyOut.safeJson = safeJson;
        keyOut.safePropKey = safePropKey;
        const kind = classifyPlainScalar(text.slice(start, keyEnd), keyOut);
        if (kind === SCALAR_BAIL) return false;
        if (kind !== SCALAR_STR) {
          keyOut.safeJson = true;
          keyOut.safePropKey = kind !== SCALAR_NUM || keyOut.str.indexOf('.') === -1;
        }
        return i;
      }
    }
    if ((c < 0x20 && c !== 9) || c === 0x7f) return false;
    if (c === 9 || c === 34 || c === 92 || c >= 0x2028) {
      if (c === 9 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) safeJson = false;
      safePropKey = false;
    } else if (safePropKey && (c === 46 || c === 91 || c === 93 || c === 61 || c === 58 || c === 32 || c === 35 || c === 33)) {
      safePropKey = false;
    }
  }
  return -1; // plain scalar, not a mapping key
}

function readLiteralBlockScalar(text, headerStart, headerEnd, nextLinePos, ownerIndent) {
  let explicitIndent = 0;
  let chomp = 0; // 0 = clip, -1 = strip, 1 = keep
  let i = headerStart + 1; // skip '|'
  while (i < headerEnd) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9) break;
    if (c === 45 && chomp === 0) { chomp = -1; i++; continue; }
    if (c === 43 && chomp === 0) { chomp = 1; i++; continue; }
    if (c >= 49 && c <= 57 && explicitIndent === 0) { explicitIndent = c - 48; i++; continue; }
    return null;
  }
  if (!isTrailingCommentOrEmpty(text, i, headerEnd, false)) return null;

  const len = text.length;
  let pos = nextLinePos;
  let blockIndent = explicitIndent > 0 ? ownerIndent + explicitIndent : -1;
  const leadingEmptyLengths = [];
  let maxEmptySpaces = 0;

  // Locate blockIndent when not explicitly given by scanning leading empty lines.
  while (blockIndent < 0 && pos < len) {
    const lineStart = pos;
    let lineEnd = text.indexOf('\n', pos);
    let nextPos;
    if (lineEnd === -1) {
      lineEnd = len;
      nextPos = len;
    } else {
      nextPos = lineEnd + 1;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    }
    let s = lineStart;
    while (s < lineEnd && text.charCodeAt(s) === 32) s++;
    const spaces = s - lineStart;
    if (s === lineEnd) {
      if (spaces > maxEmptySpaces) maxEmptySpaces = spaces;
      leadingEmptyLengths.push(spaces);
      pos = nextPos;
      continue;
    }
    if (text.charCodeAt(s) === 9) return null; // tab indent -> bail
    if (spaces === 0 && isDocMarkerAtZero(text, s, lineEnd)) return null;
    if (spaces <= ownerIndent) {
      // Block scalar has no content lines; only empty lines.
      const value = chomp === 1 && leadingEmptyLengths.length > 0 ? '\n'.repeat(leadingEmptyLengths.length) : '';
      return { value, nextPos: pos };
    }
    if (maxEmptySpaces > spaces) return null; // leading empty line has more spaces than content indent
    blockIndent = spaces;
    break;
  }

  if (blockIndent < 0) {
    // Reached EOF with only empty lines.
    const value = chomp === 1 && leadingEmptyLengths.length > 0 ? '\n'.repeat(leadingEmptyLengths.length) : '';
    return { value, nextPos: pos };
  }

  const lines = [];
  for (let e = 0; e < leadingEmptyLengths.length; e++) {
    lines.push('');
  }
  let hasNonEmpty = false;
  let trailingEmpty = 0;

  while (pos < len) {
    const lineStart = pos;
    let lineEnd = text.indexOf('\n', pos);
    let nextPos;
    if (lineEnd === -1) {
      lineEnd = len;
      nextPos = len;
    } else {
      nextPos = lineEnd + 1;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    }

    let s = lineStart;
    const limit = Math.min(lineEnd, lineStart + blockIndent);
    while (s < limit && text.charCodeAt(s) === 32) s++;
    const spaces = s - lineStart;

    if (s === lineEnd) {
      // Line has <= blockIndent spaces and nothing else -> empty line.
      lines.push('');
      trailingEmpty++;
      pos = nextPos;
      continue;
    }

    if (spaces < blockIndent) {
      // Check if remaining chars are all spaces (impossible here since spaces < blockIndent and s < limit means non-space).
      if (text.charCodeAt(s) === 9) return null; // tab inside indent -> bail
      if (spaces === 0 && isDocMarkerAtZero(text, s, lineEnd)) return null;
      // Dedented non-empty line terminates the block scalar without consuming it.
      break;
    }

    // spaces === blockIndent; verify no standalone CR inside content line
    const content = text.slice(lineStart + blockIndent, lineEnd);
    if (content.indexOf('\r') !== -1) return null;
    lines.push(content);
    hasNonEmpty = true;
    trailingEmpty = 0;
    pos = nextPos;
  }

  if (!hasNonEmpty) {
    const value = chomp === 1 && lines.length > 0 ? '\n'.repeat(lines.length) : '';
    return { value, nextPos: pos };
  }

  if (chomp === -1) {
    lines.length -= trailingEmpty;
    return { value: lines.join('\n'), nextPos: pos };
  }
  if (chomp === 0) {
    lines.length -= trailingEmpty;
    return { value: lines.join('\n') + '\n', nextPos: pos };
  }
  return { value: lines.join('\n') + '\n', nextPos: pos };
}

/**
 * Single-pass zero-AST streaming YAML 1.2 (core schema) fast path.
 * Emits formatted JSON (`mode === 'json'`) or flattened Properties (`mode === 'properties'`)
 * directly while scanning lines. Conservatively returns `null` to fall back to `eemeli/yaml`
 * on any complex or ambiguous YAML construct (anchors, aliases, tags, multi-doc, flow
 * collections, multiline plain/quoted scalars, folded blocks, syntax errors, duplicate keys).
 */
function tryFastYaml(text, { mode, indentUnit = null }) {
  const isProps = mode === 'properties';
  const pretty = !isProps && indentUnit !== null;
  const chunks = [];
  let buf = '';
  let totalLength = 0;
  const newlineIndents = pretty ? ['\n'] : null;

  function flushBuf() {
    if (totalLength + buf.length > MAX_OUTPUT_LENGTH) {
      throw new RangeError('Formatted JSON exceeds the maximum string length');
    }
    totalLength += buf.length;
    chunks.push(buf);
    buf = '';
  }

  function appendOut(str) {
    if (str.length >= CHUNK_FLUSH_SIZE) {
      if (buf.length > 0) flushBuf();
      if (totalLength + str.length > MAX_OUTPUT_LENGTH) {
        throw new RangeError('Formatted JSON exceeds the maximum string length');
      }
      totalLength += str.length;
      chunks.push(str);
      return;
    }
    buf += str;
    if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
  }

  function getNewlineIndent(level) {
    while (newlineIndents.length <= level) {
      newlineIndents.push(newlineIndents[newlineIndents.length - 1] + indentUnit);
    }
    return newlineIndents[level];
  }

  const len = text.length;
  let nextCR = text.indexOf('\r');
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const stack = [];
  const setPool = [];
  const keyOut = { str: '', bool: false, dedup: null, preQuoted: null, safeJson: false, safePropVal: false, safePropKey: false };
  const valOut = { str: '', bool: false, dedup: null, preQuoted: null, safeJson: false, safePropVal: false, safePropKey: false };

  let pending = null; // { fromMap, ownerIndent, depth, prefix }
  let hasRoot = false;
  let rootClosed = false;
  let sawExplicitDocStart = false;

  function acquireSet() {
    return setPool.length > 0 ? setPool.pop() : new Set();
  }

  function pushContainer(indent, isMap, depth, prefix) {
    if (!isProps) {
      buf += isMap ? '{' : '[';
      if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
    }
    stack.push({
      indent,
      isMap,
      count: 0,
      depth,
      keys: isMap ? acquireSet() : null,
      prefix,
    });
    hasRoot = true;
  }

  function popContainer() {
    const frame = stack.pop();
    if (!isProps) {
      buf += (frame.count > 0 && pretty ? getNewlineIndent(frame.depth) : '') + (frame.isMap ? '}' : ']');
      if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
    }
    if (frame.keys) {
      frame.keys.clear();
      setPool.push(frame.keys);
    }
    if (stack.length === 0) rootClosed = true;
  }

  function emitScalar(kind, out, prefix) {
    if (!isProps) {
      let piece;
      if (kind === SCALAR_NULL) piece = 'null';
      else if (kind === SCALAR_BOOL) piece = out.bool ? 'true' : 'false';
      else if (kind === SCALAR_NUM) piece = out.str;
      else if (out.preQuoted !== null) piece = out.preQuoted;
      else piece = out.safeJson ? '"' + out.str + '"' : quoteJsonString(out.str);
      appendOut(piece);
    } else {
      let valStr;
      if (kind === SCALAR_NULL) valStr = 'null';
      else if (kind === SCALAR_BOOL) valStr = out.bool ? 'true' : 'false';
      else if (kind === SCALAR_NUM) valStr = out.str;
      else valStr = out.safePropVal ? out.str : escapePropertyValue(out.str);
      appendOut(prefix + '=' + valStr + '\n');
    }
  }

  function emitInlineValue(valStart, contentEnd, nextLinePos, ownerIndent, prefix) {
    const c = text.charCodeAt(valStart);
    if (c === 124) { // '|' literal block scalar
      const block = readLiteralBlockScalar(text, valStart, contentEnd, nextLinePos, ownerIndent);
      if (!block) return -1;
      valOut.str = block.value;
      valOut.preQuoted = null;
      valOut.safeJson = false;
      valOut.safePropVal = false;
      emitScalar(SCALAR_STR, valOut, prefix);
      return block.nextPos;
    }
    if (c === 123 || c === 91) { // empty '{}' or '[]'
      if (valStart + 1 < contentEnd && text.charCodeAt(valStart + 1) === (c === 123 ? 125 : 93)
        && isTrailingCommentOrEmpty(text, valStart + 2, contentEnd, false)) {
        if (!isProps) {
          buf += c === 123 ? '{}' : '[]';
          if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
        }
        return nextLinePos;
      }
      return -1;
    }
    if (c === 39 || c === 34) {
      const afterQuote = c === 39
        ? parseSingleQuoted(text, valStart, contentEnd, valOut)
        : parseDoubleQuoted(text, valStart, contentEnd, valOut);
      if (afterQuote < 0 || !isTrailingCommentOrEmpty(text, afterQuote, contentEnd, false)) return -1;
      emitScalar(SCALAR_STR, valOut, prefix);
      return nextLinePos;
    }
    const kind = parsePlainValueRange(text, valStart, contentEnd, valOut);
    if (kind === SCALAR_BAIL) return -1;
    emitScalar(kind, valOut, prefix);
    return nextLinePos;
  }

  function processMapEntry(frame, contentStart, contentEnd, colonPos, nextLinePos) {
    if (frame.keys.has(keyOut.dedup)) return -1; // duplicate key -> bail for exact error reporting
    frame.keys.add(keyOut.dedup);

    let entryPrefix = '';
    if (!isProps) {
      const quotedKey = keyOut.preQuoted !== null
        ? keyOut.preQuoted
        : (keyOut.safeJson ? '"' + keyOut.str + '"' : quoteJsonString(keyOut.str));
      const head = (frame.count > 0 ? ',' : '')
        + (pretty ? getNewlineIndent(frame.depth + 1) : '')
        + quotedKey
        + (pretty ? ': ' : ':');
      appendOut(head);
    } else {
      const escaped = keyOut.safePropKey ? keyOut.str : escapePropertyKey(keyOut.str, frame.prefix.length === 0);
      entryPrefix = frame.prefix.length === 0 ? escaped : frame.prefix + '.' + escaped;
    }
    frame.count++;

    const valStart = skipSpacesTabs(text, colonPos + 1, contentEnd);
    if (valStart >= contentEnd || text.charCodeAt(valStart) === 35) {
      pending = { fromMap: true, ownerIndent: frame.indent, depth: frame.depth + 1, prefix: entryPrefix };
      return nextLinePos;
    }
    return emitInlineValue(valStart, contentEnd, nextLinePos, frame.indent, entryPrefix);
  }

  function processSeqItem(frame, lineStart, dashPos, contentEnd, nextLinePos) {
    let elemPrefix = '';
    if (!isProps) {
      const head = (frame.count > 0 ? ',' : '') + (pretty ? getNewlineIndent(frame.depth + 1) : '');
      if (head.length > 0) {
        buf += head;
        if (buf.length >= CHUNK_FLUSH_SIZE) flushBuf();
      }
    } else {
      elemPrefix = frame.prefix + '[' + frame.count + ']';
    }
    frame.count++;

    let itemStart = dashPos + 1;
    while (itemStart < contentEnd && text.charCodeAt(itemStart) === 32) itemStart++;
    if (itemStart < contentEnd && text.charCodeAt(itemStart) === 9) return -1; // tab after '-' -> bail

    if (itemStart >= contentEnd || text.charCodeAt(itemStart) === 35) {
      pending = { fromMap: false, ownerIndent: frame.indent, depth: frame.depth + 1, prefix: elemPrefix };
      return nextLinePos;
    }

    const itemIndent = itemStart - lineStart;
    // Nested compact sequence: `- - x`
    if (text.charCodeAt(itemStart) === 45 && (itemStart + 1 >= contentEnd || text.charCodeAt(itemStart + 1) === 32)) {
      pushContainer(itemIndent, false, frame.depth + 1, elemPrefix);
      return processSeqItem(stack[stack.length - 1], lineStart, itemStart, contentEnd, nextLinePos);
    }

    const colonPos = tryParseMappingKey(text, itemStart, contentEnd, keyOut);
    if (colonPos === false) return -1;
    if (colonPos >= 0) {
      pushContainer(itemIndent, true, frame.depth + 1, elemPrefix);
      return processMapEntry(stack[stack.length - 1], itemStart, contentEnd, colonPos, nextLinePos);
    }

    return emitInlineValue(itemStart, contentEnd, nextLinePos, frame.indent, elemPrefix);
  }

  while (pos < len) {
    const lineStart = pos;
    let lineEnd = text.indexOf('\n', pos);
    let nextLinePos;
    if (lineEnd === -1) {
      lineEnd = len;
      nextLinePos = len;
    } else {
      nextLinePos = lineEnd + 1;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    }

    // Standalone CR inside a line -> bail for exact spec compliance
    let contentStart = lineStart;
    while (contentStart < lineEnd && text.charCodeAt(contentStart) === 32) contentStart++;

    if (contentStart >= lineEnd) {
      pos = nextLinePos;
      continue;
    }
    const firstCode = text.charCodeAt(contentStart);
    if (firstCode === 35) { // '#' comment line
      pos = nextLinePos;
      continue;
    }
    if (firstCode === 9) return null; // tab indentation -> bail
    if (nextCR !== -1) {
      if (nextCR < contentStart) nextCR = text.indexOf('\r', contentStart);
      if (nextCR !== -1 && nextCR < lineEnd) return null;
    }

    const indent = contentStart - lineStart;
    if (indent === 0) {
      if (firstCode === 37) return null; // '%' directive -> bail
      if (isDocMarkerAtZero(text, contentStart, lineEnd)) {
        if (!hasRoot && !sawExplicitDocStart && firstCode === 45
          && isTrailingCommentOrEmpty(text, contentStart + 3, lineEnd, false)) {
          sawExplicitDocStart = true;
          pos = nextLinePos;
          continue;
        }
        return null; // multi-document or '...' end marker -> bail
      }
    }

    if (rootClosed) return null;

    const isSeqItem = firstCode === 45
      && (contentStart + 1 >= lineEnd || text.charCodeAt(contentStart + 1) === 32);

    if (pending !== null) {
      if (indent > pending.ownerIndent) {
        const p = pending;
        pending = null;
        if (isSeqItem) {
          pushContainer(indent, false, p.depth, p.prefix);
          const next = processSeqItem(stack[stack.length - 1], lineStart, contentStart, lineEnd, nextLinePos);
          if (next < 0) return null;
          pos = next;
          continue;
        }
        const colonPos = tryParseMappingKey(text, contentStart, lineEnd, keyOut);
        if (colonPos === false || colonPos < 0) return null;
        pushContainer(indent, true, p.depth, p.prefix);
        const next = processMapEntry(stack[stack.length - 1], contentStart, lineEnd, colonPos, nextLinePos);
        if (next < 0) return null;
        pos = next;
        continue;
      }
      if (indent === pending.ownerIndent && pending.fromMap && isSeqItem) {
        const p = pending;
        pending = null;
        pushContainer(indent, false, p.depth, p.prefix);
        const next = processSeqItem(stack[stack.length - 1], lineStart, contentStart, lineEnd, nextLinePos);
        if (next < 0) return null;
        pos = next;
        continue;
      }
      // Pending parent has no nested body -> empty null value
      emitScalar(SCALAR_NULL, valOut, pending.prefix);
      pending = null;
    }

    // Unwind containers deeper than current line indent.
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (indent > top.indent) return null; // unexpected deeper indent (e.g. multiline plain scalar) -> bail
      if (indent < top.indent) {
        popContainer();
        continue;
      }
      // indent === top.indent
      if (!top.isMap && !isSeqItem) {
        // Same-indent sequence inside a mapping ended; unwind to enclosing mapping.
        popContainer();
        continue;
      }
      if (top.isMap && isSeqItem) return null;
      break;
    }

    if (stack.length === 0) {
      if (hasRoot) return null;
      if (isSeqItem) {
        pushContainer(indent, false, 0, '');
        const next = processSeqItem(stack[0], lineStart, contentStart, lineEnd, nextLinePos);
        if (next < 0) return null;
        pos = next;
        continue;
      }
      // Top-level empty '{}' or '[]'
      if ((firstCode === 123 || firstCode === 91)
        && contentStart + 1 < lineEnd
        && text.charCodeAt(contentStart + 1) === (firstCode === 123 ? 125 : 93)
        && isTrailingCommentOrEmpty(text, contentStart + 2, lineEnd, false)) {
        if (!isProps) appendOut(firstCode === 123 ? '{}' : '[]');
        hasRoot = true;
        rootClosed = true;
        pos = nextLinePos;
        continue;
      }
      const colonPos = tryParseMappingKey(text, contentStart, lineEnd, keyOut);
      if (colonPos === false || colonPos < 0) return null; // top-level scalar or error -> bail
      pushContainer(indent, true, 0, '');
      const next = processMapEntry(stack[0], contentStart, lineEnd, colonPos, nextLinePos);
      if (next < 0) return null;
      pos = next;
      continue;
    }

    const top = stack[stack.length - 1];
    if (top.isMap) {
      const colonPos = tryParseMappingKey(text, contentStart, lineEnd, keyOut);
      if (colonPos === false || colonPos < 0) return null;
      const next = processMapEntry(top, contentStart, lineEnd, colonPos, nextLinePos);
      if (next < 0) return null;
      pos = next;
    } else {
      const next = processSeqItem(top, lineStart, contentStart, lineEnd, nextLinePos);
      if (next < 0) return null;
      pos = next;
    }
  }

  if (pending !== null) {
    emitScalar(SCALAR_NULL, valOut, pending.prefix);
    pending = null;
  }
  while (stack.length > 0) {
    popContainer();
  }

  if (!hasRoot) {
    if (sawExplicitDocStart) return null; // explicit '---' with empty doc -> let fallback keep exact documentCount=1 semantics
    return { text: isProps ? '' : 'null', multiDocument: false, documentCount: 0 };
  }

  if (buf.length > 0) flushBuf();
  return {
    text: chunks.length === 1 ? chunks[0] : chunks.join(''),
    multiDocument: false,
    documentCount: 1,
  };
}

/**
 * Parse YAML (core schema) and convert to JSON preserving exact number literals.
 * Multiple documents are wrapped into a JSON array with `multiDocument: true`.
 */
export function yamlToJson(text, { indent = '2', maxInputBytes = YAML_MAX_INPUT_BYTES } = {}) {
  if (typeof text === 'string' && exceedsUtf8Bytes(text, maxInputBytes)) {
    throw yamlError(text, null, 0, 'YAML_INPUT_TOO_LARGE', 'YAML input exceeds the maximum supported size');
  }

  const indentUnit = normalizeJsonIndent(indent);
  if (typeof text === 'string') {
    const fast = tryFastYaml(text, { mode: 'json', indentUnit });
    if (fast !== null) return fast;
  }

  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, {
    schema: 'core',
    maxAliasCount: MAX_ALIAS_EXPANSIONS,
    lineCounter,
    keepSourceTokens: false,
    uniqueKeys: false,
  });

  if (docs.length === 0) {
    return { text: 'null', multiDocument: false, documentCount: 0 };
  }

  for (const doc of docs) {
    assertNoDocErrors(doc, text, lineCounter);
    assertUniqueMapKeys(doc, text, lineCounter);
  }

  const pretty = indentUnit !== null;
  const writer = createChunkedWriter(indentUnit);
  const multiDocument = docs.length > 1;

  if (!multiDocument) {
    emitDocumentInto(docs[0], text, lineCounter, writer, 0, pretty);
  } else {
    writer.push('[');
    for (let i = 0; i < docs.length; i++) {
      if (i > 0) writer.push(',');
      if (pretty) writer.pushNewlineIndent(1);
      emitDocumentInto(docs[i], text, lineCounter, writer, 1, pretty);
    }
    if (pretty) writer.pushNewlineIndent(0);
    writer.push(']');
  }

  return {
    text: writer.finish(),
    multiDocument,
    documentCount: docs.length,
  };
}

/**
 * Parse YAML (core schema) and flatten directly into `.properties` lines,
 * preserving exact number literals.
 */
export function yamlToProperties(text, { maxInputBytes = YAML_MAX_INPUT_BYTES } = {}) {
  if (typeof text === 'string' && exceedsUtf8Bytes(text, maxInputBytes)) {
    throw yamlError(text, null, 0, 'YAML_INPUT_TOO_LARGE', 'YAML input exceeds the maximum supported size');
  }

  if (typeof text === 'string') {
    const fast = tryFastYaml(text, { mode: 'properties' });
    if (fast !== null) return fast;
  }

  const converted = yamlToJson(text, { indent: null, maxInputBytes });
  if (converted.documentCount === 0) {
    return { text: '', multiDocument: false, documentCount: 0 };
  }
  const { data, numberLiterals } = parseJsonPreservingNumberLiterals(converted.text);
  return {
    text: emitProperties(data, { numberLiterals }),
    multiDocument: converted.multiDocument,
    documentCount: converted.documentCount,
  };
}
