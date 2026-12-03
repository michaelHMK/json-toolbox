// node bench/browser.mjs --large-edit [path/to/single-line.json]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { formatJson } from '../src/core/json.js';

function makeFixture() {
  const bytes = 10 * 1024 * 1024;
  const row = '{"name":"测试用户","active":true,"payload":"' + 'x'.repeat(128) + '"}';
  const prefix = '{"records":[';
  const tail = '],"padding":"';
  // The final window is wider than an equal number of ASCII characters.
  const suffix = '末'.repeat(4096) + '"}';
  const available = bytes - Buffer.byteLength(prefix + tail + suffix);
  const count = Math.floor((available + 1) / Buffer.byteLength(row + ','));
  const text = prefix + Array(count).fill(row).join(',') + tail;
  return Buffer.from(text + 'x'.repeat(bytes - Buffer.byteLength(text + suffix)) + suffix);
}

// Capture the real event before the page handles it. Lazy editor creation and
// the first opportunity to paint are both included, without Playwright IPC.
async function measurePaint(page, target, eventType, perform) {
  await target.evaluate((element, type) => {
    window.editPaintMs = null;
    element.addEventListener(type, () => {
      const start = performance.now();
      function ready() {
        if (!document.querySelector('.large-input-editor .cm-content')?.isContentEditable) {
          requestAnimationFrame(ready);
        } else {
          requestAnimationFrame(() => { window.editPaintMs = performance.now() - start; });
        }
      }
      requestAnimationFrame(ready);
    }, { capture: true, once: true });
  }, eventType);
  await perform();
  await page.waitForFunction(() => window.editPaintMs !== null);
  return page.evaluate(() => Math.round(window.editPaintMs));
}

async function checkClipboard(page, expected) {
  const actual = await page.evaluate(async () => {
    const bytes = new TextEncoder().encode(await navigator.clipboard.readText());
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  });
  assert.equal(actual, createHash('sha256').update(expected).digest('hex'), 'full clipboard contents');
}

async function selectAndCopy(page, editor) {
  await editor.press('ControlOrMeta+A');
  await page.keyboard.press('ControlOrMeta+C');
}

async function verifyScrollToEnd(page, editor) {
  // Give the native scrollbar a track without platform-dependent arrow buttons.
  await page.addStyleTag({ content: `
    .cm-scroller::-webkit-scrollbar { height: 16px }
    .cm-scroller::-webkit-scrollbar-button { display: none }
    .cm-scroller::-webkit-scrollbar-thumb { background: gray }
  ` });
  const { left, right, y, height } = await editor.evaluate(async (element) => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const scroller = element.closest('.cm-scroller');
    const rect = scroller.getBoundingClientRect();
    const height = scroller.offsetHeight - scroller.clientHeight;
    return { left: rect.left, right: rect.left + scroller.clientWidth,
      y: rect.top + scroller.clientHeight + height / 2, height };
  });
  assert.ok(height > 0, 'horizontal scrollbar is visible');
  await page.mouse.move(left + 5, y);
  await page.mouse.down();
  await page.mouse.move((left + right) / 2, y);
  // Let the editor replace the middle of the line while the thumb is held.
  const fraction = await editor.evaluate(async (element) => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const scroller = element.closest('.cm-scroller');
    return scroller.scrollLeft / (scroller.scrollWidth - scroller.clientWidth);
  });
  await page.mouse.move(right - 1, y, { steps: 4 });
  await page.mouse.up();
  assert.ok(fraction > 0.45 && fraction < 0.55, 'thumb should stay under the pointer halfway across');
  await waitForVisibleTail(page);
}

async function waitForVisibleTail(page) {
  await page.waitForFunction(async () => {
    const { EditorView } = await import('/vendor/codemirror.js');
    const view = EditorView.findFromDOM(document.querySelector('.large-input-editor .cm-content'));
    const tail = view.coordsForChar(view.state.doc.length - 1);
    const bounds = view.scrollDOM.getBoundingClientRect();
    return view.scrollDOM.scrollLeft >= view.scrollDOM.scrollWidth - view.scrollDOM.clientWidth - 1 &&
      tail && tail.left >= bounds.left - 1 && tail.right <= bounds.right + 1 &&
      tail.top >= bounds.top - 1 && tail.bottom <= bounds.bottom + 1;
  }, undefined, { timeout: 5000 });
}

