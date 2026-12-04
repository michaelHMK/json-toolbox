import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROPERTIES_MAX_INPUT_BYTES,
  parseProperties,
  propertiesToJson,
  propertiesToYaml,
  emitProperties,
  tryJsonToProperties,
} from '../src/core/properties.js';
import { parseJsonPreservingNumberLiterals, stringifyJsonData } from '../src/core/json.js';
import { emitYaml } from '../src/core/yaml-emit.js';
import { yamlToJson } from '../src/core/yaml-to-json.js';

test('parseProperties handles Java .properties syntax: BOM, delimiters, comments, continuations and escapes', () => {
  const input = [
    '\uFEFF# Hash comment with trailing backslash \\',
    '  ! Bang comment',
    'plain = hello world',
    'colon: value:with:colons=and=equals',
    'spaceKey   value after spaces',
    'emptyEq =',
    'emptyBare',
    'continued = first\\',
    '    second\\',
    '\tthird',
    'evenBackslashes = keep\\\\',
    'nextLine = ok',
    'oddBackslashes = keep\\\\\\',
    '   joined',
    'key\\ with\\=special\\:chars = \\ leading\\t\\n\\r\\f\\u4e2d\\u6587',
    'splitKey\\',
    '  .sub = \\u0041',
  ].join('\r\n');

  const { data } = parseProperties(input, { inferTypes: false });
  assert.deepEqual(data, {
    plain: 'hello world',
    colon: 'value:with:colons=and=equals',
    spaceKey: 'value after spaces',
    emptyEq: '',
    emptyBare: '',
    continued: 'firstsecondthird',
    evenBackslashes: 'keep\\',
    nextLine: 'ok',
    oddBackslashes: 'keep\\joined',
    'key with=special:chars': ' leading\t\n\r\f中文',
    splitKey: { sub: 'A' },
  });
});

test('parseProperties builds nested objects, arrays, escaped dots, bracket keys and prototype-safe properties', () => {
  const input = [
    'spring.datasource.url = jdbc:postgresql://localhost:5432/app',
    'logging.level.org\\.springframework\\.web = DEBUG',
    'logging.level[org.hibernate.SQL] = TRACE',
    'logging.level.[com.example.app] = INFO',
    'clusters[0].host = 10.0.0.1',
    'clusters[0].port = 6379',
    'clusters.[2].host = 10.0.0.3',
    'clusters[1].host = 10.0.0.2',
    'sparse[2] = tail',
    'sparse[1].nested = ok',
    'matrix[0][1] = 42',
    'errors.404 = Not Found',
    'errors.500 = Server Error',
    'literal\\[0\\] = not-an-array',
    'nonNumeric[10001abc] = key-not-index',
    'constructor.name = custom',
    'toString = safe',
    '__proto__.polluted = true',
  ].join('\n');

  const { data } = parseProperties(input, { inferTypes: true });
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(data, '__proto__'), true);
  assert.deepEqual(data.spring, { datasource: { url: 'jdbc:postgresql://localhost:5432/app' } });
  assert.deepEqual(data.logging, {
    level: {
      'org.springframework.web': 'DEBUG',
      'org.hibernate.SQL': 'TRACE',
      'com.example.app': 'INFO',
    },
  });
  assert.deepEqual(data.clusters, [{ host: '10.0.0.1', port: 6379 }, { host: '10.0.0.2' }, { host: '10.0.0.3' }]);
  assert.deepEqual(data.sparse, [null, { nested: 'ok' }, 'tail']);
  assert.deepEqual(data.matrix, [[null, 42]]);
  assert.deepEqual(data.errors, { 404: 'Not Found', 500: 'Server Error' });
  assert.equal(data['literal[0]'], 'not-an-array');
  assert.deepEqual(data.nonNumeric, { '10001abc': 'key-not-index' });
  assert.deepEqual(data.constructor, { name: 'custom' });
  assert.equal(data.toString, 'safe');
  assert.deepEqual(data['__proto__'], { polluted: true });
});

