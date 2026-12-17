import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  downloadRelease,
  inspectRelease,
  installer,
  publishedDigest,
  ReleaseSession,
  UpdateCheckError,
} from '../../../apps/desktop/src/updates';
import { CheckSchedule, isUpdateLaunch, updateErrorKind } from '../../../apps/desktop/src/update-retry';

let root: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

const web = 'https://github.com/Audrey-cn/agent-dispatch/releases/';
const api = 'https://api.github.com/repos/Audrey-cn/agent-dispatch/releases/latest';
const name = installer('1.0.3', process.platform, process.arch, !process.env.APPIMAGE);
const hash = createHash('sha256').update('data').digest('hex');
const redirect = () => Response.redirect(web + 'tag/v1.0.3');
const metadata = () =>
  Response.json({
    tag_name: 'v1.0.3',
    body: '- 新版\n## English\n- New',
    assets: [{ name, size: 4, digest: 'sha256:' + hash }, { name: 'SHA256SUMS.txt' }],
  });
const sums = () => new Response(hash + '  ' + name);
const inspect = (session: ReleaseSession, report = vi.fn()) =>
  inspectRelease('1.0.2', process.platform, process.arch, !process.env.APPIMAGE, report, session);

it('keeps current installs off the anonymous API, with no checksum or installer traffic', async () => {
  const fetch = vi.fn(async () => redirect());
  vi.stubGlobal('fetch', fetch);
  await expect(inspectRelease('1.0.3', 'darwin', 'arm64')).resolves.toMatchObject({
    available: false,
    latest: '1.0.3',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(web + 'latest', expect.objectContaining({ redirect: 'manual' }));
});

it('checks each origin at most once for a plain 403 and recovers via official metadata', async () => {
  const report = vi.fn();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(metadata());
  vi.stubGlobal('fetch', fetch);
  await expect(inspect(new ReleaseSession(), report)).resolves.toMatchObject({
    available: true,
    notes: { zh: ['新版'], en: ['New'] },
  });
  expect(report).toHaveBeenCalledWith({ source: 'web', codes: ['HTTP_403'], recovered: true });
  expect(fetch.mock.calls.map((c) => c[0])).toEqual([web + 'latest', api]);
});

it('retains the longest API cooldown across a restart, verifies the download and never logs private headers', async () => {
  root = await mkdtemp(join(tmpdir(), 'dispatch-limit-'));
  const file = join(root, 'cooldown.json');
  const now = Date.parse('2026-01-02T10:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const report = vi.fn();
  const fetch = vi.fn(async (url: string) => {
    if (url === web + 'latest') return redirect();
    if (url === api)
      return new Response('private payload', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(now / 1000 + 600),
          'retry-after': '20',
          'set-cookie': 'private header',
        },
      });
    if (url.endsWith('.txt')) return sums();
    if (url.endsWith(name)) return new Response('data');
    throw Error('Unexpected destination');
  });
  vi.stubGlobal('fetch', fetch);
  await inspect(new ReleaseSession(file), report);
  expect(report).toHaveBeenCalledWith({
    codes: ['HTTP_403'],
    recovered: true,
    source: 'api',
    limit: 'quota',
    retryAt: now + 600_000,
  });
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ api: now + 600_000 });
  const next = new ReleaseSession(file);
  const result = await downloadRelease('1.0.2', '1.0.3', root, report, { session: next });
  expect(result.digest).toBe(hash);
  expect(fetch.mock.calls.filter(([url]) => url === api)).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('.txt'))).toHaveLength(2);
  vi.setSystemTime(now + 600_001);
  await inspect(next);
  expect(fetch.mock.calls.filter(([url]) => url === api)).toHaveLength(2);
});

it('does not issue another API request on download and still verifies the current tag and SHA', async () => {
  root = await mkdtemp(join(tmpdir(), 'dispatch-release-'));
  const session = new ReleaseSession();
  const fetch = vi.fn(async (url: string) => {
    if (url === web + 'latest') return redirect();
    if (url === api) return metadata();
    if (url.endsWith('.txt')) return sums();
    return new Response('data');
  });
  vi.stubGlobal('fetch', fetch);
  await inspect(session);
  await downloadRelease('1.0.2', '1.0.3', root, undefined, { session });
  expect(fetch.mock.calls.map((c) => c[0])).toEqual([
    web + 'latest',
    api,
    web + 'latest',
    web + 'download/v1.0.3/SHA256SUMS.txt',
    web + 'download/v1.0.3/' + name,
  ]);
});

