import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type UpstreamProfile } from "../src/index.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function readGrid(image: string): string {
  const png = Buffer.from(image, "base64");
  if (png.readUInt32BE(16) === 1 && png.readUInt32BE(20) === 1) return "One pixel";
  let cursor = 8;
  while (cursor < png.length) {
    const length = png.readUInt32BE(cursor);
    if (png.toString("ascii", cursor + 4, cursor + 8) === "IDAT") {
      const rows = inflateSync(png.subarray(cursor + 8, cursor + 8 + length));
      return [16, 48, 80].flatMap(y => [16, 48, 80].map(x => "RGBY"[rows[y * 97 + x + 1]!])).join("");
    }
    cursor += length + 12;
  }
  throw new Error("Missing image grid");
}

type OpenAIReply = (answer: string, cap: number) => { status?: number; body: unknown };

async function fixture(solve = true, finishReason = "STOP", openAIReply?: OpenAIReply, format = (answer: string) => answer) {
  const dataDir = await mkdtemp(join(tmpdir(), "dispatch-vision-probe-"));
  const hits: Array<{ model: string; hasImage: boolean; tools:boolean; cap?: number }> = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("content-type", "application/json");
    if (openAIReply) {
      const { model, messages, max_tokens: cap, tools } = JSON.parse(raw) as {
        model: string;
        messages: Array<{ content: Array<{ image_url?: { url: string } }> }>;
        max_tokens: number;
        tools?: unknown;
      };
      const image = messages.flatMap(message => message.content).find(part => part.image_url)?.image_url?.url;
      hits.push({ model, hasImage: !!image, tools: !!tools, cap });
      const reply = openAIReply(image ? readGrid(image.split(",")[1]!) : "", cap);
      res.statusCode = reply.status ?? 200;
      if (reply.status === 429) res.setHeader("retry-after", "35");
      res.end(JSON.stringify(reply.body));
      return;
    }
    const body = JSON.parse(raw) as GenAIRequestBody;
    const parts = body.contents?.flatMap(content => content.parts) ?? [];
    const image = parts.find(part => part.inlineData)?.inlineData?.data;
    const received = parts.flatMap(part => part.text ?? []).join("\n");
    const relayed = /(?:^|\n)([RGBY]{9})(?:\n|$)/.exec(received)?.[1];
    const text = solve && image ? format(readGrid(image)) : relayed ?? "OK";
    const model = /models\/([^:]+)/.exec(req.url ?? "")?.[1] ?? "";
    hits.push({ model, tools: !!body.tools, hasImage: !!image, cap: body.generationConfig?.maxOutputTokens });
    res.end(JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
    }));
  }).listen(0, "127.0.0.1");
  await once(mock, "listening");
  const address = mock.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  const upstream: UpstreamProfile = {
    id: "visual", name: "Vision Fixture", protocol: openAIReply ? "openai" : "google-native",
    apiKey: "fixture-vision-key", enabled: true, networkMode: "direct",
    baseUrl: "http://127.0.0.1:" + address.port, defaultModel: "visual-model", sanitizer: DEFAULT_SANITIZER_FLAGS,
  };
  const primary = { ...upstream, id: "text", name: "Primary Fixture", defaultModel: "fixture-text", apiKey: "fixture-text-key" };
  const visionTarget = { upstreamId: upstream.id, model: "visual-model" };
  const slot = { slotId: "chat", displayName: "Fixture Chat", supportsImages: true, maxTokens: 4096, maxOutputTokens: 256, targets: [visionTarget] };
  const server = createDispatchServer({ port: 0, dataDir, sandbox: true, configPath: join(dataDir, "local.json") });
  cleanup.push(async () => {
    await server.stop();
    mock.closeAllConnections();
    await new Promise<void>(resolve => mock.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  server.store.setUpstreams({ version: 1, upstreams: [upstream, primary] });
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [slot] });
  await server.start();
  const admin = (path: string, method = "GET", body?: unknown) => fetch("http://127.0.0.1:" + server.port + "/admin/" + path, {
    method,
    headers: { authorization: "Bearer " + server.adminToken, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const probe = (multimodal: boolean) => admin("probe", "POST", { slotId: slot.slotId, multimodal });
  return { server, hits, upstream, primary, slot, visionTarget, admin, probe };
}

it("allows reasoning before the grid answer while respecting slot limits and keeping text probes small", async () => {
  const { probe, hits, slot, server } = await fixture();
  await probe(true);
  server.store.setRoutes({
    version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, maxOutputTokens: 1024 }],
  });
  await probe(true);
  await probe(false);
  expect(hits.map(hit => hit.cap)).toEqual([256, 768, 16]);
});

it("records native vision only after the image-dependent challenge is answered and carries it across a text-only probe", async () => {
  const { probe, hits, admin } = await fixture();
  expect(await (await probe(true)).json()).toMatchObject({
    ok: true, capabilities: { visionAccepted: true, visionStatus: "native_verified" },
    persistedCapability: { supportsImages: true, imageEvidence: "verified" },
  });
  expect(await (await probe(false)).json()).toMatchObject({
    ok: true, capabilities: { visionAccepted: false, visionStatus: "not_tested" },
    persistedCapability: { supportsImages: true, imageEvidence: "verified" },
  });
  expect(await (await admin("capabilities")).json()).toMatchObject({
    records: [{ upstreamId: "visual", supportsImages: true, imageEvidence: "verified" }],
  });
  expect(hits.map(hit => hit.hasImage)).toEqual([true, false]);
});

it("distinguishes a generic HTTP 200 and placeholder delivery without recording positive evidence", async () => {
  const { probe, hits, server, upstream } = await fixture(false);
  expect(await (await probe(true)).json()).toMatchObject({
    ok: true, capabilities: { visionAccepted: false, visionStatus: "inconclusive" },
    persistedCapability: { supportsImages: false },
  });
  const placeholder = { ...upstream, sanitizer: { ...upstream.sanitizer, downgradeImagesToText: true } };
  server.store.setUpstreams({ version: 1, upstreams: [placeholder] });
  expect(await (await probe(true)).json()).toMatchObject({
    ok: true, capabilities: { visionAccepted: false, visionStatus: "omitted" },
  });
  expect(hits.map(hit => hit.hasImage)).toEqual([true, false]);
});

it("verifies the relay end to end without teaching the pool that its text primary saw the image", async () => {
  const { probe, hits, primary, visionTarget, slot, server, admin } = await fixture();
  const primaryTarget = { upstreamId: primary.id, model: primary.defaultModel };
  const relay = { id: "image-role", kind: "vision" as const, visionMode: "relay" as const, target: visionTarget };
  server.store.setRoutes({
    version: 1, defaultSlotId: slot.slotId, slots: [{
      ...slot, kind: "orchestrator", supportsImages: false, targets: [primaryTarget],
      synergy: { enabled: true, auxiliaryRoles: [relay] },
    }],
  });
  expect(await (await probe(true)).json()).toMatchObject({
    ok: true, capabilities: { visionAccepted: false, visionStatus: "relayed_verified" },
    persistedCapability: { upstreamId: "text", supportsImages: false },
  });
  expect(hits).toMatchObject([{ model: "visual-model", hasImage: true }, { model: "fixture-text", hasImage: false, cap: 256 }]);
  const dry = await admin("synergy/probe", "POST", { slotId: slot.slotId, live: false });
  expect(await dry.json()).toMatchObject({ ok: true, results: [{ visionStatus: "not_tested" }, { visionStatus: "not_tested" }] });
  expect(hits).toHaveLength(2);
  const live = await admin("synergy/probe", "POST", { slotId: slot.slotId });
  expect(await live.json()).toMatchObject({
    ok: true, results: [{ visionStatus: "not_tested" }, { visionStatus: "native_verified" }],
    visionEndToEnd: { ok: true, visionStatus: "relayed_verified" },
  });
  expect(hits).toHaveLength(6);
  expect(hits.slice(2, 4).find(hit => hit.hasImage)?.cap).toBe(256);
});

it("enforces slot budget before sending a probe and keeps the fallback on a primary change", async () => {
  const { probe, hits, primary, upstream, visionTarget, slot, server, admin } = await fixture();
  const report = await (await admin("usage-budget")).json();
  await admin("usage-budget", "PUT", {
    revision: report.revision, policy: { prices: [], slots: [{ slotId: slot.slotId, dailyLimit: 1, onLimit: "stop" }] },
  });
  expect((await probe(true)).status).toBe(402);
  expect((await admin("probe", "POST", { upstreamId: "visual", model: "visual-model", multimodal: true })).status).toBe(402);
  expect(hits).toHaveLength(0);
  server.store.setRoutes({
    version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, visionFallback: visionTarget }],
  });
  const change = await admin("routes/primary", "POST", {
    slotId: slot.slotId, upstreamId: primary.id, previous: slot.targets,
  });
  expect(await change.json()).toMatchObject({ slots: [{ supportsImages: false, visionFallback: visionTarget }] });
  const known = { ...primary, defaultModel: "gpt-4o" };
  server.store.setUpstreams({ version: 1, upstreams: [upstream, known] });
  function resetPrimary() {
    server.store.setRoutes({
      version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, visionFallback: visionTarget }],
    });
  }
  async function promoteKnown() {
    const res = await admin("routes/primary", "POST", {
      slotId: slot.slotId, upstreamId: known.id, previous: slot.targets,
    });
    return res.json();
  }
  resetPrimary();
  // A name-based guess alone is insufficient, even for a known vision family.
  expect(await promoteKnown()).toMatchObject({ slots: [{ supportsImages: false, visionFallback: visionTarget }] });
  expect((await admin("capabilities", "PUT", { upstreamId: known.id, model: known.defaultModel, supportsImages: true })).ok).toBe(true);
  resetPrimary();
  expect(await promoteKnown()).toMatchObject({ slots: [{ supportsImages: true, visionFallback: visionTarget }] });
  expect((await admin("capabilities", "PUT", { upstreamId: known.id, model: known.defaultModel, supportsImages: false })).ok).toBe(true);
  resetPrimary();
  expect(await promoteKnown()).toMatchObject({ slots: [{ supportsImages: false, visionFallback: visionTarget }] });
});

