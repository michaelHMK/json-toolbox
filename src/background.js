'use strict';

const MENU_OPEN_SELECTION = 'open-selection';
const MENU_FORMAT_PAGE = 'format-page-json';
const SESSION_SELECTION_PREFIX = 'selection:';
const SELECTION_TTL_MS = 5 * 60 * 1000;
// chrome.storage.session total quota is 10 MiB; stay safely below quota with key + JSON wrapper.
const MAX_SESSION_BYTES = 10 * 1024 * 1024;
// Larger handoffs (up to 50 MiB UTF-8, matching the file import limit) stay in service worker
// memory and stream in chunks so they never exceed Chrome's 64 MiB runtime message limit.
const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;
const TRANSFER_CHUNK_SIZE = 8 * 1024 * 1024;
const TRANSFER_PORT_NAME = 'json-toolbox-transfer';
const pendingTransfers = new Map();
const AUTO_FORMAT_SCRIPT_ID = 'json-toolbox-auto-format';
const AUTO_FORMAT_ORIGINS = ['http://*/*', 'https://*/*', 'file:///*'];
const utf8Encoder = new TextEncoder();

function i18nMessage(key, fallback) {
  try {
    return chrome.i18n?.getMessage?.(key) || fallback;
  } catch {
    return fallback;
  }
}

function createToken() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function createTabOptions(url, openerTab) {
  const options = { url };
  if (openerTab && typeof openerTab.id === 'number') {
    options.openerTabId = openerTab.id;
    if (typeof openerTab.index === 'number') {
      options.index = openerTab.index + 1;
    }
  }
  return options;
}

function ensureContextMenus() {
  if (!chrome.contextMenus?.create) return;
  const createAll = () => {
    chrome.contextMenus.create({
      id: MENU_OPEN_SELECTION,
      title: i18nMessage('menuOpenSelection', 'Open selection in JSON Toolbox'),
      contexts: ['selection'],
    }, () => { void chrome.runtime?.lastError; });
    chrome.contextMenus.create({
      id: MENU_FORMAT_PAGE,
      title: i18nMessage('menuFormatPage', 'Format JSON on this page'),
      contexts: ['page'],
    }, () => { void chrome.runtime?.lastError; });
  };
  if (typeof chrome.contextMenus.removeAll === 'function') {
    chrome.contextMenus.removeAll(createAll);
  } else {
    createAll();
  }
}

async function getGrantedAutoFormatOrigins() {
  if (!chrome.permissions) return [];
  if (typeof chrome.permissions.getAll === 'function') {
    const all = await chrome.permissions.getAll();
    const granted = new Set(all?.origins || []);
    return AUTO_FORMAT_ORIGINS.filter((origin) => granted.has(origin));
  }
  if (typeof chrome.permissions.contains === 'function') {
    const matched = [];
    for (const origin of AUTO_FORMAT_ORIGINS) {
      if (await chrome.permissions.contains({ origins: [origin] })) matched.push(origin);
    }
    return matched;
  }
  return [];
}

let syncChain = Promise.resolve();

function syncAutoFormatScript() {
  syncChain = syncChain.then(async () => {
    if (!chrome.scripting?.registerContentScripts) return false;
    const matches = await getGrantedAutoFormatOrigins();
    if (matches.length > 0) {
      const spec = {
        id: AUTO_FORMAT_SCRIPT_ID,
        matches,
        js: ['content/detect.js'],
        runAt: 'document_start',
        allFrames: false,
        persistAcrossSessions: true,
      };
      const existing = typeof chrome.scripting.getRegisteredContentScripts === 'function'
        ? await chrome.scripting.getRegisteredContentScripts({ ids: [AUTO_FORMAT_SCRIPT_ID] })
        : [];
      if (existing.length > 0 && typeof chrome.scripting.updateContentScripts === 'function') {
        await chrome.scripting.updateContentScripts([spec]);
      } else {
        try {
          await chrome.scripting.registerContentScripts([spec]);
        } catch {
          if (typeof chrome.scripting.updateContentScripts === 'function') {
            await chrome.scripting.updateContentScripts([spec]);
          }
        }
      }
      return true;
    }
    if (typeof chrome.scripting.unregisterContentScripts === 'function') {
      try {
        await chrome.scripting.unregisterContentScripts({ ids: [AUTO_FORMAT_SCRIPT_ID] });
      } catch {
        // Ignore when no dynamic script was previously registered.
      }
    }
    return false;
  }, () => false);
  return syncChain;
}

/*
 * Executed inside the active tab via activeTab + scripting.
 * Note on info.selectionText fallback: Chrome normalizes whitespace in
 * contextMenus OnClickData.selectionText (collapsing line breaks and tabs to
 * spaces, trimming edges) and cannot always read <textarea>/<input> selections
 * cleanly, and very long selections may be truncated by browser IPC. Prefer
 * executeScript so newlines/whitespace and <textarea> selections stay exact.
 */
