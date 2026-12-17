import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm, readFile, writeFile, mkdir, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

import {
  checkFailure,
  fetchAsset,
  ReleaseSession,
  UpdateCheckError,
  type CheckTrace,
} from './update-source.js';
import {
  stable,
  newer,
  localName,
  releaseHighlights,
  publishedChecksum,
  inspectRelease,
} from './update-discovery.js';

export { ReleaseSession, UpdateCheckError, type CheckTrace } from './update-source.js';
export { newer, installer, checksum, inspectRelease, releaseHighlights } from './update-discovery.js';

export type VerifiedDownload = { file: string; version: string; digest: string };

export function shouldPrefetch(s: {
  latest: string;
  available: boolean;
  ready?: boolean;
  active: number;
  idleMs: number;
  autoCheckUpdates: boolean;
  autoDownload: boolean;
  skippedUpdateVersion?: string;
  online: boolean;
}) {
  return (
    s.available &&
    !s.ready &&
    !s.active &&
    s.idleMs >= 180_000 &&
    s.online &&
    s.autoCheckUpdates &&
    s.autoDownload &&
    s.latest !== s.skippedUpdateVersion
  );
}

export function shouldShowHighlights(current: string, previous?: string) {
  return !!previous && stable.test(current) && stable.test(previous) && newer(current, previous);
}

function recordAssetFailure(error: unknown, report?: (trace: CheckTrace) => void) {
  const failure = checkFailure(error);
  report?.({
    source: 'assets',
    codes: [failure.code],
    recovered: false,
    ...(failure.limit && { limit: failure.limit }),
    ...(failure.retryAfterMs && { retryAt: Date.now() + failure.retryAfterMs }),
  });
}

// A local digest confirms integrity only. Authenticate restored downloads against the release.
export async function publishedDigest(
  version: string,
  session = new ReleaseSession(),
  report?: (trace: CheckTrace) => void,
) {
  try {
    return await publishedChecksum(version, { name: localName(version) }, session);
  } catch (error) {
    recordAssetFailure(error, report);
    throw error;
  }
}

const maxBytes = 600 * 1024 * 1024;
const folderName = (v: string) => 'release-' + v;
const versionOf = (name: string) =>
  name.startsWith('release-') && stable.test(name.slice(8)) ? name.slice(8) : '';

async function cachedEntries(root: string) {
  // Never traverse a substituted cache root when pruning or restoring an installer.
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return [];
  return readdir(root, { withFileTypes: true }).catch(() => []);
}

export async function pruneUpdates(root: string, keep?: string) {
  for (const item of await cachedEntries(root)) {
    const v = versionOf(item.name);
    if (item.isDirectory() && v && v !== keep)
      await rm(join(root, item.name), { recursive: true, force: true });
  }
}

export async function verifyDownload(file: string, digest: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw Error('Invalid installer');
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  if (hash.digest('hex') !== digest) throw Error('Installer changed');
  return stat.size;
}

export async function restoreUpdate(root: string, current: string) {
  const entries = await cachedEntries(root);
  const versions = entries
    .filter((e) => e.isDirectory())
    .map((e) => versionOf(e.name))
    .filter((v) => v && newer(v, current));
  const version = versions.sort((a, b) => (a === b ? 0 : newer(a, b) ? -1 : 1))[0];
  await pruneUpdates(root, version);
  if (!version) return;
  const folder = join(root, folderName(version)),
    file = join(folder, localName(version));
  try {
    const manifest = join(folder, 'ready.json');
    const info = await lstat(manifest);
    if (!info.isFile() || info.size > 64 * 1024 || info.nlink !== 1) return;
    const { digest, body } = JSON.parse(await readFile(manifest, 'utf8'));
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    const size = await verifyDownload(file, digest);
    return { file, version, digest, size, notes: releaseHighlights(body) };
  } catch {
    return;
  } // A partial transfer is resumable, never installable.
}

