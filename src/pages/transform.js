import { initializePage } from '../shared/page.js';
import { t } from '../shared/i18n.js';
import { hasNonWhitespace } from '../core/text-lines.js';
import { createTaskRunner } from '../shared/worker-client.js';
import { createSessionGuard } from '../shared/session-guard.js';
import { createFeedback, createBusyFeedback, taskErrorMessage } from '../shared/feedback.js';
import { YAML_MAX_INPUT_BYTES } from '../core/yaml-to-json.js';
import { createFileImport, MAX_FILE_SIZE } from '../shared/file-import.js';
import { createTextInput, LARGE_INPUT_THRESHOLD } from '../shared/text-input.js';
import { createVirtualTextView } from '../shared/virtual-text.js';

initializePage();

const JSON_IMPORT_OPTIONS = {
  extensions: ['.json'],
  maxSize: MAX_FILE_SIZE,
  typeErrorKey: 'errFileType',
  multipleErrorKey: 'errFileMultiple',
};

const YAML_IMPORT_OPTIONS = {
  extensions: ['.yaml', '.yml'],
  maxSize: YAML_MAX_INPUT_BYTES,
  typeErrorKey: 'errFileTypeYaml',
  multipleErrorKey: 'errFileMultipleYaml',
};

const MODE_CONFIG = {
  minify: {
    modes: null,
    opposite: null,
    buttonId: null,
    needsWhitespaceCheck: true,
    emptyErrorKey: 'errNeedInput',
    importOptions: JSON_IMPORT_OPTIONS,
  },
  escape: {
    modes: ['escape', 'unescape'],
    opposite: 'unescape',
    buttonId: 'mode-escape',
    needsWhitespaceCheck: false,
    emptyErrorKey: 'errNeedContent',
    desc: ['descEscape', 'Turn JSON or any text into content ready for a JSON string.'],
    runLabel: ['btnEscape', 'Escape'],
    runTitle: ['btnEscapeTitle', 'Turn JSON text into an escaped string'],
    placeholder: ['inputEscapePlaceholder', 'Paste text to escape… (Cmd/Ctrl + Enter)'],
    importTitle: ['btnImportFileTitle', 'Choose a local .json file, or drop one into the input pane'],
    dropHint: ['fileDropHint', 'Release to import a JSON file'],
    fileAccept: '.json',
    showIndent: false,
    importOptions: JSON_IMPORT_OPTIONS,
  },
  unescape: {
    modes: ['escape', 'unescape'],
    opposite: 'escape',
    buttonId: 'mode-unescape',
    needsWhitespaceCheck: false,
    emptyErrorKey: 'errNeedContent',
    desc: ['descUnescape', 'Restore escaped string content to its original text.'],
    runLabel: ['btnUnescape', 'Unescape'],
    runTitle: ['btnUnescapeTitle', 'Restore an escaped string to JSON text'],
    placeholder: ['inputUnescapePlaceholder', 'Paste escaped string content… (Cmd/Ctrl + Enter)'],
    importTitle: ['btnImportFileTitle', 'Choose a local .json file, or drop one into the input pane'],
    dropHint: ['fileDropHint', 'Release to import a JSON file'],
    fileAccept: '.json',
    showIndent: false,
    importOptions: JSON_IMPORT_OPTIONS,
  },
  toYaml: {
    modes: ['toYaml', 'fromYaml'],
    opposite: 'fromYaml',
    buttonId: 'mode-to-yaml',
    needsWhitespaceCheck: true,
    emptyErrorKey: 'errNeedInput',
    desc: ['descYaml', 'Convert JSON or JSONC/JSON5 into clean YAML 1.2 while preserving number precision.'],
    runLabel: ['btnToYaml', 'Convert'],
    runTitle: ['btnToYamlTitle', 'Convert JSON to YAML'],
    placeholder: ['inputYamlPlaceholder', 'Paste JSON or drop a .json file here… (Cmd/Ctrl + Enter)'],
    importTitle: ['btnImportFileTitle', 'Choose a local .json file, or drop one into the input pane'],
    dropHint: ['fileDropHint', 'Release to import a JSON file'],
    fileAccept: '.json',
    showIndent: false,
    importOptions: JSON_IMPORT_OPTIONS,
  },
  fromYaml: {
    modes: ['toYaml', 'fromYaml'],
    opposite: 'toYaml',
    buttonId: 'mode-from-yaml',
    needsWhitespaceCheck: true,
    emptyErrorKey: 'errNeedYamlInput',
    desc: ['descFromYaml', 'Convert YAML documents to formatted JSON while preserving number precision.'],
    runLabel: ['btnFromYaml', 'Convert'],
    runTitle: ['btnFromYamlTitle', 'Convert YAML to JSON'],
    placeholder: ['inputFromYamlPlaceholder', 'Paste YAML or drop a .yaml / .yml file here… (Cmd/Ctrl + Enter)'],
    importTitle: ['btnImportYamlTitle', 'Choose a local .yaml or .yml file, or drop one into the input pane'],
    dropHint: ['fileDropYamlHint', 'Release to import a YAML file'],
    fileAccept: '.yaml,.yml',
    showIndent: true,
    importOptions: YAML_IMPORT_OPTIONS,
  },
};

