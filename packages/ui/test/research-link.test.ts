import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acceptReport, offerReport, pullPeer } from "../../../apps/desktop/src/research-channel";
import { readPair, ResearchLink } from "../../../apps/desktop/src/research-link";
import { ResearchStore, WEEK, deliveryPolicy } from "../../../apps/desktop/src/research";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });

function setup(offset = 0) {
  const dir = mkdtempSync(join(tmpdir(), "mirage-link-"));
  const file = join(dir,"device.sqlite3");
  let now = (Math.floor(Date.now()/WEEK)-1)*WEEK + offset;
  cleanup.push(() => rmSync(dir, { recursive:true, force:true }));
  const open = (binding = "receiverA") => {
    const store = new ResearchStore(file, () => now, binding);
    cleanup.push(() => store.close());
    return store;
  };
  const store = open();
  store.choose(true);
  const sample = (n=20) => { for (let i=0; i<n; i++) store.begin()!(i%2===0); };
  return { dir, open, store, sample, advance: () => now+=WEEK };
}

const key = "3c".repeat(32);
async function transfer(store: ResearchStore, receive: (s:string)=>Promise<void>, clientKey = key) {
  const source = new PassThrough();
  const sink = new PassThrough();
  const server = offerReport({input:source,output:sink},key,store).finally(()=>sink.end());
  const client = acceptReport({input:sink,output:source},clientKey,receive,()=>true).finally(()=>source.end());
  return Promise.allSettled([server,client]);
}

it("keeps local participation separate and never transfers an earlier or partial week", () => {
  const {store, sample, advance} = setup(10);
  sample();
  advance();
  sample();
  advance();
  expect(store.handoff()).toBeUndefined();
  const prior = store.status().preview;
  store.chooseDelivery(true);
  expect(store.handoff()).toBeUndefined();
  expect(store.status().preview).toEqual(prior);
  sample();
  advance();
  expect(store.status().preview).toBeDefined();
  expect(store.handoff()).toBeUndefined();
  sample();
  advance();
  expect(store.status().preview).toBeUndefined();
  expect(store.handoff()).toBeDefined();
});

it("keeps a stable report across a lost ACK and a restart, then stops replaying", async () => {
  const {store,sample,open,advance,dir} = setup();
  store.chooseDelivery(true);
  sample();
  advance();
  const reports: string[] = [];
  const results = await transfer(store, async json => {reports.push(json);throw Error("Dropped receipt");});
  expect(results.map(x=>x.status)).toEqual(["rejected","rejected"]);
  expect(store.status().state).toBe("ready");
  expect(store.handoff("0".repeat(64))).toBeUndefined();
  expect(() => store.save(store.handoff()!.sha256,join(dir,"forbidden"))).toThrow();
  store.close();
  const reopened=open();
  const write = async (json:string) => {reports.push(json);};
  expect((await transfer(reopened,write)).every(r=>r.status==="fulfilled")).toBe(true);
  expect(reopened.status().state).toBe("exported");
  expect(reopened.deliveryGrant()?.sentAt).toBeGreaterThan(0);
  await transfer(reopened,write);
  expect(reports).toHaveLength(2);
  expect(reports[0]).toBe(reports[1]);
  expect(JSON.parse(reports[0]!)).toMatchObject({revision:2,policy_sha256:deliveryPolicy,size:"20-49",rate:"40-59%"});
});

it("rejects a different key before touching a report and binds consent to the pairing",async () => {
  const {store,sample,advance,open} = setup();
  store.chooseDelivery(true);
  sample();
  advance();
  let calls=0;
  const result=await transfer(store, async()=>{calls++;},"44".repeat(32));
  expect(result.every(x=>x.status==="rejected")).toBe(true);
  expect(calls).toBe(0);
  const other=open("receiverB");
  expect(other.deliveryGrant()).toBeUndefined();
  expect(store.handoff()).toBeUndefined();
  expect(store.status().preview).toBeDefined();
});

it("stops queued retries after withdrawal and does not revive them on new consent",async () => {
  const {store,sample,advance} = setup();
  store.chooseDelivery(true);
  sample();
  advance();
  const pending=store.handoff()!;
  store.chooseDelivery(false);
  expect(store.status().enabled).toBe(true);
  expect(store.status().preview).toBeUndefined();
  store.chooseDelivery(true);
  expect(store.handoff(pending.sha256)).toBeUndefined();
  expect(store.handoff()).toBeUndefined();
  store.choose(false);
  expect(store.deliveryGrant()).toBeUndefined();
  expect(()=>store.chooseDelivery(true)).toThrow();
  store.choose(true);
  expect(store.deliveryGrant()).toBeUndefined();
});

it("does not send or acknowledge below the reporting threshold or after rollover", async()=>{
  const {store,sample,advance} = setup();
  store.chooseDelivery(true);
  sample(19);advance();
  expect(store.handoff()).toBeUndefined();
  expect((await transfer(store,async()=>{throw Error("unexpected");})).every(x=>x.status==="fulfilled")).toBe(true);
  sample();advance();
  const pending=store.handoff()!;
  advance();
  expect(store.handoff(pending.sha256)).toBeUndefined();
  expect(store.deliveryGrant()?.sentAt).toBeUndefined();
});

it.skipIf(process.platform==="win32")("protects the pairing secret and stays off until a separate action",async()=>{
  const {dir,open} = setup();
  chmodSync(dir,0o700);
  const file=join(dir,"pair.json");
  const base={role:"receiver",receiver:"test",peer:"test",key};
  const write=(o:object)=>writeFileSync(file,JSON.stringify(o),{mode:0o600});
  write({...base,peer:"-invalid"});
  expect(readPair(dir)).toBeUndefined();
  write(base);
  chmodSync(file,0o644);
  expect(readPair(dir)).toBeUndefined();
  chmodSync(file,0o600);
  const pair=readPair(dir)!;
  const link=new ResearchLink(dir,open(pair.binding),pair);
  expect(link.status().delivery?.enabled).toBe(false);
  expect(JSON.stringify(link.status())).not.toContain(key);
  await expect(link.change("sync")).rejects.toThrow();
  link.close();
});

it.skipIf(process.platform==="win32")("only requests a handoff on a private, authorized Unix socket", async()=>{
  const {dir, store, sample, advance} = setup();
  store.chooseDelivery(true);
  sample();advance();
  const base = join(dir,"receiver");
  mkdirSync(base,{mode:0o700});
  const socketName = join(base,"collect.sock");
  const server = createServer(socket => {
    socket.on("error",()=>socket.destroy());
    void offerReport({input:socket,output:socket},key,store)
      .then(()=>socket.end()).catch(()=>socket.destroy());
  });
  server.listen(socketName);
  await once(server,"listening");
  try {
    const abort = new AbortController();
    const receive = async (s:string)=>{ expect(JSON.parse(s).revision).toBe(2); };
    chmodSync(socketName,0o644);
    await expect(pullPeer(dir,key,receive,abort.signal)).rejects.toThrow();
    chmodSync(socketName,0o600);
    await expect(pullPeer(dir,key,receive,AbortSignal.abort())).rejects.toThrow();
    expect(store.status().state).toBe("ready");
    await pullPeer(dir,key,receive,abort.signal);
    expect(store.status().state).toBe("exported");
  } finally {
    server.close();
  }
});
