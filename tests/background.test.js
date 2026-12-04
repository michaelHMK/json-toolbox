import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');

// Capacity paths run the real code with reduced ceilings instead of allocating 10-50 MiB strings.
function sourceWithLimits({ session, transfer, chunk = 256 }) {
  const withSession = source.replace('const MAX_SESSION_BYTES = 10 * 1024 * 1024;', `const MAX_SESSION_BYTES = ${session};`);
  const withTransfer = withSession.replace('const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;', `const MAX_TRANSFER_BYTES = ${transfer};`);
  const scaled = withTransfer.replace('const TRANSFER_CHUNK_SIZE = 8 * 1024 * 1024;', `const TRANSFER_CHUNK_SIZE = ${chunk};`);
  assert.notEqual(withSession, source, 'MAX_SESSION_BYTES declaration changed');
  assert.notEqual(withTransfer, withSession, 'MAX_TRANSFER_BYTES declaration changed');
  assert.notEqual(scaled, withTransfer, 'TRANSFER_CHUNK_SIZE declaration changed');
  return scaled;
}

function setupBackground({ executeScript, grantedOrigins = [], registeredScripts = [], limits = null } = {}) {
  const listeners = {
    actionClicked: [],
    installed: [],
    startup: [],
    menuClicked: [],
    messages: [],
    connects: [],
    permAdded: [],
    permRemoved: [],
  };
  const menus = new Map();
  let createCalls = 0;
  let removeAllCalls = 0;
  const sessionStore = new Map();
  const openedTabs = [];
  const sentMessages = [];
  const dynamicScripts = new Map(registeredScripts.map((s) => [s.id, s]));
  let currentOrigins = new Set(grantedOrigins);

  const chrome = {
    runtime: {
      lastError: null,
      getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      onStartup: { addListener: (fn) => listeners.startup.push(fn) },
      onMessage: { addListener: (fn) => listeners.messages.push(fn) },
      onConnect: { addListener: (fn) => listeners.connects.push(fn) },
    },
    i18n: {
      getMessage: (key) => ({
        menuOpenSelection: 'Open selection in JSON Toolbox',
        menuFormatPage: 'Format JSON on this page',
      })[key] || '',
    },
    action: {
      onClicked: { addListener: (fn) => listeners.actionClicked.push(fn) },
    },
    contextMenus: {
      removeAll(cb) {
        removeAllCalls++;
        menus.clear();
        cb?.();
      },
      create(opts, cb) {
        createCalls++;
        menus.set(opts.id, opts);
        cb?.();
      },
      onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) },
    },
    permissions: {
      async getAll() { return { origins: [...currentOrigins] }; },
      async contains({ origins = [] }) { return origins.every((o) => currentOrigins.has(o)); },
      onAdded: { addListener: (fn) => listeners.permAdded.push(fn) },
      onRemoved: { addListener: (fn) => listeners.permRemoved.push(fn) },
    },
    scripting: {
      executeScript: executeScript || (async () => [{ result: '{"a": 1}' }]),
      async getRegisteredContentScripts({ ids } = {}) {
        return ids ? ids.map((id) => dynamicScripts.get(id)).filter(Boolean) : [...dynamicScripts.values()];
      },
      async registerContentScripts(specs) {
        for (const s of specs) {
          if (dynamicScripts.has(s.id)) throw new Error('Duplicate script ID');
          dynamicScripts.set(s.id, s);
        }
      },
      async updateContentScripts(specs) {
        for (const s of specs) dynamicScripts.set(s.id, s);
      },
      async unregisterContentScripts({ ids }) {
        for (const id of ids) dynamicScripts.delete(id);
      },
    },
    storage: {
      session: {
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
        },
        async get(key) {
          if (key === null) return Object.fromEntries(sessionStore.entries());
          return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {};
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) sessionStore.delete(k);
        },
      },
    },
    tabs: {
      async create(opts) {
        openedTabs.push(opts);
        return { id: openedTabs.length + 100, ...opts };
      },
      async sendMessage(tabId, msg) {
        sentMessages.push({ tabId, msg });
        return { ok: true };
      },
    },
  };

  const context = vm.createContext({
    chrome,
    TextEncoder,
    crypto: globalThis.crypto,
    URL,
    URLSearchParams,
  });
  vm.runInContext((limits ? sourceWithLimits(limits) : source) + '\nglobalThis.__bg = { handleContextMenuClick, readActiveSelectionInPage, syncAutoFormatScript };', context);

  return {
    listeners,
    menus,
    sessionStore,
    openedTabs,
    sentMessages,
    dynamicScripts,
    setGrantedOrigins(origins) { currentOrigins = new Set(origins); },
    get createCalls() { return createCalls; },
    get removeAllCalls() { return removeAllCalls; },
    handleContextMenuClick: context.__bg.handleContextMenuClick,
    readActiveSelectionInPage: context.__bg.readActiveSelectionInPage,
    syncAutoFormatScript: context.__bg.syncAutoFormatScript,
    context,
  };
}

