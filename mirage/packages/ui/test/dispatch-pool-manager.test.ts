import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
