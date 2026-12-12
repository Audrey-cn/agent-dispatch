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
function setup(script: string) {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-dispatch-host-'));
  paths.push(dir);
  const close = vi.fn();
  const openDispatch = vi.fn(() => ({key:'lease',endpoint:'http://127.0.0.1:1/',model:'fixture',close}));
  const events: number[] = [];
  const job = new DesktopDispatch({program:process.execPath,args:['-e',script]},dir,'sandbox',
    {dispatchRoutes:()=>[],openDispatch},() => events.push(job.active));
  return {job,openDispatch,close,events};
}
const summary = () => ({kind:'summarize' as const,routeId,text:'abc',requestId:randomUUID()});

it('rejects invalid payloads and periods before opening the provider', async () => {
  const {job,openDispatch,events} = setup('process.exit(1)');
  for (const change of [{text:' '},{text:'a\0b'},{text:'界'.repeat(5500)},{text:'\udfff'},
    {routeId:'loopback'},{requestId:'invalid'},{kind:'json' as const}]) {
    await expect(job.run({...summary(),...change})).rejects.toThrow('Invalid dispatch');
  }
  await expect(job.review('../other',true)).rejects.toThrow('Invalid review');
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
    if (process.env.PROVIDER_SECRET || data.key !== "lease" ||
        data.endpoint !== "http://127.0.0.1:1/" || process.argv.length > 1) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{
      id:"4".repeat(32),kind:"summarize",state:"review",createdAt:123,key:data.key
    }}));
  `);
  const input = {...summary(),key:'spoof',endpoint:'https://example.invalid/'};
  expect(await job.run(input)).not.toHaveProperty('key');
  expect(close).toHaveBeenCalledOnce();
  expect(events).toEqual([1,0]);
});
