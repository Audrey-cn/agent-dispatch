import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMirageServer, DEFAULT_SANITIZER_FLAGS, type DispatchRoute } from "../src/index.js";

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
  expect(route).toEqual({ id: expect.stringMatching(/^[0-9a-f]{64}$/), slot: "worker", provider: "Primary", model });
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
  if (status === 429) expect((await call(open())).status).toBe(429);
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
