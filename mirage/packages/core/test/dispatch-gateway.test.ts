import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, writeFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMirageServer, DEFAULT_SANITIZER_FLAGS, DISPATCH_LIMITS, type DispatchRoute, type PoolSyncPayload } from "../src/index.js";
import sharedLimits from "../../../../schemas/dispatch-limits.json" with { type: "json" };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const account = "fake-primary-account";
const prompt = "private task text";
const model = "provider/local-model";
const completion = (content: string) => JSON.stringify({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
});

async function setup(reply: (res: ServerResponse) => void = res => res.end(completion("ok")),
  beginStreamSample?: () => (hit: boolean) => void) {
  const dir = await mkdtemp(join(tmpdir(), "mirage-dispatch-"));
  const hits: { path?: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const mock = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    hits.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.setHeader("content-type", "application/json");
    reply(res);
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const address = mock.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  const mirage = createMirageServer({
    dataDir: dir, port: 0, sandbox: !beginStreamSample, beginStreamSample,
    configPath: join(dir, "config.json"), ccSwitchLiveStatePath: join(dir, "live.json"),
  });
  cleanups.push(async () => {
    await mirage.stop();
    mock.closeAllConnections();
    mock.close();
    await rm(dir, { recursive: true, force: true });
  });
  const provider = {
    id: "p", name: "Primary", protocol: "openai", networkMode: "direct", enabled: true,
    sanitizer: DEFAULT_SANITIZER_FLAGS, apiKey: account, baseUrl: "http://127.0.0.1:" + address.port,
  };
  const backup = { ...provider, id: "b", name: "Backup", apiKey: "fake-backup-account" };
  const slot = {
    slotId: "worker", displayName: "Worker", maxTokens: 8192, maxOutputTokens: 512, supportsImages: false,
    targets: [{ upstreamId: "p", model, maxOutputTokensCap: 128 }, { upstreamId: "b", model: "fallback" }],
  };
  mirage.store.setUpstreams({ version: 1, upstreams: [provider, backup] });
  mirage.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [slot] });
  await mirage.start();
  const route: DispatchRoute = mirage.dispatchRoutes()[0]!;
  const open = () => mirage.openDispatch(route.id);
  const report = () => mirage.usageBudget.report("day", mirage.store.getRoutes(), mirage.store.getUpstreams().upstreams);
  const base = "http://127.0.0.1:" + mirage.port;
  const stats = async () => (await fetch(base + "/admin/stats", { headers: { authorization: "Bearer " + mirage.adminToken } })).json();
  return { dir, hits, provider, backup, slot, mirage, route, open, report, base, stats };
}

const request = { model, messages: [{ role: "user", content: prompt }], max_tokens: 1024, stream: false };
function call(grant: { key: string; endpoint: string }, fields = {}, headers = {}) {
  return fetch(grant.endpoint, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + grant.key, ...headers },
    body: JSON.stringify({ ...request, ...fields }),
  });
}

