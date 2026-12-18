import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS, type ModelSlot } from "../src/index.js";
import { UsageBudgetStore } from "../src/inspector/usage-budget.js";
import type { BudgetPolicy, UsageBudgetReport } from "../src/inspector/usage-budget-types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const price = (upstreamId: string) => ({ upstreamId, model: "same", input: 2, output: 5, cached: 1 });
const standard = { slotId: "chat", onLimit: "stop" as const };
const target = (upstreamId: string) => ({ upstreamId, model: "same" });
const requestBody = { model: "chat", messages: [{ role: "user", content: "hello" }], max_tokens: 30 };

async function fixture(options: Partial<ModelSlot> = {}, keys: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-meter-"));
  const hits: string[] = [];
  const responses = new Map<string, number>();
  const gates = new Map<string, Promise<void>>();
  const mock = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    const account = String(req.headers.authorization).replace("Bearer mock-", "");
    hits.push(account);
    await gates.get(account);
    res.setHeader("Content-Type", "application/json");
    const status = responses.get(account) ?? 200;
    if (status >= 400) {
      res.writeHead(status, { "retry-after": "60" }).end(JSON.stringify({ error: "unavailable" }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: status === 204 ? undefined : {
        prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30 },
      },
    }));
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const addr = mock.address();
  if (!addr || typeof addr === "string") throw Error("No mock");
  const dispatch = createDispatchServer({ sandbox: true, port: 0, dataDir: root, maxTransientRetries: 0,
    configPath: join(root, "config.json"), ccSwitchLiveStatePath: join(root, "live.json") });
  cleanups.push(async () => {
    await dispatch.stop();
    mock.close();
    await rm(root, { recursive: true, force: true });
  });
  const upstreams = ["standard", "expensive", "vision", "other"].map(id => ({
    id, name: id, apiKey: "mock-" + id, protocol: "openai", enabled: true, networkMode: "direct",
    ...(id === "standard" && keys.length ? { apiKeys: [id, ...keys].map(k => "mock-" + k) } : {}),
    baseUrl: "http://127.0.0.1:" + addr.port, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  }));
  dispatch.store.setUpstreams({ version: 1, upstreams });
  const routes = { version: 1, defaultSlotId: "chat", slots: [{
    slotId: "chat", displayName: "Chat", maxTokens: 65536, maxOutputTokens: 256, supportsImages: true,
    targets: [target("standard"), target("expensive")], ...options,
  }] };
  dispatch.store.setRoutes(routes);
  await dispatch.start();
  const url = "http://127.0.0.1:" + dispatch.port;
  const headers = { authorization: "Bearer " + dispatch.adminToken, "content-type": "application/json" };
  const report = async () => await (await fetch(url + "/admin/usage-budget", { headers })).json() as UsageBudgetReport;
  const update = async (policy: BudgetPolicy, revision?: string) => fetch(url + "/admin/usage-budget", {
    method: "PUT", headers, body: JSON.stringify({ policy, revision: revision ?? (await report()).revision }),
  });
  const invoke = async (body: unknown = requestBody) => fetch(url + "/v1/chat/completions", {
    method: "POST", headers: { ...headers, authorization: "Bearer " + dispatch.clientToken },
    body: JSON.stringify(body),
  });
  const calls = () => dispatch.inspector.list().at(-1)?.billing;
  return { root, hits, gates, responses, report, update, invoke, calls, dispatch, url, headers, routes };
}

