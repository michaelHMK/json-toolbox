import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  initAutoFormatSettings,
  AUTO_FORMAT_ORIGINS,
  PLAIN_TEXT_STORAGE_KEY,
  AUTO_FORMAT_CACHE_KEY,
} from '../src/shared/auto-format-settings.js';
import { Element } from './helpers/page-dom.js';

const source = readFileSync(new URL('../src/shared/sidebar.js', import.meta.url), 'utf8');
const key = 'json-toolbox.sidebar';

function openPage({ values = new Map(), blocked = '', mobile = false, messages = null } = {}) {
  const documentEvents = {};
  const windowEvents = {};
  const sidebarEvents = {};
  const bodyEvents = {};
  const toggleEvents = {};
  const settingsTriggerEvents = {};
  const mediaListeners = [];
  const label = { dataset: {}, textContent: 'Collapse sidebar' };
  let focused = null;
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  let isMobileViewport = mobile;

  const setTimeoutStub = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + delay });
    return id;
  };
  const clearTimeoutStub = (id) => { timers.delete(id); };
  const advance = (ms) => {
    now += ms;
    while (true) {
      let earliestId = null;
      let earliest = null;
      for (const [id, entry] of timers) {
        if (entry.at <= now && (!earliest || entry.at < earliest.at)) {
          earliestId = id;
          earliest = entry;
        }
      }
      if (earliestId === null) break;
      timers.delete(earliestId);
      earliest.fn();
    }
  };

  const sidebar = {
    addEventListener(name, handler) { sidebarEvents[name] = handler; },
  };
  const sidebarBody = {
    addEventListener(name, handler) { bodyEvents[name] = handler; },
  };
  const button = {
    dataset: {},
    title: 'Collapse sidebar (Cmd/Ctrl + B)',
    attributes: { 'aria-expanded': 'true' },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'title') this.title = '';
    },
    addEventListener(name, handler) { toggleEvents[name] = handler; },
    querySelector: (selector) => (selector === '.sidebar-toggle-label' ? label : null),
    click() { toggleEvents.click?.({ target: this }); },
    focus() { focused = this; },
  };
  const menu = { hidden: true };
  const trigger = {
    attributes: { 'aria-expanded': 'false' },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
  };
  const settingsTrigger = {
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(name, handler) { settingsTriggerEvents[name] = handler; },
    click() { settingsTriggerEvents.click?.({ target: this }); },
    focus() { focused = this; },
  };
  const autoFormat = {
    dataset: { i18nTitle: 'autoFormatPagesTitle' },
    title: 'Automatically format JSON responses on visited pages',
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'title') this.title = '';
    },
    closest: (selector) => (selector === '.sidebar-body' || selector === '#sidebar' ? {} : null),
    focus() { focused = this; },
  };
  const controls = {
    '#sidebar': sidebar,
    '.sidebar-body': sidebarBody,
    '#sidebar-toggle': button,
    '#theme-switch': menu,
    '#theme-trigger': trigger,
    '#settings-trigger': settingsTrigger,
    '#auto-format-pages': autoFormat,
  };
  const storage = {
    getItem(name) {
      if (blocked === 'read') throw new Error('Storage read blocked');
      return values.get(name) ?? null;
    },
    setItem(name, value) {
      if (blocked === 'write') throw new Error('Storage write blocked');
      values.set(name, value);
    },
  };
  const document = {
    documentElement: { dataset: {} },
    get activeElement() { return focused; },
    querySelector: (selector) => controls[selector] ?? null,
    addEventListener: (name, handler) => { documentEvents[name] = handler; },
  };
  const window = {
    get localStorage() {
      if (blocked === 'access') throw new Error('Storage unavailable');
      return storage;
    },
    matchMedia: (query) => ({
      get matches() { return isMobileViewport && query === '(max-width: 780px)'; },
      addEventListener(name, handler) {
        if (name === 'change' && query === '(max-width: 780px)') mediaListeners.push(handler);
      },
    }),
    addEventListener: (name, handler) => { windowEvents[name] = handler; },
  };
  const context = { document, window, setTimeout: setTimeoutStub, clearTimeout: clearTimeoutStub };
  if (messages) {
    context.chrome = { i18n: { getMessage: (name) => messages[name] || '' } };
  }
  vm.runInNewContext(source, context);
  const startupState = document.documentElement.dataset.sidebar;
  documentEvents.DOMContentLoaded();
  return {
    startupState,
    advance,
    get state() { return document.documentElement.dataset.sidebar; },
    get peeking() { return document.documentElement.dataset.sidebarPeek === 'true'; },
    get expanded() { return button.getAttribute('aria-expanded'); },
    get ariaLabel() { return button.getAttribute('aria-label'); },
    get ariaLabelKey() { return button.dataset.i18nAriaLabel; },
    get label() { return label.textContent; },
    get labelKey() { return label.dataset.i18n; },
    get title() { return button.title; },
    get titleKey() { return button.dataset.i18nTitle; },
    get autoFormatTitle() { return autoFormat.title; },
    get autoFormatTitleKey() { return autoFormat.dataset.i18nTitle; },
    get menuHidden() { return menu.hidden; },
    get themeExpanded() { return trigger.getAttribute('aria-expanded'); },
    get focused() { return focused; },
    button,
    settingsTrigger,
    autoFormat,
    openThemeMenu() {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    },
    closeThemeMenu() {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    },
    clickToggle: () => button.click(),
    clickSettings: () => settingsTrigger.click(),
    enterSidebar: (pointerType = 'mouse') => sidebarEvents.pointerenter?.({ pointerType }),
    leaveSidebar: (pointerType = 'mouse') => sidebarEvents.pointerleave?.({ pointerType }),
    enterBody: (pointerType = 'mouse') => bodyEvents.pointerenter?.({ pointerType }),
    leaveBody: (pointerType = 'mouse') => bodyEvents.pointerleave?.({ pointerType }),
    clickDocument: (insideSidebar = false) => {
      documentEvents.click?.({ target: { closest: (sel) => (insideSidebar && sel === '#sidebar' ? {} : null) } });
    },
    focusDocument: ({ inBody = false, focusVisible = false, target = null } = {}) => {
      const el = target || {
        closest: (sel) => (inBody && (sel === '.sidebar-body' || sel === '#sidebar') ? {} : null),
        matches: (sel) => focusVisible && sel === ':focus-visible',
      };
      focused = el;
      documentEvents.focusin?.({ target: el });
    },
    blurWindow: () => windowEvents.blur?.(),
    setMobile(nextMobile) {
      isMobileViewport = nextMobile;
      for (const listener of mediaListeners) listener({ matches: nextMobile });
    },
    keydown: (event) => {
      let prevented = false;
      documentEvents.keydown?.({
        defaultPrevented: false,
        isComposing: false,
        repeat: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        ...event,
        preventDefault() { prevented = true; },
      });
      return prevented;
    },
    storageEvent: (event) => windowEvents.storage({ storageArea: storage, ...event }),
    values,
  };
}

