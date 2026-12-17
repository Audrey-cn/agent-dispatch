import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatchServer } from "../src/index.js";
import { BridgeStore } from "../src/router/store.js";
import * as discovery from "../src/router/models-discovery.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0)) await release();
  vi.restoreAllMocks();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-net-"));
  const issue={upstreamId:"google",keyIndex:0,keyMasked:"****",status:"invalid",statusCode:403,markedAt:new Date().toISOString()};
  writeFileSync(join(dataDir,"key-alerts.json"),JSON.stringify({version:1,alerts:[issue]}));
  new BridgeStore({dataDir}).setUpstreams({ version: 1, upstreams: ["mi", "google"].map(id => ({
    id, name: "Provider " + id, protocol: "openai", enabled: true, apiKey: "fixture-" + id,
    apiKeys: ["fixture-" + id, "spare-" + id], baseUrl: "https://" + id + ".invalid/v1?tenant=private-" + id,
    customHeaders: { "X-Tenant": "private-" + id },
  })) });
  const app = createDispatchServer({ sandbox: true, dataDir, port: 0, configPath: join(dataDir,"config"), ccSwitchLiveStatePath:join(dataDir,"cc") });
  cleanup.push(async () => { await app.stop(); rmSync(dataDir,{recursive:true,force:true}); });
  await app.start();
  const { store } = app;
  const admin = (path: string, body?: unknown) => fetch("http://127.0.0.1:" + app.port + "/admin/" + path, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer " + app.adminToken }, body: body ? JSON.stringify(body) : undefined,
  });
  const probe = vi.spyOn(discovery, "fetchUpstreamModels").mockImplementation(async input => ({
    ok:true, latencyMs:25, models:[], totalCount:0, filteredNoiseCount:0,
    networkAdvice:input.baseUrl.includes("google.invalid") ? {
      recommended:"direct",reason:"direct_faster",directOk:true,proxyOk:true,directMs:50,proxyMs:300,
    } : undefined,
  }));
  const set = (...changes: unknown[]) => admin("upstreams/network-mode",{changes});
  const current = () => store.getMaskedUpstreams().upstreams.map(u => ({id:u.id, revision:u.removeRevision, networkMode:"direct"}));
  return {dataDir, admin, store, set, current, probe};
}

it("binds recommendations and healthy rows to their own revision, persists one mode and never rescans", async () => {
  const {dataDir, store, admin, probe, set, current} = await setup();
  const before = store.getUpstreams().upstreams;
  const report = await (await admin("diagnostics/run",{deepProbe:false})).json();
  const row = (id:string) => report.items.find((item:{id:string}) => item.id === id);
  const [mi, google] = current();
  expect(row("net-ok-mi").network).toEqual({...mi, networkMode:"auto", name:"Provider mi"});
  expect(row("net-advice-google").network).toEqual({...google, networkMode:"auto", name:"Provider google"});
  expect(row("net-advice-google").action).toMatchObject({upstreamId:"google",networkMode:"direct"});
  expect(JSON.stringify(report)).not.toMatch(/fixture-|spare-|private-/);
  const response=await set(mi);
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(JSON.stringify(data)).not.toMatch(/fixture-|spare-|private-/);
  expect(data.upstreams[0].networkMode).toBe("direct");
  expect(new BridgeStore({dataDir}).getUpstreams().upstreams).toEqual([{...before[0],networkMode:"direct"},before[1]]);
  expect((await set(mi)).status).toBe(409);
  expect((await set(google)).status).toBe(200);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("does not overwrite an unrelated provider, and rejects all changes for a stale batch", async () => {
  const {store,current,set} = await setup();
  const [mi, google] = current();
  const updated=store.getUpstreams();
  updated.upstreams[1]!.apiKeys=["rotated","new-spare"];
  updated.upstreams[1]!.apiKey="rotated";
  store.setUpstreams(updated);
  expect((await set(mi,google)).status).toBe(409);
  expect(store.getUpstreams()).toEqual(updated);
  expect((await set(mi)).status).toBe(200);
  expect(store.getUpstream("google")).toEqual(updated.upstreams[1]);
  for (const changes of [[],[google,google],[{...google,networkMode:"unknown"}],[{...mi,revision:undefined}]]) {
    expect((await set(...changes)).status).toBe(400);
  }
});

it("keeps a persisted 403 alert and refuses a change to externally edited files", async () => {
  const {dataDir,store,current,set,admin} = await setup();
  const alerts = join(dataDir,"key-alerts.json");
  const [mi,google]=current();
  const [issue] = (await (await admin("status")).json()).keyAlerts;
  expect(issue).toMatchObject({upstreamId:"google",statusCode:403});
  expect((await set(mi)).status).toBe(200);
  expect(JSON.parse(readFileSync(alerts,"utf8")).alerts).toEqual([issue]);
  expect((await admin("upstreams")).ok).toBe(true);
  const path=join(dataDir,"upstreams.json");
  const raw=store.getUpstreams();
  raw.upstreams[0]!.name="external edit";
  writeFileSync(path,JSON.stringify(raw));
  expect((await set(google)).status).toBe(409);
  expect(JSON.parse(readFileSync(path,"utf8"))).toEqual(JSON.parse(JSON.stringify(raw)));
});
