import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type UpstreamProtocol } from "../src/index.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const blob = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const unsupported = "The selected model does not support image inputs.";

function answerGrid(data: string): string {
  const png = Buffer.from(data, "base64");
  for (let offset = 8; offset + 8 < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      const pixels = inflateSync(png.subarray(offset + 8, offset + 8 + length));
      return [16, 48, 80].flatMap(y => [16, 48, 80].map(x => "RGBY"[pixels[y * 97 + x + 1]!])).join("");
    }
    offset += length + 12;
  }
  throw new Error("Missing challenge grid");
}

async function setup(route: "single" | "group" | "relay" = "single", protocol: UpstreamProtocol = "google-native") {
  const dataDir = await mkdtemp(join(tmpdir(), "dispatch-vision-rejection-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const hits: Array<{ model: string; hasImage: boolean }> = [];
  const rejectImage = new Set<string>();
  let reply = { status: 200, message: "", gate: undefined as Promise<unknown> | undefined };
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as GenAIRequestBody & { model?: string };
    const image = body.contents?.flatMap(turn => turn.parts).find(part => part.inlineData)?.inlineData?.data;
    const model = body.model ?? /models\/([^:]+)/.exec(req.url ?? "")?.[1] ?? "";
    hits.push({ model, hasImage: !!image || /"type":"(?:image_url|input_image|image)"/.test(raw) });
    const { status, message, gate } = image === blob && rejectImage.has(model)
      ? { status: 422, message: unsupported, gate: reply.gate } : reply;
    await gate;
    res.setHeader("content-type", "application/json");
    res.statusCode = status;
    res.end(JSON.stringify(status !== 200 ? { error: { message } } : {
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [
        { text: image && image !== blob ? answerGrid(image) : "OK" },
      ] } }],
    }));
  }).listen(0, "127.0.0.1");
  await once(mock, "listening");
  cleanup.push(async () => {
    mock.closeAllConnections();
    await new Promise<void>(resolve => mock.close(() => resolve()));
  });
  const address = mock.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback port");
  const gateway = createDispatchServer({
    port: 0, dataDir, sandbox: true, watch: false, configPath: join(dataDir, "local.json"),
  });
  cleanup.push(() => gateway.stop());
  const upstreams = ["visual", "text"].map(id => ({
    id, name: id, enabled: true, baseUrl: "http://127.0.0.1:" + address.port,
    protocol, networkMode: "direct" as const, apiKey: "fixture-" + id,
    sanitizer: DEFAULT_SANITIZER_FLAGS, defaultModel: id,
  }));
  gateway.store.setUpstreams({ version: 1, upstreams });
  const visionTarget = { upstreamId: "visual", model: "visual" };
  gateway.store.setRoutes({ version: 1, defaultSlotId: "chat", slots: [{
    slotId: "chat", displayName: "Fixture", maxTokens: 4096, maxOutputTokens: 768,
    supportsImages: route === "single",
    targets: route === "single" ? [visionTarget] : [{ upstreamId: "text", model: "text" }],
    ...(route === "relay" ? { visionFallback: visionTarget } : {}),
    ...(route === "group" ? { kind: "orchestrator", synergy: { enabled: true, auxiliaryRoles: [
      { id: "vision", kind: "vision", visionMode: "route", target: visionTarget },
    ] } } : {}),
  }] });
  await gateway.start();
  const base = "http://127.0.0.1:" + gateway.port;
  const admin = (path: string, method = "GET", body?: unknown) => fetch(base + "/admin/" + path, {
    method, headers: { authorization: "Bearer " + gateway.adminToken, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const probe = () => admin("probe", "POST", { upstreamId: "visual", model: "visual", multimodal: true });
  const send = (image = true, stream = false) => fetch(base + "/v1beta/models/chat:" + (stream ? "streamGenerateContent" : "generateContent"), {
    method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: "Answer the user." }] },
      contents: [{ role: "user", parts: image
        ? [{ inlineData: { mimeType: "image/png", data: blob } }] : [{ text: "Hello" }] }],
    }),
  });
  const records = async () => (await (await admin("capabilities")).json()).records;
  const manual = (supportsImages: boolean) =>
    admin("capabilities", "PUT", { upstreamId: "visual", model: "visual", supportsImages });
  return { gateway, upstreams, hits, probe, send, records, manual, rejectImage, admin,
    respond(status: number, message = "", gate?: Promise<unknown>) { reply = { status, message, gate }; } };
}