test('new users and invalid preferences start expanded without writing storage', () => {
  for (const saved of [undefined, '', 'hidden', 'rail']) {
    const values = new Map(saved === undefined ? [] : [[key, saved]]);
    const before = [...values];
    const page = openPage({ values });
    assert.equal(page.startupState, 'expanded');
    assert.equal(page.state, 'expanded');
    assert.equal(page.peeking, false);
    assert.equal(page.expanded, 'true');
    assert.equal(page.ariaLabelKey, 'sidebarCollapse');
    assert.equal(page.labelKey, 'sidebarCollapse');
    assert.equal(page.titleKey, 'sidebarCollapseTitle');
    assert.equal(page.autoFormatTitleKey, 'autoFormatPagesTitle');
    assert.deepEqual([...values], before);
  }
});

test('toggling sidebar persists collapsed/expanded state across pages without disturbing other keys', () => {
  const values = new Map([['unrelated', 'keep']]);
  const page = openPage({ values });

  page.clickToggle();
  assert.equal(page.state, 'collapsed');
  assert.equal(page.peeking, false);
  assert.equal(page.expanded, 'false');
  assert.equal(page.ariaLabel, 'Expand sidebar');
  assert.equal(page.ariaLabelKey, 'sidebarExpand');
  assert.equal(page.label, 'Expand sidebar (Cmd/Ctrl + B)');
  assert.equal(page.labelKey, 'sidebarExpandTitle');
  assert.equal(page.title, '');
  assert.equal(page.titleKey, undefined);
  assert.equal(page.autoFormatTitle, '');
  assert.equal(page.autoFormatTitleKey, undefined);
  assert.equal(values.get(key), 'collapsed');
  assert.deepEqual([...values.keys()], ['unrelated', key]);

  const nextPage = openPage({ values });
  assert.equal(nextPage.startupState, 'collapsed');
  assert.equal(nextPage.peeking, false);
  assert.equal(nextPage.expanded, 'false');
  assert.equal(nextPage.label, 'Expand sidebar (Cmd/Ctrl + B)');
  assert.equal(nextPage.title, '');

  nextPage.clickToggle();
  assert.equal(nextPage.state, 'expanded');
  assert.equal(nextPage.peeking, false);
  assert.equal(nextPage.expanded, 'true');
  assert.equal(nextPage.label, 'Collapse sidebar');
  assert.equal(nextPage.title, 'Collapse sidebar (Cmd/Ctrl + B)');
  assert.equal(nextPage.autoFormatTitle, 'Automatically format JSON responses on visited pages');
  assert.equal(values.get(key), 'expanded');
});