it("keeps an unauthorized paid backup off the wire even after exhausting the primary", async () => {
  const { hits, responses, update, invoke, calls, report, dispatch } = await fixture();
  responses.set("standard", 429);
  const prices = [price("standard"), price("expensive")];
  expect((await update({ prices, slots: [{ ...standard, allowedBackups: [] }] })).status).toBe(200);
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
  expect(calls()).toMatchObject([{ statusCode: 429, role: "primary" }, { skipped: "pool", role: "backup" }]);
  expect((await report()).rows.find(r => r.upstreamId === "expensive")).toMatchObject({ skipped: 1, calls: 0 });
  await update({ prices, slots: [{ ...standard, allowedBackups: ["expensive"] }] });
  expect((await invoke()).status).toBe(200);
  expect(hits).toEqual(["standard", "expensive"]);
  expect(calls()).toMatchObject([{ role: "backup", backup: true, estimatedUsd: 0.00027 }]);
  dispatch.usageBudget.setBalanceReader(id => id === "expensive" ? {
    remaining: 0, exhausted: true, checkedAt: new Date().toISOString(), unit: "USD",
  } : undefined);
  expect((await invoke()).status).toBe(402);
  expect(calls()?.at(-1)?.skipped).toBe("exhausted");
  expect(hits).toEqual(["standard", "expensive"]);
});

it("preserves backup restrictions when the primary was disabled before resolution", async () => {
  const { hits, invoke, update, dispatch, calls } = await fixture();
  const accounts = dispatch.store.getUpstreams();
  accounts.upstreams[0]!.enabled = false;
  dispatch.store.setUpstreams(accounts);
  await update({ slots: [{ ...standard, allowedBackups: [] }], prices: [] });
  expect((await invoke()).status).toBe(402);
  expect(calls()?.[0]?.skipped).toBe("pool");
  expect(hits).toEqual([]);
});

it("requires explicit backup authorization after a plan returns HTTP 402", async () => {
  const { hits, responses, invoke, update, calls } = await fixture();
  responses.set("standard", 402);
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
  expect(calls()?.at(-1)?.skipped).toBe("pool");
  await update({ slots: [{ ...standard, allowedBackups: ["expensive"] }], prices: [] });
  expect((await invoke()).status).toBe(200);
  expect(hits).toEqual(["standard", "standard", "expensive"]);
});

it("does not let concurrent requests reserve the same remaining budget", async () => {
  const { dispatch, update, report } = await fixture();
  const target = { upstream: dispatch.store.getUpstream("standard")!, model: "same" };
  await update({ prices: [price("standard")], slots: [{ ...standard, dailyLimit: .0003 }] });
  const meter = dispatch.usageBudget.meter("chat", 256, []);
  const settle = meter(target, {}, 32);
  expect((await report()).today[0]?.pending).toBeGreaterThan(0);
  expect(() => meter(target, {}, 32)).toThrow(/Daily cost limit/);
  settle(503);
  const retry = meter(target, {}, 32);
  const usage = { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 };
  retry(200, usage);
  retry(200, usage);
  expect((await report()).today[0]).toMatchObject({ pending: 0, spent: .00015 });
});

it("keeps the slot primary billable as primary when a synergy auxiliary target is prepended", async () => {
  const { hits, responses, update, invoke, calls } = await fixture({
    synergy: { enabled: true, auxiliaryRoles: [{ id: "design", kind: "frontend", target: target("other") }] },
  });
  responses.set("other", 503);
  await update({
    prices: [price("standard"), price("expensive"), price("other")],
    slots: [{ ...standard, allowedBackups: [] }],
  });
  const response = await invoke({ model: "chat", messages: [{ role: "user", content: "Fix the CSS layout" }] });
  expect(response.status).toBe(200);
  expect(hits).toEqual(["other", "standard"]);
  expect(calls()).toMatchObject([
    { role: "frontend:design", statusCode: 503 },
    { role: "primary", backup: false, estimatedUsd: 0.00027 },
  ]);
});