it.each(["global", "custom"] as const)("uses native vision first, then one %s reader on the first rejection", async choice => {
  const { gateway, hits, probe, send, admin, rejectImage } = await setup();
  const reader = {upstreamId:"text",model:"reader"};
  const other = {upstreamId:"text",model:"other"};
  for (const target of [reader,other]) {
    expect((await admin("probe","POST",{ ...target,multimodal:true })).status).toBe(200);
  }
  expect((await probe()).status).toBe(200);
  const routes = gateway.store.getRoutes();
  if (choice === "custom") routes.slots[0]!.visionFallback = reader;
  routes.fallbacks = {vision:choice === "custom" ? other : reader, failure:other};
  gateway.store.setRoutes(routes);
  hits.length=0;
  expect((await send()).status).toBe(200);
  expect(hits).toEqual([{model:"visual",hasImage:true}]);
  rejectImage.add("visual");
  hits.length=0;
  expect((await send()).status).toBe(200);
  expect(hits).toEqual([{model:"visual",hasImage:true},{model:"reader",hasImage:true},{model:"visual",hasImage:false}]);
  const record = gateway.inspector.list().at(-1)!;
  expect(record.failoverAttempts).toMatchObject([{model:"visual",statusCode:422}]);
  expect(record.billing?.map(c=>c.statusCode)).toEqual([422,200,200]);
  const rules=record.sanitizations.map(a=>a.rule);
  expect(rules).toEqual(expect.arrayContaining(["image_rejected","vision_relayed"]));
  expect(rules.includes("global_vision")).toBe(choice === "global");
  expect((await (await admin("error-logs")).json()).entries).toContainEqual(expect.objectContaining({id:record.id}));
  hits.length=0;
  expect((await send()).status).toBe(200);
  expect(hits).toEqual([{model:"visual",hasImage:false}]);
});

it("never tries a global reader after custom failure, malformed attachments or opt-out",async()=>{
  const { gateway, hits, probe, send, admin, rejectImage, respond, manual }=await setup();
  const reader={upstreamId:"text",model:"reader"};
  await admin("probe","POST",{ ...reader,multimodal:true });
  await probe();
  const routes=gateway.store.getRoutes();
  routes.fallbacks={vision:reader,failure:reader};
  gateway.store.setRoutes(routes);
  hits.length=0;
  respond(400,"Unsupported image MIME type");
  expect((await send()).status).toBe(400);
  expect(hits).toHaveLength(1);
  respond(200);
  rejectImage.add("visual");
  routes.slots[0]!.inheritVision=false;
  gateway.store.setRoutes(routes);
  expect((await send()).status).toBe(422);
  await manual(true);
  routes.slots[0]!.visionFallback={upstreamId:"text",model:"custom"};
  rejectImage.add("custom");
  gateway.store.setRoutes(routes);
  expect((await send()).status).toBe(422);
  expect(hits.map(h=>h.model)).toEqual(["visual","visual","visual","custom"]);
});

it.each(["single", "group", "relay"] as const)("revokes verified evidence from a %s image POST and allows a direct retest", async route => {
  const { gateway, hits, probe, send, records, respond } = await setup(route);
  expect(await (await probe()).json()).toMatchObject({ persistedCapability: { imageEvidence: "verified" } });
  respond(422, unsupported);
  const rejected = await send();
  expect(rejected.status).toBe(422);
  expect((await rejected.json()).error.message).toContain("vision fallback");
  expect(await records()).toMatchObject([{ imageEvidence: "rejected", supportsImages: false }]);
  expect(gateway.inspector.list().at(-1)?.sanitizations).toContainEqual(expect.objectContaining({ rule: "image_rejected" }));
  expect((await send()).status).toBe(400);
  expect(hits).toEqual([{ model: "visual", hasImage: true }, { model: "visual", hasImage: true }]);
  respond(200);
  expect(await (await probe()).json()).toMatchObject({ persistedCapability: { imageEvidence: "verified", supportsImages: true } });
});