test('Cmd/Ctrl + B toggles on desktop, ignores modifiers/repeat/composing and mobile viewports', () => {
  const page = openPage();
  assert.equal(page.keydown({ ctrlKey: true, key: 'b' }), true);
  assert.equal(page.state, 'collapsed');
  assert.equal(page.keydown({ metaKey: true, key: 'B' }), true);
  assert.equal(page.state, 'expanded');

  for (const ignored of [
    { ctrlKey: true, altKey: true, key: 'b' },
    { ctrlKey: true, shiftKey: true, key: 'b' },
    { ctrlKey: true, metaKey: true, key: 'b' },
    { ctrlKey: true, repeat: true, key: 'b' },
    { ctrlKey: true, isComposing: true, key: 'b' },
    { ctrlKey: true, defaultPrevented: true, key: 'b' },
    { key: 'b' },
  ]) {
    assert.equal(page.keydown(ignored), false);
    assert.equal(page.state, 'expanded');
  }

  const mobilePage = openPage({ mobile: true });
  assert.equal(mobilePage.keydown({ ctrlKey: true, key: 'b' }), false);
  assert.equal(mobilePage.state, 'expanded');
});

test('collapsed sidebar hover-peeks from body only, respects intent delays and stays collapsed on toggle header', () => {
  const page = openPage();

  // Hovering body while expanded never sets peek.
  page.enterBody();
  page.advance(200);
  assert.equal(page.peeking, false);
  page.leaveBody();
  page.leaveSidebar();

  // Collapsing while pointer is on the toggle header does not trigger hover-peek.
  page.enterSidebar();
  page.clickToggle();
  assert.equal(page.state, 'collapsed');
  page.advance(200);
  assert.equal(page.peeking, false);

  // Brief pass-through over body shorter than open delay cancels peek.
  page.enterBody();
  page.advance(40);
  assert.equal(page.peeking, false);
  page.leaveBody();
  page.advance(100);
  assert.equal(page.peeking, false);

  // Dwelling in body opens floating peek while persistent state stays collapsed.
  page.enterBody();
  page.advance(80);
  assert.equal(page.state, 'collapsed');
  assert.equal(page.peeking, true);

  // Moving up into header inside sidebar keeps peek open so brand or toggle can be clicked cleanly.
  page.leaveBody();
  page.advance(200);
  assert.equal(page.peeking, true);

  // Moving out of sidebar closes peek after close delay; re-entering cancels close.
  page.leaveSidebar();
  page.advance(50);
  assert.equal(page.peeking, true);
  page.enterSidebar();
  page.advance(200);
  assert.equal(page.peeking, true);

  page.leaveSidebar();
  page.advance(110);
  assert.equal(page.peeking, false);

  // Clicking toggle while peeking pins sidebar expanded and clears peek; clicking again stays collapsed.
  page.enterBody();
  page.advance(80);
  assert.equal(page.peeking, true);
  page.leaveBody();
  page.clickToggle();
  assert.equal(page.state, 'expanded');
  assert.equal(page.peeking, false);
  page.clickToggle();
  assert.equal(page.state, 'collapsed');
  page.advance(200);
  assert.equal(page.peeking, false);
});