it("pins the primary account, clamps the output and meters exactly one concurrent POST without saving grant data", async () => {
  const { dir, base, hits, route, open, report, mirage, stats } = await setup();
  expect(route).toEqual({ id: expect.stringMatching(/^[0-9a-f]{64}$/), poolId: expect.stringMatching(/^[0-9a-f]{64}$/),
    slot: "worker", displayName: "Worker", provider: "Primary", model });
  const grant = open();
  expect(grant.endpoint).toBe(base + "/v1/chat/completions");
  expect(grant.model).toBe(model);
  const responses = await Promise.all([call(grant), call(grant)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
  expect(await responses.find(r => r.ok)!.json()).toMatchObject({
    model, choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 20, completion_tokens: 12 },
  });
  expect((await call(grant)).status).toBe(401);
  expect(hits).toMatchObject([{ path: "/v1/chat/completions", headers: { authorization: "Bearer " + account },
    body: { model, messages: [{ role: "user", content: prompt }], max_tokens: 128, stream: false } }]);
  expect(JSON.stringify(hits)).not.toContain(grant.key);
  expect(report().rows).toMatchObject([{ calls: 1, measured: 1, slotId: "worker", model, upstreamId: "p", role: "primary" }]);
  expect(mirage.inspector.list()).toMatchObject([{ source: "dispatch", responseState: "answer", isStream: false }]);
  const totals = await stats();
  expect(totals).toMatchObject({
    requests: 1, success: 1, totalTokens: 32, dispatchRequests: 1, dispatchTokens: 32,
    models: [{ model, requests: 1, tokens: 32, outcomes: { answer: 1 } }],
    daily: [{ requests: 1, tokens: 32 }],
  });
  expect(totals.outcomes).toEqual({ answer: 1 });
  expect(totals.dispatchUnknownUsage).toBeUndefined();
  expect(totals.firstOutputSamples).toBeUndefined();
  for (const secret of [account, grant.key, prompt, route.id, grant.endpoint]) expect(JSON.stringify(totals)).not.toContain(secret);
  const inspector = JSON.stringify(mirage.inspector.list());
  expect(inspector).not.toContain(account);
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const persisted = await Promise.all(files.filter(f => f.isFile()).map(f => readFile(join(f.parentPath, f.name), "utf8")));
  for (const secret of [prompt, grant.key, route.id]) expect(inspector + persisted.join("")).not.toContain(secret);
});

it("keeps Dispatch out of research and ignores client-supplied source tags on the same endpoint", async () => {
  const finish = vi.fn();
  const begin = vi.fn(() => finish);
  const { open, mirage, stats, base } = await setup(undefined, begin);
  const task = open();
  expect((await call(task)).status).toBe(200);
  expect(begin).not.toHaveBeenCalled();
  const ordinary = { endpoint: task.endpoint, key: mirage.clientToken };
  expect((await call(ordinary, { model: "worker", source: "dispatch" }, { "x-source": "dispatch" })).status).toBe(200);
  expect(begin).toHaveBeenCalledOnce();
  expect(finish).not.toHaveBeenCalled();
  expect(mirage.inspector.list()[1]).not.toHaveProperty("source");
  for (const key of [open().key, mirage.clientToken]) {
    const denied = await fetch(base + "/admin/stats", { headers: { authorization: "Bearer " + key } });
    expect(denied.ok).toBe(false);
    expect(await denied.text()).not.toContain("dispatchRequests");
  }
  expect(await stats()).toMatchObject({ requests: 2, totalTokens: 64, dispatchRequests: 1, dispatchTokens: 32 });
});

it("distinguishes truncated text without measured tokens from completed answers", async () => {
  const { open, stats, mirage } = await setup(res => res.end(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "private partial output" }, finish_reason: "length" }],
  })));
  expect((await call(open())).status).toBe(200);
  expect(mirage.inspector.list()).toMatchObject([{ source: "dispatch", responseState: "incomplete" }]);
  const totals = await stats();
  expect(totals).toMatchObject({ requests: 1, dispatchRequests: 1, dispatchTokens: 0, dispatchUnknownUsage: 1 });
  expect(totals.outcomes).toEqual({ incomplete: 1 });
  expect(JSON.stringify(totals)).not.toContain("private partial output");
});

it("exposes only eligible primary base routes and never promotes a backup", async () => {
  const { mirage, provider, slot, backup } = await setup();
  mirage.store.setUpstreams({ version: 1, upstreams: [
    provider, backup, { ...provider, id: "paused", enabled: false }, { ...provider, id: "pool", apiKeys: [account, "other"] },
  ] });
  const variant = (id: string, upstreamId: string, name = model) =>
    ({ ...slot, slotId: id, targets: [{ upstreamId, model: name }, slot.targets[1]] });
  mirage.store.setRoutes({ version: 1, defaultSlotId: "worker", slots: [
    { ...slot, effortVariants: [{ effort: "high" }] }, { ...slot, slotId: "orch", kind: "orchestrator" },
    { ...slot, slotId: "group", synergy: { enabled: true } }, variant("missing", "unknown"),
    variant("paused", "paused"), variant("ambiguous", "pool"), variant("unicode", "p", "中文"),
    variant("unsafe", "p", account), variant("huge", "p", "m".repeat(257)),
  ] });
  expect(mirage.dispatchRoutes().map(r => r.slot)).toEqual(["worker"]);
  expect(() => mirage.openDispatch("worker")).toThrow();
});

it("revalidates revisions at open and consumption, including credential changes with identical names and URLs", async () => {
  const { mirage, provider, backup, slot, route, open, hits } = await setup();
  const grant = open();
  mirage.store.setUpstreams({ version: 1, upstreams: [{ ...provider, apiKey: "changed-account" }, backup] });
  expect(mirage.dispatchRoutes()[0]!.id).not.toBe(route.id);
  expect(open).toThrow();
  expect((await call(grant)).status).toBe(409);
  const current = mirage.openDispatch(mirage.dispatchRoutes()[0]!.id);
  mirage.store.setRoutes({ version: 1, defaultSlotId: "worker", slots: [{ ...slot, targets: [{ upstreamId: "p", model: "changed" }] }] });
  expect((await call(current)).status).toBe(409);
  expect(hits).toHaveLength(0);
});

