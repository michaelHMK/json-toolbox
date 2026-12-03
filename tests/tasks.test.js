import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskHandler } from '../src/worker/tasks.js';

function run(action, text, options = {}, handler = createTaskHandler()) {
  const response = handler({ id: 7, action, text, ...options });
  assert.equal(response.id, 7);
  assert.equal(response.ok, true, response.error);
  assert.ok(response.duration >= 0);
  return response.result;
}

function treeRow(handler, snapshotId, path) {
  return run('tree', undefined, { operation: 'reveal', kind: 'document', snapshotId, options: {}, path, count: 10 }, handler).activeRow;
}

test('format/minify preserve number spelling, precision and escaped paths', () => {
  const handler = createTaskHandler();
  const text = '{"a/b":{"~":[9007199254740993,1.2300,1e400,-0]},"exp":1E+02}';
  const formatted = run('format', text, { retainSnapshot: true }, handler);
  assert.equal(formatted.text, '{\n  "a/b": {\n    "~": [\n      9007199254740993,\n      1.2300,\n      1e400,\n      -0\n    ]\n  },\n  "exp": 1E+02\n}');
  assert.equal(Object.hasOwn(formatted, 'data'), false);
  assert.equal(Object.hasOwn(formatted, 'numberLiterals'), false);
  assert.equal(treeRow(handler, formatted.snapshotId, '/a~1b/~0/0').literal, '9007199254740993');
  assert.equal(treeRow(handler, formatted.snapshotId, '/a~1b/~0/2').literal, '1e400');
  assert.equal(run('minify', formatted.text).text, text);
});

test('fallback keeps native key ordering, duplicate-key semantics and normalized strings', () => {
  const handler = createTaskHandler();
  const text = '{"2":2.00,"1":1.00,"x":{"old":1e9},"x":3,"s":"\\u4e2d\\/","__proto__":4.00}';
  const expected = '{"1":1.00,"2":2.00,"x":3,"s":"中/","__proto__":4.00}';
  assert.equal(run('minify', text).text, expected);
  const parsed = run('parse', text, { retainSnapshot: true }, handler);
  const root = run('tree', undefined, { operation: 'update', kind: 'document', snapshotId: parsed.snapshotId, options: { expandLevel: 1 }, count: 20 }, handler);
  const entries = root.rows.filter((row) => row.kind === 'entry' && row.depth === 1);
  assert.deepEqual(entries.map((row) => row.key), ['1', '2', 'x', 's', '__proto__']);
  assert.equal(entries.find((row) => row.path === '/x').value, 3);
  assert.equal(entries.find((row) => row.path === '/__proto__').literal, '4.00');
  assert.equal(run('tree', undefined, { operation: 'reveal', kind: 'document', snapshotId: parsed.snapshotId, path: '/x/old' }, handler).revealIndex, -1);
});

test('cache retention does not change formatting semantics', () => {
  const text = '{"a/b":{"~":[9007199254740993,1.2300,1e400,-0]},"exp":1E+02}';
  for (const indent of ['2', '4', 'tab']) {
    const preferred = run('format', text, { indent, retainSnapshot: false, retainSearch: false });
    assert.equal(preferred.text, run('format', text, { indent }).text);
    assert.equal(preferred.snapshotId, undefined);
  }
  assert.equal(run('minify', text, { retainSearch: false }).text, run('minify', text).text);
});

test('large text-only formatting handles deep JSON without a recursive stack', () => {
  const depth = 10000;
  const source = '['.repeat(depth) + '0' + ']'.repeat(depth);
  const handler = createTaskHandler();
  const formatted = run('format', ' '.repeat(2 * 1024 * 1024) + source, {
    indent: 'tab', retainSnapshot: false, retainSearch: false,
  }, handler);
  assert.deepEqual(Object.keys(formatted), ['text', 'lenient']);
  assert.equal(formatted.text.length, depth * depth + 4 * depth + 1);
  let value = JSON.parse(formatted.text);
  for (let i = 0; i < depth; i++) {
    assert.equal(value.length, 1);
    value = value[0];
  }
  assert.equal(value, 0);
  assert.equal(handler({ action: 'search', text: '0' }).ok, false);
});