it.each([
  web + 'tag/v1.0.3-beta',
  'https://example.invalid/Audrey-cn/agent-dispatch/releases/tag/v1.0.3',
  'https://github.com/other/repo/releases/tag/v1.0.3',
  web + 'tag/v1.0.3?next=untrusted',
  'http://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.3',
])('does not trust an unrelated or non-stable latest redirect %s', async (location) => {
  const fetch = vi.fn(async () => Response.redirect(location));
  vi.stubGlobal('fetch', fetch);
  await expect(inspect(new ReleaseSession())).rejects.toMatchObject({ code: 'INVALID_RELEASE_REDIRECT' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not accept cross-tag API notes, duplicate assets or excessive metadata', async () => {
  const session = new ReleaseSession();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(Response.json({ tag_name: 'v1.0.4', assets: [] }))
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(
      Response.json({ tag_name: 'v1.0.3', assets: [{ name }, { name }, { name: 'SHA256SUMS.txt' }] }),
    )
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(new Response('x'.repeat(1024 * 1024 + 1)));
  vi.stubGlobal('fetch', fetch);
  for (const code of ['RELEASE_CHANGED', 'INCOMPLETE_RELEASE', 'METADATA_TOO_LARGE'])
    await expect(inspect(session)).rejects.toMatchObject({ code });
});

it('pins checksum redirects and bounds metadata on the CDN', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.redirect('https://untrusted.invalid/sums'))
    .mockResolvedValueOnce(
      Response.redirect('https://release-assets.githubusercontent.com/sums?signature=test'),
    )
    .mockResolvedValueOnce(new Response('a'.repeat(65537)));
  vi.stubGlobal('fetch', fetch);
  await expect(publishedDigest('1.0.3')).rejects.toMatchObject({ code: 'INVALID_ASSET_REDIRECT' });
  await expect(publishedDigest('1.0.3')).rejects.toMatchObject({ code: 'METADATA_TOO_LARGE' });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('honors Retry-After on assets without confusing a plain HTTP 403 with quota exhaustion', async () => {
  const session = new ReleaseSession();
  const report = vi.fn();
  const fetch = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }));
  vi.stubGlobal('fetch', fetch);
  await expect(publishedDigest('1.0.3', session, report)).rejects.toMatchObject({ retryAfterMs: 120000 });
  await expect(publishedDigest('1.0.3', session)).rejects.toMatchObject({ code: 'COOLDOWN' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'assets', limit: 'retry-after', codes: ['HTTP_429'] }),
  );
  expect(updateErrorKind(new UpdateCheckError('limit', 'HTTP_403'))).toBe('limit');
  expect(updateErrorKind(new UpdateCheckError('http', 'HTTP_403'))).toBe('forbidden');
  expect(updateErrorKind(new UpdateCheckError('limit', 'COOLDOWN'))).toBe('cooldown');
});

it('deduplicates initial focus, startup, periodic and manual results and still allows a scheduled retry', () => {
  let now = 0;
  const gate = new CheckSchedule(() => now);
  expect(gate.begin()).toBe(true);
  now += 15000;
  expect(gate.begin()).toBe(false);
  now += 45000;
  expect(gate.begin(true)).toBe(true);
  now += 29 * 60_000;
  gate.checked();
  now += 60_000;
  expect(gate.begin()).toBe(false);
  now += 29 * 60_000;
  expect(gate.begin()).toBe(true);
});

it('suppresses a new takeover on installer, rollback and recovery launches', () => {
  for (const arg of [
    '--updated',
    '--dispatch-rollback',
    '--dispatch-install-failed',
    '--dispatch-update=.dispatch-update-AbCd12',
  ])
    expect(isUpdateLaunch(['Dispatch', arg])).toBe(true);
  expect(isUpdateLaunch(['Dispatch', '--hidden'])).toBe(false);
});

it('keeps quota and asset failures separate and drops secondary-limit message text', async () => {
  const report = vi.fn();
  const session = new ReleaseSession();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(
      Response.json({ message: 'You have exceeded a secondary rate limit. Private text' }, { status: 403 }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  await expect(inspect(session, report)).rejects.toMatchObject({ code: 'HTTP_502' });
  expect(report.mock.calls[0]![0]).toMatchObject({
    codes: ['HTTP_403', 'HTTP_502'],
    recovered: false,
    source: 'assets',
    attempts: [
      { source: 'api', code: 'HTTP_403', limit: 'throttle' },
      { source: 'assets', code: 'HTTP_502' },
    ],
  });
  expect(report.mock.calls[0]![0].limit).toBeUndefined();
  expect(JSON.stringify(report.mock.calls)).not.toContain('Private text');
  expect(session.remaining('api')).toBeGreaterThan(0);
});

it('does not repeat a denied optional lookup or keep its superseded digest', async () => {
  root = await mkdtemp(join(tmpdir(), 'dispatch-republish-'));
  const session = new ReleaseSession();
  const report = vi.fn();
  const otherHash = createHash('sha256').update('next').digest('hex');
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(metadata())
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(new Response(otherHash + '  ' + name))
    .mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(new Response(otherHash + '  ' + name))
    .mockResolvedValueOnce(new Response('next'));
  vi.stubGlobal('fetch', fetch);
  await inspect(session, report);
  await inspect(session, report);
  const result = await downloadRelease('1.0.2', '1.0.3', root, report, { session });
  expect(result.digest).toBe(otherHash);
  expect(fetch.mock.calls.filter(([url]) => url === api)).toHaveLength(2);
  expect(report.mock.calls[0]![0].limit).toBeUndefined();
});

it('aborts a preflight request immediately without probing another host on cancellation', async () => {
  root = await mkdtemp(join(tmpdir(), 'dispatch-abort-'));
  const controller = new AbortController();
  const fetch = vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const report = vi.fn();
  const work = downloadRelease('1.0.2', '1.0.3', root, report, { signal: controller.signal });
  controller.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(report).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});
