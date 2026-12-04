import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskHandler } from '../src/worker/tasks.js';
import { YAML_MAX_INPUT_BYTES } from '../src/core/yaml-to-json.js';
import { PROPERTIES_MAX_INPUT_BYTES } from '../src/core/properties.js';
import { LARGE_INPUT_THRESHOLD } from '../src/shared/text-input.js';
import { loadPage } from './helpers/page-dom.js';

const largeText = '原文 "first"\n' + 'x'.repeat(LARGE_INPUT_THRESHOLD + 1) + '\nlast';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function transfer(text) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  event.clipboardData = { types: ['text/plain'], getData: () => text };
  return event;
}

function setup(action, runTask, extra = {}) {
  const copied = [];
  const requests = [];
  const handler = createTaskHandler();
  let importOptions;
  const page = loadPage('transform', {
    bodyDataset: { action },
    expose: '{ textInput, runTransform, doClear, getOutput: () => outputText, getAction: () => action }',
    runTask: runTask || (async (task, payload) => {
      requests.push({ action: task, ...payload });
      return handler({ action: task, ...payload });
    }),
    createFileImport(options) {
      importOptions = { ...options };
      return {
        configure(next) { Object.assign(importOptions, next); },
        reset() {},
      };
    },
    copyText: async (text) => { copied.push(text); return true; },
    ...extra,
  });
  return { ...page, copied, requests, getImportOptions: () => importOptions, importText: (text) => importOptions.onImport({ text }) };
}

for (const action of ['escape', 'unescape']) {
  const source = action === 'escape' ? largeText : JSON.stringify(largeText);
  const expected = action === 'escape' ? JSON.stringify(largeText).slice(1, -1) : largeText;

  test(`${action} runs from the large editor and copies the complete source or result`, async () => {
    const page = setup(action);
    const input = page.get('input');
    const host = page.get('input-editor');
    const paste = transfer(source);
    input.events.paste(paste);
    assert.equal(paste.prevented, true);
    assert.equal(input.hidden, true);
    assert.equal(input.value, '');
    assert.equal(host.hidden, false);
    assert.equal(page.textInput.getText(), source);
    await page.get('btn-copy').click();
    assert.equal(page.copied.at(-1), source);

    host.events.keydown({ key: 'Enter', ctrlKey: true, preventDefault() {} });
    await flush();
    assert.equal(page.requests.at(-1).action, action);
    assert.equal(page.requests.at(-1).text, source);
    assert.equal(page.getOutput(), expected);
    await page.get('btn-copy').click();
    assert.equal(page.copied.at(-1), expected);

    const small = action === 'escape' ? 'small\ntext' : '"small\\ntext"';
    host.editor.replace(0, host.editor.length, small);
    assert.equal(page.textInput.getText(), small);
    host.events.keydown({ key: 'Enter', metaKey: true, preventDefault() {} });
    await flush();
    assert.equal(page.requests.at(-1).text, small);
    assert.equal(page.getOutput(), action === 'escape' ? 'small\\ntext' : 'small\ntext');
    page.doClear();
    assert.equal(page.textInput.getText(), '');
    assert.equal(host.hidden, true);
    assert.equal(page.get('output-text').textContent, '');
  });

  test(`${action} large imports retain the original source and complete automatic conversion`, async () => {
    const page = setup(action);
    page.importText(source);
    assert.equal(page.get('input').hidden, true);
    assert.equal(page.get('input').value, '');
    assert.equal(page.get('input-editor').hidden, false);
    assert.equal(page.textInput.getText(), source);
    await flush();
    assert.deepEqual(page.requests.map((request) => request.action), ['clear', action]);
    assert.equal(page.requests.at(-1).text, source);
    assert.equal(page.getOutput(), expected);
  });

  test(`${action} replacing large input and clearing isolate late transform results`, async () => {
    let finish;
    let cancellations = 0;
    const runTask = Object.assign((task) => task === action
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve({ ok: true, result: {} }), {
      cancel() { cancellations++; },
    });
    const page = setup(action, runTask);
    page.get('input').value = 'old';
    page.get('input').setSelectionRange(0, 3);
    const oldRun = page.runTransform();
    const previousCancellations = cancellations;
    page.get('input').events.paste(transfer(source));
    assert.equal(cancellations, previousCancellations + 1);
    finish({ ok: true, result: { text: 'stale output' }, duration: 1 });
    await oldRun;
    assert.equal(page.getOutput(), '');
    assert.equal(page.textInput.getText(), source);

    const pending = page.runTransform();
    page.doClear();
    finish({ ok: true, result: { text: 'cleared output' }, duration: 1 });
    await pending;
    assert.equal(page.getOutput(), '');
    assert.equal(page.textInput.getText(), '');
    assert.equal(page.get('input-editor').hidden, true);
  });
}