test('onInstalled registers context menu idempotently without duplicate entries', () => {
  const bg = setupBackground();
  bg.listeners.installed.forEach((fn) => fn({ reason: 'install' }));
  bg.listeners.installed.forEach((fn) => fn({ reason: 'update' }));
  assert.equal(bg.removeAllCalls, 2);
  assert.equal(bg.createCalls, 4);
  assert.equal(bg.menus.size, 2);
  assert.deepEqual(structuredClone(bg.menus.get('open-selection')), {
    id: 'open-selection',
    title: 'Open selection in JSON Toolbox',
    contexts: ['selection'],
  });
  assert.deepEqual(structuredClone(bg.menus.get('format-page-json')), {
    id: 'format-page-json',
    title: 'Format JSON on this page',
    contexts: ['page'],
  });
});

test('context menu reads selection via executeScript, stores one-time token, and opens tab beside opener', async () => {
  let capturedCall;
  const bg = setupBackground({
    async executeScript(opts) {
      capturedCall = opts;
      return [{ result: '{\n  "exact": true\n}' }];
    },
  });
  await bg.handleContextMenuClick(
    { menuItemId: 'open-selection', frameId: 2, selectionText: '{ "exact": true }' },
    { id: 42, index: 3 },
  );
  assert.deepEqual(structuredClone(capturedCall.target), { tabId: 42, frameIds: [2] });
  assert.equal(bg.openedTabs.length, 1);
  assert.equal(bg.openedTabs[0].index, 4);
  assert.equal(bg.openedTabs[0].openerTabId, 42);
  const url = new URL(bg.openedTabs[0].url);
  assert.equal(url.pathname, '/formatter.html');
  const token = url.searchParams.get('import');
  assert.ok(token);
  const entry = structuredClone(bg.sessionStore.get(`selection:${token}`));
  assert.equal(entry.text, '{\n  "exact": true\n}');
  assert.equal(entry.normalized, false);
  assert.equal(typeof entry.createdAt, 'number');
});

test('readActiveSelectionInPage extracts textarea selectionRange accurately', () => {
  const bg = setupBackground();
  const textarea = {
    tagName: 'TEXTAREA',
    value: 'prefix {"k": 1}\nsuffix',
    selectionStart: 7,
    selectionEnd: 15,
  };
  bg.context.document = { activeElement: textarea };
  bg.context.window = { getSelection: () => ({ toString: () => '' }) };
  assert.equal(bg.readActiveSelectionInPage(), '{"k": 1}');
});

test('falls back to info.selectionText with normalized=true when executeScript is blocked', async () => {
  const bg = setupBackground({
    async executeScript() {
      throw new Error('Cannot access a chrome:// URL');
    },
  });
  await bg.handleContextMenuClick(
    { menuItemId: 'open-selection', selectionText: '{"fallback": 1}' },
    { id: 7, index: 0 },
  );
  assert.equal(bg.openedTabs.length, 1);
  const token = new URL(bg.openedTabs[0].url).searchParams.get('import');
  const fallbackEntry = structuredClone(bg.sessionStore.get(`selection:${token}`));
  assert.equal(fallbackEntry.text, '{"fallback": 1}');
  assert.equal(fallbackEntry.normalized, true);
  assert.equal(typeof fallbackEntry.createdAt, 'number');
});

