import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, readdir, mkdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as updater from '../../../apps/desktop/src/updates';

let root: string;
const name = updater.installer('1.2.3', process.platform, process.arch, !process.env.APPIMAGE);
const digest = createHash('sha256').update('abcdef').digest('hex');
let transfer: (headers: Headers) => Response;
const load = () => updater.downloadRelease('1.0.0', '1.2.3', root, undefined, { cache: true });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dispatch-'));
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    if (url.endsWith('/latest'))
      return Response.json({ tag_name: 'v1.2.3', assets: [{ name, size: 6 }, { name: 'SHA256SUMS.txt' }] });
    if (url.endsWith('.txt')) return new Response(digest + '  ' + name);
    return transfer(new Headers(opts.headers));
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it.each([200, 206, 416])('resumes after interruption, handles HTTP %i', async (status) => {
  transfer = () =>
    new Response(
      new ReadableStream(
        {
          start(c) {
            c.enqueue(Buffer.from('abc'));
          },
          pull(c) {
            c.error(Error('offline'));
          },
        },
        { highWaterMark: 0 },
      ),
    );
  await expect(load()).rejects.toThrow('offline');
  const ranges: (string | null)[] = [];
  transfer = (h) => {
    ranges.push(h.get('range'));
    if (status === 416 && ranges.length === 1) return new Response('', { status });
    return status === 206
      ? new Response('def', { status, headers: { 'content-range': 'bytes 3-5/6' } })
      : new Response('abcdef');
  };
  expect(await readFile((await load()).file, 'utf8')).toBe('abcdef');
  expect(ranges).toEqual(status === 416 ? ['bytes=3-', null] : ['bytes=3-']);
});
it('rejects a mismatched partial response even if its body matches the checksum', async () => {
  transfer = () => new Response('abcdef', { status: 206, headers: { 'content-range': 'bytes 10-15/16' } });
  await expect(load()).rejects.toThrow();
});
it('rechecks cached bytes on restart and never exposes a modified installer', async () => {
  transfer = () => new Response('abcdef');
  const result = await load();
  expect(updater.restoreUpdate).toBeTypeOf('function');
  expect(await updater.restoreUpdate(root, '1.0.0')).toMatchObject(result);
  await writeFile(result.file, 'abcdef!');
  expect(await updater.restoreUpdate(root, '1.0.0')).toBeUndefined();
});
it('cleans obsolete versions without touching unrelated files', async () => {
  transfer = () => new Response('abcdef');
  const result = await load();
  await writeFile(join(root, 'keep.txt'), 'test');
  expect(updater.pruneUpdates).toBeTypeOf('function');
  await updater.pruneUpdates(root, '1.3.0');
  expect(await readdir(root)).toEqual(['keep.txt']);
  await expect(readFile(result.file)).rejects.toThrow();
});

it('never traverses a linked cache root during restore, pruning or download',async()=>{
  const foreign = join(root,'user-data');
  const linked = join(root,'updates');
  const folder = join(foreign,'release-1.1.0');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,'keep'),'untouched');
  await symlink(foreign,linked,process.platform==='win32'?'junction':'dir');
  expect(await updater.restoreUpdate(linked,'1.2.2')).toBeUndefined();
  await updater.pruneUpdates(linked);
  await expect(updater.downloadRelease('1.0.0','1.2.3',linked,undefined,{cache:true})).rejects.toThrow('Invalid cache root');
  expect(await readFile(join(folder,'keep'),'utf8')).toBe('untouched');
  expect(await readdir(foreign)).toEqual(['release-1.1.0']);
});
it('bounds the cached manifest before parsing even if its digest would pass',async()=>{
  transfer=()=>new Response('abcdef');
  await load();
  const meta=join(root,'release-1.2.3','ready.json');
  await writeFile(meta,JSON.stringify({digest,body:'x'.repeat(65537)}));
  expect(await updater.restoreUpdate(root,'1.0.0')).toBeUndefined();
});