it("separates a vision relay, primary 429 and paid fallback using the same model ID", async () => {
  const { hits, responses, update, invoke, calls, report, root, dispatch } = await fixture({
    synergy: { enabled: true, auxiliaryRoles: [{ id: "eyes", kind: "vision", target: target("vision"), visionMode: "relay" }] },
  });
  responses.set("standard", 429);
  await update({ prices: [price("vision"), { ...price("expensive"), output: 10 }], slots: [] });
  const response = await invoke({ model: "chat", messages: [{ role: "user", content: [
    { type: "text", text: "Identify this shape" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAEC" } },
  ] }] });
  expect(response.status).toBe(200);
  expect(hits).toEqual(["vision", "standard", "expensive"]);
  expect(calls()).toMatchObject([
    { role: "vision:eyes", estimatedUsd: 0.00027 },
    { role: "primary", statusCode: 429 },
    { role: "backup", estimatedUsd: 0.00037 },
  ]);
  const summary = await report();
  expect(summary.rows).toHaveLength(3);
  expect(summary.today[0]?.spent).toBeCloseTo(0.00064);
  expect(summary.rows.find(r => r.upstreamId === "standard")?.estimatedUsd).toBeUndefined();
  expect(new UsageBudgetStore(root).report("day", dispatch.store.getRoutes(), dispatch.store.getUpstreams().upstreams)).toEqual(summary);
  expect(await readFile(join(root, "usage-budget.json"), "utf8")).not.toMatch(/mock-standard|mock-vision|AAEC|Identify this shape/);
});

it("separates rotated keys, keeps aliases stable and distinguishes missing prices from explicit zero", async () => {
  const { responses, hits, invoke, update, report, calls } = await fixture({}, ["second"]);
  responses.set("standard", 401);
  expect((await invoke()).status).toBe(200);
  const first = await report();
  expect(hits).toEqual(["standard", "second"]);
  expect(new Set(first.rows.map(r => r.keyAlias)).size).toBe(2);
  expect(first.rows.every(r => r.estimatedUsd === undefined)).toBe(true);
  expect(first.today[0]?.unknown).toBe(true);
  await update({ prices: [{ ...price("standard"), input: 0, output: 0, cached: 0 }], slots: [] });
  expect((await invoke()).status).toBe(200);
  expect(calls()?.[0]?.estimatedUsd).toBe(0);
  expect((await report()).rows).toHaveLength(2);
  expect(JSON.stringify(first)).not.toContain("mock-");
});

it("checks projected spend, enforces daily limits, and prevents stale policy writes", async () => {
  const { report, hits, invoke, update, calls } = await fixture({ targets: [target("standard")] });
  const revision = (await report()).revision;
  const policy = { prices: [price("standard")], slots: [{ ...standard, dailyLimit: 0.0003 }] };
  expect((await update(policy, revision)).status).toBe(200);
  expect((await update({ slots: [], prices: [] }, revision)).status).toBe(409);
  expect((await invoke()).status).toBe(200);
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
  expect(calls()?.[0]?.skipped).toBe("limit");
  expect((await update({ slots: [{ ...standard, dailyLimit: -1 }], prices: [] })).status).toBe(400);
  expect((await report()).policy).toEqual(policy);
});

it("allows the primary under backups-only policy and denies an unpriced fallback", async () => {
  const { hits, responses, invoke, update, calls } = await fixture();
  responses.set("standard", 503);
  await update({ slots: [{ ...standard, onLimit: "no-backups", dailyLimit: 1 }], prices: [] });
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
  expect(calls()?.at(-1)?.skipped).toBe("unpriced");
});

it("does not invent charges for missing usage or preflight counts, and resets stats independently of policy", async () => {
  const { hits, responses, invoke, update, report, calls, url, headers } = await fixture({ targets: [target("standard")] });
  responses.set("standard", 204);
  const policy = { prices: [price("standard")], slots: [{ ...standard, dailyLimit: 1 }] };
  await update(policy);
  const count = await fetch(url + "/v1/messages/count_tokens", { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": (await (await fetch(url + "/admin/client-key", { headers })).json() as { key:string }).key },
    body: JSON.stringify(requestBody) });
  expect(count.status).toBe(200);
  expect((await report()).rows).toHaveLength(0);
  expect((await invoke()).status).toBe(200);
  expect(calls()?.[0]?.estimatedUsd).toBeUndefined();
  expect((await invoke()).status).toBe(402);
  expect(calls()?.[0]?.skipped).toBe("unknown-usage");
  expect(hits).toEqual(["standard"]);
  await fetch(url + "/admin/inspector?resetStats=1", { headers, method: "DELETE" });
  const saved = await report();
  expect(saved.rows).toHaveLength(0);
  expect(saved.policy).toEqual(policy);
});

it("declines an unpriced vision fallback before any network call and does not spend the primary budget", async () => {
  const { hits, invoke, update, calls, dispatch } = await fixture({ supportsImages: false, visionFallback: target("vision") });
  await update({ prices: [price("standard")], slots: [{ ...standard, dailyLimit: 1 }] });
  const response = await invoke({ model: "chat", messages: [{ role: "user", content: [
    { type: "image_url", image_url: { url: "data:image/png;base64,AAEC" } },
  ] }] });
  expect(response.status).toBe(402);
  expect(hits).toEqual([]);
  expect(calls()).toMatchObject([{ role: "vision:fallback", skipped: "unpriced" }]);
  const audits = dispatch.inspector.list().at(-1)?.sanitizations;
  expect(audits?.some(a => a.rule === "image_delivery")).toBe(false);
  expect(audits?.some(a => a.rule === "vision_relay_failed")).toBe(true);
});

const globalBackup = { upstreamId: "other", model: "rescue" };
async function withDefault(options: Partial<ModelSlot> = {}) {
  const f = await fixture({ targets:[target("standard")], ...options });
  f.dispatch.store.setRoutes({...f.routes, fallbacks:{failure:globalBackup}});
  return f;
}

it.each([429, 503])("uses one global backup on explicit HTTP %i and records both calls", async status => {
  const {dispatch,hits,invoke,responses,calls} = await withDefault();
  responses.set("standard",status);
  expect((await invoke()).status).toBe(200);
  expect(hits).toEqual(["standard","other"]);
  expect(calls()).toMatchObject([{role:"primary",statusCode:status},{role:"backup",backup:true,statusCode:200}]);
  const record=dispatch.inspector.list().at(-1);
  expect(record?.failoverAttempts).toMatchObject([{upstreamId:"standard",statusCode:status}]);
  expect(record?.sanitizations.some(a=>a.rule==="global_failover")).toBe(true);
  expect(dispatch.store.getRoutes().slots[0]!.targets).toHaveLength(1);
});
it.each([401,402,403,408,422,504])("does not replay HTTP %i to a global backup",async status=>{
  const {hits,invoke,responses}=await withDefault();
  responses.set("standard",status);
  expect((await invoke()).ok).toBe(false);
  expect(hits).toEqual(["standard"]);
});
it.each(["off", "opt-out", "credential", "retarget"] as const)(
  "rechecks global backup approval before sending the conversation after a concurrent change (%s)", async change => {
    const { dispatch, hits, gates, invoke, responses, calls } = await withDefault();
    const gate = Promise.withResolvers<void>();
    gates.set("standard", gate.promise);
    responses.set("standard", 503);
    const pending = invoke();
    try {
      await expect.poll(() => hits.length).toBe(1);
      const routes = dispatch.store.getRoutes();
      if (change === "credential") {
        const providers = dispatch.store.getUpstreams();
        providers.upstreams.find(p => p.id === "other")!.apiKey = "mock-replaced";
        dispatch.store.setUpstreams(providers);
      } else {
        if (change === "off") delete routes.fallbacks;
        if (change === "opt-out") routes.slots[0]!.inheritFailure = false;
        if (change === "retarget") routes.fallbacks!.failure = { upstreamId: "expensive", model: "rescue2" };
        dispatch.store.setRoutes(routes);
      }
    } finally {
      gate.resolve();
    }
    expect((await pending).status).toBe(503);
    expect(hits).toEqual(["standard"]);
    expect(calls()).toMatchObject([{ role: "primary", statusCode: 503 }]);
    expect(dispatch.inspector.list().at(-1)?.sanitizations).toContainEqual(expect.objectContaining({ rule: "backup_unavailable" }));
  });
it("only sends a single rescue even on a second rejection, without masking a failing test",async()=>{
  const {hits,invoke,responses,headers,url}=await withDefault();
  responses.set("standard",503);
  responses.set("other",503);
  expect((await invoke()).ok).toBe(false);
  expect(hits).toEqual(["standard","other"]);
  await fetch(url+"/admin/probe",{method:"POST",headers,body:JSON.stringify({slotId:"chat"})});
  expect(hits).toEqual(["standard","other","standard"]);
});
it("applies explicit backup spending limits to global defaults",async()=>{
  const {hits,invoke,responses,calls,update}=await withDefault();
  responses.set("standard",429);
  await update({slots:[{ ...standard,allowedBackups:[] }],prices:[]});
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
  expect(calls()?.at(-1)).toMatchObject({upstreamId:"other",skipped:"pool"});
});
it.each([{inheritFailure:false},{kind:"orchestrator" as const},{synergy:{enabled:true}}])(
  "excludes opted-out slots and groups %j", async options=>{
    const {hits,invoke,responses}=await withDefault(options);
    responses.set("standard",503);
    expect((await invoke()).status).toBe(503);
    expect(hits).toEqual(["standard"]);
  });
it("prefers local failover and skips aliases of the same model and endpoint",async()=>{
  const {dispatch,routes,hits,invoke,responses}=await withDefault({targets:[target("standard"),target("expensive")]});
  responses.set("standard",503);
  expect((await invoke()).ok).toBe(true);
  expect(hits).toEqual(["standard","expensive"]);
  dispatch.store.setRoutes({...routes,slots:[{...routes.slots[0],targets:[target("standard")]}],fallbacks:{failure:target("other")}});
  expect((await invoke()).ok).toBe(false);
  expect(hits).toEqual(["standard","expensive","standard"]);
});
it("validates configured global routes before committing a new file or importing settings",async()=>{
  const {dispatch,routes}=await withDefault();
  const old=dispatch.store.getRoutes();
  for (const fallbacks of [{vision:target("missing")},{failure:{...globalBackup,model:""}},{typo:globalBackup},false]) {
    expect(()=>dispatch.store.setRoutes({...routes,fallbacks})).toThrow();
    expect(()=>dispatch.store.prepareBundle(undefined,{...routes,fallbacks},true)).toThrow();
  }
  expect(dispatch.store.getRoutes()).toEqual(old);
});

it.each(["remove", "credential", "retarget"])("rechecks the slot backup before a delayed rejection (%s)", async change => {
  const { dispatch, hits, gates, invoke, responses, calls } = await fixture();
  const gate = Promise.withResolvers<void>();
  gates.set("standard", gate.promise);
  responses.set("standard", 503);
  const pending = invoke();
  try {
    await expect.poll(() => hits.length).toBe(1);
    if (change === "credential") {
      const providers = dispatch.store.getUpstreams();
      providers.upstreams.find(p => p.id === "expensive")!.apiKey = "mock-replaced";
      dispatch.store.setUpstreams(providers);
    } else {
      const routes = dispatch.store.getRoutes();
      routes.slots[0]!.targets = change === "remove" ? [target("standard")] : [target("standard"), target("other")];
      dispatch.store.setRoutes(routes);
    }
  } finally { gate.resolve(); }
  expect((await pending).status).toBe(503);
  expect(hits).toEqual(["standard"]);
  expect(calls()).toMatchObject([{ role: "primary", statusCode: 503 }]);
  expect(dispatch.inspector.list().at(-1)?.sanitizations).toContainEqual(expect.objectContaining({ rule: "backup_unavailable" }));
});

it("reports an ambiguous unmeasured failure as unknown without starting a new charge against an enforced limit", async () => {
  const { hits, responses, report, invoke, update } = await fixture();
  await update({ prices:[price("standard"), price("expensive")], slots:[{...standard,dailyLimit:1}] });
  responses.set("standard", 504);
  expect((await invoke()).status).toBe(504);
  const summary = await report();
  expect(summary.rows).toMatchObject([{calls:1, failures:1, measured:0, unpricedFailures:1}]);
  expect(summary.today[0]?.unknown).toBe(true);
  expect((await invoke()).status).toBe(402);
  expect(hits).toEqual(["standard"]);
});