it("does not authorize admin APIs, model discovery, other model calls, browser origins, overrides, tools or extra turns", async () => {
  const { open, base, hits } = await setup();
  for (const path of ["/admin/status", "/mcp", "/v1/models", "/v1/messages", "/v1/responses", "/v1/chat/completions?key=x"]) {
    const grant = open();
    const response = await fetch(base + path, { method: path.includes("models") || path.includes("status") ? "GET" : "POST",
      headers: { authorization: "Bearer " + grant.key } });
    expect(response.status).toBe(403);
    expect((await call(grant)).status).toBe(401);
  }
  for (const headers of [{ origin: "null" }, { origin: base }, { "x-upstream-url": base }, { "x-api-key": "x" }]) {
    expect((await call(open(), {}, headers)).status).toBe(403);
  }
  for (const fields of [{ model: "worker" }, { model: model + "@high" }, { stream: true }, { tools: [] }, { n: 2 },
    { max_tokens: 1025 }, { messages: [...request.messages, ...request.messages] },
    { messages: [{ role: "user", content: [{ type: "image_url" }] }] }]) {
    const grant = open();
    expect((await call(grant, fields)).status).toBe(400);
    expect((await call(grant)).status).toBe(401);
  }
  expect(hits).toHaveLength(0);
});

it("revokes unused and expired grants and aborts an in-flight call", async () => {
  let received!: () => void;
  const started = new Promise<void>(resolve => { received = resolve; });
  const { open, hits, stats } = await setup(() => received());
  const closed = open();
  closed.close();
  expect((await call(closed)).status).toBe(401);
  const expired = open();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 121_000);
  expect((await call(expired)).status).toBe(401);
  vi.restoreAllMocks();
  const active = open();
  const result = call(active);
  await started;
  active.close();
  expect((await result).status).toBe(499);
  expect(hits).toHaveLength(1);
  expect(await stats()).toMatchObject({
    requests: 1, errors: 1, dispatchRequests: 1, dispatchUnknownUsage: 1, outcomes: { cancelled: 1 },
  });
});

it("applies the current slot budget after grant issuance and does not charge a blocked call", async () => {
  const { open, hits, mirage, report } = await setup();
  const grant = open();
  mirage.usageBudget.update({ revision: report().revision, policy: {
    slots: [{ slotId: "worker", dailyLimit: 0, onLimit: "stop" }], prices: [{ upstreamId: "p", model, input: 1, output: 5 }],
  } });
  expect((await call(grant)).status).toBe(402);
  expect(hits).toHaveLength(0);
  expect(report().rows).toMatchObject([{ calls: 0, skipped: 1 }]);
});

it.each([400, 429, 503, 200])("never retries, falls back or echoes account data on upstream %i", async status => {
  const { open, hits, report, mirage, stats } = await setup(res => res.writeHead(status).end(status === 200 ?
    completion("echo " + account) : JSON.stringify({ error: { message: "use max_completion_tokens " + account } })));
  const grant = open();
  const response = await call(grant);
  expect(response.ok).toBe(false);
  const text = await response.text();
  expect(text).not.toContain(account);
  expect(text).not.toContain(grant.key);
  expect(JSON.stringify(mirage.inspector.list())).not.toContain(account);
  if (status === 429) {
    expect(mirage.dispatchRoutes()[0]?.blocked).toBe("unavailable");
    expect((await call(open())).status).toBe(429);
  }
  expect(hits).toHaveLength(1);
  expect(report().rows).toMatchObject([{ calls: 1, upstreamId: "p" }]);
  const totals = await stats();
  expect(totals).toMatchObject({ requests: 1, errors: 1, dispatchRequests: 1, outcomes: { failed: 1 } });
  // A blocked credential echo still consumed measured tokens at the provider.
  if (status === 200) expect(totals.dispatchTokens).toBe(32);
  else expect(totals.dispatchUnknownUsage).toBe(1);
});