test('hover-peek coordinates with theme menu, keyboard focus, touch, Escape, blur and mobile viewport', () => {
  const page = openPage({ values: new Map([[key, 'collapsed']]) });

  // Open theme menu keeps peek open even after pointer leaves; dismissing outside closes peek.
  page.enterBody();
  page.advance(80);
  assert.equal(page.peeking, true);
  page.openThemeMenu();
  page.leaveBody();
  page.leaveSidebar();
  page.advance(200);
  assert.equal(page.peeking, true);
  // Escape already handled by theme menu (defaultPrevented) does not simultaneously close peek.
  assert.equal(page.keydown({ key: 'Escape', defaultPrevented: true }), false);
  assert.equal(page.peeking, true);
  page.closeThemeMenu();
  page.clickDocument(false);
  assert.equal(page.peeking, false);

  // Toggling sidebar closes any open theme menu and clears peek.
  page.enterBody();
  page.advance(80);
  page.openThemeMenu();
  page.clickToggle();
  assert.equal(page.state, 'expanded');
  assert.equal(page.peeking, false);
  assert.equal(page.menuHidden, true);
  assert.equal(page.themeExpanded, 'false');
  page.clickToggle();
  page.leaveBody();
  page.leaveSidebar();

  // Mouse-driven focus (not focus-visible) does not pin peek open; keyboard focus-visible does.
  page.focusDocument({ inBody: true, focusVisible: false });
  assert.equal(page.peeking, false);
  page.focusDocument({ inBody: true, focusVisible: true });
  assert.equal(page.peeking, true);
  // Escape closes peek and returns focus to sidebar toggle when activeElement was in body.
  assert.equal(page.keydown({ key: 'Escape' }), true);
  assert.equal(page.peeking, false);
  assert.equal(page.focused, page.button);

  // Focusing outside sidebar closes keyboard-triggered peek.
  page.focusDocument({ inBody: true, focusVisible: true });
  assert.equal(page.peeking, true);
  page.focusDocument({ inBody: false, focusVisible: true });
  assert.equal(page.peeking, false);

  // Touch pointerenter is ignored; tapping collapsed settings trigger opens sticky peek and focuses switch.
  page.enterBody('touch');
  page.advance(200);
  assert.equal(page.peeking, false);
  page.clickSettings();
  assert.equal(page.peeking, true);
  assert.equal(page.focused, page.autoFormat);
  page.clickDocument(false);
  assert.equal(page.peeking, false);

  // Window blur and switching to mobile viewport clear active peek; mobile ignores hover-peek.
  page.enterBody();
  page.advance(80);
  assert.equal(page.peeking, true);
  page.blurWindow();
  assert.equal(page.peeking, false);

  page.enterBody();
  page.advance(80);
  assert.equal(page.peeking, true);
  page.setMobile(true);
  assert.equal(page.peeking, false);
  page.enterBody();
  page.advance(200);
  assert.equal(page.peeking, false);
});