test('deep serialization normalizes keys and strings while preserving number literals', () => {
  const depth = 10000;
  const source = '['.repeat(depth) +
    '{"2":2.00,"1":1e400,"x":{"old":3.00},"x":-0,"a/b":{"~":9007199254740993},"s":"\\u4e2d\\/","__proto__":4.00}' +
    ']'.repeat(depth);
  const expected = '['.repeat(depth) +
    '{"1":1e400,"2":2.00,"x":-0,"a/b":{"~":9007199254740993},"s":"中/","__proto__":4.00}' +
    ']'.repeat(depth);
  assert.equal(run('minify', source, { retainSearch: false }).text, expected);
});

test('large numeric documents preserve every literal and lazily populate retained snapshots', (t) => {
  const tokens = Array.from({ length: 1200 }, (_, i) => ['1.20', '9007199254740993', '1e400', '-0'][i % 4]);
  const compact = '[' + tokens.join(',') + ']';
  const source = ' '.repeat(2 * 1024 * 1024) + compact;
  assert.equal(run('minify', source, { retainSearch: false }).text, compact);
  const handler = createTaskHandler();
  const formatted = run('format', source, { retainSnapshot: true }, handler);
  assert.equal(formatted.text, '[\n  ' + tokens.join(',\n  ') + '\n]');
  for (const index of [0, 1, 2, 3, 1199]) {
    assert.equal(treeRow(handler, formatted.snapshotId, '/' + index).literal, tokens[index]);
  }
  const parseSpy = t.mock.method(JSON, 'parse');
  const repeated = run('format', source, { retainSnapshot: true }, handler);
  assert.equal(repeated.text, formatted.text);
  assert.equal(parseSpy.mock.callCount(), 0);
});

test('large numeric documents still normalize strings and discard overwritten literals', () => {
  const numbers = Array(1200).fill('1.20').join(',');
  const source = ' '.repeat(2 * 1024 * 1024) +
    '{"x":[' + numbers + '],"x":null,"2":2.00,"1":1e400,"a/b":{"~":[' + numbers + ']},"s":"\\u4e2d\\/"}';
  const expected = '{"1":1e400,"2":2.00,"x":null,"a/b":{"~":[' + numbers + ']},"s":"中/"}';
  assert.equal(run('minify', source, { retainSearch: false }).text, expected);
  const handler = createTaskHandler();
  const formatted = run('format', source, { retainSnapshot: true }, handler);
  assert.equal(run('tree', undefined, { operation: 'reveal', kind: 'document', snapshotId: formatted.snapshotId, options: {}, path: '/x/0' }, handler).revealIndex, -1);
  assert.equal(treeRow(handler, formatted.snapshotId, '/a~1b/~0/1199').literal, '1.20');
  assert.equal(treeRow(handler, formatted.snapshotId, '/1').literal, '1e400');
});

for (const [indent, unit] of [['2', '  '], ['4', '    '], ['tab', '\t']]) {
  test(`format supports ${indent} indentation`, () => {
    assert.equal(run('format', '{"nested":[true,null]}', { indent }).text,
      `{\n${unit}"nested": [\n${unit}${unit}true,\n${unit}${unit}null\n${unit}]\n}`);
  });
}

test('format handles primitive roots and empty containers', () => {
  for (const text of ['null', 'true', '"text"', '[]', '{}', '-0', '1.00']) {
    assert.equal(run('format', text).text, text);
  }
});

test('search cache belongs to each session and survives invalid input', () => {
  const handler = createTaskHandler();
  const other = createTaskHandler();
  assert.equal(other({ action: 'search', text: 'needle' }).ok, false);
  const formatted = run('format', '{"a/b":{"~":"Needle"}}', {}, handler);
  assert.deepEqual(Object.keys(formatted), ['text', 'lenient']);
  assert.equal(handler({ action: 'parse', text: '{' }).ok, false);
  assert.deepEqual(run('search', 'needle', {}, handler), {
    highlights: ['/a~1b/~0'], forceExpand: ['', '/a~1b'], matchCount: 1, truncated: false,
  });
  assert.equal(other({ action: 'search', text: 'needle' }).ok, false);
  run('minify', '["replacement"]', {}, handler);
  assert.equal(run('search', 'needle', {}, handler).matchCount, 0);
  run('parse', 'null', {}, handler);
  assert.deepEqual(run('search', 'null', {}, handler).highlights, ['']);
});