it.each([
  ["anthropic", { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 2 } }],
  ["openai-responses", {
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  }],
  ["google-native", {
    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12, untrusted: account },
  }],
] as const)("allows one billed %s call and returns only normalized chat text and counts", async (protocol, data) => {
  const { hits, mirage, provider, report } = await setup(res => res.end(JSON.stringify(data)));
  mirage.store.setUpstreams({ version: 1, upstreams: [{ ...provider, protocol }] });
  const response = await call(mirage.openDispatch(mirage.dispatchRoutes()[0]!.id));
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 12 } });
  expect(JSON.stringify(result)).not.toContain(account);
  expect(JSON.stringify(mirage.inspector.list())).not.toContain(account);
  expect(hits).toHaveLength(1);
  expect(report().rows).toMatchObject([{ calls: 1, measured: 1 }]);
});

it("honors a provider timeout without trying the backup", async () => {
  const { hits, mirage, provider, backup } = await setup(() => {});
  mirage.store.setUpstreams({ version: 1, upstreams: [{ ...provider, ttfbTimeoutMs: 150 }, backup] });
  const response = await call(mirage.openDispatch(mirage.dispatchRoutes()[0]!.id));
  expect(response.status).toBe(504);
  expect(hits).toHaveLength(1);
  expect(mirage.inspector.list()[0]?.billing).toMatchObject([{ statusCode: 504 }]);
});

it("never attributes a late account failure to the replacement credential", async () => {
  let received!: (res: ServerResponse) => void;
  const pending = new Promise<ServerResponse>(resolve => { received = resolve; });
  const { mirage, base, open, provider, hits } = await setup(received);
  const active = call(open());
  const old = await pending;
  mirage.store.setUpstreams({ version: 1, upstreams: [{ ...provider, apiKey: "replacement-key" }] });
  old.writeHead(401).end("{}");
  expect((await active).status).toBe(401);
  expect(hits).toMatchObject([{ headers: { authorization: "Bearer " + account } }]);
  const status = await fetch(base + "/admin/status", { headers: { authorization: "Bearer " + mirage.adminToken } });
  expect(await status.json()).toMatchObject({ keyAlerts: [] });
});

function messages(grant: ReturnType<ReturnType<typeof createMirageServer>["openDispatch"]>, fields = {}, headers = {}) {
  return fetch(new URL("/v1/messages", grant.endpoint), {
    method: "POST", body: JSON.stringify({ ...request, ...fields }),
    headers: { "content-type": "application/json", "x-api-key": grant.key, "anthropic-version": "2023-06-01", ...headers },
  });
}

