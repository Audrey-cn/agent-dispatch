import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    {dispatchRoutes:()=>catalog, dispatchRouteKey:id => id === routeId ? 'd'.repeat(64) : 'e'.repeat(64), openDispatch},
    () => events.push(job.active));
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
  await expect(job.quality('all' as 'day')).rejects.toThrow('Invalid reporting');
  for (const extra of [{executor:'api'},{executor:'shell'},{executable:'external'},{args:['--external']},
    {kind:'count',routeId:undefined,executor:'claude'}]) {
    await expect(job.run({...summary(),...extra} as Parameters<typeof job.run>[0])).rejects.toThrow('Invalid dispatch');
  }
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
        data.routeKey !== "d".repeat(64) || "executable" in data || "executor" in data ||
        data.provider !== "Fixture" || data.model !== "fixture" ||
        data.endpoint !== "http://127.0.0.1:1/" || process.argv.length > 1) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{
      id:"4".repeat(32),kind:"summarize",state:"review",createdAt:123,key:data.key
    }}));
  `);
  const input = {...summary(),key:'spoof',endpoint:'https://example.invalid/',slot:'spoof',provider:'spoof',model:'spoof',routeKey:'spoof'};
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
  await expect(job.page('all',0,'invalid')).rejects.toThrow('Invalid dispatch page');
  // This legacy fixture returns an untargeted page even on a targeted lookup.
  await expect(job.page('review',20,'f'.repeat(32))).rejects.toThrow('Invalid dispatch page');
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

it('maps validated quality rows to live route IDs without returning stable identifiers or unknown fields', async () => {
  const {job} = setup(`
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (data.op !== "quality" || !(data.fromMs <= Date.now() && data.toMs > Date.now())) process.exit(1);
    const result = ["d","f"].map((n,i)=>({
      routeKey:n.repeat(64),executor:i ? "api":"claude",kind:i ? "review":"prompt",
      accepted:3,rejected:2,failed:1,review:0,uncertain:1,unexpected:data.db,
    }));
    console.log(JSON.stringify({ok:true,result}));
  `);
  const values = {accepted:3,rejected:2,failed:1,review:0,uncertain:1};
  expect(await job.quality('month')).toEqual([
    {...values,routeId,kind:'prompt',executor:'claude'},
    {...values,routeId:'',kind:'review',executor:'api'},
  ]);
});

it.each([{routeKey:'raw'}, {kind:'json'}, {executor:'other'}, {review:-1}, {uncertain:0.5}])(
  'rejects malformed quality summaries %o', async change => {
    const row = {routeKey:'d'.repeat(64),kind:'prompt',executor:'claude',accepted:1,rejected:0,
      failed:0,review:1,uncertain:0,...change};
    const {job} = setup('console.log(' + JSON.stringify(JSON.stringify({ok:true,result:[row]})) + ')');
    await expect(job.quality('week')).rejects.toThrow('Invalid dispatch quality');
  },
);

it.skipIf(process.platform === 'win32')('resolves a fixed native Claude install and never forwards a user path', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'mirage-executable-')));
  paths.push(home);
  vi.stubEnv('HOME',home);
  const versions = join(home,'.local/share/claude/versions');
  const bin = join(home,'.local/bin');
  mkdirSync(versions,{recursive:true,mode:0o700});
  mkdirSync(bin,{recursive:true,mode:0o700});
  const target = join(versions,'2.1.345');
  const launcher = join(bin,'claude');
  const magic = Buffer.from(process.platform === 'darwin' ? 'cffaedfe' : '7f454c46','hex');
  writeFileSync(target,magic,{mode:0o700}); // Inert fixture, never executed.
  symlinkSync(target,launcher);
  const {job,openDispatch,close} = setup(`
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (data.op === "status") console.log(JSON.stringify({ok:true,result:{version:"test",protocol:2}}));
    else {
      if (data.executor !== "claude" || data.executable !== ${JSON.stringify(target)} ||
          data.routeKey !== "d".repeat(64) || "args" in data) process.exit(1);
      console.log(JSON.stringify({ok:true,result:{id:'4'.repeat(32),kind:'summarize',state:'review',
        createdAt:123,executor:'claude',routeKey:data.routeKey,executable:data.executable}}));
    }
  `);
  const status = await job.status();
  expect(status.claudeAvailable).toBe(true);
  expect(JSON.stringify(status)).not.toContain(home);
  const request = {...summary(),executor:'claude' as const};
  const receipt = await job.run(request);
  expect(receipt.executor).toBe('claude');
  expect(receipt).not.toHaveProperty('executable');
  expect(receipt).not.toHaveProperty('routeKey');
  expect(openDispatch).toHaveBeenCalledWith(routeId,'claude');
  expect(close).toHaveBeenCalledOnce();
  chmodSync(target,0o777);
  await expect(job.run(request)).rejects.toThrow('Claude Code unavailable');
  chmodSync(target,0o700);
  writeFileSync(target,'#!/bin/sh\nexit 0');
  expect((await job.status()).claudeAvailable).toBe(false);
  rmSync(launcher);
  const outside = join(home,'untrusted');
  writeFileSync(outside,magic,{mode:0o700});
  symlinkSync(outside,launcher);
  await expect(job.run(request)).rejects.toThrow('Claude Code unavailable');
  expect(openDispatch).toHaveBeenCalledOnce();
});

it('rejects fabricated executor markers and never returns a worker path in task details', async () => {
  const {job} = setup(`
    console.log(JSON.stringify({ok:true,result:{id:'4'.repeat(32),kind:'prompt',state:'review',
      createdAt:1,executor:'external',executable:'/untrusted'}}));
  `);
  await expect(job.get(id)).rejects.toThrow('Invalid dispatch receipt');
});

it('does not advertise a stale worker even if the headless version is unchanged',async()=>{
  const {job,openDispatch} = setup('console.log(JSON.stringify({ok:true,result:{version:"0.10.0rc1"}}))');
  expect(await job.status()).toEqual({available:false,incompatible:true,claudeAvailable:false,routes:[]});
  expect(openDispatch).not.toHaveBeenCalled();
});

it('does not grant a request for a newly unavailable route',async()=>{
  const blocked = routes.map(r=>({...r,blocked:"budget" as const}));
  const {job,openDispatch} = setup('process.exit(1)',blocked);
  await expect(job.run(summary())).rejects.toThrow('route changed');
  expect(openDispatch).not.toHaveBeenCalled();
});

it('shares concurrent status probes without caching their results across navigations', async () => {
  const {job, openDispatch} = setup(`
    const version = require('node:crypto').randomUUID();
    console.log(JSON.stringify({ok:true,result:{version,protocol:2}}));
  `);
  // A slow host can have several panels in flight at once, exceeding the worker limit.
  const first = await Promise.all(Array.from({length:12}, () => job.status()));
  expect(first.every(s => s.available)).toBe(true);
  expect(new Set(first.map(s => s.version)).size).toBe(1);
  const next = await job.status();
  expect(next.available).toBe(true);
  expect(next.version).not.toBe(first[0]?.version);
  expect(openDispatch).not.toHaveBeenCalled();
  job.close();
  expect((await job.status()).available).toBe(false);
});

it('releases the shared status probe after a worker failure', async () => {
  const {job} = setup(`
    const fs = require('node:fs');
    if (!fs.existsSync('retried')) { fs.writeFileSync('retried','1'); process.exit(1); }
    console.log(JSON.stringify({ok:true,result:{version:'retry',protocol:2}}));
  `);
  const pending = await Promise.all([job.status(),job.status()]);
  expect(pending.every(s => !s.available)).toBe(true);
  expect((await job.status()).available).toBe(true);
  job.close();
});


it('uses a canonical managed worker directory for an ancestor alias but rejects unsafe leaves', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'mirage-pool-alias-'));
  paths.push(scratch);
  const physical = join(scratch, 'physical');
  mkdirSync(physical, {mode:0o700});
  const data = join(physical, 'data');
  mkdirSync(data, {mode:0o700});
  const alias = join(scratch, 'alias');
  symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const canonical = realpathSync.native(data);
  const project = join(canonical, 'dispatch-project');
  const job = new DesktopDispatch({program: process.execPath, args:['-e', `
    const fs = require('node:fs');
    const request = JSON.parse(fs.readFileSync(0,'utf8'));
    if (process.env.MIRAGE_DATA_DIR !== ${JSON.stringify(canonical)} ||
        fs.realpathSync.native(process.cwd()) !== ${JSON.stringify(project)} ||
        request.db !== ${JSON.stringify(join(project,'jobs.sqlite3'))} ||
        request.op !== 'page' || request.filter !== 'review') process.exit(23);
    process.stdout.write(JSON.stringify({ok:true,result:{items:[],total:0}}));
  `]}, scratch, join(alias,'data'), {
    dispatchRoutes:()=>[], dispatchRouteKey:()=>routeId, openDispatch:()=>{throw Error('not used');},
  });
  expect(await job.poolPage('review',0)).toEqual({items:[],total:0});
  if (process.platform !== 'win32') {
    chmodSync(canonical,0o755);
    await expect(job.poolPage('review',0)).rejects.toThrow('Dispatch operation failed');
    chmodSync(canonical,0o700);
  }
  rmSync(project,{recursive:true,force:true});
  const other = join(physical,'untrusted');
  mkdirSync(other,{mode:0o700});
  symlinkSync(other,project,process.platform === 'win32' ? 'junction' : 'dir');
  await expect(job.poolPage('review',0)).rejects.toThrow('Dispatch operation failed');
});


it('sums desktop and pool waiting counts for the sidebar overview', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mirage-overview-'));
  paths.push(base);
  const dataDir = join(base, 'data');
  mkdirSync(dataDir, { mode: 0o700 });
  const zero = { total:0, count:0, json:0, summarize:0, prompt:0, reviewText:0, accepted:0,
    review:0, pending:0, running:0, uncertain:0, other:0 };
  const job = new DesktopDispatch({ program: process.execPath, args: ['-e', `
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (data.op !== "overview") process.exit(1);
    const pool = data.db.includes("dispatch-project");
    console.log(JSON.stringify({ok:true,result:{today:${JSON.stringify(zero)},waiting:pool?2:1,tasks:[]}}));
  `] }, base, dataDir, {
    dispatchRoutes: () => routes, dispatchRouteKey: id => id, openDispatch: () => { throw Error('not used'); },
  });
  expect(await job.overview()).toMatchObject({ waiting: 3, tasks: [], routeCount: routes.length, today: zero });
  job.close();
});

it('keeps the desktop overview when the pool overview is unavailable', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mirage-overview-fallback-'));
  paths.push(base);
  const dataDir = join(base, 'data');
  mkdirSync(dataDir, { mode: 0o700 });
  const zero = { total:0, count:0, json:0, summarize:0, prompt:0, reviewText:0, accepted:0,
    review:0, pending:0, running:0, uncertain:0, other:0 };
  const job = new DesktopDispatch({ program: process.execPath, args: ['-e', `
    const data = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    if (data.db.includes("dispatch-project")) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{today:${JSON.stringify(zero)},waiting:1,tasks:[]}}));
  `] }, base, dataDir, {
    dispatchRoutes: () => routes, dispatchRouteKey: id => id, openDispatch: () => { throw Error('not used'); },
  });
  expect(await job.overview()).toMatchObject({ waiting: 1, tasks: [], routeCount: routes.length });
  job.close();
});

it('keeps desktop and pool overview worker calls sequential', async () => {
  const { job } = setup('process.exit(1)');
  const zero = { total:0, count:0, json:0, summarize:0, prompt:0, reviewText:0, accepted:0,
    review:0, pending:0, running:0, uncertain:0, other:0 };
  const internal = job as unknown as {
    call: (op: string, fields?: Record<string, unknown>, usePool?: boolean) => Promise<unknown>;
  };
  let active = 0;
  let peak = 0;
  internal.call = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 30));
    active -= 1;
    return { today: zero, waiting: 1, tasks: [] };
  };
  expect(await job.overview()).toMatchObject({ waiting: 2 });
  expect(peak).toBe(1);
  job.close();
});