it("does not recommend a model from an explicitly truncated grid answer", async () => {
  const { probe } = await fixture(true, "MAX_TOKENS");
  expect(await (await probe(true)).json()).toMatchObject({
    visionIssue: "truncated",
    capabilities: { visionAccepted: false, visionStatus: "inconclusive" },
    persistedCapability: { supportsImages: false },
  });
});

it("tests a text-only slot with an isolated challenge, without enabling it or sending to its backup", async () => {
  const { server, probe, slot, hits, primary } = await fixture();
  const disabled = { ...slot, supportsImages: false, targets: [...slot.targets, {upstreamId:primary.id, model:primary.defaultModel}] };
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [disabled] });
  const response = await probe(true);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    visionDirect:true, capabilities:{visionStatus:"native_verified"}, persistedCapability:{imageEvidence:"verified"},
  });
  expect(hits).toMatchObject([{ model:"visual-model", hasImage:true, cap:256 }]);
  expect(server.store.getRoutes().slots[0]?.supportsImages).toBe(false);
});

it("limits an editor test to its selected model and uses no tool declarations or implicit route", async () => {
  const { admin, slot, hits, primary } = await fixture();
  const payload = { slotId:slot.slotId, model:primary.defaultModel, upstreamId:primary.id, multimodal:true, visionOnly:true };
  const test = (extra:object) => admin("probe","POST",{...payload,...extra});
  expect((await test({upstreamId:undefined})).status).toBe(400);
  expect((await test({model:"  "})).status).toBe(400);
  expect((await test({slotId:"missing"})).status).toBe(404);
  expect(hits).toHaveLength(0);
  const r=await test({});
  expect(await r.json()).toMatchObject({visionDirect:true, persistedCapability:{model:"fixture-text",imageEvidence:"verified"}});
  expect(hits).toMatchObject([{model:"fixture-text", hasImage:true, tools:false}]);
});

