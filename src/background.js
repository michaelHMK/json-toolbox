'use strict';

const MENU_OPEN_SELECTION = 'open-selection';
const MENU_FORMAT_PAGE = 'format-page-json';
const SESSION_SELECTION_PREFIX = 'selection:';
const SESSION_TRANSFER_META_PREFIX = 'transfer-meta:';
const SELECTION_TTL_MS = 5 * 60 * 1000;
// chrome.storage.session total quota is 10 MiB; stay safely below quota with key + JSON wrapper.
const MAX_SESSION_BYTES = 10 * 1024 * 1024;
// Larger handoffs (up to 50 MiB UTF-8, matching the file import limit) stay in pure memory
// and stream in chunks so they never exceed Chrome's 64 MiB runtime message limit.
const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;
const TRANSFER_CHUNK_SIZE = 8 * 1024 * 1024;
// Selections above this code-unit threshold stay in the source frame's isolated-world memory
// and stream in chunks on claim so executeScript never hits Chrome's 64 MiB IPC message cap.
const SELECTION_INLINE_LIMIT = 16 * 1024 * 1024;
const TRANSFER_PORT_NAME = 'json-toolbox-transfer';
const TRANSFER_HOLDER_PORT_NAME = 'json-toolbox-transfer-holder';
const HOLDER_PULL_TIMEOUT_MS = 30 * 1000;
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
function readActiveSelectionInPage(
  holdId,
  maxSessionBytes,
  maxTransferBytes,
  chunkSize,
  inlineLimit,
  ttlMs,
  holderPortName,
) {
  let selected = '';
  const active = document.activeElement;
  if (active && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
    const tag = active.tagName;
    if (tag === 'TEXTAREA' || (tag === 'INPUT' && (!active.type || /^(text|search|url|tel|password)$/i.test(active.type)))) {
      selected = active.value.slice(active.selectionStart, active.selectionEnd);
    }
  }
  if (!selected && window.getSelection) {
    selected = window.getSelection().toString();
  }
  if (!selected || typeof holdId !== 'string' || typeof maxSessionBytes !== 'number') {
    return selected;
  }

  // Self-contained UTF-8 size check because executeScript serializes this function.
  const countUtf8Bytes = (str, limit) => {
    if (str.length > limit) return limit + 1;
    if (str.length <= Math.floor(limit / 3)) return str.length;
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
  };

  if (typeof maxTransferBytes === 'number' && countUtf8Bytes(selected, maxTransferBytes) > maxTransferBytes) {
    return { text: '', tooLarge: true, held: false };
  }
  const sessionHeadroom = Math.max(0, maxSessionBytes - 1024);
  if (countUtf8Bytes(selected, sessionHeadroom) <= sessionHeadroom) {
    return selected;
  }
  if (typeof chrome === 'undefined' || !chrome.runtime?.onConnect || typeof holderPortName !== 'string') {
    return selected;
  }

  const store = globalThis.__jsonToolboxHeldTransfers || (globalThis.__jsonToolboxHeldTransfers = new Map());
  const drop = (id) => {
    const entry = store.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    store.delete(id);
  };
  if (!globalThis.__jsonToolboxHolderListenerInstalled) {
    globalThis.__jsonToolboxHolderListenerInstalled = true;
    const step = typeof chunkSize === 'number' && chunkSize > 0 ? chunkSize : 8 * 1024 * 1024;
    chrome.runtime.onConnect.addListener((port) => {
      if (port?.name !== holderPortName || port.sender?.tab) return;
      let closed = false;
      port.onDisconnect?.addListener(() => { closed = true; });
      port.onMessage?.addListener((message) => {
        if (closed || !message || typeof message.holdId !== 'string') return;
        if (message.type === 'RELEASE') {
          drop(message.holdId);
          try { port.postMessage({ type: 'RELEASED' }); } catch {}
          return;
        }
        if (message.type === 'PULL') {
          const entry = store.get(message.holdId);
          if (!entry) {
            try { port.postMessage({ type: 'ERROR' }); } catch {}
            return;
          }
          const text = entry.text;
          try {
            for (let offset = 0; offset < text.length;) {
              if (closed) return;
              let end = Math.min(text.length, offset + step);
              if (end < text.length) {
                const last = text.charCodeAt(end - 1);
                if (last >= 0xd800 && last <= 0xdbff) end++;
              }
              port.postMessage({ type: 'CHUNK', chunk: text.slice(offset, end) });
              offset = end;
            }
            if (!closed) port.postMessage({ type: 'END' });
          } catch {
            // Port closed mid-stream; retain selection until explicit RELEASE or TTL.
          }
        }
      });
    });
  }

  drop(holdId);
  const expiresMs = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : 5 * 60 * 1000;
  const timer = setTimeout(() => drop(holdId), expiresMs);
  timer.unref?.();
  store.set(holdId, { text: selected, timer });
  const inlineText = typeof inlineLimit === 'number' && selected.length > inlineLimit ? null : selected;
  return { text: inlineText, held: true, tooLarge: false };
}

