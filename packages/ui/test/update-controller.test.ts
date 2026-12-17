import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { installer } from '../../../apps/desktop/src/updates';
import { updatePreferences } from '../../../apps/desktop/src/update-controller';

const name = installer('1.1.0', process.platform, process.arch, !process.env.APPIMAGE);
const digest = createHash('sha256').update('abc').digest('hex');
let root: string;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (root) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const { UpdateController } = await import('../../../apps/desktop/src/update-controller');
  root = await mkdtemp(join(tmpdir(), 'dispatch-control-'));
  let now = 0;
  const prefs = {
    autoCheckUpdates: true,
    autoDownload: true,
    skippedUpdateVersion: '',
  };
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/latest')
      ? Response.json({ tag_name: 'v1.1.0', assets: [{ name, size: 3 }, { name: 'SHA256SUMS.txt' }] })
      : new Response(url.endsWith('.txt') ? digest + '  ' + name : 'abc'),
  );
  const installs: string[] = [];
  const options = {
    root,
    current: '1.0.0',
    prefs: () => prefs,
    now: () => now,
    online: () => true,
    publish: () => {},
    canReplace: async () => true,
    install: async (d: { version: string }) => {
      installs.push(d.version);
      return 'installing' as const;
    },
  };
  const c = new UpdateController(options);
  await c.check();
  return { c, options, prefs, installs, advance: (n: number) => (now += n) };
}
it('enables checks by default and respects choices from before the reminder switch was removed', () => {
  expect(updatePreferences()).toEqual({autoCheckUpdates:true, autoDownload:true});
  const old = {autoCheckUpdates:true,autoDownload:false,updateReminders:false};
  expect(updatePreferences(old)).toEqual({autoCheckUpdates:true,autoDownload:false});
  expect(updatePreferences({...old,autoCheckUpdates:false,autoDownload:true})).toEqual({
    autoCheckUpdates:false, autoDownload:true,
  });
});
it('reminds without transferring or installing when idle download is off', async () => {
  const { c, prefs, advance, installs } = await fixture();
  prefs.autoDownload = false;
  c.preferencesChanged();
  expect(c.state).toMatchObject({available:true, remind:true, transfer:undefined});
  const network = vi.fn();
  vi.stubGlobal('fetch',network);
  advance(180000);
  await c.tick();
  expect(network).not.toHaveBeenCalled();
  expect(installs).toEqual([]);
  prefs.autoCheckUpdates = false;
  c.preferencesChanged();
  expect(c.state?.remind).toBe(false);
  prefs.autoDownload = true;
  c.preferencesChanged();
  await c.tick();
  expect(c.state?.transfer).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
  prefs.autoCheckUpdates = true;
  c.preferencesChanged();
  expect(c.state).toMatchObject({remind:true, transfer:'waiting'});
});
it('keeps ready installers manual even after disabling automatic downloads and checks', async () => {
  const { c, prefs, installs } = await fixture();
  await c.download('1.1.0');
  prefs.autoDownload = false;
  prefs.autoCheckUpdates = false;
  c.preferencesChanged();
  expect(c.state).toMatchObject({ready:true, remind:false});
  await c.tick();
  expect(installs).toEqual([]);
  await c.confirm('1.1.0');
  expect(installs).toEqual(['1.1.0']);
});
it('resets idle after a short request, caches across restarts and never assumes consent', async () => {
  const { c, advance, options, installs } = await fixture();
  advance(179999);
  c.work(1);
  c.work(0);
  advance(15000);
  await c.tick();
  expect(c.state?.ready).toBeFalsy();
  advance(165000);
  await c.tick();
  expect(c.state?.ready).toBe(true);
  c.work(1);
  await c.confirm('1.1.0');
  expect(c.state?.queued).toBe(true);
  const restored = new (await import('../../../apps/desktop/src/update-controller')).UpdateController(
    options,
  );
  await restored.restore();
  expect(restored.state?.ready).toBe(true);
  expect(restored.state?.queued).toBeFalsy();
  await restored.tick();
  expect(installs).toEqual([]);
});
it('cancels waiting and rejects stale consent, installs only when confirmed version is idle', async () => {
  const { c, installs } = await fixture();
  await c.download('1.1.0');
  expect(installs).toEqual([]);
  await c.confirm('1.5.0');
  expect(installs).toEqual([]);
  c.work(1);
  await c.confirm('1.1.0');
  c.cancel();
  c.work(0);
  await c.tick();
  expect(installs).toEqual([]);
  c.work(1);
  await c.confirm('1.1.0');
  await c.tick();
  expect(installs).toEqual([]);
  c.work(0);
  await c.tick();
  expect(installs).toEqual(['1.1.0']);
});
it('never hands modified bytes to the OS, even after readiness', async () => {
  const { c, installs } = await fixture();
  await c.download('1.1.0');
  const file = join(root, 'release-1.1.0', name);
  expect(await readFile(file, 'utf8')).toBe('abc');
  await writeFile(file, 'xyz');
  await c.confirm('1.1.0');
  expect(installs).toEqual([]);
  expect(c.state?.ready).toBeFalsy();
});
it('skipping a queued version cancels authorization and prevents future background downloads', async () => {
  const { c, installs, prefs, advance } = await fixture();
  await c.download('1.1.0');
  c.work(1);
  await c.confirm('1.1.0');
  prefs.skippedUpdateVersion = '1.1.0';
  c.preferencesChanged();
  c.work(0);
  advance(200000);
  await c.tick();
  expect(c.state?.queued).toBeFalsy();
  expect(installs).toEqual([]);
  expect(c.state?.remind).toBe(false);
});
it.each(['work','disable'] as const)('stops a background transfer on %s', async (reason) => {
  const { c, advance, prefs, installs } = await fixture();
  const original = fetch;
  let requested!: () => void;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url.endsWith(name)
      ? new Promise((_ok, fail) => {
          init.signal!.addEventListener('abort', () => fail(Error('paused')));
          requested();
        })
      : original(url, init),
  );
  advance(180000);
  const task = c.tick();
  await started;
  if (reason === 'disable') {
    prefs.autoDownload = false;
    c.preferencesChanged();
    await task;
    expect(c.state).toMatchObject({ transfer: undefined, remind: true });
    const network = vi.fn();
    vi.stubGlobal('fetch',network);
    advance(600000);
    await c.tick();
    expect(network).not.toHaveBeenCalled();
    expect(installs).toEqual([]);
    return;
  }
  c.work(1);
  await task;
  expect(c.state?.transfer).toBe('paused');
  c.work(0);
  advance(179999);
  await c.tick();
  expect(c.state?.ready).toBeFalsy();
  vi.stubGlobal('fetch', original);
  advance(1);
  await c.tick();
  expect(c.state?.ready).toBe(true);
});
it('never installs a locally rewritten cache manifest and file without trusted release verification', async () => {
  const { c, options, installs } = await fixture();
  await c.download('1.1.0');
  const folder = join(root, 'release-1.1.0');
  await writeFile(join(folder, name), 'xyz');
  await writeFile(
    join(folder, 'ready.json'),
    JSON.stringify({ digest: createHash('sha256').update('xyz').digest('hex') }),
  );
  const next = new (await import('../../../apps/desktop/src/update-controller')).UpdateController(options);
  await next.restore();
  await next.confirm('1.1.0');
  expect(installs).toEqual([]);
});
it('does not lose a confirmation during a concurrent check of the same version', async () => {
  const { c, installs } = await fixture();
  await c.download('1.1.0');
  await Promise.all([c.check(), c.confirm('1.1.0')]);
  expect(installs).toEqual(['1.1.0']);
});
it('never carries a queued decision into a newer release', async () => {
  const { c, installs } = await fixture();
  await c.download('1.1.0');
  c.work(1);
  await c.confirm('1.1.0');
  const newerName = installer('1.1.1', process.platform, process.arch, !process.env.APPIMAGE);
  vi.stubGlobal('fetch', async () =>
    Response.json({ tag_name: 'v1.1.1', assets: [{ name: newerName, size: 3 }, { name: 'SHA256SUMS.txt' }] }),
  );
  await c.check();
  c.work(0);
  await c.tick();
  expect(c.state?.latest).toBe('1.1.1');
  expect(c.state?.queued).toBeFalsy();
  expect(installs).toEqual([]);
});
it('offers a deferred reminder again after two hours, never granting installation', async () => {
  const { c, advance, installs } = await fixture();
  await c.download('1.1.0');
  c.later('1.1.0');
  expect(c.state?.remind).toBe(false);
  advance(7199999);
  await c.tick();
  expect(c.state?.remind).toBe(false);
  advance(1);
  await c.tick();
  expect(c.state?.remind).toBe(true);
  expect(installs).toEqual([]);
});
it('does not claim a cached installer belongs to a different version when offline', async () => {
  const { c, options, installs } = await fixture();
  await c.download('1.1.0');
  const next = new (await import('../../../apps/desktop/src/update-controller')).UpdateController(options);
  await next.restore();
  vi.stubGlobal('fetch', async () => {
    throw Error('offline');
  });
  await next.confirm('1.1.0');
  expect(installs).toEqual([]);
  expect(next.state).toMatchObject({ ready: true, installFailed: true });
});
