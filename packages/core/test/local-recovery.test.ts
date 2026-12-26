import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:http";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from "../src/index.js";
import { openBundle } from "../src/config/secure-sync.js";
import { Balances } from "../src/inspector/balances.js";

const jobs: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of jobs.splice(0).reverse()) await close();
});
function provider(apiKey = "key-of-one") {
  return {
    id: "one",
    name: "First",
    protocol: "openai" as const,
    baseUrl: "https://mock.invalid/v1?tenant=private-tenant",
    apiKey,
    enabled: true,
    customHeaders: { "X-Project": "private-header" },
    sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  };
}
async function fixture(key = "key-of-one", sandbox = true) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-sandbox-"));
  const path = join(root, "config.json");
  const app = createDispatchServer({
    dataDir: root,
    port: 0,
    configPath: path,
    ccSwitchLiveStatePath: join(root, "live.json"),
    sandbox,
  });
  jobs.push(async () => {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await app.start();
  function update(name: string) {
    app.store.setUpstreams({ version: 1, upstreams: [{ ...provider(key), name, networkMode: "direct" }] });
  }
  update("First");
  app.store.setRoutes({
    version: 1,
    defaultSlotId: "one",
    slots: [
      {
        slotId: "one",
        displayName: "User slot",
        maxTokens: 65536,
        maxOutputTokens: 8192,
        supportsImages: true,
        supportsThinking: true,
        targets: [{ upstreamId: "one", model: "swift" }],
      },
    ],
  });
  async function api(endpoint: string, body?: unknown, method = body ? "POST" : "GET", status = 200) {
    const r = await fetch("http://127.0.0.1:" + app.port + "/admin/" + endpoint, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: "Bearer " + app.adminToken, "Content-Type": "application/json" },
    });
    const result = await r.json();
    expect(r.status, endpoint + " returned " + r.status).toBe(status);
    return result;
  }
  return { app, api, path, root, update };
}
it("previews without secrets, restores providers, slots, extensions and preferences locally, and can undo the restore", async () => {
  const { app, api, path, root, update } = await fixture();
  writeFileSync(join(root, "desktop-prefs.json"), JSON.stringify({ autoDownload: false, updateReminders: false }));
  const id = (await api("versions", {})).items[0].id;
  const unchanged = await api("versions/preview", { id });
  expect(unchanged).toMatchObject({
    upstreams: { added: [], replaced: [], deleted: [] },
    slots: { replaced: [] },
    extensions: false,
    preferences: [],
  });
  expect(readFileSync(join(root, "versions", id), "utf8")).not.toContain("key-of-one");
  update("Renamed");
  await api("capability-sidecars", { search: { mode: "off", maxResults: 9 } }, "PUT");
  writeFileSync(join(root, "desktop-prefs.json"), JSON.stringify({ autoDownload: true, autoLaunch: true, updateReminders: true }));
  const previous = app.store.getRoutes();
  previous.slots[0]!.displayName = "External name";
  app.store.setRoutes(previous);
  app.takeover.takeover(previous, app.bridgeToken);
  const before = readFileSync(path, "utf8");
  const plan = await api("versions/preview", { id });
  expect(JSON.stringify(plan)).not.toMatch(/key-of-one|private-header|private-tenant/);
  expect(plan).toMatchObject({
    slots: { replaced: ["User slot"] },
    upstreams: { replaced: ["First"] },
    extensions: true,
    preferences: ["autoDownload"],
  });
  const restored = await api("versions/restore", { id, revision: plan.revision });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect((await api("takeover/status")).modelsOutOfSync).toBe(true);
  expect(app.store.getUpstream("one")).toMatchObject({ name: "First", apiKey: "key-of-one" });
  expect(JSON.parse(readFileSync(join(root, "desktop-prefs.json"), "utf8"))).toMatchObject({
    autoDownload: false,
    autoLaunch: true,
  });
  expect((await api("capability-sidecars")).search.maxResults).not.toBe(9);
  expect(restored.items[0].kind).toBe("restore");
  const back = restored.items[0].id;
  await api("versions/restore", {
    id: back,
    revision: (await api("versions/preview", { id: back })).revision,
  });
  expect(app.store.getUpstream("one")!.name).toBe("Renamed");
  expect(JSON.parse(readFileSync(join(root, "desktop-prefs.json"), "utf8"))).not.toHaveProperty("updateReminders");
  expect((await api("capability-sidecars")).search.maxResults).toBe(9);
  expect((await api("takeover/status")).modelsOutOfSync).toBe(false);
});
it("refuses stale undo and external takeover, limits retention, and rejects modified snapshot bytes", async () => {
  const { app, api, root, update, path } = await fixture();
  await api("versions", { keep: 5, interval: 6 }, "PUT");
  for (let i = 0; i < 7; i++) update("New " + i);
  const items = (await api("versions")).items;
  expect(items).toHaveLength(5);
  const id = items[0].id;
  const plan = await api("versions/preview", { id });
  update("Pending");
  await api("versions/restore", { id, revision: plan.revision }, "POST", 409);
  writeFileSync(join(root, "versions", id), "broken");
  await api("versions/preview", { id }, "POST", 400);
  expect(app.store.getUpstream("one")!.name).toBe("Pending");
  writeFileSync(path, '{"external":true}');
  await api("takeover/apply?expected=missing", {}, "POST", 409);
  expect(readFileSync(path, "utf8")).toEqual('{"external":true}');
  await api("versions", { keep: 0, interval: 24 }, "PUT");
  update("Another");
  expect((await api("versions")).items).toHaveLength(0);
});
it("synchronizes two devices through encrypted, conditional WebDAV and preserves local-only fields", async () => {
  let file = "",
    etag = "",
    attempts = 0,
    missingStatus = 404,
    writes = 0;
  const remote = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.method === "GET" && !etag) {
      res.writeHead(missingStatus).end();
      return;
    }
    if (req.method === "PUT") {
      attempts++;
      if (etag ? req.headers["if-match"] !== etag : req.headers["if-none-match"] !== "*") {
        res.writeHead(412).end();
        return;
      }
      etag = '"v' + ++writes + '"';
      file = data;
    }
    res.writeHead(200, { etag }).end(req.method === "GET" ? file : "");
  });
  remote.listen(0, "127.0.0.1");
  await once(remote, "listening");
  jobs.push(async () => {
    remote.close();
  });
  const addr = remote.address();
  if (!addr || typeof addr === "string") throw Error("no port");
  const a = await fixture("device-alpha", false),
    b = await fixture("device-beta", false);
  const passphrase = "test sync phrase 2026";
  const opts = {
    target: { url: "http://127.0.0.1:" + addr.port + "/demo.dispatch", user: "", password: "" },
    passphrase,
  };
  a.update("Shared Accounts");
  const uploaded = await a.api("sync", { ...opts, action: "push", etag: "" });
  await b.api("sync", { ...opts, action: "push", etag: "" }, "POST", 409);
  expect(file).not.toMatch(/Shared Accounts|device-alpha|private-header/);
  const payload = await openBundle(file, passphrase);
  expect(JSON.stringify(payload)).not.toMatch(/device-alpha|private-header|private-tenant|networkMode/);
  const data = await b.api("sync", { ...opts, action: "pull" });
  const incoming = { ...data.bundle, preserveLocal: true, expectedRevision: data.revision };
  await b.api("config/import/preview", incoming);
  b.update("Concurrent change");
  await b.api("config/import", incoming, "POST", 409);
  const again = await b.api("sync", { ...opts, action: "pull" });
  await b.api("config/import", { ...again.bundle, preserveLocal: true, expectedRevision: again.revision });
  expect(b.app.store.getUpstream("one")).toMatchObject({
    name: "Shared Accounts",
    apiKey: "device-beta",
    networkMode: "direct",
    customHeaders: { "X-Project": "private-header" },
  });
  const latest = await b.api("sync", { ...opts, action: "push", etag: again.etag });
  await a.api("sync", { ...opts, action: "push", etag: uploaded.etag }, "POST", 409);
  // An external writer changes bytes but a filesystem-backed DAV server reuses
  // its validator. The current Dispatch revision is bound to both.
  const fresh = await a.api("sync", { ...opts, action: "pull" });
  expect(fresh.etag).toBe(latest.etag);
  expect(fresh.etag).not.toBe(etag);
  const oldContents = file;
  file = (await b.api("sync", { action: "export", passphrase })).content;
  expect(file).not.toBe(oldContents);
  expect(file.length).toBe(oldContents.length);
  const external = file;
  await a.api("sync", { ...opts, action: "push", etag: fresh.etag }, "POST", 409);
  await a.api("sync", { ...opts, action: "push", etag }, "POST", 409);
  expect(file).toBe(external);
  etag = "";
  await a.api("sync", { ...opts, action: "push", etag: fresh.etag }, "POST", 409);
  missingStatus = 403;
  await a.api("sync", { ...opts, action: "push", etag: "" }, "POST", 400);
  expect(writes).toBe(2);
  expect(attempts).toBe(2);
}, 15000);
it("keeps balance per key across reordering, discards stale or unknown readings and never follows redirects", async () => {
  const { root } = await fixture();
  let time = Date.now(),
    hits = 0,
    fail = false;
  const balances = new Balances(
    root,
    "test",
    () => time,
    async (url, init) => {
      expect(url).toBe("https://mock.invalid/balance");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer first");
      hits++;
      return Response.json(fail ? {} : { plan: { remaining: "4.5" } });
    },
  );
  const a = { ...provider("first"), apiKeys: ["first", "second"] };
  balances.sync([a]);
  const rule = {
    id: a.id,
    keyIndex: 0,
    path: "/balance",
    field: "plan.remaining",
    resetField: "",
    unit: "USD",
    threshold: 5,
    auto: true,
  };
  balances.configure(rule);
  balances.configure({ ...rule, keyIndex: 1, path: "", value: 0 });
  await balances.refreshDue();
  await balances.refreshDue();
  expect(hits).toBe(1);
  expect(balances.list()[0]).toMatchObject({ low: true, remaining: 4.5 });
  expect(balances.read(a.id, 1)?.exhausted).toBe(true);
  balances.sync([{ ...a, apiKey: "second", apiKeys: ["second", "first"] }]);
  expect(balances.read(a.id, 0)?.exhausted).toBe(true);
  expect(balances.read(a.id, 1)?.remaining).toBe(4.5);
  fail = true;
  time += 3600001;
  await balances.refreshDue();
  expect(hits).toBe(2);
  expect(balances.read(a.id, 1)).toBeUndefined();
  time += 86400000;
  expect(balances.read(a.id, 0)).toBeUndefined();
  balances.sync([{ ...a, baseUrl: "https://different.invalid" }]);
  expect(balances.list().some((r) => r.rule)).toBe(false);
});

