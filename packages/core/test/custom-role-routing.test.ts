import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createDispatchServer, DEFAULT_SANITIZER_FLAGS,
  type AuxiliaryRole, type GenAIRequestBody, type RoutesConfig, type UpstreamProfile,
} from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const target = (model: string) => ({ upstreamId: model, model });
const custom = (id: string, matchKeywords?: string[], label?: string): AuxiliaryRole =>
  ({ id, kind: "custom", target: target(id), matchKeywords, label });
const migration = custom("migration", ["Db-Migrate", "数据库迁移"], "Schema reviewer");
const fixtureImage = {
  type: "image_url",
  image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl2sAAAAASUVORK5CYII=" },
};

async function setup(roles: AuxiliaryRole[]) {
  const received: Array<{ model: string; body: GenAIRequestBody }> = [];
  const upstream = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body: GenAIRequestBody = JSON.parse(Buffer.concat(chunks).toString());
      const model = req.url?.match(/\/models\/([^:]+):/)?.[1] ?? "";
      received.push({ model, body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: model }] }, finishReason: "STOP" }],
      }));
    })().catch(() => res.writeHead(500).end());
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  cleanups.push(() => new Promise<void>(resolve => {
    upstream.close(() => resolve());
    upstream.closeAllConnections();
  }));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture server address");

  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-role-routing-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const gateway = createDispatchServer({
    dataDir, port: 0, watch: false,
    configPath: join(dataDir, "fixture-config.json"), ccSwitchLiveStatePath: join(dataDir, "fixture-switch.json"),
  });
  cleanups.push(() => gateway.stop());
  const upstreams: UpstreamProfile[] = ["primary", ...roles.map(role => role.target.upstreamId)].map(id => ({
    id, name: id, protocol: "google-native", baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "fixture-only", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  }));
  gateway.store.setUpstreams({ version: 1, upstreams });
  await gateway.start();

  const url = "http://127.0.0.1:" + gateway.port;
  const post = (path: string, body: unknown, headers: Record<string, string>, method = "POST") => fetch(url + path, {
    method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const admin = (path: string, body: unknown, method?: string) =>
    post("/admin/" + path, body, { authorization: "Bearer " + gateway.adminToken }, method);
  const routes: RoutesConfig = {
    version: 1, defaultSlotId: "role-fixture",
    slots: [{
      slotId: "role-fixture", displayName: "Role Fixture", kind: "orchestrator",
      maxTokens: 65_536, maxOutputTokens: 8192, supportsImages: true,
      targets: [target("primary")], synergy: { enabled: true, auxiliaryRoles: roles },
    }],
  };
  const save = async () => {
    const response = await admin("routes", routes, "PUT");
    expect(response.status, await response.text()).toBe(200);
  };
  await save();
  const credential = await fetch(url + "/admin/client-key", { headers: { authorization: "Bearer " + gateway.adminToken } });
  expect(credential.status).toBe(200);
  const { key } = await credential.json();
  const chat = async (messages: unknown[]) => {
    const start = received.length;
    const response = await post("/v1/chat/completions", { model: "role-fixture", messages },
      { authorization: "Bearer " + key });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    const requests = received.slice(start);
    expect(requests).toHaveLength(1);
    expect(body.choices[0]?.message.content).toBe(requests[0]!.model);
    return requests[0]!.model;
  };
  return { received, save, chat, admin, gateway };
}

const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });

it("routes saved keywords through Chat Completions with literal, case-insensitive matching on the latest user message", async () => {
  const { chat } = await setup([migration]);
  const cases = [
    { messages: [user("Schema reviewer")], model: "primary" },
    { messages: [user("migration")], model: "primary" },
    { messages: [user("Apply DB-MIGRATE now")], model: "migration" },
    { messages: [user("执行数据库迁移预演")], model: "migration" },
    { messages: [user("db-migrateX")], model: "migration" },
    { messages: [user("Should we migrate the database?")], model: "primary" },
    { messages: [user("db-migrate"), assistant("OK."), user("Show the result")], model: "primary" },
    { messages: [{ role: "system", content: "db-migrate" }, user("Continue"), assistant("db-migrate")], model: "primary" },
    { messages: [user([{ type: "text", text: "db-" }, { type: "text", text: "migrate" }])], model: "primary" },
  ];
  for (const { messages, model } of cases) {
    expect(await chat(messages), JSON.stringify(messages)).toBe(model);
  }
});

it("routes overlapping roles in saved order while giving the active vision role priority", async () => {
  const shared = custom("shared", ["db-migrate"]);
  const worker: AuxiliaryRole = { id: "worker", kind: "executor", target: target("worker") };
  const vision: AuxiliaryRole = { id: "vision", kind: "vision", target: target("vision") };
  const roles = [migration, shared, worker, vision];
  const { chat, save } = await setup(roles);
  expect(await chat([user("db-migrate")])).toBe("migration");
  roles.splice(0, 2, shared, migration);
  await save();
  expect(await chat([user("db-migrate")])).toBe("shared");
  const tool = { role: "tool", tool_call_id: "fixture-call", content: "db-migrate" };
  const call = {
    role: "assistant", tool_calls: [{ id: "fixture-call", type: "function", function: { name: "fixture", arguments: "{}" } }],
  };
  expect(await chat([user("db-migrate"), call, tool])).toBe("worker");
  expect(await chat([user([{ type: "text", text: "db-migrate" }, fixtureImage])])).toBe("vision");
  roles.splice(2, 1);
  await save();
  expect(await chat([user("db-migrate"), call, tool])).toBe("primary");
});

it("distinguishes a successful direct group probe from keyword reachability", async () => {
  const { chat, admin, received } = await setup([
    migration, custom("shadowed", ["db-migrate"]), custom("dormant", undefined, "Dormant reviewer"),
  ]);
  expect(await chat([user("db-migrate")])).toBe("migration");
  expect(await chat([user("Dormant reviewer")])).toBe("primary");
  const start = received.length;
  const response = await admin("synergy/probe", { slotId: "role-fixture" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true,
    results: expect.arrayContaining([
      expect.objectContaining({ roleId: "shadowed", ok: true, model: "shadowed" }),
      expect.objectContaining({ roleId: "dormant", label: "Dormant reviewer", ok: true, model: "dormant" }),
    ]),
  });
  expect(received.slice(start).map(({ model }) => model).sort()).toEqual(["dormant", "migration", "primary", "shadowed"]);
});

it("filters an unverified text role for image input and lets an explicitly configured fast tier take precedence", async () => {
  const { chat, admin, gateway } = await setup([
    migration, custom("summary", ["summarize the conversation"]), custom("fast"),
  ]);
  const imageTurn = [user([{ type: "text", text: "db-migrate" }, fixtureImage])];
  expect(await chat(imageTurn)).toBe("primary");
  expect(gateway.inspector.list()[0]?.sanitizations).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "synergy_routed", detail: expect.stringContaining("migration") }),
    expect.objectContaining({ rule: "image_route_skipped" }),
  ]));
  const summary = [user("Summarize the conversation")];
  expect(await chat(summary)).toBe("summary");
  const response = await admin("capability-sidecars", {
    fast: { mode: "custom", upstreamId: "fast", model: "fast" },
  }, "PUT");
  expect(response.status, await response.text()).toBe(200);
  expect(await chat(summary)).toBe("fast");
  expect(gateway.inspector.list().at(-1)?.sanitizations).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "synergy_routed", detail: expect.stringContaining("summary") }),
    expect.objectContaining({ rule: "fast_tier_routed" }),
  ]));
});
