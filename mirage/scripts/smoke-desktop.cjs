// Run the compiled Electron app with isolated gateway, config and Chromium profiles.
const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Full-resolution captures and Intel cold starts can outlast the fast smoke run.
const smokeTimeout = process.env.MIRAGE_SMOKE_CAPTURE ? 180000 : 100000;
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
  const health = await fetch('http://127.0.0.1:' + process.env.MIRAGE_PORT + '/health');
  assert.equal((await health.json()).status, 'ok');
  const created = once(app, 'browser-window-created');
  await deck.webContents.executeJavaScript('window.mirageDesktop.showTray()');
  const [, panel] = await created;
  if (panel.webContents.isLoading()) await once(panel.webContents, 'did-finish-load');
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  assert.ok(hidden(), 'opening the tray must not bring back the deck or Dock icon');
  await assert.rejects(panel.webContents.executeJavaScript('window.mirageDesktop.researchChoose(true)'));
  await assert.rejects(panel.webContents.executeJavaScript('window.mirageDesktop.studyChoose(true)'));
  await assert.rejects(panel.webContents.executeJavaScript('window.mirageDesktop.dispatch.list()'));
  await assert.rejects(panel.webContents.executeJavaScript('window.mirageDesktop.agents.list()'));
  await panel.webContents.executeJavaScript('window.mirageDesktop.openDeck()');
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
  const connection = await deck.webContents.executeJavaScript('window.mirageDesktop.getConnection()');
  const headers = { Authorization: 'Bearer ' + connection.adminToken, 'Content-Type': 'application/json' };
  const put = async (path, body) => {
    const result = await fetch(connection.baseUrl + '/admin/' + path, {
      method: 'PUT', headers, body: JSON.stringify(body),
    });
    assert.equal(result.status, 200, path);
  };
  const { DEFAULT_SANITIZER_FLAGS } = await import('@agy-mirage/core');
  await put('upstreams', { version: 1, upstreams: ['fixture-a', 'fixture-b'].map(id => ({
    id, name: 'Synthetic provider for the miniature tray ' + id, enabled: true,
    protocol: 'openai', networkMode: 'direct', sanitizer: DEFAULT_SANITIZER_FLAGS,
    apiKey: 'synthetic-fixture', baseUrl: 'http://127.0.0.1:1',
  })) });
  const existing = BrowserWindow.getAllWindows().find(item => item !== deck &&
    new URL(item.webContents.getURL()).searchParams.get('mode') === 'tray');
  const created = existing ? null : once(app, 'browser-window-created');
  if (!existing?.isVisible()) await deck.webContents.executeJavaScript('window.mirageDesktop.showTray()');
  const panel = existing ?? (await created)[1];
  if (panel.webContents.isLoading() || !panel.webContents.getURL()) await once(panel.webContents, 'did-finish-load');
  const contents = panel.webContents;
  contents.setBackgroundThrottling(false);
  assert.deepEqual(panel.getContentSize(), [368, 460]);
  for (const count of [4, 14]) {
    await put('routes', { version: 1, defaultSlotId: 'fixture-0',
      slots: Array.from({length: count}, (_, i) => ({
        slotId: 'fixture-' + i, displayName: '合成槽位 / Synthetic miniature tray fixture ' + i,
        maxTokens: 8192, maxOutputTokens: 512, supportsImages: false,
        targets: [{upstreamId: 'fixture-a', model: 'deepseek-v4-1-flash-economy-261017-fixture-' + i},
          {upstreamId: 'fixture-b', model: 'fixture-backup-' + i}],
      })) });
    contents.send('mirage:refresh-state');
    for (const lang of ['zh', 'en']) for (const theme of ['light', 'dark']) {
      await contents.executeJavaScript(`(() => {
        for (const [key, value] of [['mirage-lang', ${JSON.stringify(lang)}], ['mirage-theme', ${JSON.stringify(theme)}]]) {
          localStorage.setItem(key, value);
          dispatchEvent(new StorageEvent('storage', {key, newValue: value}));
        }
      })()`);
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
          // The count alone is not proof that mirage:refresh-state was applied.
          if (!rows.every((row, index) => {
            const select = row.querySelector('select');
            return row.querySelector('small')?.textContent === 'deepseek-v4-1-flash-economy-261017-fixture-' + index &&
              select && !select.disabled && select.value === 'fixture-a' &&
              ['fixture-a', 'fixture-b'].every(id => [...select.options].some(option =>
                option.value === id && !option.disabled && option.textContent === 'Synthetic provider for the miniature tray ' + id));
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
  await contents.executeJavaScript('window.mirageDesktop.openDeck()');
  console.log('Tray geometry: 368×460, 4/14 slots, zh/en, light/dark passed; refresh of existing tray=' + !!existing);
}

async function launch() {
  const listener = require('node:net').createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  listener.close();
  const root = mkdtempSync(join(tmpdir(), 'mirage-smoke-'));
  try {
    const config = join(root, 'config.json');
    writeFileSync(config, '{}');
    const env = {
      MIRAGE_CONFIG_PATH: config,
      MIRAGE_PORT: String(port),
      MIRAGE_DATA_DIR: join(root, 'data'),
      MIRAGE_UI_DEV_URL: '',
      MIRAGE_RESTART_DRY_RUN: '1',
      MIRAGE_SMOKE_CLAUDE: process.env.MIRAGE_SMOKE_CLAUDE || '',
      MIRAGE_SMOKE_RESTORE: process.env.MIRAGE_SMOKE_RESTORE || '',
      MIRAGE_SMOKE_PAGING: process.env.MIRAGE_SMOKE_PAGING || '',
      MIRAGE_SMOKE_HEADLESS: process.env.MIRAGE_SMOKE_HEADLESS || '',
      MIRAGE_SMOKE_CAPTURE: process.env.MIRAGE_SMOKE_CAPTURE || '',
    };
    if (process.env.MIRAGE_SMOKE_FIRST === '1') {
      const fs = require('node:fs');
      const home = join(env.MIRAGE_DATA_DIR,'agent-sandbox');
      const bin = join(home, '.local/bin');
      fs.mkdirSync(bin,{recursive:true,mode:0o700});
      fs.mkdirSync(join(home,'.codex'),{mode:0o700});
      for (const tool of ['claude','codex','node']) {
        const path = require('node:child_process').execFileSync('/usr/bin/which',[tool],{encoding:'utf8'}).trim();
        fs.symlinkSync(fs.realpathSync(path),join(bin,tool));
      }
      env.MIRAGE_SMOKE_DISPATCH_REGISTRATION = '1';
      env.MIRAGE_SMOKE_FIRST = '1';
    }
    const electron = require('electron');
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
    if (env.MIRAGE_SMOKE_RESTORE === '1') assert.deepEqual(JSON.parse(readFileSync(config,'utf8')), {gateway:{enabled:true,url:'http://127.0.0.1:2222',wireProtocol:'genai'},sampleSetting:2});
    else assert.equal(readFileSync(config, 'utf8'), '{}');
    const stage = env.MIRAGE_SMOKE_PAGING === '1' ? 'paging:' : '';
    assert.equal(readFileSync(join(root, 'passed'), 'utf8'), stage + process.platform);
    console.log(stage ? 'Native paging (30 jobs, rank 21, prev/next, Enter/Escape) passed on' : 'Desktop smoke passed on', process.platform, process.arch);
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  }
}

async function smoke() {
  const { app, ipcMain } = require('electron');
  assert.ok(process.env.MIRAGE_CONFIG_PATH && process.env.MIRAGE_DATA_DIR && process.env.MIRAGE_PORT);
  const chromiumProfile = join(process.env.MIRAGE_DATA_DIR, '..', 'profile');
  mkdirSync(chromiumProfile, {recursive:true, mode:0o700});
  app.setPath('userData',chromiumProfile);
  app.setPath('sessionData',chromiumProfile);
  assert.equal(app.getPath('userData'),chromiumProfile);
  assert.equal(app.getPath('sessionData'),chromiumProfile);
  const evidence = line => appendFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'native-evidence'), line + '\n');
  evidence('Fresh Electron profile and session storage verified');
  let delayedDetail;
  const poolWrites = [];
  let refuseNextLimit = false;
  const registeredHandle = ipcMain.handle;
  // Only the test runner can hold a genuine worker receipt in transit. Writes
  // still go through the unmodified native IPC handlers.
  ipcMain.handle = function (channel, handler) {
    if (channel !== 'mirage:dispatch') return registeredHandle.call(this, channel, handler);
    return registeredHandle.call(this, channel, async (event, op, ...args) => {
      if (op === 'save-pool' || op === 'save-pool-limit') {
        poolWrites.push(op === 'save-pool' ? args[0].limit : args[0]);
        if (op === 'save-pool-limit' && refuseNextLimit) {
          refuseNextLimit = false;
          return null; // fixture refusal: the worker must not see this write
        }
      }
      const block = op === 'get' && delayedDetail?.id === args[0] ? delayedDetail : undefined;
      if (!block) return handler(event, op, ...args);
      const receipt = await handler(event, op, ...args);
      if (delayedDetail !== block) return receipt;
      delayedDetail = undefined;
      try {
        block.arrived = true;
        await block.gate;
        return receipt;
      } finally { block.done = true; }
    });
  };
  // This script runs as Electron's entry point, so supply the desktop package version.
  const current = require('../apps/desktop/package.json').version;
  app.getVersion = () => current;
  // Exercise the packaged code path on macOS with the same resources as electron-builder.
  let dockImage;
  if (process.platform === 'darwin') {
    const { cpSync, mkdirSync } = require('node:fs');
    const resources = join(process.env.MIRAGE_DATA_DIR, '..', 'Resources');
    cpSync(join(__dirname, '../output/dispatch-build/dist/mirage-dispatch'), join(resources, 'dispatch'),
      { recursive: true, verbatimSymlinks: true });
    cpSync(join(__dirname, '../apps/desktop/branding'), join(resources, 'branding'), { recursive: true });
    cpSync(join(__dirname, '../packages/ui/dist'), join(resources, 'ui'), { recursive: true });
    // Match DesktopDispatch's production owner-only data root contract.
    mkdirSync(process.env.MIRAGE_DATA_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(join(process.env.MIRAGE_DATA_DIR, 'desktop-prefs.json'), '{"autoCheckUpdates":false}');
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
    const expected = join(process.resourcesPath, 'branding', 'MirageDock.png');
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
      if (process.env.MIRAGE_SMOKE_CAPTURE) writeFileSync(join(process.env.MIRAGE_SMOKE_CAPTURE, 'renderer-error.png'), (await wc.capturePage()).toPNG());
      // Include the call site, never the evaluated source or its arguments.
      throw new Error('Renderer failed during desktop check', {cause:error});
    }
  };
  const wait = async (selector) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (process.env.MIRAGE_SMOKE_CAPTURE) writeFileSync(join(process.env.MIRAGE_SMOKE_CAPTURE, 'failure.png'), (await wc.capturePage()).toPNG());
    const visible = await evaluate("Array.from(document.querySelectorAll('[role=dialog], .release-welcome, .notice-bar, [data-page][aria-current], .route-toolbar'),e=>[e.className,e.getAttribute('data-page')])");
    const state = await evaluate(`({
      page: document.visibilityState, focused: document.hasFocus(), active: document.activeElement?.tagName,
      sync: document.querySelector('[data-pool-sync]')?.dataset.poolSync,
    })`);
    throw Error('Missing desktop control: ' + selector + ' ' + JSON.stringify(visible)
      + ' visible=' + window.isVisible() + ' windowFocus=' + window.isFocused()
      + ' renderer=' + JSON.stringify(state) + ' writes=' + poolWrites.length);
  };
  // A visible macOS deck can still be in the background. An activeElement
  // alone doesn't guarantee that Chromium will deliver blur or keyboard events.
  async function focusControl(selector) {
    await wait(selector);
    if (process.platform === 'darwin' && !window.isFocused()) app.focus({ steal: true });
    window.focus();
    wc.focus();
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').focus()');
    await wait(selector + ':focus');
  }
  async function click(selector) {
    // Resolve and click in the same renderer turn. A queue refresh can replace a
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
    if (!process.env.MIRAGE_SMOKE_CAPTURE) return;
    await visibleDeck();
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await delay(350);
    writeFileSync(join(process.env.MIRAGE_SMOKE_CAPTURE, name + '.png'), (await wc.capturePage()).toPNG());
  };
  // Compare only matching viewports. The image is scaled beyond its visible crop.
  const headers = new Map();
  const checkHeader = async (page, section) => {
    if (page) await wait('.rail [data-page=' + page + '][aria-current=page]');
    if (section) await wait('.workspace-body .desk-context [data-section-page=' + section + '][aria-current=page]');
    await wait('.deskbar img[data-agent-banner=dispatch]');
    const layout = await evaluate(`(async () => {
      const bar = document.querySelector('.workspace-body .deskbar');
      const img = bar.querySelector('img[data-agent-banner=dispatch]');
      await Promise.all([img.decode(), document.fonts.ready]);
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
          bar.querySelectorAll('img[data-agent-banner=dispatch]').length !== 1) failures.push('structure');
      if (!img.naturalWidth || !img.naturalHeight || ![img,...parts].every(el =>
        el && el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && el.offsetWidth && el.offsetHeight))
        failures.push('hidden header item');
      if (failures.length) return {failures};
      const boxes = parts.map(el => el.getBoundingClientRect());
      if (boxes.some(r => r.left < bounds.left-1 || r.right > bounds.right+1 || r.top < bounds.top-1 || r.bottom > bounds.bottom+1) ||
          bounds.top < -1 || bounds.bottom > innerHeight+1 || bounds.left < -1 || bounds.right > innerWidth+1) failures.push('clipping');
      if (boxes.some((box,i) => i && box.left < boxes[i-1].right-1)) failures.push('overlap');
      const [, , portrait, jump] = boxes;
      const cx = portrait.x + portrait.width/2, cy = portrait.y + portrait.height/2;
      const art = img.getBoundingClientRect();
      if (cx < art.left || cx > art.right || cy < art.top || cy > art.bottom) failures.push('empty portrait crop');
      return {failures, key:[innerWidth,innerHeight,document.documentElement.lang,parts[0].ariaExpanded].join('/'),
        metrics:{height:bounds.height,cx,cy,jumpX:jump.x,jumpY:jump.y,healthX:health.x,healthY:health.y}};
    })()`);
    const label = section || page || 'upgrade';
    assert.deepEqual(layout.failures, [], label + ' header: ' + layout.failures.join(', '));
    if (!headers.has(layout.key)) headers.set(layout.key, layout.metrics);
    const reference = headers.get(layout.key);
    for (const [name, value] of Object.entries(layout.metrics)) {
      assert.ok(Math.abs(value - reference[name]) <= 1, label + ' header ' + name + ' shifted from ' + reference[name] + ' to ' + value);
    }
  };
  const research = () => evaluate('window.mirageDesktop.researchStatus()');
  const welcomeChoice = '.research-invite[data-surface=welcome] input[type=checkbox]';
  await wait(welcomeChoice + ':not(:checked)');
  await wait('dialog[open] [data-guide=welcome]');
  await wait('[data-page=ecosystem][aria-current=page]');
  assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"),1);
  await capture('welcome');
  if (process.env.MIRAGE_SMOKE_FIRST === '1') {
    await require('./smoke-first.cjs')({evaluate,click,wait,capture,wc,research});
    app.once('quit', (_event, code) => {
      if (code === 0) writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'passed'), process.platform);
    });
    app.quit();
    return;
  }
  await wait('[data-research=enable]:disabled');
  assert.equal((await research()).state, 'off');
  await click(welcomeChoice);
  await wait('[data-research=enable]:enabled');
  assert.equal((await research()).enabled, false, 'selecting without confirmation is not consent');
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
  await wait('[data-agent=routes]');
  assert.equal(await evaluate("!!document.querySelector('.modal-card[role=dialog]')"),false);
  await click('.rail .diag-trigger');
  await wait('.modal-card[role=dialog] .modal-header');
  await click('.modal-card .modal-header .icon-button');
  await click('[data-agent=routes]');
  await checkHeader('routing','routing');
  // The sandbox deliberately locks the real client toggle. Exercise the same
  // confirmation through the native menu entry with a disposable config.
  const bridgeRow = '[data-agent-row=antigravity]';
  const offRow = bridgeRow + '[data-state=off]';
  const reviewRow = bridgeRow + ' [data-agent=review]';
  const manageBridge = () => wc.send('mirage:navigate','manage');
  if (process.env.MIRAGE_SMOKE_RESTORE === '1') {
    // Scope this exercise to the disposable files created in launch().
    const file = process.env.MIRAGE_CONFIG_PATH;
    const data = process.env.MIRAGE_DATA_DIR;
    assert.equal(file,join(data, '..', 'config.json'));
    assert.equal(readFileSync(file,'utf8'),'{}');
    const {baseUrl,adminToken} = await evaluate('window.mirageDesktop.getConnection()');
    assert.equal(new URL(baseUrl).port, process.env.MIRAGE_PORT);
    const headers = {Authorization:'Bearer ' + adminToken, 'Content-Type':'application/json'};
    const base = baseUrl + '/admin/takeover/';
    const state = async () => (await fetch(base + 'status',{headers})).json();
    assert.equal((await state()).configPath,file);
    const put = async (endpoint, body) => {
      const response = await fetch(baseUrl + '/admin/' + endpoint,{method:'PUT',headers,body:JSON.stringify(body)});
      assert.equal(response.status,200);
    };
    const { DEFAULT_SANITIZER_FLAGS } = await import('@agy-mirage/core');
    await put('upstreams', {version:1,upstreams:[{
      id:'fixture',name:'本机模拟服务',protocol:'openai',networkMode:'direct',enabled:true,
      sanitizer:DEFAULT_SANITIZER_FLAGS,apiKey:'synthetic-secret',baseUrl:'http://127.0.0.1:1',
    }]});
    await put('routes', {version:1,defaultSlotId:'chat',slots:['chat','draft','backup'].map(id => ({
      slotId:id,displayName:id,maxTokens:8192,maxOutputTokens:512,supportsImages:false,
      targets:[{upstreamId:'fixture',model:'demo-' + id}],
    }))});

    assert.equal((await fetch(base + 'apply',{method:'POST',headers,body:'{}'})).status,200);
    const managed = JSON.parse(readFileSync(file,'utf8'));
    const changed = JSON.stringify({...managed, sampleSetting:'first'});
    writeFileSync(file,changed);
    assert.equal((await state()).status,'external_drift');
    wc.send('mirage:refresh-state');
    const review = async () => {
      await click('.rail [data-page=ecosystem]');
      await wait(reviewRow);
      manageBridge();
      await wait('dialog[open] [data-bridge=direct]');
    };
    await review();
    await wait('.bridge-choices .apply-bridge');
    await capture('direct-entry');
    await click('[data-bridge=keep]');
    assert.equal(readFileSync(file,'utf8'),changed);
    await review();
    await click('[data-bridge=direct]');
    await wait('[data-bridge=confirm-direct]:enabled');
    await capture('direct-confirm');
    assert.equal(await evaluate("!!document.querySelector('[data-bridge=auto-note]')"),false);
    await click('[data-bridge=cancel-direct]');
    assert.equal(readFileSync(file,'utf8'),changed);
    await evaluate('window.mirageDesktop.setPrefs({autoTakeoverOnLaunch:true})');
    await review();
    await click('[data-bridge=direct]');
    await wait('[data-bridge=auto-note]');
    const newer = JSON.stringify({...managed, sampleSetting:'keep'});
    writeFileSync(file,newer);
    await click('[data-bridge=confirm-direct]');
    await wait('.failure-toast');
    assert.equal(await evaluate("!!document.querySelector('[data-restart=step], .deskbar .pending')"),false);
    assert.equal(readFileSync(file,'utf8'),newer);
    assert.equal(await evaluate('window.mirageDesktop.getPrefs().then(p=>p.autoTakeoverOnLaunch)'),true);
    const latest = await state();
    await review();
    await click('[data-bridge=direct]');
    await wait('[data-bridge=auto-note]');
    await capture('direct-auto');
    await click('[data-bridge=confirm-direct]');
    await wait(offRow);
    const automatic = process.platform === 'darwin';
    const restartAction = automatic ? 'dialog[open] .confirm-restart:enabled' : 'dialog[open] [data-restart=ack]';
    await wait(restartAction);
    assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"),1);
    assert.match(await evaluate("document.querySelector('dialog[open] h2').innerText"), /直连|Direct/);
    assert.equal(await evaluate("!!document.querySelector('.notice-bar[data-kind=restart]')"),false);
    assert.equal(await evaluate('window.mirageDesktop.getPrefs().then(p=>p.autoTakeoverOnLaunch)'),false);
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{sampleSetting:'keep'});
    const after = await state();
    assert.equal(after.status,'unmanaged');
    const backup = after.backups.find(item => item.sha256 === latest.currentSha256);
    assert.equal(readFileSync(join(data,'backups',backup.filename),'utf8'),newer);
    await capture('direct-complete');
    await click('.restart-later');
    await wait('.deskbar .pending');
    await click('[data-page=ecosystem]');
    await wait('[data-agent-row=antigravity] [data-agent=restart]');
    await capture('restart-later');
    await click('[data-agent=restart]');
    await wait(restartAction);
    if (automatic) {
      // Simulate a failed request once. Retry goes to the real, isolated dry-run endpoint.
      await evaluate("window.savedFetch=window.fetch;window.fetch=async (url,opts)=>String(url).includes('/antigravity/restart')?new Response('{}',{status:500}):window.savedFetch(url,opts);true");
      await click(restartAction);
      await wait('dialog[open] [data-restart=step][role=alert]');
      await capture('restart-retry');
      await evaluate('window.fetch=window.savedFetch;delete window.savedFetch;true');
    }
    await click(restartAction);
    await wait('[data-agent-row=antigravity]:not(:has([data-agent=restart]))');
    assert.equal(await evaluate("!!document.querySelector('dialog[open], .deskbar .pending')"),false);
    await click('[data-page=routing]');
    await click('[data-connect-clients]');
    await wait(offRow);
    manageBridge();
    await wait('.apply-bridge');
    if (automatic) await evaluate("window.savedFetch=window.fetch;window.fetch=async (url,opts)=>String(url).endsWith('/antigravity/runtime')?Response.json({running:false,busy:false}):window.savedFetch(url,opts);true");
    await click('.apply-bridge');
    await wait(restartAction);
    if (automatic) {
      assert.match(await evaluate("document.querySelector('.confirm-restart').textContent"),/打开|Open/);
      await capture('restart-open');
      await evaluate('window.fetch=window.savedFetch;delete window.savedFetch;true');
    }
    await click('.restart-later');
    await click('[data-page=routing]');
    await click('.sort-list');
    await wait('.ordered-list[data-sorting=true]');
    for (let n = 0; n < 2; n++) {
      const before = readFileSync(file,'utf8');
      await click('.ordered-list .work-label .icon-button:nth-of-type(2):enabled');
      for (let j=0; j<70 && readFileSync(file,'utf8') === before; j++) await delay(100);
      assert.notEqual(readFileSync(file,'utf8'),before);
      await delay(150);
      assert.equal(await evaluate("!!document.querySelector('[data-restart=step]')"),false);
    }
    await click('.sort-list');
    await wait(restartAction);
    assert.match(await evaluate("document.querySelector('dialog[open] h2').innerText"), /模型列表|Model list/);
    await capture('restart-routes');
    await click('.restart-later');
    await click('[data-connect-clients]');
    await wait(bridgeRow+'[data-state=managed]');
    manageBridge();
    await wait('dialog[open] .previous');
    if (automatic) await evaluate("window.savedFetch=window.fetch;window.fetch=async (url,opts)=>String(url).endsWith('/antigravity/runtime')?Response.json({running:true,busy:true}):window.savedFetch(url,opts);true");
    await evaluate('window.mirageDesktop.setPrefs({autoTakeoverOnLaunch:true})');
    await click('dialog[open] .previous:enabled');
    if (automatic) {
      await wait('[data-restart=busy]');
      assert.equal(await evaluate("document.querySelector('.confirm-restart').disabled"),true);
      await capture('restart-busy');
      await evaluate('window.fetch=window.savedFetch;delete window.savedFetch;true');
    }
    await wait(restartAction);
    await click(restartAction);
    await wait('.workspace:not(:has(.deskbar .pending)) ' + offRow);
    await wait('body:not(:has([data-restart=step]))');
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{sampleSetting:'keep'});
    assert.equal(await evaluate('window.mirageDesktop.getPrefs().then(p=>p.autoTakeoverOnLaunch)'),false);
    const external = {gateway:{enabled:true,url:'http://127.0.0.1:2222', wireProtocol:'genai'}, sampleSetting:1};
    writeFileSync(file,JSON.stringify(external));
    assert.equal((await fetch(base+'apply',{method:'POST',headers,body:'{}'})).status,200);
    writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),sampleSetting:2}));
    wc.send('mirage:refresh-state');
    await review();
    await click('[data-bridge=preserve]');
    await wait(restartAction);
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{...external,sampleSetting:2});
    await click('.restart-later');
    await click('[data-page=settings]');
    await click('[data-section=backups]');
    await click('[data-bridge=settings-official]');
    await wait('[data-bridge=confirm-direct]:enabled');
    await click('[data-bridge=backups]');
    await wait('[data-section=backups][aria-pressed=true]');
    assert.equal(await evaluate("!!document.querySelector('dialog[open] [data-bridge=confirm-direct]')"), false);
    app.once('quit', (_event, code) => {
      if (code === 0) writeFileSync(join(data, '..', 'passed'), process.platform);
    });
    app.quit();
    return;
  }
  const openHub = async () => {
    await click('[data-page=home]');
    await wait('[data-dispatch-hub=ready]');
  };
  const openManual = async () => {
    wc.send('mirage:navigate', 'dispatch');
    await wait('[data-dispatch=input]');
  };
  if (process.env.MIRAGE_SMOKE_PAGING === '1') {
    // Exercise both sides of the 20-row queue boundary via the 30-row editor history.
    const history = await evaluate(`(async () => {
      const api = window.mirageDesktop.dispatch;
      for (let i=0;i<30;i+=3) {
        await Promise.all([0,1,2].map(j=>api.run({kind:'count',text:'fixture ' + (i+j),requestId:crypto.randomUUID()})));
      }
      return (await api.list()).map(item=>item.id);
    })()`);
    assert.equal(history.length,30);
    window.setSize(880,580);
    for (const rank of [30,21,20]) {
      const id = history[rank-1];
      await openManual();
      await click('[data-task-id="' + id + '"]:enabled');
      await wait('[data-task-id="' + id + '"][aria-pressed=true]');
      await wait('[data-dispatch=artifact]');
      await click('[data-dispatch=queue-detail]');
      await wait('[data-center=ready] [data-queue-detail]');
      assert.equal(await evaluate('document.querySelector("[data-queue-detail]").dataset.queueDetail'),id,
        'The queue must show the task opened from history, rank ' + rank);
      await wait('[data-job="' + id + '"][aria-current=true]');
      const row = '[data-job="' + id + '"][aria-current=true]';
      await wait('[data-queue-detail="' + id + '"]');
      assert.equal(await evaluate('document.querySelector(' + JSON.stringify(row) + ').querySelector("code").textContent'), '#' + id.slice(-8));
      if (rank === 21) {
        await capture('queue-page-two');
        await click('[data-logs-prev]:enabled');
        await wait('[data-job="' + history[0] + '"][aria-current=true]');
        await click('[data-logs-next]:enabled');
        await wait(row);
        await wait('[data-queue-detail="' + id + '"]');
        await focusControl(row);
        for (const keyCode of ['Enter', 'Escape']) {
          for (const type of ['keyDown','keyUp']) wc.sendInputEvent({type,keyCode});
          await wait(keyCode === 'Enter' ? '.job-detail h3:focus' : row + ':focus');
        }
      }
      if (rank === 20) {
        // A new entry should move the rank without changing the selected record.
        await evaluate("window.mirageDesktop.dispatch.run({kind:'count',text:'new',requestId:crypto.randomUUID()})");
        await delay(450);
        await wait('[data-center=ready] [data-queue-detail="' + id + '"]');
        await wait(row);
        await wait('[data-job="' + history[20] + '"]');
      }
    }
    evidence('Paging: rank 21 verified by ID, previous/next and native Enter/Escape passed');
    app.once('quit', (_event, code) => {
      if (code === 0) writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'passed'), 'paging:' + process.platform);
    });
    app.quit();
    return;
  }
  const visibleText = async selector => {
    const text = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el?.checkVisibility({visibilityProperty:true}) && el.offsetWidth && el.offsetHeight ? el.innerText : '';
    })()`);
    assert.ok(text.trim(), 'Expected visible text on ' + selector);
    return text.trim().replace(/\s+/g,' ');
  };
  // Keep the system clipboard untouched. Verify exactly what an agent would receive.
  await evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.dispatchPrompt=value}}});true");
  await openHub();
  await checkHeader('home', 'home');
  await wait('[data-headless=enabled][aria-checked=true]:enabled');
  await wait('[data-connect-prompt]');
  // Pure CLI + Skill hub: no MCP fallback, no duplicate bottom jump cards, no <details>
  assert.equal(await evaluate("!!document.querySelector('[data-copy-mcp-json]')"), false);
  assert.equal(await evaluate("!!document.querySelector('[data-jump-pool]')"), false);
  assert.equal(await evaluate("!!document.querySelector('[data-dispatch-hub] details')"), false);
  await capture('tab1-hub');

  // Verify one-prompt connect + live CLI verification receipt
  const copied = () => evaluate("window.dispatchPrompt");
  await click('[data-connect-prompt]');
  await wait('[data-prompt-preview]');
  await wait('[data-verify=pending]');
  const ticket = await evaluate('window.mirageDesktop.dispatch.verification().then(v=>v.pending)');
  assert.ok(ticket && ticket.code);
  assert.ok((await copied()).includes('connect --code ' + ticket.code));

  const project = join(process.env.MIRAGE_DATA_DIR, '..', 'external');
  const python = process.env.MIRAGE_SMOKE_HEADLESS;
  const cli = (...args) => {
    const result = require('node:child_process').spawnSync(python,
      ['-I','-m','agent_dispatch','--project',project,...args], {
        cwd:project, encoding:'utf8', input:'{"test":true}', timeout:8000,
        env:{...process.env, HOME:project, USERPROFILE:project, AGENT_DISPATCH_CONNECT_HOME:project},
      });
    if (result.error) throw result.error;
    return JSON.parse(result.stdout || result.stderr);
  };
  if (python) {
    require('node:fs').mkdirSync(project, {recursive:true, mode:0o700});
    assert.equal(cli('init').saved,true);
    assert.equal(cli('access-status').configured,false);
    const connected = cli('connect', '--code', ticket.code, '--agent', 'claude');
    assert.equal(connected.connected, true);
    assert.equal(connected.verified, true);
    await wait('[data-verified=cli]');
    assert.match(await visibleText('[data-verified=cli]'), /Claude Code/);
    await capture('tab1-hub-verified');
  } else {
    await click('[data-prompt-preview] .text-button');
  }

  // Test global master kill switch on Tab 1 (Dispatch Hub)
  await click('[data-headless=enabled]');
  await wait('[data-headless=enabled][aria-checked=false]:enabled');
  if (python) {
    assert.equal(cli('access-status').enabled, false);
    assert.equal(cli('ask','--type','json','--key','paused').error,'dispatch_disabled');
  }
  await capture('tab1-hub-paused');
  await click('[data-headless=enabled]');
  await wait('[data-headless=enabled][aria-checked=true]:enabled');
  if (python) {
    assert.equal(cli('access-status').enabled, true);
    assert.equal(cli('ask','--type','json','--key','resumed').state,'accepted');
  }

  // Switch to Tab 2 (Dispatch Pool) via top tab bar and verify Mirage flat panels + native Policy modal
  await click('[data-section-page=dispatch-pool]');
  await wait('[data-dispatch-pool=ready]');
  await checkHeader('home', 'dispatch-pool');
  assert.equal(await evaluate("!!document.querySelector('[data-pool-refresh]')"), false);
  await capture('tab2-pool');
  for (const key of ['agents', 'api']) {
    const selector = '[data-headless=' + key + ']';
    await click(selector);
    await wait(selector + '[aria-checked=false]:enabled');
    if (python) assert.equal(cli('access-status')[key], false);
    await click(selector);
    await wait(selector + '[aria-checked=true]:enabled');
    if (python) assert.equal(cli('access-status')[key], true);
  }
  await click('[data-open-policy]');
  await wait('[data-policy-modal]');
  await wait('[data-pool-adaptive][aria-checked=true]');
  for (const role of ['docs', 'frontend', 'code', 'review', 'vision']) {
    await wait('[data-cap-group=' + role + '][aria-checked=true]');
  }
  await capture('tab2-policy-modal');
  const storedPool = await evaluate('window.mirageDesktop.dispatch.poolState()');
  const {realpathSync, statSync} = require('node:fs');
  const canonical = realpathSync.native(process.env.MIRAGE_DATA_DIR);
  const mode = statSync(process.env.MIRAGE_DATA_DIR).mode & 0o777;
  if (process.platform !== 'win32') assert.equal(mode & 0o077, 0, 'runner data root must be private');
  assert.equal(storedPool.projectDir,join(canonical,'dispatch-project'));
  evidence('Pool path handoff verified: parent alias=' + (canonical !== process.env.MIRAGE_DATA_DIR) +
    '; leaf private=' + (process.platform === 'win32' ? 'Windows ACL path' : (mode & 0o077) === 0) +
    '; native receipt uses canonical project');
  const policyDims = window.getSize();
  window.setContentSize(880,580);
  const usablePolicy = `(() => {
    if (innerWidth !== 880 || innerHeight !== 580) return false;
    const body = document.querySelector('[data-policy-modal] .modal-body');
    const controls = [...body.querySelectorAll('[data-cap-group]')];
    const hit = el => { const r=el.getBoundingClientRect();return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)); };
    return body.scrollHeight > body.clientHeight && controls.length === 5 &&
      controls.every(el => {el.scrollIntoView({block:'center',behavior:'instant'});return !el.disabled && hit(el)}) &&
      hit(document.querySelector('[data-policy-modal] .primary-button')) && !!body.querySelector('[data-pool-limit][aria-label]');
  })()`;
  await delay(300);
  assert.equal(await evaluate(usablePolicy), true, '880×580 role controls, label and completion button');
  window.setSize(...policyDims);
  const setLimit = (limit, leave) => evaluate(`(() => {
    const input = document.querySelector('[data-pool-limit]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(String(limit))});
    input.dispatchEvent(new Event('input',{bubbles:true}));
    if (${leave}) {
      document.querySelector('[data-policy-modal] .icon-button').click();
      document.querySelector('[data-section-page=queue]').click();
    }
  })()`);
  poolWrites.length = 0;
  const savedLimit = () => JSON.parse(readFileSync(join(canonical,'dispatch-pool.json'),'utf8')).limit;
  assert.equal(await evaluate("document.querySelector('[data-pool-limit]').value"),'500');
  await setLimit(7,true);
  await wait('[data-dispatch-logs=ready]');
  await click('[data-section-page=dispatch-pool]');
  await wait('[data-pool-sync=saved]');
  assert.equal(await evaluate('window.mirageDesktop.dispatch.poolState().then(p=>p.config.limit)'),7);
  assert.deepEqual(poolWrites,[7]);
  assert.equal(savedLimit(),7);
  evidence('880×580 Policy: five switch hit targets, labeled limit, and 500→7 persisted across navigation');
  if (process.platform === 'win32') {
    const state = await evaluate('window.mirageDesktop.dispatch.poolState()');
    const spaced = join(process.env.MIRAGE_DATA_DIR, 'fixture with spaces.cmd');
    require('node:fs').copyFileSync(state.cliPath, spaced);
    const invocation = "& '" + spaced.replaceAll("'", "''") + "' --version";
    const output = require('node:child_process').execFileSync('powershell.exe',
      ['-NoProfile','-NonInteractive','-Command',invocation], {encoding:'utf8', timeout:10000});
    assert.match(output, /^agent-dispatch\s+\S+/i);
  }
  await click('[data-open-policy]');
  await wait('[data-pool-limit]');
  const focusLimit = () => focusControl('[data-pool-limit]');
  const blurLimit = () => evaluate("document.querySelector('[data-pool-limit]').blur()");
  const refreshPolicy = () => evaluate("window.dispatchEvent(new Event('focus'))");
  await focusLimit();
  for (const value of [1,10,100]) await setLimit(value,false);
  await refreshPolicy();
  await delay(450);
  assert.equal(await evaluate("document.querySelector('[data-pool-limit]').value"),'100');
  assert.deepEqual(poolWrites,[7]);
  assert.equal(savedLimit(),7);
  await wait('[data-pool-limit]:focus');
  await blurLimit();
  await wait('[data-pool-sync=saved]');
  assert.deepEqual(poolWrites,[7,100]);
  assert.equal(savedLimit(),100);
  await focusLimit();
  await setLimit(10001,false);
  await wait('[data-pool-limit][aria-invalid=true]');
  await blurLimit();
  await wait('[data-pool-sync=saved]');
  assert.equal(await evaluate("document.querySelector('[data-pool-limit]').value"),'100');
  assert.deepEqual(poolWrites,[7,100]);
  refuseNextLimit = true;
  await setLimit(101,false);
  await click('[data-policy-modal] .primary-button');
  await wait('[data-pool-sync=error]');
  assert.equal(savedLimit(),100);
  assert.equal(await evaluate('(async()=>{const api=window.mirageDesktop.dispatch;const s=await api.poolState();return (await api.savePool({...s.config,adaptive:false})).synced})()'),true);
  await refreshPolicy();
  await wait('[data-pool-adaptive][aria-checked=false]');
  await wait('[data-pool-sync=error]');
  assert.equal(await evaluate("document.querySelector('[data-pool-limit]').value"),'101');
  await click('[data-policy-modal] .primary-button');
  await wait('body:not(:has([data-policy-modal]))');
  await wait('[data-pool-sync=saved]');
  assert.equal(savedLimit(),101);
  assert.equal(await evaluate('window.mirageDesktop.dispatch.poolState().then(p=>p.config.adaptive)'),false);
  assert.deepEqual(poolWrites,[7,100,101,100,101]);
  await click('[data-open-policy]');
  await click('[data-pool-adaptive][aria-checked=false]');
  await setLimit(500,false);
  await click('[data-policy-modal] .primary-button');
  await wait('[data-pool-sync=saved]');
  assert.deepEqual(poolWrites,[7,100,101,100,101,101,500]);
  assert.equal(savedLimit(),500);
  assert.equal(await evaluate('window.mirageDesktop.dispatch.poolState().then(p=>p.config.adaptive)'),true);
  await click('[data-open-policy]');
  await wait('[data-pool-limit]');
  await setLimit(499,false);
  await click('[data-section-page=queue]');
  await wait('[data-dispatch-logs=ready]');
  await click('[data-section-page=dispatch-pool]');
  await wait('[data-pool-sync=saved]');
  assert.equal(savedLimit(),499);
  await click('[data-open-policy]');
  await wait('[data-pool-limit]');
  await setLimit(500,false);
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
  await wait('body:not(:has([data-policy-modal]))');
  await wait('[data-pool-sync=saved]');
  assert.equal(savedLimit(),500);
  assert.deepEqual(poolWrites.slice(7),[499,500]);
  evidence('Pool limit IPC & disk: one final blur write; invalid ignored; retry preserved adaptive edit; Done, unmount and Escape persisted once');
  await wait('[data-pool-section=roles]');
  await click('[data-role-row=frontend] .dh-role-trigger');
  await wait('[data-role-editor=frontend]');
  await capture('tab2-roles-expanded');

  // Verify Tab 3 (Task Logs) and CLI reference modal trigger
  await click('[data-section-page=queue]');
  await wait('[data-dispatch-logs=ready]');
  await checkHeader('home', 'queue');
  await capture('tab3-logs-empty');
  await click('[data-home-action=commands]');
  await wait('[data-dispatch=cli] [data-command=ask]');
  await click('.workspace-dialog .icon-button');

  // Verify Manual test access toggles and independent desktop queue isolation.
  await openManual();
  await click('[data-home-action=manual-access]');
  for (const key of ['dispatchAPI','dispatchClaude']) {
    const trigger = '[data-access=' + key + ']';
    await click(trigger + '[aria-checked=true]:enabled');
    await wait(trigger + '[aria-checked=false]:enabled');
    assert.equal(await evaluate("window.mirageDesktop.getPrefs().then(p=>p." + key + ")"),false);
    assert.equal(await evaluate("window.mirageDesktop.dispatch.status().then(p=>p." + key + ")"),false);
    assert.equal(await evaluate('window.mirageDesktop.dispatch.run(' + JSON.stringify({
      kind:'prompt',text:'test',requestId:require('node:crypto').randomUUID(),routeId:'1'.repeat(64),
      executor:key === 'dispatchClaude' ? 'claude' : undefined,
    }) + ').then(()=>false,e=>String(e).includes("executor disabled"))'),true);
    await click(trigger);
    await wait(trigger + '[aria-checked=true]:enabled');
  }
  assert.equal((await evaluate('window.mirageDesktop.dispatch.list()')).length,0);
  await click('[data-home-action=manual-access]');
  await openHub();
  await evaluate("delete navigator.clipboard;delete window.dispatchPrompt;true");
  const opened = join(process.env.MIRAGE_DATA_DIR, 'desktop-version.txt');
  assert.equal(readFileSync(opened, 'utf8'), current);
  assert.equal(await evaluate("!!document.querySelector('.release-welcome')"), false);
  await click('.fold-rail');
  await wait('.rail-folded .fold-rail[aria-expanded=false]');
  await checkHeader('home', 'home');
  await click('.fold-rail');
  await wait('.fold-rail[aria-expanded=true]');
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key:'k', ctrlKey:true }))");
  await wait('.quick-jump[open] input');
  assert.equal(await evaluate('document.activeElement === document.querySelector(".quick-jump input")'), true);
  await evaluate(`(() => {
    const field = document.querySelector('.quick-jump input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'cc switch');
    field.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await wait('.jump-list [role=option]:only-child');
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
  await wait('.client-import:not([hidden])');
  assert.equal(await evaluate("document.querySelectorAll('.eco-deeplink-btn').length"), 17);
  assert.equal(await evaluate("document.querySelector('.client-manual').hidden"), true);
  await wait('[data-page=ecosystem][aria-current=page]');
  await checkHeader('ecosystem');
  await click('.client-switch [data-agent=manual]');
  await wait('.client-manual:not([hidden])');
  await click('.client-switch [data-agent=cc-switch]');
  await wait('.client-import:not([hidden])');
  await openManual();
  await wait('[data-dispatch=input]');
  await checkHeader('home');
  assert.equal(await evaluate('window.mirageDesktop.dispatch.status().then(s => s.available)'), true);
  await click('[data-dispatch-kind=count]');
  await evaluate(`(() => {
    const field = document.querySelector('[data-dispatch=input]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'first\\n\\nsecond');
    field.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await click('[data-dispatch=run]:enabled');
  await wait('[data-dispatch=artifact]');
  assert.equal(await evaluate("document.querySelector('[data-dispatch=artifact]').textContent"), '2');
  await wait('[data-task-id]');
  await click('[data-page=routing]');
  await openManual();
  await click('[data-task-id]:enabled');
  await wait('[data-dispatch=artifact]');
  assert.equal((await evaluate('window.mirageDesktop.dispatch.list()')).length, 1);
  assert.equal((await research()).state, 'off');
  await click('[data-page=settings]');
  await wait('.settings-links');
  await checkHeader('settings');
  await wait('[data-pref=autoCheckUpdates]');
  assert.equal(await evaluate("document.querySelector('[data-settings-updates]').children.length"),2);
  assert.equal(await evaluate("document.querySelectorAll('.update-options [data-pref]').length"),2);
  assert.equal(await evaluate("!!document.querySelector('[data-pref=updateReminders]')"),false);
  if (process.platform === 'darwin') {
    await click('[data-pref=autoCheckUpdates]');
    await wait('[data-pref=autoDownload]:enabled');
  }
  await capture('settings');
  if (process.platform === 'darwin') {
    await click('[data-pref=autoCheckUpdates]');
    await wait('[data-pref=autoDownload]:disabled');
  }
  assert.equal(await evaluate("document.querySelectorAll('.settings-links button').length"), 2);
  await click('[data-section=privacy]');
  await wait('[data-research=toggle]:not(:checked)');
  await click('[data-research=toggle]');
  await wait('[data-notice=enabled]');
  assert.equal((await research()).state, 'collecting');
  await click('[data-research=toggle]');
  await wait('[data-notice=withdrawn]');
  assert.equal((await research()).state, 'off');
  await click('[data-page=routing]');
  await wait('.route-toolbar');
  await checkHeader('routing', 'routing');
  const simulateDrift = async () => {
    await click('[data-connect-clients]');
    await wait(bridgeRow);
    // Simulate an external change without editing a real gateway configuration.
    await evaluate(`{
      const original = window.fetch;
      void (window.fetch = async (...args) => {
        const response = await original(...args);
        if (!String(args[0]).endsWith('/admin/takeover/status')) return response;
        window.fetch = original;
        return Response.json({...await response.json(), status:'external_drift',
          gatewayEnabled:true, currentGatewayUrl:'http://127.0.0.1:18765'});
      });
    }`);
    wc.send('mirage:refresh-state');
    await wait(reviewRow);
  };
  await simulateDrift();
  assert.equal(await evaluate("!!document.querySelector('.gateway-panel')"),false);
  await capture('drift');
  manageBridge();
  await wait('dialog[open] [data-bridge=comparison]');
  await capture('compare-config');
  await click('[data-bridge=keep]');
  await wait(reviewRow);
  assert.equal(await evaluate("!!document.querySelector('[data-bridge=comparison]')"),false);
  wc.send('mirage:refresh-state');
  await wait(offRow);
  await visibleDeck();
  // Simulate a release event over real IPC, without downloading or installing anything.
  wc.send('mirage:update-available', { latest: '9.9.9', available: true });
  await wait('[data-page=settings] .update-dot');
  await wait('.notice-bar[data-kind=update] .primary-button');
  assert.match(await evaluate("document.querySelector('.notice-content').innerText"), /9\.9\.9/);
  await click('.notice-content .primary-button');
  await wait('.download-update');
  await click('[data-page=routing]');
  await click('[data-page=capabilities]');
  await wait('.cap-accordion');
  wc.send('mirage:navigate', 'updates');
  await wait('.check-update');
  await wait('.download-update');
  await wait('[data-section=home][aria-pressed=true]');
  await wait('[data-settings-updates]');
  await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  assert.equal(await evaluate("!!document.querySelector('[data-section=about],.release-history')"),false);
  assert.equal(await evaluate("document.querySelector('.check-update').getBoundingClientRect().bottom <= innerHeight"),true);
  await capture('updates');
  const settingsDims = window.getSize();
  window.setSize(880,580);
  await delay(150);
  await evaluate("document.querySelector('[data-settings-updates]').scrollIntoView({block:'end'})");
  await wait('[data-pref=autoCheckUpdates]');
  await capture('updates-compact');
  window.setSize(...settingsDims);
  await wait('[data-pref=autoDownload]');
  if (process.platform === 'darwin') {
    await wait('[data-pref=autoDownload]:disabled');
    await click('[data-pref=autoCheckUpdates]');
  }
  await click('[data-pref=autoDownload]:enabled');
  await wait('[data-pref=autoDownload]:not(:checked)');
  assert.equal(await evaluate('window.mirageDesktop.getPrefs().then(p=>p.autoDownload)'), false);
  await click('[data-page=routing]');
  await wait('.route-toolbar');
  await visibleDeck();
  wc.send('mirage:update-available', {
    latest: '9.9.9',
    available: true,
    ready: true,
    remind: true,
    active: true,
    notes: { zh: ['测试亮点'], en: ['Test highlight'] },
    size: 1048576,
  });
  await wait('.update-ready-dialog');
  assert.match(
    await evaluate("document.querySelector('.update-ready-dialog').innerText"),
    /测试亮点|Test highlight/,
  );
  await click('.update-later');
  await wait('[data-page=settings] .update-dot');
  assert.equal(await evaluate("!!document.querySelector('.update-ready-dialog')"), false);
  // Simulate an existing user opening the upgraded main window, then reopening it.
  writeFileSync(opened, require('../packages/ui/src/releases.json')[1].version);
  const reload = async () => {
    const loaded = once(wc, 'did-finish-load');
    wc.reload();
    await loaded;
    await visibleDeck();
    await wait('.diag-trigger');
  };
  // Existing installation with cleared renderer storage must not wait behind setup.
  await evaluate("localStorage.removeItem('mirage-welcome-seen')");
  await reload();
  await wait('dialog[open] .release-welcome');
  await checkHeader('ecosystem');
  assert.equal(await evaluate("!!document.querySelector('.setup-sheet')"),false);
  assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"),1);
  await capture('upgrade');
  const upgradeChoice = '.research-invite[data-surface=upgrade] input[type=checkbox]';
  await wait(upgradeChoice + ':not(:checked)');
  await click(upgradeChoice);
  await click('[data-research=enable]:enabled');
  await wait('.release-welcome [data-notice=enabled]');
  assert.equal((await research()).state, 'collecting');
  assert.equal(
    await evaluate("document.querySelectorAll('.release-welcome li').length"),
    require('../packages/ui/src/releases.json')[0].zh.length,
  );
  await click('.release-actions .primary-button');
  assert.equal(readFileSync(opened, 'utf8'), current);
  await reload();
  assert.equal(await evaluate("!!document.querySelector('.release-welcome')"), false);
  assert.equal(await evaluate('window.mirageDesktop.highlights(true,false)'), null);
  writeFileSync(opened, require('../packages/ui/src/releases.json')[1].version);
  await reload();
  await wait('.release-welcome');
  assert.equal((await research()).enabled, true);
  assert.equal(await evaluate("!!document.querySelector('.research-invite')"), false);
  await click('.release-actions .primary-button');
  await evaluate('window.mirageDesktop.researchChoose(false)');
  // Seed the isolated desktop profile only. Exercise the real preview and IPC
  // handoff, replacing just the OS file picker so the smoke can run unattended.
  const profile = join(process.env.MIRAGE_DATA_DIR, '..', 'profile');
  const dbDir = join(profile, 'research');
  const files = require('node:fs').readdirSync(dbDir).filter(name => name.endsWith('.sqlite3'));
  assert.equal(files.length, 1);
  const { ResearchStore } = await import('../apps/desktop/dist/research.js');
  const week = 604800000;
  const seed = new ResearchStore(join(dbDir, files[0]), () => (Math.floor(Date.now() / week) - 1) * week);
  seed.choose(true);
  for (let i = 0; i < 20; ++i) seed.begin()(i < 12);
  seed.close();
  await click('[data-page=settings]');
  await click('[data-section=privacy]');
  await click('[data-research=preview]');
  await wait('.research-report pre');
  const report = await evaluate("document.querySelector('.research-report pre').textContent");
  assert.equal(JSON.parse(report).rate, '60-79%');
  const { dialog } = require('electron');
  const saveDialog = dialog.showSaveDialog;
  const filePath = join(profile, 'sample.json');
  try {
    dialog.showSaveDialog = async () => ({ canceled: true });
    await click('[data-research=export]');
    await wait('[data-notice=cancelled]');
    assert.equal((await research()).state, 'ready');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    await click('[data-research=export]:enabled');
    await wait('[data-notice=saved]');
    assert.equal(readFileSync(filePath, 'utf8'), report);
    assert.equal((await research()).state, 'exported');
  } finally { dialog.showSaveDialog = saveDialog; }
  await click('[data-research=toggle]:checked:enabled');
  await wait('[data-notice=withdrawn]');
  assert.equal((await research()).state, 'off');
  const study = () => evaluate('window.mirageDesktop.studyStatus()');
  assert.equal((await study()).state, 'off');
  await click('[data-research=study-toggle]:not(:checked):enabled');
  await wait('[data-study=review] [data-notice=enabled]');
  assert.equal((await study()).sampleSize,0);
  assert.equal((await research()).state,'off');
  // Real desktop, real local worker, synthetic text, no external accounts.
  const { baseUrl, adminToken } = await evaluate('window.mirageDesktop.getConnection()');
  assert.equal(baseUrl, 'http://127.0.0.1:' + process.env.MIRAGE_PORT);
  let hits = 0;
  let peak = 0;
  let inflight = 0;
  const fixture = require('node:http').createServer(async (req, res) => {
    hits++;
    inflight++;
    peak = Math.max(peak,inflight);
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const {model} = JSON.parse(payload);
    if (hits > 1) {
      for (let n=0;n<80 && hits<4;n++) await delay(50);
      await delay(120);
    }
    inflight--;
    if (model === 'demo-backup') {
      res.writeHead(400,{'content-type':'application/json'});
      res.end('{"error":{"message":"Synthetic refusal"}}');
      return;
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({
      model,
      choices: [{message: {role:'assistant',content: hits === 1 ? '任务已完成，等待验收。' :
        model === 'demo-chat' ? '模拟一次上游超时，检查其余结果是否仍可验收。' : '重新打开工作台，确认已验收的任务和用量记录保持一致。'},finish_reason:'stop'}],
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
    const { DEFAULT_SANITIZER_FLAGS } = await import('@agy-mirage/core');
    await put('upstreams', {version:1,upstreams:[{
      id:'fixture',name:'本机模拟服务',protocol:'openai',networkMode:'direct',enabled:true,
      sanitizer:DEFAULT_SANITIZER_FLAGS,apiKey:'synthetic-secret',baseUrl:'http://127.0.0.1:' + fixture.address().port,
    }]});
    await put('routes', {version:1,defaultSlotId:'chat',slots:['chat','draft','backup'].map(id => ({
      slotId:id,displayName:id,maxTokens:8192,maxOutputTokens:512,supportsImages:false,
      targets:[{upstreamId:'fixture',model:'demo-' + id}],
    }))});
    const policy = await fetch(baseUrl+'/admin/usage-budget',{headers:{Authorization:'Bearer '+adminToken}});
    await put('usage-budget',{revision:(await policy.json()).revision,policy:{slots:[],
      prices:['chat','draft','backup'].map((slot,i)=>({upstreamId:'fixture',model:'demo-'+slot,input:i+1,output:i+2}))}});
    await openManual();
    await click('[data-dispatch-kind=summarize]');
    await wait('[data-dispatch=route]:enabled');
    await evaluate(`(() => {
      const route = document.querySelector('[data-dispatch=route]');
      route.selectedIndex = 1;
      route.dispatchEvent(new Event('change',{bubbles:true}));
      const text = document.querySelector('[data-dispatch=input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(text,'请汇总本次联调的进展。任务已完成，正在等待验收。');
      text.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await click('[data-dispatch=run]:enabled');
    await wait('[data-dispatch=confirm]');
    assert.equal(hits, 0);
    await click('[data-dispatch=confirm]');
    await wait('[data-dispatch=accept]:enabled');
    assert.equal(hits, 1);
    await capture('dispatch');
    await click('[data-dispatch=accept]:enabled');
    await wait('[data-dispatch=stats]:enabled');
    await click('[data-dispatch=stats]');
    await wait('[data-dispatch-stats=ready]');
    await click('.dispatch-figures summary');
    await wait('.dispatch-figures[open]');
    const snapshot = await evaluate('window.mirageDesktop.dispatch.stats("day")');
    assert.equal(snapshot.total,2);
    assert.equal(snapshot.accepted,2);
    const gateway = await fetch(baseUrl + '/admin/stats?period=day', {headers: {Authorization:'Bearer ' + adminToken}});
    const usage = await gateway.json();
    assert.equal(usage.dispatchRequests, 1);
    assert.equal(usage.dispatchTokens, 32);
    assert.equal(usage.requests, 1);
    assert.equal(usage.totalTokens, 32);
    await capture('statistics');
    await click('.request-overview .segmented button:nth-child(2)');
    await wait('[data-dispatch-stats=ready]');
    assert.equal(hits,1);
    // Send to three explicit routes, fail one and retain the two independent review receipts.
    await openManual();
    await wait('[data-dispatch-kind=prompt][aria-pressed=true]');
    await wait('[data-dispatch=route]:enabled');
    for (let i=1;i<=3;i++) {
      if (i>1) await click('[data-dispatch=add-route]:enabled');
      const key = i === 1 ? 'route' : 'route-' + i;
      await wait('[data-dispatch=' + key + ']:enabled');
      await evaluate(`(() => {
        const route = document.querySelector('[data-dispatch=${key}]');
        route.selectedIndex = ${i};
        route.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
    }
    const brief = '请为桌面版发布前的回归测试提出一条建议。';
    await evaluate(`(() => {
      const field = document.querySelector('[data-dispatch=input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(brief)});
      field.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await click('[data-dispatch=run]:enabled');
    await wait('[data-dispatch=confirm]');
    assert.equal(await evaluate("document.querySelectorAll('[data-dispatch=target]').length"),3);
    assert.equal(hits,1);
    await capture('confirm');
    await click('[data-dispatch=confirm]');
    await wait('[data-dispatch=batch]');
    assert.equal(hits,4);
    assert.equal(peak,3);
    await capture('batch');
    await click('[data-dispatch=compare]:enabled');
    await wait('[data-dispatch=comparison] [data-dispatch=inspect-result]:enabled');
    assert.equal(await evaluate("document.querySelectorAll('[data-compare-id]').length"),3);
    await capture('compare');
    await click('[data-dispatch=inspect-result]:enabled');
    await click('.request-problem .icon-button');
    const reviews = () => evaluate('window.mirageDesktop.dispatch.page("review",0)');
    const waiting = await reviews();
    assert.equal(waiting.total,2);
    assert.equal((await evaluate('window.mirageDesktop.dispatch.page("problems",0)')).total,1);
    assert.equal(new Set(waiting.items.map(item => item.slot)).size,2);
    const setField = (selector,value,tag='HTMLTextAreaElement') => evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(${tag}.prototype,'value').set.call(field,${JSON.stringify(value)});
      field.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await openHub();
    await wait('[data-review-dot]');
    const dims = window.getSize();
    const checkWidth = async () => assert.ok(await evaluate(`['.workspace main','.desk-content','.dispatch-hub','.dispatch-deck']
      .every(q => !document.querySelector(q) || document.querySelector(q).scrollWidth <= document.querySelector(q).clientWidth + 1)`));
    await checkWidth();
    await evaluate("document.documentElement.dataset.theme = 'dark'");
    await capture('tab1-hub-active');
    await click('[data-section-page=dispatch-pool]');
    await wait('[data-dispatch-pool=ready]');
    await checkWidth();
    await capture('tab2-pool-populated');
    await click('[data-section-page=queue]');
    await wait('[data-dispatch-logs=ready]');
    await click('[data-filter=problems]');
    await wait('[data-filter=problems][aria-pressed=true]');
    await click('[data-home-action=commands]');
    await wait('[data-dispatch=cli] [data-command=ask]');
    await capture('commands-modal');
    await click('.workspace-dialog .icon-button');
    await openHub();
    await evaluate("document.documentElement.dataset.theme = 'light'");
    await checkHeader('home', 'home');
    await capture('tab1-hub-light');
    window.setSize(880,580);
    await delay(200);
    await checkWidth();
    await checkHeader('home', 'home');
    await capture('compact');
    window.setSize(...dims);
    await evaluate("document.documentElement.dataset.theme = 'dark'");
    await click('[data-section-page=queue]');
    await wait('[data-dispatch-logs=ready]');
    await click('[data-filter=review]');
    await wait('[data-filter=review][aria-pressed=true]');
    await checkHeader('home', 'queue');
    const [taskA, taskB] = waiting.items;
    await wait('[data-dispatch-logs][data-center]:not([data-center=loading])');
    const origin = await evaluate(`(() => {
      const logs = document.querySelector('[data-dispatch-logs]');
      return {source: logs.dataset.logSource, status: logs.dataset.center,
        listed: logs.querySelectorAll('[data-job]').length};
    })()`);
    const desktopReview = await reviews();
    const poolReview = await evaluate('window.mirageDesktop.dispatch.poolPage("review",0)');
    for (const task of [taskA, taskB]) {
      assert.ok(desktopReview.items.some(row => row.id === task.id), 'fixture must belong to desktop');
      assert.ok(!poolReview.items.some(row => row.id === task.id), 'fixture must not belong to pool');
    }
    evidence('Review source before explicit desktop choice: ' + JSON.stringify({
      ...origin, desktop:desktopReview.total, pool:poolReview.total,
    }));
    // These review fixtures were created by the native editor; test the
    // desktop source explicitly rather than depending on automatic selection.
    await click('[data-log-source-pick=desktop]');
    await wait('[data-dispatch-logs][data-log-source=desktop][data-center=ready]');
    const rowA = '[data-job="' + taskA.id + '"]';
    const rowB = '[data-job="' + taskB.id + '"]';
    const detailA = '[data-queue-detail="' + taskA.id + '"]';
    const detailB = '[data-queue-detail="' + taskB.id + '"]';
    await click(rowA);
    await wait(detailA + ' [data-queue=accept]:enabled');
    assert.equal(await evaluate("document.querySelector('[data-queue=input]').textContent"),brief);

    let release;
    const block = {id:taskB.id, gate:new Promise(resolve => { release=resolve; }), arrived:false, done:false};
    delayedDetail = block;
    try {
      await click(rowB);
      await eventually(() => block.arrived, 'the synthetic IPC barrier must hold task B');
      await wait('[data-log-detail=loading]');
      assert.equal(await evaluate(`!!document.querySelector('[data-queue-detail],[data-queue=accept],[data-queue=reject],[data-queue=cancel],[data-queue=confirm]')`), false);
      await click(rowA);
      await wait(detailA + ' [data-queue=accept]:enabled');
      release();
      await eventually(() => block.done, 'the delayed task B receipt must be released');
      await delay(100);
      await wait(detailA + ' [data-queue=accept]:enabled');
      assert.equal(await evaluate('!!document.querySelector(' + JSON.stringify(detailB) + ')'),false);
    } finally {
      release();
      if (delayedDetail === block) delayedDetail = undefined;
    }
    const readTask = id => evaluate('window.mirageDesktop.dispatch.get(' + JSON.stringify(id) + ')');
    const verifyDecision = async (task, state, reason) => {
      let receipt;
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          receipt = await readTask(task.id);
          if (receipt.id === task.id && receipt.state === state && (!reason || receipt.reason === reason)) return;
        } catch { /* The native worker pool can be temporarily busy on Windows. */ }
        await delay(100);
      }
      assert.fail('No persisted ' + state + ' receipt for fixture ' + task.id + ': ' + receipt?.state + ' / ' + receipt?.reason);
    };
    await click('.job-events summary');
    await checkWidth();
    await capture('tab3-logs-review');
    await click(detailA + ' [data-queue=accept]:enabled');
    await verifyDecision(taskA,'accepted');
    await wait(detailB + ' [data-queue=reject]:enabled');
    await click(detailB + ' [data-queue=reject]:enabled');
    await click('[data-queue=confirm]');
    await verifyDecision(taskB,'failed','rejected');
    await verifyDecision(taskA,'accepted');
    await wait('[data-dispatch-logs] [data-log-page=empty]');
    assert.equal((await reviews()).total,0);
    evidence('Delayed A/B receipts held old actions off; native reads confirmed A accepted and B rejected');
    await wait('[data-page=home]:not(:has([data-review-dot]))');
    await reload();
    await wait('[data-agent=access]');
    const after = await evaluate('window.mirageDesktop.dispatch.stats("day")');
    assert.equal(after.total,5);
    assert.equal(after.accepted,3);
    assert.equal(after.prompt,3);
    assert.equal(after.review,0);
    assert.equal(hits,4);
    const updated = await fetch(baseUrl + '/admin/stats?period=day', { headers: {Authorization:'Bearer ' + adminToken} });
    const totals = await updated.json();
    assert.equal(totals.requests,4);
    assert.equal(totals.dispatchRequests,4);
    assert.equal(totals.dispatchTokens,96);
    assert.equal(totals.totalTokens,96);
    await click('[data-page=inspector]');
    await wait('[data-dispatch-stats=ready]');
    await checkHeader('inspector');
    await click('.dispatch-figures summary');
    await wait('[data-quality=ready]');
    const quality = await evaluate('window.mirageDesktop.dispatch.quality("day")');
    assert.equal(quality.reduce((n,r)=>n+r.rejected,0),1);
    assert.equal(quality.reduce((n,r)=>n+r.accepted,0),2);
    assert.equal(quality.reduce((n,r)=>n+r.failed,0),1);
    assert.equal((await study()).sampleSize,3);
    assert.equal((await research()).enabled,false);
    await capture('usage');
    await openManual();
    await wait('[data-dispatch=input]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=input]').value"),'');
    await evaluate(`(() => {
      const input = document.querySelector('[data-dispatch=input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, 'in-memory only');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await click('[data-page=routing]');
    await wait('.route-toolbar');
    await openManual();
    await wait('[data-dispatch=input]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=input]').value"), 'in-memory only');
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('in-memory only')"), false);
    assert.equal(hits,4);
    await wait('[data-dispatch=route]:enabled');
    const cli = process.env.MIRAGE_SMOKE_CLAUDE === '1';
    if (cli) await click('[data-dispatch=executor-claude]:enabled');
    await click('[data-advice-action=toggle]');
    await click('[data-advice-action=pool]');
    await evaluate(`(() => {
      const choice = document.querySelector('[data-advice-action=strategy]');
      choice.value = 'cost';
      choice.dispatchEvent(new Event('change',{bubbles:true}));
      const input = document.querySelector('[data-dispatch=input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, '请复核这一份合成的发布检查表。');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await wait('[data-advice-action=use]:enabled');
    await checkWidth();
    await capture('advisor');
    await click('[data-advice-action=use]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=route]').selectedIndex"),1);
    assert.equal(hits,4);
    await click('[data-dispatch=run]:enabled');
    await wait('[data-dispatch=confirm]');
    assert.equal(hits,4);
    if (cli) {
      assert.ok((await evaluate("document.querySelector('[data-dispatch=approved-executor]').textContent")).includes('Claude Code'));
      await capture('claude-confirm');
    }
    await click('[data-dispatch=confirm]');
    await wait('[data-dispatch=accept]:enabled');
    assert.equal(hits,5);
    const last = (await reviews()).items[0];
    assert.equal(last.executor,cli?'claude':undefined);
    assert.equal(last.slot,'chat');
    assert.equal((await study()).sampleSize,3);
    await capture('result');
    await click('[data-dispatch=accept]:enabled');
    await wait('[data-dispatch=stats]:enabled');
    assert.equal((await study()).sampleSize,4);
    await click('[data-page=inspector]');
    await wait('[data-dispatch-stats=ready]');
    await click('.dispatch-figures summary');
    await wait('[data-quality=ready]');
    assert.equal((await evaluate('window.mirageDesktop.dispatch.stats("day")')).total,6);
    const ledger = await (await fetch(baseUrl + '/admin/stats?period=day', { headers: {Authorization:'Bearer ' + adminToken} })).json();
    assert.equal(ledger.dispatchRequests,5);
    assert.equal(ledger.dispatchTokens,128);
    assert.equal(ledger.totalTokens,128);
    await capture('quality');
    // Exercise the real deck and main process against synthetic, user-scoped client files.
    const agentHome = join(process.env.MIRAGE_DATA_DIR, 'agent-sandbox');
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
    const listAgents = () => evaluate('window.mirageDesktop.agents.list()');
    assert.equal((await listAgents()).filter(a=>a.detected).length,8);
    const numbers = text => (text.match(/\d+/g) || []).map(Number);
    const restoreManaged = '[data-agent=restore-all]';
    const openBulk = async () => {
      await wait('[data-agent=batch-menu]');
      if (!await evaluate("!!document.querySelector('details.agent-bulk[open]')")) await click('[data-agent=batch-menu]');
    };
    const checkMixed = async () => {
      await openBulk();
      await wait('[data-agent=batch-connect]:enabled');
      await wait('[data-agent=restore-all]:enabled');
      assert.equal(await evaluate("!!document.querySelector('.agent-summary,[data-agent=master]')"),false);
      const remaining = (await listAgents()).filter(a => a.detected && a.state === 'off' && a.actions.includes('takeover'));
      const label = await visibleText('[data-agent=batch-connect]');
      assert.match(label, /预览接管|preview setup/i);
      assert.deepEqual(numbers(label), [remaining.length]);
    };
    const checkBatch = async (action, expected, skipped) => {
      await wait('[data-agent=confirm]:enabled');
      const eligible = await evaluate('document.querySelectorAll("[data-agent-plan][data-eligible=true]").length');
      assert.equal(eligible, expected);
      assert.deepEqual(numbers(await visibleText('[data-agent=counts]')), [eligible, skipped]);
      const confirm = await visibleText('[data-agent=confirm]');
      assert.deepEqual(numbers(confirm), [eligible]);
      assert.match(confirm, action === 'takeover'
        ? /接管\s*\d+\s*个客户端|Connect \d+ clients?/i
        : /恢复\s*\d+\s*个客户端|Restore \d+ clients?/i);
    };
    const checkPortrait = async () => {
      await wait('[data-agent-banner=dispatch]');
      assert.ok(await evaluate(`(async () => {
        const logo = document.querySelector('[data-agent-banner=dispatch]');
        await logo.decode();
        return logo.naturalWidth > 200 && logo.naturalHeight > 50 &&
          document.querySelectorAll('[data-agent-row]').length === document.querySelectorAll('[data-agent-art]').length;
      })()`));
    };
    const checkRowArtwork = async () => {
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('[data-agent-row]')).filter(row => {
        const art = row.querySelector('[data-agent-art]').getBoundingClientRect();
        if (!art.width) return false;
        const label = row.querySelector('.agent-focus > span:last-child').getBoundingClientRect();
        const status = row.querySelector('.agent-status').getBoundingClientRect();
        return label.right > art.left || art.right > status.left;
      }).map(row => row.dataset.agentRow)`),[]);
    };
    await checkPortrait();
    for (const id of ['hermes','pi']) {
      await click('[data-agent-row='+id+'] [data-agent=focus]');
      await wait('[data-agent-row='+id+'][data-selected=true] [data-agent-art='+id+']');
      await checkPortrait();
      await checkWidth();
      await evaluate("document.querySelector('[data-agent-row="+id+"]').scrollIntoView({block:'nearest'})");
      await capture('agent-'+id);
    }
    const one = '[data-agent-row=claude]';
    const scrollClientsToTop = () => evaluate(`(() => {
      let parent = document.querySelector('[data-agent=overview]');
      while (parent) { parent.scrollTop = 0; parent = parent.parentElement; }
    })()`);
    await scrollClientsToTop();
    const overview = await visibleText('[data-agent=overview]');
    await wait('.agent-others:not([open]) [data-agent-row=openclaw]');
    assert.equal(await evaluate("document.querySelector('[data-agent=manual-group]').parentElement.open"),false);
    await click('[data-agent=undetected]');
    await click('[data-agent-row=openclaw] [data-agent=pin]');
    await wait('.agent-panel > [data-agent-row=openclaw] [data-agent=pin][aria-pressed=true]');
    await click('[data-agent-row=openclaw] [data-agent=pin]');
    await wait('.agent-others [data-agent-row=openclaw]');
    await click('[data-agent=undetected]');
    await scrollClientsToTop();
    await evaluate(`(() => {
      const row = document.querySelector('[data-agent-row=claude]');
      row.scrollIntoView({block:'center'});
      const box = row.getBoundingClientRect();
      document.elementFromPoint(box.left+4, box.top+box.height/2).click();
    })()`);
    await wait('[data-agent-row=claude][data-selected=true] .agent-row-hint');
    assert.equal(await visibleText('[data-agent=overview]'), overview);
    await scrollClientsToTop();
    await checkPortrait();
    await checkWidth();
    await capture('agent-focus');
    await click('[data-agent-row=claude-desktop] [data-agent=toggle]');
    assert.equal(await evaluate("!!document.querySelector('[data-agent=mode]')"),false);
    await wait('[data-agent-plan=claude-desktop][data-eligible=true]');
    await click('.agent-catalog summary');
    await wait('.agent-catalog[open] [data-agent=model]:enabled');
    assert.equal(await evaluate("document.querySelectorAll('.agent-catalog-list code').length"),3);
    await capture('claude-setup');
    await click('[data-agent=cancel]');
    // Now simulate a managed policy for the partial-batch and rollback checks.
    const protectedDesktop = support + '/Claude/claude_desktop_config.json';
    examples[protectedDesktop] = '{"deploymentMode":"1p","managedConfig":true}';
    writeFileSync(join(agentHome,protectedDesktop),examples[protectedDesktop]);
    await click(one + ' [data-agent=toggle]');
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
    await click(one + ' [data-agent=toggle]');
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
    await checkMixed();
    await click('[data-agent=batch-connect]');
    await wait('[data-agent-plan=claude-desktop][data-eligible=false]');
    await checkBatch('takeover',6,1);
    await visibleText('[data-agent-plan=claude-desktop][data-eligible=false][open] .agent-issue');
    await capture('agent-batch');
    await click('[data-agent=confirm]');
    await wait('[data-agent-row=gemini][data-state=managed]');
    await checkPortrait();
    assert.equal((await listAgents()).filter(a=>a.state==='managed').length,7);
    assert.equal(await evaluate("document.body.textContent.includes('mrg_')"),false);
    await click('[data-agent=refresh]');
    await wait('[data-agent=access][aria-busy=false]');
    await scrollClientsToTop();
    await checkMixed();
    await click('[data-agent=batch-menu]');
    await scrollClientsToTop();
    await capture('agent-joint');
    await openBulk();
    // A detected client may be ineligible at preview time. Nothing can be applied.
    await click('[data-agent=batch-connect]');
    await wait('[data-agent-plan=claude-desktop][data-eligible=false][open]');
    await wait('[data-agent=confirm]:disabled');
    assert.deepEqual(numbers(await visibleText('[data-agent=counts]')), [0, 1]);
    await capture('agent-blocked');
    await click('[data-agent=cancel]');
    await checkMixed();
    assert.equal((await listAgents()).filter(a=>a.state==='managed').length,7);
    // Hide the one unsupported fixture to exercise the fully managed state.
    const desktopDir = join(agentHome, support, 'Claude');
    const {renameSync} = require('node:fs');
    const managedFiles = Object.keys(examples).filter(path => !path.endsWith('/claude_desktop_config.json'));
    const snapshotFiles = () => managedFiles.map(path => readFileSync(join(agentHome,path),'utf8'));
    const beforeCancel = snapshotFiles();
    renameSync(desktopDir,desktopDir + '-hidden');
    try {
      await click('[data-agent=refresh]');
      await openBulk();
      await wait('[data-agent=restore-all]:enabled');
      assert.equal(await evaluate("!!document.querySelector('[data-agent=batch-connect]')"), false);
      const label = await visibleText('[data-agent=restore-all]');
      assert.match(label, /预览恢复|preview restore/i);
      assert.deepEqual(numbers(label), [7]);
      await scrollClientsToTop();
      await capture('agent-all');
      await click(restoreManaged);
      await checkBatch('restore',7,0);
      await click('[data-agent=cancel]');
      await openBulk();
      await wait('[data-agent=restore-all]:enabled');
      assert.deepEqual(snapshotFiles(),beforeCancel);
      assert.equal((await listAgents()).filter(a=>a.state==='managed').length,7);
    } finally {
      renameSync(desktopDir + '-hidden',desktopDir);
    }
    await click('[data-agent=refresh]');
    await checkMixed();
    window.setSize(880,580);
    await delay(170);
    await checkWidth();
    await evaluate("document.documentElement.dataset.theme = 'light'");
    await checkRowArtwork();
    await checkHeader('ecosystem');
    await capture('agent-compact');
    window.setSize(...dims);
    await evaluate("document.documentElement.dataset.theme = 'dark'");
    writeFileSync(currentFile,'{"theme":"external"}');
    await click('[data-agent=refresh]');
    await wait(one+'[data-state=conflict]');
    await openBulk();
    await click(restoreManaged);
    await checkBatch('restore',6,1);
    await capture('agent-restore-batch');
    await click('[data-agent=confirm]:enabled');
    await wait('[data-agent-row=gemini][data-state=off]');
    assert.equal(readFileSync(currentFile,'utf8'),'{"theme":"external"}');
    await click(one+' [data-agent=details]');
    await click('[data-agent=forget]');
    await wait('[data-agent=ack-forget]');
    await wait('[data-agent=confirm]:disabled');
    assert.match(await visibleText('[data-agent=confirm]'), /确认忘记|forget/i);
    await click('[data-agent=ack-forget]');
    await click('[data-agent=confirm]:enabled');
    await wait(one+'[data-state=off]');
    assert.equal(await access(),401);
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    for (const [path,body] of Object.entries(examples)) {
      if (path!=='.claude/settings.json') assert.equal(readFileSync(join(agentHome,path),'utf8'),body);
    }
    assert.equal(hits,5);
    const vs = process.platform === 'win32' ? 'AppData/Roaming' : support;
    for (const dir of ['.copilot','.codebuddy','.workbuddy','.workbuddy-ai','.zcode/v2',
        '.qoder','.qoder-cn',vs+'/Qoder',vs+'/Qoder CN',vs+'/Code/User']) {
      require('node:fs').mkdirSync(join(agentHome,dir), {recursive:true});
    }
    const added = {'.openclaw/openclaw.json':'{}','.kimi-code/config.toml':'','.omp/agent/models.yml':'providers: {}',
      '.minimax/config.yaml':'custom_provider: {}','.dsh/profiles/web/cordis.patch.yml':'[]'};
    for (const [path, body] of Object.entries(added)) {
      require('node:fs').mkdirSync(require('node:path').dirname(join(agentHome,path)), {recursive:true});
      writeFileSync(join(agentHome,path), body);
    }
    await click('[data-agent=refresh]');
    await wait('[data-agent-row=workbuddy-global] [data-agent=setup]');
    const expandManual = async () => {
      if (!await evaluate("document.querySelector('[data-agent=manual-group]').parentElement.open")) await click('[data-agent=manual-group]');
    };
    await expandManual();
    const inventory = await listAgents();
    assert.equal(inventory.filter(a=>a.detected).length,23);
    assert.equal(inventory.filter(a=>a.actions.includes('takeover')).length,15);
    await checkPortrait();
    await scrollClientsToTop();
    await capture('agent-overview');
    const centers = await evaluate(`Array.from(document.querySelectorAll('.agent-panel .agent-row > :is(.agent-switch,.agent-setup)'), el => {
      const box = el.getBoundingClientRect();
      return box.width ? box.left + box.width / 2 : null;
    }).filter(x=>x!==null)`);
    assert.ok(centers.length >= 20 && Math.max(...centers) - Math.min(...centers) < 1, 'Client actions aligned');
    const inputValue = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').value');
    const chooseValue = (selector,value) => evaluate('(() => { const el=document.querySelector('+JSON.stringify(selector)+');el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true})); })()');
    await setField('[data-agent=search]','qoder','HTMLInputElement');
    await wait('[data-agent-row=qoder-cn]');
    assert.equal(await evaluate("document.querySelectorAll('[data-agent-row][data-state=assisted]').length"),4);
    assert.equal(await evaluate("!!document.querySelector('[data-agent=batch-menu]')"),false);
    assert.equal(await evaluate("!!document.querySelector('[data-agent-row] [role=switch]')"),false);
    await click('[data-agent-row=qoder] [data-agent=setup]');
    await wait('[data-qoder-local]');
    assert.equal(await evaluate("!!document.querySelector('[data-key-scope]')"),false);
    await capture('qoder');
    await click('[data-qoder-local]');
    await wait('[data-key-scope]');
    assert.equal(await inputValue('.client-guide input[type=text]'),'Qoder CLI (Global)');
    await click('dialog:has(.client-guide) .routing-heading button');
    await click('[data-agent-row=qoder-desktop] [data-agent=setup]');
    await wait('[data-qoder=qoder-desktop]');
    assert.equal(await inputValue('.client-guide input[type=text]'),'Qoder Desktop (Global)');
    assert.equal(await inputValue('[data-key-scope]'),'all');
    assert.equal(await evaluate("document.querySelectorAll('[data-qoder-model]').length"),3);
    assert.equal(await visibleText('[data-qoder-copy=url-chat]'),baseUrl+'/v1');
    await capture('qoder-desktop');
    await chooseValue('[data-qoder-protocol]','responses');
    await wait('[data-qoder-copy=url-responses]');
    assert.equal(await visibleText('[data-qoder-copy=url-responses]'),baseUrl+'/v1');
    await chooseValue('[data-qoder-protocol]','messages');
    await wait('[data-qoder-copy=url-messages]');
    assert.equal(await visibleText('[data-qoder-copy=url-messages]'),baseUrl);
    await chooseValue('[data-key-scope]','selected');
    await wait('.client-slot-options');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('[data-qoder-model]'),el=>el.dataset.qoderModel)"),['chat']);
    await click('.client-guide .client-actions .primary-button');
    await wait('.client-guide .client-success');
    assert.equal(await evaluate("document.querySelector('.client-guide').textContent.includes('mrg_')"),false);
    assert.equal(await evaluate("document.querySelectorAll('[data-qoder-model]').length"),1);
    assert.equal((await listAgents()).find(a=>a.id==='qoder-desktop').state,'assisted');
    await click('[data-qoder-keys]');
    await click('.client-key-row button[aria-label$="Qoder Desktop (Global)"]');
    await click('dialog .client-remove');
    await wait('.client-keys:not(:has(dialog)):not(:has(button[aria-label$="Qoder Desktop (Global)"]))');
    await click('.client-switch [data-agent=overview]');
    await wait('[data-agent=batch-menu]');
    await expandManual();
    await click('[data-agent-row=zcode] [data-agent=setup]');
    await wait('[data-agent-plan=zcode][data-eligible=true]');
    assert.match(await visibleText('[data-agent=confirm]'), /^仅添加$|^Add only$/i);
    await click('[data-agent=cancel]');
    assert.equal(require('node:fs').existsSync(join(agentHome,'.zcode/v2/provider_config.json')),false);
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    const allClients = (action,ids) => evaluate(`(async () => {
      const api = window.mirageDesktop.agents;
      const plan = await api.preview({action:${JSON.stringify(action)},ids:${JSON.stringify(ids)},model:'chat'});
      return api.apply(plan.id);
    })()`);
    const automatic = ['openclaw','kimi','omp','copilot','codebuddy','dsh','mcode'];
    const additive = ['copilot-vscode','workbuddy','workbuddy-global','zcode'];
    for (const [action,ids] of [['takeover',automatic],['add',additive]]) {
      const results = await allClients(action,ids);
      assert.deepEqual(results.filter(row => !row.ok),[]);
      assert.equal(results.length,ids.length);
    }
    await click('[data-agent=refresh]');
    await wait('[data-agent-row=zcode][data-state=added] [data-agent-action=undo]');
    assert.equal(await evaluate("!!document.querySelector('[data-state=added] [role=switch]')"),false);
    await evaluate("document.querySelector('[data-agent-row=copilot]').scrollIntoView({block:'center'})");
    await checkRowArtwork();
    await capture('agent-more');
    await evaluate("document.querySelector('[data-agent-row=hermes]').scrollIntoView({block:'center'})");
    await capture('agent-icons');
    await openBulk();
    await click(restoreManaged);
    await checkBatch('restore',automatic.length,0);
    await click('[data-agent=confirm]');
    await wait('[data-agent-row=kimi][data-state=off]');
    assert.equal((await listAgents()).filter(a=>a.state==='added').length,additive.length);
    await expandManual();
    await click('[data-agent-row=zcode] [data-agent=setup]');
    await wait('[data-agent-plan=zcode][data-eligible=true]');
    assert.match(await visibleText('[data-agent=confirm]'), /^撤销添加$|^Undo addition$/i);
    await capture('restore');
    await click('[data-agent=confirm]:enabled');
    await wait('[data-agent-row=zcode][data-state=off]');
    assert.deepEqual((await allClients('restore',additive.filter(id => id !== 'zcode'))).filter(a=>!a.ok),[]);
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    // A previous manual DSH selection must not be silently promoted or removed.
    const web = join(agentHome,'.dsh/profiles/web/cordis.patch.yml');
    const fixed = '- id: agent-default-model\n  config: { provider: other, model: old, reasoningEffort: high }\n';
    writeFileSync(web,fixed);
    const dsh = '[data-agent-row=dsh]';
    await click(dsh+' [data-agent=toggle]');
    await wait('[data-agent=preview-add]');
    await wait('[data-agent=confirm]:disabled');
    await click('[data-agent=preview-add]');
    await wait('[data-agent-plan=dsh][data-eligible=true]');
    assert.match(await visibleText('[data-agent=confirm]'), /^仅添加$|^Add only$/i);
    await click('[data-agent=confirm]:enabled');
    await wait(dsh+'[data-state=added] [data-agent=toggle][aria-checked=false]');
    await click(dsh+' [data-agent-action=undo]');
    await click('[data-agent=confirm]:enabled');
    await wait(dsh+'[data-state=off]');
    assert.equal(readFileSync(web,'utf8'),fixed);
    writeFileSync(web,added['.dsh/profiles/web/cordis.patch.yml']);
    const mcode = '[data-agent-row=mcode]';
    assert.ok((await allClients('add',['mcode']))[0].ok);
    await click('[data-agent=refresh]');
    await wait(mcode+'[data-state=added] [data-agent=toggle][aria-checked=false]');
    await click(mcode+' [data-agent=toggle]');
    await wait('[data-agent=upgrade-added]');
    await click('[data-agent=confirm]:enabled');
    await wait(mcode+'[data-state=managed]');
    await click(mcode+' [data-agent=toggle]');
    await wait('[data-agent=restore-to-added]');
    await click('[data-agent=confirm]:enabled');
    await wait(mcode+'[data-state=added]');
    await click(mcode+' [data-agent-action=undo]');
    await click('[data-agent=confirm]:enabled');
    await wait(mcode+'[data-state=off]');
    assert.equal((await listAgents()).filter(a=>a.keyId).length,0);
    for (const [path,body] of Object.entries(added)) assert.equal(readFileSync(join(agentHome,path),'utf8'),body);
    await click('[data-page=routing]');
    await wait('.route-toolbar');
    await capture('routing');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.route-toolbar [data-section-page]'), b=>b.dataset.sectionPage)"), ['routing','capabilities']);
    assert.equal(await evaluate("!!document.querySelector('.route-toolbar :is(.new-route,[data-bridge])')"),false);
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
    await click('[data-back-type]');
    await click('.slot-chooser [data-type=group]');
    await wait('.group-editor[open] [data-back-type]');
    await setField(groupName,'协作示例','HTMLInputElement');
    await setField('.group-editor .group-fields label:nth-child(2) input','example-group','HTMLInputElement');
    await chooseValue('.group-primary [data-provider]', 'fixture');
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
    await capture('slot-group');
    await click(addRole);
    await wait('[data-kind=executor] [data-role-delete]');
    await click('[data-kind=executor] [data-role-delete]');
    await click('.group-editor [data-back-type]');
    await click('[data-type=single]');
    await wait(singleName);
    assert.equal(await inputValue(singleName), '日常对话');
    await click('[data-back-type]');
    await click('[data-type=group]');
    await wait('.group-editor[open]');
    assert.equal(await inputValue(groupName), '协作示例');
    assert.equal(await inputValue('[data-role-label]'), '文档校对');
    await click('.group-editor .modal-footer .primary-button:enabled');
    await wait('[data-slot=example-group][aria-pressed=true] .group-badge');
    await wait('[data-slot=chat]');
    await capture('slots-together');
    await click('[data-connect-clients]');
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
    await click('[data-agent=routes]');
    await click('[data-slot=example-group]');
    await click('.edit-route');
    await wait('.group-editor[open]:not(:has([data-back-type])) [data-role-id]');
    assert.equal(await inputValue(groupName), '协作示例');
    assert.equal(await inputValue('[data-role-label]'), '文档校对');
    assert.match(await inputValue('[data-role-keywords]'),/错别字/);
    await click('[data-role-delete]');
    assert.equal(await evaluate("!!document.querySelector('[data-role-id]')"),false);
    await click('.group-editor .modal-header .icon-button');
    await simulateDrift();
    manageBridge();
    await wait('dialog[open] .bridge-choices .apply-bridge');
    assert.match(await visibleText('[data-bridge=keep]'), /保留现状|Keep current/);
    assert.match(await visibleText('.bridge-choices .apply-bridge'), /重新接管|Reconnect/);
    await capture('drift-ready');
    await click('[data-bridge=keep]');
    wc.send('mirage:refresh-state');
    await wait(offRow);
    await click('.rail [data-page=upstreams]');
    await wait('.providers-page');
    await checkHeader('upstreams');
    await capture('providers');
    await click('.rail [data-page=routing]');
    await click('[data-section-page=capabilities]');
    await wait('.cap-accordion');
    await checkHeader('routing', 'capabilities');
    await capture('capabilities');
    await click('[data-page=settings]');
    await click('[data-section=privacy]');
    await wait('[data-research=study-toggle]:checked:enabled');
    await capture('privacy');
    await click('[data-research=study-toggle]:checked:enabled');
    await wait('[data-study=review] [data-notice=withdrawn]');
    assert.deepEqual(await study(), {enabled:false,state:'off'});
    assert.equal((await research()).state,'off');
    await click('[data-section=home]');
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
      await checkHeader('routing', 'routing');
      await capture('header-english');
      window.setSize(880,580);
      await delay(200);
      // Minimum size: client setup remains reachable without a second takeover menu.
      await checkHeader('routing','routing');
      assert.ok(await evaluate(`(() => {
        const button=document.querySelector('[data-connect-clients]').getBoundingClientRect();
        return button.right <= innerWidth && !!document.elementFromPoint(button.x+8,button.y+8)?.closest('[data-connect-clients]');
      })()`));
      await capture('route-compact');
      await click('[data-connect-clients]');
      await wait(bridgeRow);
      await click('[data-page=settings]');
      await checkHeader('settings');
      window.setSize(...dims);
    } finally {
      await click('[data-page=settings]');
      await click('[data-section=home]');
      await wait(language);
      await chooseLanguage(originalLanguage);
    }
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
  if (process.platform === 'darwin') await checkDock(window);
  await checkTrayGeometry(window);
  evidence('Tray geometry passed: refreshed all fixture SKUs and supplier options; 368×460; 4/14 slots; zh-CN/en; light/dark');
  app.once('quit', (_event, code) => {
    if (code === 0)
      writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'passed'), process.platform);
  });
  app.quit();
}

if (process.versions.electron) {
  setTimeout(() => {
    if (process.env.MIRAGE_DATA_DIR)
      writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'failure'), 'Desktop smoke timed out after ' + smokeTimeout + 'ms');
    require('electron').app.exit(1);
  }, smokeTimeout).unref();
  smoke().catch((error) => {
    console.error(error);
    if (process.env.MIRAGE_DATA_DIR)
      writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'failure'), error.stack || String(error));
    require('electron').app.exit(1);
  });
} else {
  (async () => {
    const errors = [];
    await launch().catch(error => errors.push(error));
    if (process.env.CI === 'true' && !Object.keys(process.env).some(key =>
      key.startsWith('MIRAGE_SMOKE_') && process.env[key] === '1')) {
      process.env.MIRAGE_SMOKE_PAGING = '1';
      await launch().catch(error => errors.push(error));
    }
    if (errors.length) throw new AggregateError(errors, 'Native smoke failed');
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
