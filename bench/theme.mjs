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
const pages = ['formatter', 'minify', 'escape', 'yaml', 'compare'];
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
  results.push('Five pages: normal default under a dark OS, three modes, reload/reopen persistence and CSS colors');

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
      // Scrub collapse and expand transitions to ensure smooth pacing, lockstep drawer/slot width and zero icon/vertical jitter.
      for (const expectedState of ['collapsed', 'expanded', 'collapsed']) {
        const start = await localizedPage.evaluate(() => ({
          sidebarWidth: document.getElementById('sidebar').getBoundingClientRect().width,
          surfaceWidth: document.querySelector('.sidebar-surface').getBoundingClientRect().width,
          toggleLeft: document.getElementById('sidebar-toggle').getBoundingClientRect().left,
          navIconLeft: document.querySelector('.nav-link .nav-icon').getBoundingClientRect().left,
          themeTop: document.getElementById('theme-trigger').getBoundingClientRect().top,
          settingsTriggerTop: document.getElementById('settings-trigger').getBoundingClientRect().top,
          footerTop: document.querySelector('.sidebar-footer').getBoundingClientRect().top,
          footerLabelHeight: document.querySelector('.sidebar-footer-label').getBoundingClientRect().height,
        }));
        const samples = await localizedPage.evaluate(() => {
          const sidebar = document.getElementById('sidebar');
          const surface = document.querySelector('.sidebar-surface');
          document.getElementById('sidebar-toggle').click();
          void sidebar.offsetWidth;
          const animations = sidebar.getAnimations({ subtree: true });
          for (const animation of animations) animation.pause();
          const points = [];
          for (const ms of [0, 60, 120, 180, 240]) {
            for (const animation of animations) animation.currentTime = ms;
            points.push({
              ms,
              sidebarWidth: sidebar.getBoundingClientRect().width,
              surfaceWidth: surface.getBoundingClientRect().width,
              toggleLeft: document.getElementById('sidebar-toggle').getBoundingClientRect().left,
              navIconLeft: document.querySelector('.nav-link .nav-icon').getBoundingClientRect().left,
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
        const widthSpan = Math.abs(end.sidebarWidth - start.sidebarWidth);
        const progress60 = Math.abs(samples.points[1].sidebarWidth - start.sidebarWidth) / widthSpan;
        assert.ok(progress60 > 0.02 && progress60 < 0.5, `${locale}/${expectedState}: sidebar transition should ease smoothly rather than snapping (${Math.round(progress60 * 100)}% at 60ms)`);
        for (const point of samples.points) {
          assert.ok(Math.abs(point.surfaceWidth - point.sidebarWidth) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: drawer and layout slot drifted out of lockstep`);
          assert.ok(Math.abs(point.toggleLeft - start.toggleLeft) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: toggle button shifted horizontally`);
          assert.ok(Math.abs(point.navIconLeft - start.navIconLeft) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: nav icon shifted horizontally`);
          assert.ok(Math.abs(point.themeTop - start.themeTop) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: theme trigger shifted vertically: ${JSON.stringify(samples.points)}`);
          assert.ok(Math.abs(point.settingsTriggerTop - start.settingsTriggerTop) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: settings trigger shifted vertically`);
          assert.ok(Math.abs(point.footerTop - start.footerTop) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: sidebar footer shifted vertically`);
          assert.ok(Math.abs(point.footerLabelHeight - start.footerLabelHeight) <= 0.5, `${locale}/${expectedState}/${point.ms}ms: footer label wrapped during transition`);
        }
      }
      await settleSidebar();
      // Collapsed rail must keep no native title attributes.
      const collapsedTitles = await localizedPage.evaluate(() => [...document.querySelectorAll('#sidebar [title]')].map(el => el.id || el.className));
      assert.deepEqual(collapsedTitles, [], `${locale}: collapsed sidebar must not keep native title attributes`);
      for (const height of [800, 600]) {
        await localizedPage.setViewportSize({ width: 1280, height });
        await localizedPage.mouse.move(640, 200);
        await localizedPage.waitForFunction(() => document.documentElement.dataset.sidebarPeek !== 'true');
        await settleSidebar();
        const before = await localizedPage.evaluate(() => {
          const navLinks = document.querySelectorAll('.nav-link');
          const lastNav = navLinks[navLinks.length - 1].getBoundingClientRect();
          const settingRect = document.querySelector('#settings-trigger').getBoundingClientRect();
          const themeRect = document.querySelector('#theme-trigger').getBoundingClientRect();
          const pageRect = document.querySelector('.page-shell').getBoundingClientRect();
          return {
            sidebarWidth: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
            surfaceWidth: Math.round(document.querySelector('.sidebar-surface').getBoundingClientRect().width),
            pageLeft: Math.round(pageRect.left),
            pageWidth: Math.round(pageRect.width),
            navBottom: Math.round(lastNav.bottom),
            settingTop: Math.round(settingRect.top),
            settingHeight: Math.round(settingRect.height),
            themeTop: Math.round(themeRect.top),
          };
        });
        assert.equal(before.sidebarWidth, 64, `${locale}/${height}: collapsed rail width should be 64px`);
        assert.equal(before.surfaceWidth, 64, `${locale}/${height}: collapsed surface width should be 64px`);
        assert.ok(before.settingTop >= before.navBottom, `${locale}/${height}: collapsed nav overlaps settings: ${JSON.stringify(before)}`);
        assert.ok(before.settingHeight <= 40, `${locale}/${height}: collapsed setting trigger height bloated: ${JSON.stringify(before)}`);

        // Hovering the toggle button in collapsed mode must NOT trigger hover-peek, and must show its tooltip cleanly.
        const toggleBox = await localizedPage.locator('#sidebar-toggle').boundingBox();
        await localizedPage.mouse.move(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
        await localizedPage.waitForTimeout(160);
        const toggleHover = await localizedPage.evaluate(() => {
          const tip = document.querySelector('.sidebar-toggle-label').getBoundingClientRect();
          return {
            peek: document.documentElement.dataset.sidebarPeek || null,
            surfaceWidth: Math.round(document.querySelector('.sidebar-surface').getBoundingClientRect().width),
            tipWidth: tip.width,
            tipLeft: tip.left,
            tipRight: tip.right,
            tipBottom: tip.bottom,
          };
        });
        assert.equal(toggleHover.peek, null, `${locale}/${height}: hovering toggle must not trigger hover-peek`);
        assert.equal(toggleHover.surfaceWidth, 64, `${locale}/${height}: surface must remain collapsed on toggle hover`);
        assert.ok(toggleHover.tipWidth > 30 && toggleHover.tipLeft >= 0 && toggleHover.tipRight <= 1280, `${locale}/${height}: toggle tooltip must fit viewport: ${JSON.stringify(toggleHover)}`);

        // Moving into the sidebar body must hover-expand as a floating overlay with zero workspace layout shift.
        const navBox = await localizedPage.locator('.nav-link').nth(1).boundingBox();
        await localizedPage.mouse.move(navBox.x + navBox.width / 2, navBox.y + navBox.height / 2);
        await localizedPage.waitForFunction(() => document.documentElement.dataset.sidebarPeek === 'true');
        await settleSidebar();
        const peeking = await localizedPage.evaluate(() => {
          const surface = document.querySelector('.sidebar-surface');
          const surfaceRect = surface.getBoundingClientRect();
          const pageRect = document.querySelector('.page-shell').getBoundingClientRect();
          const autoToggleRect = document.querySelector('#auto-format-pages').getBoundingClientRect();
          const themeRect = document.querySelector('#theme-trigger').getBoundingClientRect();
          return {
            state: document.documentElement.dataset.sidebar,
            peek: document.documentElement.dataset.sidebarPeek,
            sidebarWidth: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
            surfaceWidth: Math.round(surfaceRect.width),
            surfaceLeft: Math.round(surfaceRect.left),
            surfaceRight: Math.round(surfaceRect.right),
            shadow: getComputedStyle(surface).boxShadow,
            pageLeft: Math.round(pageRect.left),
            pageWidth: Math.round(pageRect.width),
            themeTop: Math.round(themeRect.top),
            autoToggleVisible: autoToggleRect.width > 150 && autoToggleRect.height >= 30,
          };
        });
        assert.equal(peeking.state, 'collapsed', `${locale}/${height}: hover-peek must keep persistent collapsed state`);
        assert.equal(peeking.peek, 'true', `${locale}/${height}: hover-peek should activate`);
        assert.equal(peeking.sidebarWidth, 64, `${locale}/${height}: outer layout rail must stay 64px during hover-peek`);
        assert.equal(peeking.surfaceWidth, 224, `${locale}/${height}: overlay surface must expand to 224px during hover-peek`);
        assert.equal(peeking.pageLeft, before.pageLeft, `${locale}/${height}: workspace left shifted during hover-peek`);
        assert.equal(peeking.pageWidth, before.pageWidth, `${locale}/${height}: workspace width shifted during hover-peek`);
        assert.equal(peeking.themeTop, before.themeTop, `${locale}/${height}: theme trigger shifted vertically during hover-peek`);
        assert.equal(peeking.autoToggleVisible, true, `${locale}/${height}: inline settings switch must be visible during hover-peek`);
        assert.notEqual(peeking.shadow, 'none', `${locale}/${height}: hover-peek overlay must display elevation shadow`);

        // Moving cursor over the overflowing expanded overlay area (past 64px rail) must keep hover-peek open.
        const overflowX = locale === 'ar' ? peeking.surfaceLeft + 40 : peeking.surfaceRight - 40;
        await localizedPage.mouse.move(overflowX, navBox.y + navBox.height / 2);
        await localizedPage.waitForTimeout(180);
        assert.equal(await localizedPage.evaluate(() => document.documentElement.dataset.sidebarPeek), 'true', `${locale}/${height}: hover-peek must stay open over overflowing drawer area`);

        // Opening the theme popover during hover-peek must keep peek open and allow choosing a theme cleanly.
        await localizedPage.locator('#theme-trigger').click();
        const themeMenuVisible = await localizedPage.locator('#theme-switch').evaluate((menu) => {
          const box = menu.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
        });
        assert.equal(themeMenuVisible, true, `${locale}/${height}: theme popover must fit viewport during hover-peek`);
        await localizedPage.locator('[data-theme-option="normal"]').click();
        await theme(localizedPage, 'normal');

        // Leaving the sidebar into the workspace must collapse hover-peek back to 64px without shifting the workspace.
        await localizedPage.mouse.move(640, 200);
        await localizedPage.waitForFunction(() => document.documentElement.dataset.sidebarPeek !== 'true');
        await settleSidebar();
        const afterLeave = await localizedPage.evaluate(() => {
          const pageRect = document.querySelector('.page-shell').getBoundingClientRect();
          return {
            surfaceWidth: Math.round(document.querySelector('.sidebar-surface').getBoundingClientRect().width),
            pageLeft: Math.round(pageRect.left),
            pageWidth: Math.round(pageRect.width),
          };
        });
        assert.deepEqual(afterLeave, { surfaceWidth: 64, pageLeft: before.pageLeft, pageWidth: before.pageWidth }, `${locale}/${height}: leaving hover-peek must collapse cleanly with zero workspace shift`);
      }

      // Clicking toggle while hover-peeking must pin sidebar expanded; clicking again must collapse and stay collapsed on toggle.
      const navBox = await localizedPage.locator('.nav-link').nth(1).boundingBox();
      await localizedPage.mouse.move(navBox.x + navBox.width / 2, navBox.y + navBox.height / 2);
      await localizedPage.waitForFunction(() => document.documentElement.dataset.sidebarPeek === 'true');
      const toggleBox = await localizedPage.locator('#sidebar-toggle').boundingBox();
      await localizedPage.mouse.move(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
      await localizedPage.mouse.click(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
      await settleSidebar();
      assert.equal(await localizedPage.evaluate(() => document.documentElement.dataset.sidebar), 'expanded', `${locale}: clicking toggle while peeking must pin expanded`);
      assert.equal(await localizedPage.evaluate(() => document.documentElement.dataset.sidebarPeek || null), null, `${locale}: pinning expanded must clear peek`);
      await localizedPage.mouse.click(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
      await localizedPage.waitForTimeout(300);
      assert.equal(await localizedPage.evaluate(() => document.documentElement.dataset.sidebar), 'collapsed', `${locale}: clicking toggle again must collapse`);
      assert.equal(await localizedPage.evaluate(() => document.documentElement.dataset.sidebarPeek || null), null, `${locale}: cursor staying on toggle after collapse must not re-open peek`);
    }
    await localized.close();
  }
  results.push(`${locales.length} locales at desktop, 1280x500, tablet and 320px: theme labels translated, visible and contained; Gmail-style sidebar collapse, hover-peek overlay and pin transitions stay stable without layout shift`);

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