test('clear releases worker search data and leaves the session reusable', () => {
  const handler = createTaskHandler();
  run('parse', '{"value":"needle"}', {}, handler);
  run('clear', undefined, {}, handler);
  assert.equal(handler({ action: 'search', text: 'needle' }).ok, false);
  run('format', '["next"]', {}, handler);
  assert.equal(run('search', 'next', {}, handler).matchCount, 1);
});

test('a text-only minify caller can release parsed data instead of retaining a search cache', () => {
  const handler = createTaskHandler();
  run('parse', '{"old":"needle"}', {}, handler);
  assert.equal(run('minify', '{"next":1.00}', { retainSearch: false }, handler).text, '{"next":1.00}');
  assert.equal(handler({ action: 'search', text: 'next' }).ok, false);
  run('minify', '{"next":1}', {}, handler);
  assert.equal(run('search', 'next', {}, handler).matchCount, 1);
});

test('escape/unescape round-trip quotes, control characters and Unicode', () => {
  const text = '中😀\n\t\r\u0000"\\/\u2028';
  assert.equal(run('unescape', run('escape', text).text).text, text);
  const rawControls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join('');
  assert.equal(run('unescape', 'raw' + rawControls + 'end').text, 'raw' + rawControls + 'end');
});

test('unescape accepts complete JSON strings as well as their contents', () => {
  for (const text of ['{"a":1}', 'quoted "value"\nline', '', '😀\\']) {
    const quoted = JSON.stringify(text);
    assert.equal(run('unescape', quoted).text, text);
    assert.equal(run('unescape', quoted.slice(1, -1)).text, text);
  }
  assert.equal(run('unescape', '  "value"\n').text, 'value');
  assert.equal(run('unescape', '123').text, '123');
});

test('unescape errors refer to original input after wrapping and control expansion', () => {
  const handler = createTaskHandler();
  for (const [text, position, line, column] of [
    ['\\x', 1, 1, 2],
    ['raw\n\\x', 5, 2, 2],
    ['\u0000\\x', 2, 1, 3],
    ['"\\x"', 2, 1, 3],
    ['tail\\', 5, 1, 6],
  ]) {
    const response = handler({ action: 'unescape', text });
    assert.equal(response.ok, false, text);
    assert.equal(response.code, 'INVALID_ESCAPE', text);
    assert.deepEqual([response.position, response.line, response.column], [position, line, column], text);
  }
});