const SCALED_LIMITS = { session: 256, transfer: 1024, chunk: 128 };
const EXTENSION_SENDER = { url: 'chrome-extension://test-ext-id/formatter.html' };

function takeTransfer(bg, token, sender = EXTENSION_SENDER) {
  let response;
  const keepOpen = bg.listeners.messages[0]({ type: 'TAKE_TRANSFER', token }, sender, (value) => { response = value; });
  assert.equal(keepOpen, false);
  return structuredClone(response);
}

function connectTransferPort(bg, sender = EXTENSION_SENDER) {
  const received = [];
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    name: 'json-toolbox-transfer',
    sender,
    postMessage(message) { received.push(structuredClone(message)); },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
  };
  bg.listeners.connects.forEach((fn) => fn(port));
  return {
    received,
    send(message) { messageListeners.forEach((fn) => fn(message)); },
    disconnect() { disconnectListeners.forEach((fn) => fn()); },
  };
}

test('selections beyond the session quota wait in service worker memory for a one-time claim by extension pages', async () => {
  // A selection whose UTF-8 size (not code-unit count) exceeds the quota takes the same path.
  for (const text of ['a'.repeat(600), '汉'.repeat(100)]) {
    const bg = setupBackground({ limits: SCALED_LIMITS, async executeScript() { return [{ result: text }]; } });
    await bg.handleContextMenuClick({ menuItemId: 'open-selection' }, { id: 9, index: 1 });
    assert.equal(bg.sessionStore.size, 0);
    assert.equal(bg.openedTabs.length, 1);
    const token = new URL(bg.openedTabs[0].url).searchParams.get('import');
    assert.ok(token);

    assert.deepEqual(takeTransfer(bg, token, { url: 'https://example.com/page' }), { ok: false });
    assert.deepEqual(takeTransfer(bg, token, {}), { ok: false });
    assert.deepEqual(takeTransfer(bg, token), { ok: true, entry: { text, normalized: false } });
    assert.deepEqual(takeTransfer(bg, token), { ok: false });
  }
});

