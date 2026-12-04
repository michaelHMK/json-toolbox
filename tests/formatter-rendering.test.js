import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPage } from './helpers/page-dom.js';
import { createSessionWorker } from './helpers/session-worker.js';

const settle = () => new Promise(setImmediate);

// Exercise page behavior through the virtual viewport and navigation actions.
function loadFormatter(runTask) {
  if (runTask) {
    return loadPage('formatter', {
      runTask,
      expose: '{ state, renderTree, applyLevel, doClear, doFormat, setView, ensureTreeData, runSearch, getTree: () => treeView }',
    });
  }
  const worker = createSessionWorker();
  return loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state, renderTree, applyLevel, doClear, doFormat, setView, ensureTreeData, runSearch, getTree: () => treeView }',
  });
}

function findEntry(page, path) {
  return page.get('tree').querySelectorAll('.entry').find((entry) =>
    entry.dataset.path === path && !entry.classList.contains('virtual-close'));
}

async function openTree(page, value) {
  page.get('input').value = JSON.stringify(value);
  await page.setView('tree');
}

test('expand all indexes all levels while keeping only viewport rows in the DOM', async () => {
  const page = loadFormatter();
  await openTree(page, Array.from({ length: 201 }, (_, id) => ({ id, profile: { name: 'user' } })));
  await page.applyLevel('all');
  assert.equal(page.state.expanded.size, 0);
  assert.ok(page.getTree().rowCount > 1000);
  assert.ok(page.get('tree').querySelectorAll('.entry').length <= 45);
  assert.equal(findEntry(page, '/0/profile').querySelector('.toggle').textContent, '▾');
  assert.equal(await page.getTree().reveal('/200/profile/name'), true);
  assert.equal(findEntry(page, '/200/profile/name').querySelector('.v').textContent, '"user"');
  assert.ok(page.get('tree').querySelectorAll('.entry').length <= 45);
  page.doClear();
});

test('default view bounds DOM on a large array and reaches its final value on demand', async () => {
  const page = loadFormatter();
  const data = Array(50_000).fill(1);
  data[49_999] = 7;
  await openTree(page, data);
  assert.equal(page.getTree().rowCount, 50_002);
  assert.ok(page.get('tree').querySelectorAll('.entry').length <= 45);
  assert.equal(await page.getTree().reveal('/49999'), true);
  assert.equal(findEntry(page, '/49999').querySelector('.v').textContent, '7');
  page.doClear();
});

test('manual collapse overrides expand all across rerenders and a new level resets it', async () => {
  const page = loadFormatter();
  await openTree(page, { first: { nested: { value: 1 } } });
  await page.applyLevel('all');
  findEntry(page, '/first').querySelector('.toggle').click();
  await settle();
  assert.equal(findEntry(page, '/first/nested'), undefined);
  await page.renderTree();
  assert.equal(findEntry(page, '/first/nested'), undefined);
  assert.equal(findEntry(page, '/first').querySelector('.toggle').textContent, '▸');
  await page.applyLevel('2');
  assert.equal(findEntry(page, '/first').querySelector('.toggle').textContent, '▾');
  assert.equal(findEntry(page, '/first/nested').querySelector('.toggle').textContent, '▸');
  page.doClear();
  assert.equal(page.state.expandLevel, 1);
  assert.equal(page.state.collapsed.size, 0);
  assert.equal(page.getTree(), null);
});

test('search exposes a distant match without rendering every earlier sibling', async () => {
  const page = loadFormatter();
  await openTree(page, Array.from({ length: 25001 }, (_, id) => id));
  page.get('search').value = '25000';
  await page.runSearch();
  assert.ok(page.get('tree').querySelectorAll('.entry').length <= 45);
  assert.equal(page.get('tree').querySelector('.entry.current').dataset.path, '/25000');
  assert.equal(page.state.matchIndex, 0);
  page.doClear();
});