async function readSelection(tab, info) {
  if (typeof tab?.id === 'number' && tab.id >= 0 && chrome.scripting?.executeScript) {
    try {
      const frameId = typeof info?.frameId === 'number' ? info.frameId : 0;
      const target = typeof info?.frameId === 'number'
        ? { tabId: tab.id, frameIds: [info.frameId] }
        : { tabId: tab.id };
      const holdId = createToken();
      const results = await chrome.scripting.executeScript({
        target,
        func: readActiveSelectionInPage,
        args: [
          holdId,
          MAX_SESSION_BYTES,
          MAX_TRANSFER_BYTES,
          TRANSFER_CHUNK_SIZE,
          SELECTION_INLINE_LIMIT,
          SELECTION_TTL_MS,
          TRANSFER_HOLDER_PORT_NAME,
        ],
      });
      const result = results?.[0]?.result;
      if (typeof result === 'string' && result.length > 0) {
        return { text: result, normalized: false, holder: null, tooLarge: false };
      }
      if (result && typeof result === 'object') {
        if (result.tooLarge) {
          return { text: '', normalized: false, holder: null, tooLarge: true };
        }
        const holder = result.held ? { tabId: tab.id, frameId, holdId } : null;
        if ((typeof result.text === 'string' && result.text.length > 0) || holder) {
          return {
            text: typeof result.text === 'string' ? result.text : null,
            normalized: false,
            holder,
            tooLarge: false,
          };
        }
      }
    } catch {
      // Restricted pages (chrome://, Chrome Web Store, PDF viewer) disallow script injection.
    }
  }
  if (typeof info?.selectionText === 'string' && info.selectionText.length > 0) {
    return { text: info.selectionText, normalized: true, holder: null, tooLarge: false };
  }
  return null;
}