it("changes only image evidence for direct rejection and respects manual image overrides", async () => {
  const { hits, probe, manual, records, respond } = await setup();
  await manual(false);
  respond(400, unsupported);
  expect((await probe()).status).toBe(400);
  expect(await records()).toMatchObject([{ imageEvidence: "manual", supportsImages: false }]);
  await manual(true);
  expect((await probe()).status).toBe(400);
  expect(await records()).toMatchObject([{ imageEvidence: "rejected", supportsImages: false }]);
  await manual(true);
  expect(await records()).toMatchObject([{ imageEvidence: "manual", supportsImages: true }]);
  expect(hits).toHaveLength(2);
});

it("ignores attachment, authorization and text-only errors", async () => {
  const { probe, send, records, respond } = await setup();
  expect((await probe()).status).toBe(200);
  for (const message of [
    "Unsupported image MIME type", "Image URL could not be downloaded", "Image dimensions are too large",
    "The model does not support image URLs",
    "The model does not support images in tool results",
    "This model does not support images in streaming mode",
    "The model does not support image format TIFF", "Unexpected field image_url. This content block only accepts text.",
  ]) {
    respond(400, message);
    expect((await send()).status).toBe(400);
  }
  respond(401, unsupported);
  expect((await send()).status).toBe(401);
  respond(400, unsupported);
  expect((await send(false)).status).toBe(400);
  expect(await records()).toMatchObject([{ imageEvidence: "verified", supportsImages: true }]);
});

it.each(["openai", "anthropic", "openai-responses"] as const)(
  "recognizes image rejection before %s can attempt compatibility retries",
  async protocol => {
    const { send, manual, hits, records, respond } = await setup("single", protocol);
    await manual(true);
    respond(400, unsupported + " stream_options include_usage");
    const response = await send(true, true);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("vision fallback");
    expect(hits).toEqual([{ model: "visual", hasImage: true }]);
    expect(await records()).toMatchObject([{ imageEvidence: "rejected" }]);
  },
);

it.each(["manual override", "credential change"] as const)("discards a delayed rejection after a concurrent %s", async change => {
  const { gateway, upstreams, hits, probe, send, records, respond, manual } = await setup();
  expect((await probe()).status).toBe(200);
  const { promise, resolve } = Promise.withResolvers<void>();
  respond(400, unsupported, promise);
  const pending = send();
  try {
    await expect.poll(() => hits.length).toBe(2);
    if (change === "manual override") await manual(true);
    else gateway.store.setUpstreams({ version: 1, upstreams: upstreams.map(upstream => ({
      ...upstream, apiKey: upstream.apiKey + "-new",
    })) });
  } finally {
    resolve();
  }
  expect((await pending).status).toBe(400);
  expect(await records()).toMatchObject([change === "manual override"
    ? { imageEvidence: "manual", supportsImages: true } : { supportsImages: false }]);
  expect((await records())[0].imageEvidence).not.toBe("rejected");
});

it("keeps newer rejection evidence when a previously started visual challenge completes successfully", async () => {
  const { hits, probe, send, records, respond } = await setup();
  expect((await probe()).status).toBe(200);
  const { promise, resolve } = Promise.withResolvers<void>();
  respond(200, "", promise);
  const pending = probe();
  try {
    await expect.poll(() => hits.length).toBe(2);
    respond(400, unsupported);
    expect((await send()).status).toBe(400);
  } finally {
    resolve();
  }
  expect(await (await pending).json()).toMatchObject({
    capabilities: { visionStatus: "inconclusive" },
    persistedCapability: { imageEvidence: "rejected", supportsImages: false },
  });
  expect(await records()).toMatchObject([{ imageEvidence: "rejected", supportsImages: false }]);
});