test('open pages follow sidebar changes and removals in local storage only', () => {
  const page = openPage({ values: new Map([[key, 'expanded']]) });
  page.storageEvent({ key, newValue: 'collapsed' });
  assert.equal(page.state, 'collapsed');
  assert.equal(page.expanded, 'false');
  page.enterBody();
  page.advance(80);
  assert.equal(page.peeking, true);
  page.storageEvent({ key: 'unrelated', newValue: 'expanded' });
  page.storageEvent({ key, newValue: 'expanded', storageArea: {} });
  assert.equal(page.state, 'collapsed');
  assert.equal(page.peeking, true);
  for (const event of [{ key, newValue: null }, { key, newValue: 'invalid' }, { key: null, newValue: null }]) {
    page.storageEvent({ key, newValue: 'collapsed' });
    page.enterBody();
    page.advance(80);
    assert.equal(page.state, 'collapsed');
    assert.equal(page.peeking, true);
    page.storageEvent(event);
    assert.equal(page.state, 'expanded');
    assert.equal(page.peeking, false);
    assert.equal(page.expanded, 'true');
  }
});

test('blocked storage does not break initial rendering or manual toggling', () => {
  for (const blocked of ['access', 'read', 'write']) {
    const page = openPage({ blocked });
    assert.equal(page.startupState, 'expanded');
    page.clickToggle();
    assert.equal(page.state, 'collapsed');
    assert.equal(page.expanded, 'false');
    page.clickToggle();
    assert.equal(page.state, 'expanded');
  }
});

test('extension i18n messages update toggle label, aria-label and title on state changes', () => {
  const messages = {
    sidebarCollapse: '收起侧边栏',
    sidebarExpand: '展开侧边栏',
    sidebarCollapseTitle: '收起侧边栏（Cmd/Ctrl + B）',
    sidebarExpandTitle: '展开侧边栏（Cmd/Ctrl + B）',
    autoFormatPagesTitle: '打开网页返回的 JSON 时自动展示树形视图',
  };
  const page = openPage({ messages });
  assert.equal(page.ariaLabel, messages.sidebarCollapse);
  assert.equal(page.label, messages.sidebarCollapse);
  assert.equal(page.title, messages.sidebarCollapseTitle);
  assert.equal(page.autoFormatTitle, messages.autoFormatPagesTitle);
  page.clickToggle();
  assert.equal(page.ariaLabel, messages.sidebarExpand);
  assert.equal(page.label, messages.sidebarExpandTitle);
  assert.equal(page.title, '');
  assert.equal(page.autoFormatTitle, '');
  page.clickToggle();
  assert.equal(page.title, messages.sidebarCollapseTitle);
  assert.equal(page.autoFormatTitle, messages.autoFormatPagesTitle);
});

