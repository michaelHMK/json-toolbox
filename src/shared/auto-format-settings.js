const WEB_ORIGINS = ['http://*/*', 'https://*/*'];
const FILE_ORIGIN = 'file:///*';
export const AUTO_FORMAT_ORIGINS = [...WEB_ORIGINS, FILE_ORIGIN];
export const PLAIN_TEXT_STORAGE_KEY = 'formatPlainText';
export const AUTO_FORMAT_CACHE_KEY = 'json-toolbox.auto-format';
const AUTO_FORMAT_SCRIPT_ID = 'json-toolbox-auto-format';

function hasPermissionsApi() {
  return typeof chrome !== 'undefined' && Boolean(chrome.permissions);
}

function getStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readCachedState() {
  try {
    const raw = getStorage()?.getItem(AUTO_FORMAT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const enabled = Boolean(parsed.enabled);
    return {
      enabled,
      plainText: Boolean(parsed.plainText),
      fileHint: enabled && Boolean(parsed.fileHint),
    };
  } catch {
    return null;
  }
}

function syncCachedState(state) {
  const storage = getStorage();
  if (!storage) return;
  const normalized = {
    enabled: Boolean(state.enabled),
    plainText: Boolean(state.plainText),
    fileHint: Boolean(state.enabled && state.fileHint),
  };
  try {
    if (!normalized.enabled && !normalized.plainText && !normalized.fileHint) {
      if (storage.getItem(AUTO_FORMAT_CACHE_KEY) !== null) {
        storage.removeItem(AUTO_FORMAT_CACHE_KEY);
      }
      return;
    }
    const serialized = JSON.stringify(normalized);
    if (storage.getItem(AUTO_FORMAT_CACHE_KEY) !== serialized) {
      storage.setItem(AUTO_FORMAT_CACHE_KEY, serialized);
    }
  } catch {
    // Restricted storage must not break auto-format settings.
  }
}

async function getGrantedOrigins() {
  if (!hasPermissionsApi()) return [];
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

async function notifyBackgroundSync() {
  try {
    await chrome.runtime?.sendMessage?.({ type: 'SYNC_AUTO_FORMAT' });
  } catch {
    // Background worker listeners will reconcile on startup or permission events.
  }
}

function checkFileSchemeAccess() {
  return new Promise((resolve) => {
    try {
      if (typeof chrome !== 'undefined' && chrome.extension?.isAllowedFileSchemeAccess) {
        chrome.extension.isAllowedFileSchemeAccess((allowed) => resolve(Boolean(allowed)));
      } else {
        resolve(false);
      }
    } catch {
      resolve(false);
    }
  });
}

export function initAutoFormatSettings() {
  const autoToggle = document.getElementById('auto-format-pages');
  const plainToggle = document.getElementById('auto-format-plain-text');
  const subEl = document.getElementById('auto-format-sub');
  const fileHintEl = document.getElementById('file-access-hint');
  if (!autoToggle || !plainToggle || !subEl) return null;

  let enabled = false;
  let plainText = false;
  let fileAllowed = false;
  let fileHint = false;
  let busy = false;
  let refreshVersion = 0;

  function render({ suppressTransition = false } = {}) {
    const nextAuto = String(enabled);
    const nextPlain = String(plainText);
    const nextSubHidden = !enabled;
    const nextFileHintHidden = !fileHint;
    const changed = autoToggle.getAttribute('aria-checked') !== nextAuto
      || plainToggle.getAttribute('aria-checked') !== nextPlain
      || subEl.hidden !== nextSubHidden
      || (fileHintEl ? fileHintEl.hidden !== nextFileHintHidden : false);
    if (!changed) return;

    const container = suppressTransition ? autoToggle.closest?.('.sidebar-settings') : null;
    if (container?.dataset) container.dataset.syncing = 'true';
    autoToggle.setAttribute('aria-checked', nextAuto);
    plainToggle.setAttribute('aria-checked', nextPlain);
    subEl.hidden = nextSubHidden;
    if (fileHintEl) fileHintEl.hidden = nextFileHintHidden;
    if (container?.dataset) {
      void container.offsetWidth;
      delete container.dataset.syncing;
    }
  }

  async function refresh({ suppressTransition = false } = {}) {
    const version = ++refreshVersion;
    try {
      if (!hasPermissionsApi()) {
        if (version !== refreshVersion) return;
        enabled = false;
        plainText = false;
        fileAllowed = false;
        fileHint = false;
        render({ suppressTransition });
        return;
      }
      const [granted, nextPlainText, nextFileAllowed] = await Promise.all([
        getGrantedOrigins().catch(() => []),
        Promise.resolve()
          .then(() => chrome.storage?.local?.get?.(PLAIN_TEXT_STORAGE_KEY))
          .then((stored) => Boolean(stored?.[PLAIN_TEXT_STORAGE_KEY]))
          .catch(() => false),
        checkFileSchemeAccess(),
      ]);
      if (version !== refreshVersion) return;
      enabled = granted.length > 0;
      plainText = nextPlainText;
      fileAllowed = nextFileAllowed;
      fileHint = enabled && !(fileAllowed && granted.includes(FILE_ORIGIN));
      syncCachedState({ enabled, plainText, fileHint });
      render({ suppressTransition });
    } finally {
      if (version === refreshVersion) autoToggle.disabled = false;
    }
  }

  autoToggle.addEventListener('click', () => {
    if (busy || !hasPermissionsApi()) return;
    busy = true;
    const turningOn = !enabled;
    Promise.resolve((async () => {
      if (turningOn) {
        // Chrome rejects the entire request if file URLs are blocked. Request during the click gesture.
        const origins = fileAllowed ? AUTO_FORMAT_ORIGINS : WEB_ORIGINS;
        const result = await chrome.permissions.request({ origins });
        enabled = Boolean(result);
        if (enabled) {
          fileHint = !(fileAllowed && origins.includes(FILE_ORIGIN));
          syncCachedState({ enabled, plainText, fileHint });
          await notifyBackgroundSync();
        }
      } else {
        const granted = await getGrantedOrigins();
        const origins = granted.length ? granted : AUTO_FORMAT_ORIGINS;
        const result = await chrome.permissions.remove({ origins });
        if (result) {
          enabled = false;
          fileHint = false;
          syncCachedState({ enabled, plainText, fileHint });
        }
        if (result && chrome.scripting?.unregisterContentScripts) {
          try {
            await chrome.scripting.unregisterContentScripts({ ids: [AUTO_FORMAT_SCRIPT_ID] });
          } catch {
            // Ignore when script was not registered.
          }
        }
        if (result !== false) await notifyBackgroundSync();
      }
    })()).then(async () => {
      await refresh();
    }, () => {
      render();
    }).finally(() => {
      busy = false;
    });
  });

  plainToggle.addEventListener('click', async () => {
    plainText = !plainText;
    syncCachedState({ enabled, plainText, fileHint });
    render();
    try {
      await chrome.storage?.local?.set?.({ [PLAIN_TEXT_STORAGE_KEY]: plainText });
    } catch {
      // Keep UI responsive even if storage write fails.
    }
  });

  if (typeof chrome !== 'undefined') {
    chrome.permissions?.onAdded?.addListener(() => { void refresh(); });
    chrome.permissions?.onRemoved?.addListener(() => { void refresh(); });
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && Object.hasOwn(changes, PLAIN_TEXT_STORAGE_KEY)) {
        plainText = Boolean(changes[PLAIN_TEXT_STORAGE_KEY].newValue);
        syncCachedState({ enabled, plainText, fileHint });
        render();
      }
    });
  }

  if (hasPermissionsApi()) {
    const cached = readCachedState();
    if (cached) {
      enabled = cached.enabled;
      plainText = cached.plainText;
      fileHint = cached.fileHint;
      render();
    }
    autoToggle.disabled = true;
    void refresh({ suppressTransition: true });
  } else {
    render();
  }
  return { refresh };
}