it("backs up drifted Antigravity settings and restores only the official connection", async () => {
  const { api, path, root } = await fixture();
  const original = { userSettings: { theme: "first" }, external: { retained: true } };
  writeFileSync(path, JSON.stringify(original));
  await api("takeover/apply", {});
  const managed = JSON.parse(readFileSync(path, "utf8"));
  const changed = { ...managed, userSettings: { theme:"new" }, future: [1, 2, 3] };
  writeFileSync(path, JSON.stringify(changed));
  const review = await api("takeover/status");
  expect(review.status).toBe("external_drift");
  expect(review.currentGatewayUrl).toBe(review.bridgeUrl);
  await api("takeover/restore", {source:"previous", expected:review.currentSha256}, "POST", 409);
  await api("takeover/restore", {source:"official", expected:true}, "POST", 400);
  const newer = JSON.stringify({...changed, lastEdit:"after preview"});
  writeFileSync(path, newer);
  for (const source of ["official","baseline","previous"]) {
    await api("takeover/restore", {source, expected:review.currentSha256}, "POST", 409);
    expect(readFileSync(path, "utf8")).toBe(newer);
  }
  const latest = await api("takeover/status");
  expect(latest.backups.length).toBe(review.backups.length);
  const result = await api("takeover/restore", {source:"official", expected:latest.currentSha256});
  expect(result).toMatchObject({status:"unmanaged",gatewayEnabled:false});
  expect(JSON.parse(readFileSync(path,"utf8"))).toEqual({
    userSettings:{theme:"new"}, external:original.external, future:[1,2,3], lastEdit:"after preview",
  });
  const saved = result.backups.find((item: {sha256:string}) => item.sha256 === latest.currentSha256);
  expect(readFileSync(join(root,"backups",saved.filename),"utf8")).toBe(newer);
  expect(JSON.parse(readFileSync(join(root,"backups","baseline-original.json"),"utf8"))).toEqual(original);
});

