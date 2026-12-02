// Loaded synchronously before CSS so a saved sidebar state is applied before first paint.
(() => {
  const storageKey = 'json-toolbox.sidebar';
  const states = new Set(['expanded', 'collapsed']);
  let storage;
  let savedState;
  try {
    storage = window.localStorage;
    savedState = storage.getItem(storageKey);
  } catch {
    // Restricted storage must not prevent toggling the sidebar.
  }

  function message(key, fallback) {
    try {
      if (typeof chrome !== 'undefined' && chrome.i18n?.getMessage) {
        return chrome.i18n.getMessage(key) || fallback;
      }
    } catch {
      // Ignore unavailable extension i18n APIs and keep fallback labels.
    }
    return fallback;
  }

  function clearTitle(element) {
    if (!element) return;
    delete element.dataset.i18nTitle;
    if (typeof element.removeAttribute === 'function') element.removeAttribute('title');
    else element.title = '';
  }

  function closeThemeMenu() {
    const menu = document.querySelector('#theme-switch');
    const trigger = document.querySelector('#theme-trigger');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      trigger?.setAttribute('aria-expanded', 'false');
    }
  }

  function isSettingsMenuOpen() {
    const panel = document.querySelector('#settings-panel');
    return Boolean(panel?.dataset?.open === 'true');
  }

  function setSettingsMenuOpen(open, restoreFocus = false) {
    const panel = document.querySelector('#settings-panel');
    const trigger = document.querySelector('#settings-trigger');
    if (!panel || !trigger) return;
    if (open) {
      closeThemeMenu();
      panel.dataset.open = 'true';
      trigger.setAttribute('aria-expanded', 'true');
      document.querySelector('#auto-format-pages')?.focus?.();
    } else if (panel.dataset.open === 'true' || trigger.getAttribute('aria-expanded') === 'true') {
      delete panel.dataset.open;
      trigger.setAttribute('aria-expanded', 'false');
      if (document.documentElement.dataset.sidebar === 'collapsed' && panel.style) {
        panel.style.transition = 'none';
        void panel.offsetWidth;
        panel.style.transition = '';
      }
      if (restoreFocus) trigger.focus?.();
    }
  }

  function applySidebar(value) {
    const state = states.has(value) ? value : 'expanded';
    const collapsed = state === 'collapsed';
    if (!collapsed) setSettingsMenuOpen(false);
    document.documentElement.dataset.sidebar = state;
    const button = document.querySelector('#sidebar-toggle');
    if (button) {
      const ariaKey = collapsed ? 'sidebarExpand' : 'sidebarCollapse';
      const ariaFallback = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
      const labelKey = collapsed ? 'sidebarExpandTitle' : 'sidebarCollapse';
      const labelFallback = collapsed ? 'Expand sidebar (Cmd/Ctrl + B)' : 'Collapse sidebar';
      button.setAttribute('aria-expanded', String(!collapsed));
      button.dataset.i18nAriaLabel = ariaKey;
      button.setAttribute('aria-label', message(ariaKey, ariaFallback));
      if (collapsed) {
        clearTitle(button);
      } else {
        button.dataset.i18nTitle = 'sidebarCollapseTitle';
        button.title = message('sidebarCollapseTitle', 'Collapse sidebar (Cmd/Ctrl + B)');
      }
      const label = button.querySelector('.sidebar-toggle-label');
      if (label) {
        label.dataset.i18n = labelKey;
        label.textContent = message(labelKey, labelFallback);
      }
    }
    const autoFormat = document.querySelector('#auto-format-pages');
    if (autoFormat) {
      if (collapsed) {
        clearTitle(autoFormat);
      } else {
        autoFormat.dataset.i18nTitle = 'autoFormatPagesTitle';
        autoFormat.title = message('autoFormatPagesTitle', 'Automatically format JSON responses on visited pages');
      }
    }
    const settingsPanel = document.querySelector('#settings-panel');
    settingsPanel?.setAttribute('role', collapsed ? 'dialog' : 'group');
    return state;
  }

  applySidebar(savedState);

  function toggleSidebar() {
    closeThemeMenu();
    setSettingsMenuOpen(false);
    const next = document.documentElement.dataset.sidebar === 'collapsed' ? 'expanded' : 'collapsed';
    const state = applySidebar(next);
    try {
      storage?.setItem(storageKey, state);
    } catch {
      // Keep the current page usable even if saving the preference is blocked.
    }
  }

  // Page modules render the shared navigation before DOMContentLoaded.
  document.addEventListener('DOMContentLoaded', () => {
    applySidebar(document.documentElement.dataset.sidebar);
    const button = document.querySelector('#sidebar-toggle');
    button?.addEventListener('click', toggleSidebar);
    const settingsTrigger = document.querySelector('#settings-trigger');
    settingsTrigger?.addEventListener('click', () => {
      if (document.documentElement.dataset.sidebar !== 'collapsed') return;
      setSettingsMenuOpen(!isSettingsMenuOpen());
    });
    document.addEventListener('click', (event) => {
      if (isSettingsMenuOpen() && !event.target?.closest?.('.sidebar-settings')) {
        setSettingsMenuOpen(false);
      }
    });
    document.addEventListener('focusin', (event) => {
      if (isSettingsMenuOpen() && !event.target?.closest?.('.sidebar-settings')) {
        setSettingsMenuOpen(false);
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isSettingsMenuOpen()) {
        event.preventDefault();
        setSettingsMenuOpen(false, true);
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey) return;
      if (!((event.metaKey || event.ctrlKey) && !(event.metaKey && event.ctrlKey))) return;
      if (event.key?.toLowerCase() !== 'b') return;
      if (window.matchMedia?.('(max-width: 780px)')?.matches) return;
      event.preventDefault();
      toggleSidebar();
    });
  }, { once: true });

  window.addEventListener('storage', (event) => {
    if (event.storageArea !== storage) return;
    if (event.key === storageKey || event.key === null) applySidebar(event.newValue);
  });
})();