it("does not overwrite previous tool, thought or timing observations on an image-only editor test", async () => {
  const { admin, slot } = await fixture();
  const input = { upstreamId:"visual", model:"visual-model" };
  expect((await admin("capabilities", "PUT", {...input,supportsTools:true,supportsThinking:true})).status).toBe(200);
  const before = (await (await admin("capabilities")).json()).records[0];
  const result = await admin("probe","POST",{...input,slotId:slot.slotId,multimodal:true,visionOnly:true});
  expect(await result.json()).toMatchObject({
    visionDirect:true, capabilities:{visionStatus:"native_verified"},
    persistedCapability:{imageEvidence:"verified",supportsTools:true,supportsThinking:true,verifiedAt:before.verifiedAt},
  });
});

it("keeps the billed truncation from a single editor POST and permits a successful manual retest", async () => {
  let truncated = true;
  const { admin, hits, server, slot, upstream } = await fixture(true, "STOP", (answer, cap) => ({
    body: {
      model: upstream.defaultModel,
      choices: [{
        message: truncated ? { reasoning_content: "Reasoning only" } : { content: answer },
        finish_reason: truncated ? "length" : "stop",
      }],
      usage: { prompt_tokens: 23, completion_tokens: cap, total_tokens: 23 + cap },
    },
  }));
  server.store.setUpstreams({ version: 1, upstreams: [{ ...upstream, continuationMode: "quick" }] });
  const input = { upstreamId: upstream.id, model: upstream.defaultModel, slotId: slot.slotId, multimodal: true, visionOnly: true };
  const first = await admin("probe", "POST", input);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    capabilities: { visionStatus: "inconclusive" }, usage: { totalTokenCount: 279 },
  });
  expect(hits).toEqual([{ model: upstream.defaultModel, hasImage: true, tools: false, cap: 256 }]);
  truncated = false;
  const second = await admin("probe", "POST", input);
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({
    capabilities: { visionStatus: "native_verified" }, persistedCapability: { imageEvidence: "verified" },
  });
  expect(hits).toHaveLength(2);
});

