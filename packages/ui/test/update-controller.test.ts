import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as updates from '../../../apps/desktop/src/updates';
import { installer, UpdateCheckError } from '../../../apps/desktop/src/updates';
import { UpdateController, updatePreferences } from '../../../apps/desktop/src/update-controller';

const name = installer('1.1.0', process.platform, process.arch, !process.env.APPIMAGE);
const digest = createHash('sha256').update('abc').digest('hex');
const releases = 'https://github.com/Audrey-cn/agent-dispatch/releases/';
function latest(version: string, asset?: { name: string; size?: number; digest?: string }) {
  const filename = installer(version, process.platform, process.arch, !process.env.APPIMAGE);
  return async (url: string) => {
    if (url === releases + 'latest') {
      return new Response(null, { status: 302, headers: { location: releases + 'tag/v' + version } });
    }
    if (url.endsWith('/latest')) {
      return Response.json({
        tag_name: 'v' + version,
        assets: [asset ?? { name: filename, size: 3 }, { name: 'SHA256SUMS.txt' }],
      });
    }
    return new Response(url.endsWith('.txt') ? digest + '  ' + filename : 'abc');
  };
}
let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (root) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  root = await mkdtemp(join(tmpdir(), 'dispatch-control-'));
  let now = 0;
  const prefs = {
    autoCheckUpdates: true,
    autoDownload: true,
    skippedUpdateVersion: '',
  };
  vi.stubGlobal('fetch', latest('1.1.0'));
  const installs: string[] = [];
  const options = {
    root,
    current: '1.0.0',
    prefs: () => prefs,
    now: () => now,
    online: () => true,
    publish: () => {},
    onChecked: vi.fn(),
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
  const restored = new UpdateController(options);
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
  const next = new UpdateController(options);
  await next.restore();
  await next.confirm('1.1.0');
  expect(installs).toEqual([]);
  expect(await updates.restoreUpdate(root, options.current)).toBeUndefined();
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
  vi.stubGlobal('fetch', latest('1.1.1'));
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
  const next = new UpdateController(options);
  await next.restore();
  vi.stubGlobal('fetch', async () => {
    throw Error('offline');
  });
  await next.confirm('1.1.0');
  expect(installs).toEqual([]);
  expect(next.state).toMatchObject({ ready: true, installFailed: true });
});

it('records one success per completed check and none for transfers or installation in progress', async () => {
  const { c, options, installs } = await fixture();
  options.onChecked.mockClear();
  const inspect = vi.spyOn(updates, 'inspectRelease');
  await Promise.all([c.check(), c.check()]);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(options.onChecked).toHaveBeenCalledTimes(1);
  const downloading = c.download('1.1.0');
  await c.check();
  await downloading;
  await Promise.all([c.confirm('1.1.0'), c.confirm('1.1.0')]);
  await c.check();
  expect(installs).toEqual(['1.1.0']);
  expect(options.onChecked).toHaveBeenCalledTimes(1);
});

it('respects server cooldown, bounds automatic retries across rechecks and permits a manual retry', async () => {
  const { c, advance, installs } = await fixture();
  const limited = new UpdateCheckError('limit', 'HTTP_429', false, 420_000);
  const transfer = vi.spyOn(updates, 'downloadRelease')
    .mockRejectedValueOnce(limited)
    .mockRejectedValueOnce(Error('network'))
    .mockRejectedValueOnce(Error('network'));
  advance(180_000);
  await c.tick();
  expect(c.state?.transfer).toBe('failed');
  await c.check();
  c.preferencesChanged();
  expect(c.state?.transfer).toBe('failed');
  advance(419_999);
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(1);
  advance(1);
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(2);
  advance(899_999);
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(2);
  advance(1);
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(3);
  advance(24 * 3_600_000);
  await c.check();
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(3);
  await c.download('1.1.0');
  expect(transfer).toHaveBeenCalledTimes(4);
  expect(c.state?.ready).toBe(true);
  expect(installs).toEqual([]);
});

it('pauses an offline background transfer until connected again without consuming retries', async () => {
  const { c, options, advance } = await fixture();
  let fail!: () => void;
  const transfer = vi.spyOn(updates, 'downloadRelease').mockImplementationOnce(() =>
    new Promise((_resolve, reject) => { fail = () => reject(Error('offline')); }));
  advance(180_000);
  const task = c.tick();
  expect(transfer).toHaveBeenCalledTimes(1);
  options.online = () => false;
  await c.tick();
  fail();
  await task;
  expect(transfer.mock.calls[0]?.[4]?.signal?.aborted).toBe(true);
  expect(c.state?.transfer).toBe('paused');
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(1);
  options.online = () => true;
  await c.tick();
  expect(transfer).toHaveBeenCalledTimes(2);
  expect(c.state?.ready).toBe(true);
});

it.each(['cancel', 'skip', 'close'] as const)(
  'revokes an install confirmation suspended by a concurrent check on %s',
  async (reason) => {
    const { c, installs, prefs } = await fixture();
    await c.download('1.1.0');
    const running = Promise.all([c.check(), c.confirm('1.1.0')]);
    if (reason === 'skip') {
      prefs.skippedUpdateVersion = '1.1.0';
      c.preferencesChanged();
    } else c[reason]();
    await running;
    await c.tick();
    expect(installs).toEqual([]);
    expect(c.state?.queued).toBeFalsy();
  },
);

