import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiResourceRef, readPoolBinding } from '@agy-mirage/core';
import { afterEach, expect, it, vi } from 'vitest';
import { createDispatchPoolManager } from '../../../apps/desktop/src/dispatch-pool';

// CI provisions the locked project venv before Vitest. Exercise real sync,
// verify, and restart; only the catalog and dormant agent are fixtures.
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const worker = {
  program: join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  args: ['-I', join(root, 'integrations/mirage_worker.py')],
};
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(prefix = 'mirage pool ') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  for (const key of ['HOME', 'USERPROFILE', 'PATH']) vi.stubEnv(key, dir);
  const catalog = ['mimo-v2.6-pro', 'deepseek-flash', 'fixture-vision'].map(model => ({
    id: model, upstreamId: 'fixture', model, provider: 'Fixture', protocol: 'openai' as const, supportsImages: true,
  }));
  const open = () => createDispatchPoolManager(dir, worker, () => ({
    port: 18765, dispatchPoolCatalog: () => catalog, dispatchPoolRouteKey: () => 'd'.repeat(64),
  }));
  const cfg = {
    enabledModels: catalog.map(({ upstreamId, model }) => ({ upstreamId, model })),
    enabledAgents: [], capabilities: ['docs', 'vision'], limit: 500, adaptive: true,
  };
  return { dir, open, cfg };
}

it('quotes the actual connection command with spaces and apostrophes', () => {
  const { open } = fixture("Mirage user's pool ");
  const { cliPath, code, prompt } = open().connectPrompt('zh');
  const windows = process.platform === 'win32';
  const quoted = "'" + cliPath.replaceAll("'", windows ? "''" : "'\\''") + "'";
  expect(prompt).toContain((windows ? '& ' : '') + quoted + ' connect --code ' + code);
});

it('passes a custom MIRAGE_DATA_DIR through the connection prompt', () => {
  const { dir, open } = fixture("Mirage user's pool ");
  vi.stubEnv('MIRAGE_DATA_DIR', dir);
  const { cliPath, code, prompt } = open().connectPrompt('en');
  const windows = process.platform === 'win32';
  const quoted = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const prefix = windows ? `$env:MIRAGE_DATA_DIR = ${quoted(dir)}; ` : `MIRAGE_DATA_DIR=${quoted(dir)} `;
  expect(prompt).toContain(prefix + (windows ? '& ' : '') + quoted(cliPath) + ' connect --code ' + code);
});

it('rejects an unsafe custom MIRAGE_DATA_DIR before issuing a verification code', () => {
  const { dir, open } = fixture();
  vi.stubEnv('MIRAGE_DATA_DIR', join(dir, 'bad\npath'));
  expect(() => open().connectPrompt('en')).toThrow('Invalid connection path');
  expect(existsSync(join(dir, 'dispatch-verification.json'))).toBe(false);
});

it('rejects an ambiguous connection path before issuing a verification code', () => {
  const { dir, open } = fixture(process.platform === 'win32' ? 'Mirage’s pool ' : 'Mirage\nPool ');
  expect(() => open().connectPrompt('en')).toThrow('Invalid connection path');
  expect(existsSync(join(dir, 'dispatch-verification.json'))).toBe(false);
});

it('serializes agent path reads behind a model revocation and quota change', async () => {
  const { dir, open, cfg } = fixture();
  const manager = open();
  const exe = join(dir, 'fixture.exe');
  writeFileSync(exe, 'fixture only', { mode: 0o700 });
  expect(await manager.state()).toMatchObject({ synced: false, error: 'not_synced' });
  expect(await manager.save(cfg)).toMatchObject({ synced: true, routeCount: 4, effectiveLimit: 500 });
  const [revoked, patched] = await Promise.all([
    manager.save({ ...cfg, limit: 7, enabledModels: [] }),
    manager.setCustomAgentPath('codex', exe),
  ]);
  const restored = await open().state();
  for (const state of [revoked, patched, restored]) {
    expect(state).toMatchObject({ synced: true, effectiveLimit: 7, routeCount: 0, config: { limit: 7, enabledModels: [] } });
  }
  expect(restored.config.enabledAgents).toEqual(['codex']);
  expect(restored.config.customAgentPaths?.codex).toBe(realpathSync(exe));
  expect(restored.agents.find(a => a.id === 'codex')?.customPath).toBe(realpathSync(exe));
  expect(readPoolBinding(dir)?.routes).toEqual([]);
  // The narrow limit IPC cannot bring back an old model selection or undo the path edit.
  await expect(manager.saveLimit('100')).rejects.toThrow('Invalid cumulative attempt limit');
  expect(await manager.saveLimit(100)).toMatchObject({
    synced: true, effectiveLimit: 100, routeCount: 0,
    config: { limit: 100, enabledModels: [], enabledAgents: ['codex'], customAgentPaths: { codex: realpathSync(exe) } },
  });
  expect(await open().state()).toMatchObject({ synced: true, effectiveLimit: 100, routeCount: 0 });
}, 60_000);

