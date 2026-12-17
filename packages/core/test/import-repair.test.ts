import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDispatchServer } from "../src/server.js";
import { BridgeStore } from "../src/router/store.js";
import { applyCcSwitchImport, previewCcSwitchProviders } from "../src/router/cc-switch-import.js";
import { applyLocalAppsImport, applyParsedImportCandidates, parseSmartImportText, previewLocalAppsImport } from "../src/router/smart-import.js";
import { planConfigImport } from "../src/router/import-plan.js";

let dir: string;
let store: BridgeStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dispatch-import-test-"));
  store = new BridgeStore({ dataDir: dir });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const profile = {
  id: "relay", name: "Relay", protocol: "openai", enabled: true,
  baseUrl: "https://example.test/v1?tenant=private", defaultModel: "m",
  apiKey: "test-secret-key-A", apiKeys: ["test-secret-key-A", "test-secret-key-B"],
  customHeaders: { "X-Test": "tenant-secret" },
};

describe("redacted bundle preview and activation", () => {
  it("preserves same-origin secrets, strips masks at other origins and previews changes without writing", () => {
    const bundle = store.setUpstreams({ version: 1, upstreams: [profile, { ...profile, id: "removed" }] });
    const masked = bundle.upstreams[0]!;
    const before = store.getUpstreams();
    const roundTrip = planConfigImport(store, bundle);
    store.importBundle(roundTrip.imported, undefined, () => {}, true);
    expect(store.getUpstream("relay")).toMatchObject(profile);
    expect(roundTrip.preview.upstreams.replaced).toEqual([]);
    const changed = { ...masked, baseUrl: masked.baseUrl.replace("example.test", "new.example.test") };
    const incoming = { version: 1, upstreams: [changed, { ...masked, id: "new" }] };
    const { imported, preview } = planConfigImport(store, incoming);
    expect(preview.upstreams).toEqual({
      added: [{ id: "new", name: "Relay" }],
      replaced: [{ id: "relay", name: "Relay" }],
      deleted: [{ id: "removed", name: "Relay" }],
    });
    expect(preview.pending[0]?.missing.sort()).toEqual(["apiKey", "header:X-Test", "query"]);
    expect(store.getUpstreams()).toEqual(before);
    store.importBundle(imported, undefined, () => {}, true);
    for (const row of store.getUpstreams().upstreams) {
      expect(row).toMatchObject({ apiKey: "", enabled: false });
      expect(JSON.stringify(row)).not.toMatch(/secret|private|\*{4}/);
    }
    expect(() => planConfigImport(store, { ...incoming, expectedRevision: preview.revision })).toThrow("changed");
    expect(new BridgeStore({ dataDir: dir }).getUpstream("relay")?.repair).toHaveLength(3);
    const restored = store.prepareBundle(before, store.getRoutes());
    expect(restored.next).toEqual(before);
  });

  it("keeps device credentials and proxy local, and honors only explicit loopback exceptions", () => {
    store.setUpstreams({ version: 1, upstreams: [{ ...profile, networkMode: "direct" }] });
    const other = { ...profile, apiKey: "foreign", apiKeys: ["foreign"], customHeaders: { "X-Test": "foreign" },
      baseUrl: "https://example.test/v1?tenant=foreign", networkMode: "system-proxy" };
    const { imported } = planConfigImport(store, { version: 1, upstreams: [other], preserveLocal: true });
    store.importBundle(imported, undefined, () => {}, true);
    expect(store.getUpstream("relay")).toMatchObject({ ...profile, networkMode: "direct" });
    const bare = { name: "Local", baseUrl: "http://127.0.0.1:11434", protocol: "openai", enabled: true };
    const { preview } = planConfigImport(store, { version: 1, upstreams: [
      { ...bare, id: "opted-in", allowUnauthenticated: true },
      { ...bare, id: "not-opted-in" },
      { ...bare, id: "remote", baseUrl: "https://example.test", allowUnauthenticated: true },
    ] });
    expect(preview.pending.map(p => p.id)).toEqual(["not-opted-in", "remote"]);
  });

  it("verifies every key on a local mock and activates only after a complete successful check", async () => {
    const received: string[] = [];
    let rejectSecond = true;
    const relay = createServer((req, res) => {
      const key = req.headers.authorization || "";
      received.push(key);
      if (rejectSecond && key.endsWith("-B")) return res.writeHead(401).end();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? { data: [{ id: "m" }] }
        : { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const address = relay.address();
    if (!address || typeof address === "string") throw new Error("No mock address");
    const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
    const gateway = createDispatchServer({ port: 0, dataDir: dir, configPath: join(dir, "config.json"), adminToken: "test-admin" });
    await gateway.start();
    const send = (path: string, payload: unknown) => fetch("http://127.0.0.1:" + gateway.port + "/admin/" + path, {
      method: "POST", headers: { "x-admin-token": "test-admin", "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    try {
      const bundle = { version: 1, upstreams: [{ ...profile, baseUrl, apiKey: "********", apiKeys: undefined, customHeaders: undefined }] };
      const response = await send("config/import/preview", bundle);
      expect(response.status).toBe(200);
      const preview = await response.json();
      expect(preview.pending[0].missing).toEqual(["apiKey"]);
      const payload = { ...bundle, expectedRevision: preview.revision };
      expect((await send("config/import", payload)).status).toBe(200);
      expect((await send("config/import", payload)).status).toBe(409);
      const verify = { id: profile.id, activate: true };
      expect((await send("import/verify", verify)).status).toBe(409);
      expect(received).toHaveLength(0);
      gateway.store.setUpstreams({ version: 1, upstreams: [{ ...profile, baseUrl }] });
      expect(gateway.store.getUpstream(profile.id)).toMatchObject({ enabled: false, repair: [] });
      expect((await (await send("import/verify", verify)).json()).ok).toBe(false);
      expect(gateway.store.getUpstream(profile.id)?.enabled).toBe(false);
      rejectSecond = false;
      received.length = 0;
      expect((await (await send("import/verify", verify)).json()).ok).toBe(true);
      expect(received).toEqual(profile.apiKeys.map(key => "Bearer " + key));
      expect(gateway.store.getUpstream(profile.id)?.enabled).toBe(true);
      expect(gateway.store.getUpstream(profile.id)?.repair).toBeUndefined();
      received.length = 0;
      const live = { id: profile.id, live: true, expectedModel: "m", expectedCalls: 2, expectedBaseUrl: baseUrl };
      expect((await send("import/verify", { ...live, expectedCalls: 1 })).status).toBe(409);
      expect(received).toHaveLength(0);
      expect((await (await send("import/verify", live)).json()).ok).toBe(true);
      expect(received).toEqual(profile.apiKeys.map(key => "Bearer " + key));
    } finally {
      await gateway.stop();
      relay.close();
    }
  });
});

describe("same-endpoint account plans", () => {
  const accounts = ["one", "two"].map(id => ({
    name: id, baseUrl: "https://example.test/v1", model: "test-" + id, apiKey: "sk-" + id + "-identical-tail",
  }));
  it("keeps both CC Switch identities, supports explicit pooling, and does not write to SQLite", async () => {
    const dbPath = join(dir, "cc.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, sort_index INTEGER)");
    const insert = db.prepare("INSERT INTO providers VALUES (?, 'claude', ?, ?, ?)");
    accounts.forEach((a, i) => insert.run(a.name, a.name, JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: a.baseUrl, ANTHROPIC_AUTH_TOKEN: a.apiKey, ANTHROPIC_MODEL: a.model,
    } }), i));
    db.close();
    const bytes = readFileSync(dbPath);
    const { candidates } = await previewCcSwitchProviders([], dbPath);
    expect(candidates.map(c => c.alreadyExists)).toEqual([false, false]);
    expect(JSON.stringify(candidates)).not.toContain(accounts[0]!.apiKey);
    expect((await applyCcSwitchImport(store, candidates, dbPath)).imported).toBe(2);
    expect(store.getUpstreams().upstreams.map(c => c.defaultModel)).toEqual(accounts.map(a => a.model));
    expect((await applyCcSwitchImport(store, candidates, dbPath)).outcomes.map(o => o.reason)).toEqual(["duplicate", "duplicate"]);
    const other = new BridgeStore({ dataDir: join(dir, "other") });
    const pool = [candidates[0]!, { ...candidates[1]!, action: "pool" as const, poolId: candidates[1]!.poolTargets[0]!.id }];
    const applied = await applyCcSwitchImport(other, pool, dbPath);
    expect(applied.outcomes.map(o => o.action)).toEqual(["added", "pooled"]);
    expect(other.getUpstreams().upstreams).toHaveLength(1);
    expect(other.getUpstreams().upstreams[0]?.apiKeys).toEqual(accounts.map(a => a.apiKey));
    expect((await applyCcSwitchImport(other, pool, dbPath)).imported).toBe(0);
    expect(readFileSync(dbPath)).toEqual(bytes);
  });

  it("compares complete keys when pasting, allows skipping and merges only by explicit request", () => {
    const rows = parseSmartImportText(JSON.stringify(accounts.map(a => ({ ...a, model: "same" }))), []);
    expect(rows).toHaveLength(2);
    const selected = [rows[0]!, { ...rows[1]!, action: "skip" as const }];
    expect(applyParsedImportCandidates(store, selected).outcomes[1]?.reason).toBe("excluded");
    const latest = parseSmartImportText(JSON.stringify(accounts.map(a => ({ ...a, model: "same" }))), store.getUpstreams().upstreams);
    expect(latest.map(c => c.alreadyExists)).toEqual([true, false]);
    const second = latest[1]!;
    const choice = { ...second, action: "pool" as const, poolId: second.poolTargets[0]!.id };
    expect(applyParsedImportCandidates(store, [choice]).imported).toBe(1);
    expect(applyParsedImportCandidates(store, [choice]).imported).toBe(0);
    expect(store.getUpstreams().upstreams[0]?.apiKeys).toEqual(accounts.map(a => a.apiKey));
  });

  it("recognizes adjacent same-URL notes and preserves JSON default models and protocols", () => {
    const notes = accounts.map(a => [a.baseUrl, a.apiKey, "model=" + a.model].join("\n")).join("\n");
    expect(parseSmartImportText(notes, []).map(row => [row.apiKey, row.defaultModel]))
      .toEqual(accounts.map(a => [a.apiKey, a.model]));
    const pasted = accounts.map(a => ({ ...a, protocol: "openai-responses", enabledModels: ["other", a.model] }));
    expect(parseSmartImportText(JSON.stringify(pasted), []).map(row => [row.protocol, row.defaultModel]))
      .toEqual(pasted.map(a => [a.protocol, a.model]));
  });

  it("rejects a changed local app scan before writing and deduplicates a retry", async () => {
    for (const variable of ["HOME", "USERPROFILE", "APPDATA"]) vi.stubEnv(variable, dir);
    const folder = join(dir, ".config", "opencode");
    mkdirSync(folder, {recursive:true});
    const write = (key: string) => writeFileSync(join(folder, "opencode.json"), JSON.stringify({
      provider: Object.fromEntries(accounts.map((a,i) => [a.name, { baseURL: a.baseUrl, apiKey: i ? key : a.apiKey }])),
    }));
    const db = join(dir, "absent.db");
    write(accounts[1]!.apiKey);
    const { candidates } = await previewLocalAppsImport([], db);
    expect(candidates).toHaveLength(2);
    write("changed");
    await expect(applyLocalAppsImport(store, candidates, db)).rejects.toThrow("changed");
    expect(store.getUpstreams().upstreams).toHaveLength(0);
    write(accounts[1]!.apiKey);
    expect((await applyLocalAppsImport(store, candidates, db)).imported).toBe(2);
    expect((await applyLocalAppsImport(store, candidates, db)).skipped).toBe(2);
  });
});