it.each([
  [400, "Please use max_completion_tokens"],
  [429, "Requests per minute limit exceeded"],
] as const)("keeps the original HTTP %s from a single editor POST", async (status, message) => {
  const { admin, hits, server, slot, upstream } = await fixture(true, "STOP", () => ({
    status, body: { error: { message } },
  }));
  server.store.setUpstreams({ version: 1, upstreams: [{ ...upstream, apiKeys: ["fixture-vision-backup"] }] });
  const response = await admin("probe", "POST", {
    upstreamId: upstream.id, model: upstream.defaultModel, slotId: slot.slotId, multimodal: true, visionOnly: true,
  });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code: status } });
  expect(hits).toHaveLength(1);
});

it("checks a saved primary once and enables native delivery only after a verified answer", async () => {
  const { admin, hits, server, slot, visionTarget } = await fixture();
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, supportsImages: false }] });
  const { revision } = await (await admin("routes?versioned=1")).json();
  const payload = { ...visionTarget, slotId: slot.slotId, multimodal: true, visionOnly: true, autoVisionRevision: revision };
  expect((await admin("probe", "POST", { ...payload, model: "unselected" })).status).toBe(409);
  expect((await admin("probe", "POST", { ...payload, autoVisionRevision: "old" })).status).toBe(409);
  expect(hits).toHaveLength(0);
  expect(await (await admin("probe", "POST", payload)).json()).toMatchObject({
    autoVision: "enabled", visionDirect: true, persistedCapability: { imageOnly: true, imageEvidence: "verified" },
  });
  expect(server.store.getRoutes().slots[0]?.supportsImages).toBe(true);
  expect((await admin("probe", "POST", payload)).status).toBe(409);
  expect(hits).toEqual([{ model: visionTarget.model, cap: 256, hasImage: true, tools: false }]);
});

it("coalesces inconclusive automatic checks, preserves settings and allows manual retests", async () => {
  const { admin, hits, server, slot, visionTarget } = await fixture(false);
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, supportsImages: false }] });
  const { revision } = await (await admin("routes?versioned=1")).json();
  const payload = { ...visionTarget, slotId: slot.slotId, multimodal: true, visionOnly: true };
  const results = await Promise.all([1, 2].map(async () => (await admin("probe", "POST", {
    ...payload, autoVisionRevision: revision,
  })).json()));
  expect(results.map(r => r.autoVision).sort()).toEqual(["skipped", "unchanged"]);
  expect(results.find(r => r.ok)?.visionIssue).toBe("format");
  expect(hits).toHaveLength(1);
  expect(server.store.getRoutes().slots[0]?.supportsImages).toBe(false);
  expect((await admin("probe", "POST", payload)).ok).toBe(true);
  expect(hits).toHaveLength(2);
});