const inputEl = document.getElementById('input');
const inputEditorEl = document.getElementById('input-editor');
const outputEl = document.getElementById('output-text');
const statusEl = document.getElementById('status');
const busyEl = document.getElementById('busy');
const errorEl = document.getElementById('error');
const runBtn = document.getElementById('btn-run');
const importBtn = document.getElementById('btn-import');
const fileInputEl = document.getElementById('file-input');
const dropHintEl = document.getElementById('file-drop-hint');

const defaultAction = document.body.dataset.action;
const availableModes = MODE_CONFIG[defaultAction]?.modes || null;
let action = defaultAction;
if (availableModes && typeof location !== 'undefined' && location.search) {
  const requested = new URLSearchParams(location.search).get('mode');
  if (requested && availableModes.includes(requested)) {
    action = requested;
  }
}

const isYamlPage = Boolean(availableModes?.includes('fromYaml'));
const indentEl = isYamlPage ? document.getElementById('indent') : null;
const indentFieldEl = isYamlPage ? document.getElementById('indent-field') : null;
const descEl = availableModes ? document.getElementById('page-desc') : null;
const swapDirectionBtn = availableModes ? document.getElementById('btn-swap-direction') : null;
const modeButtons = new Map();
if (availableModes) {
  for (const mode of availableModes) {
    const buttonId = MODE_CONFIG[mode].buttonId;
    const button = buttonId ? document.getElementById(buttonId) : null;
    if (button) modeButtons.set(mode, button);
  }
}

let outputText = '';
let hasOutput = false;
const guard = createSessionGuard();

const runTask = createTaskRunner({
  serialize: true,
  onBusyChange: createBusyFeedback({
    busyEl, cancelEl: document.getElementById('btn-cancel'),
    onCancel: () => { guard.advance(); runTask.cancel(); setStatus(t('statusCancelled')); },
  }),
});

const { setStatus, showError, hideError, showParseError, copyWithFeedback } = createFeedback({
  statusEl, errorEl, selectInputPosition: (position, line) => textInput.selectPosition(position, line),
});
const textInput = createTextInput(inputEl, inputEditorEl);
const outputView = createVirtualTextView(outputEl, { copy: copyWithFeedback });

const fileImport = createFileImport({
  dropZone: document.getElementById('input-pane'),
  fileInput: fileInputEl,
  triggerEl: importBtn,
  fileNameEl: document.getElementById('file-name'),
  dropHint: dropHintEl,
  ...MODE_CONFIG[action].importOptions,
  onImport: ({ text }) => {
    resetDocument();
    textInput.setText(text);
    if (text.length > LARGE_INPUT_THRESHOLD) {
      guard.defer(() => { void runTransform(); });
    } else {
      void runTransform();
    }
  },
  onError: showError,
});

function label(key, fallback) {
  const value = t(key);
  return value === key ? fallback : value;
}

function setI18nText(el, [key, fallback]) {
  if (!el) return;
  el.dataset.i18n = key;
  el.textContent = label(key, fallback);
}

function setI18nTitle(el, [key, fallback]) {
  if (!el) return;
  el.dataset.i18nTitle = key;
  el.title = label(key, fallback);
}

function setI18nPlaceholder(el, [key, fallback]) {
  if (!el) return;
  el.dataset.i18nPlaceholder = key;
  el.placeholder = label(key, fallback);
}