it('honors a queued cancellation during final verification and accepts a later explicit confirmation', async () => {
  const { c, installs } = await fixture();
  await c.download('1.1.0');
  c.work(1);
  await c.confirm('1.1.0');
  c.work(0);
  const verifying = c.tick();
  c.cancel();
  await verifying;
  await c.tick();
  expect(installs).toEqual([]);
  expect(c.state).toMatchObject({ready:true, queued:false, installing:false});
  await c.confirm('1.1.0');
  expect(installs).toEqual(['1.1.0']);
});

it.each(['digest', 'size'] as const)(
  'removes stale cached installers and queued consent when the same release changes %s',
  async (field) => {
    const { c, options, installs } = await fixture();
    await c.download('1.1.0');
    c.work(1);
    await c.confirm('1.1.0');
    const asset = field === 'digest' ? { name, digest: 'sha256:' + 'b'.repeat(64) } : { name, size: 4 };
    vi.stubGlobal('fetch', latest('1.1.0', asset));
    await c.check();
    c.work(0);
    await c.tick();
    expect(c.state?.ready).toBeFalsy();
    expect(c.state?.queued).toBeFalsy();
    expect(installs).toEqual([]);
    const restarted = new UpdateController(options);
    await restarted.restore();
    expect(restarted.state?.ready).toBeFalsy();
  },
);

it('never starts a skipped download that was waiting for a check', async () => {
  const { c, prefs } = await fixture();
  const transfer = vi.spyOn(updates, 'downloadRelease');
  const task = Promise.all([c.check(), c.download('1.1.0')]);
  prefs.skippedUpdateVersion = '1.1.0';
  c.preferencesChanged();
  await task;
  expect(transfer).not.toHaveBeenCalled();
  expect(c.state?.skipped).toBe(true);
});

it('rechecks a superseded transfer without starting another download or install', async () => {
  const { c, installs } = await fixture();
  vi.stubGlobal('fetch', latest('1.1.1'));
  const transfer = vi.spyOn(updates, 'downloadRelease');
  await c.download('1.1.0');
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(c.state).toMatchObject({ latest: '1.1.1', transfer: 'waiting' });
  expect(c.state?.ready).toBeFalsy();
  expect(installs).toEqual([]);
});

it.each([404, 200])('allows a fresh download after a missing or invalid published manifest (HTTP %i)', async (status) => {
  const { c, options, installs } = await fixture();
  await c.download('1.1.0');
  const next = new UpdateController(options);
  await next.restore();
  vi.stubGlobal('fetch', async () => new Response('missing hash', { status }));
  await next.confirm('1.1.0');
  expect(next.state).toMatchObject({ ready: false, installFailed: true });
  expect(await updates.restoreUpdate(root, options.current)).toBeUndefined();
  vi.stubGlobal('fetch', latest('1.1.0'));
  await next.download('1.1.0');
  expect(next.state).toMatchObject({ ready: true, installFailed: false });
  expect(installs).toEqual([]);
});

it('drops a restored queue when release metadata no longer lists this installer', async () => {
  const { c, options, installs } = await fixture();
  await c.download('1.1.0');
  const next = new UpdateController(options);
  await next.restore();
  next.work(1);
  await next.confirm('1.1.0');
  vi.stubGlobal('fetch', latest('1.1.0', { name: 'other.bin' }));
  await expect(next.check()).rejects.toMatchObject({ code: 'INCOMPLETE_RELEASE' });
  next.work(0);
  await next.tick();
  expect(installs).toEqual([]);
  expect(next.state).toMatchObject({ ready: false, queued: false });
  expect(await updates.restoreUpdate(root, options.current)).toBeUndefined();
});

it('keeps a restored installer on throttling and clears the failure on an explicit queued retry', async () => {
  const { c, options, installs } = await fixture();
  await c.download('1.1.0');
  const session = new updates.ReleaseSession();
  session.defer('assets', 60_000);
  const next = new UpdateController({ ...options, session });
  await next.restore();
  const network = vi.fn(latest('1.1.0'));
  vi.stubGlobal('fetch', network);
  await next.confirm('1.1.0');
  expect(network).not.toHaveBeenCalled();
  expect(next.state).toMatchObject({ ready: true, installFailed: true });
  next.work(1);
  await next.confirm('1.1.0');
  expect(next.state).toMatchObject({ queued: true, installFailed: false });
  expect(installs).toEqual([]);
});

it('reflects lost replacement permission when the installer was only shown in the file manager',async()=>{
  const {options}=await fixture();
  const c=new UpdateController({...options,install:async()=>'saved'});
  await c.check();
  await c.download('1.1.0');
  expect(c.state?.manual).toBe(false);
  await c.confirm('1.1.0');
  expect(c.state).toMatchObject({ready:true,manual:true,queued:false,installing:false});
});