it("skips automatic detection when the user has a manual preference", async () => {
  const { admin, hits, server, slot, visionTarget } = await fixture();
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot, supportsImages: false }] });
  await admin("capabilities", "PUT", { ...visionTarget, supportsImages: false });
  const { revision } = await (await admin("routes?versioned=1")).json();
  const res = await admin("probe", "POST", { ...visionTarget, slotId: slot.slotId, multimodal: true, visionOnly: true, autoVisionRevision: revision });
  expect(await res.json()).toMatchObject({ autoVision: "skipped" });
  expect(hits).toHaveLength(0);
});

it("reads separated grid rows but never extracts a guess from free-form text", async () => {
  const rows = await fixture(true, "STOP", undefined, code => code.toLowerCase().match(/.../g)!.join(",\n"));
  expect(await (await rows.probe(true)).json()).toMatchObject({ capabilities: { visionAccepted: true } });
  const commentary = await fixture(true, "STOP", undefined, code => "Answer " + code);
  expect(await (await commentary.probe(true)).json()).toMatchObject({ visionIssue: "format", capabilities: { visionAccepted: false } });
  const wrong = await fixture(true, "STOP", undefined, code => (code.startsWith("R") ? "G" : "R") + code.slice(1));
  expect(await (await wrong.probe(true)).json()).toMatchObject({ visionIssue: "mismatch", capabilities: { visionAccepted: false } });
});

it("does not overwrite a slot edited while automatic detection was in flight", async () => {
  const f = await fixture(true, "STOP", undefined, answer => {
    f.server.store.setRoutes({ version: 1, defaultSlotId: f.slot.slotId, slots: [{...f.slot, targets: [
      { upstreamId: f.primary.id, model: f.primary.defaultModel },
    ], supportsImages: false }] });
    return answer;
  });
  f.server.store.setRoutes({ version: 1, defaultSlotId: f.slot.slotId, slots: [{ ...f.slot, supportsImages: false }] });
  const { revision } = await (await f.admin("routes?versioned=1")).json();
  const res = await f.admin("probe", "POST", { ...f.visionTarget, slotId: f.slot.slotId, multimodal: true, visionOnly: true, autoVisionRevision: revision });
  expect(await res.json()).toMatchObject({ autoVision: "unchanged" });
  expect(f.server.store.getRoutes().slots[0]).toMatchObject({ supportsImages: false, targets: [{upstreamId:f.primary.id}] });
});

it("allows reasoning models to finish the text probe without exceeding a lower slot limit", async () => {
  const { server, slot, hits, probe, visionTarget } = await fixture();
  const thinking = { ...slot, targets: [{ ...visionTarget, model: "deepseek-v4-1-flash-fixture" }] };
  const configure = (maxOutputTokens: number) => server.store.setRoutes({
    version: 1, defaultSlotId: slot.slotId, slots: [{ ...thinking, maxOutputTokens }],
  });
  configure(1024);
  await probe(false);
  configure(42);
  await probe(false);
  expect(hits.map(hit => hit.cap)).toEqual([512, 42]);
});

it("scopes the last test to the slot and its credentials, without persisting UI metadata in routes", async () => {
  const { server, slot, admin, upstream, primary } = await fixture();
  const current = async () => (await admin("routes?versioned=1")).json();
  const original = await current();
  const key = original.probeKeys.chat;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(original)).not.toContain(upstream.apiKey);
  const renamed = await admin("routes", "PUT", {
    ...original, slots: [{ ...original.slots[0], displayName: "New label" }], probeKeys: { chat: "forged" },
  });
  expect(renamed.status).toBe(200);
  expect((await renamed.json()).probeKeys.chat).toBe(key);
  expect(server.store.getRoutes()).not.toHaveProperty("probeKeys");
  server.store.setUpstreams({ version: 1, upstreams: [{ ...upstream, name: "New name" }, { ...primary, apiKey: "unrelated" }] });
  expect((await current()).probeKeys.chat).toBe(key);
  server.store.setUpstreams({ version: 1, upstreams: [{ ...upstream, apiKey: "fixture-replacement" }, primary] });
  const changed = (await current()).probeKeys.chat;
  expect(changed).not.toBe(key);
  server.store.setRoutes({ version: 1, defaultSlotId: slot.slotId, slots: [{ ...slot,
    targets: [{ upstreamId: upstream.id, model: "a-different-model" }] }] });
  expect((await current()).probeKeys.chat).not.toBe(changed);
});

