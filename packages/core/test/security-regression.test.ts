import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { BridgeStore, createDispatchServer, fetchUrlContexts, isPublicHttpUrl } from "../src/index.js";

const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of fixtures.splice(0)) await cleanup(); });

const upstreams = { version: 1, upstreams: ["a", "b"].map(id => ({
  id, name: id, enabled: true, protocol: "openai", apiKey: "fixture", baseUrl: "http://127.0.0.1:1",
})) };
const slot = { slotId: "main", displayName: "Main", supportsImages: false,
  maxTokens: 1024, maxOutputTokens: 128, targets: [{ upstreamId: "a", model: "test" }] };
const routes = { version: 1 as const, defaultSlotId: "main", slots: [slot] };

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-auth-"));
  const options = { dataDir: join(dir, "data"), configPath: join(dir, "config.json"),
    ccSwitchLiveStatePath: join(dir, "cc"), port: 0, sandbox: true };
  const server = createDispatchServer(options);
  fixtures.push(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  await server.start();
  server.store.setUpstreams(upstreams);
  server.store.setRoutes(routes);
  const base = "http://127.0.0.1:" + server.port;
  function admin(path: string, body?: unknown, method = body ? "POST" : "GET") {
    return fetch(base + "/admin/" + path, { method, headers: { authorization: "Bearer " + server.adminToken },
      body: body && JSON.stringify(body) as string });
  }
  return { base, server, admin, options };
}

it("isolates model, MCP and admin credentials across restarts and migration", async () => {
  const { server, base, options, admin } = await fixture();
  const headers = (key: string) => ({ authorization: "Bearer " + key });
  for (const key of ["", "dispatch-local", server.adminToken, server.mcpToken]) {
    expect((await fetch(base + "/v1/models", { headers: headers(key) })).status).toBe(401);
  }
  for (const h of [headers(server.clientToken), { "x-api-key": server.clientToken },
    { "x-goog-api-key": server.clientToken }, { "x-agy-bridge-token": server.bridgeToken }]) {
    expect((await fetch(base + "/v1/models", { headers: new Headers(h as Record<string,string>) })).status).toBe(200);
  }
  expect((await fetch(base + "/admin/client-key", { headers: headers(server.clientToken) })).status).toBe(401);
  expect((await admin("client-key").then(r => r.json())).key).toBe(server.clientToken);
  expect((await admin("mcp/install", {})).status).toBe(410);
  expect(existsSync(join(options.configPath, "..", "mcp_config.json"))).toBe(false);
  const second = createDispatchServer(options);
  expect(second.bridgeToken).toBe(server.bridgeToken);
  expect(second.mcpToken).toBe(server.mcpToken);
  expect(second.clientToken).toBe(server.clientToken);
  const legacy = "a".repeat(48);
  server.takeover.takeover(routes, legacy);
  rmSync(join(options.dataDir, "bridge.token"));
  expect(createDispatchServer({...options, port:server.port}).bridgeToken).toBe(legacy);
});

it("denies unauthenticated MCP and rejects even authenticated caller-selected paths", async () => {
  const { base, server, options } = await fixture();
  const file = join(options.dataDir, "..", "sentinel.txt");
  writeFileSync(file, "keep");
  const rpc = (key: string, alias: string) => fetch(base + "/mcp", { method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "dispatch_generate_image", arguments: { prompt: "fixture", [alias]: file } } }) });
  for (const key of ["", server.adminToken, server.clientToken, server.bridgeToken]) {
    expect((await rpc(key, "path")).status).toBe(401);
  }
  for (const alias of ["path", "outputPath", "output_path"]) {
    expect((await rpc(server.mcpToken, alias).then(r => r.json())).error.code).toBe(-32602);
  }
  expect(readFileSync(file, "utf8")).toBe("keep");
});

it("never connects to a mapped loopback service or private IP", async () => {
  let hits = 0;
  const listener = createServer((_, res) => { hits++; res.end("private"); });
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  try {
    const port = (listener.address() as {port:number}).port;
    const urls = ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::1]", "[fc00::1]", "127.1",
      "0x7f000001", "169.254.169.254", "10.0.0.1", "192.168.1.1"].map(h => "http://" + h + ":" + port);
    expect(urls.filter(isPublicHttpUrl)).toEqual([]);
    expect(await fetchUrlContexts(urls, new AbortController().signal)).toEqual([]);
    expect(hits).toBe(0);
    expect(isPublicHttpUrl("https://[2606:4700:4700::1111]/")).toBe(true);
  } finally { listener.close(); }
});


