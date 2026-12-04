# JSON Toolbox

English | [简体中文](README.zh-CN.md)

**Built for large JSON. All processing stays local.**

JSON Toolbox is a Chrome extension (Manifest V3) built around performance and privacy, with tools to format, minify, escape, convert to/from YAML, and compare JSON. Zero website access by default and zero permission warnings on install, zero uploads or tracking, and offline operation with no ads.

See the `version` field in [`src/manifest.json`](src/manifest.json) for the current version.

## Performance for Large JSON

- **Responsive interactions**: Web Workers handle parsing, search, and comparison, reducing computation on the main thread.
- **Lightweight browsing**: trees and long text render only around the visible area, avoiding a DOM node for every result while supporting tree search navigation and full copying.
- **Large inputs** open directly in the bundled CodeMirror 6 editor when an import, paste, or text drop brings the input above 262,144 UTF-16 code units (about 256 KiB of ASCII text). The entire document stays editable while the editor renders the visible portion.
- **Less repeated work**: ordinary documents reuse parsed data and results; large text-only operations choose native or direct serialization for the data, fall back to iteration for deep nesting, and release unused Worker document caches.

See [Performance Checks](#performance-checks) below for verification commands and large-output limitations.

## Privacy

- **No uploads or tracking**: the extension makes no network requests, loads no remote code, and includes no telemetry, ads, or tracking SDKs.
- **Zero website access by default (zero install warnings)**: `src/manifest.json` requests only `contextMenus`, `activeTab`, `scripting`, and `storage`, plus `optional_host_permissions` (`http://*/*`, `https://*/*`, `file:///*`) which remain ungranted until you opt in. Installing or updating triggers no host-permission warnings.
- **On-demand right-click actions**: highlighting text on any page and choosing **"Open selection in JSON Toolbox"**, or choosing **"Format JSON on this page"**, runs strictly in memory on user click. Selections are passed via a one-time token (≤ 50 MiB): up to 10 MiB in `chrome.storage.session`, larger ones only in the service worker's memory, and deleted immediately when loaded.
- **No saved input history**: inputs, files, webpage payloads, and results are processed only in memory and never persisted to disk or cloud services; only your theme choice, sidebar collapsed state (`localStorage`), and optional plain-text auto-format preference (`chrome.storage.local`, default off) are stored locally.

See the [privacy policy](PRIVACY.md) for full data-handling details. Use the [publicly hosted version](https://github.com/michaelHMK/json-toolbox/blob/main/PRIVACY.md) for the store listing.

## Features

| Tool | Features |
| --- | --- |
| **JSON Formatter** | Pretty-print with 2 spaces, 4 spaces, or tabs, keeping large integers and decimal precision intact; strict-first automatic lenient JSONC / JSON5 fallback (comments, trailing commas, single-quoted strings, unquoted keys, hex literals) with status notification; syntax error line/column navigation; collapsible virtual tree with level expansion, search, and one-click copy |
| **JSON Minifier** | Remove whitespace to produce a single line (also supporting lenient JSONC / JSON5 fallback); report invalid JSON with line/column positions |
| **Escape / Unescape** | Switch between escaping text for JSON strings and restoring escaped string content in one page, with in-place direction swap and one-click copying |
| **Format Converter** | Convert between JSON (or JSONC/JSON5), YAML 1.2, and Java/Spring `.properties` in one page (including `Properties → YAML`, `Properties → JSON`, and reverse flattening), with clean quoting, multiline block scalars, preserved number literals, optional type inference, multi-document YAML arrays, alias protection, and in-place direction swap |
| **JSON Compare** | Compare JSON structures (or JSONC/JSON5 inputs) for additions, removals, value changes, and type changes; match array elements by index or key; ignore selected paths; highlight differences in trees, show only differences, and compare text line by line |

Formatter, Minifier, Escape / Unescape, JSON input modes in Format Converter, and both Compare inputs accept local UTF-8 `.json` files (up to 50 MiB per file); Properties input modes accept `.properties` files (up to 50 MiB); YAML input modes stay capped at 10 MiB for `.yaml` and `.yml` inputs because full YAML AST parsing has significantly higher memory and CPU overhead in a browser worker. Importing preserves original text and runs automatically. You can also right-click selected text on any page and choose **Open selection in JSON Toolbox** to format it immediately.

## Auto-Format JSON Pages

Auto-formatting web pages is **off by default**, so installed extensions never touch web pages or request site permissions until you opt in.

- **On-demand page formatting**: right-click on any page and click **Format JSON on this page** (`activeTab` grants temporary access for that click only; non-JSON pages show a brief notice).
- **Opt-in automatic formatting.** In the sidebar, turn on **Settings → Auto-format JSON pages** and approve Chrome’s site access request. This enables formatting on HTTP and HTTPS pages even when file access is off. Turn the switch off or revoke site access in `chrome://extensions/` to stop automatic formatting.
- **Optional plain-text JSON**: enable **Also format plain-text pages** (default off) if you want raw `text/plain` pages beginning with `{` or `[` that parse cleanly as strict JSON to open in the viewer too.
- **Local `file://` JSON.** Open the extension’s details in `chrome://extensions/` and enable **Allow access to file URLs**. Then turn on **Auto-format JSON pages** in JSON Toolbox. If the switch is already on, turn it off and back on to include local files.
- **Isolated viewer & fallback**: qualifying JSON pages render in an embedded `viewer.html` frame (`use_dynamic_url: true`, sharing your theme) with **Formatted / Raw** view toggle, search, **Copy result**, and **Open in JSON Toolbox**. On sites with strict `Cross-Origin-Embedder-Policy: require-corp` headers that block extension frames, a lightweight banner keeps the raw page intact and offers **Open in JSON Toolbox**.

Use the sidebar to switch between tools; on desktop it can also collapse into a compact icon rail to free up workspace width, and its state is remembered locally. The interface includes 19 locale catalogs in `src/_locales/`: English (`en`), Simplified Chinese (`zh_CN`), Traditional Chinese (`zh_TW`), Japanese (`ja`), Korean (`ko`), German (`de`), French (`fr`), Spanish (`es`) and Latin American Spanish (`es_419`), Portuguese for Brazil (`pt_BR`) and Portugal (`pt_PT`), Russian (`ru`), Arabic (`ar`), Indonesian (`id`), Vietnamese (`vi`), Italian (`it`), Romanian (`ro`), Turkish (`tr`), and Polish (`pl`). Chrome chooses translations from its UI language, with English as the default. Static page text also falls back to English when the extension API is unavailable. Arabic uses a right-to-left interface; JSON input, output, and trees remain left-to-right.

Choose **Normal**, **Eye comfort**, or **Dark** under **Appearance** in the sidebar. The default is Normal. Your choice is remembered locally across tool pages and after reopening the extension.

## Load Locally (Developer Mode)

1. Open the [Releases page](https://github.com/michaelHMK/json-toolbox/releases). Under **Assets**, download `json-toolbox-<version>.zip` and extract it into its own folder.
2. Open `chrome://extensions/` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the extracted folder containing `manifest.json`. If you cloned the repository, select its `src/` folder.
4. Click the extension icon in the toolbar to open JSON Toolbox.

Keyboard shortcut: most pages support **Cmd/Ctrl + Enter** to run the current operation, and **Cmd/Ctrl + B** toggles the sidebar on desktop.

Use **Tab** to enter a JSON tree. **Up/Down** move between visible nodes, **Right/Left** expand or collapse a branch and move to its child or parent, and **Home/End** move to the first or last visible node. **Enter/Space** toggle a branch. **Tab** leaves the tree.

## Project Structure

```
src/                   # Complete extension; load this directory in Chrome
  manifest.json        # Extension manifest
  *.html               # Entry points for all five tool pages plus viewer.html
  background.js        # Service Worker: toolbar tab, right-click menus, permissions, script sync & transfer tokens
  content/
    detect.js          # Document-start page JSON detector and isolated viewer host
  pages/               # Page interactions, view state, and rendering
    formatter.js
    compare.js
    transform.js       # Shared page logic for minify, escape/unescape, and format conversion
    viewer.js          # Embedded page viewer logic (sandboxed iframe host)
  shared/              # Browser UI, auto-format settings, document/comparison sessions, and Worker transport
  vendor/              # Bundled CodeMirror editor, vendored YAML parser, and third-party licenses
  core/                # Pure algorithms: JSON/JSONC/JSON5, YAML 1.2, .properties, paths, search, diff
  worker/
    index.js           # Web Worker message entry point
    tasks.js           # Task dispatch, cached search data, and error responses
  styles/
    app.css            # Single CSS entry point; imports the styles below in order
    themes.css         # Theme tokens
    base.css           # Global defaults
    layout.css         # Shared application layout
    components/        # Navigation, theme picker, controls, editor, tree, text view
    pages/             # Formatter, comparison, and viewer page styles
  icons/               # Extension icons referenced by the manifest
  _locales/            # Translations (19 locales)
scripts/
  build_release.py     # Release validation and allowlist packaging using Python's standard library
  gen_icons.py         # Regenerate PNG files in src/icons/ (optional)
  store-assets/        # Store screenshot & promotional image generator + captions.json
  vendor-codemirror/   # Locked dependencies and build script for the editor bundle
  vendor-yaml/         # Locked dependencies and build script for the vendored YAML parser
tests/                 # Algorithm and messaging contracts, release validation
bench/                 # Formatting/search/diff/YAML benchmarks and optional browser checks
package.json           # Native ES modules and development commands
STORE_LISTING.md       # Chrome Web Store listing copy, permission justifications, and submission guidance
PRIVACY.md             # English and Chinese privacy policy hosted in the public repository
store-assets/          # Store listing copy and keyword matrix; excluded from ZIP
dist/                  # Generated extension ZIP, checksum, and on-demand store-assets PNGs; ignored by Git
```

All extension runtime files live under `src/`; development tools and store materials stay outside it. Page logic uses native browser ES modules. No dependency installation or build step is needed to load the extension. Each HTML page has one entry module for page logic; a separate theme bootstrap script restores the saved appearance before the first paint. Navigation is rendered before translations are applied.

Every page loads `styles/app.css`, which only declares ordered CSS imports. Shared component rules live in `styles/components/`, page-specific rules in `styles/pages/`, and theme tokens in `styles/themes.css`. Tree styling, including virtual rows and keyboard focus, belongs to the tree component.

| Boundary | Responsibilities and contracts |
| --- | --- |
| `pages → shared` | Pages own interaction and view state; shared modules handle browser interactions and virtual rendering. The formatter and comparison trees retain their own expansion, search navigation, and difference presentation. |
| `pages → document-session / comparison-session` | The formatter and comparison pages request document operations through their sessions. Sessions own Worker snapshots, cancellation and recovery, and rejection of stale responses; pages do not handle snapshot ids or rebuild discarded Worker data themselves. |
| `pages/shared → core` | Views use JSON Pointer encoding and line-offset indexes. JSON parsing, search, and comparison run in the Worker. |
| `shared/worker-client → worker/index` | Transport matches requests by id, manages the serial queue, and reports busy/reset events. Queues coalesce unsent work by key; discarded requests carry `cancelled: true`. Document lifecycle and recovery belong to the sessions. |
| `worker/tasks → core` | Each Worker caches its current document/comparison. Sessions use `retainSnapshot`/`snapshotId` to reuse parsing; all parsed object graphs and tree models remain inside the Worker and return bounded windows of at most 256 rows. Clear invalidates snapshots, and minify or large text-only formatting skips unused search/snapshot retention. |
| `core` | Algorithms do not depend on the DOM, Chrome APIs, or Worker globals. Invalid input throws an exception, which the task layer converts to an error response. Scanning and restoring original number literals is centralized in `json.js`. |

Shared virtual renderers own viewport indexing and DOM lifecycles; pages retain their distinct search, pairing, filtering, and navigation behavior. To add a task, place its algorithm in `src/core/` and connect it through `src/worker/tasks.js`. Add any new runtime files to the allowlist in `scripts/build_release.py` as well.

## Development Checks

Run the following commands from the repository root. Requires Node.js 20+ and Python 3; no `npm install` is needed:

```bash
npm test
python3 scripts/build_release.py --check
```

Tests cover number literals and special keys, cached search data and result limits, structural and text comparisons, concurrent Worker requests and failure responses, and transitive module and stylesheet dependencies in the release package. Browser interactions should also be checked using the checklist below.

See [AGENTS.md](AGENTS.md#测试维护) for test ownership and maintenance rules. Extend existing behavior coverage before adding a new suite; keep algorithm edge cases in the algorithm tests and integration tests focused on their own boundaries.

### Performance Checks

Run `npm run bench` for deterministic formatting, minifying, search, diff, YAML, and Properties benchmarks. Compare runs sequentially in the same environment. `npm run bench:budget` uses the median of three samples on 25 MiB fixtures (5 MiB for YAML parsing) and verifies formatting/minifying, JSON/YAML, and Properties conversions (including escape and CR line-ending checks) against their performance budgets; CI runs this check.

The formatting benchmark runs each operation in a separate process. Peak RSS includes the process baseline, fixture generation, and V8 memory; it does not measure retained application memory or establish a whole-page memory-to-input ratio.

Optional browser checks require an existing Playwright installation and Chromium:

```bash
# Omit this if Playwright is already importable locally.
export PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs
# Optional browser override: export CHROMIUM_EXECUTABLE=/path/to/chromium
node bench/browser.mjs . --verify
node bench/accessibility.mjs .
node bench/file-import.mjs .
node bench/text-view.mjs
node bench/tree-view.mjs
node bench/worker-transfer.mjs
node bench/performance.mjs
node bench/remote-pages.mjs
node bench/remote-state.mjs
node bench/input-focus.mjs
node bench/native-paste.mjs .
node bench/theme.mjs
node bench/auto-format.mjs
```

Browser check directory arguments such as `.` refer to a checkout; the scripts load its `src/` extension directory and also recognize the root layout of older checkouts. You can pass an extension directory directly.

Run `node bench/browser.mjs --large-edit` to test the core text-editor tool pages with a generated 10 MiB single-line JSON file. To reproduce a case with your own file, run `node bench/browser.mjs --large-edit path/to/large.min.json` with valid UTF-8 JSON above the large-input threshold and no line breaks. The report measures from the file input’s change event through reading, decoding, and the first opportunity to paint the editor. It also measures keystroke latency, verifies full copying, and checks each tool’s result after editing.

CI also verifies the release ZIP checksum, unpacks the extension, starts its background worker, runs smoke operations across the tool pages, and exercises the selection context-menu flow. To run this locally, use Playwright's full Chromium browser or set `CHROMIUM_EXECUTABLE` to Chromium or Chrome for Testing. Pass the ZIP produced by the build.

```bash
npm run build:release
version=$(node -p "require('./src/manifest.json').version")
node bench/release-smoke.mjs "dist/json-toolbox-${version}.zip"
```

These checks cover large file imports, virtual inputs, large text and trees, navigation, copying, focus, view switching, state recovery, and deeply nested Worker transfers. `performance.mjs` uses local HTTP pages and real Workers; its timings exclude extension installation, startup, and system clipboard access. Paste/drop events are synthesized to measure application event handling.

`native-paste.mjs` uses Chromium's clipboard and the real paste shortcut to verify direct editing, selection replacement, and full copying of large inputs on Escape and Unescape. The default input is about 20 MiB, adjustable with `BENCH_PASTE_MIB`. Timing starts at the paste event and ends after two animation frames; fixture construction and clipboard writing are excluded. Set `BENCH_SCREENSHOT_DIR` to save screenshots, or use `BENCH_VERIFY=0` with an older checkout to record a baseline. It measures each page once; compare timings by running serially in the same environment.

`TREE_TOGGLE_BUDGET_MS`, `PERF_INPUT_BUDGET_MS`, and `PERF_FRAME_BUDGET_MS` adjust the synchronous tree-toggle p50, input-processing/layout, and scrolling-frame p95 budgets (defaults: 16, 50, and 35 ms). The dense-diff check in `remote-state.mjs` enforces a scrolling budget; initial comparison and Worker recovery are reported separately.

The accessibility check uses the English and Arabic catalogs through a simulated extension i18n API to verify layout, keyboard navigation, and Chromium's accessibility tree. It does not replace manual screen-reader testing.

The file-import benchmark runs both pages three times per scenario and reports each sample plus medians. Its default scenarios are a 50 MiB ordinary document (`regular`), a 4 MiB array with preserved `1.20` literals (`decimals`), and a 50 MiB invalid single line (`invalid`). Fixture and `File` construction happen before measurement; elapsed time includes two animation frames after success/error feedback, and Long Tasks cover only the measured import. Complete input/output copying and error-location checks run afterward. Heap readings include the benchmark fixture; slower cross-agent memory measurement is opt-in with `BENCH_MEMORY=1`.

```bash
# Choose scenarios/actions, sizes and repetition count.
BENCH_SCENARIOS=regular,decimals,invalid BENCH_REPEATS=3 node bench/file-import.mjs .
BENCH_SCENARIOS=decimals BENCH_ACTIONS=minify BENCH_DECIMAL_MIB=4 node bench/file-import.mjs .
# Optional deep case: 10,000 nested arrays, padded past the large-input threshold.
# Formatting produces about 191 MiB of output; run it separately.
BENCH_SCENARIOS=deep BENCH_DEEP_DEPTH=10000 BENCH_REPEATS=1 node bench/file-import.mjs .
# Use the same script against an older checkout; report old behavior without failing checks.
BENCH_VERIFY=0 node bench/file-import.mjs /path/to/baseline-checkout
```

`BENCH_FILE_MIB` changes the ordinary/invalid file size (default `50`). `BENCH_VERIFY=0` still records correctness failures. Optional `BENCH_MAX_MS` and `BENCH_MAX_LONG_TASK_MS` enforce budgets against the median total time and median longest task respectively; both are disabled by default because hardware and browser versions vary. Run baseline and updated checkouts sequentially with identical settings.

The editor for large inputs and the large output views use virtual rendering. Native browser Find covers only the rendered portion in these views. Tree search and full copying remain available. Complete input and result text stays in page memory, while parsed object graphs and tree indexes stay in the Worker. Large text diffs use block replacement.

For normal use, load the extension as described above. To preview the pages, run `python3 -m http.server 8000 --directory src` and visit `http://localhost:8000/formatter.html`. Native modules cannot be loaded by opening the HTML files directly through `file://`, and HTTP previews do not provide Chrome's extension internationalization API.

## Rebuild Vendored Dependencies

The extension ships with readable ES module bundles for CodeMirror 6 and the YAML 1.2 parser (`eemeli/yaml`). Normal development, testing, packaging, and loading the extension use the checked-in files under `src/vendor/`. To regenerate either bundle, run these commands from the repository root.

```bash
npm ci --prefix scripts/vendor-codemirror --include=dev --ignore-scripts
npm run build --prefix scripts/vendor-codemirror

npm ci --prefix scripts/vendor-yaml --ignore-scripts --no-audit --no-fund
npm run build --prefix scripts/vendor-yaml
```

The lockfiles pin the packages and esbuild. The editor build applies `scripts/vendor-codemirror/long-line-scroll.patch` and `scripts/vendor-codemirror/vertical-scroll.patch` to `@codemirror/view` and writes `src/vendor/codemirror.js` with `codemirror.LICENSE.txt`; the YAML build outputs `src/vendor/yaml.js` with `yaml.LICENSE.txt`. When updating dependencies, review the patch/output and commit the lockfile and generated files together. See [editor licenses](src/vendor/codemirror.LICENSE.txt) and [YAML license](src/vendor/yaml.LICENSE.txt).

## Regenerate Icons

Requires Python 3 with no third-party dependencies:

```bash
python3 scripts/gen_icons.py
```

The output directory is `src/icons/`. Existing PNG files are overwritten.

## Generate Store Assets

Store screenshots and promotional images are generated on demand into `dist/store-assets/` (ignored by Git); `store-assets/` only tracks `listing.txt` files and `keywords.md`.

- **GitHub Actions (recommended)**: trigger **Actions → Generate store assets** manually (`.github/workflows/store-assets.yml`), optionally specifying `locales` (e.g. `en,zh_CN`) or `promos_only`, then download the `store-assets` artifact.
- **Locally**: requires Playwright, full Chromium (not `chrome-headless-shell`), and fonts covering the target locales (e.g. Noto Sans + Noto Sans CJK on Linux):

```bash
npm run generate:store-assets
# Optional: filter locales, generate promos only, or clean dist/store-assets/
STORE_LOCALES=en,zh_CN npm run generate:store-assets
npm run generate:store-assets -- --promos-only
npm run clean:store-assets
```

`npm run clean:store-assets` only removes `dist/store-assets/` (and rejects custom `STORE_ASSETS_DIR` paths to avoid touching external or shared directories). See [STORE_LISTING.md](STORE_LISTING.md#图片材料) for full asset specifications and `PLAYWRIGHT_MODULE` / `CHROMIUM_EXECUTABLE` / `STORE_ASSETS_DIR` / `STORE_CONCURRENCY` overrides.

## Build a Release

For a new version, update `version` in `src/manifest.json` and commit the change. On the repository's **Releases** page, create a release using a tag that points to that commit and click **Publish release**. GitHub Actions builds the tagged extension and attaches `json-toolbox-<version>.zip` and its `.zip.sha256` checksum under **Assets**. The filename uses the manifest version.

To build the same package locally, run the following commands with Python 3.

```bash
python3 scripts/build_release.py --check
python3 scripts/build_release.py
```

The script validates the version, name and description lengths in all locale catalogs, translation keys, icon dimensions, HTML resource references, and relative paths for JavaScript static imports, the Worker entry point, and CSS `@import`/`url()` dependencies. It then packages runtime files from `src/` using an explicit allowlist. Output is written to `dist/json-toolbox-<version>.zip` with a matching `.zip.sha256` checksum file. The ZIP contains `manifest.json` at its root, without an enclosing `src/` directory, and excludes tests, documentation, screenshots, development configuration, and `.git`. The `dist/` directory is ignored by Git.

Before uploading to the Chrome Web Store, extract the ZIP to a new directory, load that directory through `chrome://extensions/`, and complete the checks below.

### First Store Submission

1. Register an account in the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/), read and accept the agreement, and pay the one-time registration fee shown there. See the [registration instructions](https://developer.chrome.com/docs/webstore/register).
2. Set your publisher name, verify your contact email, and complete the account details requested by the dashboard. Enable two-step verification on your Google account, as required by the [publishing policy](https://developer.chrome.com/docs/webstore/program-policies/two-step-verification).
3. Use the [public privacy policy URL](https://github.com/michaelHMK/json-toolbox/blob/main/PRIVACY.md), hosted in this repository. To update the public policy, edit [PRIVACY.md](PRIVACY.md) and merge the change into `main` through a pull request. Confirm that the link is accessible in a signed-out browser window before submitting.
4. Create a store listing and upload the extension ZIP from `dist/`. Follow [STORE_LISTING.md](STORE_LISTING.md) for localized descriptions, privacy declarations, and testing instructions. Generate the store images into `dist/store-assets/` via `npm run generate:store-assets` or download the `store-assets` artifact from **Actions → Generate store assets**, then upload the images for each language.
5. Choose distribution regions and public visibility, review the preview, and submit for review. You can publish automatically after approval or publish manually; see the [official publishing process](https://developer.chrome.com/docs/webstore/publish).

### Pre-Upload Functional Checklist

- Click the extension icon to open the toolbox and confirm `chrome://extensions/` shows zero permission warnings and no loading errors.
- Check Formatter with strict JSON, all three indentation options, invalid JSON location reporting, tree expansion, search, copying, and lenient JSONC/JSON5 inputs (comments, trailing commas, unquoted keys, hex integers).
- Check minify, escape, unescape, `JSON → YAML`, and `YAML → JSON` (including direction swap, `.yaml`/`.yml` import, and preserved number literals).
- Check additions, removals, value changes, and type changes in JSON Compare, along with array key matching, ignored paths, differences-only mode, and text comparison.
- Check right-click **"Open selection in JSON Toolbox"** on selected page/textarea text, right-click **"Format JSON on this page"**, and the opt-in **Settings → Auto-format JSON pages** switch (including revoking permissions).
- Check English, Chinese, and Arabic interface text, including right-to-left layout, left-to-right code, and translated accessible names. Check keyboard tree navigation and screen-reader announcements for status and errors, then repeat the main operations while offline.
- Keep release materials consistent with the actual version, and avoid claims about file-processing speed that have not been verified.
