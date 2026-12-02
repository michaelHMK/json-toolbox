// Optional browser check: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node bench/browser.mjs [repo] [--verify] [--large-edit [file.json]]
// Uses a local HTTP server; extension installation/i18n are outside this benchmark.
import { resolveExtension } from './extension-root.mjs';
import { measureLargeEdits } from './large-edit.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';

const { root } = resolveExtension(process.argv[2]?.startsWith('--') ? '.' : process.argv[2]);
const verify = process.argv.includes('--verify');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = createServer(async (request, response) => {
  try {
    const file = resolve(root, '.' + new URL(request.url, 'http://localhost').pathname);
    if (!file.startsWith(root + '/')) throw new Error('Invalid path');
    const data = await readFile(file);
    response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' })[extname(file)] || 'application/octet-stream');
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
  ignoreDefaultArgs: process.argv.includes('--large-edit') ? ['--hide-scrollbars'] : [],
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const rows = [];
const settled = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

try {
  for (const size of [20000, 50000]) {
    await page.goto(base + '/formatter.html');
    const data = Array(size).fill('ordinary');
    data[size - 1] = 'needle';
    await page.locator('#input').fill(JSON.stringify(data));
    await page.locator('#view-tree').click();
    await page.waitForFunction(() => !document.querySelector('#tree').hidden && document.querySelectorAll('#tree .entry').length > 0);
    await settled();
    await page.evaluate(() => {
      window.started = performance.now();
      const input = document.querySelector('#search');
      input.value = 'needle';
      input.dispatchEvent(new Event('input'));
    });
    await page.waitForFunction(() => document.querySelector('#match-info').textContent.includes('/'));
    await settled();
    const result = await page.evaluate(() => ({
      elapsedMs: +(performance.now() - window.started).toFixed(1),
      entries: document.querySelectorAll('#tree .entry').length,
      highlights: document.querySelectorAll('#tree .highlight').length,
      current: document.querySelector('.highlight.current')?.textContent,
    }));
    rows.push({ scenario: `search-${size} (includes 300ms debounce)`, ...result });
    if (verify) {
      assert.equal(result.highlights, 1);
      assert.match(result.current, /needle/);
      assert.ok(result.entries < 100);
      await page.locator('#tree').evaluate((element) => { element.scrollTop = 0; });
      await settled();
      assert.equal(await page.locator('#tree .entry[data-path="/0"]').count(), 1);
      assert.ok(await page.locator('#tree .entry').count() < 100);
      await page.locator('#match-next').click();
      await settled();
      assert.equal(await page.locator('#tree .highlight.current').count(), 1);
    }
    await page.locator('#btn-clear').click();
    assert.equal(await page.locator('#tree .entry').count(), 0);
  }

  await page.goto(base + '/compare.html');
  const data = Array(20000).fill('ordinary');
  await page.locator('#input-left').fill(JSON.stringify(data));
  data[data.length - 1] = 'changed';
  await page.locator('#input-right').fill(JSON.stringify(data));
  await page.evaluate(() => { window.started = performance.now(); document.querySelector('#btn-compare').click(); });
  await page.waitForFunction(() => !document.querySelector('#result').hidden && document.querySelectorAll('#struct-view .entry.current').length === 2);
  await settled();
  const result = await page.evaluate(() => ({
    elapsedMs: +(performance.now() - window.started).toFixed(1),
    entries: document.querySelectorAll('#struct-view .entry').length,
    current: document.querySelectorAll('#struct-view .entry.current').length,
  }));
  rows.push({ scenario: 'compare-20000-one-change', ...result });
  if (verify) {
    assert.equal(result.current, 2);
    assert.ok(result.entries < 200);
    await page.locator('#only-diff').check();
    await page.waitForFunction(() => document.querySelectorAll('#struct-view .entry:not(.virtual-close)').length === 4);
    assert.equal(await page.locator('#struct-view .entry:not(.virtual-close)').count(), 4);
    await page.locator('#view-text').click();
    await page.waitForFunction(() => document.querySelectorAll('.tline').length > 0);
    assert.equal(await page.locator('.tline.del').count(), 1);
    assert.equal(await page.locator('.tline.add').count(), 1);
    await page.locator('#btn-clear').click();
    assert.equal(await page.locator('.entry').count(), 0);
    assert.equal(await page.locator('.tline').count(), 0);
  }
  if (verify) {
    await page.goto(base + '/formatter.html');
    await page.locator('#file-input').setInputFiles({
      name: 'picked.json',
      mimeType: 'application/json',
      buffer: Buffer.from('\uFEFF{"picked":true}'),
    });
    await page.waitForFunction(() => document.querySelector('#output-text').textContent.includes('"picked": true'));
    assert.equal(await page.locator('#input').inputValue(), '{"picked":true}');
    assert.match(await page.locator('#file-name').textContent(), /^picked\.json/);
    await page.locator('#input').fill('{"edited":true}');
    assert.equal(await page.locator('#file-name').isHidden(), true);

    const largeFile = '{ "editable": true }' + ' '.repeat(256 * 1024);
    await page.locator('#file-input').setInputFiles({
      name: 'editable.json', mimeType: 'application/json', buffer: Buffer.from(largeFile),
    });
    await page.waitForFunction(() => document.querySelector('#output-text').textContent.includes('"editable": true'));
    const editor = page.locator('.large-input-editor .cm-content');
    assert.equal(await editor.isEditable(), true);
    assert.equal(await page.locator('#input').isHidden(), true);
    assert.equal(await page.locator('#input').inputValue(), '');
    assert.match(await page.locator('#file-name').textContent(), /^editable\.json/);

    await editor.evaluate((content) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['{ "dropped": [1, true] }'], 'drop.json', { type: 'application/json' }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        content.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
      }
    });
    await page.waitForFunction(() => document.querySelector('#output-text').textContent.includes('"dropped": ['));
    assert.equal(await page.locator('#input').inputValue(), '{ "dropped": [1, true] }');
    assert.match(await page.locator('#file-name').textContent(), /^drop\.json/);
    assert.equal(await page.locator('#file-drop-hint').isHidden(), true);

    const beforeInvalid = await page.locator('#input').inputValue();
    await page.locator('#file-input').setInputFiles({
      name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('{}'),
    });
    await page.waitForFunction(() => document.querySelector('#error').textContent === 'errFileType');
    assert.equal(await page.locator('#input').inputValue(), beforeInvalid);
    assert.match(await page.locator('#file-name').textContent(), /^drop\.json/);

    for (const action of ['minify', 'escape', 'unescape']) {
      await page.goto(`${base}/${action === 'unescape' ? 'escape' : action}.html`);
      if (action === 'unescape') await page.locator('#mode-unescape').click();
      const original = '{\r\n "a": 1, "b": [true, null]\r\n}';
      const source = action === 'unescape' ? JSON.stringify(original).slice(1, -1) : original;
      const expected = action === 'minify' ? '{"a":1,"b":[true,null]}'
        : action === 'escape' ? JSON.stringify(original).slice(1, -1) : original;
      await page.locator('#file-input').setInputFiles({
        name: `${action}.json`, mimeType: 'application/json', buffer: Buffer.from('\uFEFF' + source),
      });
      await page.waitForFunction((expected) => document.querySelector('#output-text').textContent === expected, expected);
      assert.equal(await page.locator('#input').inputValue(), source.replaceAll('\r\n', '\n'));
      assert.ok((await page.locator('#file-name').textContent()).startsWith(`${action}.json`));

      if (action === 'escape') {
        const input = page.locator('#input');
        await input.press('Control+End');
        await input.press('Space');
        await input.press('Control+Enter');
        const edited = JSON.stringify(await input.inputValue()).slice(1, -1);
        await page.waitForFunction((value) => document.querySelector('#output-text').textContent === value, edited);
      }

      await page.locator('#btn-clear').click();
      await page.evaluate(({ action, source }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([source], `${action}-drop.json`, { type: 'application/json' }));
        const pane = document.querySelector('#input-pane');
        for (const type of ['dragenter', 'dragover', 'drop']) {
          pane.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
        }
      }, { action, source });
      await page.waitForFunction((expected) => document.querySelector('#output-text').textContent === expected, expected);
      assert.equal(await page.locator('#input').inputValue(), source.replaceAll('\r\n', '\n'));
      assert.ok((await page.locator('#file-name').textContent()).startsWith(`${action}-drop.json`));
      assert.equal(await page.locator('#file-drop-hint').isHidden(), true);
    }
    // The HTTP preview normally shows bare i18n keys. Expose the line and
    // column substitutions supplied by the page for the imported file.
    await page.addInitScript(() => {
      chrome.i18n = { getMessage: (key, args) => key === 'errLineCol' ? `(line ${args[0]}, column ${args[1]})` : key };
    });
    await page.goto(base + '/minify.html');
    await page.locator('#file-input').setInputFiles({
      name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{\r\n"a":0,\r"b":]}'),
    });
    await page.locator('#error').waitFor({ state: 'visible' });
    assert.match(await page.locator('#error').textContent(), /\(line 3, column 5\)/);
    assert.equal(await page.locator('#input').evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), ']');

    await page.goto(base + '/escape.html');
    await page.locator('#input').fill('copy me');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
    });
    await page.locator('#btn-copy').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'statusCopied');
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error('denied'); };
      document.execCommand = () => false;
    });
    for (const entry of ['button', 'keyboard']) {
      if (entry === 'button') await page.locator('#btn-copy').click();
      else {
        await page.locator('#btn-clear').click();
        await page.locator('#input').evaluate((input) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData('text/plain', 'x'.repeat(300000));
          input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        });
        await page.locator('#btn-run').click();
        await page.waitForSelector('#output-text.virtual-text');
        await page.locator('#output-text').press('Control+a');
        await page.locator('#output-text').press('Control+c');
      }
      await page.waitForFunction(() => document.querySelector('#error').textContent === 'errCopyFailed');
      assert.equal(await page.locator('#status').textContent(), '');
      assert.equal(await page.locator('body > textarea').count(), 0, 'fallback textarea must be removed');
    }
  }
  const largeEditOption = process.argv.indexOf('--large-edit');
  if (largeEditOption !== -1) {
    const file = process.argv[largeEditOption + 1];
    rows.push(...await measureLargeEdits(browser, base, file?.startsWith('--') ? undefined : file));
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browser.version(), root: pathToFileURL(root).href, verify, results: rows }, null, 2));
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