function setupSettings({
  granted = [],
  requestResult = true,
  plainText = false,
  fileAllowed = true,
  withPermissions = true,
  storageValues = null,
  storageBlocked = '',
  deferPermissions = false,
} = {}) {
  const settingsSection = new Element('div');
  settingsSection.className = 'sidebar-settings';
  const autoToggle = new Element('button');
  const plainToggle = new Element('button');
  const subEl = new Element('div');
  const fileHintEl = new Element('p');
  autoToggle.setAttribute('aria-checked', 'false');
  plainToggle.setAttribute('aria-checked', 'false');
  subEl.hidden = true;
  fileHintEl.hidden = true;
  settingsSection.append(autoToggle, subEl);
  subEl.append(plainToggle, fileHintEl);

  const syncingSnapshots = [];
  const origSetAttr = autoToggle.setAttribute.bind(autoToggle);
  autoToggle.setAttribute = (name, value) => {
    if (name === 'aria-checked') syncingSnapshots.push(settingsSection.dataset.syncing ?? null);
    origSetAttr(name, value);
  };
  let flushes = 0;
  Object.defineProperty(settingsSection, 'offsetWidth', {
    get() {
      flushes += 1;
      return 200;
    },
  });

  const elements = {
    'auto-format-pages': autoToggle,
    'auto-format-plain-text': plainToggle,
    'auto-format-sub': subEl,
    'file-access-hint': fileHintEl,
  };
  const grantedOrigins = new Set(granted === true ? AUTO_FORMAT_ORIGINS : (granted || []));
  let storedPlain = plainText;
  const unregistered = [];
  const runtimeMessages = [];
  const listeners = { permAdded: [], permRemoved: [], storageChanged: [] };
  const pendingPermissions = [];
  let deferring = deferPermissions;

  const prevDoc = globalThis.document;
  const prevChrome = globalThis.chrome;
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.document = { getElementById: (id) => elements[id] || null };
  if (storageValues || storageBlocked) {
    const map = storageValues || new Map();
    const localStorage = {
      getItem(name) {
        if (storageBlocked === 'read') throw new Error('Storage read blocked');
        return map.has(name) ? map.get(name) : null;
      },
      setItem(name, value) {
        if (storageBlocked === 'write') throw new Error('Storage write blocked');
        map.set(name, String(value));
      },
      removeItem(name) {
        if (storageBlocked === 'write') throw new Error('Storage remove blocked');
        map.delete(name);
      },
    };
    globalThis.window = {
      get localStorage() {
        if (storageBlocked === 'access') throw new Error('Storage unavailable');
        return localStorage;
      },
    };
  }
  globalThis.chrome = withPermissions ? {
    permissions: {
      getAll() {
        if (deferring) {
          return new Promise((resolve) => {
            pendingPermissions.push(() => resolve({ origins: [...grantedOrigins] }));
          });
        }
        return Promise.resolve({ origins: [...grantedOrigins] });
      },
      async contains({ origins }) {
        return origins.every((o) => grantedOrigins.has(o));
      },
      async request({ origins }) {
        if (!fileAllowed && origins.includes('file:///*')) {
          throw new Error("Extension must have file access enabled to request 'file:///*'.");
        }
        if (requestResult) origins.forEach((origin) => grantedOrigins.add(origin));
        return requestResult;
      },
      async remove({ origins }) {
        origins.forEach((o) => grantedOrigins.delete(o));
        return true;
      },
      onAdded: { addListener: (fn) => listeners.permAdded.push(fn) },
      onRemoved: { addListener: (fn) => listeners.permRemoved.push(fn) },
    },
    runtime: {
      async sendMessage(msg) {
        runtimeMessages.push(msg);
        return { ok: true };
      },
    },
    storage: {
      local: {
        async get(key) { return { [key]: storedPlain }; },
        async set(obj) { storedPlain = obj[PLAIN_TEXT_STORAGE_KEY]; },
      },
      onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) },
    },
    scripting: {
      async unregisterContentScripts({ ids }) { unregistered.push(...ids); },
    },
    extension: {
      isAllowedFileSchemeAccess(cb) { cb(fileAllowed); },
    },
  } : undefined;

  const controller = initAutoFormatSettings();
  return {
    settingsSection,
    autoToggle,
    plainToggle,
    subEl,
    fileHintEl,
    unregistered,
    runtimeMessages,
    syncingSnapshots,
    get flushes() { return flushes; },
    flushPermissions() {
      deferring = false;
      while (pendingPermissions.length) pendingPermissions.shift()();
    },
    getGranted: () => [...grantedOrigins],
    listeners,
    controller,
    restore() {
      globalThis.document = prevDoc;
      globalThis.chrome = prevChrome;
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else delete globalThis.window;
    },
  };
}