async function verifyMiddleEdit(page, editor, sourceLength) {
  const view = await editor.evaluateHandle(async (element) => {
    const { EditorView } = await import('/vendor/codemirror.js');
    return EditorView.findFromDOM(element);
  });
  const scrollTo = (fraction, extra = 0) => view.evaluate((view, { fraction, extra }) => {
    const scroller = view.scrollDOM;
    scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) * fraction + extra;
    return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, { fraction, extra });

  const point = await view.evaluate((view) => {
    const bounds = view.scrollDOM.getBoundingClientRect();
    const line = view.contentDOM.querySelector('.cm-line').getBoundingClientRect();
    return { x: Math.round(bounds.left + view.scrollDOM.clientWidth / 2), y: Math.round(line.top + line.height / 2) };
  });
  const readCaret = () => view.evaluate(async (view, { x, y }) => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const caret = document.caretRangeFromPoint(x, y);
    return { underPointer: view.posAtDOM(caret.startContainer, caret.startOffset), selected: view.state.selection.main.head };
  }, point);

  // Scroll within the drawn text first, then jump far enough to leave the
  // previous caret behind. Both clicks must keep the chosen glyph in place.
  await scrollTo(0.5);
  for (const [fraction, extra] of [[0.5, 2000], [0.75, 0]]) {
    await scrollTo(fraction, extra);
    const { underPointer: offset } = await readCaret();
    assert.ok(offset > sourceLength * 0.1 && offset < sourceLength * 0.9, 'click in the interior of the single line');
    await page.mouse.click(point.x, point.y);
    assert.deepEqual(await readCaret(), { underPointer: offset, selected: offset }, 'clicked character stays under the pointer');

    await page.keyboard.insertText('!');
    const edit = await view.evaluate((view, offset) => ({
      text: view.state.sliceDoc(offset, offset + 1), head: view.state.selection.main.head,
    }), offset);
    assert.deepEqual(edit, { text: '!', head: offset + 1 }, 'first keystroke edits at the clicked offset');
  }
  await page.keyboard.press('ControlOrMeta+Z');
  await page.keyboard.press('ControlOrMeta+Z');
  await view.dispose();
}

async function assertVerticalThumbDrag(page, label) {
  // Keep Chromium's native scrollbar (not ::-webkit-scrollbar) so the
  // compositor-driven thumb-drag path is exercised.
  const metrics = await page.evaluate(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const scroller = document.querySelector('.large-input-editor .cm-scroller');
    const rect = scroller.getBoundingClientRect();
    const width = scroller.offsetWidth - scroller.clientWidth;
    return {
      x: rect.left + scroller.clientWidth + width / 2,
      top: rect.top,
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      width,
    };
  });
  assert.ok(metrics.width > 0, `${label}: vertical scrollbar is visible`);

  // Regardless of platform arrow buttons or thumb height, track travel is
  // strictly shorter than clientHeight, so 1:1 tracking must satisfy
  // ratio > travel / clientHeight and advance on every drag step.
  const startY = metrics.top + 30;
  const travel = Math.round(metrics.clientHeight * 0.6);
  const minExpectedRatio = travel / metrics.clientHeight;
  const steps = 10;
  await page.mouse.move(metrics.x, startY);
  await page.mouse.down();
  let droppedSteps = 0;
  const scrollHeights = new Set([metrics.scrollHeight]);
  for (let step = 1; step <= steps; step++) {
    const before = await page.evaluate(() => document.querySelector('.large-input-editor .cm-scroller').scrollTop);
    await page.mouse.move(metrics.x, startY + (travel * step) / steps);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const after = await page.evaluate(() => {
      const scroller = document.querySelector('.large-input-editor .cm-scroller');
      return { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight };
    });
    scrollHeights.add(after.scrollHeight);
    if (after.scrollTop <= before) droppedSteps++;
  }
  await page.mouse.up();
  const ratio = await page.evaluate(() => {
    const scroller = document.querySelector('.large-input-editor .cm-scroller');
    return scroller.scrollTop / (scroller.scrollHeight - scroller.clientHeight);
  });
  assert.equal(scrollHeights.size, 1, `${label}: scrollHeight should stay stable during drag (${[...scrollHeights].join(', ')})`);
  assert.equal(droppedSteps, 0, `${label}: every vertical scrollbar drag step should advance scrollTop`);
  assert.ok(ratio > minExpectedRatio,
    `${label}: vertical thumb should track pointer 1:1 (actual=${ratio.toFixed(3)}, minExpected=${minExpectedRatio.toFixed(3)})`);
}

