import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatchServer, type ModelSlot, type RoutesConfig } from "../src/index.js";
import { providerReferences, ProviderInUse } from "../src/router/provider-references.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const release of cleanup.splice(0)) await release(); });

const account = (id: string) => ({
  id, name: "Account " + id, enabled: true, protocol: "openai", apiKey: "fixture-" + id,
  baseUrl: "https://example.invalid/v1", customHeaders: { "X-Account": "private-" + id },
});
const target = { upstreamId: "a", model: "model-a" };
const keep = { upstreamId: "b", model: "model-b" };
const slot: ModelSlot = {
  slotId: "main", displayName: "Daily", supportsImages: false, maxTokens: 4096, maxOutputTokens: 512, targets: [keep],
};
const routes: RoutesConfig = { version: 1, defaultSlotId: "main", slots: [slot] };
const profiles = { version: 1, upstreams: [account("a"), account("b")] };

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-removal-"));
  const gateway = createDispatchServer({
    sandbox: true, port: 0, dataDir, configPath: join(dataDir, "config"), ccSwitchLiveStatePath: join(dataDir, "cc"),
  });
  cleanup.push(async () => { await gateway.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  await gateway.start();
  const { store } = gateway;
  store.setUpstreams(profiles);
  store.setRoutes(routes);
  const admin = (path: string, body?: unknown, method = body ? "POST" : "GET") =>
    fetch("http://127.0.0.1:" + gateway.port + "/admin/" + path, {
      method, headers: { authorization: "Bearer " + gateway.adminToken }, body: body ? JSON.stringify(body) : undefined,
    });
  const saved = await (await admin("upstreams")).json();
  const remove = () => admin("upstreams/remove", { id: "a", revision: saved.upstreams[0].removeRevision });
  const file = (name: string) => readFileSync(join(dataDir, name + ".json"), "utf8");
  return { store, admin, remove, file };
}

it("reports every named reference, including disabled and legacy roles, without pinning automatic choices", () => {
  const used = providerReferences("a", {
    ...routes, fallbacks: { vision: target, failure: target }, slots: [
      { ...slot, targets: [target, keep, target], visionFallback: target },
      { ...slot, slotId: "group", synergy: {
        enabled: false, executorTarget: target, visionTarget: target,
        auxiliaryRoles: [{ id: "extra", kind: "custom", label: "Review", target }],
      } },
    ],
  }, {
    search: { geminiUpstreamId: "a" }, image: target, fast: target, subagents: { browser: target, research: target },
  });
  expect(used.map(r => r.kind)).toEqual(["primary", "backup", "relay", "executor", "vision", "custom",
    "globalVision", "globalFailure", "search", "image", "fast", "browser", "research"]);
  expect(used.find(r => r.kind === "custom")).toMatchObject({ slot: "Daily (group)", role: "Review", model: "model-a" });
  expect(providerReferences("a", routes, { image: {}, search: {} })).toEqual([]);
});

it("checks fresh route references for both targeted deletion and replacement, before changing either file", async () => {
  const { store, admin, remove, file } = await setup();
  store.setRoutes({ ...routes, fallbacks: { failure: target }, slots: [{...slot, visionFallback: target}] });
  const before = [file("routes"), file("upstreams")];
  const blocked = await remove();
  expect(blocked.status).toBe(409);
  const body = await blocked.json();
  expect(body.references).toMatchObject([{kind: "relay", slot: "Daily (main)"}, {kind: "globalFailure"}]);
  expect(JSON.stringify(body)).not.toMatch(/fixture-|private-/);
  const replace = { version: 1, upstreams: [account("b")] };
  expect((await admin("upstreams", replace, "PUT")).status).toBe(409);
  expect(() => store.setUpstreams(replace)).toThrow(ProviderInUse);
  expect([file("routes"), file("upstreams")]).toEqual(before);
  expect(store.getUpstream("a")?.apiKey).toBe("fixture-a");
});

it("prevents deleting hidden extension targets until explicitly cleared, while retaining other settings", async () => {
  const { store, admin, remove } = await setup();
  const set = (search: object) => admin("capability-sidecars", { version: 1, search }, "PUT");
  expect((await set({ mode: "off", geminiUpstreamId: "a", tavilyApiKey: "test-only" })).ok).toBe(true);
  expect((await set({ mode: "auto" })).ok).toBe(true);
  const blocked = await remove();
  expect(blocked.status).toBe(409);
  expect((await blocked.json()).references).toMatchObject([{ kind: "search" }]);
  expect(() => store.prepareBundle({ version: 1, upstreams: [account("b")] }, routes, true)).toThrow(ProviderInUse);
  const cleared = await (await set({ geminiUpstreamId: "" })).json();
  expect(cleared.search.geminiUpstreamId).toBeUndefined();
  expect(cleared.search.hasTavilyApiKey).toBe(true);
  expect((await remove()).status).toBe(200);
});

it("rejects a stale confirmation after credential rotation even if the masked fields look identical", async () => {
  const { store, remove } = await setup();
  store.setUpstreams({ ...profiles, upstreams: [{ ...account("a"), apiKey: "replaced" }, account("b")] });
  expect((await remove()).status).toBe(409);
  expect(store.getUpstream("a")?.apiKey).toBe("replaced");
});

it("removes only the reviewed account, preserving new providers, other credentials, routes and restorable backups", async () => {
  const { store, admin, remove, file } = await setup();
  const original = file("routes");
  store.setUpstreams({ ...profiles, upstreams: [account("c"), ...profiles.upstreams] });
  const before = store.getUpstream("c");
  const deleted = await remove();
  expect(deleted.status).toBe(200);
  expect(await deleted.text()).not.toMatch(/fixture-|private-/);
  expect(store.getUpstream("a")).toBeUndefined();
  expect(store.getUpstream("c")).toEqual(before);
  expect(store.getUpstream("b")?.apiKey).toBe("fixture-b");
  expect(file("routes")).toBe(original);
  expect(file("upstreams")).not.toMatch(/fixture-a|private-a|removeRevision/);
  expect((await (await admin("versions")).json()).items.length).toBeGreaterThan(0);
  expect(await (await admin("config/export")).text()).not.toContain("removeRevision");
  expect((await remove()).status).toBe(409);
});