test('auto-format settings reflect permissions, handle denied requests and partial grants cleanly', async () => {
  const denied = setupSettings({ granted: false, requestResult: false });
  try {
    await new Promise(setImmediate);
    assert.equal(denied.autoToggle.getAttribute('aria-checked'), 'false');
    assert.equal(denied.subEl.hidden, true);

    denied.autoToggle.click();
    await new Promise(setImmediate);
    assert.equal(denied.autoToggle.getAttribute('aria-checked'), 'false');
    assert.equal(denied.subEl.hidden, true);
  } finally {
    denied.restore();
  }

  for (const [fileAllowed, expectedOrigins] of [
    [false, ['http://*/*', 'https://*/*']],
    [true, ['http://*/*', 'https://*/*', 'file:///*']],
  ]) {
    const allowed = setupSettings({ fileAllowed });
    try {
      await new Promise(setImmediate);
      allowed.autoToggle.click();
      await new Promise(setImmediate);
      assert.equal(allowed.autoToggle.getAttribute('aria-checked'), 'true');
      assert.deepEqual(allowed.getGranted(), expectedOrigins);
      assert.equal(allowed.subEl.hidden, false);
      assert.equal(allowed.fileHintEl.hidden, fileAllowed);
      assert.deepEqual(allowed.runtimeMessages, [{ type: 'SYNC_AUTO_FORMAT' }]);

      allowed.plainToggle.click();
      await new Promise(setImmediate);
      assert.equal(allowed.plainToggle.getAttribute('aria-checked'), 'true');

      allowed.autoToggle.click();
      await new Promise(setImmediate);
      assert.equal(allowed.autoToggle.getAttribute('aria-checked'), 'false');
      assert.deepEqual(allowed.getGranted(), []);
      assert.equal(allowed.subEl.hidden, true);
      assert.deepEqual(allowed.unregistered, ['json-toolbox-auto-format']);
      assert.deepEqual(allowed.runtimeMessages, [{ type: 'SYNC_AUTO_FORMAT' }, { type: 'SYNC_AUTO_FORMAT' }]);
    } finally {
      allowed.restore();
    }
  }

  const partial = setupSettings({ granted: ['https://*/*'], fileAllowed: false });
  try {
    await new Promise(setImmediate);
    assert.equal(partial.autoToggle.getAttribute('aria-checked'), 'true');
    assert.equal(partial.subEl.hidden, false);
    assert.equal(partial.fileHintEl.hidden, false);

    partial.autoToggle.click();
    await new Promise(setImmediate);
    assert.equal(partial.autoToggle.getAttribute('aria-checked'), 'false');
    assert.deepEqual(partial.getGranted(), []);
    assert.deepEqual(partial.unregistered, ['json-toolbox-auto-format']);
  } finally {
    partial.restore();
  }
});

test('auto-format switch hydrates synchronously from cache across page loads without flicker', async () => {
  const storageValues = new Map();

  // Default disabled state must not write cache.
  const first = setupSettings({ granted: false, fileAllowed: false, storageValues });
  try {
    await new Promise(setImmediate);
    assert.equal(storageValues.has(AUTO_FORMAT_CACHE_KEY), false);

    // Turning on auto-format and text/plain persists UI cache for subsequent pages.
    first.autoToggle.click();
    await new Promise(setImmediate);
    first.plainToggle.click();
    await new Promise(setImmediate);
    assert.deepEqual(JSON.parse(storageValues.get(AUTO_FORMAT_CACHE_KEY)), {
      enabled: true,
      plainText: true,
      fileHint: true,
    });
    // User clicks must keep CSS switch transitions active (never mark container syncing).
    assert.ok(first.syncingSnapshots.every((value) => value === null));
  } finally {
    first.restore();
  }

  // Navigating to another page renders cached ON state synchronously before async Chrome APIs resolve.
  const next = setupSettings({
    granted: ['http://*/*', 'https://*/*'],
    plainText: true,
    fileAllowed: false,
    storageValues,
    deferPermissions: true,
  });
  try {
    assert.equal(next.autoToggle.getAttribute('aria-checked'), 'true');
    assert.equal(next.plainToggle.getAttribute('aria-checked'), 'true');
    assert.equal(next.subEl.hidden, false);
    assert.equal(next.fileHintEl.hidden, false);
    assert.equal(next.flushes, 0);

    // Resolving authoritative permissions with identical state performs no redundant DOM mutation or reflow.
    const mutationsBefore = next.syncingSnapshots.length;
    next.flushPermissions();
    await new Promise(setImmediate);
    assert.equal(next.syncingSnapshots.length, mutationsBefore);
    assert.equal(next.flushes, 0);
    assert.equal(next.autoToggle.disabled, false);

    // Disabling clears cache once plainText is also off so subsequent pages start OFF cleanly.
    next.plainToggle.click();
    await new Promise(setImmediate);
    next.autoToggle.click();
    await new Promise(setImmediate);
    assert.equal(storageValues.has(AUTO_FORMAT_CACHE_KEY), false);
  } finally {
    next.restore();
  }

  // Non-extension preview pages without chrome.permissions ignore any cached value.
  storageValues.set(AUTO_FORMAT_CACHE_KEY, JSON.stringify({ enabled: true, plainText: true, fileHint: true }));
  const preview = setupSettings({ withPermissions: false, storageValues });
  try {
    assert.equal(preview.autoToggle.getAttribute('aria-checked'), 'false');
    assert.equal(preview.subEl.hidden, true);
    assert.equal(preview.fileHintEl.hidden, true);
  } finally {
    preview.restore();
  }
});

