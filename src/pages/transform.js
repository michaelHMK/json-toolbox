import { initializePage } from '../shared/page.js';
import { t } from '../shared/i18n.js';
import { hasNonWhitespace, exceedsUtf8Bytes } from '../core/text-lines.js';
import { createTaskRunner } from '../shared/worker-client.js';
import { createSessionGuard } from '../shared/session-guard.js';
import { createFeedback, createBusyFeedback, taskErrorMessage } from '../shared/feedback.js';
import { YAML_MAX_INPUT_BYTES } from '../core/yaml-to-json.js';
import { PROPERTIES_MAX_INPUT_BYTES } from '../core/properties.js';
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

const PROPERTIES_IMPORT_OPTIONS = {
  extensions: ['.properties'],
  maxSize: PROPERTIES_MAX_INPUT_BYTES,
  typeErrorKey: 'errFileTypeProperties',
  multipleErrorKey: 'errFileMultipleProperties',
};

const CONVERT_ACTION_BY_PAIR = {
  'json:yaml': 'toYaml',
  'yaml:json': 'fromYaml',
  'properties:yaml': 'propertiesToYaml',
  'properties:json': 'propertiesToJson',
  'json:properties': 'jsonToProperties',
  'yaml:properties': 'yamlToProperties',
};

const CONVERT_MODES = Object.values(CONVERT_ACTION_BY_PAIR);

const JSON_INPUT_UI = {
  emptyErrorKey: 'errNeedInput',
  placeholder: ['inputYamlPlaceholder', 'Paste JSON or drop a .json file here… (Cmd/Ctrl + Enter)'],
  importTitle: ['btnImportFileTitle', 'Choose a local .json file, or drop one into the input pane'],
  dropHint: ['fileDropHint', 'Release to import a JSON file'],
  fileAccept: '.json',
  importOptions: JSON_IMPORT_OPTIONS,
};

const YAML_INPUT_UI = {
  emptyErrorKey: 'errNeedYamlInput',
  placeholder: ['inputFromYamlPlaceholder', 'Paste YAML or drop a .yaml / .yml file here… (Cmd/Ctrl + Enter)'],
  importTitle: ['btnImportYamlTitle', 'Choose a local .yaml or .yml file, or drop one into the input pane'],
  dropHint: ['fileDropYamlHint', 'Release to import a YAML file'],
  fileAccept: '.yaml,.yml',
  importOptions: YAML_IMPORT_OPTIONS,
};

