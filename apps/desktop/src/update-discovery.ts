import { setTimeout as delay } from 'node:timers/promises';
import {
  checkFailure,
  fetchAsset,
  latestResponse,
  readMetadata,
  releases,
  ReleaseSession,
  UpdateCheckError,
  type CheckTrace,
  type Source,
} from './update-source.js';

export const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export type Asset = { name: string; size?: number; digest?: string | null };
type Release = { body?: string; tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

export function newer(latest: string, current: string) {
  if (!stable.test(latest) || !stable.test(current)) throw Error('Version format');
  const old = current.split('.').map(BigInt);
  for (const [i, n] of latest.split('.').map(BigInt).entries()) {
    if (n !== old[i]) return n > old[i]!;
  }
  return false;
}

export function installer(version: string, platform: string, arch: string, deb = false) {
  if (platform === 'darwin' && ['x64', 'arm64'].includes(arch))
    return 'Dispatch-' + version + (arch === 'arm64' ? '-arm64' : '') + '.dmg';
  if (arch === 'x64' && platform === 'win32') return 'Dispatch.Setup.' + version + '.exe';
  if (arch === 'x64' && platform === 'linux')
    return 'Dispatch-' + version + '-linux-' + (deb ? 'amd64.deb' : 'x86_64.AppImage');
  throw Error('Platform unavailable');
}

export function checksum(sums: string, asset: Asset) {
  const lines = sums
    .split(/\r?\n/)
    .map((l) => l.match(/^([a-fA-F0-9]{64}) [ *](.+)$/))
    .filter((m) => m && m[2]!.replaceAll(' ', '.') === asset.name);
  if (lines.length !== 1) throw Error('Missing or ambiguous checksum');
  const hash = lines[0]![1]!.toLowerCase();
  if (asset.digest && asset.digest !== 'sha256:' + hash) throw Error('GitHub digest mismatch');
  return hash;
}

export function releaseHighlights(body?: string) {
  const notes = { zh: [] as string[], en: [] as string[] };
  if (typeof body !== 'string') return notes;
  let lang: 'zh' | 'en' = 'zh';
  for (const line of body.slice(0, 12000).split(/\r?\n/)) {
    if (/^## English\s*$/.test(line)) lang = 'en';
    if (/^[-*] /.test(line) && notes[lang].length < 5) notes[lang].push(line.slice(2, 202).trim());
  }
  return notes;
}

export const localName = (v: string) => installer(v, process.platform, process.arch, !process.env.APPIMAGE);

export async function publishedChecksum(
  version: string,
  asset: Asset,
  session: ReleaseSession,
  signal?: AbortSignal,
) {
  if (!stable.test(version)) throw new UpdateCheckError('metadata', 'INVALID_RELEASE');
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetchAsset(
    version,
    'SHA256SUMS.txt',
    session,
    signal ? AbortSignal.any([timeout, signal]) : timeout,
  );
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    throw new UpdateCheckError('metadata', 'INVALID_CHECKSUM_RESPONSE');
  }
  const sums = await readMetadata(response, 64 * 1024);
  try {
    return checksum(sums, asset);
  } catch {
    throw new UpdateCheckError('metadata', 'INVALID_CHECKSUM');
  }
}

function webVersion(res: Response) {
  void res.body?.cancel().catch(() => {});
  const location = res.headers.get('location');
  const url = location && URL.canParse(location, releases) ? new URL(location, releases) : undefined;
  const prefix = releases + 'tag/v';
  const version = url?.href.slice(prefix.length);
  if (!url?.href.startsWith(prefix) || !version || !stable.test(version))
    throw new UpdateCheckError('metadata', 'INVALID_RELEASE_REDIRECT');
  return version;
}

async function apiRelease(res: Response): Promise<Release> {
  const data = JSON.parse(await readMetadata(res, 1024 * 1024)) as Release;
  if (
    !data ||
    data.draft ||
    data.prerelease ||
    typeof data.tag_name !== 'string' ||
    !data.tag_name.startsWith('v') ||
    !stable.test(data.tag_name.slice(1)) ||
    !Array.isArray(data.assets) ||
    !data.assets.every((a) => typeof a?.name === 'string')
  ) {
    throw new UpdateCheckError('metadata', 'INVALID_RELEASE');
  }
  return data;
}

// The tag is always rechecked before transfer. Only reuse the metadata of that exact tag
// within one controller, never trust a digest from a previous process.
const recent = new WeakMap<ReleaseSession, { at: number; release: Release }>();
type Transfer = { requested: string; signal?: AbortSignal };

export async function inspectRelease(
  current: string,
  platform: string,
  arch: string,
  deb = false,
  report?: (trace: CheckTrace) => void,
  session = new ReleaseSession(),
  transfer?: Transfer,
) {
  const signal = transfer?.signal;
  if (!transfer) recent.delete(session);
  const trace: CheckTrace = { codes: [], recovered: false };
  const attempts: NonNullable<CheckTrace['attempts']> = [];
  function record(error: unknown, source: Source) {
    signal?.throwIfAborted();
    const failure = checkFailure(error);
    trace.codes.push(failure.code);
    trace.source = source;
    trace.limit = failure.limit;
    trace.retryAt = failure.retryAfterMs ? Date.now() + failure.retryAfterMs : undefined;
    attempts.push({ source, code: failure.code, limit: trace.limit, retryAt: trace.retryAt });
    if (failure.kind === 'tls' || failure.kind === 'metadata') throw failure;
    return failure;
  }

  async function discover(): Promise<{
    latest: string;
    available: boolean;
    asset?: Asset;
    notes: ReturnType<typeof releaseHighlights>;
    verifiedChecksum?: string;
  }> {
    // Stable installs need just one ordinary GitHub redirect and no anonymous API quota.
    let tag: string | undefined;
    try {
      tag = webVersion(await latestResponse('web', current, session, signal));
    } catch (error) {
      record(error, 'web');
    }
    if (tag && !newer(tag, current)) return { latest: tag, available: false, notes: releaseHighlights() };

    let release: Release | undefined;
    const cached = recent.get(session);
    if (
      tag &&
      tag === transfer?.requested &&
      cached?.release.tag_name === 'v' + tag &&
      Date.now() - cached.at < 5 * 60_000
    )
      release = cached.release;

    // An announced upgrade can use API sizes, digests and bilingual notes. When quota
    // is exhausted the pinned web tag + published checksums suffice, even for a download.
    if (!release && (!tag || !session.remaining('api'))) {
      for (let attempt = 0; ; attempt++) {
        try {
          release = await apiRelease(await latestResponse('api', current, session, signal));
          break;
        } catch (error) {
          const failure = record(error, 'api');
          if (tag) break;
          if (!failure.retry || attempt >= 1) throw failure;
          await delay(450, undefined, { signal });
        }
      }
    }

    const latest = release?.tag_name.slice(1) ?? tag;
    if (!latest) throw new UpdateCheckError('metadata', 'INVALID_RELEASE');
    if (tag && latest !== tag) throw new UpdateCheckError('metadata', 'RELEASE_CHANGED');
    const available = newer(latest, current);
    const name = installer(latest, platform, arch, deb);
    const notes = releaseHighlights(release?.body);
    if (!release) {
      let verifiedChecksum: string;
      try {
        verifiedChecksum = await publishedChecksum(latest, { name }, session, signal);
      } catch (error) {
        throw record(error, 'assets');
      }
      return {
        latest,
        available,
        notes,
        asset: { name, digest: 'sha256:' + verifiedChecksum },
        verifiedChecksum,
      };
    }
    const assets = release.assets.filter((a) => a.name === name);
    const asset = assets[0];
    if (
      available &&
      (assets.length !== 1 ||
        !asset ||
        release.assets.filter((a) => a.name === 'SHA256SUMS.txt').length !== 1 ||
        (asset.digest != null && !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) ||
        (asset.size !== undefined &&
          (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 600 * 1024 * 1024)))
    ) {
      throw new UpdateCheckError('metadata', 'INCOMPLETE_RELEASE');
    }
    if (available && release !== cached?.release) recent.set(session, { at: Date.now(), release });
    return { latest, available, asset, notes };
  }

  try {
    const result = await discover();
    trace.recovered = true;
    return result;
  } catch (e) {
    signal?.throwIfAborted();
    const failure = checkFailure(e);
    if (trace.codes.at(-1) !== failure.code) {
      trace.codes.push(failure.code);
      trace.source = 'api';
      trace.limit = undefined;
      trace.retryAt = undefined;
      attempts.push({ source: 'api', code: failure.code });
    }
    throw failure;
  } finally {
    if (attempts.length > 1) trace.attempts = attempts;
    if (trace.codes.length && !signal?.aborted) report?.(trace);
  }
}