test('chunked transfer port streams uploads and claims without splitting UTF-16 surrogate pairs', async () => {
  const bg = setupBackground({ limits: SCALED_LIMITS });

  // Upload multiple chunks and open formatter tab
  const uploader = connectTransferPort(bg, { tab: { id: 12, index: 4 } });
  uploader.send({ type: 'CHUNK', chunk: '{"a":"' + 'x'.repeat(200) });
  uploader.send({ type: 'CHUNK', chunk: '😀' + 'y'.repeat(200) + '"}' });
  uploader.send({ type: 'OPEN' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(uploader.received.length, 1);
  assert.equal(uploader.received[0].type, 'RESULT');
  assert.equal(uploader.received[0].ok, true);
  assert.equal(bg.openedTabs.length, 1);
  assert.equal(bg.openedTabs[0].openerTabId, 12);
  const token = uploader.received[0].token;

  // Non-extension sender cannot claim over port
  const untrusted = connectTransferPort(bg, { url: 'https://example.com/page' });
  untrusted.send({ type: 'CLAIM', token });
  assert.deepEqual(untrusted.received, [{ type: 'ERROR' }]);

  // Extension sender receives chunks + END, and token is consumed once
  const claimer = connectTransferPort(bg, EXTENSION_SENDER);
  claimer.send({ type: 'CLAIM', token });
  const claimedChunks = claimer.received.filter((m) => m.type === 'CHUNK').map((m) => m.chunk);
  assert.equal(claimedChunks.length, 2);
  assert.equal(claimedChunks.join(''), '{"a":"' + 'x'.repeat(200) + '😀' + 'y'.repeat(200) + '"}');
  assert.deepEqual(claimer.received.at(-1), { type: 'END', normalized: false });

  const replay = connectTransferPort(bg, EXTENSION_SENDER);
  replay.send({ type: 'CLAIM', token });
  assert.deepEqual(replay.received, [{ type: 'ERROR' }]);

  // Oversized UTF-8 chunked upload is rejected without opening a tab
  const hugeUploader = connectTransferPort(bg, { tab: { id: 13, index: 5 } });
  hugeUploader.send({ type: 'CHUNK', chunk: '汉'.repeat(200) });
  hugeUploader.send({ type: 'CHUNK', chunk: '汉'.repeat(200) }); // 1200 bytes > 1024
  hugeUploader.send({ type: 'OPEN' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(hugeUploader.received, [{ type: 'RESULT', ok: false, reason: 'tooLarge' }]);
  assert.equal(bg.openedTabs.length, 1);

  // Selection stored as single text streams in chunks without splitting a surrogate pair at chunk boundary
  const withSurrogate = 'a'.repeat(SCALED_LIMITS.chunk - 1) + '😀' + 'b'.repeat(200);
  const bgSel = setupBackground({ limits: SCALED_LIMITS, async executeScript() { return [{ result: withSurrogate }]; } });
  await bgSel.handleContextMenuClick({ menuItemId: 'open-selection' }, { id: 9, index: 1 });
  const selToken = new URL(bgSel.openedTabs[0].url).searchParams.get('import');
  const selClaimer = connectTransferPort(bgSel, EXTENSION_SENDER);
  selClaimer.send({ type: 'CLAIM', token: selToken });
  const selChunks = selClaimer.received.filter((m) => m.type === 'CHUNK').map((m) => m.chunk);
  assert.ok(selChunks.length >= 2);
  // First chunk must not end with an unpaired high surrogate
  const lastCode = selChunks[0].charCodeAt(selChunks[0].length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);
  assert.equal(selChunks.join(''), withSurrogate);
});

test('selections within the session quota keep using chrome.storage.session', async () => {
  const bg = setupBackground({ limits: SCALED_LIMITS, async executeScript() { return [{ result: 'a'.repeat(100) }]; } });
  await bg.handleContextMenuClick({ menuItemId: 'open-selection' }, { id: 9, index: 1 });
  const token = new URL(bg.openedTabs[0].url).searchParams.get('import');
  assert.equal(structuredClone(bg.sessionStore.get(`selection:${token}`)).text, 'a'.repeat(100));
  assert.deepEqual(takeTransfer(bg, token), { ok: false });
});

test('rejects selections beyond the transfer UTF-8 byte limit without storing them or opening the formatter', async () => {
  // Both ASCII (>1024 bytes) and multi-byte UTF-8 (350 CJK chars = 1050 bytes > 1024) are rejected.
  for (const oversized of ['a'.repeat(SCALED_LIMITS.transfer + 1), '汉'.repeat(350)]) {
    const bg = setupBackground({
      limits: SCALED_LIMITS,
      async executeScript() { return [{ result: oversized }]; },
    });
    await bg.handleContextMenuClick({ menuItemId: 'open-selection', selectionText: 'ignored' }, { id: 9, index: 1 });
    assert.equal(bg.sessionStore.size, 0);
    assert.equal(bg.openedTabs.length, 1);
    assert.equal(bg.openedTabs[0].url, 'chrome-extension://test-ext-id/formatter.html?importError=tooLarge');
    assert.equal(bg.openedTabs[0].index, 2);
    assert.equal(bg.openedTabs[0].openerTabId, 9);
  }
});

test('OPEN_IN_FORMATTER accepts content up to the transfer limit and reports larger content without opening a tab', async () => {
  const bg = setupBackground({ limits: SCALED_LIMITS });
  const open = (text) => new Promise((resolve) => {
    assert.equal(bg.listeners.messages[0]({ type: 'OPEN_IN_FORMATTER', text }, {}, resolve), true);
  });

  const exact = structuredClone(await open('a'.repeat(SCALED_LIMITS.transfer)));
  assert.equal(exact.ok, true);
  assert.equal(bg.openedTabs.length, 1);
  assert.equal(takeTransfer(bg, exact.token).ok, true);

  assert.deepEqual(structuredClone(await open('a'.repeat(SCALED_LIMITS.transfer + 1))), { ok: false, reason: 'tooLarge' });
  assert.equal(bg.openedTabs.length, 1);
});

test('unclaimed service worker transfers expire with the selection token TTL', async () => {
  const bg = setupBackground({ limits: SCALED_LIMITS, async executeScript() { return [{ result: 'a'.repeat(600) }]; } });
  await bg.handleContextMenuClick({ menuItemId: 'open-selection' }, { id: 9, index: 1 });
  const token = new URL(bg.openedTabs[0].url).searchParams.get('import');
  vm.runInContext('Date.now = ((now) => () => now() + 5 * 60 * 1000)(Date.now)', bg.context);
  assert.deepEqual(takeTransfer(bg, token), { ok: false });
});

test('syncAutoFormatScript reconciles dynamic content script with permission additions, removals and startup', async () => {
  const bg = setupBackground();
  assert.equal(bg.dynamicScripts.size, 0);

  bg.setGrantedOrigins(['http://*/*', 'https://*/*', 'file:///*']);
  bg.listeners.permAdded.forEach((fn) => fn());
  await bg.syncAutoFormatScript();
  const reg = structuredClone(bg.dynamicScripts.get('json-toolbox-auto-format'));
  assert.deepEqual(reg.matches, ['http://*/*', 'https://*/*', 'file:///*']);
  assert.deepEqual(reg.js, ['content/detect.js']);
  assert.equal(reg.runAt, 'document_start');
  assert.equal(reg.allFrames, false);

  bg.setGrantedOrigins(['https://*/*']);
  bg.listeners.startup.forEach((fn) => fn());
  await bg.syncAutoFormatScript();
  assert.deepEqual(structuredClone(bg.dynamicScripts.get('json-toolbox-auto-format').matches), ['https://*/*']);

  bg.setGrantedOrigins([]);
  bg.listeners.permRemoved.forEach((fn) => fn());
  await bg.syncAutoFormatScript();
  assert.equal(bg.dynamicScripts.size, 0);
});

test('format-page-json context menu injects detect.js and sends FORMAT_PAGE_ON_DEMAND', async () => {
  const injected = [];
  const bg = setupBackground({
    async executeScript(opts) {
      injected.push(opts);
      return [];
    },
  });
  await bg.handleContextMenuClick({ menuItemId: 'format-page-json' }, { id: 55 });
  assert.deepEqual(structuredClone(injected), [{ target: { tabId: 55 }, files: ['content/detect.js'] }]);
  assert.deepEqual(structuredClone(bg.sentMessages), [{ tabId: 55, msg: { type: 'FORMAT_PAGE_ON_DEMAND' } }]);
});

test('prunes expired selection tokens and handles SYNC_AUTO_FORMAT', async () => {
  const bg = setupBackground();
  bg.sessionStore.set('selection:expired-old', { text: '{"stale":1}', normalized: false, createdAt: Date.now() - 10 * 60 * 1000 });
  bg.sessionStore.set('selection:fresh', { text: '{"fresh":1}', normalized: false, createdAt: Date.now() });

  await bg.handleContextMenuClick({ menuItemId: 'open-selection' }, { id: 1, index: 0 });
  assert.equal(bg.sessionStore.has('selection:expired-old'), false);
  assert.equal(bg.sessionStore.has('selection:fresh'), true);

  bg.setGrantedOrigins(['https://*/*']);
  const syncResp = await new Promise((resolve) => {
    const keepOpen = bg.listeners.messages[0]({ type: 'SYNC_AUTO_FORMAT' }, {}, resolve);
    assert.equal(keepOpen, true);
  });
  assert.deepEqual(structuredClone(syncResp), { ok: true });
  assert.deepEqual(structuredClone(bg.dynamicScripts.get('json-toolbox-auto-format').matches), ['https://*/*']);
});