test('propertiesToJson and propertiesToYaml preserve number precision, handle type inference toggle and quote ambiguous YAML scalars', () => {
  const input = [
    'server.port = 8080',
    'server.ssl.enabled = true',
    'server.fallback = false',
    'server.optional = null',
    'server.empty =',
    'metrics.big = 9007199254740993',
    'metrics.dec = 1.20',
    'metrics.huge = 1e400',
    'metrics.negZero = -0',
    'strings.leadingZero = 0123',
    'strings.phone = +8613800138000',
    'strings.semver = 1.2.3',
    'strings.country = NO',
    'strings.truthyWord = YES',
    'strings.multiline = line1\\nline2',
    'override.val = 1.20',
    'override.val = null',
  ].join('\n');

  const jsonInferred = propertiesToJson(input, { indent: '2', inferTypes: true }).text;
  assert.equal(
    jsonInferred,
    [
      '{',
      '  "server": {',
      '    "port": 8080,',
      '    "ssl": {',
      '      "enabled": true',
      '    },',
      '    "fallback": false,',
      '    "optional": null,',
      '    "empty": ""',
      '  },',
      '  "metrics": {',
      '    "big": 9007199254740993,',
      '    "dec": 1.20,',
      '    "huge": 1e400,',
      '    "negZero": -0',
      '  },',
      '  "strings": {',
      '    "leadingZero": "0123",',
      '    "phone": "+8613800138000",',
      '    "semver": "1.2.3",',
      '    "country": "NO",',
      '    "truthyWord": "YES",',
      '    "multiline": "line1\\nline2"',
      '  },',
      '  "override": {',
      '    "val": null',
      '  }',
      '}',
    ].join('\n'),
  );

  const yamlInferred = propertiesToYaml(input, { inferTypes: true }).text;
  assert.match(yamlInferred, /port: 8080/);
  assert.match(yamlInferred, /enabled: true/);
  assert.match(yamlInferred, /big: 9007199254740993/);
  assert.match(yamlInferred, /dec: 1\.20/);
  assert.match(yamlInferred, /huge: 1e400/);
  assert.match(yamlInferred, /negZero: -0/);
  assert.match(yamlInferred, /leadingZero: '0123'/);
  assert.match(yamlInferred, /country: 'NO'/);
  assert.match(yamlInferred, /truthyWord: 'YES'/);
  assert.match(yamlInferred, /multiline: \|-\n    line1\n    line2/);
  // YAML output round-trips back to identical JSON.
  assert.equal(yamlToJson(yamlInferred, { indent: '2' }).text, jsonInferred);

  // With inferTypes=false, all scalar values stay strings in both JSON and YAML.
  const jsonStrings = JSON.parse(propertiesToJson('a=8080\nb=true\nc=null\n', { indent: null, inferTypes: false }).text);
  assert.deepEqual(jsonStrings, { a: '8080', b: 'true', c: 'null' });
  const yamlStrings = propertiesToYaml('a=8080\nb=true\nc=null\n', { inferTypes: false }).text;
  assert.equal(yamlStrings, "a: '8080'\nb: 'true'\nc: 'null'\n");
});

test('parseProperties handles empty/comment-only input, root arrays and indentation options', () => {
  assert.equal(propertiesToJson('# only comment\n   \n! another', { indent: '2' }).text, '{}');
  assert.equal(propertiesToYaml('# only comment\n').text, '{}\n');
  assert.equal(propertiesToJson('[0].a = 1\n[1].b = 2\n', { indent: 'tab' }).text, '[\n\t{\n\t\t"a": 1\n\t},\n\t{\n\t\t"b": 2\n\t}\n]');
  assert.equal(propertiesToYaml('[0].a = 1\n[1].b = 2\n').text, '- a: 1\n- b: 2\n');
});