test('unescape selects the invalid character in the editable large input', async () => {
  const page = setup('unescape');
  const source = 'line\n'.repeat(Math.ceil(LARGE_INPUT_THRESHOLD / 5)) + '\\x';
  page.get('input').events.paste(transfer(source));
  await page.runTransform();
  const host = page.get('input-editor');
  assert.equal(page.textInput.getText(), source);
  assert.equal(host.hidden, false);
  assert.equal(host.focused, true);
  assert.equal(host.selectionStart, source.length - 1);
  assert.equal(host.value.slice(host.selectionStart, host.selectionEnd), 'x');
  assert.equal(page.get('error').hidden, false);
});

test('converter page switches format pairs in place, reconfigures options and imports, and swaps directions cleanly', async () => {
  const page = setup('toYaml');
  assert.equal(page.getAction(), 'toYaml');
  assert.equal(page.get('format-from').value, 'json');
  assert.equal(page.get('format-to').value, 'yaml');
  assert.equal(page.get('indent-field').hidden, true);
  assert.equal(page.get('infer-types-field').hidden, true);
  assert.equal(page.get('file-input').accept, '.json');
  assert.equal(page.getImportOptions().maxSize, 50 * 1024 * 1024);

  // Selecting the current target format as source automatically swaps to YAML -> JSON.
  page.get('input').value = 'a: 1\n---\nb: 2\n';
  page.get('format-from').value = 'yaml';
  page.get('format-from').events.change();
  assert.equal(page.getAction(), 'fromYaml');
  assert.equal(page.get('format-from').value, 'yaml');
  assert.equal(page.get('format-to').value, 'json');
  assert.equal(page.get('indent-field').hidden, false);
  assert.equal(page.get('infer-types-field').hidden, true);
  assert.equal(page.get('file-input').accept, '.yaml,.yml');
  assert.equal(page.getImportOptions().maxSize, YAML_MAX_INPUT_BYTES);
  assert.deepEqual([...page.getImportOptions().extensions], ['.yaml', '.yml']);
  assert.equal(page.get('input').value, 'a: 1\n---\nb: 2\n');

  page.get('indent').value = '4';
  await page.runTransform();
  assert.match(page.get('status').textContent, /statusJsonFromYaml/);
  assert.match(page.get('status').textContent, /statusYamlMultiDoc/);
  assert.equal(page.getOutput(), '[\n    {\n        "a": 1\n    },\n    {\n        "b": 2\n    }\n]');

  // Swapping direction switches back to JSON -> YAML in place, carrying over output without navigation.
  page.get('btn-swap-direction').click();
  await flush();
  assert.equal(page.getAction(), 'toYaml');
  assert.equal(page.get('indent-field').hidden, true);
  assert.equal(page.get('file-input').accept, '.json');
  assert.equal(page.getImportOptions().maxSize, 50 * 1024 * 1024);
  assert.equal(page.getOutput(), '- a: 1\n- b: 2\n');

  // Switch to Properties -> YAML and verify .properties import config, type inference toggle, and swap.
  page.get('format-from').value = 'properties';
  page.get('format-from').events.change();
  assert.equal(page.getAction(), 'propertiesToYaml');
  assert.equal(page.get('format-to').value, 'yaml');
  assert.equal(page.get('indent-field').hidden, true);
  assert.equal(page.get('infer-types-field').hidden, false);
  assert.equal(page.get('file-input').accept, '.properties');
  assert.equal(page.getImportOptions().maxSize, PROPERTIES_MAX_INPUT_BYTES);
  assert.deepEqual([...page.getImportOptions().extensions], ['.properties']);

  page.get('input').value = 'server.port = 8080\nserver.ssl.enabled = true\n';
  await page.runTransform();
  assert.equal(page.getOutput(), 'server:\n  port: 8080\n  ssl:\n    enabled: true\n');

  // Disabling type inference reruns active output with string scalars.
  page.get('infer-types').checked = false;
  page.get('infer-types').events.change();
  await flush();
  assert.equal(page.getOutput(), "server:\n  port: '8080'\n  ssl:\n    enabled: 'true'\n");

  // Switch target to JSON for Properties -> JSON, honoring indent and inferTypes.
  page.get('format-to').value = 'json';
  page.get('format-to').events.change();
  assert.equal(page.getAction(), 'propertiesToJson');
  assert.equal(page.get('indent-field').hidden, false);
  assert.equal(page.get('infer-types-field').hidden, false);
  page.get('infer-types').checked = true;
  page.get('indent').value = '2';
  await page.runTransform();
  assert.equal(page.getOutput(), '{\n  "server": {\n    "port": 8080,\n    "ssl": {\n      "enabled": true\n    }\n  }\n}');

  // Swapping Properties -> JSON runs JSON -> Properties with carried JSON output.
  page.get('btn-swap-direction').click();
  await flush();
  assert.equal(page.getAction(), 'jsonToProperties');
  assert.equal(page.get('format-from').value, 'json');
  assert.equal(page.get('format-to').value, 'properties');
  assert.equal(page.get('infer-types-field').hidden, true);
  assert.equal(page.getOutput(), 'server.port=8080\nserver.ssl.enabled=true\n');
  assert.match(page.get('status').textContent, /statusPropertiesGenerated/);

  // Non-container JSON shows direct error without parse-error prefix.
  page.get('input').value = '42';
  await page.runTransform();
  assert.equal(page.get('error').hidden, false);
  assert.equal(page.get('error').textContent, 'errPropertiesNonContainer');

  // Initial ?mode= query selects requested converter mode directly.
  const propsQueryPage = setup('toYaml', null, { search: '?mode=propertiesToJson' });
  assert.equal(propsQueryPage.getAction(), 'propertiesToJson');
  assert.equal(propsQueryPage.get('format-from').value, 'properties');
  assert.equal(propsQueryPage.get('format-to').value, 'json');
});