function syncModeUi() {
  if (!availableModes) return;
  const config = MODE_CONFIG[action];
  document.body.dataset.action = action;
  for (const mode of availableModes) {
    const button = modeButtons.get(mode);
    if (!button) continue;
    const active = mode === action;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  setI18nText(descEl, config.desc);
  setI18nText(runBtn, config.runLabel);
  setI18nTitle(runBtn, config.runTitle);
  setI18nPlaceholder(inputEl, config.placeholder);
  setI18nTitle(importBtn, config.importTitle);
  setI18nText(dropHintEl, config.dropHint);
  if (fileInputEl) fileInputEl.accept = config.fileAccept;
  if (indentFieldEl) indentFieldEl.hidden = !config.showIndent;
  fileImport.configure?.(config.importOptions);
}

function clearOutput() {
  outputText = '';
  hasOutput = false;
  outputView.clear();
  hideError();
  setStatus('');
}

function setMode(nextMode) {
  if (!availableModes || !availableModes.includes(nextMode) || nextMode === action) return false;
  action = nextMode;
  guard.advance();
  runTask.cancel({ onlyIfBusy: true });
  fileImport.reset();
  clearOutput();
  syncModeUi();
  return true;
}

function hasRunInput(mode, text) {
  return MODE_CONFIG[mode].needsWhitespaceCheck ? hasNonWhitespace(text) : text.length > 0;
}

async function runTransform() {
  const currentAction = action;
  const config = MODE_CONFIG[currentAction];
  const text = textInput.getText();
  if (!hasRunInput(currentAction, text)) {
    showError(t(config.emptyErrorKey));
    return;
  }
  hideError();
  runTask.cancel({ onlyIfBusy: true });
  const version = guard.advance();
  const payload = {
    text,
    retainSearch: false,
    includeTextIndex: true,
    ...(currentAction === 'fromYaml' && indentEl ? { indent: indentEl.value || '2' } : {}),
  };
  const res = await runTask(currentAction, payload, { key: 'transform' });
  if (res.cancelled) return;
  if (!guard.isCurrent(version)) return;
  if (!res.ok) {
    if (currentAction === 'minify' || currentAction === 'toYaml') showParseError(text, res);
    else if (currentAction === 'fromYaml') showParseError(text, res, 'errYamlParseFailed');
    else if (currentAction === 'unescape') showParseError(text, res, 'errUnescapeFailed');
    else showError(taskErrorMessage(res));
    return;
  }
  outputText = res.result.text;
  hasOutput = true;
  outputView.setText(outputText, res.result.lineIndex);
  if (currentAction === 'minify') {
    let status = t('statusMinified', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.lenient) status += ' · ' + t('statusLenientParsed');
    setStatus(status);
  } else if (currentAction === 'toYaml') {
    let status = t('statusYamlGenerated', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.lenient) status += ' · ' + t('statusLenientParsed');
    setStatus(status);
  } else if (currentAction === 'fromYaml') {
    let status = t('statusJsonFromYaml', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.multiDocument) {
      status += ' · ' + t('statusYamlMultiDoc', [String(res.result.documentCount)]);
    }
    setStatus(status);
  } else {
    setStatus(t(currentAction === 'escape' ? 'statusEscaped' : 'statusUnescaped', [outputText.length.toLocaleString(), String(res.duration)]));
  }
}

async function doCopy() {
  const text = hasOutput ? outputText : textInput.getText();
  if (!hasOutput && !text) {
    showError(t('errNothingToCopy'));
    return;
  }
  await copyWithFeedback(text);
}

function resetDocument() {
  guard.advance();
  runTask('clear', {}, { discardQueued: true });
  textInput.clear();
  clearOutput();
  textInput.focus();
}

function doClear() {
  fileImport.reset();
  resetDocument();
}

function fillSample() {
  fileImport.reset();
  const brand = label('appName', 'JSON Toolbox');
  if (action === 'fromYaml') {
    textInput.setText([
      '# Sample Kubernetes Deployment',
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      `  name: ${JSON.stringify(brand)}`,
      '  labels:',
      "    country: 'NO'",
      "    port: '0123'",
      'spec:',
      '  replicas: 2',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: web',
      '          ports:',
      '            - containerPort: 8080',
    ].join('\n'));
  } else {
    const sample = JSON.stringify({
      name: brand,
      free: true,
      tags: ['local', 'fast'],
      nested: { id: 1, value: null },
    }, null, 2);
    textInput.setText(action === 'unescape' ? JSON.stringify(sample).slice(1, -1) : sample);
  }
  hideError();
  runTransform();
}

function doSwapDirection() {
  const opposite = MODE_CONFIG[action]?.opposite;
  if (!opposite) return;
  const hadOutput = hasOutput;
  const carried = hadOutput ? outputText : textInput.getText();
  setMode(opposite);
  if (hadOutput) {
    textInput.setText(carried);
  }
  if (!hasRunInput(action, carried)) return;
  if (carried.length > LARGE_INPUT_THRESHOLD) {
    guard.defer(() => { void runTransform(); });
  } else {
    void runTransform();
  }
}

runBtn.addEventListener('click', runTransform);
document.getElementById('btn-copy').addEventListener('click', doCopy);
document.getElementById('btn-clear').addEventListener('click', doClear);
document.getElementById('btn-sample').addEventListener('click', fillSample);
swapDirectionBtn?.addEventListener('click', doSwapDirection);
for (const [mode, button] of modeButtons) {
  button.addEventListener('click', () => { setMode(mode); });
}

textInput.bindEvents({
  onChange() {
    fileImport.reset();
    guard.advance();
    runTask.cancel({ onlyIfBusy: true });
  },
  onRun: runTransform,
});

syncModeUi();
