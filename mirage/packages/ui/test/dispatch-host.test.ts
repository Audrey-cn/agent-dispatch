import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopDispatch } from '../../../apps/desktop/src/dispatch';

const paths: string[] = [];
afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const routeId = 'a'.repeat(64);
const routes = ['a','b','c'].map((ch, index) => ({
  id:ch.repeat(64),slot:'worker-' + index,provider:'Fixture',model:'fixture',
}));
function setup(script: string, catalog = routes) {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-dispatch-host-'));
  paths.push(dir);
  const close = vi.fn();
  let grants = 0;
  const openDispatch = vi.fn(() => ({key:'lease' + grants++, endpoint:'http://127.0.0.1:1/', model:'fixture',close}));
  const events: number[] = [];
  const job = new DesktopDispatch({program:process.execPath,args:['-e',script]},dir,'sandbox',
    {dispatchRoutes:()=>catalog,openDispatch},() => events.push(job.active));
  return {job,openDispatch,close,events};
}
const summary = () => ({kind:'summarize' as const,routeId,text:'abc',requestId:randomUUID()});

it('rejects invalid payloads and periods before opening the provider', async () => {
  const {job,openDispatch,events} = setup('process.exit(1)');
  for (const change of [{text:' '},{text:'a\0b'},{text:'界'.repeat(5500)},{text:'\udfff'},
    {routeId:'loopback'},{requestId:'invalid'},{kind:'json' as const}]) {
    await expect(job.run({...summary(),...change})).rejects.toThrow('Invalid dispatch');
  }
  await expect(job.review('../other',true,routeId)).rejects.toThrow('Invalid review');
  await expect(job.review('1'.repeat(32),true,'')).rejects.toThrow('Invalid review');
  await expect(job.cancel('../other')).rejects.toThrow('Invalid cancel');
  for (const kind of ['review','prompt'] as const) {
    await expect(job.run({...summary(),kind,routeId:undefined})).rejects.toThrow('Invalid dispatch');
    await expect(job.run({...summary(),kind,routeId:'f'.repeat(64)})).rejects.toThrow('route changed');
  }
  for (const offset of [NaN,1.2,-1,Number.MAX_SAFE_INTEGER + 1]) {
    await expect(job.page('all',offset)).rejects.toThrow('Invalid dispatch page');
  }
  await expect(job.page('unknown' as 'all',0)).rejects.toThrow('Invalid dispatch page');
  await expect(job.stats('all' as 'day')).rejects.toThrow('Invalid reporting');
  expect(openDispatch).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

it('closes the grant after failure and excludes the worker stderr from the UI', async () => {
  const {job,events,close} = setup('console.error("sensitive");process.exit(1)');
  await expect(job.run(summary())).rejects.toThrow(/^Dispatch operation failed$/);
  expect(close).toHaveBeenCalledOnce();
  expect(events).toEqual([1,0]);
  expect((await job.status()).available).toBe(false);
  expect(events).toEqual([1,0]);
});

it('passes only the host grant and avoids ambient credentials or shell arguments', async () => {
  vi.stubEnv('PROVIDER_SECRET','must-not-be-forwarded');
  const {job,events,close} = setup(`
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (process.env.PROVIDER_SECRET || data.key !== "lease0" || data.slot !== "worker-0" ||
        data.provider !== "Fixture" || data.model !== "fixture" ||
        data.endpoint !== "http://127.0.0.1:1/" || process.argv.length > 1) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{
      id:"4".repeat(32),kind:"summarize",state:"review",createdAt:123,key:data.key
    }}));
  `);
  const input = {...summary(),key:'spoof',endpoint:'https://example.invalid/',slot:'spoof',provider:'spoof',model:'spoof'};
  expect(await job.run(input)).not.toHaveProperty('key');
  expect(close).toHaveBeenCalledOnce();
  expect(events).toEqual([1,0]);
});

const id = '4'.repeat(32);
const sha = '8'.repeat(64);
it('rejects a changed granted model and independently omits unusable route labels', async () => {
  const catalog = [{...routes[0]!,provider:'不可见\n标签',slot:'中文'}, {...routes[1]!,slot:'界'.repeat(257)}];
  const {job,openDispatch,close} = setup(`
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (data.model !== "fixture" || (data.slot === "中文" ? "provider" in data :
      ("slot" in data || data.provider !== "Fixture"))) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{id:'4'.repeat(32),kind:'review',state:'review',createdAt:123}}));
  `,catalog);
  openDispatch.mockReturnValueOnce({key:'ignored',endpoint:'http://127.0.0.1:1/',model:'different',close});
  await expect(job.run(summary())).rejects.toThrow('route changed');
  for (const route of catalog) await job.run({...summary(),kind:'review',routeId:route.id});
  expect(close).toHaveBeenCalledTimes(3);
});

const fixture = `
  const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
  let result = {
    id:'4'.repeat(32),kind:data.kind || 'review',state:'review',createdAt:123,
    slot:data.slot,provider:data.provider,model:data.model,
    input:'private',artifact:'result',artifactSha256:'8'.repeat(64),
    events:[{at:124,state:'review',private:'omit'}],key:'never expose'
  };
  let ok = true;
  if (data.op === 'run') {
    if (['count','json'].includes(data.kind)) {
      if (['slot','provider','model','key','endpoint'].some(k => k in data)) process.exit(1);
    } else if (data.key !== 'lease' + data.slot.at(-1) || data.provider !== 'Fixture') process.exit(1);
  } else if (data.op === 'page') {
    if (data.filter !== 'review' || data.offset !== 20) process.exit(1);
    result = {items:[result], total:21, db:data.db};
  } else if (data.op === 'list') result = [result];
  else if (data.op === 'review') {
    ok = data.id === result.id && data.artifactSha256 === result.artifactSha256 && data.accept === false;
    result.state = 'failed';
  } else if (data.op === 'cancel') {
    ok = data.id === result.id;
    result.state = 'cancelled';
  } else if (data.op === 'stats') {
    result = {total:2,count:0,json:0,summarize:0,prompt:1,reviewText:1,accepted:1,review:1,
      pending:0,running:0,uncertain:0,other:0,secret:data.db};
  }
  console.log(JSON.stringify({ok,result}));
`;

it('gives each model its own grant, coalesces identical in-flight requests and reserves room for queries', async () => {
  const { job, openDispatch, close } = setup(fixture);
  const changed = vi.fn();
  job.onChange(changed);
  const first = summary();
  const models = [first, {...summary(),kind:'prompt' as const,routeId:routes[1]!.id},
    {...summary(),kind:'review' as const,routeId:routes[2]!.id}];
  const runs = models.map(model => job.run(model));
  const repeat = job.run(first);
  const conflict = job.run({...first, text:'different'});
  const fourth = job.run(summary());
  const local = () => job.run({kind:'count',text:'abc',requestId:randomUUID()});
  const more = [local(), local()];
  const sixth = local();
  expect(job.active).toBe(5);
  const query = job.get(id);
  await Promise.all([
    expect(conflict).rejects.toThrow('Conflicting'), expect(fourth).rejects.toThrow('busy'),
    expect(sixth).rejects.toThrow('busy'),
  ]);
  const rows = await Promise.all(runs);
  expect(await repeat).toEqual(rows[0]);
  expect(rows.map(row => row.slot)).toEqual(['worker-0','worker-1','worker-2']);
  expect(openDispatch.mock.calls).toEqual(routes.map(route => [route.id]));
  expect(close).toHaveBeenCalledTimes(3);
  expect((await query).id).toBe(id);
  await Promise.all(more);
  expect(changed.mock.calls).toEqual([[],[],[],[],[]]);
  expect(job.active).toBe(0);
});

it('limits lists to summary fields, sanitizes event details and separates review tasks from review state', async () => {
  const {job} = setup(fixture);
  const page = await job.page('review',20);
  expect(page.total).toBe(21);
  expect(page).not.toHaveProperty('db');
  expect(page.items).toEqual(await job.list());
  for (const field of ['input','artifact','artifactSha256','events','key']) expect(page.items[0]).not.toHaveProperty(field);
  const detail = await job.get(id);
  expect(detail).toMatchObject({input:'private',artifact:'result',artifactSha256:sha});
  expect(detail.events).toEqual([{at:124,state:'review'}]);
  expect(detail).not.toHaveProperty('key');
  const counts = await job.stats('week');
  expect(counts).toMatchObject({total:2,review:1,prompt:1,reviewText:1});
  expect(counts).not.toHaveProperty('secret');
});

it('binds review to the displayed digest, serializes edits and isolates closed listeners', async () => {
  const {job,events} = setup(fixture);
  const changed = vi.fn();
  job.onChange(() => { throw Error('window closed'); });
  const unsubscribe = job.onChange(changed);
  await expect(job.review(id,false,'a'.repeat(64))).rejects.toThrow('operation failed');
  expect(changed).not.toHaveBeenCalled();
  const review = job.review(id,false,sha);
  await expect(job.cancel(id)).rejects.toThrow('busy');
  expect((await review).state).toBe('failed');
  expect(changed.mock.calls).toEqual([[]]);
  unsubscribe();
  expect((await job.cancel(id)).state).toBe('cancelled');
  expect(changed).toHaveBeenCalledOnce();
  expect(events).toEqual([1,0,1,0,1,0]);
  job.close();
  await expect(job.run(summary())).rejects.toThrow('busy');
});