test('merged Escape/Unescape page toggles mode, swaps in place, and cancels stale tasks on mode switch', async () => {
  const page = setup('escape');
  page.get('input').value = '{"hi":"line1\\nline2"}';
  await page.runTransform();
  assert.equal(page.getOutput(), '{\\"hi\\":\\"line1\\\\nline2\\"}');

  // Clicking the already active mode keeps the existing result intact.
  page.get('mode-escape').click();
  assert.equal(page.getOutput(), '{\\"hi\\":\\"line1\\\\nline2\\"}');

  // Swapping direction moves escaped output to input and unescapes in place.
  page.get('btn-swap-direction').click();
  await flush();
  assert.equal(page.getAction(), 'unescape');
  assert.equal(page.get('mode-unescape').getAttribute('aria-pressed'), 'true');
  assert.equal(page.get('input').value, '{\\"hi\\":\\"line1\\\\nline2\\"}');
  assert.equal(page.getOutput(), '{"hi":"line1\\nline2"}');

  // Unescaping "" yields an empty string; swapping carries the empty result without raising an error.
  page.get('input').value = '""';
  await page.runTransform();
  assert.equal(page.getOutput(), '');
  page.get('btn-swap-direction').click();
  await flush();
  assert.equal(page.getAction(), 'escape');
  assert.equal(page.get('input').value, '');
  assert.equal(page.get('error').hidden, true);

  // Initial ?mode= query selects the requested mode within the page's allowed pair only.
  const queryPage = setup('escape', null, { search: '?mode=unescape' });
  assert.equal(queryPage.getAction(), 'unescape');
  const invalidQueryPage = setup('escape', null, { search: '?mode=fromYaml' });
  assert.equal(invalidQueryPage.getAction(), 'escape');

  // Switching mode cancels an in-flight worker task and discards its late reply.
  let finish;
  let cancellations = 0;
  const runTask = Object.assign((task) => task === 'escape'
    ? new Promise((resolve) => { finish = resolve; })
    : Promise.resolve({ ok: true, result: { text: 'ok' }, duration: 1 }), {
    cancel() { cancellations++; },
  });
  const pendingPage = setup('escape', runTask);
  pendingPage.get('input').value = 'abc';
  const pending = pendingPage.runTransform();
  const beforeSwitchCancellations = cancellations;
  pendingPage.get('mode-unescape').click();
  assert.equal(cancellations, beforeSwitchCancellations + 1);
  finish({ ok: true, result: { text: 'stale' }, duration: 1 });
  await pending;
  assert.equal(pendingPage.getOutput(), '');
  assert.equal(pendingPage.get('input').value, 'abc');
});

