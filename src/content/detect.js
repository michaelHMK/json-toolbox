'use strict';

/*
 * Content script for auto-formatting JSON responses (and on-demand formatting).
 * Spike findings (Chromium 156):
 * - Chrome wraps its Pretty-print checkbox in <div class="json-formatter-container">
 *   beside a single <pre>.
 * - Embedding chrome-extension://<dynamic>/viewer.html via use_dynamic_url +
 *   frame-ancestors http: https: file: succeeds even on CSP default-src 'none' pages.
 * - Cross-Origin-Embedder-Policy: require-corp blocks the iframe handshake; detect.js
 *   restores the raw <pre> and shows a fallback bar with "Open in JSON Toolbox".
 */
(() => {
  if (typeof window !== 'undefined' && window !== window.top) return;

  const SMALL_PARSE_LIMIT = 256 * 1024;
  const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;
  const TRANSFER_CHUNK_SIZE = 8 * 1024 * 1024;
  const TRANSFER_TTL_MS = 5 * 60 * 1000;
  const TRANSFER_PORT_NAME = 'json-toolbox-transfer';
  const TRANSFER_HOLDER_PORT_NAME = 'json-toolbox-transfer-holder';
  const HOST_ID = 'json-toolbox-viewer-host';
  const STORAGE_PLAIN_TEXT_KEY = 'formatPlainText';
  const heldTransfers = new Map();
  let holderListenerInstalled = false;

  function createHoldId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function dropHeldTransfer(holdId) {
    const entry = heldTransfers.get(holdId);
    if (!entry) return;
    clearTimeout(entry.timer);
    heldTransfers.delete(holdId);
  }

  function installTransferHolder() {
    if (holderListenerInstalled || typeof chrome === 'undefined' || !chrome.runtime?.onConnect) return;
    holderListenerInstalled = true;
    chrome.runtime.onConnect.addListener((port) => {
      if (port?.name !== TRANSFER_HOLDER_PORT_NAME || port.sender?.tab) return;
      let closed = false;
      port.onDisconnect?.addListener(() => { closed = true; });
      port.onMessage?.addListener((message) => {
        if (closed || !message || typeof message.holdId !== 'string') return;
        if (message.type === 'RELEASE') {
          dropHeldTransfer(message.holdId);
          try { port.postMessage({ type: 'RELEASED' }); } catch {}
          return;
        }
        if (message.type === 'PULL') {
          const entry = heldTransfers.get(message.holdId);
          if (!entry) {
            try { port.postMessage({ type: 'ERROR' }); } catch {}
            return;
          }
          const text = entry.text;
          try {
            for (let offset = 0; offset < text.length;) {
              if (closed) return;
              let end = Math.min(text.length, offset + TRANSFER_CHUNK_SIZE);
              if (end < text.length) {
                const last = text.charCodeAt(end - 1);
                if (last >= 0xd800 && last <= 0xdbff) end++;
              }
              port.postMessage({ type: 'CHUNK', chunk: text.slice(offset, end) });
              offset = end;
            }
            if (!closed) port.postMessage({ type: 'END' });
          } catch {
            // Port closed mid-stream; retain text until explicit RELEASE or TTL.
          }
        }
      });
    });
  }

  function retainHeldTransfer(holdId, text) {
    installTransferHolder();
    dropHeldTransfer(holdId);
    const timer = setTimeout(() => dropHeldTransfer(holdId), TRANSFER_TTL_MS);
    timer?.unref?.();
    heldTransfers.set(holdId, { text, timer });
  }

  function exceedsUtf8Bytes(str, maxBytes) {
    if (str.length > maxBytes) return true;
    if (str.length <= Math.floor(maxBytes / 3)) return false;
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

  function checkHoldActive(holdId, callback) {
    if (!chrome.runtime?.sendMessage) {
      callback(false);
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'CHECK_HOLD', holdId }, (response) => {
        const failed = Boolean(chrome.runtime?.lastError);
        callback(!failed && Boolean(response?.active));
      });
    } catch {
      callback(false);
    }
  }

  function sendChunkedOpenAttempt(rawText, holdId, callback) {
    let port;
    try {
      port = chrome.runtime.connect({ name: TRANSFER_PORT_NAME });
    } catch {
      callback(null, true);
      return;
    }
    let settled = false;
    const finish = (response, disconnected) => {
      if (settled) return;
      settled = true;
      try { port.disconnect(); } catch {}
      callback(response, disconnected);
    };
    port.onMessage.addListener((message) => {
      if (message?.type === 'RESULT') finish(message, false);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime?.lastError;
      finish(null, true);
    });
    try {
      for (let offset = 0; offset < rawText.length;) {
        let end = Math.min(rawText.length, offset + TRANSFER_CHUNK_SIZE);
        if (end < rawText.length) {
          const last = rawText.charCodeAt(end - 1);
          if (last >= 0xd800 && last <= 0xdbff) end++;
        }
        port.postMessage({ type: 'CHUNK', chunk: rawText.slice(offset, end) });
        offset = end;
      }
      port.postMessage({ type: 'OPEN', holdId });
    } catch {
      finish(null, true);
    }
  }

  function sendOpenAttempt(rawText, holdId, callback) {
    if (rawText.length <= TRANSFER_CHUNK_SIZE || !chrome.runtime?.connect) {
      try {
        chrome.runtime.sendMessage({ type: 'OPEN_IN_FORMATTER', text: rawText, holdId }, (response) => {
          const failed = Boolean(chrome.runtime?.lastError);
          callback(failed ? null : response, failed || !response);
        });
      } catch {
        callback(null, true);
      }
      return;
    }
    sendChunkedOpenAttempt(rawText, holdId, callback);
  }

  function sendOpenInFormatter(rawText, onResponse) {
    if (exceedsUtf8Bytes(rawText, MAX_TRANSFER_BYTES)) {
      onResponse({ ok: false, reason: 'tooLarge' });
      return;
    }
    const holdId = createHoldId();
    retainHeldTransfer(holdId, rawText);

    const runAttempt = (attempt) => {
      sendOpenAttempt(rawText, holdId, (response, disconnected) => {
        if (!disconnected) {
          if (!response?.ok || !response.awaitingAck) dropHeldTransfer(holdId);
          onResponse(response);
          return;
        }
        checkHoldActive(holdId, (active) => {
          if (active) {
            onResponse({ ok: true, awaitingAck: true });
            return;
          }
          if (attempt === 0) {
            setTimeout(() => runAttempt(1), 100);
            return;
          }
          dropHeldTransfer(holdId);
          onResponse({ ok: false });
        });
      });
    };
    runAttempt(0);
  }

  function normalizeMime(contentType) {
    return String(contentType || '').split(';')[0].trim().toLowerCase();
  }

  function isJsonContentType(contentType, allowPlainText) {
    const mime = normalizeMime(contentType);
    if (mime === 'application/json' || mime === 'text/json' || mime.endsWith('+json')) {
      return true;
    }
    return Boolean(allowPlainText && mime === 'text/plain');
  }

  function findJsonPreElement(doc) {
    const body = doc?.body;
    if (!body) return null;
    let pre = null;
    const nodes = body.childNodes?.length ? body.childNodes : (body.children || []);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.nodeType === 3) {
        if (/\S/.test(node.nodeValue || node.textContent || '')) return null;
        continue;
      }
      if (node.nodeType !== undefined && node.nodeType !== 1) continue;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'PRE') {
        if (pre) return null;
        pre = node;
      } else if (tag === 'DIV' && node.classList?.contains?.('json-formatter-container')) {
        continue;
      } else {
        return null;
      }
    }
    return pre;
  }

  function looksLikeJsonContainer(text) {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) continue;
      return c === 123 || c === 91;
    }
    return false;
  }

  function hasNonWhitespace(text) {
    return /\S/.test(text);
  }

  function i18n(key, fallback) {
    try {
      return chrome.i18n?.getMessage?.(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function showToast(message) {
    const existing = document.getElementById('json-toolbox-toast-host');
    existing?.remove();
    const host = document.createElement('div');
    host.id = 'json-toolbox-toast-host';
    host.style.cssText = 'position:fixed;top:14px;right:14px;z-index:2147483647;all:initial;';
    host.style.position = 'fixed';
    host.style.top = '14px';
    host.style.right = '14px';
    host.style.zIndex = '2147483647';
    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.style.cssText = 'font:13px/1.4 system-ui,-apple-system,sans-serif;background:#1e293b;color:#f8fafc;padding:9px 14px;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.22);';
    box.textContent = message;
    root.appendChild(box);
    (document.documentElement || document.body).appendChild(host);
    setTimeout(() => host.remove(), 3000);
  }

  function showFallbackBanner(rawText) {
    document.getElementById(HOST_ID)?.remove();
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.dataset.fallback = 'true';
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;';
    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 14px;background:#f8fafc;color:#1e293b;border-bottom:1px solid #cbd5e1;font:13px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.08);';
    const note = document.createElement('span');
    note.textContent = i18n('viewerFallbackNotice', 'This page blocked embedded formatting.');
    note.style.flex = '1';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.textContent = i18n('btnOpenToolbox', 'Open in JSON Toolbox');
    openBtn.style.cssText = 'padding:5px 12px;border:0;border-radius:6px;background:#635bff;color:#fff;font:600 12px/1.3 inherit;cursor:pointer;';
    openBtn.addEventListener('click', () => {
      sendOpenInFormatter(rawText, (response) => {
        if (response && !response.ok && response.reason === 'tooLarge') {
          showToast(i18n('errTransferTooLarge', 'Content exceeds the 50 MiB transfer limit. Copy and paste or import a file instead.'));
        }
      });
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.style.cssText = 'padding:2px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#475569;font:14px/1.2 inherit;cursor:pointer;';
    closeBtn.addEventListener('click', () => host.remove());
    bar.append(note, openBtn, closeBtn);
    root.appendChild(bar);
    (document.documentElement || document.body).appendChild(host);
  }

  function hideNativeJsonElements(pre) {
    const hidden = [];
    const targets = [pre];
    const container = document.body?.querySelector?.('.json-formatter-container');
    if (container) targets.push(container);
    for (const el of targets) {
      hidden.push([el, el.style.display]);
      el.style.setProperty('display', 'none', 'important');
    }
    return () => {
      for (const [el, prev] of hidden) {
        if (prev) el.style.display = prev;
        else el.style.removeProperty('display');
      }
    };
  }

  let mountState = 'idle'; // 'idle' | 'pending' | 'formatted'

  function mountViewer(pre, rawText, mime, { onDemand = false } = {}) {
    mountState = 'pending';
    document.getElementById(HOST_ID)?.remove();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483647;visibility:hidden;pointer-events:none;';
    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const iframe = document.createElement('iframe');
    const viewerUrl = chrome.runtime.getURL(`viewer.html?url=${encodeURIComponent(location.href)}`);
    let viewerOrigin = '*';
    if (chrome.runtime?.id) {
      viewerOrigin = `chrome-extension://${chrome.runtime.id}`;
    } else {
      try {
        const parsed = new URL(viewerUrl);
        viewerOrigin = parsed.origin && parsed.origin !== 'null'
          ? parsed.origin
          : `${parsed.protocol}//${parsed.host}`;
      } catch {
        viewerOrigin = '*';
      }
    }
    iframe.src = viewerUrl;
    iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;';
    root.appendChild(iframe);

    const encoded = new TextEncoder().encode(rawText);
    const channel = new MessageChannel();
    let settled = false;
    let acked = false;
    let restoreNative = null;

    const loadTimeoutMs = rawText.length > SMALL_PARSE_LIMIT ? 15000 : 1500;
    const readyTimeoutMs = rawText.length > SMALL_PARSE_LIMIT ? 30000 : 5000;
    let ackTimer = null;
    let readyTimer = null;

    const cleanupFailure = (showFallback) => {
      if (settled) return;
      settled = true;
      clearTimeout(loadTimer);
      clearTimeout(ackTimer);
      clearTimeout(readyTimer);
      restoreNative?.();
      host.remove();
      mountState = 'idle';
      if (showFallback) {
        // Avoid synchronous main-thread JSON.parse on > 256 KiB fallback payloads.
        const validForFallback = rawText.length <= SMALL_PARSE_LIMIT
          || mime !== 'text/plain'
          || looksLikeJsonContainer(rawText);
        if (validForFallback) showFallbackBanner(rawText);
      }
    };

    const loadTimer = setTimeout(() => cleanupFailure(true), loadTimeoutMs);

    channel.port1.onmessage = (event) => {
      const type = event.data?.type;
      if (type === 'ACK') {
        if (settled) return;
        acked = true;
        clearTimeout(ackTimer);
        if (readyTimer === null) {
          readyTimer = setTimeout(() => cleanupFailure(true), readyTimeoutMs);
        }
        return;
      }
      if (type === 'READY') {
        if (settled) return;
        settled = true;
        clearTimeout(loadTimer);
        clearTimeout(ackTimer);
        clearTimeout(readyTimer);
        restoreNative = hideNativeJsonElements(pre);
        host.style.visibility = 'visible';
        host.style.pointerEvents = 'auto';
        mountState = 'formatted';
        return;
      }
      if (type === 'PARSE_ERROR') {
        cleanupFailure(false);
        if (onDemand) {
          showToast(i18n('errPageNotJson', 'This page is not valid JSON.'));
        }
      }
    };

    iframe.addEventListener('load', () => {
      clearTimeout(loadTimer);
      if (settled) return;
      try {
        const buffer = encoded.buffer;
        iframe.contentWindow.postMessage(
          { type: 'INIT', buffer, url: location.href },
          viewerOrigin,
          [channel.port2, buffer],
        );
      } catch {
        cleanupFailure(true);
        return;
      }
      ackTimer = setTimeout(() => {
        if (!acked) cleanupFailure(true);
      }, 2500);
    }, { once: true });

    iframe.addEventListener('error', () => cleanupFailure(true), { once: true });
    (document.documentElement || document.body).appendChild(host);
    return { ok: true };
  }

  function detectAndMount({ allowPlainText = false, onDemand = false } = {}) {
    if (mountState === 'formatted') return { ok: true, alreadyFormatted: true };
    if (mountState === 'pending') return { ok: true, pending: true };

    const mime = normalizeMime(document.contentType);
    if (!isJsonContentType(mime, allowPlainText)) {
      return { ok: false, reason: 'not-json' };
    }
    const pre = findJsonPreElement(document);
    if (!pre) {
      return { ok: false, reason: 'not-json' };
    }
    const rawText = pre.textContent ?? '';
    if (!hasNonWhitespace(rawText)) {
      return { ok: false, reason: 'not-json' };
    }
    if (mime === 'text/plain' && !looksLikeJsonContainer(rawText)) {
      return { ok: false, reason: 'not-json' };
    }
    if (rawText.length <= SMALL_PARSE_LIMIT) {
      try {
        JSON.parse(rawText);
      } catch {
        return { ok: false, reason: 'not-json' };
      }
    }
    return mountViewer(pre, rawText, mime, { onDemand });
  }

  async function runAutoDetect() {
    if (mountState !== 'idle') return;
    const mime = normalizeMime(document.contentType);
    let allowPlainText = false;
    if (mime === 'text/plain') {
      try {
        const stored = await chrome.storage?.local?.get?.(STORAGE_PLAIN_TEXT_KEY);
        allowPlainText = Boolean(stored?.[STORAGE_PLAIN_TEXT_KEY]);
      } catch {
        allowPlainText = false;
      }
    }
    detectAndMount({ allowPlainText });
  }

  if (globalThis.__JSON_TOOLBOX_DETECT_TEST__) {
    globalThis.__jsonToolboxDetect = {
      isJsonContentType,
      findJsonPreElement,
      looksLikeJsonContainer,
      detectAndMount,
    };
    return;
  }

  if (globalThis.__jsonToolboxDetectInstalled) return;
  globalThis.__jsonToolboxDetectInstalled = true;

  // Fast exit at document_start for non-JSON / non-plain documents (e.g. text/html).
  const initialMime = normalizeMime(document.contentType);
  const maybeAutoCandidate = !initialMime || isJsonContentType(initialMime, true);

  if (maybeAutoCandidate) {
    const startAuto = () => { void runAutoDetect(); };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startAuto, { once: true });
    } else {
      startAuto();
    }
  }

  chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'FORMAT_PAGE_ON_DEMAND') return false;
    const runOnDemand = () => {
      const result = detectAndMount({ allowPlainText: true, onDemand: true });
      if (!result.ok) {
        showToast(i18n('errPageNotJson', 'This page is not valid JSON.'));
      }
      sendResponse(result);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', runOnDemand, { once: true });
      return true;
    }
    runOnDemand();
    return false;
  });
})();
