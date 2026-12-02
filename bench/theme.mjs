// Optional browser check: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node bench/theme.mjs [repo]
// CHROMIUM_EXECUTABLE overrides the browser; THEME_SCREENSHOT_DIR optionally saves real UI screenshots.
import { resolveExtension } from './extension-root.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

const { root } = resolveExtension(process.argv[2]?.startsWith('--') ? '.' : process.argv[2]);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const storageKey = 'json-toolbox.theme';
const pages = ['formatter', 'minify', 'escape', 'unescape', 'yaml', 'json-from-yaml', 'compare'];
const modes = ['normal', 'comfort', 'dark'];
const colors = {
  normal: ['rgb(247, 248, 252)', 'rgb(255, 255, 255)', 'light'],
  comfort: ['rgb(233, 228, 218)', 'rgb(248, 244, 235)', 'light'],
  dark: ['rgb(14, 19, 26)', 'rgb(21, 27, 36)', 'dark'],
};
const server = createServer(async (request, response) => {
  try {
    const file = resolve(root, '.' + new URL(request.url, 'http://localhost').pathname);
    if (!file.startsWith(root + '/')) throw new Error('Invalid path');
    const data = await readFile(file);
    response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' })[extname(file)] || 'application/octet-stream');
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const errors = [];
const results = [];
const watch = page => page.on('pageerror', error => errors.push(error.message));
const useLocale = async (context, locale) => {
  const catalog = JSON.parse(await readFile(resolve(root, '_locales', locale, 'messages.json'), 'utf8'));
  await context.addInitScript(({ catalog, locale }) => {
    window.chrome = { i18n: {
      getUILanguage: () => locale.replace('_', '-'),
      getMessage: (key, substitutions) => {
        if (key === '@@bidi_dir') return locale === 'ar' ? 'rtl' : 'ltr';
        const entry = catalog[key];
        let value = entry?.message || '';
        for (const [name, placeholder] of Object.entries(entry?.placeholders || {})) {
          value = value.replaceAll(new RegExp(`\\$${name}\\$`, 'gi'), placeholder.content);
        }
        const values = Array.isArray(substitutions) ? substitutions : [substitutions];
        values.forEach((substitution, index) => { value = value.replaceAll(`$${index + 1}`, substitution ?? ''); });
        return value;
      },
    } };
  }, { catalog, locale });
  return catalog;
};
const open = async (context, name = 'formatter') => {
  const page = await context.newPage();
  watch(page);
  await page.goto(`${base}/${name}.html`);
  return page;
};
const theme = async (page, expected) => {
  await page.waitForFunction(value => document.documentElement.dataset.theme === value, expected);
  assert.equal(await page.locator('#theme-switch button').count(), 3);
  assert.deepEqual(await page.locator('#theme-switch [aria-pressed="true"]').evaluateAll(buttons => buttons.map(button => button.dataset.themeOption)), [expected]);
  const actual = await page.evaluate(() => [
    getComputedStyle(document.body).backgroundColor,
    getComputedStyle(document.querySelector('.pane')).backgroundColor,
    getComputedStyle(document.documentElement).colorScheme,
  ]);
  assert.deepEqual(actual, colors[expected]);
};
const select = async (page, mode) => {
  const menu = page.locator('#theme-switch');
  if (await menu.isHidden()) await page.locator('#theme-trigger').click();
  const option = page.locator(`[data-theme-option="${mode}"]`);
  await page.waitForFunction(() => document.activeElement?.matches('[data-theme-option][aria-pressed="true"]'));
  assert.equal(await page.locator('[data-theme-option][aria-pressed="true"]').evaluate(button => document.activeElement === button), true);
  const label = await option.locator('.theme-option-name').textContent();
  await option.click();
  await theme(page, mode);
  assert.equal(await menu.isHidden(), true);
  assert.equal(await page.locator('#theme-trigger').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#theme-current').textContent(), label);
  await page.waitForFunction(() => document.activeElement?.id === 'theme-trigger');
  assert.equal(await page.locator('#theme-trigger').evaluate(button => document.activeElement === button), true);
};
const format = async page => {
  const source = '{"themeTest":true,"values":[1,"two",null]}';
  await page.locator('#input').fill(source);
  await page.locator('#btn-format').click();
  await page.waitForFunction(() => document.querySelector('#output-text').textContent.includes('"themeTest": true'));
  return { source, result: await page.locator('#output-text').textContent() };
};

try {
  const context = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1280, height: 800 } });
  const page = await open(context);
  for (const name of pages) {
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${base}/${name}.html`);
    await theme(page, 'normal');
    for (const mode of modes) {
      await select(page, mode);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), mode);
      await page.reload();
      await theme(page, mode);
      const reopened = await open(context, name);
      await theme(reopened, mode);
      await reopened.close();
    }
  }
  results.push('Seven pages: normal default under a dark OS, three modes, reload/reopen persistence and CSS colors');

  await page.goto(`${base}/formatter.html`);
  await select(page, 'comfort');
  for (const name of pages) {
    await page.goto(`${base}/${name}.html`);
    await theme(page, 'comfort');
  }
  const peer = await open(context);
  await select(page, 'dark');
  await theme(peer, 'dark');
  await page.evaluate(key => localStorage.removeItem(key), storageKey);
  await theme(peer, 'normal');
  await select(page, 'comfort');
  await theme(peer, 'comfort');
  await page.evaluate(() => localStorage.clear());
  await theme(peer, 'normal');
  await page.evaluate(key => localStorage.setItem(key, 'unsupported'), storageKey);
  await theme(peer, 'normal');
  await page.reload();
  await theme(page, 'normal');
  await peer.close();
  results.push('Saved mode across tools; cross-tab changes, deletion, clear and invalid values');

  await page.goto(`${base}/formatter.html`);
  const formatted = await format(page);
  for (const mode of modes) {
    await select(page, mode);
    assert.equal(await page.locator('#input').inputValue(), formatted.source);
    assert.equal(await page.locator('#output-text').textContent(), formatted.result);
  }
  await page.goto(`${base}/compare.html`);
  const left = '{"amount":1,"items":["a"]}';
  const right = '{"amount":2,"items":["a"],"added":true}';
  await page.locator('#input-left').fill(left);
  await page.locator('#input-right').fill(right);
  await page.locator('#btn-compare').click();
  await page.waitForFunction(() => !document.querySelector('#result').hidden && document.querySelector('#tree-right .diff-added'));
  const comparison = await page.locator('#struct-view').textContent();
  for (const mode of modes) {
    await select(page, mode);
    assert.equal(await page.locator('#input-left').inputValue(), left);
    assert.equal(await page.locator('#input-right').inputValue(), right);
    assert.equal(await page.locator('#struct-view').textContent(), comparison);
  }
  results.push('Formatting and comparison work; switching themes preserves input and results');

  for (const failure of ['getter', 'read', 'write']) {
    const restricted = await browser.newContext();
    await restricted.addInitScript(failure => {
      if (failure === 'getter') Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
      else Storage.prototype[failure === 'read' ? 'getItem' : 'setItem'] = () => { throw new DOMException('Blocked', 'SecurityError'); };
    }, failure);
    const restrictedPage = await open(restricted);
    await theme(restrictedPage, 'normal');
    const saved = await format(restrictedPage);
    for (const mode of modes) {
      await select(restrictedPage, mode);
      assert.equal(await restrictedPage.locator('#input').inputValue(), saved.source);
      assert.equal(await restrictedPage.locator('#output-text').textContent(), saved.result);
    }
    await restricted.close();
  }
  results.push('localStorage getter/getItem/setItem failures preserve usable tools and theme switching');

  const locales = (await readdir(resolve(root, '_locales'))).sort();
  for (const locale of locales) {
    const localized = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const catalog = await useLocale(localized, locale);
    const localizedPage = await open(localized);
    assert.deepEqual(await localizedPage.locator('#theme-switch .theme-option-name').allTextContents(), ['themeNormal', 'themeComfort', 'themeDark'].map(key => catalog[key].message));
    for (const [width, height] of [[1280, 800], [1280, 500], [1024, 800], [736, 800], [320, 800]]) {
      await localizedPage.setViewportSize({ width, height });
      await localizedPage.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await localizedPage.locator('#theme-trigger').click();
      const layout = await localizedPage.locator('#theme-switch').evaluate(switcher => {
        const box = switcher.getBoundingClientRect();
        return {
          visible: box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight,
          withinViewport: box.left >= 0 && box.right <= innerWidth,
          buttons: [...switcher.querySelectorAll('button')].map(button => ({
            fits: button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight,
            visible: button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0,
          })),
        };
      });
      assert.ok(layout.visible && layout.withinViewport && layout.buttons.every(button => button.fits && button.visible), `${locale}/${width}x${height}: ${JSON.stringify(layout)}`);
      await select(localizedPage, 'comfort');
    }
    if (locale === 'en' || locale === 'zh_CN' || locale === 'ar') {
      await localizedPage.setViewportSize({ width: 1280, height: 800 });
      const settleSidebar = () => localizedPage.evaluate(async () => {
        const sidebar = document.getElementById('sidebar');
        await Promise.all(sidebar.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      await settleSidebar();
      // Scrub collapse and expand transitions to ensure smooth pacing and zero vertical bounce/reflow.
      for (const expectedState of ['collapsed', 'expanded', 'collapsed']) {
        const start = await localizedPage.evaluate(() => ({
          sidebarWidth: document.getElementById('sidebar').getBoundingClientRect().width,
          themeTop: document.getElementById('theme-trigger').getBoundingClientRect().top,
          settingsTriggerTop: document.getElementById('settings-trigger').getBoundingClientRect().top,
          footerTop: document.querySelector('.sidebar-footer').getBoundingClientRect().top,
          footerLabelHeight: document.querySelector('.sidebar-footer-label').getBoundingClientRect().height,
        }));
        const samples = await localizedPage.evaluate(() => {
          const sidebar = document.getElementById('sidebar');
          document.getElementById('sidebar-toggle').click();
          void sidebar.offsetWidth;
          const animations = sidebar.getAnimations({ subtree: true });
          for (const animation of animations) animation.pause();
          const points = [];
          for (const ms of [0, 60, 120, 180, 260, 340]) {
            for (const animation of animations) animation.currentTime = ms;
            points.push({
              ms,
              sidebarWidth: sidebar.getBoundingClientRect().width,
              themeTop: document.getElementById('theme-trigger').getBoundingClientRect().top,
              settingsTriggerTop: document.getElementById('settings-trigger').getBoundingClientRect().top,
              footerTop: document.querySelector('.sidebar-footer').getBoundingClientRect().top,
              footerLabelHeight: document.querySelector('.sidebar-footer-label').getBoundingClientRect().height,
            });
          }
          for (const animation of animations) animation.finish();
          return { state: document.documentElement.dataset.sidebar, points };
        });
        assert.equal(samples.state, expectedState);
        const end = samples.points[samples.points.length - 1];
        const minThemeTop = Math.min(start.themeTop, end.themeTop) - 0.5;
        const maxThemeTop = Math.max(start.themeTop, end.themeTop) + 0.5;
        const widthSpan = Math.abs(end.sidebarWidth - start.sidebarWidth);
        const progress60 = Math.abs(samples.points[1].sidebarWidth - start.sidebarWidth) / widthSpan;
        assert.ok(progress60 > 0.02 && progress60 < 0.5, `${locale}/${expectedState}: sidebar transition should ease smoothly rather than snapping (${Math.round(progress60 * 100)}% at 60ms)`);
        for (const point of samples.points) {
          assert.ok(point.themeTop >= minThemeTop && point.themeTop <= maxThemeTop, `${locale}/${expectedState}/${point.ms}ms: theme trigger jumped vertically: ${JSON.stringify(samples.points)}`);
          assert.ok(Math.abs(point.settingsTriggerTop - start.settingsTriggerTop) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: settings trigger shifted vertically`);
          assert.ok(Math.abs(point.footerTop - start.footerTop) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: sidebar footer shifted vertically`);
          assert.ok(Math.abs(point.footerLabelHeight - start.footerLabelHeight) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: footer label wrapped during transition`);
        }
      }
      await settleSidebar();
      // Collapsed rail must rely solely on custom bubbles with no native title attributes.
      const collapsedTitles = await localizedPage.evaluate(() => [...document.querySelectorAll('#sidebar [title]')].map(el => el.id || el.className));
      assert.deepEqual(collapsedTitles, [], `${locale}: collapsed sidebar must not keep native title attributes`);
      for (const height of [800, 600]) {
        await localizedPage.setViewportSize({ width: 1280, height });
        await localizedPage.mouse.move(600, 200);
        await settleSidebar();
        const before = await localizedPage.evaluate(() => {
          const navLinks = document.querySelectorAll('.nav-link');
          const lastNav = navLinks[navLinks.length - 1].getBoundingClientRect();
          const themeRect = document.querySelector('#theme-trigger').getBoundingClientRect();
          const settingRect = document.querySelector('#settings-trigger').getBoundingClientRect();
          return {
            navBottom: Math.round(lastNav.bottom),
            themeTop: Math.round(themeRect.top),
            themeHeight: Math.round(themeRect.height),
            settingTop: Math.round(settingRect.top),
            settingHeight: Math.round(settingRect.height),
          };
        });
        assert.ok(before.themeTop >= before.navBottom, `${locale}/${height}: collapsed nav overlaps theme trigger: ${JSON.stringify(before)}`);
        assert.ok(before.settingHeight <= 40, `${locale}/${height}: collapsed setting trigger height bloated: ${JSON.stringify(before)}`);
        for (const [triggerSelector, tooltipSelector] of [['#theme-trigger', '.theme-trigger-copy'], ['#settings-trigger', '.settings-trigger-copy']]) {
          const box = await localizedPage.locator(triggerSelector).boundingBox();
          await localizedPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await localizedPage.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          const after = await localizedPage.evaluate(({ triggerSelector, tooltipSelector }) => {
            const trigger = document.querySelector(triggerSelector);
            const tooltip = trigger.querySelector(tooltipSelector);
            const themeRect = document.querySelector('#theme-trigger').getBoundingClientRect();
            const settingRect = document.querySelector('#settings-trigger').getBoundingClientRect();
            const tipRect = tooltip.getBoundingClientRect();
            return {
              hovered: trigger.matches(':hover'),
              themeTop: Math.round(themeRect.top),
              themeHeight: Math.round(themeRect.height),
              settingTop: Math.round(settingRect.top),
              settingHeight: Math.round(settingRect.height),
              tipLeft: tipRect.left,
              tipRight: tipRect.right,
              tipWidth: tipRect.width,
              childrenFit: [...tooltip.children].every(child => {
                const r = child.getBoundingClientRect();
                return r.width > 0 && child.scrollWidth <= Math.ceil(r.width) + 1;
              }),
            };
          }, { triggerSelector, tooltipSelector });
          assert.equal(after.hovered, true, `${locale}/${height}/${triggerSelector}: hover must stay stable`);
          assert.deepEqual(
            [after.themeTop, after.themeHeight, after.settingTop, after.settingHeight],
            [before.themeTop, before.themeHeight, before.settingTop, before.settingHeight],
            `${locale}/${height}/${triggerSelector}: hover must not shift collapsed sidebar layout`,
          );
          assert.ok(after.tipWidth > 30 && after.tipLeft >= 0 && after.tipRight <= 1280 && after.childrenFit, `${locale}/${height}/${triggerSelector}: tooltip must be visible and unclipped: ${JSON.stringify(after)}`);
        }
        // Clicking settings trigger in collapsed mode must open a visible, interactive popover within the viewport.
        await localizedPage.locator('#settings-trigger').click();
        await localizedPage.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const popover = await localizedPage.evaluate(() => {
          const trigger = document.querySelector('#settings-trigger');
          const panel = document.querySelector('#settings-panel');
          const toggle = document.querySelector('#auto-format-pages');
          const panelRect = panel.getBoundingClientRect();
          const toggleRect = toggle.getBoundingClientRect();
          const tipStyle = getComputedStyle(trigger.querySelector('.settings-trigger-copy'));
          return {
            expanded: trigger.getAttribute('aria-expanded'),
            open: panel.dataset.open,
            focused: document.activeElement === toggle,
            tipHidden: tipStyle.visibility === 'hidden' || tipStyle.opacity === '0',
            panelVisible: panelRect.width > 180 && panelRect.height > 60 && panelRect.top >= 0 && panelRect.bottom <= innerHeight && panelRect.left >= 0 && panelRect.right <= innerWidth,
            toggleVisible: toggleRect.width > 150 && toggleRect.height >= 30,
          };
        });
        assert.equal(popover.expanded, 'true', `${locale}/${height}: settings trigger must report expanded`);
        assert.equal(popover.open, 'true', `${locale}/${height}: settings panel must open`);
        assert.equal(popover.focused, true, `${locale}/${height}: settings popover must move focus to switch`);
        assert.equal(popover.tipHidden, true, `${locale}/${height}: settings hover bubble must hide while popover is open`);
        assert.equal(popover.panelVisible && popover.toggleVisible, true, `${locale}/${height}: settings popover must fit cleanly: ${JSON.stringify(popover)}`);
        await localizedPage.keyboard.press('Escape');
        const closed = await localizedPage.evaluate(() => {
          const panel = document.querySelector('#settings-panel');
          const style = getComputedStyle(panel);
          return {
            expanded: document.querySelector('#settings-trigger').getAttribute('aria-expanded'),
            themeTop: Math.round(document.querySelector('#theme-trigger').getBoundingClientRect().top),
            panelOpacity: parseFloat(style.opacity),
            panelVisibility: style.visibility,
            panelAnimations: panel.getAnimations().length,
          };
        });
        assert.deepEqual(
          closed,
          { expanded: 'false', themeTop: before.themeTop, panelOpacity: 0, panelVisibility: 'hidden', panelAnimations: 0 },
          `${locale}/${height}: closing settings popover must not shift layout or ghost inside the rail`,
        );
      }
    }
    await localized.close();
  }
  results.push(`${locales.length} locales at desktop, 1280x500, tablet and 320px: theme labels translated, visible and contained; collapsed sidebar hover tooltips stay stable without layout shift`);

  const viewerPage = await open(context, 'viewer');
  for (const mode of modes) {
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [storageKey, mode]);
    await viewerPage.reload();
    await viewerPage.waitForFunction((expected) => document.documentElement.dataset.theme === expected, mode);
    const actual = await viewerPage.evaluate(() => [
      getComputedStyle(document.body).backgroundColor,
      getComputedStyle(document.querySelector('.pane')).backgroundColor,
      getComputedStyle(document.documentElement).colorScheme,
    ]);
    assert.deepEqual(actual, colors[mode]);
  }
  await viewerPage.close();
  results.push('viewer.html follows saved theme across normal, comfort and dark modes');

  if (process.env.THEME_SCREENSHOT_DIR) {
    const directory = resolve(process.env.THEME_SCREENSHOT_DIR);
    await mkdir(directory, { recursive: true });
    const screenshots = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await useLocale(screenshots, 'zh_CN');
    const screenshotPage = await open(screenshots);
    await screenshotPage.locator('#input').fill(JSON.stringify({ project: 'JSON 工具箱', local: true, tools: ['格式化', '压缩', '对比'], import: { encoding: 'UTF-8', maxMiB: 50 }, tracking: null }, null, 2));
    await screenshotPage.locator('#btn-format').click();
    await screenshotPage.locator('#view-tree').click();
    await screenshotPage.waitForFunction(() => document.querySelector('#tree .entry'));
    await screenshotPage.locator('#level-select').selectOption('3');
    for (const mode of modes) {
      await select(screenshotPage, mode);
      await screenshotPage.mouse.move(0, 0);
      await screenshotPage.screenshot({ path: resolve(directory, `implemented-theme-${mode}.png`), fullPage: true, animations: 'disabled' });
    }
    await select(screenshotPage, 'normal');
    await screenshotPage.locator('#theme-trigger').click();
    await screenshotPage.screenshot({ path: resolve(directory, 'implemented-theme-menu.png'), fullPage: true, animations: 'disabled' });
    await screenshots.close();
    results.push(`Screenshots saved to ${directory}`);
  }
  await context.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browser.version(), results }, null, 2));
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
}