const verified = {
  model, choices: [{ message: { role: "assistant", content: "checked" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32, prompt_tokens_details: { cached_tokens: 6 } },
};

it("admits a single verified managed message, using the same meter, grant lifetime and budget", async () => {
  const { mirage, route, hits, report, stats } = await setup(res => res.end(JSON.stringify(verified)));
  const open = () => mirage.openDispatch(route.id, "claude");
  const grant = open();
  expect(grant.endpoint).toMatch(/\/v1\/chat\/completions$/);
  const result = await messages(grant);
  expect(result.status).toBe(200);
  const message = await result.json();
  expect(message).toMatchObject({
    model, type: "message", role: "assistant", content: [{type:"text",text:"checked"}], stop_reason: "end_turn",
    usage: {input_tokens:14, output_tokens:12, cache_read_input_tokens:6, cache_creation_input_tokens:0},
  });
  expect(JSON.stringify(message)).not.toContain(account);
  expect((await messages(grant)).status).toBe(401);
  expect(hits).toMatchObject([{path:"/v1/chat/completions",headers:{authorization:"Bearer " + account}}]);
  expect(JSON.stringify(hits)).not.toContain(grant.key);
  expect(await stats()).toMatchObject({requests:1,dispatchRequests:1,dispatchTokens:32,cachedTokens:6});
  expect(report().rows).toMatchObject([{calls:1,measured:1}]);
  const blocked = open();
  mirage.usageBudget.update({revision:report().revision,policy:{
    slots:[{slotId:"worker",dailyLimit:0,onLimit:"stop"}],prices:[{upstreamId:"p",model,input:1,output:3}],
  }});
  expect(mirage.dispatchRoutes()[0]?.blocked).toBe("budget");
  expect((await messages(blocked)).status).toBe(402);
  expect(hits).toHaveLength(1);
});

it("preserves independent cache creation and read counts for native Anthropic receipts", async () => {
  const usage = {input_tokens:11,cache_read_input_tokens:4,cache_creation_input_tokens:5,output_tokens:12};
  const { mirage, provider, stats } = await setup(res => res.end(JSON.stringify({
    model, stop_reason:"end_turn", content:[{type:"text",text:"checked"}], usage,
  })));
  mirage.store.setUpstreams({version:1,upstreams:[{...provider,protocol:"anthropic"}]});
  const result = await messages(mirage.openDispatch(mirage.dispatchRoutes()[0]!.id,"claude"));
  expect(await result.json()).toMatchObject({model,usage});
  expect(await stats()).toMatchObject({promptTokens:20,completionTokens:12,cachedTokens:4,dispatchTokens:32});
});

it("does not interchange grant protocols or allow extra Claude turns, tools or overrides", async () => {
  const { mirage, route, open, hits } = await setup();
  const claude = () => mirage.openDispatch(route.id,"claude");
  expect((await messages(open())).status).toBe(403);
  expect((await call(claude())).status).toBe(403);
  for (const fields of [{model:"alias"},{stream:true},{messages:[...request.messages,...request.messages]},
    {tools:[]},{system:"instructions"},{max_tokens:4096}]) {
    const grant = claude();
    expect((await messages(grant,fields)).status).toBe(400);
    expect((await messages(grant)).status).toBe(401);
  }
  for (const headers of [{authorization:"Bearer ignored"},{"anthropic-version":"wrong"},{"x-upstream-url":"ignored"},{origin:"null"}]) {
    expect((await messages(claude(),{},headers)).status).toBe(403);
  }
  expect(hits).toHaveLength(0);
});

it.each([
  ["missing usage",{usage:undefined}], ["partial usage",{usage:{prompt_tokens:20,total_tokens:32}}],
  ["wrong model",{model:"other"}], ["missing model",{model:undefined}],
  ["truncation",{choices:[{message:{role:"assistant",content:"partial"},finish_reason:"length"}]}],
] as const)("does not fabricate a successful Claude receipt for %s", async (_label, change) => {
  const { mirage, route, stats, hits } = await setup(res => res.end(JSON.stringify({...verified,...change})));
  const reply = await messages(mirage.openDispatch(route.id,"claude"));
  expect(reply.status).toBe(502);
  expect(await reply.json()).not.toHaveProperty("usage");
  expect(hits).toHaveLength(1);
  const totals = await stats();
  if ("usage" in change) expect(totals).toMatchObject({dispatchUnknownUsage:1,dispatchTokens:0});
  else expect(totals.dispatchTokens).toBe(32);
});

it("keeps private quality keys stable across restarts and key rotation, separating providers with identical names", async () => {
  const {mirage,route,provider,backup,slot,report} = await setup();
  const key = mirage.dispatchRouteKey(route.id);
  const second = await setup();
  expect(second.mirage.dispatchRouteKey(second.route.id)).toBe(key);
  expect(second.route.poolId).not.toBe(route.poolId);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  mirage.store.setUpstreams({version:1,upstreams:[{...provider,apiKey:"rotated"},{...backup,name:provider.name}]});
  mirage.store.setRoutes({version:1,defaultSlotId:"worker",slots:[slot,{...slot,slotId:"alias"},
    {...slot,slotId:"other",targets:[{upstreamId:"b",model}]}]});
  mirage.usageBudget.update({revision:report().revision,policy:{slots:[],prices:[{upstreamId:"p",model,input:1,output:3}]}});
  const [current,alias,other] = mirage.dispatchRoutes();
  expect(current).toMatchObject({inputPrice:1,outputPrice:3});
  expect(current!.poolId).toBe(alias!.poolId);
  expect(current!.poolId).not.toBe(other!.poolId);
  expect(mirage.dispatchRouteKey(current!.id)).toBe(key);
  expect(mirage.dispatchRouteKey(other!.id)).not.toBe(key);
  expect(JSON.stringify(mirage.dispatchRoutes())).not.toContain(key);
  mirage.usageBudget.setBalanceReader(id => id === "p" ? {
    remaining: 0, exhausted: true, checkedAt: new Date().toISOString(), unit: "USD",
  } : undefined);
  expect(mirage.dispatchRoutes().map(r => r.blocked)).toEqual(["exhausted","exhausted",undefined]);
  expect(report().rows).toEqual([]);
});

it("keeps ordinary access to providers that omit metadata required for Claude", async () => {
  const { mirage, route, open, hits } = await setup();
  for (let i = 0; i < 3; i++) {
    const grant = mirage.openDispatch(route.id, "claude");
    expect((await messages(grant)).status).toBe(502);
  }
  expect(mirage.dispatchRoutes()[0]?.blocked).toBeUndefined();
  expect((await call(open())).status).toBe(200);
  expect(hits).toHaveLength(4);
});

it("preserves a length stop when a reasoning model used all tokens before a visible answer",async()=>{
  const { open, mirage, stats, hits } = await setup(res=>res.end(JSON.stringify({
    ...verified, choices:[{message:{role:"assistant",content:null,reasoning_content:"private analysis"},finish_reason:"length"}],
  })));
  const reply = await call(open());
  expect(reply.status).toBe(200);
  const data = await reply.json();
  expect(data.choices[0]).toMatchObject({finish_reason:"length",message:{content:""}});
  expect(JSON.stringify(data)).not.toContain("private analysis");
  expect(mirage.inspector.list()[0]?.errorMessage).toBe("Dispatch output limit reached");
  expect(await stats()).toMatchObject({dispatchRequests:1,dispatchTokens:32});
  expect(hits).toHaveLength(1);
});

it("reports empty output distinctly without exposing the upstream response",async()=>{
  const { open, mirage, hits } = await setup(res=>res.end(completion(" ")));
  const reply = await call(open());
  expect(reply.status).toBe(502);
  expect(mirage.inspector.list()[0]?.errorMessage).toBe("Dispatch received no visible text");
  expect(hits).toHaveLength(1);
});

it("preserves the short-turn cap and uses only the selected service's thinking dialect",async()=>{
  const { buildOpenAIRequest } = await import("../src/adapters/openai.js");
  const { mirage, hits, slot } = await setup();
  const provider = mirage.store.getUpstream("p")!;
  const sample = (baseUrl: string) => buildOpenAIRequest("example-chat",
    {contents:[{role:"user",parts:[{text:prompt}]}]},false,{...provider,baseUrl},{disableThinking:true},[]);
  for (const url of ["https://token-plan-cn.xiaomimimo.com/v1","https://ark.cn-beijing.volces.com/api/v3"]) {
    expect(sample(url).thinking).toEqual({type:"disabled"});
  }
  expect(sample("https://token-plan-cn.xiaomimimo.com.example.org/v1").thinking).toBeUndefined();
  const id="qwen3-test";
  mirage.store.setRoutes({version:1,defaultSlotId:slot.slotId,slots:[{...slot,targets:[{upstreamId:"p",model:id}]}]});
  const lease = mirage.openDispatch(mirage.dispatchRoutes()[0]!.id);
  expect((await call(lease,{model:id})).status).toBe(200);
  expect(hits[0]?.body).toMatchObject({enable_thinking:false,max_tokens:512});
  expect(hits[0]?.body).not.toHaveProperty("thinking");
});

it("retains a personal binding across restarts but stops on pause, pin or account changes", async () => {
  const { mirage, dir, base, hits, provider, backup, route } = await setup();
  const token = "mdp_" + "1".repeat(64);
  const endpoint = base + "/v1/chat/completions";
  const grant = { key:token, endpoint };
  const root = join(dir, "dispatch-project");
  await mkdir(root);
  const manifest = { generation: "a".repeat(32) };
  const pin = createHash("sha256").update(JSON.stringify([await realpath(root),manifest])).digest("hex");
  const routeKey = mirage.dispatchPersonalKey(route.id, token);
  await writeFile(join(root, "agent.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "dispatch-personal-key.json"),
    JSON.stringify({pin, token, model, endpoint, routeKey}), { mode:0o600 });
  expect((await call(grant)).status).toBe(200);
  const restart = createMirageServer({dataDir:dir, port:0, sandbox:true, configPath: join(dir,"config.json")});
  // The second process only reads the same files. It has a fresh in-memory route ID.
  const current = restart.dispatchRoutes()[0]!;
  expect(current.id).not.toBe(route.id);
  expect(restart.dispatchPersonalKey(current.id, token)).toBe(routeKey);
  await restart.stop();
  expect((await call({...grant,key:token.slice(0,-1) + "2"})).status).toBe(403);
  expect((await call({...grant,endpoint:base+"/v1/models"})).status).toBe(403);
  expect((await call(grant,{model:"other"})).status).toBe(400);
  expect((await call(grant,{stream:true})).status).toBe(400);
  expect((await call(grant,{messages:[{role:"user",content:token}]})).status).toBe(400);
  for (const api of [false,true]) {
    await writeFile(join(dir, "dispatch-access.json"),JSON.stringify({version:1,enabled:true,api,agents:true}));
    expect((await call(grant)).status).toBe(api ? 200 : 403);
  }
  mirage.store.setUpstreams({version:1,upstreams:[{...provider,apiKey:"rotated"},backup]});
  expect((await call(grant)).status).toBe(403);
  mirage.store.setUpstreams({version:1,upstreams:[provider,backup]});
  expect((await call(grant)).status).toBe(200);
  await writeFile(join(root, "agent.json"), "{}");
  expect((await call(grant)).status).toBe(403);
  expect(hits).toHaveLength(3);
  for (const hit of hits) expect(hit.headers.authorization).toBe("Bearer " + account);
});

it("builds an independent v2 dispatch pool catalog directly from upstreams with zero slots and routes API, Claude CLI and Codex CLI", async () => {
  const { mirage, dir, base, hits, provider } = await setup(res => {
    const reqModel = (hits.at(-1)?.body as { model?: string } | undefined)?.model ?? "pool-pro";
    res.end(JSON.stringify({
      model: reqModel,
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
    }));
  });
  // Remove ALL Model Orchestration slots to prove Agent Dispatch is completely decoupled from routes.json!
  mirage.store.setUpstreams({
    version: 1,
    upstreams: [{ ...provider, enabledModels: ["pool-fast", "pool-pro"] }],
  });
  mirage.store.setRoutes({ version: 1, defaultSlotId: "", slots: [] });
  expect(mirage.dispatchRoutes()).toEqual([]);

  const catalog = mirage.dispatchPoolCatalog();
  expect(catalog.map(c => `${c.upstreamId}:${c.model}`)).toEqual(["p:pool-fast", "p:pool-pro"]);

  const endpoint = base + "/v1/chat/completions";
  const root = join(dir, "dispatch-project");
  await mkdir(root);
  const manifest = { generation: "b".repeat(32) };
  const pin = createHash("sha256").update(JSON.stringify([await realpath(root), manifest])).digest("hex");
  await writeFile(join(root, "agent.json"), JSON.stringify(manifest));

  const apiToken = "mdp_" + "a".repeat(64);
  const claudeToken = "mdp_" + "c".repeat(64);
  const codexToken = "mdp_" + "d".repeat(64);
  await writeFile(
    join(dir, "dispatch-personal-key.json"),
    JSON.stringify({
      version: 2,
      pin,
      endpoint,
      routes: [
        {
          id: "mirage-pool-01", kind: "api", upstreamId: "p", provider: "Primary", model: "pool-fast",
          token: apiToken, routeKey: mirage.dispatchPoolRouteKey("p", "pool-fast", apiToken), keyEnv: "MIRAGE_DISPATCH_POOL_KEY_01",
        },
        {
          id: "mirage-pool-02", kind: "cli", client: "claude", upstreamId: "p", provider: "Claude Code", model: "pool-pro",
          token: claudeToken, routeKey: mirage.dispatchPoolRouteKey("p", "pool-pro", claudeToken), keyEnv: "MIRAGE_DISPATCH_POOL_KEY_02",
        },
        {
          id: "mirage-pool-03", kind: "cli", client: "codex", upstreamId: "p", provider: "Codex CLI", model: "pool-pro",
          token: codexToken, routeKey: mirage.dispatchPoolRouteKey("p", "pool-pro", codexToken), keyEnv: "MIRAGE_DISPATCH_POOL_KEY_03",
        },
      ],
    }),
    { mode: 0o600 },
  );

  // 1. API route via /v1/chat/completions
  const apiRes = await call({ key: apiToken, endpoint }, { model: "pool-fast" });
  expect(apiRes.status).toBe(200);
  expect((await apiRes.json()).choices[0].message.content).toBe("ok");

  // 2. Claude CLI route via /v1/messages
  const claudeRes = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": claudeToken, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "pool-pro", max_tokens: 128, messages: [{ role: "user", content: prompt }] }),
  });
  expect(claudeRes.status).toBe(200);
  const claudeBody = await claudeRes.json();
  expect(claudeBody.content[0].text).toBe("ok");

  // 3. Codex CLI route via /v1/responses (both non-streaming JSON and streaming SSE required by codex exec)
  const codexRes = await fetch(base + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + codexToken },
    body: JSON.stringify({ model: "pool-pro", input: prompt, stream: false }),
  });
  expect(codexRes.status).toBe(200);
  const codexBody = await codexRes.json();
  expect(JSON.stringify(codexBody)).toContain("ok");

  const codexSseRes = await fetch(base + "/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: "Bearer " + codexToken,
    },
    body: JSON.stringify({ model: "pool-pro", input: prompt, stream: true }),
  });
  expect(codexSseRes.status).toBe(200);
  expect(codexSseRes.headers.get("content-type")).toContain("text/event-stream");
  const codexSseText = await codexSseRes.text();
  expect(codexSseText).toContain("event: response.output_text.delta");
  expect(codexSseText).toContain("event: response.completed");
  expect(codexSseText).toContain('"text":"ok"');

  // Codex rejects mismatched model names
  const codexWrongModel = await fetch(base + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + codexToken },
    body: JSON.stringify({ model: "other-model", input: prompt, stream: true }),
  });
  expect(codexWrongModel.status).toBe(400);

  // 4. Global kill switch & scope switches immediately reject requests
  await writeFile(join(dir, "dispatch-access.json"), JSON.stringify({ version: 1, enabled: false, api: true, agents: true }));
  expect((await call({ key: apiToken, endpoint }, { model: "pool-fast" })).status).toBe(403);
  await writeFile(join(dir, "dispatch-access.json"), JSON.stringify({ version: 1, enabled: true, api: true, agents: false }));
  const blockedCli = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": claudeToken, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "pool-pro", max_tokens: 64, messages: [{ role: "user", content: prompt }] }),
  });
  expect(blockedCli.status).toBe(403);
  expect((await call({ key: apiToken, endpoint }, { model: "pool-fast" })).status).toBe(200);

  // 5. Pool API route supports bounded multimodal vision turns and rejects malformed image URLs
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0kQAAAAASUVORK5CYII=";
  const visionRes = await call(
    { key: apiToken, endpoint },
    {
      model: "pool-fast",
      messages: [
        { role: "system", content: "Inspect visible evidence only." },
        {
          role: "user",
          content: [
            { type: "text", text: '{"question":"what color?","region":null}' },
            { type: "image_url", image_url: { url: "data:image/png;base64," + tinyPng } },
          ],
        },
      ],
    },
  );
  expect(visionRes.status).toBe(200);
  const badVision = await call(
    { key: apiToken, endpoint },
    {
      model: "pool-fast",
      messages: [
        { role: "system", content: "Inspect visible evidence only." },
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
      ],
    },
  );
  expect(badVision.status).toBe(400);
  const visionHit = hits.at(-1)?.body as { messages?: Array<{ role: string; content: unknown }> } | undefined;
  expect(visionHit?.messages?.[0]).toEqual({ role: "system", content: "Inspect visible evidence only." });
  expect(Array.isArray(visionHit?.messages?.[1]?.content)).toBe(true);
  expect(mirage.inspector.list().at(-1)).toMatchObject({ hasImages: true, imageCount: 1 });

  expect(hits).toHaveLength(6);
  for (const hit of hits) expect(hit.headers.authorization).toBe("Bearer " + account);

  // 6. Usage-budget blocks surface in the catalog and reject pool requests before any wire call.
  mirage.usageBudget.setBalanceReader(id => id === "p" ? {
    remaining: 0, exhausted: true, checkedAt: new Date().toISOString(), unit: "USD",
  } : undefined);
  expect(mirage.dispatchPoolCatalog().map(item => item.blocked)).toEqual(["exhausted", "exhausted"]);
  expect((await call({ key: apiToken, endpoint }, { model: "pool-fast" })).status).toBe(402);
  expect(hits).toHaveLength(6);
});

it("keeps the shared dispatch limits and pool sync payload contract in sync with Python", () => {
  expect(DISPATCH_LIMITS).toEqual(sharedLimits);
  expect(sharedLimits.gateway.poolCompletionTimeoutMs).toBeLessThan(
    sharedLimits.poolSync.workerRouteTimeoutSeconds * 1000,
  );
  const golden: PoolSyncPayload = {
    endpoint: "http://127.0.0.1:18765/v1/chat/completions",
    capabilities: ["extract", "review", "summarize"],
    limit: 150,
    adaptive: true,
    routes: [
      {
        kind: "api",
        upstreamId: "provider-a",
        provider: "Provider A",
        model: "demo/model-fast",
        token: "mdp_" + "a".repeat(64),
        routeKey: "1".repeat(64),
      },
    ],
  };
  expect(golden.routes).toHaveLength(1);
  expect(golden.routes[0]?.kind).toBe("api");
  expect(golden.limit).toBeLessThanOrEqual(10000);
});