test('YAML and Properties inputs enforce their caps on import and on oversized in-place direction swap', async () => {
  const yamlInputPage = setup('fromYaml');
  assert.equal(yamlInputPage.getImportOptions().maxSize, YAML_MAX_INPUT_BYTES);
  const propsInputPage = setup('propertiesToYaml');
  assert.equal(propsInputPage.getImportOptions().maxSize, PROPERTIES_MAX_INPUT_BYTES);
  const minifyPage = setup('minify');
  assert.equal(minifyPage.getImportOptions().maxSize, 50 * 1024 * 1024);

  const hugePage = setup('toYaml');
  hugePage.textInput.setText('a: ' + 'x'.repeat(YAML_MAX_INPUT_BYTES));
  hugePage.get('btn-swap-direction').click();
  await flush();
  assert.equal(hugePage.getAction(), 'fromYaml');
  assert.equal(hugePage.get('error').hidden, false);
  assert.match(hugePage.get('error').textContent, /errYamlInputTooLarge/);

  const hugePropsPage = setup('jsonToProperties');
  hugePropsPage.textInput.setText('a=' + 'x'.repeat(PROPERTIES_MAX_INPUT_BYTES));
  hugePropsPage.get('btn-swap-direction').click();
  await flush();
  assert.equal(hugePropsPage.getAction(), 'propertiesToJson');
  assert.equal(hugePropsPage.get('error').hidden, false);
  assert.match(hugePropsPage.get('error').textContent, /errPropertiesInputTooLarge/);
});

test('direction swap preserves original input and output on oversized or failed reverse conversion and never overwrites newer edits', async () => {
  // 1. Valid >10 MiB JSON -> >10 MiB YAML: swap rejects before mutating mode, input, or output.
  const page = setup('toYaml');
  const oversizedJson = '{"a":"' + 'x'.repeat(YAML_MAX_INPUT_BYTES) + '"}';
  page.textInput.setText(oversizedJson);
  await page.runTransform();
  const yamlOutput = page.getOutput();
  assert.ok(yamlOutput.length > YAML_MAX_INPUT_BYTES);
  const requestsBeforeSwap = page.requests.length;

  await page.get('btn-swap-direction').click();
  await flush();
  assert.equal(page.getAction(), 'toYaml');
  assert.equal(page.textInput.getText(), oversizedJson);
  assert.equal(page.getOutput(), yamlOutput);
  assert.equal(page.requests.length, requestsBeforeSwap, 'reverse byte limit must reject before sending to Worker');
  assert.equal(page.get('error').hidden, false);
  assert.equal(page.get('error').textContent, 'errYamlInputTooLarge');

  // 2. Reverse conversion failure under the byte cap (array index > 10,000) keeps mode, input, and output intact.
  const propsPage = setup('jsonToProperties');
  const longArrayJson = '[' + Array.from({ length: 10002 }, (_, i) => i).join(',') + ']';
  propsPage.textInput.setText(longArrayJson);
  await propsPage.runTransform();
  const propsOutput = propsPage.getOutput();
  assert.ok(propsOutput.includes('[10001]=10001'));

  await propsPage.get('btn-swap-direction').click();
  await flush();
  assert.equal(propsPage.getAction(), 'jsonToProperties');
  assert.equal(propsPage.textInput.getText(), longArrayJson);
  assert.equal(propsPage.getOutput(), propsOutput);
  assert.equal(propsPage.get('error').hidden, false);
  assert.match(propsPage.get('error').textContent, /errPropertiesArrayIndexLimit/);

  // 3. Converting A then editing input to B swaps using B instead of overwriting B with A's stale output.
  const editPage = setup('toYaml');
  editPage.get('input').value = '{"old":1}';
  editPage.get('input').events.input();
  await editPage.runTransform();
  assert.equal(editPage.getOutput(), 'old: 1\n');

  editPage.get('input').value = 'fresh: 2';
  editPage.get('input').events.input();
  await editPage.get('btn-swap-direction').click();
  await flush();
  assert.equal(editPage.getAction(), 'fromYaml');
  assert.equal(editPage.textInput.getText(), 'fresh: 2');
  assert.equal(editPage.getOutput(), '{\n  "fresh": 2\n}');

  // 4. Editing inside the large editor also invalidates stale output for swap.
  const largeEditPage = setup('escape');
  largeEditPage.textInput.setText(largeText);
  await largeEditPage.runTransform();
  largeEditPage.get('input-editor').editor.replace(0, largeEditPage.get('input-editor').editor.length, '"hello\\nworld"');
  await largeEditPage.get('btn-swap-direction').click();
  await flush();
  assert.equal(largeEditPage.getAction(), 'unescape');
  assert.equal(largeEditPage.textInput.getText(), '"hello\\nworld"');
  assert.equal(largeEditPage.getOutput(), 'hello\nworld');
});