it("does not grant CORS to opaque origins and never accepts admin tokens in the query string", async () => {
  const { base, server } = await fixture();
  const opaque = await fetch(base + "/admin/client-key", {
    headers: { Origin: "null", authorization: "Bearer " + server.adminToken },
  });
  expect(opaque.status).toBe(401);
  expect(opaque.headers.get("access-control-allow-origin")).toBeNull();
  const opaqueHeader = await fetch(base + "/admin/client-key", {
    headers: { Origin: "null", "x-dispatch-admin-token": server.adminToken },
  });
  expect(opaqueHeader.status).toBe(200);
  expect(opaqueHeader.headers.get("access-control-allow-origin")).toBe("null");
  const preflight = await fetch(base + "/admin/client-key", {
    method: "OPTIONS",
    headers: { Origin: "null", "access-control-request-headers": "x-dispatch-admin-token" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
  const deniedPreflight = await fetch(base + "/admin/client-key", {
    method: "OPTIONS",
    headers: { Origin: "null", "access-control-request-headers": "authorization" },
  });
  expect(deniedPreflight.headers.get("access-control-allow-origin")).toBeNull();
  const query = await fetch(base + "/admin/client-key?token=" + server.adminToken);
  expect(query.status).toBe(401);
});

it("blocks sandbox host discovery and import even with admin credentials", async () => {
  const { admin } = await fixture();
  for (const app of ["local-apps", "cc-switch"]) {
    expect((await admin("import/" + app + "/preview")).status).toBe(403);
    expect((await admin("import/" + app + "/apply", {})).status).toBe(403);
  }
});

it("rolls back invalid imports, failed downstream sync and interrupted transactions", async () => {
  const { admin, server, options } = await fixture();
  const before = server.store.getUpstreams();
  const read = (name:string) => readFileSync(join(options.dataDir, name), "utf8");
  const snapshot = { "routes.json": read("routes.json"), "upstreams.json": read("upstreams.json") };
  for (const invalid of [{version:99}, routes]) {
    expect((await admin("config/import", {version:1, upstreams:[], routes:invalid})).status).toBe(400);
    expect(server.store.getUpstreams()).toEqual(before);
    expect(read("upstreams.json")).toBe(snapshot["upstreams.json"]);
  }
  expect(() => server.store.importBundle({version:1,upstreams:[]}, {version:1,slots:[],defaultSlotId:""},
    () => { throw new Error("sync failure"); })).toThrow("sync failure");
  expect(read("routes.json")).toBe(snapshot["routes.json"]);
  expect(read("upstreams.json")).toBe(snapshot["upstreams.json"]);
  const journal = join(options.dataDir, ".import-rollback.json");
  writeFileSync(journal, JSON.stringify(snapshot));
  writeFileSync(join(options.dataDir, "upstreams.json"), "broken");
  const recovered = new BridgeStore(options);
  expect(recovered.getUpstreams()).toEqual(before);
  expect(existsSync(journal)).toBe(false);
});

it("updates only the selected slot and rejects a stale full save or stale primary", async () => {
  const { admin, server } = await fixture();
  const stale = await admin("routes?versioned=1").then(r => r.json());
  server.store.setRoutes({...routes, slots:[slot, {...slot,slotId:"second"}]});
  expect((await admin("routes", stale, "PUT")).status).toBe(409);
  const select = () => admin("routes/primary", {slotId:"main", upstreamId:"b",previous:slot.targets});
  expect((await select()).status).toBe(200);
  expect((await select()).status).toBe(409);
  expect(server.store.getRoutes().slots.map(s => s.targets[0]?.upstreamId)).toEqual(["b","a"]);
});

it("keeps the original baseline separate from the current session and a damaged file", async () => {
  const { server, options } = await fixture();
  const t = server.takeover;
  writeFileSync(options.configPath, '{"original":true}');
  t.takeover(routes,server.bridgeToken);
  t.restore("previous");
  const external = JSON.stringify({ gateway:{enabled:true,url:"http://localhost:1234/?secret=example"} });
  writeFileSync(options.configPath,external);
  t.takeover(routes,server.bridgeToken);
  expect(t.restore("previous")).toMatchObject({gatewayEnabled:true,currentGatewayUrl:"http://localhost:1234"});
  expect(readFileSync(options.configPath,"utf8")).toBe(external);
  writeFileSync(options.configPath,"{bad");
  expect(t.status().configInvalid).toBe(true);
  expect(t.restore("baseline").configInvalid).toBe(false);
  expect(readFileSync(options.configPath,"utf8")).toBe('{"original":true}');
});