it("keeps the slot ID and updates only automatic names on a quick provider switch", async () => {
  const {slot, server, admin, primary, upstream, hits} = await fixture();
  const routes = { version: 1, defaultSlotId: slot.slotId } as const;
  const switchTo = async (upstreamId: string) => {
    const previous = server.store.getRoutes().slots[0]!.targets;
    const result = await admin("routes/primary", "POST", { slotId: slot.slotId, previous, upstreamId });
    expect(result.status).toBe(200);
    const saved = await result.json();
    expect(saved.defaultSlotId).toBe(slot.slotId);
    expect(saved.slots[0].slotId).toBe(slot.slotId);
    return saved.slots[0];
  };
  server.store.setRoutes({ ...routes, slots: [{ ...slot, displayName: upstream.defaultModel }] });
  const changed = await switchTo(primary.id);
  expect(changed.displayName).toBe(primary.defaultModel);
  expect(changed.targets).toEqual([{upstreamId:primary.id, model:primary.defaultModel}]);
  expect((await switchTo(upstream.id)).displayName).toBe(upstream.defaultModel);

  // Even if the next model matches a legacy alias, it must stay custom from then on.
  server.store.setRoutes({ ...routes, slots: [{ ...slot, displayName: primary.defaultModel }] });
  expect(await switchTo(primary.id)).toMatchObject({ displayName: primary.defaultModel, nameMode: "custom" });
  expect((await switchTo(upstream.id)).displayName).toBe(primary.defaultModel);
  expect(hits).toEqual([]);
});

it("uses verified global vision for the client catalog, combined probe and live image, never for text",async()=>{
  const {server,hits,primary,visionTarget,slot,probe,upstream}=await fixture();
  const text={...slot,supportsImages:false,targets:[{upstreamId:primary.id,model:primary.defaultModel!}]};
  const routes={version:1,defaultSlotId:"chat",slots:[text],fallbacks:{vision:visionTarget}};
  const catalog=async()=>{
    const response=await fetch("http://127.0.0.1:"+server.port+"/v1/codex/models",{
      headers:{authorization:"Bearer "+server.clientToken}});
    return (await response.json()).models[0].input_modalities;
  };
  expect((await probe(true)).ok).toBe(true);
  server.store.setRoutes(routes);
  expect(await catalog()).toEqual(["text","image"]);
  hits.length=0;
  expect(await (await probe(true)).json()).toMatchObject({capabilities:{visionStatus:"relayed_verified"}});
  expect(hits.map(h=>[h.model,h.hasImage])).toEqual([["visual-model",true],["fixture-text",false]]);
  await probe(false);
  expect(hits.slice(2).map(h=>h.model)).toEqual(["fixture-text"]);
  const wire = await fetch("http://127.0.0.1:"+server.port+"/v1beta/models/chat:generateContent",{
    method:"POST",headers:{"content-type":"application/json","x-agy-bridge-token":server.bridgeToken},
    body:JSON.stringify({contents:[{role:"user",parts:[{text:"describe"},{inlineData:{mimeType:"image/png",
      data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="}}]}]})
  });
  expect(wire.status).toBe(200);
  expect(server.inspector.list().at(-1)?.sanitizations.some(a=>a.rule==="global_vision")).toBe(true);
  expect(hits.slice(3).map(h=>[h.model,h.hasImage])).toEqual([["visual-model",true],["fixture-text",false]]);
  expect(server.store.getRoutes().slots[0]?.visionFallback).toBeUndefined();
  server.store.setRoutes({...routes,slots:[{...text,inheritVision:false}]});
  expect(await catalog()).toEqual(["text"]);
  server.store.setRoutes(routes);
  server.store.setUpstreams({version:1,upstreams:[{...upstream,apiKey:"a-different-credential"},primary]});
  expect(await catalog()).toEqual(["text"]);
});
