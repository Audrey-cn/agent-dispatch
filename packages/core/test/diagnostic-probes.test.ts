import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as discovery from "../src/router/models-discovery.js";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from "../src/index.js";
import type { GlobalDiagnosticsReport } from "../src/inspector/diagnostics.js";
import type { UsageBudgetReport } from "../src/inspector/usage-budget-types.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0)) await release();
  vi.restoreAllMocks();
});

async function fixture(options: { error?: number; gate?: Promise<void>; listingStatus?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-diagnostics-"));
  const posts: Record<string, unknown>[] = [];
  let lists = 0;
  const mock = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      lists++;
      await options.gate;
      res.statusCode = options.listingStatus ?? 200;
      return res.end(JSON.stringify(res.statusCode === 200 ? { data: [{ id: "test" }], models: [{ name: "models/test" }] }
        : {error: "private-listing"}));
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    posts.push(body);
    if (options.error) {
      res.statusCode = options.error;
      return res.end(JSON.stringify({error: {message: "private-upstream-error: unsupported, use max_completion_tokens"}}));
    }
    if (req.url?.endsWith(":generateContent")) {
      return res.end(JSON.stringify({candidates: [{ content: { parts: [{text: "OK"}] }, finishReason: "STOP" }]}));
    }
    if (req.url?.endsWith("/messages")) {
      return res.end(JSON.stringify({content: [{type: "text", text: "OK"}], stop_reason: "end_turn"}));
    }
    if (body.model === "response") {
      return res.end(JSON.stringify({status: "completed", output: [{type: "message", content: [{type: "output_text", text: "OK"}]}]}));
    }
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", reasoning_content: "private-thought" }, finish_reason: "length" }],
      usage: {prompt_tokens: 5, completion_tokens: 8, total_tokens: 13},
    }));
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  const address = mock.address();
  if (!address || typeof address === "string") throw Error("Missing mock server");
  const dispatch = createDispatchServer({
    port: 0, sandbox: true, dataDir, configPath: join(dataDir, "agy.json"), ccSwitchLiveStatePath: join(dataDir, "cc"),
  });
  cleanup.push(async () => {
    await dispatch.stop();
    mock.closeAllConnections();
    await new Promise<void>(resolve => mock.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { store } = dispatch;
  const provider = {
    id: "active", name: "Test", protocol: "openai" as const, baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    apiKey: "private-main", apiKeys: ["private-main", "private-spare"], enabled: true, sanitizer: {...DEFAULT_SANITIZER_FLAGS},
  };
  store.setUpstreams({ version: 1, upstreams: [
    provider, { ...provider, id: "off", enabled: false }, { ...provider, id: "other", protocol: "openai-responses" },
  ] });
  const slot = {
    slotId: "chat", displayName: "Chat", maxTokens: 4096, maxOutputTokens: 1024, supportsImages: false,
    targets: [{ upstreamId: "active", model: "test" }, { upstreamId: "active", model: "backup" }],
  };
  store.setRoutes({ version: 1, defaultSlotId: "chat", slots: [
    slot, { ...slot, slotId: "alias", targets: [{ upstreamId: "active", model: "test@high" }] },
    { ...slot, slotId: "disabled", targets: [{ upstreamId: "off", model: "disabled" }, { upstreamId: "active", model: "backup" }] },
    { ...slot, slotId: "responses", targets: [{ upstreamId: "other", model: "response" }] },
  ] });
  await dispatch.start();
  const url = "http://127.0.0.1:" + dispatch.port + "/admin/";
  const headers = { authorization: "Bearer " + dispatch.adminToken, "content-type": "application/json" };
  const run = async (deepProbe?: unknown) => (await fetch(url + "diagnostics/run", {
    method: "POST", headers, body: JSON.stringify({ deepProbe }),
  })).json() as Promise<GlobalDiagnosticsReport>;
  const budget = async () => (await fetch(url + "usage-budget", {headers})).json() as Promise<UsageBudgetReport>;
  async function stopBudget() {
    const policy = { prices: [], slots: [{slotId: "chat", dailyLimit: 1, onLimit: "stop"}] };
    expect((await fetch(url + "usage-budget", {
      method: "PUT", headers, body: JSON.stringify({policy, revision: (await budget()).revision}),
    })).ok).toBe(true);
  }
  const alerts = async () => (await (await fetch(url + "status", {headers})).json()).keyAlerts;
  return {run, posts, budget, store, stopBudget, alerts, lists: () => lists};
}

it("uses real inference only for explicit true, with one bounded, metered POST per distinct enabled primary", async () => {
  const {run, posts, budget} = await fixture();
  await run();
  await run("true");
  expect(posts).toHaveLength(0);
  const report = await run(true);
  expect(posts).toHaveLength(2);
  expect(posts).toContainEqual(expect.objectContaining({model: "test", max_tokens: 8}));
  expect(posts).toContainEqual(expect.objectContaining({model: "response", max_output_tokens: 16}));
  expect(report.items.find(row => row.id === "deep-ok-chat")?.detailZh).toContain("未验证正文");
  expect(report.items.find(row => row.id === "deep-ok-alias")?.detailZh).toContain("复用");
  expect(report.items.find(row => row.id === "topo-disabled-primary-disabled")?.severity).toBe("warn");
  expect(JSON.stringify(report)).not.toContain("private-");
  const usage = await budget();
  expect(usage.rows).toHaveLength(2);
  expect(usage.rows.find(row => row.slotId === "chat")).toMatchObject({role: "probe:direct", calls: 1, input: 5, output: 8});
  expect(usage.rows.find(row => row.slotId === "responses")).toMatchObject({role: "probe:direct", calls: 1, measured: 0});
  await run(true);
  expect(posts).toHaveLength(4);
});

it.each([400, 401, 429, 503])("does not retry, rotate keys or fail over on HTTP %s", async error => {
  const {run, posts, budget, alerts} = await fixture({error});
  const report = await run(true);
  expect(posts).toHaveLength(2);
  expect(report.items.find(row => row.id === "deep-fail-chat")?.detailZh).toContain("HTTP " + error);
  expect(JSON.stringify(report)).not.toContain("private-");
  expect((await budget()).rows.map(row => row.failures)).toEqual([1, 1]);
  expect(await alerts()).toEqual([]);
});

it("caps Anthropic and Gemini probe payloads and honors stricter per-slot limits", async () => {
  const {run, posts, store} = await fixture();
  const catalog = store.getUpstreams();
  catalog.upstreams[0]!.protocol = "anthropic";
  catalog.upstreams[2]!.protocol = "google-native";
  store.setUpstreams(catalog);
  const routes = store.getRoutes();
  routes.slots[0]!.maxOutputTokens = 6;
  store.setRoutes(routes);
  const report = await run(true);
  expect(posts).toHaveLength(2);
  expect(posts).toContainEqual(expect.objectContaining({model: "test", max_tokens: 6}));
  expect(posts).toContainEqual(expect.objectContaining({generationConfig: {maxOutputTokens: 8}}));
  expect(report.items.filter(row => row.category === "deep_probe").every(row => row.severity === "ok")).toBe(true);
});

it("applies the usage policy before sending, without billing aliases separately", async () => {
  const {run, posts, budget, stopBudget} = await fixture();
  await stopBudget();
  const report = await run(true);
  expect(posts.map(p => p.model)).toEqual(["response"]);
  expect(report.items.find(row => row.id === "deep-warn-chat")?.detailZh).toContain("预算");
  expect((await budget()).rows.find(row => row.slotId === "chat")).toMatchObject({skipped: 1, calls: 0});
});

it("shares overlapping checks and exposes only a sanitized listing error", async () => {
  const gate = Promise.withResolvers<void>();
  const {run, posts, store, lists} = await fixture({gate: gate.promise, listingStatus: 403});
  const snapshots = vi.spyOn(store, "getRoutes");
  const first = run(true);
  await vi.waitFor(() => expect(lists()).toBe(2));
  const before = snapshots.mock.calls.length;
  const second = run(true);
  try {
    await vi.waitFor(() => expect(snapshots.mock.calls.length).toBeGreaterThan(before));
  } finally {
    gate.resolve();
  }
  const [a, b] = await Promise.all([first, second]);
  expect(a).toEqual(b);
  expect(posts).toHaveLength(2);
  expect(lists()).toBe(2);
  const issue = a.items.find(row => row.id === "net-fail-active");
  expect(issue?.detailZh).toContain("HTTP 403");
  expect(issue?.severity).toBe("warn");
  expect(JSON.stringify(a)).not.toContain("private-");
});

it("skips paid checks after routes change during discovery", async () => {
  const gate = Promise.withResolvers<void>();
  const {run, posts, store, lists} = await fixture({gate: gate.promise});
  const first = run(true);
  try {
    await vi.waitFor(() => expect(lists()).toBe(2));
    const routes = store.getRoutes();
    routes.slots[0]!.targets[0]!.model = "changed";
    store.setRoutes(routes);
  } finally {
    gate.resolve();
  }
  expect((await first).items.some(row => row.id === "deep-stale")).toBe(true);
  expect(posts).toHaveLength(0);
});

it("lets successful live inference overrule a failed network comparison", async () => {
  const {run, posts} = await fixture();
  vi.spyOn(discovery, "fetchUpstreamModels").mockResolvedValue({
    ok: false, latencyMs: 100, models: [], totalCount: 0, filteredNoiseCount: 0,
    networkAdvice: { recommended: "direct", directOk: true, proxyOk: false, reason: "proxy_unreachable" },
  });
  const report = await run(true);
  expect(posts).toHaveLength(2);
  expect(report.items.some(row => row.action?.kind === "apply_network_mode")).toBe(false);
  expect(report.items.find(row => row.id === "net-limited-active")?.titleZh).toContain("推理正常");
});

it("honors explicitly configured keyless loopback services during diagnostics", async () => {
  const {run, posts, store} = await fixture();
  const config = store.getUpstreams();
  const local = config.upstreams[0]!;
  local.apiKey = "";
  delete local.apiKeys;
  local.allowUnauthenticated = true;
  store.setUpstreams(config);
  const result = await run(true);
  expect(result.items.some(row => row.id === "missing-key-active")).toBe(false);
  expect(posts.map(body => body.model)).toContain("test");
});