it("signals only the request that actually changed Antigravity settings", async () => {
  const { app, path, api } = await fixture();
  const send = async (endpoint: string, body: unknown, method = "POST", code = 200) => {
    const res = await fetch("http://127.0.0.1:" + app.port + "/admin/" + endpoint, {
      method, headers: { "x-dispatch-admin-token": app.adminToken, "Content-Type": "application/json", Origin: "null" },
      body: JSON.stringify(body),
    });
    await res.json();
    expect(res.status).toBe(code);
    expect(res.headers.get("access-control-expose-headers")).toContain("x-dispatch-antigravity-changed");
    return res.headers.get("x-dispatch-antigravity-changed");
  };
  const routes = app.store.getRoutes();
  expect(await send("routes", routes, "PUT")).toBeNull();
  expect(await send("takeover/apply", {})).toBe("1");
  expect(await send("takeover/apply", {})).toBeNull();
  const slot = routes.slots[0]!;
  slot.targets[0]!.model = "different-internal-name";
  expect(await send("routes", routes, "PUT")).toBeNull();
  slot.displayName = "Changed label";
  expect(await Promise.all([
    send("routes", routes, "PUT"),
    send("takeover/preview", {}),
  ])).toEqual(["1", null]);
  expect(await send("routes", routes, "PUT")).toBeNull();
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), changed: true }));
  slot.displayName = "Local only";
  expect(await send("routes", routes, "PUT")).toBeNull();
  expect(await send("takeover/restore", { source: "official", expected: "stale" }, "POST", 409)).toBeNull();
  expect(await send("takeover/restore", { source: "official" })).toBe("1");
  writeFileSync(path, '{"changed":true}');
  expect(await send("takeover/restore", { source: "official" })).toBeNull();
  for (const client of ["codex", "claude-desktop"]) {
    expect(await api("client-runtime?client=" + client)).toEqual({ busy: false, running: true });
    expect(await api("client-restart", { client, launchOnly: true })).toMatchObject({ simulated: true, restarted: false });
  }
  expect(await api("antigravity/runtime")).toEqual({ busy: false, running: true });
  expect(await api("antigravity/restart", {})).toMatchObject({ simulated: true, restarted: false });
});

it("does not restart while another request is still being processed", async () => {
  const { app, api } = await fixture();
  const { request } = await import("node:http");
  const req = request("http://127.0.0.1:" + app.port + "/admin/config/import/preview", {
    method: "POST", headers: { Authorization: "Bearer " + app.adminToken, "Content-Type": "application/json" },
  });
  req.on("error", () => {});
  try {
    req.write("{");
    await expect.poll(() => app.activeRequests).toBe(1);
    expect(await api("antigravity/runtime")).toMatchObject({ busy: true });
    expect(await api("client-restart", { client: "codex" })).toMatchObject({ busy: true, restarted: false });
    expect(await api("antigravity/restart", {})).toMatchObject({ busy: true, restarted: false });
  } finally { req.destroy(); }
  await expect.poll(() => app.activeRequests).toBe(0);
  expect(await api("antigravity/restart", {})).toMatchObject({ simulated: true });
});
