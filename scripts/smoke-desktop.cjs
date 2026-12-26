// Run the compiled Electron app with isolated gateway, config and Chromium profiles.
const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Full-resolution captures and Intel cold starts can outlast the fast smoke run.
const smokeTimeout = process.env.DISPATCH_SMOKE_CAPTURE ? 180000 : 100000;
async function eventually(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(50);
  }
  assert.fail(description);
}

async function checkDock(deck) {
  const { app, BrowserWindow } = require('electron');
  const visible = () => deck.isVisible() && !deck.isMinimized() && app.dock.isVisible();
  const hidden = () => !deck.isVisible() && !app.dock.isVisible();
  await eventually(visible, 'main window should own the Dock icon');
  deck.close();
  await eventually(hidden, 'closing should hide the deck and Dock icon');
  const health = await fetch('http://127.0.0.1:' + process.env.DISPATCH_PORT + '/health');
  assert.equal((await health.json()).status, 'ok');
  const created = once(app, 'browser-window-created');
  await deck.webContents.executeJavaScript('window.dispatchDesktop.showTray()');
  const [, panel] = await created;
  if (panel.webContents.isLoading()) await once(panel.webContents, 'did-finish-load');
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  assert.ok(hidden(), 'opening the tray must not bring back the deck or Dock icon');
  await assert.rejects(panel.webContents.executeJavaScript('window.dispatchDesktop.agents.list()'));
  await panel.webContents.executeJavaScript('window.dispatchDesktop.openDeck()');
  await eventually(visible, 'tray should reopen the deck and Dock icon');
  assert.ok(!panel.isVisible());
  deck.close();
  await eventually(hidden, 'rapid second close should eventually hide the Dock icon');
  app.emit('activate');
  await eventually(visible, 'relaunch should bring back the Dock icon');
  await delay(1250);
  assert.ok(visible(), 'delayed hide must not remove a reopened Dock icon');
}