interface DownloadOptions {
  session?: ReleaseSession;
  cache?: boolean;
  signal?: AbortSignal;
  onProgress?: (bytes: number, total?: number) => void;
  bytesPerSecond?: number;
}
export async function downloadRelease(
  current: string,
  requested: string,
  downloads: string,
  report?: (trace: CheckTrace) => void,
  options: DownloadOptions = {},
) {
  const { signal, cache, bytesPerSecond, session = new ReleaseSession() } = options;
  signal?.throwIfAborted();
  const { latest, available, asset, notes, verifiedChecksum } = await inspectRelease(
    current,
    process.platform,
    process.arch,
    !process.env.APPIMAGE,
    report,
    session,
    { requested, signal },
  );
  signal?.throwIfAborted();
  if (!available || requested !== latest) throw new UpdateCheckError('metadata', 'UPDATE_SUPERSEDED');
  if (
    !asset ||
    (asset.size !== undefined &&
      (!Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxBytes))
  )
    throw Error('Invalid update');
  const expected =
    verifiedChecksum ??
    (await publishedChecksum(latest, asset, session, signal).catch((error) => {
      if (!signal?.aborted) recordAssetFailure(error, report);
      throw error;
    }));
  signal?.throwIfAborted();
  const folder = cache ? join(downloads, folderName(latest)) : await mkdtemp(join(downloads, 'Dispatch-'));
  if (cache) {
    await mkdir(downloads, { recursive: true, mode: 0o700 });
    if (!(await lstat(downloads)).isDirectory()) throw Error('Invalid cache root');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await lstat(folder)).isDirectory()) throw Error('Invalid cache directory');
  }
  const tmp = join(folder, expected + '.part'),
    dest = join(folder, asset.name);
  const controller = new AbortController();
  const idle = setTimeout(() => controller.abort(), 90_000);
  const transferSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let corrupt = false;
  try {
    const partial = cache ? await lstat(tmp).catch(() => undefined) : undefined;
    if (partial && (!partial.isFile() || partial.nlink !== 1)) throw Error('Invalid cache entry');
    let start = partial?.size ?? 0;
    if (start >= (asset.size ?? maxBytes)) start = 0;
    const request = (offset: number) =>
      fetchAsset(latest, asset.name, session, transferSignal, offset).catch((error) => {
        if (!signal?.aborted) recordAssetFailure(error, report);
        throw error;
      });
    let r = await request(start);
    if (start && r.status === 416) {
      await r.body?.cancel();
      start = 0;
      r = await request(0);
    }
    if (!r.body || (r.status !== 200 && r.status !== 206)) {
      await r.body?.cancel();
      throw new UpdateCheckError('metadata', 'INVALID_DOWNLOAD');
    }
    let total = asset.size;
    if (r.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range') ?? '');
      if (
        !range ||
        !start ||
        Number(range[1]) !== start ||
        Number(range[2]) + 1 !== Number(range[3]) ||
        Number(range[3]) > maxBytes ||
        Number(range[3]) <= start ||
        (total !== undefined && Number(range[3]) !== total)
      ) {
        corrupt = true;
        throw Error('Invalid content range');
      }
      total = Number(range[3]);
    } else {
      start = 0;
      const length = Number(r.headers?.get('content-length'));
      if (length > maxBytes || (length > 0 && total && length !== total)) {
        corrupt = true;
        throw new UpdateCheckError('metadata', 'SIZE_MISMATCH');
      }
      if (!total && length > 0) total = length;
    }
    if (!start) await rm(tmp, { force: true });
    const f = await open(tmp, start ? 'a' : 'wx', 0o600);
    let bytes = start;
    const began = performance.now();
    try {
      for await (const chunk of r.body) {
        transferSignal.throwIfAborted();
        if (chunk.length) idle.refresh();
        bytes += chunk.length;
        if (bytes > (total ?? maxBytes)) {
          corrupt = true;
          throw Error('Size mismatch');
        }
        await f.writeFile(chunk);
        options.onProgress?.(bytes, total);
        if (bytesPerSecond) {
          const delay = ((bytes - start) * 1000) / bytesPerSecond - (performance.now() - began);
          if (delay > 20) await wait(delay, undefined, { signal: transferSignal });
        }
      }
    } finally {
      await f.close();
    }
    clearTimeout(idle);
    if (total !== undefined && bytes !== total) throw Error('Truncated download');
    corrupt = true;
    await verifyDownload(tmp, expected).catch((error) => {
      recordAssetFailure(new UpdateCheckError('metadata', 'INTEGRITY_FAILED'), report);
      throw error;
    });
    transferSignal.throwIfAborted();
    await rename(tmp, dest);
    if (cache) {
      const body =
        notes.zh.map((x) => '- ' + x).join('\n') +
        '\n## English\n' +
        notes.en.map((x) => '- ' + x).join('\n');
      const meta = join(folder, 'ready.tmp');
      await rm(meta, { force: true });
      await writeFile(meta, JSON.stringify({ digest: expected, body }), { flag: 'wx', mode: 0o600 });
      await rename(meta, join(folder, 'ready.json'));
    }
    return { file: dest, version: latest, digest: expected, size: bytes, notes };
  } catch (error) {
    controller.abort();
    if (!cache) await rm(folder, { recursive: true, force: true });
    else if (corrupt) await rm(tmp, { force: true });
    throw error;
  } finally {
    clearTimeout(idle);
  }
}