function readActiveSelectionInPage() {
  const active = document.activeElement;
  if (active && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
    const tag = active.tagName;
    if (tag === 'TEXTAREA' || (tag === 'INPUT' && (!active.type || /^(text|search|url|tel|password)$/i.test(active.type)))) {
      const selected = active.value.slice(active.selectionStart, active.selectionEnd);
      if (selected) return selected;
    }
  }
  return window.getSelection ? window.getSelection().toString() : '';
}

async function readSelection(tab, info) {
  if (typeof tab?.id === 'number' && tab.id >= 0 && chrome.scripting?.executeScript) {
    try {
      const target = typeof info?.frameId === 'number'
        ? { tabId: tab.id, frameIds: [info.frameId] }
        : { tabId: tab.id };
      const results = await chrome.scripting.executeScript({
        target,
        func: readActiveSelectionInPage,
      });
      const text = results?.[0]?.result;
      if (typeof text === 'string' && text.length > 0) {
        return { text, normalized: false };
      }
    } catch {
      // Restricted pages (chrome://, Chrome Web Store, PDF viewer) disallow script injection.
    }
  }
  if (typeof info?.selectionText === 'string' && info.selectionText.length > 0) {
    return { text: info.selectionText, normalized: true };
  }
  return null;
}

async function pruneExpiredSelectionTokens(now = Date.now()) {
  if (!chrome.storage?.session?.get || !chrome.storage?.session?.remove) return;
  try {
    const all = await chrome.storage.session.get(null);
    if (!all) return;
    const expired = [];
    for (const [key, entry] of Object.entries(all)) {
      if (!key.startsWith(SESSION_SELECTION_PREFIX)) continue;
      if (!entry || typeof entry.createdAt !== 'number' || (now - entry.createdAt) >= SELECTION_TTL_MS) {
        expired.push(key);
      }
    }
    if (expired.length > 0) {
      await chrome.storage.session.remove(expired);
    }
  } catch {
    // Ignore session cleanup errors; normal consumption removes individual tokens.
  }
}

function utf8ByteLength(str, limit = Infinity) {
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
    if (bytes > limit) return bytes;
  }
  return bytes;
}

function exceedsUtf8Bytes(str, maxBytes) {
  if (str.length > maxBytes) return true;
  if (str.length <= Math.floor(maxBytes / 3)) return false;
  return utf8ByteLength(str, maxBytes) > maxBytes;
}

function pruneExpiredTransfers(now = Date.now()) {
  for (const [token, entry] of pendingTransfers) {
    if (now - entry.createdAt >= SELECTION_TTL_MS) pendingTransfers.delete(token);
  }
}

function takePendingTransfer(token) {
  const entry = pendingTransfers.get(token);
  pendingTransfers.delete(token);
  if (!entry || Date.now() - entry.createdAt >= SELECTION_TTL_MS) return null;
  return entry;
}

// Only the extension's own pages may claim a pending transfer.
function isExtensionPageSender(sender) {
  return typeof sender?.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

async function storeInSession(key, payload) {
  // A string longer than the quota in UTF-16 code units cannot fit in bytes either, so
  // skip measuring (and copying) very large payloads.
  if (payload.text.length > MAX_SESSION_BYTES) return false;
  if (utf8Encoder.encode(key + JSON.stringify(payload)).length > MAX_SESSION_BYTES) return false;
  try {
    await chrome.storage.session.set({ [key]: payload });
    return true;
  } catch {
    return false;
  }
}

async function openFormatterWithText(text, { normalized = false, openerTab = null, openErrorTab = true } = {}) {
  const now = Date.now();
  await pruneExpiredSelectionTokens(now);
  pruneExpiredTransfers(now);
  const token = createToken();
  const tooLargeUrl = chrome.runtime.getURL('formatter.html?importError=tooLarge');

  if (exceedsUtf8Bytes(text, MAX_TRANSFER_BYTES)) {
    if (openErrorTab) await chrome.tabs.create(createTabOptions(tooLargeUrl, openerTab));
    return { ok: false, reason: 'tooLarge' };
  }
  if (!await storeInSession(SESSION_SELECTION_PREFIX + token, { text, normalized, createdAt: now })) {
    pendingTransfers.set(token, { text, chunks: null, normalized, createdAt: now });
  }

  const url = chrome.runtime.getURL(`formatter.html?import=${encodeURIComponent(token)}`);
  await chrome.tabs.create(createTabOptions(url, openerTab));
  return { ok: true, token, normalized };
}

async function openFormatterWithChunks(chunks, { normalized = false, openerTab = null } = {}) {
  const now = Date.now();
  await pruneExpiredSelectionTokens(now);
  pruneExpiredTransfers(now);
  const token = createToken();
  pendingTransfers.set(token, { text: null, chunks, normalized, createdAt: now });
  const url = chrome.runtime.getURL(`formatter.html?import=${encodeURIComponent(token)}`);
  await chrome.tabs.create(createTabOptions(url, openerTab));
  return { ok: true, token, normalized };
}

async function formatPageOnDemand(tab) {
  if (typeof tab?.id !== 'number' || tab.id < 0 || !chrome.scripting?.executeScript) return null;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/detect.js'],
    });
    return await chrome.tabs.sendMessage(tab.id, { type: 'FORMAT_PAGE_ON_DEMAND' });
  } catch {
    return { ok: false, reason: 'restricted' };
  }
}