async function verifyVerticalThumbDrag(context, base, errors) {
  // Exceed CodeMirror's 7M px BigScaler threshold (~400k lines) so both height
  // pinning and BigScaler viewport projection are exercised.
  const lines = ['['];
  for (let index = 0; index < 400000; index++) lines.push(index === 399999 ? '  1' : '  1,');
  lines.push(']');
  const buffer = Buffer.from(lines.join('\n'));
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'warning' && message.text() === 'Viewport failed to stabilize')
      errors.push(message.text());
  });
  try {
    await page.goto(base + '/yaml.html');
    await page.locator('#file-input').setInputFiles({
      name: 'multiline-400k.json',
      mimeType: 'application/json',
      buffer,
    });
    await page.waitForFunction(() => {
      const scroller = document.querySelector('.large-input-editor .cm-scroller');
      return scroller && scroller.scrollHeight > 6000000;
    });
    await page.waitForFunction(() => document.querySelector('#status').textContent || !document.querySelector('#error').hidden);
    await assertVerticalThumbDrag(page, '400k BigScaler JSON');

    // Scrolling to the very bottom must render the final line inside the viewport.
    await page.evaluate(() => {
      const scroller = document.querySelector('.large-input-editor .cm-scroller');
      scroller.scrollTop = scroller.scrollHeight;
    });
    const lastVisible = await page.evaluate(async () => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const { EditorView } = await import('/vendor/codemirror.js');
      const view = EditorView.findFromDOM(document.querySelector('.large-input-editor .cm-content'));
      const bounds = view.scrollDOM.getBoundingClientRect();
      const tail = view.coordsForChar(view.state.doc.length - 1);
      return view.viewport.to === view.state.doc.length &&
        tail && tail.top >= bounds.top - 1 && tail.bottom <= bounds.bottom + 2;
    });
    assert.ok(lastVisible, 'final line should be visible at bottom of multiline large document');

    // Pasting large Properties (>20-char lines, scrolled to bottom), converting to JSON,
    // and swapping direction must reset scrollTop and keep lineHeight exact (no float32 drift).
    await page.goto(base + '/yaml.html');
    await page.selectOption('#format-from', 'properties');
    await page.selectOption('#format-to', 'json');
    const propLines = [];
    for (let index = 0; index < 150000; index++) {
      propLines.push(`app.mod${index % 20}.sub${index % 10}.key${index}=val_${index}`);
    }
    await page.evaluate((text) => {
      const input = document.querySelector('#input');
      const transfer = new DataTransfer();
      transfer.setData('text/plain', text);
      input.focus();
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, propLines.join('\n'));
    await page.waitForFunction(() => {
      const scroller = document.querySelector('.large-input-editor .cm-scroller');
      return scroller && scroller.scrollHeight > 2000000;
    });
    await page.locator('#btn-run').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.length > 0);
    await page.locator('#btn-swap-direction').click();
    await page.waitForFunction(() => {
      const busy = document.querySelector('#busy');
      return (!busy || busy.hidden) && document.querySelector('#status').textContent.length > 0;
    });
    const postSwapTop = await page.evaluate(() => document.querySelector('.large-input-editor .cm-scroller').scrollTop);
    assert.equal(postSwapTop, 0, 'swap direction should reset large editor scrollTop to 0');
    await assertVerticalThumbDrag(page, '150k Properties->JSON swap');
  } finally {
    await page.close();
  }
}