const PROPERTIES_INPUT_UI = {
  emptyErrorKey: 'errNeedPropertiesInput',
  placeholder: ['inputPropertiesPlaceholder', 'Paste .properties or drop a .properties file here… (Cmd/Ctrl + Enter)'],
  importTitle: ['btnImportPropertiesTitle', 'Choose a local .properties file, or drop one into the input pane'],
  dropHint: ['fileDropPropertiesHint', 'Release to import a .properties file'],
  fileAccept: '.properties',
  importOptions: PROPERTIES_IMPORT_OPTIONS,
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
    showInferTypes: false,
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
    showInferTypes: false,
    importOptions: JSON_IMPORT_OPTIONS,
  },
  toYaml: {
    modes: CONVERT_MODES,
    opposite: 'fromYaml',
    fromFormat: 'json',
    toFormat: 'yaml',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...JSON_INPUT_UI,
    desc: ['descYaml', 'Convert JSON or JSONC/JSON5 into clean YAML 1.2 while preserving number precision.'],
    runLabel: ['btnToYaml', 'Convert'],
    runTitle: ['btnToYamlTitle', 'Convert to YAML'],
    showIndent: false,
    showInferTypes: false,
  },
  fromYaml: {
    modes: CONVERT_MODES,
    opposite: 'toYaml',
    fromFormat: 'yaml',
    toFormat: 'json',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...YAML_INPUT_UI,
    desc: ['descFromYaml', 'Convert YAML documents to formatted JSON while preserving number precision.'],
    runLabel: ['btnFromYaml', 'Convert'],
    runTitle: ['btnFromYamlTitle', 'Convert to JSON'],
    showIndent: true,
    showInferTypes: false,
  },
  propertiesToYaml: {
    modes: CONVERT_MODES,
    opposite: 'yamlToProperties',
    fromFormat: 'properties',
    toFormat: 'yaml',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...PROPERTIES_INPUT_UI,
    desc: ['descPropertiesToYaml', 'Convert Java/Spring .properties files into structured YAML 1.2.'],
    runLabel: ['btnToYaml', 'Convert'],
    runTitle: ['btnToYamlTitle', 'Convert to YAML'],
    showIndent: false,
    showInferTypes: true,
  },
  propertiesToJson: {
    modes: CONVERT_MODES,
    opposite: 'jsonToProperties',
    fromFormat: 'properties',
    toFormat: 'json',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...PROPERTIES_INPUT_UI,
    desc: ['descPropertiesToJson', 'Convert Java/Spring .properties files into formatted JSON.'],
    runLabel: ['btnFromYaml', 'Convert'],
    runTitle: ['btnFromYamlTitle', 'Convert to JSON'],
    showIndent: true,
    showInferTypes: true,
  },
  jsonToProperties: {
    modes: CONVERT_MODES,
    opposite: 'propertiesToJson',
    fromFormat: 'json',
    toFormat: 'properties',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...JSON_INPUT_UI,
    desc: ['descJsonToProperties', 'Flatten JSON or JSONC/JSON5 into .properties key-value pairs.'],
    runLabel: ['btnToProperties', 'Convert'],
    runTitle: ['btnToPropertiesTitle', 'Convert to Properties'],
    showIndent: false,
    showInferTypes: false,
  },
  yamlToProperties: {
    modes: CONVERT_MODES,
    opposite: 'propertiesToYaml',
    fromFormat: 'yaml',
    toFormat: 'properties',
    buttonId: null,
    needsWhitespaceCheck: true,
    ...YAML_INPUT_UI,
    desc: ['descYamlToProperties', 'Flatten YAML documents into .properties key-value pairs.'],
    runLabel: ['btnToProperties', 'Convert'],
    runTitle: ['btnToPropertiesTitle', 'Convert to Properties'],
    showIndent: false,
    showInferTypes: false,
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

const isConverterPage = Boolean(availableModes?.includes('fromYaml'));
const formatFromEl = isConverterPage ? document.getElementById('format-from') : null;
const formatToEl = isConverterPage ? document.getElementById('format-to') : null;
const indentEl = isConverterPage ? document.getElementById('indent') : null;
const indentFieldEl = isConverterPage ? document.getElementById('indent-field') : null;
const inferTypesEl = isConverterPage ? document.getElementById('infer-types') : null;
const inferTypesFieldEl = isConverterPage ? document.getElementById('infer-types-field') : null;
if (inferTypesEl && inferTypesEl.checked === undefined) inferTypesEl.checked = true;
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
let outputInputVersion = -1;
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
  if (formatFromEl && config.fromFormat) formatFromEl.value = config.fromFormat;
  if (formatToEl && config.toFormat) formatToEl.value = config.toFormat;
  setI18nText(descEl, config.desc);
  setI18nText(runBtn, config.runLabel);
  setI18nTitle(runBtn, config.runTitle);
  setI18nPlaceholder(inputEl, config.placeholder);
  setI18nTitle(importBtn, config.importTitle);
  setI18nText(dropHintEl, config.dropHint);
  if (fileInputEl) fileInputEl.accept = config.fileAccept;
  if (indentFieldEl) indentFieldEl.hidden = !config.showIndent;
  if (inferTypesFieldEl) inferTypesFieldEl.hidden = !config.showInferTypes;
  fileImport.configure?.(config.importOptions);
}

