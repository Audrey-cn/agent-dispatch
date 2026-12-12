// Run from the repository root after npm run build. No real credentials or client state required.
// Compare the current run with evidence.json (baseline) and after.json (v0.4.0).
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createMirageServer } from '../../../packages/core/dist/index.js';
import {
  previewCcSwitchProviders,
  applyCcSwitchImport,
} from '../../../packages/core/dist/router/cc-switch-import.js';
import assert from 'node:assert/strict';
const root = mkdtempSync(join(tmpdir(), 'mirage-check-'));
const servers = [];
function make(name) {
  const dir = join(root, name);
  mkdirSync(dir);
  const app = createMirageServer({
    dataDir: dir,
    port: 0,
    watch: false,
    sandbox: true,
    configPath: join(dir, 'config.json'),
    ccSwitchLiveStatePath: join(dir, 'live.json'),
  });
  servers.push(app);
  return app;
}

const req = async (app, path, body) => {
  const res = await fetch('http://127.0.0.1:' + app.port + '/admin/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + app.adminToken, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};
const evidence = {};
try {
  const src = make('src'),
    dest = make('dest'),
    cc = make('cc');
  for (const g of servers) await g.start();
  const u = {
    id: 'a',
    name: 'one',
    protocol: 'openai',
    baseUrl: 'https://mock.invalid/v1?tenant=privateTenant',
    apiKey: 'mock-value-secret-a',
    apiKeys: ['mock-value-secret-a', 'mock-value-secret-b'],
    customHeaders: { 'x-team': 'privateHeader' },
    enabled: true,
    enabledModels: ['swift'],
    defaultModel: 'swift',
    sanitizer: {
      sanitizeSchema: true,
      extractInlineThinkTags: true,
      normalizeRoleSequence: true,
      adaptiveStreamOptions: true,
      downgradeImagesToText: false,
      salvageMalformedToolJson: true,
      preserveReasoningContent: 'auto',
      maxOutputTokensCap: 16384,
    },
  };
  src.store.setUpstreams({ version: 1, upstreams: [u] });
  src.store.setRoutes({
    version: 1,
    defaultSlotId: 'demo',
    slots: [
      {
        slotId: 'demo',
        displayName: 'demo',
        maxTokens: 65536,
        maxOutputTokens: 8192,
        supportsThinking: true,
        supportsImages: true,
        targets: [{ upstreamId: 'a', model: 'swift' }],
      },
    ],
  });
  const bundle = (await req(src, 'config/export')).data;
  assert(!/privateHeader|privateTenant|mock-value-secret-/.test(JSON.stringify(bundle)));
  evidence.export = { fields: Object.keys(bundle), rawValuesFound: false };
  const same = await req(src, 'config/import', bundle);
  const old = src.store.getUpstream('a');
  evidence.reimport = {
    status: same.status,
    preservedKeys: old.apiKeys?.length,
    header: old.customHeaders?.['x-team'] === 'privateHeader',
    query: old.baseUrl === u.baseUrl,
  };
  const migrated = await req(dest, 'config/import', bundle);
  const fresh = dest.store.getUpstream('a');
  evidence.freshDevice = {
    status: migrated.status,
    slotCount: dest.store.getRoutes().slots.length,
    active: fresh?.enabled,
    keyPresent: !!fresh?.apiKey,
    hasHeaderMask: fresh?.customHeaders?.['x-team'] === '********',
    queryIsMask: fresh?.baseUrl.endsWith('?********'),
  };
  const broken = structuredClone(bundle);
  broken.routes.slots[0].targets[0].upstreamId = 'no-such-id';
  const bad = await req(src, 'config/import', broken);
  evidence.invalidRef = {
    status: bad.status,
    original:
      src.store.getUpstream('a').apiKey === u.apiKey &&
      src.store.getRoutes().slots[0].targets[0].upstreamId === 'a',
  };
  const dbPath = join(root, 'cc-switch.db');
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, sort_index INTEGER, PRIMARY KEY (id,app_type))',
  );
  const add = db.prepare('INSERT INTO providers VALUES(?,?,?,?,?)');
  for (const n of [1, 2])
    add.run(
      'test-' + n,
      'claude',
      'Team ' + n,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://mock.invalid/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'test-cc-account-' + n,
          ANTHROPIC_MODEL: 'team-' + n,
        },
      }),
      n,
    );
  db.close();
  const preview = await previewCcSwitchProviders([], dbPath);
  const outcome = await applyCcSwitchImport(
    cc.store,
    preview.candidates.map(({ sourceId, appType }) => ({ sourceId, appType })),
    dbPath,
  );
  evidence.twoAccounts = {
    preview: preview.candidates.length,
    markedDuplicate: preview.candidates.filter((u) => u.alreadyExists).length,
    imported: outcome.imported,
    skipped: outcome.skipped,
    keys: cc.store.getMaskedUpstreams().upstreams.map((u) => u.apiKeyCount),
  };
  await runChecks({ data: evidence, root, app: src, u, req });
  assert.equal(evidence.invalidRef.status, 400);
  assert.equal(evidence.invalidRef.original, true);
  assert.equal(evidence.client.withPlaceholder, 401);
  assert.equal(evidence.client.withLocalKey, 200);
  assert.equal(evidence.externalConfig.unchangedExternal, true);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await Promise.allSettled(servers.map((g) => g.stop()));
  rmSync(root, { recursive: true, force: true });
}

