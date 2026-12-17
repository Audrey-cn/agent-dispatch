import {createHash} from 'node:crypto';
import {mkdtemp, open, rename, rm, readFile, writeFile, mkdir, readdir, lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {createReadStream} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';

const repo = 'Audrey-cn/agent-dispatch';
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
type Asset = {name:string; size?:number; digest?:string | null};
type Release = {body?:string; tag_name:string; draft:boolean; prerelease:boolean; assets:Asset[]};

export function newer(latest:string,current:string) {
  if (!stable.test(latest) || !stable.test(current)) throw Error('Version format');
  const old = current.split('.').map(BigInt);
  for (const [i,n] of latest.split('.').map(BigInt).entries()) {
    if (n !== old[i]) return n > old[i]!;
  }
  return false;
}

export function installer(version:string,platform:string,arch:string,deb=false) {
  if (platform==='darwin' && ['x64','arm64'].includes(arch))
    return 'Dispatch-'+version+(arch==='arm64'?'-arm64':'')+'.dmg';
  if (arch==='x64' && platform==='win32') return 'Dispatch.Setup.'+version+'.exe';
  if (arch==='x64' && platform==='linux') return 'Dispatch-'+version+'-linux-'+(deb?'amd64.deb':'x86_64.AppImage');
  throw Error('Platform unavailable');
}

export class UpdateCheckError extends Error {
  constructor(readonly kind:'network'|'timeout'|'service'|'limit'|'http'|'metadata'|'tls',
              readonly code:string, readonly retry=false) {
    super('Update check: '+code);
  }
}

const transient = new Set(['ECONNRESET','ECONNREFUSED','EPIPE','EAI_AGAIN','ENOTFOUND','ENETUNREACH',
  'EHOSTUNREACH','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT']);

function checkFailure(error:unknown) {
  if(error instanceof UpdateCheckError) return error;
  if(error instanceof SyntaxError) return new UpdateCheckError('metadata','INVALID_JSON');
  if(error instanceof Error && error.name==='TimeoutError') return new UpdateCheckError('timeout','TIMEOUT',true);
  const cause=(error as {cause?:{code?:unknown}})?.cause?.code;
  if(typeof cause==='string' && transient.has(cause))
    return new UpdateCheckError(cause.includes('TIME')?'timeout':'network',cause,true);
  if(typeof cause==='string' && /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(cause))
    return new UpdateCheckError('tls','TLS_VERIFY');
  return new UpdateCheckError('network','FETCH_FAILED');
}

async function fetchRelease(current:string) {
  const r=await fetch('https://api.github.com/repos/'+repo+'/releases/latest',{
    headers:{Accept:'application/vnd.github+json','User-Agent':'Dispatch-Desktop/'+current,'Cache-Control':'no-cache'},
    signal:AbortSignal.timeout(6500),redirect:'error'
  });
  if(!r.ok) {
    const code='HTTP_'+r.status;
    const limited=r.status===429 || (r.status===403 && (r.headers.get('x-ratelimit-remaining')==='0' || r.headers.has('retry-after')));
    const temporary=[408,500,502,503,504].includes(r.status);
    void r.body?.cancel().catch(()=>{});
    if(limited) throw new UpdateCheckError('limit',code);
    throw new UpdateCheckError(temporary?'service':'http',code,temporary && !r.headers.has('retry-after'));
  }
  const release=await r.json() as Release;
  if(!release || release.draft || release.prerelease || typeof release.tag_name!=='string' ||
      !release.tag_name.startsWith('v') || !stable.test(release.tag_name.slice(1)) ||
      !Array.isArray(release.assets) || !release.assets.every(a=>typeof a?.name==='string'))
    throw new UpdateCheckError('metadata','INVALID_RELEASE');
  return release;
}

async function fetchReleaseViaWebRedirect(current:string, platform:string, arch:string, deb:boolean): Promise<Release> {
  const redirectRes = await fetch('https://github.com/'+repo+'/releases/latest', {
    headers: {'User-Agent':'Dispatch-Desktop/'+current, 'Cache-Control':'no-cache'},
    signal: AbortSignal.timeout(6500),
    redirect: 'manual',
  });
  void redirectRes.body?.cancel().catch(()=>{});
  const loc = redirectRes.headers.get('location') ?? '';
  const match = /\/releases\/tag\/(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:[/?#]|$)/.exec(loc);
  if (!match) {
    throw new UpdateCheckError('limit', 'HTTP_403_WEB_FALLBACK_FAILED');
  }
  const tagName = match[1]!;
  const latest = tagName.slice(1);
  if (!newer(latest, current)) {
    return { tag_name: tagName, draft: false, prerelease: false, assets: [] };
  }
  const sumsRes = await fetch('https://github.com/'+repo+'/releases/download/'+tagName+'/SHA256SUMS.txt', {
    headers: {'User-Agent':'Dispatch-Desktop/'+current, 'Cache-Control':'no-cache'},
    signal: AbortSignal.timeout(8000),
  });
  if (!sumsRes.ok) {
    void sumsRes.body?.cancel().catch(()=>{});
    throw new UpdateCheckError('metadata', 'INCOMPLETE_RELEASE');
  }
  const sumsText = await sumsRes.text();
  const expectedName = installer(latest, platform, arch, deb);
  const assets: Asset[] = [{ name: 'SHA256SUMS.txt' }];
  try {
    const hash=checksum(sumsText, { name: expectedName });
    assets.push({ name: expectedName, digest:'sha256:'+hash });
  } catch {
    // Expected installer missing from SHA256SUMS.txt -> caller will report INCOMPLETE_RELEASE
  }
  return { tag_name: tagName, draft: false, prerelease: false, assets };
}

export type CheckTrace = {codes:string[]; recovered:boolean};
export async function inspectRelease(current:string, platform:string, arch:string, deb=false,
                                     report?:(trace:CheckTrace)=>void) {
  const codes:string[]=[];
  const delays=[450,1200];
  for(let attempt=0;;attempt++) {
    let release:Release;
    try { release=await fetchRelease(current); }
    catch (error) {
      const failure=checkFailure(error);
      codes.push(failure.code);
      if (failure.kind === 'limit') {
        try {
          release = await fetchReleaseViaWebRedirect(current, platform, arch, deb);
        } catch {
          report?.({codes,recovered:false});
          throw failure;
        }
      } else {
        const delay=delays[attempt];
        if(!failure.retry || delay===undefined) {
          report?.({codes,recovered:false});
          throw failure;
        }
        await new Promise(resolve=>setTimeout(resolve,delay));
        continue;
      }
    }
    const latest=release.tag_name.slice(1);
    const available=newer(latest,current);
    const name=installer(latest,platform,arch,deb);
    const asset=release.assets.find(a=>a.name===name);
    if(available && (!asset || !release.assets.some(a=>a.name==='SHA256SUMS.txt'))) {
      report?.({codes:[...codes,'INCOMPLETE_RELEASE'],recovered:false});
      throw new UpdateCheckError('metadata','INCOMPLETE_RELEASE');
    }
    if(codes.length) report?.({codes,recovered:true});
    return {latest,available,asset,notes:releaseHighlights(release.body)};
  }
}

export function checksum(sums:string,asset:Asset) {
  const lines=sums.split(/\r?\n/).map(l=>l.match(/^([a-fA-F0-9]{64}) [ *](.+)$/))
    .filter(m=>m && m[2]!.replaceAll(' ','.')===asset.name);
  if(lines.length!==1) throw Error('Missing or ambiguous checksum');
  const hash=lines[0]![1]!.toLowerCase();
  if(asset.digest && asset.digest!=='sha256:'+hash) throw Error('GitHub digest mismatch');
  return hash;
}

export type VerifiedDownload={file:string;version:string;digest:string};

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

// A digest saved beside an installer is a local integrity check, not its source of trust.
export async function publishedDigest(version: string) {
  if (!stable.test(version)) throw Error('Invalid update version');
  const response = await fetch(
    'https://github.com/' + repo + '/releases/download/v' + version + '/SHA256SUMS.txt',
    {
      signal: AbortSignal.timeout(20000),
      headers: { 'Cache-Control': 'no-cache' },
    },
  );
  if (!response.ok) throw Error('No checksums');
  return checksum(await response.text(), { name: localName(version) });
}

const maxBytes = 600 * 1024 * 1024;
const folderName = (v: string) => 'release-' + v;
const versionOf = (name: string) =>
  name.startsWith('release-') && stable.test(name.slice(8)) ? name.slice(8) : '';
const localName = (v: string) => installer(v, process.platform, process.arch, !process.env.APPIMAGE);

export async function pruneUpdates(root: string, keep?: string) {
  for (const item of await readdir(root, { withFileTypes: true }).catch(() => [])) {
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
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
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
    const { digest, body } = JSON.parse(await readFile(join(folder, 'ready.json'), 'utf8'));
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    const size = await verifyDownload(file, digest);
    return { file, version, digest, size, notes: releaseHighlights(body) };
  } catch {
    return;
  } // A partial transfer is resumable, never installable.
}

interface DownloadOptions {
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
  const { latest, available, asset, notes } = await inspectRelease(
    current,
    process.platform,
    process.arch,
    !process.env.APPIMAGE,
    report,
  );
  const { signal, cache, bytesPerSecond } = options;
  signal?.throwIfAborted();
  if (
    !available ||
    requested !== latest ||
    !asset ||
    (asset.size !== undefined &&
      (!Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxBytes))
  )
    throw Error('Invalid update');
  const base = 'https://github.com/' + repo + '/releases/download/v' + latest + '/';
  const sums = await fetch(base + 'SHA256SUMS.txt', { signal: AbortSignal.timeout(20000) });
  if (!sums.ok) throw Error('No checksums');
  const expected = checksum(await sums.text(), asset);
  signal?.throwIfAborted();
  const folder = cache ? join(downloads, folderName(latest)) : await mkdtemp(join(downloads, 'Dispatch-'));
  if (cache) {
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
      fetch(base + asset.name, {
        signal: transferSignal,
        headers: offset
          ? { Range: 'bytes=' + offset + '-', 'Accept-Encoding': 'identity' }
          : { 'Accept-Encoding': 'identity' },
      });
    let r = await request(start);
    if (start && r.status === 416) {
      await r.body?.cancel();
      start = 0;
      r = await request(0);
    }
    if (!r.ok || !r.body) throw Error('No download');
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
      if (!total && length > 0 && length <= maxBytes) total = length;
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
    await verifyDownload(tmp, expected);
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