test('search navigation reaches offscreen matches and retains source order around them', async () => {
  const page = loadFormatter();
  const data = Array.from({ length: 601 }, (_, id) => (id === 400 || id === 500 ? 'needle' : id));
  await openTree(page, data);
  page.get('search').value = 'needle';
  await page.runSearch();
  assert.equal(page.get('tree').querySelector('.entry.current').dataset.path, '/400');
  await page.get('match-next').click();
  assert.equal(page.get('tree').querySelector('.entry.current').dataset.path, '/500');
  const keys = page.get('tree').querySelectorAll('.key').map((entry) => Number(entry.textContent));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(keys, [...keys].sort((a, b) => a - b));
  await page.get('match-prev').click();
  assert.equal(page.get('tree').querySelector('.entry.current').dataset.path, '/400');
  page.doClear();
});

test('clear releases the Worker cache and ignores an outstanding format response', async () => {
  let finishFormat;
  const actions = [];
  const page = loadFormatter((action) => {
    actions.push(action);
    if (action === 'format') return new Promise((resolve) => { finishFormat = resolve; });
    return Promise.resolve({ ok: true, result: {} });
  });
  page.get('input').value = '{"old":1}';
  const pending = page.doFormat();
  page.doClear();
  finishFormat({ ok: true, result: { text: '{"old":1}', snapshotId: 1 }, duration: 1 });
  await pending;
  assert.deepEqual(actions, ['format', 'clear']);
  assert.equal(page.getTree(), null);
  assert.equal(page.state.outputText, '');
  assert.equal(page.get('tree').children.length, 0);
});

test('clear invalidates pending parsing and search results', async () => {
  for (const action of ['parse', 'search']) {
    let finishTask;
    const page = loadFormatter((requested) => requested === action
      ? new Promise((resolve) => { finishTask = resolve; })
      : Promise.resolve({ ok: true, result: requested === 'parse'
        ? { snapshotId: 1 } : {} }));
    page.get('input').value = '{"old":1}';
    page.get('search').value = 'old';
    if (action === 'search') await page.ensureTreeData();
    const pending = action === 'parse' ? page.ensureTreeData() : page.runSearch();
    // A restarted Worker first restores the document before searching it.
    await new Promise(setImmediate);
    page.doClear();
    finishTask({ ok: true, result: action === 'parse'
      ? { snapshotId: 1 }
      : { highlights: ['/old'], forceExpand: [''], matchCount: 1, truncated: false } });
    await pending;
    assert.equal(page.getTree(), null);
    assert.equal(page.state.highlights.size, 0);
    assert.equal(page.get('tree').children.length, 0);
  }
});

test('lenient JSONC input displays statusLenientParsed notice after formatting', async () => {
  const page = loadFormatter();
  page.get('input').value = '// comment\n{a: 1,}';
  await page.doFormat();
  assert.match(page.get('status').textContent, /statusLenientParsed/);
  assert.equal(page.state.outputText, '{\n  "a": 1\n}');
  page.doClear();
});

test('formatter consumes one-time selection token from chrome.storage.session and deletes it immediately', async () => {
  const store = new Map([
    ['selection:tok1', { text: '// note\n{a: 1,}', normalized: true }],
  ]);
  const removed = [];
  const worker = createSessionWorker();
  const page = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state, getStatus: () => statusEl.textContent }',
    search: '?import=tok1',
    pathname: '/formatter.html',
    chrome: {
      storage: {
        session: {
          async get(key) { return store.has(key) ? { [key]: store.get(key) } : {}; },
          async remove(key) { removed.push(key); store.delete(key); },
        },
      },
    },
  });
  await settle();
  await settle();
  assert.deepEqual(removed, ['selection:tok1']);
  assert.equal(store.size, 0);
  assert.equal(page.state.outputText, '{\n  "a": 1\n}');
  assert.match(page.get('status').textContent, /statusLenientParsed/);
  assert.match(page.get('status').textContent, /statusSelectionNormalized/);
});