async function runChecks({ data, root, app, u, req }) {
  const local = createServer((request, response) => {
    if (request.headers.authorization === 'Bearer sample-disabled') {
      response.writeHead(401).end('invalid api key');
      return;
    }
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      );
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  try {
    const url = 'http://127.0.0.1:' + app.port;
    const token = (await req(app, 'client-key')).data.key;
    async function list(key) {
      const r = await fetch(url + '/v1/models', { headers: { Authorization: 'Bearer ' + key } });
      await r.text();
      return r.status;
    }
    data.client = { withPlaceholder: await list('replace-with-local-key'), withLocalKey: await list(token) };
    const pool = {
      ...u,
      baseUrl: 'http://127.0.0.1:' + local.address().port + '/v1',
      apiKey: 'sample-disabled',
      apiKeys: ['sample-disabled', 'sample-ok'],
    };
    const second = { ...u, id: 'b', name: 'two' };
    app.store.setUpstreams({ version: 1, upstreams: [pool, second] });
    const r = await fetch(url + '/v1beta/models/demo:generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
    });
    await r.text();
    const status = async () => (await req(app, 'status')).data;
    data.keyRotation = {
      request: r.status,
      blocked: (await status()).keyAlerts.map((k) => [k.upstreamId, k.statusCode]),
    };
    const saved = await fetch(url + '/admin/upstreams', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + app.adminToken, 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, upstreams: [pool, { ...second, name: 'Renamed' }] }),
    });
    await saved.text();
    assert.equal(saved.status, 200);
    data.keyRotation.afterRenamingOtherProvider = (await status()).keyAlerts.map((k) => [
      k.upstreamId,
      k.statusCode,
    ]);
    const config = join(root, 'src', 'config.json');
    const before = JSON.stringify({ custom: { test: 1 } });
    writeFileSync(config, before);
    const bridge = app.takeover.takeover(app.store.getRoutes(), app.bridgeToken);
    const external = JSON.parse(readFileSync(config, 'utf8'));
    external.gateway.url = 'http://127.0.0.1:51432';
    writeFileSync(config, JSON.stringify(external));
    const drift = app.takeover.status();
    const proposed = app.store.getRoutes();
    proposed.slots[0].displayName = 'Changed';
    const update = await fetch(url + '/admin/routes', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + app.adminToken, 'content-type': 'application/json' },
      body: JSON.stringify(proposed),
    });
    await update.text();
    data.externalConfig = {
      before: bridge.status,
      after: drift.status,
      routeSaved: update.status,
      mirageChanged: app.store.getRoutes().slots[0].displayName === 'Changed',
      unchangedExternal: readFileSync(config, 'utf8') === JSON.stringify(external),
    };
    app.takeover.restore('previous');
    data.externalConfig.previousRestored = readFileSync(config, 'utf8') === before;
    data.externalConfig.mirageRouteAfterRestore = app.store.getRoutes().slots[0].displayName;
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
}