export async function measureLargeEdits(browser, base, path) {
  const buffer = path ? await readFile(path) : makeFixture();
  const name = path ? basename(path) : 'generated-10MiB.min.json';
  const source = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  assert.ok(source.length > 256 * 1024 && !/[\r\n]/.test(source), 'expected a large single-line JSON fixture');
  JSON.parse(source);
  const edited = '[' + source + ',42]';
  const file = { name, mimeType: 'application/json', buffer };
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const rows = [];
  const errors = [];
  try {
    for (const tool of ['formatter', 'minify', 'escape', 'unescape', 'compare']) {
      const page = await context.newPage();
      page.setDefaultTimeout(60000);
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'warning' && message.text() === 'Viewport failed to stabilize')
          errors.push(message.text());
      });
      await page.goto(base + '/' + (tool === 'unescape' ? 'escape' : tool) + '.html');
      if (tool === 'unescape') await page.locator('#mode-unescape').click();
      const compare = tool === 'compare';
      const input = page.locator(compare ? '#input-left' : '#input');
      const editor = page.locator('.large-input-editor .cm-content').first();
      const picker = page.locator(compare ? '#file-input-left' : '#file-input');
      const importToEditorMs = await measurePaint(page, picker, 'change', () => picker.setInputFiles(file));
      assert.ok(await input.isHidden());
      assert.equal(await input.inputValue(), '');
      const renderedChars = await editor.evaluate((element) => element.textContent.length);
      assert.ok(renderedChars < source.length / 2, 'single line should be rendered in a window');

      if (!compare) {
        // Unescape may report a diagnostic for a normal, unescaped JSON file.
        await page.waitForFunction(() => document.querySelector('#status').textContent || !document.querySelector('#error').hidden);
      }
      if (tool === 'formatter') {
        await verifyScrollToEnd(page, editor);
        await verifyMiddleEdit(page, editor, source.length);
      }
      await editor.press('ControlOrMeta+Home');
      const keyMs = await measurePaint(page, editor, 'keydown', () => editor.press('['));
      await editor.press('ControlOrMeta+End');
      await page.keyboard.insertText(',42]');
      await selectAndCopy(page, editor);
      await checkClipboard(page, edited);

      if (compare) {
        // Comparing against the entire edited source catches loss of either
        // the imported body or an edit at the far end.
        await page.locator('#file-input-right').setInputFiles({ ...file, name: 'expected.json', buffer: Buffer.from(edited) });
        await page.waitForFunction(() => document.querySelector('#status').textContent.includes('diffIdenticalNote'));
      } else {
        let expected;
        if (tool === 'unescape') {
          // Replace the real imported file with a valid escaped copy, so the
          // successful unescape also has to handle the complete document.
          await page.evaluate((text) => navigator.clipboard.writeText(text), JSON.stringify(edited));
          await page.keyboard.press('ControlOrMeta+V');
          expected = edited;
        } else if (tool === 'escape') {
          expected = JSON.stringify(edited).slice(1, -1);
        } else {
          expected = formatJson(edited, { indent: tool === 'minify' ? null : '2' }).text;
        }
        // Observe a fresh completion even if the previous status has the
        // same translated label. All full-result checks occur after timing.
        await page.evaluate(() => {
          window.editFinished = false;
          const observer = new MutationObserver(() => { window.editFinished = true; observer.disconnect(); });
          observer.observe(document.querySelector('#status'), { childList: true });
        });
        await editor.press('ControlOrMeta+Enter');
        await page.waitForFunction(() => window.editFinished);
        await page.locator('#btn-copy').click();
        await page.waitForFunction(() => document.querySelector('#status').textContent === 'statusCopied');
        await checkClipboard(page, expected);
      }
      if (tool === 'formatter' && !path) {
        // A hidden span between two RTL runs must stay on the LTR scrollbar track.
        const rtl = JSON.stringify('يأتي الجمعة في '.repeat(65536));
        await picker.setInputFiles({ name: 'rtl.json', mimeType: file.mimeType, buffer: Buffer.from(rtl) });
        await page.waitForFunction(() => document.querySelector('.cm-content').textContent.includes('الجمعة'));
        await verifyMiddleEdit(page, editor, rtl.length);

        // Replacing a hidden suffix must resize the track and expose the new tail.
        await editor.press('Shift+End');
        await page.keyboard.insertText('"');
        await page.locator('.cm-scroller').evaluate((scroller) => { scroller.scrollLeft = scroller.scrollWidth; });
        await waitForVisibleTail(page);
      }
      rows.push({ scenario: 'edit-' + tool, file: name, bytes: buffer.length, chars: source.length, importToEditorMs, keyMs, renderedChars });
      await page.close();
    }
    await verifyVerticalThumbDrag(context, base, errors);
    assert.deepEqual(errors, []);
    return rows;
  } finally {
    await context.close();
  }
}