it('never publishes text-only vision pins even when the catalog permits image passthrough', async () => {
  const { dir, open, cfg } = fixture();
  const manager = open();
  const pin = (primary: string, backup: string) => manager.save({
    ...cfg, capabilities: ['vision'], roleAssignments: { vision: {
      mode: 'manual', primary: apiResourceRef('fixture', primary), backup: apiResourceRef('fixture', backup),
    } },
  });
  expect(await pin('mimo-v2.6-pro', 'deepseek-flash')).toMatchObject({ synced: true, routeCount: 0 });
  expect(readPoolBinding(dir)?.routes).toEqual([]);
  expect(await pin('fixture-vision', 'deepseek-flash')).toMatchObject({ synced: true, routeCount: 1 });
  expect(readPoolBinding(dir)?.routes.map(r => [r.id, r.model])).toEqual([['mirage-vision-01', 'fixture-vision']]);
}, 60_000);

it('treats missing route capabilities as a stale binding and resyncs', async () => {
  const { dir, open } = fixture();
  const cfg = {
    enabledModels: [{ upstreamId: 'fixture', model: 'deepseek-flash' }],
    enabledAgents: [], capabilities: ['docs'], limit: 500, adaptive: true,
  };
  const manager = open();
  expect(await manager.save(cfg)).toMatchObject({ synced: true });
  const keyPath = join(dir, 'dispatch-personal-key.json');
  expect(readPoolBinding(dir)?.routes.find(route => route.kind === 'api')?.capabilities).toEqual(['docs']);

  const stripCaps = JSON.parse(readFileSync(keyPath, 'utf8')) as {
    routes: Array<{ capabilities?: string[]; executable?: string; kind: string }>;
  };
  for (const route of stripCaps.routes) delete route.capabilities;
  writeFileSync(keyPath, JSON.stringify(stripCaps));
  expect(await open().state()).toMatchObject({ synced: false, error: 'binding_stale' });
  expect(await open().autoSync()).toMatchObject({ synced: true });
  expect(readPoolBinding(dir)?.routes.every(route => route.capabilities?.length)).toBe(true);
}, 60_000);

it.skipIf(process.platform === 'win32')('treats a changed CLI executable as a stale binding and resyncs', async () => {
  const { dir, open } = fixture();
  const exe = join(dir, 'fixture-claude');
  writeFileSync(exe, 'fixture only', { mode: 0o700 });
  const cfg = {
    enabledModels: [{ upstreamId: 'fixture', model: 'deepseek-flash' }],
    enabledAgents: ['claude' as const], capabilities: ['docs'], limit: 500, adaptive: true,
    customAgentPaths: { claude: exe },
  };
  const manager = open();
  expect(await manager.save(cfg)).toMatchObject({ synced: true });
  const keyPath = join(dir, 'dispatch-personal-key.json');
  expect(readPoolBinding(dir)?.routes.find(route => route.kind === 'cli')?.executable).toBe(realpathSync(exe));

  const changedExe = JSON.parse(readFileSync(keyPath, 'utf8')) as {
    routes: Array<{ executable?: string; kind: string }>;
  };
  for (const route of changedExe.routes) {
    if (route.kind === 'cli') route.executable = join(dir, 'other-claude');
  }
  writeFileSync(keyPath, JSON.stringify(changedExe));
  expect(await open().state()).toMatchObject({ synced: false, error: 'binding_stale' });
  expect(await open().autoSync()).toMatchObject({ synced: true });
  expect(readPoolBinding(dir)?.routes.find(route => route.kind === 'cli')?.executable).toBe(realpathSync(exe));
}, 60_000);

it.skipIf(process.platform === 'win32')('rejects a custom agent executable from a group-writable directory', async () => {
  const { dir, open } = fixture();
  const bin = join(dir, 'writable-bin');
  mkdirSync(bin, { mode: 0o700 });
  const exe = join(bin, 'fixture-claude');
  writeFileSync(exe, 'fixture only', { mode: 0o700 });
  chmodSync(bin, 0o770);
  try {
    await expect(open().setCustomAgentPath('claude', exe)).rejects.toThrow('Selected file is not a trusted executable');
  } finally {
    chmodSync(bin, 0o700);
  }
});