function clearOutput() {
  outputText = '';
  hasOutput = false;
  outputInputVersion = -1;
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

function selectFormatPair(changedSide, nextValue) {
  const current = MODE_CONFIG[action];
  if (!current?.fromFormat || !current?.toFormat) return;
  let nextFrom = current.fromFormat;
  let nextTo = current.toFormat;
  if (changedSide === 'from') {
    nextFrom = nextValue;
    if (nextFrom === nextTo) nextTo = current.fromFormat;
  } else {
    nextTo = nextValue;
    if (nextTo === nextFrom) nextFrom = current.toFormat;
  }
  const nextMode = CONVERT_ACTION_BY_PAIR[`${nextFrom}:${nextTo}`];
  if (nextMode) setMode(nextMode);
}

function hasRunInput(mode, text) {
  return MODE_CONFIG[mode].needsWhitespaceCheck ? hasNonWhitespace(text) : text.length > 0;
}

function reverseInputLimitError(mode, text) {
  const fromFormat = MODE_CONFIG[mode]?.fromFormat;
  if (fromFormat === 'yaml' && exceedsUtf8Bytes(text, YAML_MAX_INPUT_BYTES)) {
    return 'errYamlInputTooLarge';
  }
  if (fromFormat === 'properties' && exceedsUtf8Bytes(text, PROPERTIES_MAX_INPUT_BYTES)) {
    return 'errPropertiesInputTooLarge';
  }
  return null;
}

function buildTransformPayload(mode, text) {
  const config = MODE_CONFIG[mode];
  return {
    text,
    retainSearch: false,
    includeTextIndex: true,
    ...(config.showIndent && indentEl ? { indent: indentEl.value || '2' } : {}),
    ...(config.showInferTypes ? { inferTypes: inferTypesEl ? inferTypesEl.checked !== false : true } : {}),
  };
}

function reportTransformError(mode, text, res, { selectInput = true } = {}) {
  const config = MODE_CONFIG[mode];
  if (
    res.code === 'PROPERTIES_NON_CONTAINER'
    || res.code === 'YAML_INPUT_TOO_LARGE'
    || res.code === 'PROPERTIES_INPUT_TOO_LARGE'
  ) {
    showError(taskErrorMessage(res));
    return;
  }
  let prefixKey = null;
  if (mode === 'minify' || config.fromFormat === 'json') prefixKey = 'errParseFailed';
  else if (config.fromFormat === 'yaml') prefixKey = 'errYamlParseFailed';
  else if (config.fromFormat === 'properties') prefixKey = 'errPropertiesParseFailed';
  else if (mode === 'unescape') prefixKey = 'errUnescapeFailed';
  if (!prefixKey) {
    showError(taskErrorMessage(res));
    return;
  }
  if (selectInput) {
    showParseError(text, res, prefixKey);
    return;
  }
  const detail = taskErrorMessage(res);
  let message = t(prefixKey);
  if (typeof res.line === 'number') {
    message += t('errLineCol', [String(res.line), String(res.column)]);
  }
  showError(message + detail);
}

function applyTransformSuccess(mode, res, sourceVersion) {
  const config = MODE_CONFIG[mode];
  outputText = res.result.text;
  hasOutput = true;
  outputInputVersion = sourceVersion;
  outputView.setText(outputText, res.result.lineIndex);
  if (mode === 'minify') {
    let status = t('statusMinified', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.lenient) status += ' · ' + t('statusLenientParsed');
    setStatus(status);
  } else if (config.toFormat === 'yaml') {
    let status = t('statusYamlGenerated', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.lenient) status += ' · ' + t('statusLenientParsed');
    setStatus(status);
  } else if (config.toFormat === 'json') {
    let status = t('statusJsonFromYaml', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.multiDocument) {
      status += ' · ' + t('statusYamlMultiDoc', [String(res.result.documentCount)]);
    }
    setStatus(status);
  } else if (config.toFormat === 'properties') {
    let status = t('statusPropertiesGenerated', [outputText.length.toLocaleString(), String(res.duration)]);
    if (res.result.lenient) status += ' · ' + t('statusLenientParsed');
    setStatus(status);
  } else {
    setStatus(t(mode === 'escape' ? 'statusEscaped' : 'statusUnescaped', [outputText.length.toLocaleString(), String(res.duration)]));
  }
}

async function runTransform() {
  const currentAction = action;
  const config = MODE_CONFIG[currentAction];
  const text = textInput.getText();
  const sourceVersion = textInput.version;
  if (!hasRunInput(currentAction, text)) {
    showError(t(config.emptyErrorKey));
    return;
  }
  hideError();
  runTask.cancel({ onlyIfBusy: true });
  const version = guard.advance();
  const res = await runTask(currentAction, buildTransformPayload(currentAction, text), { key: 'transform' });
  if (res.cancelled) return;
  if (!guard.isCurrent(version)) return;
  if (!res.ok) {
    outputInputVersion = -1;
    reportTransformError(currentAction, text, res);
    return;
  }
  applyTransformSuccess(currentAction, res, sourceVersion);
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
  const fromFormat = MODE_CONFIG[action]?.fromFormat;
  if (fromFormat === 'yaml') {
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
  } else if (fromFormat === 'properties') {
    textInput.setText([
      '# Sample Application Config',
      `app.name = ${brand}`,
      'server.port = 8080',
      'server.ssl.enabled = true',
      'spring.datasource.url = jdbc:postgresql://localhost:5432/app',
      'clusters[0].host = 10.0.0.1',
      'clusters[0].port = 6379',
      'clusters[1].host = 10.0.0.2',
      'clusters[1].port = 6379',
      'labels.country = NO',
      'labels.code = 0123',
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

async function doSwapDirection() {
  const opposite = MODE_CONFIG[action]?.opposite;
  if (!opposite) return;
  const carryOutput = hasOutput && outputInputVersion === textInput.version;
  if (!carryOutput) {
    const current = textInput.getText();
    setMode(opposite);
    if (!hasRunInput(action, current)) return;
    if (current.length > LARGE_INPUT_THRESHOLD) {
      guard.defer(() => { void runTransform(); });
    } else {
      void runTransform();
    }
    return;
  }

  const carried = outputText;
  if (!hasRunInput(opposite, carried)) {
    setMode(opposite);
    textInput.setText(carried);
    return;
  }

  const limitErrorKey = reverseInputLimitError(opposite, carried);
  if (limitErrorKey) {
    guard.advance();
    runTask.cancel({ onlyIfBusy: true });
    showError(t(limitErrorKey));
    return;
  }

  // Validate and run the reverse conversion before mutating mode/input/output so
  // failures or cancellations preserve the original input and existing output.
  hideError();
  runTask.cancel({ onlyIfBusy: true });
  const version = guard.advance();
  const res = await runTask(opposite, buildTransformPayload(opposite, carried), { key: 'transform' });
  if (res.cancelled) return;
  if (!guard.isCurrent(version)) return;
  if (!res.ok) {
    reportTransformError(opposite, carried, res, { selectInput: false });
    return;
  }
  action = opposite;
  fileImport.reset();
  syncModeUi();
  textInput.setText(carried);
  applyTransformSuccess(opposite, res, textInput.version);
}

function rerunIfActive() {
  if (!hasOutput) return;
  const text = textInput.getText();
  if (!hasRunInput(action, text)) return;
  if (text.length > LARGE_INPUT_THRESHOLD) {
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
formatFromEl?.addEventListener('change', () => { selectFormatPair('from', formatFromEl.value); });
formatToEl?.addEventListener('change', () => { selectFormatPair('to', formatToEl.value); });
indentEl?.addEventListener('change', rerunIfActive);
inferTypesEl?.addEventListener('change', rerunIfActive);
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