test('formatter claims a selection beyond the session quota, sends ACK, and retries after port disconnect', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const worker = createSessionWorker();
  // Chunked port transfer (primary path in Chromium): mid-stream disconnect retries and sends ACK on completion.
  let portDisconnected = false;
  let connectCount = 0;
  const portPosted = [];
  const portPage = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state, getStatus: () => statusEl.textContent }',
    search: '?import=chunked1',
    pathname: '/formatter.html',
    chrome: {
      storage: { session: { async get() { return {}; }, async remove() {} } },
      runtime: {
        connect({ name }) {
          assert.equal(name, 'json-toolbox-transfer');
          const attempt = ++connectCount;
          const onMsg = [];
          const onDisc = [];
          return {
            onMessage: { addListener: (fn) => onMsg.push(fn) },
            onDisconnect: { addListener: (fn) => onDisc.push(fn) },
            disconnect() { portDisconnected = true; },
            postMessage(msg) {
              portPosted.push(msg);
              if (msg.type === 'CLAIM' && attempt === 1) {
                onMsg.forEach((fn) => fn({ type: 'CHUNK', chunk: '{a: ' }));
                onDisc.forEach((fn) => fn());
              } else if (msg.type === 'CLAIM') {
                onMsg.forEach((fn) => fn({ type: 'CHUNK', chunk: '{a: ' }));
                onMsg.forEach((fn) => fn({ type: 'CHUNK', chunk: '1,}' }));
                onMsg.forEach((fn) => fn({ type: 'END', normalized: true }));
              } else if (msg.type === 'ACK') {
                onMsg.forEach((fn) => fn({ type: 'ACKED' }));
              }
            },
          };
        },
      },
    },
  });
  await settle();
  context.mock.timers.tick(100);
  await settle();
  await settle();
  assert.equal(connectCount, 2);
  assert.deepEqual(structuredClone(portPosted), [
    { type: 'CLAIM', token: 'chunked1' },
    { type: 'CLAIM', token: 'chunked1' },
    { type: 'ACK', token: 'chunked1' },
  ]);
  assert.equal(portDisconnected, true);
  assert.equal(portPage.state.outputText, '{\n  "a": 1\n}');
  assert.match(portPage.get('status').textContent, /statusSelectionNormalized/);

  // Definitive ERROR stops immediately without retrying.
  let errorConnects = 0;
  const expiredPort = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state }',
    search: '?import=missing-port',
    pathname: '/formatter.html',
    chrome: {
      storage: { session: { async get() { return {}; }, async remove() {} } },
      runtime: {
        connect() {
          errorConnects++;
          const onMsg = [];
          return {
            onMessage: { addListener: (fn) => onMsg.push(fn) },
            onDisconnect: { addListener: () => {} },
            disconnect() {},
            postMessage() { onMsg.forEach((fn) => fn({ type: 'ERROR' })); },
          };
        },
      },
    },
  });
  await settle();
  assert.equal(errorConnects, 1);
  assert.equal(expiredPort.get('error').textContent, 'errImportExpired');

  // sendMessage fallback when runtime.connect is unavailable
  const requests = [];
  const page = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state }',
    search: '?import=big1',
    pathname: '/formatter.html',
    chrome: {
      storage: {
        session: {
          async get() { return {}; },
          async remove() {},
        },
      },
      runtime: {
        async sendMessage(message) {
          requests.push(message);
          return { ok: true, entry: { text: '{a: 1,}', normalized: false } };
        },
      },
    },
  });
  await settle();
  await settle();
  assert.deepEqual(structuredClone(requests), [{ type: 'TAKE_TRANSFER', token: 'big1' }]);
  assert.equal(page.state.outputText, '{\n  "a": 1\n}');

  let sendAttempts = 0;
  const unreachable = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state }',
    search: '?import=gone',
    pathname: '/formatter.html',
    chrome: {
      storage: { session: { async get() { return {}; }, async remove() {} } },
      runtime: { async sendMessage() { sendAttempts++; throw new Error('Could not establish connection'); } },
    },
  });
  for (const delay of [100, 250, 500]) {
    await settle();
    context.mock.timers.tick(delay);
  }
  await settle();
  assert.equal(sendAttempts, 4);
  assert.equal(unreachable.get('error').textContent, 'errImportExpired');
});

test('formatter reports expired or oversized selection import URL parameters', async () => {
  const worker = createSessionWorker();
  const expired = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state }',
    search: '?import=missing',
    pathname: '/formatter.html',
    chrome: {
      storage: {
        session: {
          async get() { return {}; },
          async remove() {},
        },
      },
    },
  });
  await settle();
  assert.equal(expired.get('error').textContent, 'errImportExpired');

  const tooLarge = loadPage('formatter', {
    createTaskRunner: worker.createRunner,
    expose: '{ state }',
    search: '?importError=tooLarge',
    pathname: '/formatter.html',
  });
  await settle();
  assert.equal(tooLarge.get('error').textContent, 'errSelectionTooLarge');
});