test('cold, stale, corrupt or blocked cache reconciles initial state without playing switch transitions', async () => {
  // Cold cache (permissions already granted, no localStorage entry yet).
  const coldStorage = new Map();
  const cold = setupSettings({
    granted: ['http://*/*', 'https://*/*'],
    plainText: true,
    fileAllowed: false,
    storageValues: coldStorage,
    deferPermissions: true,
  });
  try {
    assert.equal(cold.autoToggle.getAttribute('aria-checked'), 'false');
    cold.flushPermissions();
    await new Promise(setImmediate);
    assert.equal(cold.autoToggle.getAttribute('aria-checked'), 'true');
    assert.equal(cold.plainToggle.getAttribute('aria-checked'), 'true');
    assert.equal(cold.subEl.hidden, false);
    assert.equal(cold.fileHintEl.hidden, false);
    assert.deepEqual(cold.syncingSnapshots, ['true']);
    assert.equal(cold.flushes, 1);
    assert.equal(cold.settingsSection.dataset.syncing, undefined);
    assert.deepEqual(JSON.parse(coldStorage.get(AUTO_FORMAT_CACHE_KEY)), {
      enabled: true,
      plainText: true,
      fileHint: true,
    });
  } finally {
    cold.restore();
  }

  // Stale cache (permissions revoked externally in chrome://extensions).
  const staleStorage = new Map([[
    AUTO_FORMAT_CACHE_KEY,
    JSON.stringify({ enabled: true, plainText: true, fileHint: true }),
  ]]);
  const stale = setupSettings({
    granted: false,
    plainText: false,
    storageValues: staleStorage,
    deferPermissions: true,
  });
  try {
    assert.equal(stale.autoToggle.getAttribute('aria-checked'), 'true');
    stale.syncingSnapshots.length = 0;
    stale.flushPermissions();
    await new Promise(setImmediate);
    assert.equal(stale.autoToggle.getAttribute('aria-checked'), 'false');
    assert.equal(stale.subEl.hidden, true);
    assert.equal(stale.fileHintEl.hidden, true);
    assert.deepEqual(stale.syncingSnapshots, ['true']);
    assert.equal(stale.flushes, 1);
    assert.equal(stale.settingsSection.dataset.syncing, undefined);
    assert.equal(staleStorage.has(AUTO_FORMAT_CACHE_KEY), false);
  } finally {
    stale.restore();
  }

  // Corrupt or blocked localStorage must never prevent hydration or toggling.
  for (const options of [
    { storageValues: new Map([[AUTO_FORMAT_CACHE_KEY, '{invalid']]) },
    { storageBlocked: 'access' },
    { storageBlocked: 'read' },
    { storageBlocked: 'write' },
  ]) {
    const resilient = setupSettings({ granted: ['https://*/*'], fileAllowed: false, ...options });
    try {
      await new Promise(setImmediate);
      assert.equal(resilient.autoToggle.getAttribute('aria-checked'), 'true');
      assert.equal(resilient.subEl.hidden, false);
      assert.equal(resilient.settingsSection.dataset.syncing, undefined);
    } finally {
      resilient.restore();
    }
  }
});