async function pruneExpiredSelectionTokens(now = Date.now()) {
  if (!chrome.storage?.session?.get || !chrome.storage?.session?.remove) return;
  try {
    const all = await chrome.storage.session.get(null);
    if (!all) return;
    const expired = [];
    const expiredHolders = [];
    for (const [key, entry] of Object.entries(all)) {
      const isSelection = key.startsWith(SESSION_SELECTION_PREFIX);
      const isMeta = key.startsWith(SESSION_TRANSFER_META_PREFIX);
      if (!isSelection && !isMeta) continue;
      if (!entry || typeof entry.createdAt !== 'number' || (now - entry.createdAt) >= SELECTION_TTL_MS) {
        expired.push(key);
        if (isMeta && entry?.holder) expiredHolders.push(entry.holder);
      }
    }
    if (expired.length > 0) {
      await chrome.storage.session.remove(expired);
    }
    for (const holder of expiredHolders) releaseHolder(holder);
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

function buildHolder(sender, holdId) {
  if (typeof holdId !== 'string' || !holdId) return null;
  if (typeof sender?.tab?.id !== 'number' || sender.tab.id < 0) return null;
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
  return { tabId: sender.tab.id, frameId, holdId };
}

async function saveTransferMeta(token, meta) {
  if (!chrome.storage?.session?.set) return false;
  try {
    await chrome.storage.session.set({ [SESSION_TRANSFER_META_PREFIX + token]: meta });
    return true;
  } catch {
    return false;
  }
}

async function loadTransferMeta(token) {
  if (!chrome.storage?.session?.get) return null;
  try {
    const key = SESSION_TRANSFER_META_PREFIX + token;
    const stored = await chrome.storage.session.get(key);
    return stored?.[key] ?? null;
  } catch {
    return null;
  }
}

async function removeTransferMeta(token) {
  if (!chrome.storage?.session?.remove) return;
  try {
    await chrome.storage.session.remove(SESSION_TRANSFER_META_PREFIX + token);
  } catch {
    // Ignore cleanup errors.
  }
}

async function findActiveHold(sender, holdId, now = Date.now()) {
  if (typeof holdId !== 'string' || !holdId || typeof sender?.tab?.id !== 'number') return false;
  const tabId = sender.tab.id;
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
  for (const entry of pendingTransfers.values()) {
    if (
      now - entry.createdAt < SELECTION_TTL_MS
      && entry.holder?.holdId === holdId
      && entry.holder.tabId === tabId
      && entry.holder.frameId === frameId
    ) {
      return true;
    }
  }
  if (!chrome.storage?.session?.get) return false;
  try {
    const all = await chrome.storage.session.get(null);
    if (!all) return false;
    for (const [key, entry] of Object.entries(all)) {
      if (!key.startsWith(SESSION_TRANSFER_META_PREFIX)) continue;
      if (!entry || typeof entry.createdAt !== 'number' || now - entry.createdAt >= SELECTION_TTL_MS) continue;
      if (
        entry.holder?.holdId === holdId
        && entry.holder.tabId === tabId
        && entry.holder.frameId === frameId
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function releaseHolder(holder) {
  if (!holder || !chrome.tabs?.connect || typeof holder.tabId !== 'number' || typeof holder.holdId !== 'string') return;
  let port;
  try {
    const options = typeof holder.frameId === 'number'
      ? { name: TRANSFER_HOLDER_PORT_NAME, frameId: holder.frameId }
      : { name: TRANSFER_HOLDER_PORT_NAME };
    port = chrome.tabs.connect(holder.tabId, options);
  } catch {
    return;
  }
  let closed = false;
  let timer = null;
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
    timer = null;
    try { port.disconnect(); } catch {}
  };
  if (typeof setTimeout === 'function') {
    timer = setTimeout(close, 1000);
    timer?.unref?.();
  }
  port.onMessage?.addListener((msg) => {
    if (msg?.type === 'RELEASED') close();
  });
  port.onDisconnect?.addListener(() => {
    void chrome.runtime?.lastError;
    close();
  });
  if (!safePostMessage(port, { type: 'RELEASE', holdId: holder.holdId })) {
    close();
  }
}

async function finalizeTransfer(token, knownHolder = null) {
  const entry = pendingTransfers.get(token);
  pendingTransfers.delete(token);
  const meta = await loadTransferMeta(token);
  await removeTransferMeta(token);
  const holder = knownHolder || entry?.holder || meta?.holder || null;
  if (holder) releaseHolder(holder);
}

function pruneExpiredTransfers(now = Date.now()) {
  for (const [token, entry] of pendingTransfers) {
    if (now - entry.createdAt >= SELECTION_TTL_MS) {
      pendingTransfers.delete(token);
      if (entry.holder) releaseHolder(entry.holder);
      void removeTransferMeta(token);
    }
  }
}

function peekPendingTransfer(token) {
  const entry = pendingTransfers.get(token);
  if (!entry) return null;
  if (Date.now() - entry.createdAt >= SELECTION_TTL_MS) {
    pendingTransfers.delete(token);
    if (entry.holder) releaseHolder(entry.holder);
    void removeTransferMeta(token);
    return null;
  }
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

async function openFormatterWithText(
  text,
  { normalized = false, openerTab = null, openErrorTab = true, holder = null, releaseOnSessionStore = false } = {},
) {
  const now = Date.now();
  await pruneExpiredSelectionTokens(now);
  pruneExpiredTransfers(now);
  const token = createToken();
  const tooLargeUrl = chrome.runtime.getURL('formatter.html?importError=tooLarge');

  if (typeof text === 'string' && exceedsUtf8Bytes(text, MAX_TRANSFER_BYTES)) {
    if (holder && releaseOnSessionStore) releaseHolder(holder);
    if (openErrorTab) await chrome.tabs.create(createTabOptions(tooLargeUrl, openerTab));
    return { ok: false, reason: 'tooLarge' };
  }
  if (typeof text === 'string' && await storeInSession(SESSION_SELECTION_PREFIX + token, { text, normalized, createdAt: now })) {
    if (holder && releaseOnSessionStore) releaseHolder(holder);
    const url = chrome.runtime.getURL(`formatter.html?import=${encodeURIComponent(token)}`);
    await chrome.tabs.create(createTabOptions(url, openerTab));
    return { ok: true, token, normalized, awaitingAck: false };
  }

  const entry = {
    text: typeof text === 'string' ? text : null,
    chunks: null,
    normalized,
    createdAt: now,
    holder,
    receiverTabId: null,
  };
  pendingTransfers.set(token, entry);
  if (holder) {
    await saveTransferMeta(token, { holder, receiverTabId: null, normalized, createdAt: now });
  }

  const url = chrome.runtime.getURL(`formatter.html?import=${encodeURIComponent(token)}`);
  let createdTab;
  try {
    createdTab = await chrome.tabs.create(createTabOptions(url, openerTab));
  } catch (error) {
    pendingTransfers.delete(token);
    if (holder) {
      await removeTransferMeta(token);
      releaseHolder(holder);
    }
    throw error;
  }
  const receiverTabId = typeof createdTab?.id === 'number' ? createdTab.id : null;
  entry.receiverTabId = receiverTabId;
  if (holder && receiverTabId !== null && pendingTransfers.has(token)) {
    await saveTransferMeta(token, { holder, receiverTabId, normalized, createdAt: now });
  }
  return { ok: true, token, normalized, awaitingAck: Boolean(holder) };
}

async function openFormatterWithChunks(
  chunks,
  { normalized = false, openerTab = null, holder = null } = {},
) {
  const now = Date.now();
  await pruneExpiredSelectionTokens(now);
  pruneExpiredTransfers(now);
  const token = createToken();
  const entry = { text: null, chunks, normalized, createdAt: now, holder, receiverTabId: null };
  pendingTransfers.set(token, entry);
  if (holder) {
    await saveTransferMeta(token, { holder, receiverTabId: null, normalized, createdAt: now });
  }

  const url = chrome.runtime.getURL(`formatter.html?import=${encodeURIComponent(token)}`);
  let createdTab;
  try {
    createdTab = await chrome.tabs.create(createTabOptions(url, openerTab));
  } catch (error) {
    pendingTransfers.delete(token);
    if (holder) {
      await removeTransferMeta(token);
      releaseHolder(holder);
    }
    throw error;
  }
  const receiverTabId = typeof createdTab?.id === 'number' ? createdTab.id : null;
  entry.receiverTabId = receiverTabId;
  if (holder && receiverTabId !== null && pendingTransfers.has(token)) {
    await saveTransferMeta(token, { holder, receiverTabId, normalized, createdAt: now });
  }
  return { ok: true, token, normalized, awaitingAck: Boolean(holder) };
}

function streamFromHolder(holder, claimerPort, normalized, token) {
  if (!chrome.tabs?.connect || typeof holder?.tabId !== 'number') {
    void removeTransferMeta(token);
    safePostMessage(claimerPort, { type: 'ERROR' });
    return;
  }
  let holderPort;
  try {
    const options = typeof holder.frameId === 'number'
      ? { name: TRANSFER_HOLDER_PORT_NAME, frameId: holder.frameId }
      : { name: TRANSFER_HOLDER_PORT_NAME };
    holderPort = chrome.tabs.connect(holder.tabId, options);
  } catch {
    void removeTransferMeta(token);
    safePostMessage(claimerPort, { type: 'ERROR' });
    return;
  }

  let finished = false;
  let claimerClosed = false;
  let timeoutId = null;
  const stop = () => {
    if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId);
    timeoutId = null;
    try { holderPort.disconnect(); } catch {}
  };
  const fail = (permanent) => {
    if (finished) return;
    finished = true;
    stop();
    if (permanent) void removeTransferMeta(token);
    if (!claimerClosed) {
      safePostMessage(claimerPort, permanent ? { type: 'ERROR' } : { type: 'ERROR', retryable: true });
    }
  };
  const resetTimeout = () => {
    if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId);
    if (typeof setTimeout === 'function') {
      timeoutId = setTimeout(() => fail(false), HOLDER_PULL_TIMEOUT_MS);
      timeoutId?.unref?.();
    }
  };

  claimerPort.onDisconnect?.addListener(() => {
    claimerClosed = true;
    if (!finished) {
      finished = true;
      stop();
    }
  });

  holderPort.onMessage?.addListener((msg) => {
    if (finished || claimerClosed || !msg) return;
    if (msg.type === 'CHUNK' && typeof msg.chunk === 'string') {
      resetTimeout();
      if (!safePostMessage(claimerPort, { type: 'CHUNK', chunk: msg.chunk })) {
        claimerClosed = true;
        finished = true;
        stop();
      }
      return;
    }
    if (msg.type === 'END') {
      finished = true;
      stop();
      safePostMessage(claimerPort, { type: 'END', normalized: Boolean(normalized) });
      return;
    }
    if (msg.type === 'ERROR') {
      fail(true);
    }
  });

  holderPort.onDisconnect?.addListener(() => {
    void chrome.runtime?.lastError;
    if (!finished) fail(true);
  });

  resetTimeout();
  if (!safePostMessage(holderPort, { type: 'PULL', holdId: holder.holdId })) {
    fail(true);
  }
}

async function pullFromHolderAsText(token, existingEntry = null) {
  const meta = existingEntry?.holder
    ? { holder: existingEntry.holder, normalized: existingEntry.normalized, createdAt: existingEntry.createdAt }
    : await loadTransferMeta(token);
  if (!meta || typeof meta.createdAt !== 'number' || Date.now() - meta.createdAt >= SELECTION_TTL_MS || !meta.holder) {
    await removeTransferMeta(token);
    if (meta?.holder) releaseHolder(meta.holder);
    return null;
  }
  const holder = meta.holder;
  if (!chrome.tabs?.connect || typeof holder.tabId !== 'number') {
    await removeTransferMeta(token);
    return null;
  }
  return new Promise((resolve) => {
    let holderPort;
    try {
      const options = typeof holder.frameId === 'number'
        ? { name: TRANSFER_HOLDER_PORT_NAME, frameId: holder.frameId }
        : { name: TRANSFER_HOLDER_PORT_NAME };
      holderPort = chrome.tabs.connect(holder.tabId, options);
    } catch {
      void removeTransferMeta(token);
      resolve(null);
      return;
    }
    const chunks = [];
    let settled = false;
    let timeoutId = null;
    const finish = (value, cleanupMeta = false) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId);
      try { holderPort.disconnect(); } catch {}
      if (cleanupMeta) void removeTransferMeta(token);
      resolve(value);
    };
    const resetTimeout = () => {
      if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId);
      if (typeof setTimeout === 'function') {
        timeoutId = setTimeout(() => finish(null), HOLDER_PULL_TIMEOUT_MS);
        timeoutId?.unref?.();
      }
    };
    holderPort.onMessage?.addListener((msg) => {
      if (settled || !msg) return;
      if (msg.type === 'CHUNK' && typeof msg.chunk === 'string') {
        resetTimeout();
        chunks.push(msg.chunk);
      } else if (msg.type === 'END') {
        const text = chunks.length === 1 ? chunks[0] : chunks.join('');
        void finalizeTransfer(token, holder);
        finish({ text, normalized: Boolean(meta.normalized) });
      } else if (msg.type === 'ERROR') {
        finish(null, true);
      }
    });
    holderPort.onDisconnect?.addListener(() => {
      void chrome.runtime?.lastError;
      finish(null, true);
    });
    resetTimeout();
    if (!safePostMessage(holderPort, { type: 'PULL', holdId: holder.holdId })) {
      finish(null, true);
    }
  });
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
    if (selection.tooLarge) {
      const tooLargeUrl = chrome.runtime.getURL('formatter.html?importError=tooLarge');
      await chrome.tabs.create(createTabOptions(tooLargeUrl, tab));
      return { ok: false, reason: 'tooLarge' };
    }
    return openFormatterWithText(selection.text, {
      normalized: selection.normalized,
      openerTab: tab,
      holder: selection.holder,
      releaseOnSessionStore: true,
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

chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [token, entry] of pendingTransfers) {
    if (entry.receiverTabId === tabId) {
      void finalizeTransfer(token, entry.holder);
    }
  }
  if (!chrome.storage?.session?.get) return;
  void (async () => {
    try {
      const all = await chrome.storage.session.get(null);
      if (!all) return;
      for (const [key, entry] of Object.entries(all)) {
        if (!key.startsWith(SESSION_TRANSFER_META_PREFIX)) continue;
        if (entry?.receiverTabId === tabId) {
          const token = key.slice(SESSION_TRANSFER_META_PREFIX.length);
          await removeTransferMeta(token);
          if (entry.holder) releaseHolder(entry.holder);
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  })();
});

chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type === 'OPEN_IN_FORMATTER' && typeof message.text === 'string') {
    openFormatterWithText(message.text, {
      normalized: false,
      openerTab: sender?.tab ?? null,
      openErrorTab: false,
      holder: buildHolder(sender, message.holdId),
    }).then((result) => sendResponse(result), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'CHECK_HOLD' && typeof message.holdId === 'string') {
    findActiveHold(sender, message.holdId)
      .then((active) => sendResponse({ active }), () => sendResponse({ active: false }));
    return true;
  }
  if (message?.type === 'TAKE_TRANSFER' && typeof message.token === 'string') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const entry = peekPendingTransfer(message.token);
    if (entry && (entry.chunks || typeof entry.text === 'string')) {
      pendingTransfers.delete(message.token);
      void finalizeTransfer(message.token, entry.holder);
      const text = entry.chunks ? (entry.chunks.length === 1 ? entry.chunks[0] : entry.chunks.join('')) : entry.text;
      sendResponse({ ok: true, entry: { text, normalized: Boolean(entry.normalized) } });
      return false;
    }
    if (!chrome.tabs?.connect) {
      sendResponse({ ok: false });
      return false;
    }
    pullFromHolderAsText(message.token, entry).then(
      (recovered) => sendResponse(recovered ? { ok: true, entry: recovered } : { ok: false }),
      () => sendResponse({ ok: false }),
    );
    return true;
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
      const holder = buildHolder(port.sender, message.holdId);
      uploadChunks = [];
      uploadBytes = 0;
      uploadTooLarge = false;
      if (tooLarge) {
        if (holder) releaseHolder(holder);
        safePostMessage(port, { type: 'RESULT', ok: false, reason: 'tooLarge' });
        return;
      }
      if (chunks.length === 0) {
        if (holder) releaseHolder(holder);
        safePostMessage(port, { type: 'RESULT', ok: false });
        return;
      }
      openFormatterWithChunks(chunks, { openerTab: port.sender?.tab ?? null, holder }).then(
        (result) => { if (!disconnected) safePostMessage(port, { type: 'RESULT', ...result }); },
        () => { if (!disconnected) safePostMessage(port, { type: 'RESULT', ok: false }); },
      );
      return;
    }

    if (message.type === 'CLAIM' && typeof message.token === 'string') {
      if (!isExtensionPageSender(port.sender)) {
        safePostMessage(port, { type: 'ERROR' });
        return;
      }
      const token = message.token;
      const entry = peekPendingTransfer(token);
      if (entry && (entry.chunks || typeof entry.text === 'string')) {
        if (entry.chunks) {
          for (const chunk of entry.chunks) {
            if (disconnected || !safePostMessage(port, { type: 'CHUNK', chunk })) return;
          }
        } else {
          for (let offset = 0; offset < entry.text.length;) {
            let end = Math.min(entry.text.length, offset + TRANSFER_CHUNK_SIZE);
            if (end < entry.text.length) {
              const last = entry.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end++;
            }
            const chunk = entry.text.slice(offset, end);
            offset = end;
            if (disconnected || !safePostMessage(port, { type: 'CHUNK', chunk })) return;
          }
        }
        safePostMessage(port, { type: 'END', normalized: Boolean(entry.normalized) });
        return;
      }
      if (entry?.holder) {
        streamFromHolder(entry.holder, port, entry.normalized, token);
        return;
      }
      if (!chrome.tabs?.connect) {
        safePostMessage(port, { type: 'ERROR' });
        return;
      }
      void (async () => {
        const meta = await loadTransferMeta(token);
        if (disconnected) return;
        if (!meta || typeof meta.createdAt !== 'number' || Date.now() - meta.createdAt >= SELECTION_TTL_MS || !meta.holder) {
          await removeTransferMeta(token);
          if (meta?.holder) releaseHolder(meta.holder);
          safePostMessage(port, { type: 'ERROR' });
          return;
        }
        streamFromHolder(meta.holder, port, meta.normalized, token);
      })();
      return;
    }

    if (message.type === 'ACK' && typeof message.token === 'string') {
      if (!isExtensionPageSender(port.sender)) return;
      const token = message.token;
      const entry = pendingTransfers.get(token);
      pendingTransfers.delete(token);
      void finalizeTransfer(token, entry?.holder ?? null).finally(() => {
        if (!disconnected) safePostMessage(port, { type: 'ACKED' });
      });
    }
  });
});
