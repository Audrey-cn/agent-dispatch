// Run the compiled Electron app with isolated gateway, config and Chromium profiles.
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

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
  await assert.rejects(panel.webContents.executeJavaScript('window.mirageDesktop.dispatch.list()'));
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
      MIRAGE_SMOKE_CAPTURE: process.env.MIRAGE_SMOKE_CAPTURE || '',
    };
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
        timeout: 100000,
        killSignal: 'SIGKILL',
        env: { ...process.env, ...env },
      },
    );
    const failure = join(root, 'failure');
    if (require('node:fs').existsSync(failure)) throw Error(readFileSync(failure, 'utf8'));
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    assert.equal(readFileSync(config, 'utf8'), '{}');
    assert.equal(readFileSync(join(root, 'passed'), 'utf8'), process.platform);
    console.log('Desktop smoke passed on', process.platform, process.arch);
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  }
}

async function smoke() {
  const { app } = require('electron');
  assert.ok(process.env.MIRAGE_CONFIG_PATH && process.env.MIRAGE_DATA_DIR && process.env.MIRAGE_PORT);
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
    mkdirSync(process.env.MIRAGE_DATA_DIR, { recursive: true });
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
  if (process.platform === 'darwin') {
    Object.defineProperty(app, 'isPackaged', { value: false });
    const expected = join(process.resourcesPath, 'branding', 'MirageDock.png');
    assert.equal(dockImage, expected, 'packaged app should refresh its running Dock tile');
    assert.equal(require('electron').nativeImage.createFromPath(expected).isEmpty(), false);
  }
  const wc = window.webContents;
  if (wc.isLoading() || !wc.getURL()) await once(wc, 'did-finish-load');
  const evaluate = (code) => wc.executeJavaScript(code);
  const wait = async (selector) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (process.env.MIRAGE_SMOKE_CAPTURE) writeFileSync(join(process.env.MIRAGE_SMOKE_CAPTURE, 'failure.png'), (await wc.capturePage()).toPNG());
    throw Error('Missing desktop control: ' + selector);
  };
  async function click(selector) {
    await wait(selector);
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  }
  const research = () => evaluate('window.mirageDesktop.researchStatus()');
  const welcomeChoice = '.research-invite[data-surface=welcome] input[type=checkbox]';
  await wait(welcomeChoice + ':not(:checked)');
  await wait('[data-research=enable]:disabled');
  assert.equal((await research()).state, 'off');
  await click(welcomeChoice);
  await wait('[data-research=enable]:enabled');
  assert.equal((await research()).enabled, false, 'selecting without confirmation is not consent');
  await click('.guide-links button:last-child');
  await wait('.diag-trigger');
  await wait('[data-home=ready]');
  await click('[data-home-action=example]');
  await wait('[data-dispatch-kind=json][aria-pressed=true]');
  assert.deepEqual(JSON.parse(await evaluate("document.querySelector('[data-dispatch=input]').value")), {status:'ready',items:[3,2,1]});
  await click('[data-page=home]');
  const opened = join(process.env.MIRAGE_DATA_DIR, 'desktop-version.txt');
  assert.equal(readFileSync(opened, 'utf8'), current);
  assert.equal(await evaluate("!!document.querySelector('.release-welcome')"), false);
  await click('.fold-rail');
  await wait('.rail-folded .fold-rail[aria-expanded=false]');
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
  assert.equal(await evaluate("document.querySelectorAll('.eco-deeplink-btn').length"), 8);
  assert.equal(await evaluate("document.querySelector('.client-manual').hidden"), true);
  await wait('[data-page=ecosystem][aria-current=page]');
  await click('.client-switch button:first-child');
  await wait('.client-manual:not([hidden])');
  await click('.client-switch button:last-child');
  await wait('.client-import:not([hidden])');
  await click('[data-page=dispatch]');
  await wait('[data-dispatch=input]');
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
  await click('[data-page=dispatch]');
  await click('[data-task-id]:enabled');
  await wait('[data-dispatch=artifact]');
  assert.equal((await evaluate('window.mirageDesktop.dispatch.list()')).length, 1);
  assert.equal((await research()).state, 'off');
  await click('[data-page=settings]');
  await wait('.settings-links');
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
  await wait('.gateway-info[data-attention] .gateway-title svg');
  assert.match(
    await evaluate("document.querySelector('.gateway-title').textContent"),
    /外部配置已变更|Configuration changed/,
  );
  const theme = await evaluate('document.documentElement.dataset.theme');
  for (const mode of ['dark', 'light']) {
    const style = await evaluate(`(() => {
      document.documentElement.dataset.theme = '${mode}';
      const title = document.querySelector('.gateway-title');
      const css = getComputedStyle(title);
      const probe = document.createElement('span');
      title.append(probe);
      const color = name => {
        probe.style.color = 'var(--' + name + ')';
        return getComputedStyle(probe).color;
      };
      const result = {background:css.backgroundColor, padding:css.padding,
        title:css.color, text:color('text'), icon:getComputedStyle(title.querySelector('svg')).color,
        warning:color('warn')};
      probe.remove();
      return result;
    })()`);
    assert.equal(style.background, 'rgba(0, 0, 0, 0)', mode + ' gateway warning must not paint a banner');
    assert.equal(style.padding, '0px');
    assert.equal(style.title, style.text);
    assert.equal(style.icon, style.warning);
  }
  await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
  wc.send('mirage:refresh-state');
  await wait('.gateway-info:not([data-attention]), .connection-chip');
  // Simulate a release event over real IPC, without downloading or installing anything.
  wc.send('mirage:update-available', { latest: '9.9.9', available: true });
  await wait('[data-page=settings] .update-dot');
  await wait('.notice-bar[data-kind=update] .primary-button');
  assert.match(await evaluate("document.querySelector('.notice-content').innerText"), /9\.9\.9/);
  await click('.notice-content .primary-button');
  await wait('.download-update');
  await click('[data-page=capabilities]');
  await wait('.cap-accordion');
  wc.send('mirage:navigate', 'updates');
  await wait('.check-update');
  await wait('.download-update');
  await wait('.release-history');
  await wait('[data-pref=autoDownload]');
  if (process.platform === 'darwin') {
    await wait('[data-pref=autoDownload]:disabled');
    await click('[data-pref=autoCheckUpdates]');
  }
  await click('[data-pref=autoDownload]:enabled');
  await wait('[data-pref=autoDownload]:not(:checked)');
  assert.equal(await evaluate('window.mirageDesktop.getPrefs().then(p=>p.autoDownload)'), false);
  await click('[data-page=routing]');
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
    await wait('.diag-trigger');
  };
  await reload();
  await wait('.release-welcome');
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
    await click('[data-page=dispatch]');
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
    const capture = async name => {
      if (!process.env.MIRAGE_SMOKE_CAPTURE) return;
      await delay(350);
      writeFileSync(join(process.env.MIRAGE_SMOKE_CAPTURE, name + '.png'), (await wc.capturePage()).toPNG());
    };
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
    await click('[data-page=home]');
    await wait('[data-home=ready]');
    await click('[data-home-action=create]');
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
    await click('.request-problem .icon-button');
    const reviews = () => evaluate('window.mirageDesktop.dispatch.page("review",0)');
    const waiting = await reviews();
    assert.equal(waiting.total,2);
    assert.equal((await evaluate('window.mirageDesktop.dispatch.page("problems",0)')).total,1);
    assert.equal(new Set(waiting.items.map(item => item.slot)).size,2);
    await click('[data-page=home]');
    await wait('[data-home=ready]');
    await wait('[data-waiting=true]');
    const dims = window.getSize();
    const checkWidth = async () => assert.ok(await evaluate(`['.workspace main','.desk-content','.task-center','.dispatch-home','.dispatch-deck']
      .every(q => !document.querySelector(q) || document.querySelector(q).scrollWidth <= document.querySelector(q).clientWidth + 1)`));
    await checkWidth();
    await evaluate("document.documentElement.dataset.theme = 'dark'");
    await capture('home');
    await evaluate("document.documentElement.dataset.theme = 'light'");
    await capture('home-light');
    window.setSize(888,594);
    await delay(200);
    await checkWidth();
    await capture('compact');
    window.setSize(...dims);
    await evaluate("document.documentElement.dataset.theme = 'dark'");
    await click('[data-home-action=queue]');
    await wait('[data-filter=review][aria-pressed=true]');
    await wait('[data-queue=accept]:enabled');
    assert.equal(await evaluate("document.querySelector('[data-queue=input]').textContent"),brief);
    await click('.job-events summary');
    await checkWidth();
    await capture('queue');
    await click('[data-queue=accept]:enabled');
    await wait('[data-queue-detail="' + waiting.items[1].id + '"]');
    await click('[data-queue=reject]:enabled');
    await click('[data-queue=confirm]');
    await wait('.task-center .job-panel.job-empty');
    assert.equal((await reviews()).total,0);
    await click('[data-filter=accepted]');
    await wait('[data-queue=draft]');
    await click('[data-queue=draft]');
    await wait('[data-dispatch=input]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=input]').value"),brief);
    await wait('[data-dispatch=route]:enabled');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=route]').value"),'');
    await reload();
    await wait('[data-home=ready]');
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
    await click('.dispatch-figures summary');
    await capture('usage');
    await click('[data-page=dispatch]');
    await wait('[data-dispatch=input]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=input]').value"),'');
    await evaluate(`(() => {
      const input = document.querySelector('[data-dispatch=input]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, 'in-memory only');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await click('[data-page=routing]');
    await wait('.route-toolbar');
    await click('[data-page=dispatch]');
    await wait('[data-dispatch=input]');
    assert.equal(await evaluate("document.querySelector('[data-dispatch=input]').value"), 'in-memory only');
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('in-memory only')"), false);
    assert.equal(hits,4);
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
  if (process.platform === 'darwin') await checkDock(window);
  app.once('quit', (_event, code) => {
    if (code === 0)
      writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'passed'), process.platform);
  });
  app.quit();
}

if (process.versions.electron) {
  setTimeout(() => require('electron').app.exit(1), 85000);
  smoke().catch((error) => {
    console.error(error);
    if (process.env.MIRAGE_DATA_DIR)
      writeFileSync(join(process.env.MIRAGE_DATA_DIR, '..', 'failure'), error.stack || String(error));
    require('electron').app.exit(1);
  });
} else {
  launch().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
