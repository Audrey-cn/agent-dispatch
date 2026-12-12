import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createMirageServer, DEFAULT_SANITIZER_FLAGS, type ModelSlot } from "../src/index.js";
import { ccSwitchImportUrl, CC_SWITCH_TARGETS } from "../src/config/cc-switch-link.js";
import { ClientKeyStore, type ClientKey } from "../src/config/client-keys.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

const slot: ModelSlot = {
  slotId: "studio", displayName: "Studio", maxTokens: 8192, maxOutputTokens: 1024,
  supportsImages: false, targets: [{ upstreamId: "local", model: "upstream" }],
};
const slots: ModelSlot[] = [
  slot,
  { ...slot, slotId: "polaris", displayName: "Polaris", effortVariants: [{ effort: "high" }, { effort: "max" }] },
];
const body = { messages: [{ role: "user", content: "Hello" }] };
const genai = { contents: [{ role: "user", parts: [{ text: "Hello" }] }] };

async function setup(upstreamStatus = 200) {
  const dataDir = mkdtempSync(join(tmpdir(), "mirage-clients-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const upstreamAuth: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    upstreamAuth.push(req.headers.authorization);
    req.resume();
    res.writeHead(upstreamStatus, { "content-type": "application/json" });
    if (upstreamStatus !== 200) { res.end(JSON.stringify({ error: "fixture failure" })); return; }
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const gateway = createMirageServer({
    port: 0, dataDir, configPath: join(dataDir, "config.json"),
    ccSwitchLiveStatePath: join(dataDir, "switch.json"), maxTransientRetries: 0,
  });
  cleanup.push(() => gateway.stop());
  gateway.store.setRoutes({ version: 1, slots, defaultSlotId: "studio" });
  gateway.store.setUpstreams({ version: 1, upstreams: [{
    id: "local", name: "Local", enabled: true, baseUrl: "http://127.0.0.1:" + address.port,
    protocol: "openai", apiKey: "upstream-fixture", sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  }] });
  await gateway.start();
  const request = (path: string, key: string, data?: unknown, headers = {}, method = data ? "POST" : "GET") =>
    fetch("http://127.0.0.1:" + gateway.port + path, {
      method, headers: { authorization: "Bearer " + key, ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
  const admin = (data?: unknown, method?: string) => request("/admin/client-keys", gateway.adminToken, data, {}, method);
  const issue = async (name: string, ...slotIds: string[]) => {
    const res = await admin({ name, slotIds });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return await res.json() as { key: string; client: ClientKey };
  };
  const verify = (key: string) => request("/admin/client-keys/verify", gateway.adminToken, { key }).then(r => r.json());
  const list = async () => (await (await admin()).json() as { clients: ClientKey[] }).clients;
  return { gateway, dataDir, upstreamAuth, request, issue, admin, list, verify };
}

it("issues scoped keys once, preserves only hashes, separates admin, bridge, shared and MCP access", async () => {
  const { gateway, dataDir, request, issue, admin, list, verify } = await setup();
  for (const input of [{ name: " ", slotIds: ["studio"] }, { name: "A", slotIds: [] }, { name: "A", slotIds: ["other"] }]) {
    expect((await admin(input)).status).toBe(400);
  }
  const { key, client } = await issue("Studio", "studio");
  const path = join(dataDir, "client-keys", client.id + ".json");
  const record = readFileSync(path, "utf8");
  expect(record).not.toContain(key);
  expect(JSON.parse(record).hash).toMatch(/^[0-9a-f]{64}$/);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(new ClientKeyStore(dataDir).authenticate(key)).toEqual(client);
  expect(await list()).toEqual([client]);
  expect(await verify(key)).toEqual({ kind: "scoped", clientKeyId: client.id, models: ["studio"] });
  expect(await verify("replace-with-local-key")).toEqual({ kind: "invalid" });
  expect(await verify(gateway.clientToken)).toMatchObject({ kind: "shared" });
  expect(await list()).toEqual([client]);
  expect((await request("/admin/client-keys", key)).status).toBe(401);
  expect((await request("/mcp", key, {})).status).toBe(401);
  for (const token of [key.slice(0, -1) + (key.endsWith("a") ? "b" : "a"), gateway.adminToken, gateway.bridgeToken, gateway.mcpToken]) {
    expect((await request("/v1/models", token)).status).toBe(401);
  }
  expect((await request("/v1/models", key, undefined, { "x-agy-bridge-token": key })).status).toBe(401);
  expect((await request("/v1/models", key, undefined, { origin: "null" })).status).toBe(401);
  for (const headers of [{}, { "x-agy-bridge-token": gateway.bridgeToken }]) {
    const shared = await request("/v1/models", gateway.clientToken, undefined, headers);
    expect((await shared.json()).data).toHaveLength(3);
  }
});

it("filters discovery and prevents default-route fallback, effort aliases and header overrides from escaping grants", async () => {
  const { gateway, request, issue, upstreamAuth, list, verify } = await setup();
  const { key } = await issue("Gemini CLI", "polaris");
  const allowed = ["polaris@effort-high", "polaris@effort-max"];
  expect((await (await request("/v1/models", key)).json()).data.map((m: { id: string }) => m.id)).toEqual(allowed);
  const google = await request("/v1beta/models", "", undefined, { "x-goog-api-key": key });
  expect((await google.json()).models.map((m: { name: string }) => m.name)).toEqual(allowed.map(m => "models/" + m));
  expect((await request("/v1/models/polaris%40high", key)).status).toBe(200);
  for (const id of ["studio", "studio@effort-max", "missing", "polaris@effort-low"]) {
    expect((await request("/v1beta/models/" + encodeURIComponent(id), key)).status).toBe(404);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens", "/v1/chat/completions", "/v1/responses"]) {
      expect((await request(path, key, { model: id, input: "hi", ...body })).status).toBe(403);
    }
    for (const op of ["streamGenerateContent", "generateContent", "countTokens"]) {
      expect((await request("/v1beta/models/" + encodeURIComponent(id) + ":" + op, key, genai)).status).toBe(403);
    }
  }
  expect((await request("/v1/messages", key, body)).status).toBe(403);
  expect((await request("/v1/messages", key, { model: allowed[0], ...body }, { "x-upstream-url": "http://127.0.0.1:1" })).status).toBe(403);
  expect((await request("/v1/messages/count_tokens", "", { model: allowed[1], ...body }, { "x-api-key": key })).status).toBe(200);
  gateway.store.setRoutes({ version: 1, defaultSlotId: "studio", slots: [slot] });
  expect(await verify(key)).toMatchObject({ models: [] });
  expect((await request("/v1/messages", key, { model: allowed[0], ...body })).status).toBe(403);
  expect(upstreamAuth).toHaveLength(0);
  const [client] = await list();
  expect(client?.lastStatus).toBe(403);
  expect(client?.firstRequestAt).toBeUndefined();
});

it("reports upstream failures separately from first success and never writes client credentials to failure logs", async () => {
  const { gateway, dataDir, request, issue, list } = await setup(401);
  const { key, client } = await issue("Claude", "studio");
  const result = await request("/v1/messages", key, { model: "studio", ...body });
  expect(result.status).toBeGreaterThanOrEqual(400);
  const [status] = await list();
  expect(status?.lastStatus).toBe(result.status);
  expect(status?.firstRequestAt).toBeUndefined();
  expect(status?.lastSuccessAt).toBeUndefined();
  const logs = await request("/admin/error-logs", gateway.adminToken);
  expect((await logs.json()).entries[0]).toMatchObject({ clientKeyId: client.id, clientName: "Claude" });
  expect(readFileSync(join(dataDir, "error-logs.jsonl"), "utf8")).not.toContain(key);
});

it("records first successful inference across all protocols and revokes one client without affecting another", async () => {
  const { gateway, dataDir, request, issue, upstreamAuth, admin, list, verify } = await setup();
  const a = await issue("Codex", "polaris");
  const b = await issue("Claude Code", "studio");
  const result = await request("/v1/responses", a.key, { model: "polaris@high", input: "OK?" });
  expect(result.status).toBe(200);
  const first = (await list()).find(c => c.id === a.client.id);
  expect(first?.firstRequestAt).toBeTruthy();
  expect(first?.firstModel).toBe("polaris@effort-high");
  expect((await request("/v1beta/models/polaris%40effort-max:generateContent", a.key, genai)).status).toBe(200);
  expect((await request("/v1/chat/completions", a.key, { model: "polaris@effort-max", ...body })).status).toBe(200);
  expect((await list()).find(c => c.id === a.client.id)?.firstRequestAt).toBe(first?.firstRequestAt);
  expect((await admin({ id: a.client.id }, "DELETE")).status).toBe(200);
  const store = new ClientKeyStore(dataDir);
  store.note(a.client.id, 200, "polaris@effort-high");
  expect(store.authenticate(a.key)).toBeUndefined();
  expect(await verify(a.key)).toEqual({ kind: "invalid" });
  expect((await request("/v1/models", a.key)).status).toBe(401);
  expect((await request("/v1/messages", "", { model: "studio", ...body }, { "x-api-key": b.key })).status).toBe(200);
  expect(await list()).toMatchObject([{ name: "Claude Code", firstModel: "studio", lastStatus: 200 }]);
  expect(upstreamAuth).toEqual(Array(4).fill("Bearer upstream-fixture"));
  const records = gateway.inspector.list();
  expect(records[0]).toMatchObject({ clientKeyId: a.client.id, clientName: "Codex" });
  expect(records.at(-1)).toMatchObject({ clientKeyId: b.client.id, clientName: "Claude Code" });
  expect(JSON.stringify(records)).not.toContain(a.key);
  expect(JSON.stringify(records)).not.toContain(b.key);
  const report=await (await request("/admin/usage-budget", gateway.adminToken)).json();
  expect(report.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({clientKeyId:a.client.id,clientName:"Codex"}),
    expect.objectContaining({clientKeyId:b.client.id,clientName:"Claude Code"})
  ]));
  expect(JSON.stringify(report.rows)).not.toContain(a.key);
});

it("only opens allowlisted import targets with a local endpoint, an inactive placeholder and a known model when required", () => {
  expect(CC_SWITCH_TARGETS).toHaveLength(17);
  for (const target of CC_SWITCH_TARGETS) {
    const model = target.requiresModel ? "polaris@effort-high" : undefined;
    const url = new URL(ccSwitchImportUrl(target.app, model, 31080, slots));
    expect(url.protocol + "//" + url.host + url.pathname).toBe("ccswitch://v1/import");
    expect(url.searchParams.get("endpoint")).toMatch(/^http:\/\/127\.0\.0\.1:31080(\/v1)?$/);
    expect(url.searchParams.get("enabled")).toBe("false");
    expect(url.searchParams.get("apiKey")).toBe("replace-with-local-key");
    expect(url.searchParams.get("model")).toBe(model ?? null);
  }
  for (const [name, model] of [["codebuddy", "studio"], ["qoder", "studio"], ["copilot", "unknown"], ["pi", "unknown"], ["pi", ""], ["codex", "studio"], ["file:///tmp", undefined], ["claude&enabled=true", undefined]]) {
    expect(() => ccSwitchImportUrl(name, model, 31080, slots)).toThrow();
  }
});