test('parseProperties reports precise line/column errors for syntax, conflicts, array index limits and size limits', () => {
  const cases = [
    ['missing key', 'a = 1\n= value\n', 'INVALID_PROPERTIES', 2, 1],
    ['incomplete unicode', 'a = \\u123\n', 'INVALID_PROPERTIES', 1, 5],
    ['invalid unicode hex', 'a = x\\u12GZ\n', 'INVALID_PROPERTIES', 1, 6],
    ['unclosed bracket', 'ok = 1\na[0.b = 2\n', 'INVALID_PROPERTIES', 2, 2],
    ['unexpected closing bracket', 'a]b = 1\n', 'INVALID_PROPERTIES', 1, 2],
    ['trailing text after bracket', 'a[0]foo = 1\n', 'INVALID_PROPERTIES', 1, 5],
    ['scalar then object conflict', 'a.b = 1\na.b.c = 2\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['object then scalar conflict', 'a.b.c = 2\na.b = 1\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['array then object conflict', 'items[0] = a\nitems.name = b\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['object then array conflict', 'items.name = b\nitems[0] = a\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['explicit null array element then object', 'items[0] = null\nitems[0].name = a\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['root array then object', '[0] = a\nname = b\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['array index limit', 'ok = 1\narr[10001] = x\n', 'PROPERTIES_ARRAY_INDEX_LIMIT', 2, 4],
  ];

  for (const [label, input, code, line, col] of cases) {
    assert.throws(
      () => parseProperties(input),
      (err) => {
        assert.equal(err.code, code, label);
        assert.equal(err.line, line, `${label} line`);
        assert.equal(err.column, col, `${label} col`);
        return true;
      },
    );
  }

  assert.equal(PROPERTIES_MAX_INPUT_BYTES, 50 * 1024 * 1024);
  assert.throws(
    () => parseProperties('a=' + 'x'.repeat(120), { maxInputBytes: 64 }),
    (err) => err.code === 'PROPERTIES_INPUT_TOO_LARGE',
  );
});

test('emitProperties flattens nested structures, escapes tricky keys/values, preserves literals and rejects non-containers', () => {
  const source = JSON.stringify({
    server: { port: 8080, emptyObj: {}, emptyArr: [] },
    'org.spring': { 'a[0]': '  lead\nline2', '#hash': '!bang', 'k=1:2 3': 'a\\b' },
    '': { nested: [true, null, ''] },
    clusters: [{ host: '10.0.0.1' }, { host: '10.0.0.2' }],
  });
  const withLiterals = source.replace('8080', '9007199254740993');
  const { data, numberLiterals } = parseJsonPreservingNumberLiterals(withLiterals);
  const props = emitProperties(data, { numberLiterals });
  assert.match(props, /^server\.port=9007199254740993$/m);
  assert.match(props, /^org\\\.spring\.a\\\[0\\\]=\\ \\ lead\\nline2$/m);
  assert.match(props, /^\[\]\.nested\[0\]=true$/m);
  assert.match(props, /^clusters\[1\]\.host=10\.0\.0\.2$/m);

  // Round-trip back to JSON (empty containers are omitted in flat .properties).
  const roundTripped = propertiesToJson(props, { indent: null }).text;
  assert.equal(roundTripped.includes('"port":9007199254740993'), true);
  const parsedBack = JSON.parse(roundTripped);
  assert.deepEqual(parsedBack['org.spring'], { 'a[0]': '  lead\nline2', '#hash': '!bang', 'k=1:2 3': 'a\\b' });
  assert.deepEqual(parsedBack[''], { nested: [true, null, ''] });
  assert.deepEqual(parsedBack.clusters, [{ host: '10.0.0.1' }, { host: '10.0.0.2' }]);

  assert.equal(emitProperties({}), '');
  assert.equal(emitProperties([]), '');
  for (const scalar of [null, true, 42, 'hello']) {
    assert.throws(() => emitProperties(scalar), (err) => err.code === 'PROPERTIES_NON_CONTAINER');
  }
});

test('seeded property test: random nested containers round-trip through Properties -> JSON and Properties -> YAML', () => {
  let seed = 0x13572468;
  function rand() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  function pick(list) {
    return list[Math.floor(rand() * list.length)];
  }
  const trickyKeys = ['alpha', 'a.b', 'x[0]', '#tag', '!bang', 'k=v:1', 'sp ace', '', '0', '404', '中文.键'];
  const safeStrings = ['', 'plain', '  spaced', '\tlead', 'line1\nline2', '0123', 'NO', 'YES', 'a\\b', 'http://a:80/x?k=1'];
  const numTokens = ['0', '-0', '42', '9007199254740993', '1.20', '1e400', '-12.340'];

  function genLeaf() {
    const kind = Math.floor(rand() * 4);
    if (kind === 0) return 'null';
    if (kind === 1) return rand() < 0.5 ? 'true' : 'false';
    if (kind === 2) return pick(numTokens);
    return JSON.stringify(pick(safeStrings));
  }

  function genContainer(depth) {
    const isArray = rand() < 0.35;
    if (isArray) {
      const len = 1 + Math.floor(rand() * 3);
      return '[' + Array.from({ length: len }, () => (depth < 2 && rand() < 0.4 ? genContainer(depth + 1) : genLeaf())).join(',') + ']';
    }
    const len = 1 + Math.floor(rand() * 3);
    const entries = new Map();
    for (let k = 0; k < len; k++) {
      const base = pick(trickyKeys);
      const key = base === '' ? '' : `${base}_${k}`;
      entries.set(key, depth < 2 && rand() < 0.4 ? genContainer(depth + 1) : genLeaf());
    }
    return '{' + [...entries.entries()].map(([k, v]) => JSON.stringify(k) + ':' + v).join(',') + '}';
  }

  for (let trial = 0; trial < 80; trial++) {
    const compactJson = genContainer(0);
    const { data, numberLiterals } = parseJsonPreservingNumberLiterals(compactJson);
    const props = emitProperties(data, { numberLiterals });
    const backJson = propertiesToJson(props, { indent: null }).text;
    assert.equal(backJson, compactJson, `JSON round-trip mismatch (trial ${trial}):\n${props}`);
    const backYaml = propertiesToYaml(props).text;
    assert.equal(yamlToJson(backYaml, { indent: null }).text, compactJson, `YAML round-trip mismatch (trial ${trial}):\n${props}`);
  }
});

test('tryJsonToProperties matches emitProperties across wide upgrades, large arrays, >16 keys and bails out safely', () => {
  const fastPathCases = [
    // Pure-ASCII JSON with \uXXXX in both key and value (upgrades output and prefixBuf mid-stream)
    '{"ascii":"plain","\\u65e5\\u672c":{"nested":"\\u4e2d\\u6587"},"tail":"ok"}',
    // Lone surrogates, special keys (# and ! at root vs nested, empty key, punctuation)
    '{"":"empty","#root":1,"!bang":2,"sub":{"#nested":3,"a.b":"  lead","x[0]":"\\ud800"}}',
    // >16 keys (Set promotion) and multi-digit array index (>=1000)
    JSON.stringify({
      ...Object.fromEntries(Array.from({ length: 24 }, (_, idx) => [`k${idx}`, idx])),
      items: Array.from({ length: 1005 }, (_, idx) => idx),
    }),
    // Precision literals and empty containers
    '{"big":9007199254740993,"dec":1.20,"neg":-0,"empty":{},"arr":[]}',
    '{}',
    '[]',
  ];

  for (const src of fastPathCases) {
    const fast = tryJsonToProperties(src);
    assert.notEqual(fast, null, `Expected fast path hit for: ${src.slice(0, 80)}`);
    const { data, numberLiterals } = parseJsonPreservingNumberLiterals(src);
    assert.equal(fast, emitProperties(data, { numberLiterals }));
  }

  for (const bailout of [
    '42',
    '"scalar"',
    '{"a":1,"b":2,"a":3}',
    '{"a":1,"\\u0061":2}',
    '{"b":1,"0":2}',
    '{a: 1}',
    '{"a": 1,}',
  ]) {
    assert.equal(tryJsonToProperties(bailout), null, `Expected bailout for: ${bailout}`);
  }
});

test('propertiesToJson and propertiesToYaml match full parser across streaming prefix cache and fallback edges', () => {
  const crLines = Array.from({ length: 3000 }, (_, idx) => `svc.g${Math.floor(idx / 10)}.k${idx % 10}=v${idx}`);
  const validCases = [
    // Prefix-cache sibling leaves, array-of-objects transitions, >16 keys
    [
      'services.svc0.name=alpha',
      'services.svc0.port=8080',
      'services.svc0.nodes[0].host=10.0.0.1',
      'services.svc0.nodes[0].port=80',
      'services.svc0.nodes[1].host=10.0.0.2',
      'services.svc0.tags[0]=a',
      'services.svc0.tags[1]=b',
      'services.svc1.name=beta',
      ...Array.from({ length: 20 }, (_, idx) => `wide.k${idx}=${idx}`),
    ].join('\n'),
    // Grouped prefix with value escapes (YAML block scalars, lone/paired surrogates, continuations, ASCII->UTF16 upgrade)
    [
      'grp.a.plain=ok',
      'grp.a.tab=x\\ty',
      'grp.a.block=line1\\nline2',
      'grp.a.trailingSp=line1 \\nline2',
      'grp.a.cr=line1\\rline2',
      'grp.a.ff=a\\fb',
      'grp.a.slash=a\\\\b',
      'grp.a.leadSp=\\ leading',
      'grp.a.wide=\\u4e2d\\u6587',
      'grp.a.surrPair=\\ud83d\\ude00',
      'grp.a.loneSurr=\\ud800',
      'grp.a.contLf=first\\\n  second',
      'grp.a.contCrlf=first\\\r\n  second',
      'grp.a.contCr=first\\\r  second',
      'grp.a.contSep \\\n  = ok',
      'grp.a.contColon \\\r  : ok2',
      'grp.a.contNum=1\\\n.20',
      'grp.a.contBool=tru\\\n  e',
      'grp.a.contNull=nu\\\r  ll',
      'grp.a.even=keep\\\\',
      'grp.a.next=ok',
      'grp.a.odd=keep\\\\\\',
      '  joined',
      'grp.b.tail=eof\\',
    ].join('\n'),
    // Escaped keys mixed with plain keys, bracket keys, wide keys, continuations, and fallback cases
    [
      'logging.level.org\\.springframework\\.web=DEBUG',
      'logging.level.plain=INFO',
      'a.b.p=0',
      'a.b.x\\.y.k1=1',
      'a.b.x\\.y.k2=2',
      'a.b[x.y].k3=3',
      'a.b.q=4',
      'a.z=5',
      'wide.\\u4e2d\\u6587=ok',
      'nl.key\\nline=1',
      'split\\\n  .sub=1',
      'k\\=1\\:2\\ 3=v',
      'proto.\\u005f_proto__.safe=yes',
      'idx.\\u0030=zero',
      'dup.k=1',
      'dup.\\u006b=2',
      'arr[0].v=\\t1',
    ].join('\n'),
    // Trailing empty key / empty segment right after cached prefix
    'a.b.c=1\na.b.=2\n',
    'a.b.c=1\na.b..d=2\n',
    // Standalone CR line endings with comments, empty lines, escapes, continuations, and mixed line breaks
    '# comment with CR\r  ! bang CR\r\r\ra.b=1\ra.c=\\t2\ra.d\\.e=\\u4e2d\ra.cont=hi\\\r  there\rmixed.x=1\r\nmixed.y=2\nmixed.z=3\r',
    crLines.join('\r'),
    // YAML key expanding past 1024 chars via control-char quoting
    `${'\x01'.repeat(200)}=1\n`,
    // Fallback cases: out-of-order merge, duplicate overwrite, sparse array, array-index key, __proto__
    'a.x=1\nb.y=2\na.z=3\na.x=9\narr[2]=two\nerrors.404=missing\n__proto__.safe=yes\n',
  ];

  for (const src of validCases) {
    for (const inferTypes of [true, false]) {
      const parsed = parseProperties(src, { inferTypes });
      assert.equal(
        propertiesToJson(src, { indent: '2', inferTypes }).text,
        stringifyJsonData(parsed.data, { indent: '2', numberLiterals: parsed.numberLiterals }),
        `propertiesToJson mismatch (inferTypes=${inferTypes}) for:\n${src.slice(0, 80)}`,
      );
      assert.equal(
        propertiesToYaml(src, { inferTypes }).text,
        emitYaml(parsed.data, { numberLiterals: parsed.numberLiterals }),
        `propertiesToYaml mismatch (inferTypes=${inferTypes}) for:\n${src.slice(0, 80)}`,
      );
    }
  }

  // CR-only and LF-only multi-thousand-line fixtures must agree across all Properties entry points.
  const crText = crLines.join('\r');
  const lfText = crLines.join('\n');
  assert.deepEqual(parseProperties(crText).data, parseProperties(lfText).data);
  assert.equal(propertiesToJson(crText, { indent: '2' }).text, propertiesToJson(lfText, { indent: '2' }).text);
  assert.equal(propertiesToYaml(crText).text, propertiesToYaml(lfText).text);
  assert.equal(propertiesToJson('a=\\u4e2d\n', { indent: null }).text, '{"a":"中"}');

  // Errors and conflicts must still report exact line/column across streaming escapes and CRs
  const errorCases = [
    ['incomplete unicode', 'a.b=1\na.c=\\u123\n', 'INVALID_PROPERTIES', 2, 5],
    ['invalid unicode hex', 'a.b=1\na.c=x\\u12GZ\n', 'INVALID_PROPERTIES', 2, 6],
    ['missing key with escaped value', 'a.b=1\n= val\\t1\n', 'INVALID_PROPERTIES', 2, 1],
    ['plain vs escaped conflict', 'a.b=1\na.\\u0062.c=2\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['escaped object then scalar conflict', 'a.x\\.y.c=1\na.x\\.y=2\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['prefix cache conflict 1', 'a.b.c=1\na.b=2\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['prefix cache conflict 2', 'a.b.c=1\na.b.[0]=2\n', 'PROPERTIES_CONFLICT', 2, 1],
    ['prefix cache conflict 3', 'a.[0].x=1\na.b=2\n', 'PROPERTIES_CONFLICT', 2, 1],
  ];
  for (const [label, src, code, line, col] of errorCases) {
    for (const fn of [() => propertiesToJson(src), () => propertiesToYaml(src)]) {
      assert.throws(
        fn,
        (err) => err.code === code && err.line === line && err.column === col,
        `${label} (${code} ${line}:${col})`,
      );
    }
  }
});

test('emitProperties handles deeply nested objects iteratively without overflowing the call stack', () => {
  const depth = 4000;
  let root = {};
  let cursor = root;
  for (let i = 0; i < depth; i++) {
    const next = {};
    cursor.a = next;
    cursor = next;
  }
  cursor.leaf = 1;
  const props = emitProperties(root);
  assert.equal(props, 'a.'.repeat(depth) + 'leaf=1\n');
});