async function checkTrayGeometry(deck) {
  const { app, BrowserWindow } = require('electron');
  const connection = await deck.webContents.executeJavaScript('window.dispatchDesktop.getConnection()');
  const headers = { Authorization: 'Bearer ' + connection.adminToken, 'Content-Type': 'application/json' };
  const put = async (path, body) => {
    const result = await fetch(connection.baseUrl + '/admin/' + path, {
      method: 'PUT', headers, body: JSON.stringify(body),
    });
    assert.equal(result.status, 200, path);
  };
  const { DEFAULT_SANITIZER_FLAGS } = await import('@dispatch/core');
  // Release all previous fixture bindings before replacing their providers.
  await put('routes', { version: 1, defaultSlotId:'', slots:[] });
  await put('upstreams', { version: 1, upstreams: ['fixture-a', 'fixture-b'].map(id => ({
    id, name: 'Synthetic provider for the miniature tray ' + id, enabled: true,
    protocol: 'openai', networkMode: 'direct', sanitizer: DEFAULT_SANITIZER_FLAGS,
    apiKey: 'synthetic-fixture', baseUrl: 'http://127.0.0.1:1',
  })) });
  const existing = BrowserWindow.getAllWindows().find(item => item !== deck &&
    new URL(item.webContents.getURL()).searchParams.get('mode') === 'tray');
  const created = existing ? null : once(app, 'browser-window-created');
  if (!existing?.isVisible()) await deck.webContents.executeJavaScript('window.dispatchDesktop.showTray()');
  const panel = existing ?? (await created)[1];
  if (panel.webContents.isLoading() || !panel.webContents.getURL()) await once(panel.webContents, 'did-finish-load');
  const contents = panel.webContents;
  contents.setBackgroundThrottling(false);
  assert.deepEqual(panel.getContentSize(), [368, 460]);
  // Let the tray install its storage listeners before the first setting changes.
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await contents.executeJavaScript("!!document.querySelector('.tray-body')")) break;
    await delay(50);
  }
  assert.ok(await contents.executeJavaScript("!!document.querySelector('.tray-body')"), 'tray not mounted');
  for (const count of [4, 14]) {
    await put('routes', { version: 1, defaultSlotId: 'fixture-0',
      slots: Array.from({length: count}, (_, i) => ({
        slotId: 'fixture-' + i, displayName: '合成槽位 / Synthetic miniature tray fixture ' + i,
        maxTokens: 8192, maxOutputTokens: 512, supportsImages: false,
        targets: [{upstreamId: 'fixture-a', model: 'deepseek-v4-1-flash-economy-261017-fixture-' + i},
          {upstreamId: 'fixture-b', model: 'fixture-backup-' + i}],
      })) });
    contents.send('dispatch:refresh-state');
    for (const lang of ['zh', 'en']) for (const theme of ['light', 'dark']) {
      // The deck owns the settings. Back-to-back synthetic storage writes in
      // the tray can race with the previous theme being saved by the deck.
      await deck.webContents.executeJavaScript(`(() => {
        const controls = document.querySelectorAll('.setting-appearance select:not([data-masthead-select])');
        if (controls.length !== 2) throw Error('Missing appearance controls');
        for (const [index, value] of ${JSON.stringify([lang, theme])}.entries()) {
          const field = controls[index];
          if (field.value === value) continue;
          field.value = value;
          field.dispatchEvent(new Event('change', {bubbles:true}));
        }
      })()`);
      const expected = JSON.stringify([lang === 'zh' ? 'zh-CN' : 'en', theme]);
      const appearance = "JSON.stringify([document.documentElement.lang, document.documentElement.dataset.theme])";
      for (const [name, renderer] of [['deck', deck.webContents], ['tray', contents]]) {
        let actual;
        for (let attempt = 0; attempt < 100; attempt++) {
          actual = await renderer.executeJavaScript(appearance);
          if (actual === expected) break;
          await delay(50);
        }
        assert.equal(actual, expected, name + ' did not apply language and theme');
      }
      let result;
      for (let attempt = 0; attempt < 100; attempt++) {
        result = await contents.executeJavaScript(`(() => {
          const body = document.querySelector('.tray-body');
          const list = document.querySelector('.tray-slots');
          const rows = [...document.querySelectorAll('.tray-slot')];
          if (!body || !list || rows.length !== ${count} ||
              document.documentElement.lang !== ${JSON.stringify(lang === 'zh' ? 'zh-CN' : 'en')} ||
              document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) return null;
          // checkDock can leave a rendered four-row window from an earlier config.
          // The count alone is not proof that dispatch:refresh-state was applied.
          if (!rows.every((row, index) => {
            const select = row.querySelector('select');
            return row.querySelector('small')?.textContent === 'deepseek-v4-1-flash-economy-261017-fixture-' + index &&
              select && !select.disabled && select.value === 'fixture-a' && select.options.length === 2 &&
              ['fixture-a', 'fixture-b'].every(id => [...select.options].some(option =>
                option.value === id && !option.disabled &&
                option.textContent.includes('Synthetic provider for the miniature tray ' + id) &&
                option.textContent.includes((id === 'fixture-a' ? 'deepseek-v4-1-flash-economy-261017-fixture-' : 'fixture-backup-') + index)));
          })) return null;
          const box = list.getBoundingClientRect();
          const hit = el => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.height > 0 && el.contains(document.elementFromPoint(b.x + b.width/2, b.y+b.height/2));
          };
          const inside = el => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.left >= box.left && b.right <= box.right;
          };
          const first = rows[0].querySelector('small');
          body.scrollTop = 0;
          const firstHit = hit(rows[0].querySelector('select'));
          body.scrollTop = body.scrollHeight;
          const lastHit = hit(rows.at(-1).querySelector('select'));
          return {
            overflow: document.documentElement.scrollWidth > innerWidth ||
              body.scrollWidth > body.clientWidth || list.scrollWidth > list.clientWidth,
            fits: rows.every(row => inside(row) && inside(row.querySelector('select'))),
            named: rows.every((row, index) => row.querySelector('small').title ===
              'deepseek-v4-1-flash-economy-261017-fixture-' + index),
            ellipsis: getComputedStyle(first).textOverflow === 'ellipsis',
            firstHit, lastHit,
            buttons: [...document.querySelectorAll('.tray-actions button')].map(hit),
          };
        })()`);
        if (result) break;
        await delay(50);
      }
      assert.ok(result, 'tray did not refresh every fixture model and supplier option: ' + count + ' ' + lang + ' ' + theme);
      assert.equal(result.overflow, false);
      for (const check of ['fits', 'named', 'ellipsis', 'firstHit', 'lastHit']) assert.equal(result[check], true, check);
      assert.equal(result.buttons.length, 2);
      assert.ok(result.buttons.every(Boolean), 'both bottom actions must have a visible hit target');
    }
  }
  // Both windows must ignore the second enabled provider until it is eligible.
  const primary = {upstreamId:'fixture-a', model:'fixture-primary'};
  const backup = {upstreamId:'fixture-b', model:'fixture-reserve'};
  const windows = [[deck.webContents, '.pick-primary'], [contents, '.tray-slot']];
  const setTargets = async targets => {
    await put('routes', { version:1, defaultSlotId:'solo', slots:[{
      slotId:'solo', displayName:'Solo', maxTokens:8192, maxOutputTokens:512, supportsImages:false, targets,
    }] });
    for (const [renderer] of windows) renderer.send('dispatch:refresh-state');
  };
  const checkPrimary = async (active, multiple) => {
    for (const [renderer, selector] of windows) {
      let ready;
      for (let attempt = 0; attempt < 100; attempt++) {
        ready = await renderer.executeJavaScript(`(() => {
          const fields = document.querySelectorAll('${selector}');
          if (fields.length !== 1) return false;
          const select = fields[0].querySelector('select');
          const fixed = fields[0].querySelector('[data-primary-static]');
          if (!${multiple}) return !select && fixed && fixed.textContent.includes('fixture-a');
          return !fixed && select && !select.disabled && select.value === '${active}' &&
            select.options.length === 2 && ${JSON.stringify([primary, backup])}.every(target =>
              [...select.options].some(option => option.value === target.upstreamId && !option.disabled &&
                option.textContent.includes(target.upstreamId) && option.textContent.includes(target.model)));
        })()`);
        if (ready) break;
        await delay(50);
      }
      assert.ok(ready, selector + ' should show ' + active + (multiple ? ' with both options' : ' as plain text'));
    }
  };
  await deck.webContents.executeJavaScript("document.querySelector('.rail [data-page=routing]').click()");
  await setTargets([primary]);
  await checkPrimary('fixture-a', false);
  await setTargets([primary, backup]);
  await checkPrimary('fixture-a', true);
  for (const [renderer, selector] of windows) {
    const next = renderer === contents ? 'fixture-a' : 'fixture-b';
    await renderer.executeJavaScript(`(() => {
      const field = document.querySelector('${selector} select');
      field.value = '${next}';
      field.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await checkPrimary(next, true);
  }
  await contents.executeJavaScript('window.dispatchDesktop.openDeck()');
  console.log('Tray geometry: 368×460, 4/14 slots, zh/en, light/dark passed; refresh of existing tray=' + !!existing);
}

async function launch() {
  const listener = require('node:net').createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  listener.close();
  const root = mkdtempSync(join(tmpdir(), 'dispatch-smoke-'));
  try {
    const config = join(root, 'config.json');
    writeFileSync(config, '{}');
    const env = {
      DISPATCH_CONFIG_PATH: config,
      DISPATCH_PORT: String(port),
      DISPATCH_DATA_DIR: join(root, 'data'),
      DISPATCH_UI_DEV_URL: '',
      DISPATCH_RESTART_DRY_RUN: '1',
      DISPATCH_SMOKE_GATEWAY: '1',
      DISPATCH_SMOKE_CAPTURE: process.env.DISPATCH_SMOKE_CAPTURE || '',
    };
    const desktopRequire = createRequire(join(__dirname, '../apps/desktop/package.json'));
    const electron = desktopRequire('electron');
    const args = [__filename, '--user-data-dir=' + join(root, 'profile'), '--disable-gpu'];
    // Launch the bundle as Finder does. Directly spawning its executable on macOS
    // can leave Chromium helpers waiting after the application emits "quit".
    const mac = process.platform === 'darwin';
    const child = require('node:child_process').spawnSync(
      mac ? '/usr/bin/open' : electron,
      mac ? [
        '-n', '-W', join(electron, '../../..'),
        ...Object.entries(env).flatMap(([key, value]) => ['--env', key + '=' + value]),
        '--args', ...args,
      ] : args,
      {
        stdio: 'inherit',
        timeout: smokeTimeout + 15000,
        killSignal: 'SIGKILL',
        env: { ...process.env, ...env },
      },
    );
    const evidence = join(root, 'native-evidence');
    if (existsSync(evidence)) console.log(readFileSync(evidence, 'utf8').trimEnd());
    const failure = join(root, 'failure');
    if (existsSync(failure)) throw Error(readFileSync(failure, 'utf8'));
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    assert.equal(readFileSync(config,'utf8'), '{}');
    assert.equal(readFileSync(join(root, 'passed'), 'utf8'), process.platform);
    console.log('Desktop gateway smoke passed on', process.platform, process.arch);
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  }
}

async function smoke() {
  const { app, ipcMain } = require('electron');
  assert.ok(process.env.DISPATCH_CONFIG_PATH && process.env.DISPATCH_DATA_DIR && process.env.DISPATCH_PORT);
  const chromiumProfile = join(process.env.DISPATCH_DATA_DIR, '..', 'profile');
  mkdirSync(chromiumProfile, {recursive:true, mode:0o700});
  app.setPath('userData',chromiumProfile);
  app.setPath('sessionData',chromiumProfile);
  assert.equal(app.getPath('userData'),chromiumProfile);
  assert.equal(app.getPath('sessionData'),chromiumProfile);
  const evidence = line => appendFileSync(join(process.env.DISPATCH_DATA_DIR, '..', 'native-evidence'), line + '\n');
  evidence('Fresh Electron profile and session storage verified');
  // Check that the removed APIs cannot be reached from either renderer.
  const channels = new Set();
  const registeredHandle = ipcMain.handle;
  ipcMain.handle = function (channel, handler) {
    channels.add(channel);
    return registeredHandle.call(this, channel, handler);
  };
  mkdirSync(process.env.DISPATCH_DATA_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(join(process.env.DISPATCH_DATA_DIR, 'desktop-prefs.json'), '{"autoCheckUpdates":false}');
  // This script runs as Electron's entry point, so supply the desktop package version.
  const current = require('../apps/desktop/package.json').version;
  app.getVersion = () => current;
  // Exercise the packaged code path on macOS with the same resources as electron-builder.
  let dockImage;
  if (process.platform === 'darwin') {
    const { cpSync } = require('node:fs');
    const resources = join(process.env.DISPATCH_DATA_DIR, '..', 'Resources');
    cpSync(join(__dirname, '../apps/desktop/branding'), join(resources, 'branding'), { recursive: true });
    cpSync(join(__dirname, '../packages/ui/dist'), join(resources, 'ui'), { recursive: true });
    Object.defineProperty(process, 'resourcesPath', { value: resources });
    Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
    const setIcon = app.dock.setIcon.bind(app.dock);
    app.dock.setIcon = (image) => {
      dockImage = image;
      setIcon(image);
    };
  }
  const firstWindow = once(app, 'browser-window-created');
  await import('../apps/desktop/dist/main.js');
  const [, window] = await firstWindow;
  ipcMain.handle = registeredHandle;
  if (process.platform === 'darwin') {
    Object.defineProperty(app, 'isPackaged', { value: false });
    const expected = join(process.resourcesPath, 'branding', 'DispatchDock.png');
    assert.equal(dockImage, expected, 'packaged app should refresh its running Dock tile');
    assert.equal(require('electron').nativeImage.createFromPath(expected).isEmpty(), false);
  }
  const wc = window.webContents;
  // Keep this isolated renderer painting even when macOS occludes the deck.
  wc.setBackgroundThrottling(false);
  if (wc.isLoading() || !wc.getURL()) await once(wc, 'did-finish-load');
  const evaluate = async (code) => {
    try { return await wc.executeJavaScript(code); }
    catch (error) {
      if (process.env.DISPATCH_SMOKE_CAPTURE) writeFileSync(join(process.env.DISPATCH_SMOKE_CAPTURE, 'renderer-error.png'), (await wc.capturePage()).toPNG());
      // Include the call site, never the evaluated source or its arguments.
      throw new Error('Renderer failed during desktop check', {cause:error});
    }
  };
  const wait = async (selector) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (process.env.DISPATCH_SMOKE_CAPTURE) writeFileSync(join(process.env.DISPATCH_SMOKE_CAPTURE, 'failure.png'), (await wc.capturePage()).toPNG());
    const visible = await evaluate("Array.from(document.querySelectorAll('[role=dialog], .release-welcome, .notice-bar, [data-page][aria-current], .route-toolbar'),e=>[e.className,e.getAttribute('data-page')])");
    const state = await evaluate(`({
      page: document.visibilityState, focused: document.hasFocus(), active: document.activeElement?.tagName,
    })`);
    throw Error('Missing desktop control: ' + selector + ' ' + JSON.stringify(visible)
      + ' visible=' + window.isVisible() + ' windowFocus=' + window.isFocused()
      + ' renderer=' + JSON.stringify(state));
  };
  async function click(selector) {
    // Resolve and click in the same renderer turn. A snapshot refresh can replace a
    // row or temporarily disable its action between two separate IPC calls.
    for (let i = 0; i < 100; i++) {
      if (await evaluate('(() => {const item=document.querySelector(' + JSON.stringify(selector) +
        ');if(!item || item.matches(":disabled"))return false;item.click();return true})()')) return;
      await delay(100);
    }
    throw Error('Inactive desktop control: ' + selector);
  }
  // A fully occluded macOS window hides installation dialogs by design.
  const visibleDeck = async () => {
    assert.ok(window.isVisible() && !window.isMinimized(), 'The desktop should be open');
    for (let i=0;i<50 && await evaluate('document.hidden');i++) await delay(100);
    assert.equal(await evaluate('document.visibilityState'),'visible','Release prompt needs an unoccluded window');
  };
  const capture = async name => {
    if (!process.env.DISPATCH_SMOKE_CAPTURE) return;
    await visibleDeck();
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await delay(350);
    writeFileSync(join(process.env.DISPATCH_SMOKE_CAPTURE, name + '.png'), (await wc.capturePage()).toPNG());
  };
  // Compare only matching viewports. The image is scaled beyond its visible crop.
  const headers = new Map();
  const checkHeader = async (page) => {
    if (page) await wait('.rail [data-page=' + page + '][aria-current=page]');
    await wait('.deskbar .dispatch-masthead');
    const layout = await evaluate(`(async () => {
      const bar = document.querySelector('.workspace-body .deskbar');
      const img = bar.querySelector('img[data-agent-banner=dispatch]');
      const capsule = bar.querySelector(".dispatch-masthead [data-telemetry-capsule]");
      await Promise.all([img?.decode(), document.fonts.ready]);
      const nav = document.querySelector('.rail [aria-current=page] .nav-title');
      const title = bar.querySelector('h1');
      const bounds = bar.getBoundingClientRect();
      const parts = [bar.querySelector('.fold-rail'), title, bar.querySelector('.dispatch-masthead'),
        bar.querySelector('.jump-trigger')];
      const diag = document.querySelector('.rail nav .diag-trigger');
      const health = diag?.getBoundingClientRect();
      const failures = [];
      if (bar.querySelector('.diag-trigger') || !health || !health.height || health.bottom > innerHeight || health.left < 0)
        failures.push('health not in sidebar');
      if (!title?.textContent.trim() || title.textContent.trim() !== nav?.textContent.trim()) failures.push('section title');
      if (document.querySelector('.deskbar .desk-sections, .desk-hero-art') ||
          bar.querySelectorAll('.dispatch-masthead img[data-agent-banner=dispatch], .dispatch-masthead [data-telemetry-capsule]').length !== 1) failures.push('structure');
      if ((img && (!img.naturalWidth || !img.naturalHeight)) || ![img || capsule,...parts].every(el =>
        el && el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && el.offsetWidth && el.offsetHeight))
        failures.push('hidden header item');
      if (failures.length) return {failures};
      const boxes = parts.map(el => el.getBoundingClientRect());
      if (boxes.some(r => r.left < bounds.left-1 || r.right > bounds.right+1 || r.top < bounds.top-1 || r.bottom > bounds.bottom+1) ||
          bounds.top < -1 || bounds.bottom > innerHeight+1 || bounds.left < -1 || bounds.right > innerWidth+1) failures.push('clipping');
      if (boxes.some((box,i) => i && box.left < boxes[i-1].right-1)) failures.push('overlap');
      const [, , portrait, jump] = boxes;
      const cx = portrait.x + portrait.width/2, cy = portrait.y + portrait.height/2;
      const art = (img || capsule).getBoundingClientRect();
      if (capsule && (Math.abs(art.x + art.width/2 - cx) > 1 || Math.abs(art.y + art.height/2 - cy) > 1))
        failures.push('capsule alignment');
      if (cx < art.left || cx > art.right || cy < art.top || cy > art.bottom) failures.push('empty portrait crop');
      return {failures, key:[innerWidth,innerHeight,document.documentElement.lang,parts[0].ariaExpanded].join('/'),
        metrics:{height:bounds.height,cx,cy,jumpX:jump.x,jumpY:jump.y,healthX:health.x,healthY:health.y}};
    })()`);
    const label = page;
    assert.deepEqual(layout.failures, [], label + ' header: ' + layout.failures.join(', '));
    if (!headers.has(layout.key)) headers.set(layout.key, layout.metrics);
    const reference = headers.get(layout.key);
    for (const [name, value] of Object.entries(layout.metrics)) {
      assert.ok(Math.abs(value - reference[name]) <= 1, label + ' header ' + name + ' shifted from ' + reference[name] + ' to ' + value);
    }
  };
  const visibleText = async selector => {
    const text = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el?.checkVisibility({visibilityProperty:true}) && el.offsetWidth && el.offsetHeight ? el.innerText : '';
    })()`);
    assert.ok(text.trim(), 'Expected visible text on ' + selector);
    return text.trim().replace(/\s+/g,' ');
  };

  assert.equal(await evaluate('window.dispatchDesktop.agents.sandbox'), true);
  assert.deepEqual([...channels].filter(ch => /:(dispatch|pool-|research|study)/.test(ch)), []);
  assert.deepEqual(await evaluate('Object.keys(window.dispatchDesktop).filter(k => /^(dispatch|research|study|.*PoolSync)/.test(k))'), []);
  for (const name of ['dispatch-project','dispatch-clients.json','client-grants','dispatch-personal-key.json','dispatch-pool.json']) {
    assert.equal(existsSync(join(process.env.DISPATCH_DATA_DIR, name)), false, name);
  }
  await wait('dialog[open] [data-guide=welcome]');
  await wait('[data-page=ecosystem][aria-current=page]');
  assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"),1);
  await capture('welcome');
  await click('[data-guide=later]');
  await wait('[data-guide=resume][data-path=welcome]');
  await click('[data-guide=skip]');
  await wait('.rail .diag-trigger');
  await checkHeader('ecosystem');
  await wait('[data-agent=access][aria-busy=false]');
  await capture('start');
  assert.doesNotMatch(await evaluate("document.querySelector('[data-gateway=access]').textContent"), /[:：0-9]/);
  await click('[data-gateway=access]');
  await wait('.client-manual:not([hidden])');
  await capture('manual-access');
  await click('.client-switch [data-agent=overview]');
  await wait('[data-agent=access][aria-busy=false]');
  assert.equal(await evaluate("!!document.querySelector('[data-agent=routes]')"),false);
  assert.equal(await evaluate("!!document.querySelector('.modal-card[role=dialog]')"),false);
  // Keep all diagnostics on this profile's local fixtures. Hold the first response
  // so that closing and reopening during an active scan is deterministic.
  await evaluate(`(() => {
    const request = window.fetch;
    window.scanBodies = [];
    window.fetch = async (url, options) => {
      if (String(url).endsWith('/admin/diagnostics/run')) {
        window.scanBodies.push(JSON.parse(options.body));
        if (window.scanBodies.length===1) await new Promise(resolve=>window.releaseScan=resolve);
        if (window.scanBodies.length===3) return new Response('', {status:503});
      }
      return request(url,options);
    };
  })()`);
  await click('.rail .diag-trigger');
  await wait('[data-diagnostic-notice]');
  assert.equal(await evaluate("!!document.querySelector('.modal-card input[type=checkbox]')"),false);
  await capture('health-first');
  await click('.modal-card .modal-header .icon-button');
  await click('.rail [data-page=routing]');
  await checkHeader('routing');
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.rail [data-page]'), e=>e.dataset.page).sort()"),
    ['capabilities','ecosystem','inspector','routing','settings','upstreams']);
  const { baseUrl, adminToken } = await evaluate('window.dispatchDesktop.getConnection()');
  assert.equal(baseUrl, 'http://127.0.0.1:' + process.env.DISPATCH_PORT);
  let hits = 0;
  const imageChecks = [];
  const fixture = require('node:http').createServer(async (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({data:[{id:'demo-chat'},{id:'demo-draft'}]}));
      return;
    }
    hits++;
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const {model,messages} = JSON.parse(payload);
    if (model==='demo-chat' && payload.includes('fixture-server-rejection')) {
      res.writeHead(503).end('Unavailable');
      return;
    }
    const input = messages?.flatMap(m => Array.isArray(m.content) ? m.content : []).find(c => c.type === 'image_url');
    if (input) {
      imageChecks.push(model);
      res.setHeader('content-type','application/json');
      if (model !== 'demo-draft' && model !== 'demo-auto') {
        res.statusCode = 400;
        res.end(JSON.stringify({error:{message:'This model does not support image inputs.'}}));
        return;
      }
      // Decode the random local probe. A generic HTTP 200 must never earn a recommendation.
      const png = Buffer.from(input.image_url.url.split(',')[1], 'base64');
      let text = '';
      for (let i=8; i<png.length; i+=12+png.readUInt32BE(i)) {
        if (png.toString('ascii',i+4,i+8)!=='IDAT') continue;
        const scanlines=require('node:zlib').inflateSync(png.subarray(i+8,i+8+png.readUInt32BE(i)));
        for (const y of [16,48,80]) for (const x of [16,48,80]) text+='RGBY'[scanlines[y*97+1+x]];
        break;
      }
      res.end(JSON.stringify({model,choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}]}));
      return;
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({
      model,
      choices: [{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],
      usage: {prompt_tokens:24,completion_tokens:8,total_tokens:32},
    }));
  });
  fixture.listen(0,'127.0.0.1');
  await once(fixture,'listening');
  try {
    const put = async (path, data) => {
      const result = await fetch(baseUrl + '/admin/' + path, {
        method: 'PUT', headers: {'Content-Type':'application/json', Authorization:'Bearer ' + adminToken},
        body: JSON.stringify(data),
      });
      assert.equal(result.status, 200, path);
    };
    const { DEFAULT_SANITIZER_FLAGS } = await import('@dispatch/core');
    await put('upstreams', {version:1,upstreams:[{
      id:'fixture',name:'本机模拟服务',protocol:'openai',networkMode:'direct',enabled:true,
      sanitizer:DEFAULT_SANITIZER_FLAGS,apiKey:'synthetic-secret',baseUrl:'http://127.0.0.1:' + fixture.address().port,
    }]});
    await put('routes', {version:1,defaultSlotId:'chat',slots:['chat','draft','backup'].map(id => ({
      slotId:id,displayName:id,maxTokens:8192,maxOutputTokens:512,supportsImages:false,
      targets:[{upstreamId:'fixture',model:'demo-' + id}],
    }))});

    const nativeConfig = process.env.DISPATCH_CONFIG_PATH;
    assert.equal(nativeConfig,join(process.env.DISPATCH_DATA_DIR,'..','config.json'));
    const gateway = async (path, body, status = 200) => {
      const response = await fetch(baseUrl + '/admin/takeover/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {'Content-Type':'application/json',Authorization:'Bearer '+adminToken},
        body: body && JSON.stringify(body),
      });
      assert.equal(response.status, status, path);
      return response.json();
    };
    const state = await gateway('status');
    assert.equal(state.configPath,nativeConfig);
    assert.equal((await gateway('apply',{})).status,'bridged');
    const managed = readFileSync(nativeConfig,'utf8');
    const edited = JSON.stringify({...JSON.parse(managed), extra:'preserve me'});
    writeFileSync(nativeConfig,edited);
    assert.equal((await gateway('status')).status,'external_drift');
    await gateway('restore',{source:'previous'},409);
    assert.equal(readFileSync(nativeConfig,'utf8'),edited);
    writeFileSync(nativeConfig,managed);
    await gateway('restore',{source:'previous'});
    assert.equal(readFileSync(nativeConfig,'utf8'),'{}');
    evidence('Isolated takeover, conflict detection, byte-for-byte recovery verified');
    wc.send('dispatch:refresh-state');
    await wait('[data-slot=chat]');
    const setField = (selector,value,tag='HTMLTextAreaElement') => evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(${tag}.prototype,'value').set.call(field,${JSON.stringify(value)});
      field.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    // Exercise the real deck and main process against synthetic, user-scoped client files.
    const agentHome = join(process.env.DISPATCH_DATA_DIR, 'agent-sandbox');
    const support = process.platform === 'darwin' ? 'Library/Application Support' :
      process.platform === 'win32' ? 'AppData/Local' : '.config';
    const examples = {
      '.claude/settings.json':'{"theme":"dark"}\n', '.codex/config.toml':'model="old"\n',
      '.gemini/settings.json':'{}', '.config/opencode/opencode.jsonc':'{ // preserve\n "providers":{} }',
      '.pi/agent/models.json':'{"providers":{}}', '.grok/config.toml':'[models]\ndefault = "old"\n',
      [(process.platform === 'win32' ? 'AppData/Local/hermes' : '.hermes') + '/config.yaml']:'model: old\n',
      [support + '/Claude/claude_desktop_config.json']:'{"deploymentMode":"1p"}',
    };
    for (const [path, body] of Object.entries(examples)) {
      require('node:fs').mkdirSync(require('node:path').dirname(join(agentHome,path)), {recursive:true});
      writeFileSync(join(agentHome,path), body);
    }
    await click('[data-page=ecosystem]');
    await wait('[data-agent=sandbox]');
    await checkHeader('ecosystem');
    const listAgents = () => evaluate('window.dispatchDesktop.agents.list()');
    assert.equal((await listAgents()).filter(a=>a.detected).length,8);
    const one = '[data-agent-row=claude]';
    await wait(one+'[data-client-state=off]');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('[data-agent-row=claude] [role=switch]'),b=>[b.getAttribute('aria-checked'),b.textContent.trim()])"),[['false','']]);
    await click(one + ' [data-agent=gateway][role=switch][aria-checked=false]');
    await wait('[data-agent-plan=claude][data-eligible=true]');
    assert.match(await visibleText('[data-agent=confirm]'), /^接管$|^Take over$/i);
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    await capture('agent-plan');
    await click('.agent-catalog summary');
    await wait('.agent-catalog[open] [data-agent=model]');
    assert.equal(await evaluate("document.querySelectorAll('.agent-catalog-list code').length"),3);
    await capture('agent-catalog');
    await click('[data-agent=cancel]');
    const currentFile = join(agentHome,'.claude/settings.json');
    assert.ok(readFileSync(currentFile,'utf8') === examples['.claude/settings.json'], 'Cancel changed the client file');
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    await click(one + ' [data-agent=gateway][role=switch][aria-checked=false]');
    await click('[data-agent=confirm]:enabled');
    await wait(one + '[data-state=managed]');
    assert.equal((await listAgents()).find(a=>a.id==='claude').verified,false);
    const secret = JSON.parse(readFileSync(currentFile,'utf8')).env.ANTHROPIC_AUTH_TOKEN;
    assert.ok(secret && !JSON.stringify(await listAgents()).includes(secret));
    const access = async () => (await fetch(baseUrl + '/v1/models',{headers:{Authorization:'Bearer '+secret}})).status;
    assert.equal(await access(),200);
    assert.equal((await listAgents()).find(a=>a.id==='claude').verified,false);
    const listed = await (await fetch(baseUrl + '/v1/models',{headers:{Authorization:'Bearer '+secret}})).json();
    const exported = JSON.parse(readFileSync(currentFile,'utf8')).modelPicker.options.map(row=>row.model);
    assert.deepEqual(exported,listed.data.map(row=>row.id));
    assert.equal(exported.length,3);

    await wait(one+'[data-client-state=gateway] [data-agent=gateway][role=switch][aria-checked=true]');
    const beforeChat = hits;
    const chat = await fetch(baseUrl + '/v1/chat/completions',{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret},
      body:JSON.stringify({model:'chat',messages:[{role:'user',content:'Reply OK.'}]}),
    });
    assert.equal(chat.status,200);
    assert.equal((await chat.json()).choices[0].message.content,'OK');
    assert.equal(hits-beforeChat,1,'a normal single-model request must be sent once');
    await click(one+' [data-agent=gateway][role=switch][aria-checked=true]');
    await click('[data-agent=confirm]:enabled');
    await wait(one+'[data-client-state=off]');
    assert.equal(readFileSync(currentFile,'utf8'),examples['.claude/settings.json']);
    assert.notEqual(await access(),200);
    evidence('Client cancel, enable, single request, restore and credential revocation verified');
    const inputValue = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').value');
    const chooseValue = (selector,value) => evaluate('(() => { const el=document.querySelector('+JSON.stringify(selector)+');el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true})); })()');
    await click('[data-page=routing]');
    await wait('[data-slot=chat]');
    assert.equal(await evaluate("!!document.querySelector('[data-section-page]')"),false);
    await click('.ordered-list .new-route');
    await wait('.slot-chooser [data-type=group]');
    await capture('slot-new');
    const singleName = '.modal-card .slot-display-name input';
    const groupName = '.group-editor .group-fields label:first-child input';
    await click('.slot-chooser [data-type=single]');
    await wait(singleName);
    await setField(singleName,'日常对话','HTMLInputElement');
    assert.equal(await evaluate('document.querySelector(".modal-card .slot-display-name").textContent.includes("Antigravity")'),false);
    await capture('slot-single');
    const relayAdvanced = '[data-slot-advanced]';
    const relayModel = '[data-vision-fallback] .group-model-field select';
    await chooseValue('.modal-card .form-grid > label:nth-child(2) select', 'fixture');
    await wait('.modal-card .modal-footer .primary-button:enabled');
    await wait(relayAdvanced + ':not([open])');
    await capture('slot-vision-default');
    assert.deepEqual(imageChecks, []);
    assert.equal(await evaluate("document.querySelector('[data-vision-auto]').checked"),true);
    assert.match(await visibleText('[data-vision-auto-note]'), /合成图.*计费|synthetic image.*Charges/i);
    await click(relayAdvanced + ' summary');
    await click('[data-vision-auto]');
    await click('[data-vision-probe-primary]');
    await wait('[data-vision-fallback] [role=status]');
    await wait('[data-vision-probe-primary]:enabled');
    await chooseValue('[data-fallback-mode=vision]','local');
    await wait('[data-vision-probe-relay]:enabled');
    assert.match(await evaluate("document.querySelector('[data-vision-fallback]').textContent"), /拒收图片|rejected images|image rejection/i);
    assert.deepEqual(imageChecks, ['demo-chat']);
    await click('[data-vision-probe-relay]');
    await wait('[data-vision-recommend]:enabled');
    assert.deepEqual(imageChecks, ['demo-chat','demo-draft']);
    assert.equal(await evaluate("!!document.querySelector('[data-vision-recipient]')"), false);
    await capture('slot-vision-recommend');
    await click('[data-vision-recommend]');
    await wait('[data-vision-recipient]');
    assert.match(await evaluate("document.querySelector('[data-vision-recipient]').textContent"), /demo-draft/);
    await chooseValue('[data-fallback-mode=vision]','off');
    await wait('[data-vision-fallback]:not(:has([data-vision-provider]))');
    evidence('Vision checks: rejected text primary, verified relay with synthetic image, explicit selection only');
    await chooseValue('[data-fallback-mode=vision]','local');
    await wait('.modal-card .modal-footer .primary-button:disabled');
    await chooseValue('[data-vision-provider]', 'fixture');
    await wait(relayModel + ':enabled');
    await chooseValue(relayModel, 'demo-draft');
    await wait('.modal-card .modal-footer .primary-button:enabled');
    assert.equal(await inputValue(relayModel), 'demo-draft');
    assert.match(await evaluate("document.querySelector('[data-vision-recipient]').textContent"), /本机模拟服务.*demo-draft/);
    await capture('slot-vision-relay');
    evidence('Single slot vision relay validated provider, model selection and save guard');
    await click('[data-back-type]');
    await click('.slot-chooser [data-type=group]');
    await wait('.group-editor[open] [data-back-type]');
    await setField(groupName,'协作示例','HTMLInputElement');
    await setField('.group-editor .group-fields label:nth-child(2) input','example-group','HTMLInputElement');
    await chooseValue('.group-primary [data-provider]', 'fixture');
    await click('.group-editor [data-vision-recommend]');
    await wait('[data-kind=vision] [data-vision-group-advanced]:not([open])');
    assert.match(await evaluate("document.querySelector('[data-vision-group-summary]').textContent"), /识图后交给主模型.*仅当前含图轮次|Describe images for the primary model/i);
    assert.match(await evaluate("document.querySelector('[data-vision-group-summary] + small').textContent"), /(?:收图|Receives images).*demo-draft.*(?:实测支持|Verified|Supported)/i);
    await capture('group-vision-recommend');
    await click('[data-kind=vision] [data-role-delete]');
    const addRole = '.group-editor [data-add=auxiliary]';
    await click(addRole);
    await wait('[data-role-id] [data-provider]');
    await chooseValue('[data-role-id] [data-provider]', 'fixture');
    await chooseValue('[data-role-kind]','custom');
    await wait('[data-role-label]');
    await setField('[data-role-label]','文档校对','HTMLInputElement');
    await wait('.group-editor .modal-footer .primary-button:disabled');
    await setField('[data-role-keywords]','校对，错别字','HTMLInputElement');
    await wait('.group-editor .modal-footer .primary-button:enabled');
    const beforePreview = hits;
    await click('[data-role-match-preview] summary');
    await setField('[data-role-match-input]', '找错别字', 'HTMLInputElement');
    assert.match(await visibleText('[data-role-match-result]'), /文档校对.*错别字/);
    await setField('[data-role-match-input]', '润色文章', 'HTMLInputElement');
    assert.match(await visibleText('[data-role-match-result]'), /交给主模型|primary model/i);
    assert.equal(hits, beforePreview);
    await click('[data-role-match-preview] summary');
    await capture('slot-group');
    await click(addRole);
    await wait('[data-kind=custom] + [data-kind=custom] [data-role-delete]');
    assert.equal(await evaluate('document.querySelectorAll("[data-kind=executor]").length'), 0);
    await chooseValue('[data-kind=custom] + [data-kind=custom] [data-role-kind]', 'executor');
    await wait('[data-kind=executor] [data-role-delete]');
    await chooseValue('[data-kind=executor] [data-role-kind]', 'vision');
    await wait('[data-kind=vision] [data-vision-group-advanced]:not([open])');
    assert.match(await evaluate("document.querySelector('[data-vision-group-summary]').textContent"), /识图后交给主模型.*仅当前含图轮次|Describe images for the primary model/i);
    await click('[data-vision-group-advanced] summary');
    await wait('[data-vision-group-advanced][open]');
    assert.equal(await inputValue('[data-vision-mode]'), 'relay');
    assert.equal(await inputValue('[data-vision-scope]'), 'latest');
    await click('[data-kind=vision] [data-role-delete]');
    await click('.group-editor [data-back-type]');
    await click('[data-type=single]');
    await wait(singleName);
    assert.equal(await inputValue(singleName), '日常对话');
    await click(relayAdvanced + ' summary');
    assert.equal(await inputValue(relayModel), 'demo-draft');
    await chooseValue('[data-fallback-mode=vision]','global');
    await click('[data-back-type]');
    await click('[data-type=group]');
    await wait('.group-editor[open]');
    assert.equal(await inputValue(groupName), '协作示例');
    assert.equal(await inputValue('[data-role-label]'), '文档校对');
    await click('.group-editor .modal-footer .primary-button:enabled');
    await wait('[data-slot=example-group][aria-pressed=true] .group-badge');
    await wait('[data-slot=chat]');
    await click('.sort-list');
    await click('.ordered-list .work-label .icon-button:first-child');
    await wait('.ordered-list .work-row:nth-of-type(3)[data-slot=example-group]');
    await click('.sort-list');
    await capture('model-groups');
    evidence('Unified gateway catalog shows models and groups, counts all four slots and moves groups past a single model.');
    await click('[data-slot=draft]');
    const beforeCombined = hits;
    const previousImages = imageChecks.length;
    const probeSize = () => evaluate("['.test-route','.route-detail'].map(sel=>document.querySelector(sel).getBoundingClientRect().height)");
    const initialSize = await probeSize();
    await click('.test-route:enabled');
    await wait('.test-route [data-probe-label]');
    assert.equal(await evaluate("!!document.querySelector('.modal-card, dialog[open]')"),false);
    assert.match(await visibleText('.test-route'), /图文通过|Both passed/i);
    await capture('combined-probe');
    assert.deepEqual(await probeSize(),initialSize);
    assert.equal(await evaluate("!!document.querySelector('[data-inline-probe]')"), false);
    await click('.slot-key .extra');
    await click('[data-open-probe]');
    assert.match(await visibleText('[data-inline-probe]'), /文字测试[\s\S]*图片测试[\s\S]*已验证原生识图|Text[\s\S]*Image[\s\S]*Native vision verified/i);
    await click('dialog:has([data-inline-probe]) .routing-heading button');
    assert.equal(hits - beforeCombined, 2);
    assert.deepEqual(imageChecks.slice(previousImages), ['demo-draft']);
    await click('[data-slot=chat]');
    assert.match(await visibleText('.test-route'), /一键测试|Test model/i);
    await click('[data-slot=draft]');
    assert.match(await evaluate("document.querySelector('.test-route').title"), /复测|Retest/i);
    assert.equal(await evaluate("!!document.querySelector('[data-edit-backup],[data-edit-image]')"),false);
    await click('.edit-route');
    await click('[data-slot-advanced] > summary');
    await wait('[data-open-fallback=vision]');
    await wait('[data-open-fallback=failure]');
    await capture('single-advanced');
    await chooseValue('[data-fallback-mode=failure]','local');
    await wait('.modal-card [data-slot-backups] [data-add-backup]');
    await click('.modal-card .modal-header .icon-button');
    await click('[data-edit-thinking]');
    await wait('[data-slot-thinking][open]');
    await capture('thinking');
    await click('.modal-card .modal-header .icon-button');
    await click('[data-slot=example-group]');
    await click('[data-edit-backup]');
    await wait('.group-editor [data-slot-backups][open] [data-add-backup]');
    await click('[data-add-backup]');
    await wait('[data-slot-backups] .target > select');
    assert.equal(await inputValue('[data-slot-backups] .target > select'),'');
    await wait('.group-editor .modal-footer .primary-button:disabled');
    await click('[data-slot-backups] .target .text-button');
    await wait('.group-editor .modal-footer .primary-button:enabled');
    await click('.group-editor .modal-header .icon-button');
    assert.equal(hits - beforeCombined, 2);
    evidence('Inline combined result, per-slot retest status, local keyword preview and direct image/backup editing');
    await click('.rail [data-page=ecosystem]');
    await click('.client-switch [data-agent=manual]');
    await click('[data-create-key]');
    await wait('[data-key-scope]');
    assert.equal(await inputValue('[data-key-scope]'),'all');
    await capture('catalog-key');
    await chooseValue('[data-key-scope]','selected');
    await wait('.client-slot-options input');
    assert.equal(await evaluate("document.querySelectorAll('.client-slot-options input').length"),4);
    await click('dialog:has(.client-guide) .routing-heading button');
    await click('.client-switch [data-agent=overview]');
    await click('.rail [data-page=routing]');
    await click('[data-slot=draft]');
    await wait('.test-route [data-probe-label]');
    assert.equal(await evaluate("!!document.querySelector('[data-inline-probe]')"), false);
    await wait('.ordered-list .work-row:nth-of-type(3)[data-slot=example-group]');
    await click('[data-slot=example-group]');
    await click('.edit-route');
    await wait('.group-editor[open]:not(:has([data-back-type])) [data-role-id]');
    assert.equal(await inputValue(groupName), '协作示例');
    assert.equal(await inputValue('[data-role-label]'), '文档校对');
    assert.match(await inputValue('[data-role-keywords]'),/错别字/);
    await click('[data-role-delete]');
    assert.equal(await evaluate("!!document.querySelector('[data-role-id]')"),false);
    await click('.group-editor .modal-header .icon-button');
    // An explicitly saved new primary is checked in the background, once. No manual probe.
    const checksBeforeSave = imageChecks.length;
    await click('.ordered-list .new-route');
    await click('.slot-chooser [data-type=single]');
    await wait(singleName);
    await chooseValue('.modal-card .form-grid > label:nth-child(2) select', 'fixture');
    await chooseValue('.modal-card .form-grid > label:nth-child(3) select', '__manual__');
    await setField('.modal-card .form-grid > label:nth-child(3) input', 'demo-auto', 'HTMLInputElement');
    await wait('[data-vision-auto-note]');
    assert.equal(await inputValue(singleName),'demo-auto');
    await capture('single-editor');
    assert.equal(imageChecks.length, checksBeforeSave);
    await click('.modal-card .modal-footer .primary-button:enabled');
    await wait('[data-slot=demo-auto][aria-pressed=true]');
    await wait('.route-detail[data-native-verified=true]');
    await capture('automatic-verified');
    await click('.edit-route');
    await wait('[data-primary-vision]');
    assert.equal(await evaluate("!!document.querySelector('[data-vision-auto-note]')"), false);
    await setField(singleName,'已验证的模型','HTMLInputElement');
    await click('.modal-card .modal-footer .primary-button:enabled');
    // The selected row predates the rename. Wait for the save to close the editor.
    await wait('body:not(:has(.modal-card[role=dialog])) [data-slot=demo-auto][aria-pressed=true]');
    assert.match(await visibleText('[data-slot=demo-auto]'), /已验证的模型/);
    assert.deepEqual(imageChecks.slice(checksBeforeSave), ['demo-auto']);
    evidence('New primary auto-verified once on save. A rename did not issue a second request.');
    const beforeUpgrade = hits;
    await click('.edit-route');
    await click('[data-slot-advanced] > summary');
    await click('[data-upgrade-slot]');
    await wait('.group-editor[open] [data-back-single]');
    assert.equal(await inputValue(groupName),'已验证的模型');
    assert.equal(await inputValue('.group-editor .group-fields label:nth-child(2) input[readonly]'),'demo-auto');
    await click('[data-back-single]');
    await wait(singleName);
    assert.equal(await inputValue(singleName),'已验证的模型');
    await click('[data-slot-advanced] > summary');
    await click('[data-upgrade-slot]');
    await click('.group-editor .modal-footer .primary-button:enabled');
    await wait('body:not(:has(dialog.group-editor[open])) [data-slot=demo-auto][aria-pressed=true] .group-badge');
    assert.equal(hits, beforeUpgrade);
    evidence('Single model converted to a group, preserving its client ID and without another upstream call.');

    for (const page of ['upstreams','capabilities','inspector','settings']) {
      await click('.rail [data-page='+page+']');
      await checkHeader(page);
      await capture(page);
      if (page==='upstreams') {
        const beforeTemplates = hits;
        await click('[data-add-provider]');
        await wait('[data-provider-preset]');
        await chooseValue('[data-provider-preset]','mimo-plan');
        await wait('.modal-card .tab-badge');
        await setField('.modal-card input[type=password]','synthetic-typed-key','HTMLInputElement');
        await chooseValue('[data-provider-preset]','ark-coding');
        assert.equal(await inputValue('.modal-card input[type=password]'),'');
        assert.equal(await inputValue('.modal-card .form-grid > label:nth-child(4) input'),'https://ark.cn-beijing.volces.com/api/coding');
        assert.equal(await inputValue('.modal-card .form-grid > label:nth-child(3) select'),'anthropic');
        assert.equal(await evaluate("!!document.querySelector('.modal-card .agnes-trial')"),false);
        assert.match(await visibleText('.provider-catalog-link'),/deepseek/);
        await setField('.modal-card input[type=password]','synthetic-plan-key','HTMLInputElement');
        await chooseValue('[data-provider-preset]','ark-agent-anthropic');
        assert.equal(await inputValue('.modal-card input[type=password]'),'');
        await chooseValue('[data-provider-preset]','ark-coding');
        await capture('provider-template');
        await click('.modal-card [role=tab]:nth-child(2)');
        await wait('[data-catalog-id] input:checked');
        assert.equal(await evaluate("document.querySelectorAll('[data-catalog-id] input:checked').length"),1);
        assert.equal(await evaluate("!!document.querySelector('[data-catalog-id^=mimo]')"),false);
        await click('.modal-card .modal-footer .secondary-button');
        assert.equal(hits,beforeTemplates);
        await click('[data-provider-delete=fixture]');
        await wait('[data-provider-confirm=fixture]:disabled');
        assert.match(await visibleText('.provider-removal'),/模型编排|Models/i);
        await capture('protected-provider');
        await click('.provider-removal .secondary-button');
        await click('.rail .diag-trigger');
        await wait('[data-diagnostic-start]');
        assert.deepEqual(await evaluate('window.scanBodies'),[]);
        const beforeScan = hits;
        await click('[data-diagnostic-start]');
        await wait('[data-diagnostic-rescan]:disabled');
        await click('.modal-card .modal-header .icon-button');
        await click('.rail .diag-trigger');
        await wait('[data-diagnostic-rescan]:disabled');
        assert.deepEqual(await evaluate('window.scanBodies'),[{deepProbe:true}]);
        await evaluate('window.releaseScan()');
        await wait('[data-diagnostic-network=fixture]');
        const checkedAt = () => evaluate("document.querySelector('[data-checked-at]').dateTime");
        const firstCheck = await checkedAt();
        assert.ok(hits>beforeScan, 'the live check should reach the local synthetic model');
        assert.equal(await evaluate("!!document.querySelector('.modal-card input[type=checkbox]')"),false);
        await capture('health-result');
        await chooseValue('[data-diagnostic-network=fixture]','auto');
        await wait('[data-network-saved=fixture]');
        await wait('[data-diagnostic-network=fixture]:enabled');
        assert.equal(await inputValue('[data-diagnostic-network=fixture]'),'auto');
        await chooseValue('[data-diagnostic-network=fixture]','direct');
        await wait('[data-network-saved=fixture]');
        await wait('[data-diagnostic-network=fixture]:enabled');
        assert.equal(await inputValue('[data-diagnostic-network=fixture]'),'direct');
        await capture('network-saved');
        await click('.modal-card .modal-header .icon-button');
        await wait('[data-provider-row=fixture] .net-pill-btn.direct');
        const afterScan = hits;
        await click('.rail .diag-trigger');
        await wait('[data-network-saved=fixture]');
        assert.equal(await checkedAt(),firstCheck);
        assert.equal(hits,afterScan);
        assert.deepEqual(await evaluate('window.scanBodies'),[{deepProbe:true}]);
        await click('[data-diagnostic-rescan]');
        await wait('[data-diagnostic-rescan]:enabled');
        await wait('[data-diagnostic-network=fixture]:enabled');
        const newCheck = await checkedAt();
        assert.notEqual(newCheck,firstCheck);
        assert.deepEqual(await evaluate('window.scanBodies'),[{deepProbe:true},{deepProbe:true}]);
        assert.equal(hits-afterScan,afterScan-beforeScan);
        await click('[data-diagnostic-rescan]');
        await wait('.modal-card [role=alert]');
        assert.equal(await checkedAt(),newCheck,'failed refresh retains last good report');
        await click('.modal-card .modal-header .icon-button');
        await click('.rail .diag-trigger');
        await wait('.modal-card [role=alert]');
        assert.equal(await evaluate('window.scanBodies.length'),3);
        await click('.modal-card .modal-header .icon-button');
        evidence('First consent, one in-flight scan, saved network mode, explicit re-scan and failure recovery passed.');
      }
      if(page==='capabilities') {
        // Saving a sibling section must never activate a pending routing change.
        const beforeExtensions = hits;
        const readExtensions = async () => {
          const res = await fetch(baseUrl + '/admin/capability-sidecars', {
            headers: {Authorization:'Bearer ' + adminToken},
          });
          assert.equal(res.status,200);
          return res.json();
        };
        const browserSwitch = '#cap-fast [role=switch][data-route=browser]';
        await click('#cap-fast-toggle');
        await wait(browserSwitch + '[aria-checked=false]');
        assert.equal(await evaluate("document.querySelectorAll('#cap-fast [role=switch][aria-checked=false]').length"),3);
        await click(browserSwitch);
        await wait('#cap-fast [data-provider=browser]');
        await wait('#cap-fast .primary-button:disabled');
        await chooseValue('#cap-fast [data-provider=browser]','fixture');
        await evaluate("document.querySelector('#cap-fast-toggle').scrollIntoView({block:'start'})");
        assert.match(await visibleText('#cap-fast-status'),/未保存|Unsaved/i);
        await capture('routing-switches');
        await click('#image-tools');
        await wait('#cap-image select');
        assert.equal(await inputValue('#cap-image select'),'off');
        await chooseValue('#cap-image select','auto');
        await click('#cap-image .primary-button:enabled');
        const savedExtension = (role,mode) => eventually(() => {
          const file = join(process.env.DISPATCH_DATA_DIR,'capability-sidecars.json');
          return existsSync(file) && JSON.parse(readFileSync(file,'utf8'))[role]?.mode === mode;
        }, role + ' settings did not persist');
        await savedExtension('image','auto');
        assert.equal((await readExtensions()).subagents.browser.mode,'off');
        await click('#cap-fast-toggle');
        await wait(browserSwitch + '[aria-checked=true]');
        assert.equal(await inputValue('#cap-fast [data-provider=browser]'),'fixture');
        await click(browserSwitch);
        await wait(browserSwitch + '[aria-checked=false]');
        await click('#image-tools');
        await chooseValue('#cap-image select','off');
        await click('#cap-image .primary-button:enabled');
        await savedExtension('image','off');
        assert.equal((await readExtensions()).subagents.browser.mode,'off');
        assert.equal(hits,beforeExtensions);
        evidence('Independent helper switches, retained drafts and isolated image saves made no model calls.');
        await click('#cap-fallbacks-toggle');
        await wait('[data-global=vision]');
        assert.equal(await inputValue('[data-global=vision]'),'');
        assert.equal(await inputValue('[data-global=failure]'),'');
        await capture('fallbacks');
        const backup = JSON.stringify(['fixture','demo-backup']);
        await chooseValue('[data-global=failure]',backup);
        const reader = JSON.stringify(['fixture','demo-auto']);
        await chooseValue('[data-global=vision]',reader);
        const beforeDefaults=hits;
        await click('#cap-fallbacks .primary-button:enabled');
        await wait('#cap-fallbacks-status.active');
        await click('.rail [data-page=routing]');
        await click('[data-slot=chat]');
        await click('.edit-route');
        await click('[data-slot-advanced] > summary');
        assert.match(await visibleText('[data-inherited-failure]'),/demo-backup/);
        await click('[data-open-fallback=failure]');
        await wait('[data-global=failure]');
        assert.equal(await evaluate('document.activeElement.dataset.global'),'failure');
        assert.equal(await inputValue('[data-global=failure]'),backup);
        assert.equal(await inputValue('[data-global=vision]'),reader);
        assert.equal(hits,beforeDefaults);
        const issue = async (text, extra, expected) => {
          const response=await fetch(baseUrl + '/v1beta/models/chat:generateContent',{
            method:'POST',headers:{'content-type':'application/json',
              'x-goog-api-key':readFileSync(join(process.env.DISPATCH_DATA_DIR,'client.token'),'utf8').trim()},
            body:JSON.stringify({contents:[{role:'user',parts:[{text}]}],...extra}),
          });
          assert.equal(response.status,expected);
          await response.text();
        };
        await issue('fixture-server-rejection',{},200);
        assert.equal(hits,beforeDefaults+2);
        await click('.rail [data-page=inspector]');
        await click('.feed-row');
        await wait('[data-configure=failure]');
        await capture('backup-log');
        await click('[data-configure=failure]');
        await wait('[data-global=failure]');
        assert.equal(await evaluate('document.activeElement.dataset.global'),'failure');
        await chooseValue('[data-global=vision]','');
        await chooseValue('[data-global=failure]','');
        await click('#cap-fallbacks .primary-button:enabled');
        await wait('#cap-fallbacks:not(:has(.secondary-button)) .primary-button:disabled');
        await wait('#cap-fallbacks-status:not(.active)');
        assert.equal(hits,beforeDefaults+2);
        evidence('Saving, displaying and clearing both global defaults produced no upstream requests.');
        await issue('Local test search',{tools:[{googleSearch:{}}]},422);
        assert.equal(hits,beforeDefaults+2);
        await click('.request-problem [data-repair=search]');
        await wait('#cap-search select');
        assert.equal(await inputValue('#cap-search select'),'auto');
        assert.equal(await evaluate("!!document.querySelector('.request-problem')"),false);
        await click('.rail [data-page=inspector]');
        await click('.feed-row');
        await wait('[data-configure=search]');
        await capture('search-log');
        await click('[data-configure=search]');
        await wait('#cap-search select');
        assert.equal(await inputValue('#cap-search select'),'auto');
        await capture('search-default');
        evidence('Logs open backup and search settings. An unsupported search generated no external request.');
      }
    }
    await wait('[data-pref=autoCheckUpdates]');
    await wait('[data-pref=autoDownload]');
    await wait('[data-settings-updates]');
    await checkHeader('settings');
    // Inspect the compact layout and the translated gateway navigation.
    const dims = window.getSize();
    const language = '.setting-appearance label:first-child select';
    await wait(language);
    const originalLanguage = await evaluate("document.querySelector('" + language + "').value");
    const chooseLanguage = async value => {
      await evaluate(`(() => {
        const select = document.querySelector('${language}');
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change', {bubbles:true}));
      })()`);
      await wait(value === 'en' ? 'html[lang=en]' : 'html[lang=zh-CN]');
    };
    try {
      await chooseLanguage('en');
      await checkHeader('settings');
      await click('[data-page=routing]');
      await checkHeader('routing');
      await capture('header-english');
      window.setSize(880,580);
      await delay(200);
      // Minimum size: client setup remains reachable without a second takeover menu.
      await checkHeader('routing');
      // Allow a two-line translation, but keep it inside its own clickable row.
      await wait('.work-grid .route-detail');
      const compactIssues = await evaluate(`(() => {
        const issues = [];
        const title = document.querySelector('.desk-heading h1');
        if (title.scrollWidth > title.clientWidth + 1) issues.push('truncated heading');
        for (const label of document.querySelectorAll('.rail nav .nav-title')) {
          const button = label.closest('button');
          const rect = button.getBoundingClientRect(), text = label.getBoundingClientRect();
          if (text.top < rect.top - 1 || text.bottom > rect.bottom + 1 ||
              text.left < rect.left - 1 || text.right > rect.right + 1 ||
              !button.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2)))
            issues.push(button.dataset.page || 'health');
        }
        const grid = document.querySelector('.work-grid');
        if (grid.scrollWidth > grid.clientWidth + 1) issues.push('model columns');
        return issues;
      })()`);
      assert.deepEqual(compactIssues, [], 'Compact layout: ' + compactIssues.join(', '));
      await capture('route-compact');
      await click('.rail [data-page=ecosystem]');
      await wait('[data-agent-row=antigravity]');
      await click('[data-page=settings]');
      await checkHeader('settings');
      window.setSize(...dims);
    } finally {
      await click('[data-page=settings]');
      await click('[data-section=home]');
      await wait(language);
      await chooseLanguage(originalLanguage);
    }
    // Reload the renderer to check the durable summary. Example providers below
    // exist only in the displayed inventory, never in the gateway or on the wire.
    const beforeReload = hits;
    const loaded = once(wc,'did-finish-load');
    wc.reload();
    await loaded;
    await wait('.rail .diag-trigger');
    await click('.rail .diag-trigger');
    await wait('[data-diagnostic-summary]');
    assert.equal(hits,beforeReload);
    await click('.modal-card .modal-header .icon-button');
    await evaluate(`(() => {
      const request = window.fetch;
      window.restoreProviderPreview = () => {
        window.fetch = request;
        delete window.restoreProviderPreview;
      };
      window.fetch = async (url, options) => {
        const res = await request(url,options);
        if (!String(url).endsWith('/admin/upstreams') || options.method!=='GET') return res;
        const data = await res.json();
        data.upstreams = [
          ['MiMo Token Plan','token-plan-cn.xiaomimimo.com/v1','openai','direct'],
          ['Agnes AI','apihub.agnes-ai.com/v1','openai','auto'],
          ['兼容服务 · Responses','example.invalid/v1','openai-responses','direct'],
          ['MiniMax Token Plan','api.minimaxi.com/anthropic','anthropic','system-proxy'],
          ['火山引擎 Ark','ark.cn-beijing.volces.com/api/v3','openai','auto'],
          ['Google Gemini API','generativelanguage.googleapis.com','google-native','system-proxy'],
          ['DeepSeek 官方 · OpenAI','api.deepseek.com','openai','direct'],
        ].map(([name,host,protocol,networkMode],index)=>({
          ...data.upstreams[0],id:'preview-'+index,name,baseUrl:'https://'+host,protocol,networkMode,
        }));
        return Response.json(data);
      };
    })()`);
    wc.send('dispatch:refresh-state');
    await click('.rail [data-page=upstreams]');
    await wait('[data-provider-row=preview-6] .provider-icon[data-provider-brand=deepseek]');
    const original = window.getSize();
    for (const [width,height] of [[1190,755],[880,580]]) {
      window.setSize(width,height);
      await delay(240);
      const alignment = await evaluate(`(() => {
        const rows = [...document.querySelectorAll('[data-provider-row]')];
        const centers = selector => rows.map(row=>{
          const {x,width} = row.querySelector(selector).getBoundingClientRect();
          return Math.round(x+width/2);
        });
        return {
          count: rows.length,
          icons: document.querySelectorAll('[data-provider-row] [data-provider-brand]').length,
          overflow: rows.some(row=>row.scrollWidth>row.clientWidth+1),
          aligned: ['.protocol','.net-pill-btn','.provider-health-col','.icon-actions'].every(selector=>{
            const points=centers(selector);
            return Math.max(...points)-Math.min(...points)<=1;
          }),
        };
      })()`);
      assert.deepEqual(alignment,{count:7,icons:6,overflow:false,aligned:true});
      await capture('providers-'+width);
    }
    await evaluate('window.restoreProviderPreview()');
    window.setSize(...original);
    evidence('Reload showed the previous summary without inference. Seven fixture providers aligned at 1190 and 880 px.');
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
  await click('.rail [data-page=settings]');
  await click('[data-section=home]');
  await wait('.setting-appearance select');
  if (process.platform === 'darwin') await checkDock(window);
  await checkTrayGeometry(window);
  evidence('Deck and tray share a static sole provider, two explicit choices and bidirectional primary switches.');
  evidence('Tray geometry passed: refreshed all fixture SKUs and supplier options; 368×460; 4/14 slots; zh-CN/en; light/dark');
  app.once('quit', (_event, code) => {
    if (code === 0)
      writeFileSync(join(process.env.DISPATCH_DATA_DIR, '..', 'passed'), process.platform);
  });
  app.quit();
}

if (process.versions.electron) {
  setTimeout(() => {
    if (process.env.DISPATCH_DATA_DIR)
      writeFileSync(join(process.env.DISPATCH_DATA_DIR, '..', 'failure'), 'Desktop smoke timed out after ' + smokeTimeout + 'ms');
    require('electron').app.exit(1);
  }, smokeTimeout).unref();
  smoke().catch((error) => {
    console.error(error);
    if (process.env.DISPATCH_DATA_DIR)
      writeFileSync(join(process.env.DISPATCH_DATA_DIR, '..', 'failure'), error.stack || String(error));
    require('electron').app.exit(1);
  });
} else {
  launch().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
