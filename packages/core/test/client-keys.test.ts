import { desktopCatalog, desktopRoute } from "../src/config/desktop-catalog.js";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS, type ModelSlot } from "../src/index.js";
import { ccSwitchImportUrl, CC_SWITCH_TARGETS } from "../src/config/cc-switch-link.js";
import { desktopAdapters } from "../src/config/agent-desktops.js";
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
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-clients-"));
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
  const gateway = createDispatchServer({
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

// Simulate the native form's requests against a loopback fixture. A successful
// request here says nothing about an account's access to the Qoder wizard.
it("keeps Qoder grants independent across both editions and all three protocol choices", async () => {
  const { gateway, request, issue, admin, list, verify, upstreamAuth } = await setup();
  const clients = desktopAdapters.filter(a => a.id.startsWith("qoder"));
  const grants = [];
  for (const { id, name, kind } of clients) {
    expect(() => ccSwitchImportUrl(id, "studio", 31080, slots)).toThrow();
    const grant = kind === "desktop"
      ? await (await request("/admin/client-keys/catalog", gateway.adminToken, { name, scope: "current-and-future" })).json()
      : await issue(name, "studio");
    grants.push(grant);
    expect((await verify(grant.key)).models).toEqual(kind === "desktop"
      ? ["studio", "polaris@effort-high", "polaris@effort-max"] : ["studio"]);
  }
  expect(new Set(grants.map(g => g.client.id)).size).toBe(4);
  expect((await list()).every(k => !k.lastSuccessAt)).toBe(true);
  for (const { key, client } of grants) {
    const model = client.allSlots ? "polaris@effort-high" : "studio";
    expect((await request("/v1/chat/completions", key, { model, ...body })).status).toBe(200);
    expect((await request("/v1/responses", key, { model, input: "hello" })).status).toBe(200);
    expect((await request("/v1/messages", "", { model, ...body }, { "x-api-key": key })).status).toBe(200);
    expect((await list()).find(c => c.id === client.id)).toMatchObject({ name: client.name, lastModel: model });
    expect((await admin({ id: client.id }, "DELETE")).status).toBe(200);
    expect((await request("/v1/chat/completions", key, { model, ...body })).status).toBe(401);
  }
  expect(await list()).toEqual([]);
  expect(upstreamAuth).toEqual(Array(12).fill("Bearer upstream-fixture"));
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

it("a managed key tracks all published IDs and a fixed allowlist stays limited", async () => {
  const {gateway, dataDir, request, admin, verify, upstreamAuth} = await setup();
  const keys = new ClientKeyStore(dataDir);
  const endpoint = "/admin/client-keys/catalog";
  const consent = {name:"Managed",scope:"current-and-future"};
  expect((await request(endpoint,gateway.adminToken,{name:"Managed"})).status).toBe(400);
  expect((await request(endpoint,gateway.adminToken,{...consent,slotIds:["studio"]})).status).toBe(400);
  expect((await request(endpoint,gateway.clientToken,consent)).status).toBe(401);
  const {key,client} = await (await request(endpoint,gateway.adminToken,consent)).json();
  expect(client.allSlots).toBe(true);
  const forged = await (await admin({name:"manual",slotIds:["studio"],allSlots:true})).json();
  expect(forged.client.allSlots).toBeUndefined();
  expect((await verify(forged.key)).models).toEqual(["studio"]);
  const ids = ["studio","polaris@effort-high","polaris@effort-max"];
  const catalog = async () => (await (await request("/v1/models",key)).json()).data.map((m:{id:string})=>m.id);
  expect(await catalog()).toEqual(ids);
  const codex = async (credential:string) => (await (await request("/v1/codex/models?default=polaris%40effort-max&client_version=0.175",credential)).json()).models;
  expect(await codex(key)).toMatchObject([
    {slug:"studio",display_name:"Studio",context_window:8192,input_modalities:["text"]},
    {slug:ids[1]}, {slug:ids[2],priority:0}
  ]);
  expect(await codex(forged.key)).toHaveLength(1);
  expect((await request("/v1/codex/models","bad")).status).toBe(401);
  const anthropic = await (await request("/v1/models","",undefined,{"x-api-key":key,"anthropic-version":"2023-06-01"})).json();
  expect(anthropic).toMatchObject({has_more:false,first_id:"studio",last_id:ids.at(-1)});
  expect(anthropic.data[0]).toMatchObject({type:"model",id:"studio",display_name:"Studio"});
  expect(keys.get(client.id)?.lastSuccessAt).toBeUndefined();
  const group = {...slot,slotId:"group",kind:"orchestrator" as const,synergy:{enabled:true,auxiliaryRoles:[]}};
  gateway.store.setRoutes({version:1, slots:[...slots,group],defaultSlotId:"studio"});
  ids.push("group");
  expect(await catalog()).toEqual(ids);
  expect((await verify(key)).models).toEqual(ids);
  expect((await verify(forged.key)).models).toEqual(["studio"]);
  const google = await (await request("/v1beta/models","",undefined,{"x-goog-api-key":key})).json();
  expect(google.models.map((m:{name:string})=>m.name)).toEqual(ids.map(id=>"models/"+id));
  for(const id of ids) {
    expect((await request("/v1/models/"+encodeURIComponent(id),key)).status).toBe(200);
    expect((await request("/v1/chat/completions",key,{model:id,...body})).status).toBe(200);
  }
  expect(upstreamAuth).toHaveLength(ids.length);
  gateway.store.setRoutes({version:1, slots:[group],defaultSlotId:"group"});
  expect(await catalog()).toEqual(["group"]);
  expect(await codex(key)).toMatchObject([{slug:"group"}]);
  expect((await request("/v1/messages",key,{model:"studio",...body})).status).toBe(403);
  expect((await request("/v1/models/studio",key)).status).toBe(404);
  expect((await request("/v1/messages",forged.key,{model:"group",...body})).status).toBe(403);
  expect((await request("/v1/messages",key,{model:"group",...body},{"x-upstream-url":"http://127.0.0.1"})).status).toBe(403);
  expect(upstreamAuth).toHaveLength(ids.length);
  keys.revoke(client.id);
  expect((await request("/v1/models",key)).status).toBe(401);
});

it("keeps a shared directory complete past 100 IDs and forwards the final variant", async () => {
  const {gateway,dataDir,request,upstreamAuth} = await setup();
  const {key} = new ClientKeyStore(dataDir).createForCatalog("large", slots);
  const extra = Array.from({length:127}, (_,i) => ({...slot,slotId:"model-"+i}));
  gateway.store.setRoutes({version:1,slots:[...extra,...slots],defaultSlotId:"studio"});
  const ids = [...extra.map(s=>s.slotId), "studio", "polaris@effort-high", "polaris@effort-max"];
  const openai = await (await request("/v1/models",key)).json();
  const claude = await (await request("/v1/models",key,undefined,{"anthropic-version":"2023-06-01"})).json();
  const google = await (await request("/v1beta/models",key)).json();
  const codex = await (await request("/v1/codex/models",key)).json();
  for (const api of [openai,claude]) expect(api.data.map((m:{id:string})=>m.id)).toEqual(ids);
  expect(google.models.map((m:{name:string})=>m.name)).toEqual(ids.map(id=>"models/"+id));
  expect(codex.models.map((m:{slug:string})=>m.slug)).toEqual(ids);
  expect(upstreamAuth).toHaveLength(0);
  expect((await request("/v1/chat/completions",key,{model:ids.at(-1),...body})).status).toBe(200);
  expect(upstreamAuth).toHaveLength(1);
});

it("resolves Desktop aliases only under an issued Desktop key, including effort and removal", async () => {
  const {gateway, dataDir, request, upstreamAuth} = await setup();
  const store = new ClientKeyStore(dataDir);
  const key = store.createForCatalog("Desktop", slots, undefined, {claudeDesktop:true}).key;
  const forged = await request("/admin/client-keys/catalog",gateway.adminToken,
    {name:"Desktop",scope:"current-and-future",claudeDesktop:true});
  const ordinary = (await forged.json()).key;
  expect(store.authenticate(ordinary)?.claudeDesktop).toBeUndefined();
  const model = desktopRoute("polaris@effort-max");
  const ask = (k:string,id:string) => request("/v1/messages",k,{model:id,max_tokens:256,...body});
  expect((await ask(ordinary,model)).status).toBe(403);
  expect((await ask(key,model)).status).toBe(200);
  expect(store.list().find(k=>k.claudeDesktop)?.lastModel).toBe("polaris@effort-max");
  expect((await request("/v1/models/"+model, key)).status).toBe(200);
  expect((await request("/v1/messages/count_tokens",key,{model,...body})).status).toBe(200);
  expect((await ask(key,desktopRoute("studio"))).status).toBe(200);
  expect((await ask(key,"studio")).status).toBe(200);
  const calls=upstreamAuth.length;
  gateway.store.setRoutes({version:1,slots:[slot],defaultSlotId:"studio"});
  expect((await ask(key,model)).status).toBe(403);
  expect((await request("/v1/models/"+model,key)).status).toBe(404);
  expect(upstreamAuth).toHaveLength(calls);
});

it("keeps Desktop names distinct from stable IDs, rejects collisions and never truncates lists", () => {
  const ids=["chat","claude-opus-5","工作组@effort-high"];
  const entries=ids.map((model,i)=>({model, displayName:["日常助手","写作","编排组 (High)"][i]}));
  const actual=desktopCatalog(entries,ids[2]!);
  expect(actual).toEqual([
    {name:desktopRoute(ids[2]!),labelOverride:"编排组 (High)"},
    {name:desktopRoute("chat"),labelOverride:"日常助手"},
    {name:"claude-opus-5",labelOverride:"写作"},
  ]);
  expect(desktopCatalog([{model:"chat",displayName:"新名字"}],"chat")[0])
    .toEqual({name:desktopRoute("chat"),labelOverride:"新名字"});
  expect(()=>desktopCatalog([...entries,{model:desktopRoute("chat"),displayName:"duplicate"}],"chat")).toThrow("conflict");
  const many=Array.from({length:201},(_,i)=>({model:"m"+i,displayName:"Label "+i}));
  expect(desktopCatalog(many.slice(0,200),"m0")).toHaveLength(200);
  expect(()=>desktopCatalog(many,"m0")).toThrow("unsupported");
});

it("scopes single-model vision descriptions by client, credentials and lifetime and advertises the composite slot", async () => {
  const { gateway, request, issue, upstreamAuth } = await setup();
  const visionFallback = { upstreamId: "local", model: "reader" };
  gateway.store.setRoutes({ version: 1, slots: [{ ...slot, visionFallback }], defaultSlotId: slot.slotId });
  const first = await issue("A", slot.slotId);
  const second = await issue("B", slot.slotId);
  const catalog = await (await request("/v1/codex/models", first.key)).json();
  expect(catalog.models[0].input_modalities).toEqual(["text", "image"]);
  const invoke = async (key: string) => {
    const response = await request("/v1beta/models/studio:generateContent", key, {
      contents: [{ role: "user", parts: [{ text: "where?" }, { inlineData: { data: "AAEC", mimeType: "image/png" } }] }],
    });
    expect(response.status).toBe(200);
    return gateway.inspector.list().at(-1)?.sanitizations.find(a => a.rule === "vision_relayed")?.cached;
  };
  expect(await invoke(first.key)).toBe(false);
  expect(await invoke(first.key)).toBe(true);
  expect(await invoke(second.key)).toBe(false);
  const providers = gateway.store.getUpstreams();
  providers.upstreams[0]!.apiKey = "rotated-fixture";
  gateway.store.setUpstreams(providers);
  expect(await invoke(second.key)).toBe(false);
  const future = Date.now() + 601_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(future);
  try { expect(await invoke(second.key)).toBe(false); }
  finally { clock.mockRestore(); }
  expect(upstreamAuth).toHaveLength(9);
});

it("rejects retired credentials across all model protocols, including mixed headers, without inference", async () => {
  const { gateway, request, upstreamAuth } = await setup();
  const payload = { model: "studio", ...body };
  const oldPool = "mdp_" + "f".repeat(64);
  const oldSigned = oldPool + ".codex." + ["a".repeat(32), "b".repeat(32), "c".repeat(64)].join(".");
  for (const retired of ["mrd_" + "1".repeat(64), oldPool, oldSigned]) {
    const headers = { "x-agy-bridge-token": gateway.bridgeToken };
    expect((await request("/v1/chat/completions", retired, payload)).status).toBe(401);
    expect((await request("/v1/responses", retired, { model: "studio", input: "Hello" }, headers)).status).toBe(401);
    expect((await request("/v1/messages", gateway.clientToken, payload, { "x-api-key": retired, ...headers })).status).toBe(401);
    expect((await request("/v1beta/models/studio:generateContent?key=" + retired, gateway.clientToken, genai)).status).toBe(401);
    expect((await request("/v1/models", gateway.clientToken, undefined, { "x-goog-api-key": retired })).status).toBe(401);
  }
  expect(upstreamAuth).toEqual([]);
  expect(gateway.inspector.list()).toEqual([]);
});

it("preserves scoped access while retiring the managed bridge on restore", async () => {
  const { gateway, request, issue } = await setup();
  const { key } = await issue("Test host", "studio");
  const listViaBridge = () => request("/v1/models", "", undefined, { "x-agy-bridge-token": gateway.bridgeToken });
  gateway.takeover.takeover(gateway.store.getRoutes(), gateway.bridgeToken);
  expect((await listViaBridge()).status).toBe(200);
  gateway.takeover.restore("previous");
  expect((await listViaBridge()).status).toBe(401);
  expect((await request("/v1/models", key)).status).toBe(200);
  gateway.takeover.takeover(gateway.store.getRoutes(), gateway.bridgeToken);
  expect((await listViaBridge()).status).toBe(200);
});

it("uses one upstream POST per explicit single-model turn, including tool results", async () => {
  const { gateway, request, upstreamAuth } = await setup();
  const { clientToken } = gateway;
  const send = (messages: unknown[]) => request("/v1/chat/completions", clientToken, { model: "studio", messages });
  expect((await send(body.messages)).status).toBe(200);
  const reply = await send([...body.messages, {
    role: "assistant", content: null,
    tool_calls: [{ type: "function", id: "one", function: { name: "count", arguments: "{}" } }],
  }, { role: "tool", tool_call_id: "one", content: "2" }]);
  expect(reply.status).toBe(200);
  expect(upstreamAuth).toEqual(["Bearer upstream-fixture", "Bearer upstream-fixture"]);
  expect(gateway.inspector.list()).toHaveLength(2);
  for (const record of gateway.inspector.list()) {
    expect(record.targetModel).toBe("upstream");
    expect(record.billing).toHaveLength(1);
    expect(record.failoverAttempts).toHaveLength(0);
    expect(record.sanitizations.some(event => event.rule === "synergy_routed")).toBe(false);
  }
});
