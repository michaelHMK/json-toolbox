// Loaded synchronously before CSS so a saved sidebar state is applied before first paint.
(() => {
  const storageKey = 'json-toolbox.sidebar';
  const states = new Set(['expanded', 'collapsed']);
  const PEEK_OPEN_DELAY = 80;
  const PEEK_CLOSE_DELAY = 110;
  let storage;
  let savedState;
  try {
    storage = window.localStorage;
    savedState = storage.getItem(storageKey);
  } catch {
    // Restricted storage must not prevent toggling the sidebar.
  }

  let pointerInSidebar = false;
  let pointerInBody = false;
  let focusInBody = false;
  let peekSticky = false;
  let recentKeyboardNav = false;
  let openTimer = null;
  let closeTimer = null;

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

  function isCollapsed() {
    return document.documentElement.dataset.sidebar === 'collapsed';
  }

  function isPeeking() {
    return document.documentElement.dataset.sidebarPeek === 'true';
  }

  function isMobile() {
    return Boolean(window.matchMedia?.('(max-width: 780px)')?.matches);
  }

  function isThemeMenuOpen() {
    const menu = document.querySelector('#theme-switch');
    return Boolean(menu && !menu.hidden);
  }

  function closeThemeMenu() {
    const menu = document.querySelector('#theme-switch');
    const trigger = document.querySelector('#theme-trigger');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      trigger?.setAttribute('aria-expanded', 'false');
    }
  }

  function clearOpenTimer() {
    if (openTimer !== null) {
      clearTimeout(openTimer);
      openTimer = null;
    }
  }

  function clearCloseTimer() {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function clearTimers() {
    clearOpenTimer();
    clearCloseTimer();
  }

  function shouldKeepPeekOpen() {
    return pointerInSidebar || focusInBody || isThemeMenuOpen() || peekSticky;
  }

  function setPeek(open) {
    clearTimers();
    const active = Boolean(open && isCollapsed() && !isMobile());
    if (active) {
      document.documentElement.dataset.sidebarPeek = 'true';
    } else {
      delete document.documentElement.dataset.sidebarPeek;
      peekSticky = false;
    }
  }

  function schedulePeekOpen() {
    clearCloseTimer();
    if (!isCollapsed() || isMobile() || isPeeking() || openTimer !== null) return;
    openTimer = setTimeout(() => {
      openTimer = null;
      if (isCollapsed() && !isMobile() && pointerInBody) setPeek(true);
    }, PEEK_OPEN_DELAY);
  }

  function schedulePeekClose() {
    clearOpenTimer();
    if (!isPeeking() || shouldKeepPeekOpen() || closeTimer !== null) return;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (!shouldKeepPeekOpen()) setPeek(false);
    }, PEEK_CLOSE_DELAY);
  }

  function isKeyboardFocus(target) {
    try {
      if (typeof target?.matches === 'function') return target.matches(':focus-visible');
    } catch {
      // Ignore unsupported :focus-visible in minimal DOM harnesses.
    }
    return recentKeyboardNav;
  }

  function applySidebar(value) {
    const state = states.has(value) ? value : 'expanded';
    const collapsed = state === 'collapsed';
    const changed = document.documentElement.dataset.sidebar !== state;
    if (!collapsed || changed) {
      focusInBody = false;
      setPeek(false);
    }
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
    return state;
  }

  applySidebar(savedState);

  function toggleSidebar() {
    closeThemeMenu();
    focusInBody = false;
    peekSticky = false;
    setPeek(false);
    const next = isCollapsed() ? 'expanded' : 'collapsed';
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
    const sidebar = document.querySelector('#sidebar');
    const sidebarBody = document.querySelector('.sidebar-body');
    const button = document.querySelector('#sidebar-toggle');
    const settingsTrigger = document.querySelector('#settings-trigger');

    button?.addEventListener('click', toggleSidebar);

    sidebar?.addEventListener('pointerenter', (event) => {
      if (event?.pointerType === 'touch') return;
      pointerInSidebar = true;
      clearCloseTimer();
    });
    sidebar?.addEventListener('pointerleave', (event) => {
      if (event?.pointerType === 'touch') return;
      pointerInSidebar = false;
      pointerInBody = false;
      clearOpenTimer();
      schedulePeekClose();
    });
    sidebarBody?.addEventListener('pointerenter', (event) => {
      if (event?.pointerType === 'touch') return;
      pointerInSidebar = true;
      pointerInBody = true;
      if (isCollapsed() && !isMobile()) schedulePeekOpen();
    });
    sidebarBody?.addEventListener('pointerleave', (event) => {
      if (event?.pointerType === 'touch') return;
      pointerInBody = false;
      clearOpenTimer();
    });

    settingsTrigger?.addEventListener('click', () => {
      if (!isCollapsed() || isMobile()) return;
      if (!pointerInSidebar) peekSticky = true;
      setPeek(true);
      document.querySelector('#auto-format-pages')?.focus?.();
    });

    document.addEventListener('pointerdown', () => {
      recentKeyboardNav = false;
    });

    document.addEventListener('click', (event) => {
      if (!isPeeking()) return;
      if (!event.target?.closest?.('#sidebar')) {
        peekSticky = false;
        focusInBody = false;
        if (!isThemeMenuOpen()) setPeek(false);
      } else if (!shouldKeepPeekOpen()) {
        setPeek(false);
      }
    });

    document.addEventListener('focusin', (event) => {
      const target = event.target;
      const inBody = Boolean(target?.closest?.('.sidebar-body'));
      if (inBody) {
        if (isKeyboardFocus(target)) {
          focusInBody = true;
          if (isCollapsed() && !isMobile()) setPeek(true);
        }
      } else {
        focusInBody = false;
        if (isPeeking() && !shouldKeepPeekOpen()) setPeek(false);
      }
    });

    document.addEventListener('keydown', (event) => {
      if (
        !event.ctrlKey && !event.metaKey && !event.altKey
        && (event.key === 'Tab' || event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End')
      ) {
        recentKeyboardNav = true;
      }
      if (event.key === 'Escape' && !event.defaultPrevented && isPeeking() && !isThemeMenuOpen()) {
        event.preventDefault();
        const wasInBody = Boolean(document.activeElement?.closest?.('.sidebar-body'));
        focusInBody = false;
        peekSticky = false;
        setPeek(false);
        if (wasInBody) button?.focus?.();
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey) return;
      if (!((event.metaKey || event.ctrlKey) && !(event.metaKey && event.ctrlKey))) return;
      if (event.key?.toLowerCase() !== 'b') return;
      if (isMobile()) return;
      event.preventDefault();
      toggleSidebar();
    });

    window.addEventListener('blur', () => {
      pointerInSidebar = false;
      pointerInBody = false;
      clearOpenTimer();
      if (isPeeking() && !isThemeMenuOpen() && !peekSticky) {
        focusInBody = false;
        setPeek(false);
      }
    });

    const mobileQuery = window.matchMedia?.('(max-width: 780px)');
    mobileQuery?.addEventListener?.('change', (event) => {
      if (event.matches) {
        focusInBody = false;
        peekSticky = false;
        setPeek(false);
      }
    });
  }, { once: true });

  window.addEventListener('storage', (event) => {
    if (event.storageArea !== storage) return;
    if (event.key === storageKey || event.key === null) applySidebar(event.newValue);
  });
})();