async function handleContextMenuClick(info, tab) {
  if (info?.menuItemId === MENU_OPEN_SELECTION) {
    const selection = await readSelection(tab, info);
    if (!selection) return null;
    return openFormatterWithText(selection.text, {
      normalized: selection.normalized,
      openerTab: tab,
    });
  }
  if (info?.menuItemId === MENU_FORMAT_PAGE) {
    return formatPageOnDemand(tab);
  }
  return null;
}

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('formatter.html') });
});

chrome.runtime.onInstalled?.addListener(() => {
  ensureContextMenus();
  void syncAutoFormatScript();
});

chrome.runtime.onStartup?.addListener(() => {
  void pruneExpiredSelectionTokens();
  void syncAutoFormatScript();
});

chrome.permissions?.onAdded?.addListener(() => {
  void syncAutoFormatScript();
});

chrome.permissions?.onRemoved?.addListener(() => {
  void syncAutoFormatScript();
});

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  void handleContextMenuClick(info, tab);
});

chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type === 'OPEN_IN_FORMATTER' && typeof message.text === 'string') {
    openFormatterWithText(message.text, {
      normalized: false,
      openerTab: sender?.tab ?? null,
      openErrorTab: false,
    }).then((result) => sendResponse(result), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'TAKE_TRANSFER' && typeof message.token === 'string') {
    const entry = isExtensionPageSender(sender) ? takePendingTransfer(message.token) : null;
    if (!entry) {
      sendResponse({ ok: false });
      return false;
    }
    const text = entry.chunks ? (entry.chunks.length === 1 ? entry.chunks[0] : entry.chunks.join('')) : entry.text;
    sendResponse({ ok: true, entry: { text, normalized: Boolean(entry.normalized) } });
    return false;
  }
  if (message?.type === 'SYNC_AUTO_FORMAT') {
    syncAutoFormatScript().then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

function safePostMessage(port, message) {
  try {
    port.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

chrome.runtime.onConnect?.addListener((port) => {
  if (port?.name !== TRANSFER_PORT_NAME) return;
  let uploadChunks = [];
  let uploadBytes = 0;
  let uploadTooLarge = false;
  let disconnected = false;

  port.onDisconnect?.addListener(() => {
    disconnected = true;
    uploadChunks = [];
  });

  port.onMessage?.addListener((message) => {
    if (disconnected || !message) return;

    if (message.type === 'CHUNK' && typeof message.chunk === 'string') {
      if (uploadTooLarge) return;
      const chunkBytes = utf8ByteLength(message.chunk, MAX_TRANSFER_BYTES - uploadBytes);
      uploadBytes += chunkBytes;
      if (uploadBytes > MAX_TRANSFER_BYTES) {
        uploadTooLarge = true;
        uploadChunks = [];
        return;
      }
      uploadChunks.push(message.chunk);
      return;
    }

    if (message.type === 'OPEN') {
      const chunks = uploadChunks;
      const tooLarge = uploadTooLarge;
      uploadChunks = [];
      uploadBytes = 0;
      uploadTooLarge = false;
      if (tooLarge) {
        safePostMessage(port, { type: 'RESULT', ok: false, reason: 'tooLarge' });
        return;
      }
      if (chunks.length === 0) {
        safePostMessage(port, { type: 'RESULT', ok: false });
        return;
      }
      openFormatterWithChunks(chunks, { openerTab: port.sender?.tab ?? null }).then(
        (result) => { if (!disconnected) safePostMessage(port, { type: 'RESULT', ...result }); },
        () => { if (!disconnected) safePostMessage(port, { type: 'RESULT', ok: false }); },
      );
      return;
    }

    if (message.type === 'CLAIM' && typeof message.token === 'string') {
      const entry = isExtensionPageSender(port.sender) ? takePendingTransfer(message.token) : null;
      if (!entry) {
        safePostMessage(port, { type: 'ERROR' });
        return;
      }
      if (entry.chunks) {
        for (const chunk of entry.chunks) {
          if (!safePostMessage(port, { type: 'CHUNK', chunk })) return;
        }
      } else if (typeof entry.text === 'string') {
        for (let offset = 0; offset < entry.text.length;) {
          let end = Math.min(entry.text.length, offset + TRANSFER_CHUNK_SIZE);
          if (end < entry.text.length) {
            const last = entry.text.charCodeAt(end - 1);
            if (last >= 0xd800 && last <= 0xdbff) end++;
          }
          const chunk = entry.text.slice(offset, end);
          offset = end;
          if (!safePostMessage(port, { type: 'CHUNK', chunk })) return;
        }
      }
      safePostMessage(port, { type: 'END', normalized: Boolean(entry.normalized) });
    }
  });
});