test('worker errors preserve request ids, locale-neutral codes and JSON locations', () => {
  const handler = createTaskHandler();
  for (const [text, position, line, column] of [
    ['{"a":1,"b":}', 11, 1, 12],
    ['{"a":tru}', 8, 1, 9],
    ['{\n  "a":tru\n}', 11, 2, 10],
    ['{\n  1:1}', 4, 2, 3],
  ]) {
    const response = handler({ id: 42, action: 'parse', text });
    assert.equal(response.id, 42);
    assert.match(response.error, /JSON/);
    assert.equal(response.ok, false);
    assert.equal(response.code, 'INVALID_JSON');
    assert.deepEqual([response.position, response.line, response.column], [position, line, column]);
  }
  assert.equal(handler({ action: 'search', text: 'x' }).code, 'SEARCH_NOT_READY');
  assert.equal(handler({ action: 'tree', kind: 'document', snapshotId: 42, options: {} }).code, 'SNAPSHOT_UNAVAILABLE');
  const unknown = handler({ action: 'unknown', text: '{' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_ACTION');
  assert.equal(unknown.position, null);
});

test('search retains displayed numeric literals through every parsing route', () => {
  const handler = createTaskHandler();
  for (const [action, options] of [
    ['format', {}], ['format', { includeNumberLiterals: true }], ['minify', {}], ['parse', {}],
  ]) {
    run(action, '{"value":1.20,"large":9007199254740993}', options, handler);
    assert.equal(run('search', '1.20', {}, handler).matchCount, 1, action);
    assert.equal(run('search', '9007199254740993', {}, handler).matchCount, 1, action);
    assert.equal(run('search', '9007199254740992', {}, handler).matchCount, 0, action);
  }
  run('clear', undefined, {}, handler);
  run('parse', '{"value":1.2}', {}, handler);
  assert.equal(run('search', '1.20', {}, handler).matchCount, 0);
});

test('structural diff keeps escaped paths, previews and all change categories', () => {
  const result = run('diff', '{"a/b":1.00,"gone":true,"type":{},"stable":0}', {
    text2: '{"a/b":2.00,"new":null,"type":[],"stable":0}',
  });
  assert.deepEqual(result.stats, { added: 1, removed: 1, changed: 1, typeChanged: 1 });
  assert.equal(result.total, 4);
  const changed = result.diffs.find((diff) => diff.type === 'changed');
  assert.equal(changed.leftPath, '/a~1b');
  assert.equal(changed.leftPreview, '1.00');
  assert.equal(changed.rightPreview, '2.00');
});

test('keyed arrays support reordering, ignored fields and index fallback', () => {
  const left = '{"list":[{"id":1,"updated":1},{"id":2,"updated":2}]}';
  const right = '{"list":[{"id":2,"updated":3},{"id":1,"updated":4}]}';
  const result = run('diff', left, { text2: right, keyField: 'id', ignorePaths: ['list[*].updated'] });
  assert.equal(result.total, 0);
  assert.deepEqual(result.pairs, [['/list/0', '/list/1'], ['/list/1', '/list/0']]);
  assert.equal(result.keyFallback, false);
  const fallback = run('diff', '[1,2]', { text2: '[1,3]', keyField: 'id' });
  assert.equal(fallback.keyFallback, true);
  assert.equal(fallback.total, 1);
});

test('diff reports which input is invalid', () => {
  const handler = createTaskHandler();
  for (const action of ['diff', 'textDiff']) {
    const left = handler({ action, text: '{', text2: '{}' });
    const right = handler({ action, text: '{}', text2: '{\n  "a":tru}' });
    assert.equal(left.code, 'INVALID_JSON');
    assert.equal(left.side, 'left');
    assert.equal(right.code, 'INVALID_JSON');
    assert.equal(right.side, 'right');
    assert.deepEqual([right.position, right.line, right.column], [11, 2, 10]);
    assert.doesNotMatch(right.error, /[\u3400-\u9fff]/);
  }
});

test('text diff forwards indentation and preserves numeric literals in its result', () => {
  const result = run('textDiff', '{"x":1.00}', { text2: '{"x":2.00}', indent: 'tab' });
  assert.equal(result.aText, '{\n\t"x": 1.00\n}');
  assert.equal(result.bText, '{\n\t"x": 2.00\n}');
  assert.deepEqual(result.totalLines, [3, 3]);
  assert.equal(result.blocky, false);
  const counts = { same: 0, del: 0, add: 0 };
  for (const op of result.ops) counts[op.type] += op.count;
  assert.deepEqual(counts, { same: 2, del: 1, add: 1 });
});

test('lenient flag distinguishes strict JSON from JSONC/JSON5 and preserves strict-mode rejection', () => {
  const handler = createTaskHandler();
  assert.equal(run('format', '{"a":1}', {}, handler).lenient, false);
  assert.equal(run('minify', '{"a": 1}', {}, handler).lenient, false);
  assert.equal(run('parse', '{"a":1}', { retainSnapshot: true }, handler).lenient, false);

  const jsonc = '// comment\n{a: 9007199254740993, b: [0xFF, .5,],}';
  const formatted = run('format', jsonc, { retainSnapshot: true }, handler);
  assert.equal(formatted.lenient, true);
  assert.equal(formatted.text, '{\n  "a": 9007199254740993,\n  "b": [\n    255,\n    0.5\n  ]\n}');
  assert.equal(treeRow(handler, formatted.snapshotId, '/a').literal, '9007199254740993');
  assert.equal(run('search', '9007199254740993', {}, handler).matchCount, 1);

  assert.equal(run('minify', jsonc, {}, handler).lenient, true);
  assert.equal(run('minify', jsonc, {}, handler).text, '{"a":9007199254740993,"b":[255,0.5]}');

  const diff = run('diff', '{a: 1,}', { text2: '{"a": 2}', retainSnapshot: true }, handler);
  assert.equal(diff.lenient, true);
  assert.equal(diff.leftLenient, true);
  assert.equal(diff.rightLenient, false);
  assert.equal(diff.total, 1);
  assert.equal(run('textDiff', undefined, { snapshotId: diff.snapshotId }, handler).aText, '{\n  "a": 1\n}');

  const nonFinite = handler({ action: 'format', text: '{"a": Infinity}' });
  assert.equal(nonFinite.ok, false);
  assert.equal(nonFinite.code, 'INVALID_JSON');
  assert.deepEqual([nonFinite.position, nonFinite.line, nonFinite.column], [6, 1, 7]);

  const strict = handler({ action: 'format', text: jsonc, strict: true });
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'INVALID_JSON');
});

test('toYaml and fromYaml preserve number literals, indent and error locations', () => {
  const handler = createTaskHandler();
  const source = '{"big":9007199254740993,"dec":1.10,"country":"NO"}';
  const toYaml = run('toYaml', source, {}, handler);
  assert.equal(toYaml.lenient, false);
  assert.match(toYaml.text, /big: 9007199254740993/);
  assert.match(toYaml.text, /dec: 1\.10/);
  assert.match(toYaml.text, /country: 'NO'/);

  const lenientToYaml = run('toYaml', '// comment\n{a: 1.10,}', {}, handler);
  assert.equal(lenientToYaml.lenient, true);
  assert.equal(lenientToYaml.text, 'a: 1.10\n');

  const fromYaml = run('fromYaml', toYaml.text, { indent: '4' }, handler);
  assert.equal(fromYaml.multiDocument, false);
  assert.equal(fromYaml.documentCount, 1);
  assert.equal(fromYaml.text, '{\n    "big": 9007199254740993,\n    "dec": 1.10,\n    "country": "NO"\n}');

  const multi = run('fromYaml', 'a: 1\n---\nb: 2\n', { indent: '2' }, handler);
  assert.equal(multi.multiDocument, true);
  assert.equal(multi.documentCount, 2);

  const badYaml = handler({ action: 'fromYaml', text: 'a: .inf\n' });
  assert.equal(badYaml.ok, false);
  assert.equal(badYaml.code, 'YAML_NON_FINITE');
  assert.deepEqual([badYaml.line, badYaml.column], [1, 4]);
});

test('properties conversion actions forward options, preserve literals, support lenient JSON and report locations', () => {
  const handler = createTaskHandler();
  const propsSource = 'server.port = 8080\nserver.big = 9007199254740993\nlabels.country = NO\n';

  const toYaml = run('propertiesToYaml', propsSource, {}, handler);
  assert.match(toYaml.text, /port: 8080/);
  assert.match(toYaml.text, /big: 9007199254740993/);
  assert.match(toYaml.text, /country: 'NO'/);

  const toJson = run('propertiesToJson', propsSource, { indent: '4', inferTypes: false }, handler);
  assert.equal(
    toJson.text,
    '{\n    "server": {\n        "port": "8080",\n        "big": "9007199254740993"\n    },\n    "labels": {\n        "country": "NO"\n    }\n}',
  );

  const jsonToProps = run('jsonToProperties', '// comment\n{server: {port: 8080, dec: 1.20},}', {}, handler);
  assert.equal(jsonToProps.lenient, true);
  assert.equal(jsonToProps.text, 'server.port=8080\nserver.dec=1.20\n');

  const yamlToProps = run('yamlToProperties', 'a: 1\n---\nb: 2\n', {}, handler);
  assert.equal(yamlToProps.multiDocument, true);
  assert.equal(yamlToProps.documentCount, 2);
  assert.equal(yamlToProps.text, '[0].a=1\n[1].b=2\n');

  assert.equal(run('yamlToProperties', '# comment only\n', {}, handler).text, '');

  const conflict = handler({ action: 'propertiesToYaml', text: 'a.b = 1\na.b.c = 2\n' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'PROPERTIES_CONFLICT');
  assert.deepEqual([conflict.line, conflict.column], [2, 1]);

  const scalarRoot = handler({ action: 'jsonToProperties', text: '42' });
  assert.equal(scalarRoot.ok, false);
  assert.equal(scalarRoot.code, 'PROPERTIES_NON_CONTAINER');
});
