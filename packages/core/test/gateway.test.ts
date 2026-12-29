import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicToGenAI } from "../src/adapters/inbound.js";
import { genaiBody } from "../src/routes/http.js";
import {
  buildAnthropicRequest, buildOpenAIRequest, buildOpenAIResponsesRequest, classifyModelNoise, createDispatchServer,
  DEFAULT_SANITIZER_FLAGS, executeAdapter, executeWithFailover, dispatchFetch,
  type AdapterContext, type GenAIRequestBody, type GenAIStreamFrame, type RoutesConfig, type TopologyContext, type UpstreamProfile,
} from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
const testKey = "fixture-upstream-key";
const banner = Buffer.from("fixture-image").toString("base64");
const tools = [{ functionDeclarations: [{
  name: "update_steps",
  parameters: { type: "OBJECT", properties: { steps: { type: "ARRAY", maxItems: "12", items: { type: "STRING" } } } },
}] }];
const multimodal: GenAIRequestBody = {
  contents: [{ role: "user", parts: [{ text: "Inspect image" }, { inlineData: { mimeType: "image/png", data: banner } }] }],
  tools,
};

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function emit(res: ServerResponse, payloads: unknown[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const payload of payloads) res.write("data: " + JSON.stringify(payload) + "\r\n\r\n");
  res.end();
}

async function mock(
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      await handler(req, res, raw ? JSON.parse(raw) : {});
    })().catch(() => res.writeHead(500).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing mock address");
  return "http://127.0.0.1:" + address.port;
}

function profile(id: string, protocol: UpstreamProfile["protocol"], baseUrl: string): UpstreamProfile {
  return { id, name: id, protocol, baseUrl, apiKey: testKey, enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS } };
}

function routes(...targets: string[]): RoutesConfig {
  return {
    version: 1, defaultSlotId: "dispatch",
    slots: [{
      slotId: "dispatch", displayName: "Dispatch", maxTokens: 100_000, maxOutputTokens: 24_000,
      supportsImages: true, effortVariants: [{ effort: "high" }],
      targets: targets.map(upstreamId => ({ upstreamId, model: "remote-" + upstreamId })),
    }],
  };
}

async function setup(upstreams: UpstreamProfile[], routeConfig = routes(...upstreams.map(upstream => upstream.id)), watch = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-gateway-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const gateway = createDispatchServer({
    dataDir, port: 0, watch, configPath: join(dataDir, "fixture-config.json"),
    ccSwitchLiveStatePath: join(dataDir, "fixture-switch.json"),
  });
  cleanups.push(() => gateway.stop());
  gateway.store.setRoutes(routeConfig);
  gateway.store.setUpstreams({ version: 1, upstreams });
  await gateway.start();
  const url = "http://127.0.0.1:" + gateway.port;

  function generate(body: GenAIRequestBody, model = "dispatch", operation = "streamGenerateContent", headers = {}, signal?: AbortSignal) {
    return fetch(url + "/v1beta/models/" + model + ":" + operation, {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal,
    });
  }

  function admin(path: string, method = "GET", body?: unknown) {
    return fetch(url + "/admin/" + path, {
      method, headers: { authorization: "Bearer " + gateway.adminToken }, body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  return { gateway, url, dataDir, generate, admin };
}

async function authorizeBackup(gateway: ReturnType<typeof createDispatchServer>, upstreamId: string) {
  const response = await fetch("http://127.0.0.1:" + gateway.port + "/admin/capabilities", {
    method: "PUT", headers: { authorization: "Bearer " + gateway.adminToken },
    body: JSON.stringify({ upstreamId, model: "remote-" + upstreamId, supportsImages: true }),
  });
  expect(response.status).toBe(200);
}

async function frames(response: Response): Promise<GenAIStreamFrame[]> {
  const raw = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
}

function parts(values: GenAIStreamFrame[]) {
  return values.flatMap(value => value.candidates?.flatMap(candidate => candidate.content?.parts ?? []) ?? []);
}

function openAIAnswer(text: string) {
  return { choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] };
}

describe("Dispatch gateway", () => {
  it.each([
    [2048, "low", 1024], [4096, "max", 2048], [1024, "low", 0], [1025, "max", 0],
  ] as const)("reserves answer space within the responsive %i output budget", (limit, effort, expected) => {
    const u = { ...profile("shared", "anthropic", "https://fixture.invalid"), thoughtPolicy: "responsive" as const };
    const request = buildAnthropicRequest("unknown", { ...multimodal, generationConfig: { maxOutputTokens: limit } },
      true, u, { effort }, []);
    expect(request.max_tokens).toBe(limit);
    expect(request.thinking).toEqual(expected ? { type: "enabled", budget_tokens: expected } : { type: "disabled" });
  });

  it.each([0, 512, 4096])("honors responsive thinking constraints when the explicit budget is %i", thinkingBudget => {
    const u = { ...profile("shared", "anthropic", "https://fixture.invalid"), thoughtPolicy: "responsive" as const };
    const request = buildAnthropicRequest("unknown", { ...multimodal,
      generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget } } }, false, u, {}, []);
    expect(request.max_tokens).toBe(4096);
    expect(request.thinking).toEqual(thinkingBudget < 1024 ? { type: "disabled" } : { type: "enabled", budget_tokens: 2048 });
  });

  it("uses the smallest slot, target and provider cap, keeping a compatible explicit thinking budget", async () => {
    const sent: Record<string, unknown>[] = [];
    const url = await mock((_req, res, body) => {
      sent.push(body);
      emit(res, [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" } }]);
    });
    const u = profile("shared", "anthropic", url);
    u.thoughtPolicy = "responsive";
    u.sanitizer.maxOutputTokensCap = 5000;
    const route = routes("shared");
    route.slots[0]!.maxOutputTokens = 3000;
    route.slots[0]!.targets[0]!.maxOutputTokensCap = 6000;
    const { generate } = await setup([u], route);
    await frames(await generate({ ...multimodal,
      generationConfig: { maxOutputTokens: 8000, thinkingConfig: { thinkingBudget: 1800 } } }));
    expect(sent[0]).toMatchObject({ max_tokens: 3000, thinking: { budget_tokens: 1800 } });
  });

  it("streams OpenAI multimodal tools, repairs legacy schemas, retries and replays turn-two reasoning", async () => {
    const received: Array<Record<string, unknown>> = [];
    const upstreamUrl = await mock((req, res, body) => {
      received.push(body);
      expect(req.url).toBe("/v1/chat/completions");
      expect(req.headers.authorization).toBe("Bearer " + testKey);
      if (body.stream_options) {
        res.writeHead(400).end(JSON.stringify({ error: "stream_options.include_usage is unsupported" }));
      } else if (received.length === 2) {
        emit(res, [
          { choices: [{ delta: { content: "<thi" } }] },
          { choices: [{ delta: { content: "nk>internal</think>Checking " } }] },
          { choices: [{ delta: { reasoning_content: "more reasoning", tool_calls: [{ index: 0, id: "provider-tool-call-001", function: { name: "update_steps", arguments: '{"steps":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '["done"],}' } }] }, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
        ]);
      } else emit(res, [openAIAnswer("Done.")]);
    });
    const openai = profile("openai", "openai", upstreamUrl);
    openai.sanitizer.maxOutputTokensCap = 600;
    const { generate, gateway, admin } = await setup([openai]);
    const body = { ...multimodal, generationConfig: { maxOutputTokens: 1000 } };
    const first = await frames(await generate(body, "dispatch@high"));
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ stream_options: { include_usage: true } });
    expect(received[1]).toMatchObject({
      model: "remote-openai", max_tokens: 600, reasoning_effort: "high",
      messages: [{ role: "user", content: [
        { type: "text", text: "Inspect image" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + banner } },
      ] }],
      tools: [{ function: { parameters: { type: "object", properties: { steps: { type: "array", maxItems: 12 } } } } }],
    });
    expect(received[1]).not.toHaveProperty("stream_options");
    const modelParts = parts(first);
    expect(modelParts.filter(part => part.thought).map(part => part.text)).toEqual(["internal", "more reasoning"]);
    expect(first.at(-1)?.usageMetadata?.totalTokenCount).toBe(8);
    const call = modelParts.find(part => part.functionCall)?.functionCall;
    expect(call).toMatchObject({ id: "provider-tool-call-001", args: { steps: ["done"] } });
    const second = await frames(await generate({
      ...body,
      contents: [
        ...multimodal.contents!,
        { role: "model", parts: modelParts },
        { role: "user", parts: [{ functionResponse: { name: "update_steps", id: call?.id, response: { ok: true } } }] },
      ],
    }, "dispatch@high"));
    expect(parts(second)).toMatchObject([{ text: "Done." }]);
    const messages = received.at(-1)?.messages as Array<Record<string, unknown>>;
    const assistant = messages[1];
    expect(assistant).toMatchObject({ role: "assistant", reasoning_content: "internalmore reasoning" });
    const historyCall = (assistant?.tool_calls as Array<{ id: string }>)[0];
    expect(historyCall?.id).toBe("provider-tool-call-001");
    expect(messages[2]).toMatchObject({ role: "tool", tool_call_id: historyCall?.id });
    const entries = gateway.inspector.list();
    expect(entries[0]?.inboundSummary).toMatchObject({ imageCount: 1, mimes: ["image/png"] });
    expect(JSON.stringify(entries)).not.toContain(banner);
    expect(entries[0]?.sanitizations.map(event => event.rule)).toEqual(expect.arrayContaining([
      "schema_int64_coerced", "stream_options_downgraded", "think_tag_extracted", "tool_json_salvaged",
    ]));
    const masked = await (await admin("upstreams")).text();
    expect(masked).toContain("apiKeyMasked");
    expect(masked).not.toContain(testKey);
  });

  it("streams Anthropic thinking, signatures and tools while merging turns and enforcing the thinking budget", async () => {
    let received: Record<string, unknown> | undefined;
    const upstreamUrl = await mock((req, res, body) => {
      received = body;
      expect(req.url).toBe("/v1/messages");
      expect(req.headers["x-api-key"]).toBe(testKey);
      expect(req.headers["anthropic-version"]).toBe("2023-06-01");
      emit(res, [
        { type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "test-signature" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "update_steps", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"steps":["ok"]}' } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
        { type: "message_stop" },
      ]);
    });
    const { generate } = await setup([profile("anthropic", "anthropic", upstreamUrl)]);
    const result = await frames(await generate({
      ...multimodal, systemInstruction: { parts: [{ text: "Be concise." }] },
      contents: [...multimodal.contents!, { role: "user", parts: [{ text: "One more instruction." }] }],
      generationConfig: { maxOutputTokens: 50, temperature: 0.2 },
    }, "dispatch@high"));
    expect(received).toMatchObject({
      model: "remote-anthropic", system: "Be concise.", max_tokens: 16_385,
      thinking: { type: "enabled", budget_tokens: 16_384 },
      messages: [{ role: "user", content: [
        { type: "text", text: "Inspect image" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: banner } },
        { type: "text", text: "One more instruction." },
      ] }],
      tools: [{ name: "update_steps", input_schema: { properties: { steps: { maxItems: 12 } } } }],
    });
    expect(received).not.toHaveProperty("temperature");
    expect(parts(result)).toEqual([
      { text: "Inspecting", thought: true },
      { text: "", thought: true, thoughtSignature: "test-signature" },
      { functionCall: { id: "toolu_1", name: "update_steps", args: { steps: ["ok"] } } },
    ]);
    expect(result.at(-1)).toMatchObject({
      candidates: [{ finishReason: "STOP" }], usageMetadata: { totalTokenCount: 18 },
    });
  });

  it("passes native GenAI requests through while stripping Bearer and using the target model", async () => {
    const observed: Array<{ url?: string; auth?: string; key: unknown; body: unknown }> = [];
    const answer = { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "native" }] } }] };
    const upstreamUrl = await mock((req, res, body) => {
      observed.push({ url: req.url, auth: req.headers.authorization, key: req.headers["x-goog-api-key"], body });
      if (req.url?.includes("streamGenerateContent")) emit(res, [answer]);
      else if (req.url?.includes("countTokens")) res.end(JSON.stringify({ totalTokens: 17 }));
      else res.end(JSON.stringify(answer));
    });
    const native = profile("native", "google-native", upstreamUrl);
    native.sanitizer.maxOutputTokensCap = 200;
    const { generate, gateway } = await setup([native]);
    const body = { ...multimodal, generationConfig: { maxOutputTokens: 300, thinkingConfig: { thinkingBudget: 128 } } };
    expect(await frames(await generate(body, "dispatch@high", "streamGenerateContent", {
      authorization: "Bearer fixture-client-placeholder",
    }))).toEqual([answer]);
    expect(observed[0]).toEqual({
      url: "/v1beta/models/remote-native:streamGenerateContent?alt=sse", auth: undefined, key: testKey,
      body: { ...body, generationConfig: { ...body.generationConfig, maxOutputTokens: 200 } },
    });
    expect(gateway.inspector.list()[0]?.sanitizations.map(event => event.rule)).toContain("google_bearer_stripped");
    expect(await (await generate(multimodal, "dispatch", "generateContent")).json()).toEqual(answer);
    expect(await (await generate(multimodal, "dispatch", "countTokens")).json()).toEqual({ totalTokens: 17 });
  });

  it("keeps pruned screenshot notices out of native Gemini tool attachments", async () => {
    const sent: GenAIRequestBody[] = [];
    const url = await mock((_req, res, body) => {
      sent.push(body);
      emit(res, [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }]);
    });
    const { generate, gateway } = await setup([profile("native", "google-native", url)]);
    const images = Array.from({ length: 21 }, (_, i) => ({
      inlineData: { mimeType: "image/png", data: Buffer.from("image-" + i).toString("base64") },
    }));
    const first = { id: "first", name: "inspect" };
    const second = { id: "second", name: "inspect" };
    const screenshots = [
      { role: "model", parts: [{ functionCall: first }, { functionCall: second }] },
      { role: "user", parts: [
        { functionResponse: { ...first, response: { ok: true }, parts: images.slice(0, 16) } },
        { functionResponse: { ...second, response: { output: "done" }, parts: images.slice(16) } },
      ] },
    ];
    await frames(await generate({ contents: [
      ...screenshots,
      { role: "model", parts: [{ text: "Screenshots reviewed" }] },
      { role: "user", parts: [{ text: "Continue" }] },
    ] }));
    expect(gateway.inspector.list()[0]?.sanitizations).toContainEqual(
      expect.objectContaining({ rule: "history_images_pruned", count: 17 }),
    );
    const results = sent[0]?.contents?.[1]?.parts.map(p => p.functionResponse);
    expect(results?.[0]).not.toHaveProperty("parts");
    expect(results?.[0]).toMatchObject({ ...first, response: { ok: true } });
    expect(JSON.stringify(results?.[0]?.response).match(/Earlier image #\d+ omitted/g)).toHaveLength(16);
    expect(results?.[1]).toMatchObject({ ...second, response: { output: "done" } });
    expect(JSON.stringify(results?.[1]?.response)).toContain("Earlier image #17 omitted");
    expect(results?.[1]?.parts).toEqual(images.slice(17));
    // The same batch is protected in full while it is still the current tool result.
    await frames(await generate({ contents: screenshots }));
    const active = sent[1]?.contents?.[1]?.parts.flatMap(p => p.functionResponse?.parts ?? []);
    expect(active).toEqual(images);
  });

  it.each(["generateContent", "countTokens"])("keeps tool text with its native Gemini result for %s", async operation => {
    const sent: GenAIRequestBody[] = [];
    const url = await mock((_req, res, body) => {
      sent.push(body);
      res.end(JSON.stringify(operation === "countTokens" ? { totalTokens: 23 } : { candidates: [] }));
    });
    const { generate } = await setup([profile("native", "google-native", url)]);
    const file = { fileData: { mimeType: "application/pdf", fileUri: "https://fixture.invalid/report.pdf" } };
    const image = { inlineData: { mimeType: "image/png", data: banner } };
    const result = { error: "read failed", output: { text: "original" }, attachmentText: "from tool" };
    const response = await generate({ contents: [{ role: "user", parts: [
      { text: "continue" },
      { functionResponse: { name: "read", response: result, parts: [
        { text: "before" }, file, { text: "after" }, image,
      ] } },
      { functionResponse: { name: "run", response: "finished" } },
    ] }] }, "dispatch", operation);
    expect(response.status).toBe(200);
    const sentParts = sent[0]?.contents?.[0]?.parts;
    expect(sentParts?.[0]).toEqual({ text: "continue" });
    const read = sentParts?.[1]?.functionResponse;
    expect(read?.parts).toEqual([file, image]);
    expect(read?.response).toMatchObject(result);
    expect(JSON.stringify(read?.response)).toMatch(/before.*after/);
    expect(sentParts?.[2]?.functionResponse).toEqual({ name: "run", response: { output: "finished" } });
  });

  it("normalizes native Gemini media aliases and leaves shared tool history untouched", async () => {
    const sent: GenAIRequestBody[] = [];
    const url = await mock((_req, res, body) => {
      sent.push(body);
      res.end(JSON.stringify({ candidates: [] }));
    });
    const file = { file_data: { mime_type: "application/pdf", file_uri: "https://fixture.invalid/file" } };
    const image = { inline_data: { mime_type: "image/png", data: banner, display_name: "preview" } };
    const body = genaiBody({ contents: [{ role: "user", parts: [
      { functionResponse: { name: "read", response: { preview: { $ref: "preview" } }, parts: [image, { text: "label" }] } },
      { function_response: { name: "fetch", response: { ok: true }, parts: [{ text: "report" }, file] } },
    ] }] });
    const original = structuredClone(body);
    await executeAdapter({
      model: "remote", body, upstream: profile("native", "google-native", url),
      options: {}, isStream: false, signal: new AbortController().signal, audits: [],
      onFirstChunk() {}, async writeSse() {},
    });
    expect(body).toEqual(original);
    expect(sent[0]?.contents?.[0]?.parts).toEqual([
      { functionResponse: { name: "read", response: { preview: { $ref: "preview" }, attachmentText: "label" },
        parts: [{ inlineData: { mimeType: "image/png", data: banner, displayName: "preview" } }] } },
      { functionResponse: { name: "fetch", response: { ok: true, attachmentText: "report" },
        parts: [{ fileData: { mimeType: "application/pdf", fileUri: "https://fixture.invalid/file" } }] } },
    ]);
  });

  it("sends a native thinking level without the conflicting budget", async () => {
    const observed: unknown[] = [];
    const url = await mock((_req, res, body) => {
      observed.push(body.generationConfig);
      res.end(JSON.stringify({ candidates: [] }));
    });
    const { generate } = await setup([profile("native", "google-native", url)]);
    const response = await generate({
      generationConfig: { maxOutputTokens: 64, thinkingConfig: { thinkingLevel: "HIGH", thinkingBudget: 128, includeThoughts: true } },
    }, "dispatch@effort-high", "generateContent");
    expect(response.status).toBe(200);
    expect(observed).toEqual([{ maxOutputTokens: 64, thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } }]);
  });

  it("fails over from HTTP 429 before committing SSE and hot-switches routes over the admin API", async () => {
    let primaryRequests = 0;
    const primary = await mock((_req, res) => {
      primaryRequests++;
      res.writeHead(429).end("rate limit");
    });
    const secondary = await mock((_req, res) => emit(res, [openAIAnswer("secondary")]));
    const { generate, gateway, admin, url, dataDir } = await setup([
      profile("primary", "openai", primary), profile("secondary", "openai", secondary),
    ]);
    await authorizeBackup(gateway, "secondary");
    expect(parts(await frames(await generate(multimodal)))).toMatchObject([{ text: "secondary" }]);
    expect(gateway.inspector.list()[0]).toMatchObject({
      upstreamId: "secondary", failoverAttempts: [{ upstreamId: "primary", statusCode: 429 }],
      sanitizations: expect.arrayContaining([expect.objectContaining({ rule: "failover_triggered" })]),
    });
    expect((await fetch(url + "/admin/routes")).status).toBe(401);
    expect((await admin("routes", "PUT", routes("secondary"))).status).toBe(200);
    if (process.platform !== "win32") {
      expect(statSync(join(dataDir, "routes.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dataDir, "upstreams.json")).mode & 0o777).toBe(0o600);
    }
    expect(parts(await frames(await generate(multimodal)))).toMatchObject([{ text: "secondary" }]);
    expect(primaryRequests).toBe(1);
    const models = await (await fetch(url + "/v1beta/models", { headers: { "x-agy-bridge-token": gateway.bridgeToken } })).json();
    expect(models).toMatchObject({ models: [{ name: "models/dispatch@effort-high" }] });
  });

  it("cancels stalled first-chunk fetches and never falls back after a client frame", async () => {
    let stalledClosed = false;
    const stalled = await mock((_req, res) => { res.on("close", () => { stalledClosed = true; }); });
    const broken = await mock((_req, res) => emit(res, [openAIAnswer("partial"), { error: { message: "late failure" } }]));
    let secondaryRequests = 0;
    const secondary = await mock((_req, res) => {
      secondaryRequests++;
      emit(res, [openAIAnswer("fallback")]);
    });
    const stalledProfile = profile("stalled", "openai", stalled);
    stalledProfile.ttfbTimeoutMs = 80;
    const { generate, gateway } = await setup([
      stalledProfile, profile("secondary", "openai", secondary), profile("broken", "openai", broken),
    ], routes("stalled", "secondary"));
    await authorizeBackup(gateway, "secondary");
    expect((await generate(multimodal)).status).toBe(504);
    expect(gateway.inspector.list()[0]?.failoverAttempts).toHaveLength(0);
    await vi.waitFor(() => expect(stalledClosed).toBe(true));
    gateway.store.setRoutes(routes("broken", "secondary"));
    const result = await frames(await generate(multimodal));
    expect(parts(result)).toMatchObject([{ text: "partial" }]);
    expect(result.at(-1)?.error?.code).toBe(502);
    expect(secondaryRequests).toBe(0);
  });

  it("aborts an upstream stream when a client disconnects", async () => {
    let closed = false;
    const upstreamUrl = await mock((_req, res) => {
      res.once("close", () => { closed = true; });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify(openAIAnswer("first")) + "\n\n");
    });
    const { generate } = await setup([profile("live", "openai", upstreamUrl)]);
    const controller = new AbortController();
    const response = await generate(multimodal, "dispatch", "streamGenerateContent", {}, controller.signal);
    expect(response.status).toBe(200);
    controller.abort();
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it("supports prototype headers, non-streaming OpenAI and disk watch reloads", async () => {
    const seen: string[] = [];
    const upstreamUrl = await mock((req, res, body) => {
      seen.push(String(body.model));
      expect(req.headers.authorization).toBe("Bearer " + testKey);
      res.end(JSON.stringify({ choices: [{ message: { content: "result" }, finish_reason: "stop" }] }));
    });
    const { generate, gateway, dataDir } = await setup([profile("stored", "openai", upstreamUrl)], undefined, true);
    const stateless = await generate(multimodal, "unconfigured@high", "generateContent", {
      "x-upstream-url": upstreamUrl + "/v1/chat/completions", "x-upstream-key": testKey,
    });
    expect(await stateless.json()).toMatchObject({ candidates: [{ content: { parts: [{ text: "result" }] } }] });
    expect(seen).toEqual(["unconfigured"]);
    const config = routes("stored");
    config.slots[0]!.targets[0]!.model = "reloaded";
    const tmp = join(dataDir, "routes.tmp");
    writeFileSync(tmp, JSON.stringify(config), { mode: 0o600 });
    renameSync(tmp, join(dataDir, "routes.json"));
    await vi.waitFor(() => expect(gateway.store.getRoutes()).toEqual(config));
    const response = await generate(multimodal, "dispatch", "generateContent");
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toEqual(["unconfigured", "reloaded"]);
  });
});

describe("Adapter contracts without a TCP listener", () => {
  it("does not infer reasoning replay from disabled Anthropic thinking", () => {
    const upstream = profile("openai", "openai", "http://127.0.0.1/v1");
    const { body } = anthropicToGenAI({
      model: "remote",
      max_tokens: 1024,
      thinking: { type: "disabled" },
      messages: [
        { role: "user", content: "Check" },
        { role: "assistant", content: [{ type: "tool_use", id: "tool1", name: "check", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tool1", content: "ok" }] },
      ],
    });
    const request = buildOpenAIRequest("remote", body, false, upstream, {}, []);
    const assistant = (request.messages as unknown[])[1];
    expect(assistant).toMatchObject({ role: "assistant", tool_calls: [expect.anything()] });
    expect(assistant).not.toHaveProperty("reasoning_content");
    expect(request).not.toHaveProperty("reasoning_effort");
  });

  it("handles OpenAI reasoning replay modes, normalizes turns and places tool images after tool results", () => {
    const upstream = profile("openai", "openai", "http://127.0.0.1/v1");
    const body: GenAIRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "First. " }] },
        { role: "user", parts: [{ text: "Second." }] },
        { role: "model", parts: [] },
        { role: "model", parts: [{ functionCall: { name: "update_steps" } }] },
        { role: "user", parts: [{ functionResponse: {
          name: "update_steps", response: {}, parts: [{ inlineData: { mimeType: "image/png", data: banner } }],
        } }] },
        { role: "user", parts: [{ functionResponse: { name: "orphan", response: { ok: true } } }] },
      ],
    };
    const request = (thinking = false) => buildOpenAIRequest("remote", body, true, upstream, thinking ? { effort: "high" } : {}, []);
    const auto = request(true).messages as Record<string, unknown>[];
    expect(auto.map(message => message.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(auto[0]).toMatchObject({ content: "First. Second." });
    expect(auto[1]).toMatchObject({ reasoning_content: "" });
    expect(auto[3]).toMatchObject({ content: [
      { type: "image_url", image_url: { url: "data:image/png;base64," + banner } },
      { type: "text", text: expect.stringContaining("orphan") },
    ] });
    expect((request().messages as unknown[])[1]).not.toHaveProperty("reasoning_content");
    upstream.sanitizer.preserveReasoningContent = "always";
    expect((request().messages as unknown[])[1]).toHaveProperty("reasoning_content", "");
    upstream.sanitizer.preserveReasoningContent = "strip";
    expect((request(true).messages as unknown[])[1]).not.toHaveProperty("reasoning_content");
  });

  it("replays signed Anthropic thinking and tool results, including nested images", () => {
    const upstream = profile("anthropic", "anthropic", "http://127.0.0.1");
    const body: GenAIRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "Inspect it" }] },
        { role: "model", parts: [
          { text: "thought", thought: true },
          { thought: true, thoughtSignature: "fixture-sig" },
          { functionCall: { name: "photo", id: "fixture-call" } },
        ] },
        { role: "user", parts: [{ functionResponse: {
          name: "photo", id: "fixture-call", response: { done: true },
          parts: [{ inlineData: { mimeType: "image/png", data: banner } }],
        } }] },
      ],
      generationConfig: { thinkingConfig: { thinkingLevel: "high" } },
    };
    const request = buildAnthropicRequest("remote", body, false, upstream, {}, []);
    expect(request).toMatchObject({
      thinking: { budget_tokens: 16384 },
      messages: [
        { role: "user" },
        { role: "assistant", content: [
          { type: "thinking", thinking: "thought", signature: "fixture-sig" },
          { type: "tool_use", id: "fixture-call" },
        ] },
        { role: "user", content: [{ type: "tool_result", content: [
          { type: "text" }, { type: "image", source: { data: banner } },
        ] }] },
      ],
    });
    const messages = request.messages as Array<{ content: Array<{ id?: string; tool_use_id?: string }> }>;
    expect(messages[2]?.content[0]?.tool_use_id).toBe(messages[1]?.content[1]?.id);
  });

  it("translates Anthropic stream events and forwards native bytes with sanitized auth", async () => {
    const calls: Array<{ url: URL; headers: Headers }> = [];
    const native = 'data: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n';
    const messages = [
      { type: "message_start", message: { usage: { input_tokens: 4 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "reason" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "fixture-sig" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "update_steps" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"steps":[]}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return new Response(calls.length === 1
        ? messages.map(message => "data: " + JSON.stringify(message) + "\n\n").join("")
        : native);
    }));
    try {
      const writes: string[] = [];
      const ctx: AdapterContext = {
        body: multimodal, model: "remote@high", isStream: true, options: { effort: "high" },
        upstream: profile("anthropic", "anthropic", "http://127.0.0.1"),
        signal: new AbortController().signal, audits: [], onFirstChunk() {},
        async writeSse(chunk) { writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()); },
      };
      const result = await executeAdapter(ctx);
      expect(result.usage?.totalTokenCount).toBe(7);
      expect(writes.join("")).toContain('"thoughtSignature":"fixture-sig"');
      expect(writes.join("")).toContain('"functionCall":{"name":"update_steps","args":{"steps":[]}}');
      writes.length = 0;
      await executeAdapter({
        ...ctx, upstream: profile("native", "google-native", "http://127.0.0.1"),
        incomingHeaders: new Headers({ authorization: "Bearer fixture-client" }),
      });
      expect(calls[1]?.url.pathname).toBe("/v1beta/models/remote:streamGenerateContent");
      expect(calls[1]?.url.search).toBe("?alt=sse");
      expect(calls[1]?.headers.get("authorization")).toBeNull();
      expect(calls[1]?.headers.get("x-goog-api-key")).toBe(testKey);
      expect(ctx.audits.map(event => event.rule)).toContain("google_bearer_stripped");
      expect(writes.join("")).toBe(native);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("runs failover and adaptive OpenAI retry with the first-chunk callback preceding the first write", async () => {
    const primary = profile("primary", "openai", "http://127.0.0.1:1");
    const secondary = profile("secondary", "openai", "http://127.0.0.1:2");
    const calls: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      calls.push(request);
      if (calls.length === 1) return new Response("rate limit", { status: 429 });
      if (request.stream_options) return new Response("Invalid include_usage", { status: 400 });
      return new Response(
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"nk>idea</think>answer"},"finish_reason":"stop"}]}\n\n',
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const ctx: TopologyContext = {
        requestId: "fixture", slotId: "dispatch", isStream: true,
        body: multimodal, signal: new AbortController().signal, audits: [],
      };
      const writes: string[] = [];
      const attempts = [] as Array<{ upstreamId: string; model: string; statusCode?: number; error: string }>;
      await executeWithFailover(ctx, {
        transformedBody: ctx.body,
        targets: [primary, secondary].map(upstream => ({ model: upstream.id, upstream })),
      }, {
        attempts,
        onFirstChunk() { writes.push("first"); },
        async writeSse(chunk) { writes.push(String(chunk)); },
      });
      expect(calls.map(request => request.model)).toEqual(["primary", "secondary", "secondary"]);
      expect(attempts).toMatchObject([{ upstreamId: "primary", statusCode: 429 }]);
      expect(writes[0]).toBe("first");
      expect(writes[1]).toContain('"text":"idea","thought":true');
      expect(writes[1]).toContain('"text":"answer"');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("OpenAI Responses API", () => {
  it("streams text, separate reasoning deltas, and interleaved tool calls, then replays a nested tool image", async () => {
    const imageUrl = "data:image/png;base64," + banner;
    const usage = { input_tokens: 8, output_tokens: 6, total_tokens: 14 };
    const received: Record<string, unknown>[] = [];
    const upstreamUrl = await mock((req, res, body) => {
      expect(req.url).toBe("/gateway/v1/responses");
      expect(req.headers.authorization).toBe("Bearer " + testKey);
      received.push(body);
      if (received.length === 1) {
        emit(res, [
          { type: "response.reasoning_summary_text.delta", delta: "Summary" },
          { type: "response.reasoning_text.delta", delta: "Reasoning" },
          { type: "response.output_text.delta", delta: "Checking" },
          { type: "response.output_item.added", output_index: 2, item: {
            type: "function_call", id: "fc_1", call_id: "call_first", name: "update_steps", arguments: "",
          } },
          { type: "response.output_item.added", output_index: 3, item: {
            type: "function_call", id: "fc_2", call_id: "call_second", name: "update_steps", arguments: "",
          } },
          { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '{"steps":' },
          { type: "response.function_call_arguments.delta", output_index: 3, item_id: "fc_2", delta: '{"steps":[]}' },
          { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '["inspect"]}' },
          { type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_1" } },
          { type: "response.output_item.done", output_index: 3, item: {
            type: "function_call", id: "fc_2", call_id: "call_second", name: "update_steps", arguments: '{"steps":["final"]}',
          } },
          { type: "response.completed", response: { usage } },
        ]);
      } else {
        emit(res, [
          { type: "response.output_text.delta", delta: "Saw tool image" },
          { type: "response.completed", response: { usage } },
        ]);
      }
    });
    const routeConfig = routes("responses");
    routeConfig.slots[0]!.targets[0]!.maxOutputTokensCap = 64;
    const { generate, gateway } = await setup([profile("responses", "openai-responses", upstreamUrl + "/gateway")], routeConfig);
    const history: GenAIRequestBody = {
      ...multimodal, systemInstruction: { parts: [{ text: "Use tools." }, { text: "Report results." }] },
      generationConfig: { maxOutputTokens: 256 },
    };
    const output = await frames(await generate(history, "dispatch@xhigh"));
    expect(received[0]).toMatchObject({
      model: "remote-responses", stream: true, instructions: "Use tools.\nReport results.",
      max_output_tokens: 64, reasoning: { effort: "high" },
      input: [{ type: "message", role: "user", content: [
        { type: "input_text", text: "Inspect image" }, { type: "input_image", image_url: imageUrl },
      ] }],
      tools: [{ type: "function", name: "update_steps", parameters: {
        type: "object", properties: { steps: { type: "array", maxItems: 12, items: { type: "string" } } },
      } }],
    });
    expect(parts(output)).toEqual([
      { text: "Summary", thought: true }, { text: "Reasoning", thought: true }, { text: "Checking" },
      { functionCall: { id: "call_first", name: "update_steps", args: { steps: ["inspect"] } } },
      { functionCall: { id: "call_second", name: "update_steps", args: { steps: ["final"] } } },
    ]);
    expect(output.at(-1)).toMatchObject({
      candidates: [{ finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 6, totalTokenCount: 14 },
    });

    const next = await frames(await generate({ ...history, contents: [
      ...history.contents!,
      { role: "model", parts: parts(output) },
      { role: "user", parts: [
        { text: "Continue" },
        { functionResponse: { name: "update_steps", id: "call_first", response: { ok: true },
          parts: [{ inlineData: { mimeType: "image/png", data: banner } }] } },
        { functionResponse: { name: "update_steps", response: "done" } },
      ] },
    ] }));
    expect(parts(next)).toEqual([{ text: "Saw tool image" }]);
    expect(received[1]?.input).toMatchObject([
      { type: "message", role: "user" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking" }] },
      { type: "function_call", call_id: "call_first", name: "update_steps", arguments: '{"steps":["inspect"]}' },
      { type: "function_call", call_id: "call_second", name: "update_steps", arguments: '{"steps":["final"]}' },
      { type: "function_call_output", call_id: "call_first", output: [
        { type: "input_text", text: '{"ok":true}' }, { type: "input_image", image_url: imageUrl },
      ] },
      { type: "function_call_output", call_id: "call_second", output: "done" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
    ]);
    expect(gateway.inspector.list()[1]).toMatchObject({ imageCount: 2, protocol: "openai-responses" });
  });

  it.each(["", "/v1/", "/v1/responses/"])("maps a non-streaming result from base URL suffix %s", async suffix => {
    const upstreamUrl = await mock((req, res, body) => {
      expect(req.url).toBe("/v1/responses");
      expect(body.stream).toBe(false);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        status: "completed", error: null,
        output: [
          { type: "reasoning", summary: [{ text: "Internal summary" }] },
          { type: "message", content: [{ type: "output_text", text: "Done" }] },
          { type: "function_call", id: "fc_1", call_id: "call_1", name: "update_steps", arguments: '{"steps":[]}' },
        ],
        usage: { input_tokens: 3, output_tokens: 4 },
      }));
    });
    const { generate } = await setup([profile("responses", "openai-responses", upstreamUrl + suffix)]);
    const response = await generate(multimodal, "dispatch", "generateContent");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [
        { text: "Internal summary", thought: true }, { text: "Done" },
        { functionCall: { id: "call_1", name: "update_steps", args: { steps: [] } } },
      ] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
    });
  });

  it("downgrades direct and tool images and pairs ID-less tool calls with their results", () => {
    const upstream = profile("responses", "openai-responses", "http://localhost");
    upstream.sanitizer.downgradeImagesToText = true;
    const audits: TopologyContext["audits"] = [];
    const image = { inlineData: { mimeType: "image/png", data: banner } };
    const request = buildOpenAIResponsesRequest("test", { contents: [
      { role: "user", parts: [image] },
      { role: "model", parts: [{ functionCall: { name: "inspect" } }] },
      { role: "user", parts: [{ functionResponse: { name: "inspect", response: {}, parts: [image] } }] },
    ] }, true, upstream, {}, audits);
    const input = request.input as Array<{ call_id?: string }>;
    const placeholder = { type: "message", role: "user", content: [{ type: "input_text", text: "[Image omitted: image/png]" }] };
    expect(input).toMatchObject([
      placeholder, { type: "function_call", call_id: expect.stringMatching(/^call_/) },
      { type: "function_call_output", call_id: input[1]?.call_id, output: [{ type: "input_text", text: "{}" }, ...placeholder.content] },
    ]);
    expect(audits.filter(({ rule }) => rule === "image_downgraded")).toHaveLength(2);
  });

  it("returns an explicit Responses 400 for scoped file IDs and untrusted attachment URLs before contacting upstream", async () => {
    const received: unknown[] = [];
    const upstreamUrl = await mock((_req, res, body) => {
      received.push(body);
      res.writeHead(500).end();
    });
    const { gateway, url } = await setup([profile("responses", "openai-responses", upstreamUrl)]);
    for (const [attachment, error] of [
      [{ type: "input_file", file_id: "file-fixture" }, /file_id/],
      [{ type: "input_image", image_url: upstreamUrl + "/image.jpg" }, /public HTTP/],
    ] as const) {
      const response = await fetch(url + "/v1/responses", {
        method: "POST",
        headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" },
        body: JSON.stringify({ model: "dispatch", input: [
          { type: "function_call", call_id: "call_a", name: "capture", arguments: "{}" },
          { type: "function_call_output", call_id: "call_a", output: [attachment] },
        ] }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { message: expect.stringMatching(error) } });
    }
    expect(received).toEqual([]);
  });

  it("calls onFirstChunk once before writing the first SSE frame", async () => {
    const events = [
      { type: "response.created" }, { type: "response.output_text.delta", delta: "Hello" },
      { type: "response.completed", response: {} },
    ];
    vi.stubGlobal("fetch", async () => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("")));
    try {
      const order: string[] = [];
      await executeAdapter({
        model: "remote", body: multimodal, upstream: profile("responses", "openai-responses", "http://127.0.0.1"),
        options: {}, isStream: true, signal: new AbortController().signal, audits: [],
        onFirstChunk() { order.push("first"); },
        async writeSse() { order.push("write"); },
      });
      expect(order).toEqual(["first", "write", "write"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("slot synergy", () => {
  it("routes configured frontend and custom roles in order and keeps primary failover", async () => {
    const requests: string[] = [];
    const url = await mock((_req, res, body) => {
      const model = String(body.model);
      requests.push(model);
      if (model === "remote-frontend") res.writeHead(503).end();
      else emit(res, [openAIAnswer(model)]);
    });
    const config = routes("primary", "frontend");
    config.slots[0]!.synergy = {
      enabled: true,
      auxiliaryRoles: [
        { id: "design", kind: "frontend", target: { upstreamId: "frontend", model: "remote-frontend" } },
        { id: "migrations", kind: "custom", matchKeywords: ["DB-Migrate"], target: { upstreamId: "custom", model: "" } },
      ],
      visionTarget: { upstreamId: "legacy-vision", model: "remote-legacy" },
    };
    const { generate, gateway } = await setup(
      ["primary", "frontend", "custom", "legacy-vision"].map(id => profile(id, "openai", url)), config,
    );
    for (const text of ["Update app.tsx and DB-Migrate", "Fix the CSS", "调整界面", "Run db-migrate", "Build a guide"]) {
      await frames(await generate({ contents: [{ role: "user", parts: [{ text }] }] }));
    }
    await frames(await generate(multimodal));
    expect(requests).toEqual([
      "remote-frontend", "remote-primary", "remote-frontend", "remote-primary",
      "remote-frontend", "remote-primary", "dispatch", "remote-primary", "remote-primary",
    ]);
    expect(gateway.inspector.list()[0]?.sanitizations).toContainEqual({
      rule: "synergy_routed", detail: expect.stringContaining("design"),
    });
    expect(gateway.inspector.list()[3]?.sanitizations).toContainEqual({
      rule: "synergy_routed", detail: expect.stringContaining("migrations"),
    });
  });

  it("probes each configured target even when multiple roles share a match", async () => {
    const observed = new Map<string, GenAIRequestBody>();
    const url = await mock((req, res, body) => {
      observed.set(req.url!.split("/").at(-1)!.split(":")[0]!, body);
      res.end(JSON.stringify({ candidates: [] }));
    });
    const config = routes("primary");
    config.slots[0]!.synergy = {
      enabled: true,
      auxiliaryRoles: [
        { id: "frontend", kind: "frontend", label: "UI specialist", target: { upstreamId: "fixture", model: "react" } },
        { id: "css-review", kind: "custom", matchKeywords: ["CSS"], target: { upstreamId: "fixture", model: "review" } },
        { id: "tools", kind: "executor", target: { upstreamId: "fixture", model: "worker" } },
      ],
    };
    const { admin } = await setup(["primary", "fixture"].map(id => profile(id, "google-native", url)), config);
    const response = await admin("synergy/probe", "POST", { slotId: "dispatch@effort-high" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, slotId: "dispatch", results: [
        { roleId: "orchestrator", kind: "orchestrator", label: "Orchestrator", ok: true, upstreamId: "primary", model: "remote-primary" },
        { roleId: "frontend", kind: "frontend", label: "UI specialist", ok: true, upstreamName: "fixture", model: "react" },
        { roleId: "css-review", kind: "custom", label: "css-review", ok: true, model: "review" },
        { roleId: "tools", kind: "executor", label: "tools", ok: true, model: "worker", latencyMs: expect.any(Number) },
      ],
    });
    expect(observed.get("react")?.contents?.[0]?.parts).toEqual([{ text: "优化 React .tsx 页面 CSS 样式与布局" }]);
    expect(observed.get("review")?.contents?.[0]?.parts).toEqual([{ text: "CSS" }]);
    expect(observed.get("worker")?.contents?.at(-1)?.parts[0]?.functionResponse?.name).toBe("ping_probe");
    expect(observed.size).toBe(4);

    const roles = config.slots[0]!.synergy!.auxiliaryRoles!;
    roles.push({ id: "frontend", kind: "vision", target: { upstreamId: "fixture", model: "duplicate" } });
    expect((await admin("routes", "PUT", config)).status).toBe(400);
  });

  it("scopes configured vision to the latest turn by default and probes its target directly", async () => {
    const requests: string[] = [];
    let probeBody: GenAIRequestBody | undefined;
    const url = await mock((req, res, body: GenAIRequestBody) => {
      const model = req.url?.split("/").at(-1)?.split(":")[0] ?? "";
      requests.push(model);
      if (model === "vision" && body.contents?.length === 1) {
        probeBody = body;
        res.writeHead(503).end();
      } else {
        res.end(JSON.stringify({ candidates: [] }));
      }
    });
    const config = routes("primary");
    config.slots[0]!.synergy = {
      enabled: true,
      auxiliaryRoles: [{ id: "images", kind: "vision", target: { upstreamId: "fixture", model: "vision" } }],
    };
    const { admin, generate } = await setup(["primary", "fixture"].map(id => profile(id, "google-native", url)), config);
    const history: GenAIRequestBody = {
      contents: [...multimodal.contents!, { role: "user", parts: [{ text: "Plan next steps" }] }],
    };
    expect((await generate(history, "dispatch", "generateContent")).status).toBe(200);
    expect(requests).toEqual(["remote-primary"]);
    config.slots[0]!.synergy.auxiliaryRoles![0]!.visionScope = "any";
    expect((await admin("routes", "PUT", config)).status).toBe(200);
    expect((await generate(history, "dispatch", "generateContent")).status).toBe(200);
    expect(requests).toEqual(["remote-primary", "vision"]);

    const probe = await admin("synergy/probe", "POST", { slotId: "dispatch" });
    expect(await probe.json()).toMatchObject({
      ok: false, results: [
        { roleId: "orchestrator", ok: true, model: "remote-primary" },
        { roleId: "images", kind: "vision", ok: false, model: "vision", error: expect.any(String) },
      ],
      visionEndToEnd: { ok: false, visionStatus: "inconclusive" },
    });
    expect(requests.slice(2).sort()).toEqual(["remote-primary", "remote-primary", "vision", "vision"]);
    const image = probeBody?.contents?.[0]?.parts.find(part => part.inlineData)?.inlineData;
    expect(image?.mimeType).toBe("image/png");
    const bytes = Buffer.from(image!.data, "base64");
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([96, 96]);
  });

  it("persists auxiliary targets, prefers vision over tool execution, and preserves primary failover", async () => {
    const requests: string[] = [];
    let failVision = false;
    const upstreamUrl = await mock((_req, res, body) => {
      const model = String(body.model);
      requests.push(model);
      if (failVision && model === "vision-v2") res.writeHead(503).end();
      else emit(res, [openAIAnswer(model)]);
    });
    const config = routes("orchestrator");
    const synergy = {
      enabled: true,
      executorTarget: { upstreamId: "executor", model: "", maxOutputTokensCap: 64 },
      visionTarget: { upstreamId: "vision", model: "vision-v2@high" },
    };
    config.slots[0]!.synergy = synergy;
    const executor = { ...profile("executor", "openai", upstreamUrl), defaultModel: "executor-v2" };
    const vision = profile("vision", "openai", upstreamUrl);
    const orchestrator = profile("orchestrator", "openai", upstreamUrl);
    const { admin, generate, gateway } = await setup([orchestrator, executor, vision], config);
    expect(await (await admin("routes")).json()).toEqual(config);

    const toolTurn: GenAIRequestBody = {
      contents: [
        { role: "model", parts: [{ functionCall: { name: "inspect" } }] },
        { role: "user", parts: [{ functionResponse: { name: "inspect", response: {} } }] },
      ],
    };
    const nestedImage: GenAIRequestBody = {
      contents: [
        toolTurn.contents![0]!,
        { role: "user", parts: [{ functionResponse: { name: "inspect", response: {},
          parts: [{ inlineData: { mimeType: "image/png", data: banner } }] } }] },
      ],
    };
    const planning: GenAIRequestBody = {
      contents: [...toolTurn.contents!, { role: "user", parts: [{ text: "Plan next steps" }] }],
    };

    await frames(await generate(multimodal));
    await frames(await generate(nestedImage));
    await frames(await generate(toolTurn));
    await frames(await generate(planning));
    failVision = true;
    await frames(await generate(multimodal));
    expect(requests).toEqual(["vision-v2", "vision-v2", "executor-v2", "remote-orchestrator", "vision-v2", "remote-orchestrator"]);

    const [direct, nested, tool, normal, fallback] = gateway.inspector.list();
    const visionAudit = { rule: "synergy_routed", detail: "Routed multimodal turn to vision auxiliary target" };
    expect(direct?.sanitizations).toContainEqual(visionAudit);
    expect(nested?.sanitizations).toContainEqual(visionAudit);
    expect(tool?.sanitizations).toContainEqual({ rule: "synergy_routed", detail: "Routed tool-loop turn to executor auxiliary target" });
    expect(normal?.sanitizations).not.toContainEqual(expect.objectContaining({ rule: "synergy_routed" }));
    expect(fallback).toMatchObject({ upstreamId: "orchestrator", failoverAttempts: [{ upstreamId: "vision", statusCode: 503 }] });

    gateway.store.setUpstreams({ version: 1, upstreams: [orchestrator, executor, { ...vision, enabled: false }] });
    const before = requests.length;
    expect((await generate(nestedImage)).status).toBe(400);
    expect(requests).toHaveLength(before);
    config.slots[0]!.synergy!.enabled = false;
    expect((await admin("routes", "PUT", config)).status).toBe(200);
    await frames(await generate(nestedImage));
    expect(requests.at(-1)).toBe("remote-orchestrator");
    config.slots[0]!.synergy!.visionTarget!.maxOutputTokensCap = 0;
    expect((await admin("routes", "PUT", config)).status).toBe(400);
  });
});

describe("admin capability probe", () => {
  it("reports observed calls, thoughts, visible reply text, usage and audit events", async () => {
    const reply = "A".repeat(159) + "B";
    const usage = { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 };
    const url = await mock((_req, res, body) => {
      const hasImage = (body as GenAIRequestBody).contents?.[0]?.parts.some(part => part.inlineData);
      const parts = hasImage
        ? [{ text: "private thought", thought: true }, { text: "  " + reply + " beyond the preview limit  " }, { functionCall: { name: "ping_probe", args: { status: "ok" } } }]
        : [{ text: "  Plain reply  " }];
      res.end(JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts } }], usageMetadata: usage }));
    });
    const native = profile("native", "google-native", url);
    native.sanitizer.maxOutputTokensCap = 32;
    const { admin } = await setup([native]);

    const response = await admin("probe", "POST", { slotId: "dispatch", multimodal: true });
    expect(response.status).toBe(200);
    const result = await response.json() as { totalMs: number };
    expect(result).toMatchObject({
      ok: true, attempts: [], capabilities: { visionAccepted: false, visionStatus: "inconclusive", toolCallSupported: true, thinkingDetected: true },
      replyPreview: reply, usage, sanitizations: expect.arrayContaining([expect.objectContaining({ rule: "max_tokens_clamped" })]),
    });
    expect(Number.isInteger(result.totalMs)).toBe(true);

    const plain = await admin("probe", "POST", { slotId: "dispatch" });
    expect(await plain.json()).toMatchObject({
      capabilities: { visionAccepted: false, visionStatus: "not_tested", toolCallSupported: false, thinkingDetected: false },
      replyPreview: "Plain reply",
    });
  });
});

describe("upstream model discovery", () => {
  it("lists and classifies models using stored or inline credentials without saving inline settings", async () => {
    const requests: Array<{ url?: string; auth?: string; custom?: string | string[] }> = [];
    const ids = ["text-embedding-3-large", "whisper-1", "dall-e-3", "deepseek-flash", "mimo-v2.6-pro"];
    const upstreamUrl = await mock((req, res) => {
      expect(req.method).toBe("GET");
      requests.push({ url: req.url, auth: req.headers.authorization, custom: req.headers["x-fixture"] });
      res.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
    });
    const stored = { ...profile("stored", "openai", upstreamUrl), customHeaders: { "x-fixture": "stored" } };
    const { admin, url, gateway } = await setup([stored]);
    const path = "upstreams/fetch-models";
    const denied = await fetch(url + "/admin/" + path, { method: "POST" });
    expect(denied.status).toBe(401);
    expect((await admin(path, "POST", { upstreamId: "unknown" })).status).toBe(404);
    expect((await admin(path, "POST", { protocol: "unknown", baseUrl: upstreamUrl, apiKey: testKey })).status).toBe(400);

    const models = ids.map((id, index) => ({
      id, displayName: id, category: ["embedding", "audio", "image-gen", "chat", "chat"][index], isNoise: index < 3,
    }));
    for (const input of [
      { upstreamId: "stored" },
      { protocol: "openai-responses", baseUrl: upstreamUrl + "/v1/", apiKey: "inline-test-key", customHeaders: { "x-fixture": "inline" } },
    ]) {
      const result = await admin(path, "POST", input);
      expect(result.status).toBe(200);
      const summary = await result.json() as { latencyMs: number };
      expect(summary).toEqual({ ok: true, latencyMs: expect.any(Number), models, totalCount: 5, filteredNoiseCount: 3 });
      expect(summary.latencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(requests).toEqual([
      { url: "/v1/models", auth: "Bearer " + testKey, custom: "stored" },
      { url: "/v1/models", auth: "Bearer inline-test-key", custom: "inline" },
    ]);
    expect(gateway.store.getUpstreams().upstreams).toHaveLength(1);
  });

  it("uses provider headers and follows Anthropic and Gemini model pagination", async () => {
    const requests: string[] = [];
    const upstreamUrl = await mock((req, res) => {
      requests.push(req.url!);
      if (req.url?.startsWith("/v1beta/")) {
        expect(req.headers["x-goog-api-key"]).toBe(testKey);
        res.end(JSON.stringify(req.url.includes("pageToken")
          ? { models: [{ name: "models/veo3", displayName: "Veo" }] }
          : { models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini" }], nextPageToken: "next" }));
      } else {
        expect(req.headers["x-api-key"]).toBe(testKey);
        expect(req.headers["anthropic-version"]).toBe("2023-06-01");
        res.end(JSON.stringify(req.url?.includes("after_id")
          ? { data: [{ id: "claude-haiku", display_name: "Haiku" }], has_more: false }
          : { data: [{ id: "claude-sonnet", display_name: "Sonnet" }], has_more: true, last_id: "claude-sonnet" }));
      }
    });
    const { admin } = await setup([]);
    const google = await admin("upstreams/fetch-models", "POST", { protocol: "google-native", baseUrl: upstreamUrl, apiKey: testKey });
    expect(await google.json()).toMatchObject({ ok: true, totalCount: 2, filteredNoiseCount: 1, models: [
      { id: "gemini-2.5-pro", displayName: "Gemini", category: "chat", isNoise: false },
      { id: "veo3", displayName: "Veo", category: "image-gen", isNoise: true },
    ] });
    const anthropic = await admin("upstreams/fetch-models", "POST", { protocol: "anthropic", baseUrl: upstreamUrl, apiKey: testKey });
    expect(await anthropic.json()).toMatchObject({ ok: true, totalCount: 2, filteredNoiseCount: 0, models: [
      { id: "claude-sonnet", displayName: "Sonnet" }, { id: "claude-haiku", displayName: "Haiku" },
    ] });
    expect(requests).toEqual(["/v1beta/models", "/v1beta/models?pageToken=next", "/v1/models", "/v1/models?after_id=claude-sonnet"]);
  });

  it("returns a structured error when discovery fails without exposing the upstream error body", async () => {
    const upstreamUrl = await mock((_req, res) => { res.writeHead(403).end("private provider details"); });
    const { admin } = await setup([]);
    const response = await admin("upstreams/fetch-models", "POST", { protocol: "openai", baseUrl: upstreamUrl, apiKey: testKey });
    expect(await response.json()).toEqual({
      ok: false, latencyMs: expect.any(Number), models: [], totalCount: 0, filteredNoiseCount: 0, error: "Upstream returned HTTP 403",
    });
  });

  it.each([
    ["BAAI/bge-m3", "embedding"], ["bge-reranker-v2", "embedding"], ["gpt-4o-transcribe", "audio"],
    ["gpt-realtime-mini", "audio"], ["gemini-flash-tts", "audio"], ["gemini-audio", "audio"],
    ["imagen4-preview", "image-gen"], ["black-forest-labs/FLUX.1-dev", "image-gen"], ["midjourney-7", "image-gen"],
    ["sora-2", "image-gen"], ["cogview-4", "image-gen"], ["provider-video-preview", "image-gen"],
    ["omni-moderation-latest", "moderation"], ["text-davinci-003", "legacy"], ["babbage-002", "legacy"],
    ["text-curie-001", "legacy"], ["ada", "legacy"],
  ])("classifies %s as %s noise", (model, category) => {
    expect(classifyModelNoise(model)).toEqual({ isNoise: true, category });
  });
});

describe("anti-drop retry & upstream circuit breaker", () => {
  it("retains first-pass usage and cools a 429 from a committed continuation without replay", async () => {
    let calls = 0;
    const url = await mock((_req, res) => {
      if (++calls === 1) {
        emit(res, [
          { type: "message_start", message: { usage: { input_tokens: 10 } } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "draft" } },
          { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 7 } },
        ]);
      } else {
        res.writeHead(429).end("Requests per minute exceeded");
      }
    });
    const { generate, gateway } = await setup([{ ...profile("limited", "anthropic", url), continuationMode: "adaptive" }]);
    const request = { contents: [{ role: "user", parts: [{ text: "answer" }] }] };
    const result = await generate(request);
    expect(result.status).toBe(200);
    expect(await result.text()).toContain('"retryAfter":60');
    const record = gateway.inspector.list()[0]!;
    expect(record.statusCode).toBe(429);
    expect(record.usage?.totalTokenCount).toBe(17);
    expect(record.retryAfterSeconds).toBe(60);
    expect(record.sanitizations.find(a => a.continuation)?.continuation).toMatchObject({
      outcome: "failed", usageComplete: false, extra: 1,
    });
    expect((await generate(request)).status).toBe(429);
    expect(calls).toBe(2);
  });


  it("keeps a TPM 429 out of context compaction and suppresses a second request until reset", async () => {
    let calls = 0;
    const url = await mock((_req, res) => {
      calls++;
      res.writeHead(429).end(JSON.stringify({ error: {
        code: "ModelAccountTpmRateLimitExceeded", message: "Account token limit exceeded",
      } }));
    });
    const { generate, gateway, admin } = await setup([profile("limited", "anthropic", url)]);
    for (let i = 0; i < 2; i++) {
      const res = await generate(multimodal);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(55);
      expect(calls).toBe(1);
    }
    const estimate = await generate(multimodal, "dispatch", "countTokens");
    expect(estimate.status).toBe(200);
    expect((await estimate.json()).totalTokens).toBeGreaterThan(0);
    expect((await generate(multimodal)).status).toBe(429);
    expect(calls).toBe(1);
    const [first, next] = gateway.inspector.list();
    expect(first?.failoverAttempts).toHaveLength(0);
    expect(first?.sanitizations).toContainEqual(expect.objectContaining({ rule: "rate_limited", detail: expect.stringContaining("TPM") }));
    expect(next?.sanitizations).toContainEqual(expect.objectContaining({ rule: "rate_limit_skipped" }));
    await admin("circuits/reset", "POST", { upstreamId: "limited" });
    expect((await generate(multimodal)).status).toBe(429);
    expect(calls).toBe(2);
  });

  it("preserves Retry-After beyond the inline retry budget and keeps other models usable", async () => {
    const seen: unknown[] = [];
    const url = await mock((_req, res, body) => {
      seen.push(body.model);
      if (body.model === "remote-shared") res.writeHead(429, { "retry-after": "95" }).end("rate limited");
      else emit(res, [openAIAnswer("ready")]);
    });
    const config = routes("shared");
    config.slots.push({ ...config.slots[0]!, slotId: "other", targets: [{ upstreamId: "shared", model: "other-model" }] });
    const { generate } = await setup([profile("shared", "openai", url)], config);
    expect((await generate(multimodal)).headers.get("retry-after")).toBe("95");
    expect(parts(await frames(await generate(multimodal, "other")))).toMatchObject([{ text: "ready" }]);
    expect((await generate(multimodal)).status).toBe(429);
    expect(seen).toEqual(["remote-shared", "other-model"]);
  });

  it("skips a cooling primary on later calls without counting a new upstream attempt", async () => {
    let calls = 0;
    const primary = await mock((_req, res) => {
      calls++;
      res.writeHead(429).end("Tokens per minute exceeded");
    });
    const backup = await mock((_req, res) => emit(res, [openAIAnswer("ready")]));
    const { generate, gateway } = await setup([profile("a", "openai", primary), profile("b", "openai", backup)]);
    await authorizeBackup(gateway, "b");
    for (let i = 0; i < 2; i++) expect(parts(await frames(await generate(multimodal)))).toMatchObject([{ text: "ready" }]);
    expect(calls).toBe(1);
    expect(gateway.inspector.list().map(row => row.failoverAttempts.length)).toEqual([1, 0]);
  });


  it("silently retries single-target HTTP 429 (honoring Retry-After) and succeeds on the 3rd attempt", async () => {
    let calls = 0;
    const flaky = await mock((_req, res) => {
      calls++;
      if (calls <= 2) {
        res.writeHead(429, { "retry-after": "0" }).end("rate limited");
        return;
      }
      emit(res, [openAIAnswer("recovered")]);
    });
    const { generate, gateway } = await setup([profile("flaky", "openai", flaky)]);
    const output = await frames(await generate(multimodal));
    expect(parts(output)).toMatchObject([{ text: "recovered" }]);
    expect(calls).toBe(3);
    const rec = gateway.inspector.list()[0]!;
    expect(rec.statusCode).toBe(200);
    expect(rec.failoverAttempts).toHaveLength(2);
    expect(rec.sanitizations.filter(s => s.rule === "transient_retry")).toHaveLength(2);
  });

  it("never retries non-retryable HTTP 400/401 client errors", async () => {
    let calls = 0;
    const bad = await mock((_req, res) => {
      calls++;
      res.writeHead(401).end("invalid key");
    });
    const { generate } = await setup([profile("bad", "openai", bad)]);
    const res = await generate(multimodal);
    expect(res.status).toBe(401);
    expect(calls).toBe(1);
  });

  it("opens circuit breaker after 3 consecutive failures, skips primary at 0ms, and recovers after cooldown", async () => {
    let nowMs = 1_000_000;
    let primaryDown = true;
    let primaryCalls = 0;
    const primary = await mock((_req, res) => {
      primaryCalls++;
      if (primaryDown) { res.writeHead(503).end("down"); return; }
      emit(res, [openAIAnswer("primary-back")]);
    });
    const backup = await mock((_req, res) => emit(res, [openAIAnswer("backup")]));
    const dataDir = mkdtempSync(join(tmpdir(), "dispatch-cb-"));
    const gateway = createDispatchServer({
      port: 0, dataDir, adminToken: "cb-admin",
      retryBaseMs: 0,
      circuitBreaker: { failureThreshold: 3, cooldownMs: 30_000, now: () => nowMs },
    });
    cleanups.push(() => gateway.stop());
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    gateway.store.setUpstreams({ version: 1, upstreams: [profile("primary", "openai", primary), profile("backup", "openai", backup)] });
    gateway.store.setRoutes(routes("primary", "backup"));
    await gateway.start();
    const baseUrl = `http://127.0.0.1:${gateway.port}`;
    const call = () => fetch(`${baseUrl}/v1beta/models/dispatch:streamGenerateContent?alt=sse`, {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" }, body: JSON.stringify(multimodal),
    });

    await authorizeBackup(gateway, "backup");
    // 3 consecutive 503s trip the circuit breaker (each fails over immediately to backup)
    for (let i = 0; i < 3; i++) {
      expect(parts(await frames(await call()))).toMatchObject([{ text: "backup" }]);
    }
    expect(primaryCalls).toBe(3);

    // 4th request skips primary at 0ms via circuit breaker
    expect(parts(await frames(await call()))).toMatchObject([{ text: "backup" }]);
    expect(primaryCalls).toBe(3);
    const skippedRec = gateway.inspector.list().at(-1)!;
    expect(skippedRec.sanitizations.some(s => s.rule === "circuit_breaker_skipped")).toBe(true);

    // Admin status exposes open circuit
    const statusRes = await fetch(`${baseUrl}/admin/status`, { headers: { "x-admin-token": "cb-admin" } });
    expect(await statusRes.json()).toMatchObject({
      openCircuits: [{ upstreamId: "primary", state: "open", consecutiveFailures: 3 }],
    });

    // Advance clock past cooldown -> half-open probe succeeds and closes circuit
    primaryDown = false;
    nowMs += 31_000;
    expect(parts(await frames(await call()))).toMatchObject([{ text: "primary-back" }]);
    expect(primaryCalls).toBe(4);
    const recoveredStatus = await (await fetch(`${baseUrl}/admin/status`, { headers: { "x-admin-token": "cb-admin" } })).json();
    expect(recoveredStatus.openCircuits).toEqual([]);
  });
});

describe("prompt caching injection & full-protocol cache hit accounting", () => {
  it("injects 3 Anthropic ephemeral cache breakpoints and tracks cache_read_input_tokens in usage & stats", async () => {
    let received: Record<string, unknown> | undefined;
    const upstreamUrl = await mock((_req, res, body) => {
      received = body;
      emit(res, [
        { type: "message_start", message: { usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Cached OK" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } },
        { type: "message_stop" },
      ]);
    });
    const { generate, admin, gateway } = await setup([profile("anth", "anthropic", upstreamUrl)]);
    const longSystem = "You are Antigravity. ".repeat(40);
    const output = await frames(await generate({
      systemInstruction: { parts: [{ text: longSystem }] },
      contents: [
        { role: "user", parts: [{ text: "First turn" }] },
        { role: "model", parts: [{ text: "Ack" }] },
        { role: "user", parts: [{ text: "Second turn" }] },
      ],
      tools: multimodal.tools,
    }));
    expect(parts(output)).toEqual([{ text: "Cached OK" }]);
    expect(received?.system).toEqual([{ type: "text", text: longSystem, cache_control: { type: "ephemeral" } }]);
    expect((received?.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
    const msgs = received?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(msgs[1]?.content.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(gateway.inspector.list()[0]?.sanitizations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "prompt_cache_injected", count: 3 }),
    ]));
    expect(gateway.inspector.list()[0]?.usage).toEqual({
      promptTokenCount: 1000, candidatesTokenCount: 50, totalTokenCount: 1050, cachedContentTokenCount: 800,
    });
    const stats = await (await admin("stats?period=day")).json();
    expect(stats).toMatchObject({ promptTokens: 1000, cachedTokens: 800, cacheHitRate: 80 });
  });

  it("auto-downgrades Anthropic cache_control on HTTP 400 and retries cleanly", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const upstreamUrl = await mock((_req, res, body) => {
      seen.push(body);
      if (Array.isArray(body.system)) {
        res.writeHead(400).end("unsupported field: cache_control");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "Fallback OK" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }));
    });
    const { generate, gateway } = await setup([profile("legacy-anth", "anthropic", upstreamUrl)]);
    const res = await generate({
      systemInstruction: { parts: [{ text: "S".repeat(600) }] },
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
    }, "dispatch", "generateContent");
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(Array.isArray(seen[0]?.system)).toBe(true);
    expect(typeof seen[1]?.system).toBe("string");
    expect(gateway.inspector.list()[0]?.sanitizations.some(s => s.rule === "prompt_cache_downgraded")).toBe(true);
  });

  it("extracts cached tokens from OpenAI prompt_tokens_details and DeepSeek prompt_cache_hit_tokens", async () => {
    const upstreamUrl = await mock((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { content: "Hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520, prompt_tokens_details: { cached_tokens: 350 } },
      }));
    });
    const { generate, gateway } = await setup([profile("oai", "openai", upstreamUrl)]);
    const res = await generate(multimodal, "dispatch", "generateContent");
    expect(res.status).toBe(200);
    expect(gateway.inspector.list()[0]?.usage).toEqual({
      promptTokenCount: 500, candidatesTokenCount: 20, totalTokenCount: 520, cachedContentTokenCount: 350,
    });
  });
});

describe("vision sidecar relay (M5)", () => {
  it("relays images via vision sidecar into structured text and feeds back to pure-text primary orchestrator", async () => {
    let visionPayload: Record<string, unknown> | undefined;
    let primaryPayload: Record<string, unknown> | undefined;
    const visionUrl = await mock((_req, res, body) => {
      visionPayload = body;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { content: "Button misaligned by 12px on top-right; red error banner says HTTP 500." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
      }));
    });
    const primaryUrl = await mock((_req, res, body) => {
      primaryPayload = body;
      emit(res, [openAIAnswer("Fixed CSS alignment based on relayed vision report.")]);
    });
    const cfg = routes("primary");
    cfg.slots[0]!.synergy = {
      enabled: true,
      auxiliaryRoles: [{
        id: "vision-relay",
        kind: "vision",
        target: { upstreamId: "vision", model: "vision-sidecar" },
        visionScope: "latest",
        visionMode: "relay",
      }],
    };
    const { generate, gateway } = await setup([
      profile("primary", "openai", primaryUrl),
      profile("vision", "openai", visionUrl),
    ], cfg);
    const out = await frames(await generate(multimodal));
    expect(parts(out)).toMatchObject([{ text: "Fixed CSS alignment based on relayed vision report." }]);
    // Vision sidecar received the image
    expect(JSON.stringify(visionPayload)).toContain("image_url");
    // Pure-text primary received ZERO base64 image_url, and received the relayed description
    expect(JSON.stringify(primaryPayload)).not.toContain("image_url");
    expect(JSON.stringify(primaryPayload)).toContain("Dispatch Vision Relay");
    expect(JSON.stringify(primaryPayload)).toContain("Button misaligned by 12px");
    // Inspector records primary as final upstream + vision_relayed audit event
    expect(gateway.inspector.list()[0]).toMatchObject({
      upstreamId: "primary",
      sanitizations: expect.arrayContaining([expect.objectContaining({ rule: "vision_relayed", count: 1 })]),
    });
  });

  it("stops on failed relay without re-sending history, tools or raw images to any model", async () => {
    const sent: unknown[] = [];
    const brokenVision = await mock((_req, res, body) => { sent.push(body); res.writeHead(503).end("vision down"); });
    const primaryUrl = await mock((_req, res) => emit(res, [openAIAnswer("primary-fallback")]));
    const cfg = routes("primary");
    cfg.slots[0]!.synergy = {
      enabled: true,
      auxiliaryRoles: [{
        id: "vision-relay",
        kind: "vision",
        target: { upstreamId: "vision", model: "vision-sidecar" },
        visionScope: "latest",
        visionMode: "relay",
      }],
    };
    const { generate, gateway } = await setup([
      profile("primary", "openai", primaryUrl),
      profile("vision", "openai", brokenVision),
    ], cfg);
    const error = await generate(multimodal);
    expect(error.status).toBe(503);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain("update_steps");
    expect(gateway.inspector.list().at(-1)).toMatchObject({
      statusCode: 503, upstreamId: "vision", billing: [{ role: "vision:vision-relay", statusCode: 503 }],
      sanitizations: expect.arrayContaining([expect.objectContaining({ rule: "vision_relay_failed" })]),
    });
  });

  it("declines mixed search before image generation, relay or implicit cross-account work", async () => {
    const hits: string[] = [];
    const url = await mock((req,res) => {hits.push(req.url!);res.writeHead(400).end("unexpected");});
    const cfg = routes("main");
    cfg.slots[0]!.supportsImages=false;
    cfg.slots[0]!.visionFallback={upstreamId:"other",model:"reader"};
    const {generate,admin,gateway}=await setup([profile("main","openai",url),profile("other","google-native",url)],cfg);
    const tools=[{googleSearch:{}}];
    const text={contents:[{role:"user",parts:[{text:"search then draw"}]}]};
    for (const mode of ["auto","off"]) {
      expect((await admin("capability-sidecars","PUT",{version:1,search:{mode},image:{mode:"auto"}})).status).toBe(200);
      for (const request of [{...text,tools,generationConfig:{responseModalities:["IMAGE"]}},
          {...multimodal,tools}]) {
        expect((await generate(request,"dispatch","generateContent")).status).toBe(422);
        const row=gateway.inspector.list().at(-1)!;
        expect(row.sanitizations.some(a=>a.rule==="web_search_unavailable")).toBe(true);
        expect(row.sanitizations.some(a=>a.rule==="vision_relayed")).toBe(false);
        expect(row.billing?.length??0).toBe(0);
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps countTokens local even when the relay and primary both use native Google", async () => {
    const send = vi.fn((_req: IncomingMessage, res: ServerResponse) => { res.writeHead(500).end(); });
    const url = await mock(send);
    const cfg = routes("fixture");
    cfg.slots[0]!.supportsImages = false;
    cfg.slots[0]!.visionFallback = { upstreamId: "fixture", model: "reader" };
    const { generate } = await setup([profile("fixture", "google-native", url)], cfg);
    const response = await generate(multimodal, "dispatch", "countTokens");
    expect((await response.json()).totalTokens).toBeGreaterThan(1024);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not expose media to an unverified backup on 400 and honors the primary's explicit negative evidence", async () => {
    const hits: unknown[] = [];
    const url = await mock((_req, res, body) => { hits.push(body.model); res.writeHead(400).end("Bad request"); });
    const { admin, generate } = await setup([profile("a", "openai", url), profile("b", "openai", url)]);
    expect((await generate(multimodal)).status).toBe(400);
    expect(hits).toEqual(["remote-a"]);
    expect((await admin("capabilities", "PUT", { upstreamId: "a", model: "remote-a", supportsImages: false })).status).toBe(200);
    expect((await generate(multimodal)).status).toBe(400);
    expect(hits).toEqual(["remote-a"]);
  });

  it("does not relay a protected URI, persist an empty result, or fall through to the text model", async () => {
    let hits = 0;
    const url = await mock((_req, res) => { hits++; res.end(JSON.stringify({ candidates: [] })); });
    const cfg = routes("fixture");
    cfg.slots[0]!.visionFallback = { upstreamId: "fixture", model: "reader" };
    const { generate } = await setup([profile("fixture", "google-native", url)], cfg);
    const fileData = { fileUri: "gs://fixture/private-image", mimeType: "image/png" };
    expect((await generate({ contents: [{ role: "user", parts: [{ fileData }] }] })).status).toBe(400);
    expect(hits).toBe(0);
    expect((await generate(multimodal)).status).toBe(502);
    expect((await generate(multimodal)).status).toBe(502);
    expect(hits).toBe(2);
  });

  it("keeps browser screenshots inside the configured vision boundary and requires a confirmed browser target", async () => {
    const calls: string[] = [];
    const url = await mock((_req, res, body) => {
      calls.push(String(body.model));
      res.end(JSON.stringify({ choices: [{ message: { content: "report" }, finish_reason: "stop" }] }));
    });
    const cfg = routes("main");
    cfg.slots[0]!.supportsImages = false;
    const { admin, generate, gateway } = await setup(["main", "eyes", "web"].map(id => profile(id, "openai", url)), cfg);
    const browser = { upstreamId: "web", model: "browser" };
    await admin("capability-sidecars", "PUT", { version: 1, subagents: { browser: { mode: "custom", ...browser } } });
    const screenshot = { ...multimodal, tools: [{ functionDeclarations: [{ name: "webview_browser" }] }] };
    const invoke = () => generate(screenshot, "dispatch", "generateContent");
    expect((await invoke()).status).toBe(400);
    expect(calls).toEqual([]);
    await admin("capabilities", "PUT", { ...browser, supportsImages: true });
    expect((await invoke()).status).toBe(200);
    cfg.slots[0]!.visionFallback = { upstreamId: "eyes", model: "reader" };
    gateway.store.setRoutes(cfg);
    expect((await invoke()).status).toBe(200);
    expect(calls).toEqual(["browser", "reader", "remote-main"]);
  });

  it("never auto-selects an image generator to receive an input image", async () => {
    const send = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }));
    });
    const url = await mock(send);
    const { admin, generate } = await setup([profile("main", "google-native", url)]);
    const invoke = () => generate({ ...multimodal, generationConfig: { responseModalities: ["IMAGE"] } }, "dispatch", "generateContent");
    const target = { upstreamId: "main", model: "illustrator" };
    await admin("capability-sidecars", "PUT", { version: 1, image: { mode: "auto" } });
    expect((await invoke()).status).toBe(400);
    await admin("capability-sidecars", "PUT", { version: 1, image: { mode: "custom", ...target } });
    expect((await invoke()).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    await admin("capabilities", "PUT", { ...target, supportsImages: true });
    expect((await invoke()).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("uses single-slot relay once, scopes cached descriptions to focus, and never sends historical media to text", async () => {
    const visual: string[] = [], primary: string[] = [];
    const url = await mock((_req, res, body) => {
      const raw = JSON.stringify(body);
      if (body.model === "reader") {
        visual.push(raw);
        res.end(JSON.stringify({ choices: [{ message: { content: "REPORT-" + visual.length }, finish_reason: "stop" }] }));
      } else {
        primary.push(raw);
        emit(res, [openAIAnswer("answer")]);
      }
    });
    const cfg = routes("main");
    cfg.slots[0]!.supportsImages = false;
    cfg.slots[0]!.visionFallback = { upstreamId: "eyes", model: "reader" };
    const { generate, gateway, admin } = await setup([profile("main", "openai", url), profile("eyes", "openai", url)], cfg);
    expect((await (await admin("routes")).json()).slots[0].visionFallback.model).toBe("reader");
    const ask = (text: string) => ({ role: "user", parts: [{ text }] });
    await frames(await generate({ contents: [ask("hello")] }));
    expect(visual).toHaveLength(0);
    await frames(await generate(multimodal));
    expect(gateway.inspector.list().at(-1)?.sanitizations.flatMap(a => a.delivery ?? [])).toEqual([
      { role: "vision:fallback", upstreamId: "eyes", model: "reader", sent: 1, omitted: 0 },
      { role: "primary", upstreamId: "main", model: "remote-main", sent: 0, omitted: 0 },
    ]);
    await frames(await generate(multimodal));
    expect(gateway.inspector.list().at(-1)?.sanitizations).toContainEqual(expect.objectContaining({ rule: "vision_relayed", cached: true }));
    await frames(await generate({ contents: [...multimodal.contents!, { role: "model", parts: [{ text: "ok" }] }, ask("follow up")] }));
    expect(primary[3]).toContain("REPORT-1");
    await frames(await generate({ contents: [{ role: "user", parts: [{ text: "different" }, multimodal.contents![0]!.parts[1]!] }] }));
    expect(primary[4]).toContain("REPORT-2");
    expect(visual).toHaveLength(2);
    expect(primary.join("")).not.toContain(banner);
    expect(visual.join("")).not.toContain("update_steps");
    expect((await admin("routes", "PUT", { ...cfg, slots: [{ ...cfg.slots[0], visionFallback: {} }] })).status).toBe(400);
  });
});

describe("CC Switch read-only importer & redacted config migration (M6)", () => {
  it("reads CC Switch sqlite read-only without leaking raw keys, skips loopback proxies, deduplicates, and round-trips redacted config export/import", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cc-"));
    const dbPath = join(dir, "cc-switch.db");
    const dataDir = join(dir, "data");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const sqlite = await import("node:sqlite") as unknown as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, sort_index INTEGER, PRIMARY KEY (id, app_type));`);
    const ins = db.prepare("INSERT INTO providers (id, app_type, name, settings_config, sort_index) VALUES (?, ?, ?, ?, ?)");
    ins.run("mm-1", "claude", "MiniMax M4", JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.minimax.cn/anthropic", ANTHROPIC_AUTH_TOKEN: "sk-secret-minimax-9999", ANTHROPIC_MODEL: "MiniMax-M4" } }), 1);
    ins.run("cx-1", "codex", "Codex Relay", JSON.stringify({ config: 'base_url = "https://codex.example.com/v1"\nmodel = "gpt-6.2-sol"\n', auth: { OPENAI_API_KEY: "sk-secret-codex-8888" } }), 2);
    ins.run("gm-1", "gemini", "Google AI", JSON.stringify({ env: { GEMINI_API_KEY: "AIza-secret-gemini-7777", GEMINI_MODEL: "gemini-3-pro" } }), 3);
    ins.run("ag-loop", "agy", "Local Proxy", JSON.stringify({ gateway: { baseUrl: "http://127.0.0.1:18765", apiKey: "local-only", wireProtocol: "genai" } }), 4);
    db.close();

    const gateway = createDispatchServer({ port: 0, dataDir, adminToken: "m6-admin", ccSwitchDbPath: dbPath });
    cleanups.push(() => gateway.stop());
    await gateway.start();
    const base = `http://127.0.0.1:${gateway.port}`;
    const reqAdmin = (path: string, method = "GET", body?: unknown) =>
      fetch(`${base}/admin/${path}`, {
        method,
        headers: { "x-admin-token": "m6-admin", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });

    // Preview never exposes raw keys and skips loopback agy entry
    const previewRes = await reqAdmin("import/cc-switch/preview");
    expect(previewRes.status).toBe(200);
    const previewText = await previewRes.text();
    expect(previewText).not.toContain("sk-secret-minimax-9999");
    expect(previewText).not.toContain("sk-secret-codex-8888");
    expect(previewText).not.toContain("AIza-secret-gemini-7777");
    const preview = JSON.parse(previewText) as { dbExists: boolean; candidates: Array<{ sourceId: string; appType: string; protocol: string }> };
    expect(preview.dbExists).toBe(true);
    expect(preview.candidates.map(c => `${c.appType}:${c.sourceId}:${c.protocol}`)).toEqual([
      "claude:mm-1:anthropic",
      "codex:cx-1:openai-responses",
      "gemini:gm-1:google-native",
    ]);

    // Apply imports all 3 and deduplicates on 2nd apply
    const items = preview.candidates.map(c => ({ sourceId: c.sourceId, appType: c.appType }));
    const applied1 = await (await reqAdmin("import/cc-switch/apply", "POST", { items })).json();
    expect(applied1.imported).toBe(3);
    expect(applied1.skipped).toBe(0);
    const applied2 = await (await reqAdmin("import/cc-switch/apply", "POST", { items })).json();
    expect(applied2.imported).toBe(0);
    expect(applied2.skipped).toBe(3);

    // Export is redacted; re-importing preserves existing local keys
    const exportedText = await (await reqAdmin("config/export")).text();
    expect(exportedText).not.toContain("sk-secret-minimax-9999");
    const importedRes = await reqAdmin("config/import", "POST", JSON.parse(exportedText));
    expect(importedRes.status).toBe(200);
    expect(gateway.store.getUpstream("cc-claude-mm-1")?.apiKey).toBe("sk-secret-minimax-9999");
  });

  it("appends /v1/messages to non-root Anthropic base URLs like /anthropic or /api/compatible", async () => {
    const seenUrls: string[] = [];
    const upstreamUrl = await mock((req, res) => {
      seenUrls.push(req.url || "");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } }));
    });
    const { generate } = await setup([
      profile("mm", "anthropic", upstreamUrl + "/anthropic"),
      profile("ark", "anthropic", upstreamUrl + "/api/compatible"),
    ], {
      version: 1,
      defaultSlotId: "s1",
      slots: [
        { slotId: "s1", displayName: "s1", maxTokens: 65536, maxOutputTokens: 8192, supportsImages: false, targets: [{ upstreamId: "mm", model: "m1" }] },
        { slotId: "s2", displayName: "s2", maxTokens: 65536, maxOutputTokens: 8192, supportsImages: false, targets: [{ upstreamId: "ark", model: "m2" }] },
      ],
    });
    expect((await generate({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }, "s1", "generateContent")).status).toBe(200);
    expect((await generate({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }, "s2", "generateContent")).status).toBe(200);
    expect(seenUrls).toEqual(["/anthropic/v1/messages", "/api/compatible/v1/messages"]);
  });

  it("hot-syncs models.list[] into bridged config.json on PUT /admin/routes and resets open circuits via POST /admin/circuits/reset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-hotsync-"));
    const configPath = join(dir, "config.json");
    const dataDir = join(dir, "data");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(configPath, JSON.stringify({ theme: "dark" }, null, 2));

    const down = true;
    const primary = await mock((_req, res) => {
      if (down) { res.writeHead(503).end("down"); return; }
      emit(res, [openAIAnswer("ok")]);
    });
    const backup = await mock((_req, res) => emit(res, [openAIAnswer("backup")]));
    const gateway = createDispatchServer({
      port: 0, dataDir, configPath, adminToken: "r2a-admin",
      retryBaseMs: 0,
      circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 },
    });
    cleanups.push(() => gateway.stop());
    gateway.store.setUpstreams({ version: 1, upstreams: [profile("primary", "openai", primary), profile("backup", "openai", backup)] });
    gateway.store.setRoutes(routes("primary", "backup"));
    await gateway.start();
    const base = `http://127.0.0.1:${gateway.port}`;
    const reqAdmin = (path: string, method = "GET", body?: unknown) =>
      fetch(`${base}/admin/${path}`, {
        method,
        headers: { "x-admin-token": "r2a-admin", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });

    // Apply takeover -> bridged
    const applied = await (await reqAdmin("takeover/apply", "POST")).json();
    expect(applied.status).toBe("bridged");
    const backupsBefore = applied.backups.length;

    // Add a new slot via PUT /admin/routes -> config.json updates automatically without extra backups or drift!
    const nextRoutes = routes("primary", "backup");
    nextRoutes.slots.push({
      slotId: "hot-slot", displayName: "Hot Slot", maxTokens: 131072, maxOutputTokens: 16384,
      supportsImages: true, targets: [{ upstreamId: "backup", model: "remote-backup" }],
    });
    expect((await reqAdmin("routes", "PUT", nextRoutes)).status).toBe(200);
    const onDisk = JSON.parse(readFileSync(configPath, "utf8")) as { models: { list: Array<{ modelId: string }> } };
    expect(onDisk.models.list.map(m => m.modelId)).toContain("hot-slot");
    const statusAfter = await (await reqAdmin("takeover/status")).json();
    expect(statusAfter.status).toBe("bridged");
    expect(statusAfter.backups.length).toBe(backupsBefore);

    await authorizeBackup(gateway, "backup");
    // Trip circuit breaker with 2x 503 then reset via POST /admin/circuits/reset
    const call = () => fetch(`${base}/v1beta/models/dispatch:streamGenerateContent?alt=sse`, {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" }, body: JSON.stringify(multimodal),
    });
    await frames(await call());
    await frames(await call());
    const st1 = await (await reqAdmin("status")).json();
    expect(st1.openCircuits).toHaveLength(1);
    const resetRes = await (await reqAdmin("circuits/reset", "POST", { upstreamId: "primary" })).json();
    expect(resetRes.openCircuits).toEqual([]);
  });

  it("supports direct and system-proxy outbound networkMode via native Node transport (V2-1)", async () => {
    const directUrl = await mock((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ mode: "direct-ok" }));
    });
    // Direct transport returns standard Response cleanly
    const directRes = await dispatchFetch(directUrl + "/v1/models", { method: "GET" }, "direct");
    expect(directRes.status).toBe(200);
    expect(await directRes.json()).toEqual({ mode: "direct-ok" });

    // Local mock HTTP forward proxy receives absolute URI when networkMode === "system-proxy"
    let proxiedUrl = "";
    const proxyServer = createServer((req, res) => {
      proxiedUrl = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ mode: "proxy-ok" }));
    });
    await new Promise<void>(resolve => proxyServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => proxyServer.close(() => resolve())));
    const proxyPort = (proxyServer.address() as { port: number }).port;
    const proxyRes = await dispatchFetch(
      "http://example.invalid/v1/models",
      { method: "GET" },
      "system-proxy",
      `http://127.0.0.1:${proxyPort}`,
    );
    expect(proxyRes.status).toBe(200);
    expect(await proxyRes.json()).toEqual({ mode: "proxy-ok" });
    expect(proxiedUrl).toBe("http://example.invalid/v1/models");
  });

  it("rotates multi-key pool on 429 (ephemeral) and 401 (persistent redacted keyAlerts) (V2-2)", async () => {
    const seenAuth: string[] = [];
    const upstreamUrl = await mock((req, res) => {
      const auth = String(req.headers.authorization || "");
      seenAuth.push(auth);
      if (auth === "Bearer key-rate-limited") {
        res.writeHead(429, { "retry-after": "30" }).end("rpm limit");
        return;
      }
      if (auth === "Bearer key-dead-401") {
        res.writeHead(401).end("invalid api key");
        return;
      }
      emit(res, [openAIAnswer("pool-ok")]);
    });
    const pooled = {
      ...profile("pooled", "openai", upstreamUrl),
      apiKey: "key-rate-limited",
      apiKeys: ["key-rate-limited", "key-dead-401", "key-healthy-3"],
    };
    const { generate, admin, gateway } = await setup([pooled]);

    // 1st request: key-1 (429 ephemeral) -> key-2 (401 sticky!) -> key-3 (200 OK!)
    const out1 = await frames(await generate(multimodal));
    expect(parts(out1)).toMatchObject([{ text: "pool-ok" }]);
    expect(seenAuth).toEqual(["Bearer key-rate-limited", "Bearer key-dead-401", "Bearer key-healthy-3"]);
    expect(gateway.inspector.list()[0]?.sanitizations.filter(s => s.rule === "key_rotated")).toHaveLength(2);

    // Status exposes ONLY the sticky 401 dead-key alert (NOT the ephemeral 429!), and never leaks raw key
    const stText = await (await admin("status")).text();
    expect(stText).not.toContain("key-dead-401");
    expect(stText).not.toContain("key-healthy-3");
    const st = JSON.parse(stText) as { keyAlerts: Array<{ upstreamId: string; keyIndex: number; status: string; statusCode: number }> };
    expect(st.keyAlerts).toEqual([
      expect.objectContaining({ upstreamId: "pooled", keyIndex: 1, status: "invalid", statusCode: 401 }),
    ]);

    // Masked upstreams reports apiKeyCount: 3 and zero raw keys
    const upText = await (await admin("upstreams")).text();
    expect(upText).not.toContain("key-healthy-3");
    expect(JSON.parse(upText).upstreams[0].apiKeyCount).toBe(3);

    // 2nd request goes straight to healthy key-3 without hitting dead key-2 or cooling key-1
    seenAuth.length = 0;
    const out2 = await frames(await generate(multimodal));
    expect(parts(out2)).toMatchObject([{ text: "pool-ok" }]);
    expect(seenAuth).toEqual(["Bearer key-healthy-3"]);

    // Updating upstreams clears sticky alerts
    expect((await admin("circuits/reset", "POST", { upstreamId: "pooled" })).status).toBe(200);
    const stCleared = await (await admin("status")).json();
    expect(stCleared.keyAlerts).toEqual([]);
  });

  it("prunes older history images while keeping latest N intact and preserving all text (V2-3)", async () => {
    let seenPayload: Record<string, unknown> | undefined;
    const upstreamUrl = await mock((_req, res, body) => {
      seenPayload = body;
      emit(res, [openAIAnswer("pruned-ok")]);
    });
    const p = profile("vis", "openai", upstreamUrl);
    p.sanitizer.maxHistoryImages = 2;
    const { generate, gateway } = await setup([p]);
    const img = { inlineData: { mimeType: "image/png", data: banner } };
    const body: GenAIRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "Turn 1" }, img, img] },
        { role: "model", parts: [{ text: "Ack 1" }] },
        { role: "user", parts: [{ text: "Turn 2" }, img, img] },
        { role: "model", parts: [{ text: "Ack 2" }] },
        { role: "user", parts: [{ text: "Turn 3" }, img, img] },
      ],
    };
    expect(parts(await frames(await generate(body)))).toMatchObject([{ text: "pruned-ok" }]);
    const raw = JSON.stringify(seenPayload);
    // Only the latest 2 images remain as type:"image_url"; the 4 older ones became lightweight placeholders
    expect(raw.match(/"type":"image_url"/g)?.length).toBe(2);
    expect(raw).toContain("Turn 1");
    expect(raw).toContain("Earlier image #1 omitted");
    expect(gateway.inspector.list()[0]?.sanitizations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "history_images_pruned", count: 4 }),
    ]));
  });

  it("silently escalates to backup node when primary returns HTTP 400 context_length_exceeded (V2-5)", async () => {
    const small = await mock((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
        error: { message: "This model's maximum context length is 65536 tokens (context_length_exceeded)" },
      }));
    });
    const large = await mock((_req, res) => emit(res, [openAIAnswer("large-window-rescued")]));
    const { generate, gateway } = await setup([
      profile("small", "openai", small),
      profile("large", "openai", large),
    ], routes("small", "large"));
    await authorizeBackup(gateway, "large");
    expect(parts(await frames(await generate(multimodal)))).toMatchObject([{ text: "large-window-rescued" }]);
    expect(gateway.inspector.list()[0]).toMatchObject({
      upstreamId: "large",
      sanitizations: expect.arrayContaining([expect.objectContaining({ rule: "context_overflow_failover" })]),
    });
  });

  it("exposes reverse /v1/models, /v1/chat/completions, and /v1/messages endpoints sharing Dispatch core pipeline (V2-6)", async () => {
    const upstreamUrl = await mock((_req, res, body) => {
      if (body.stream) {
        emit(res, [openAIAnswer("stream-via-dispatch")]);
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { content: "sync-via-dispatch" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }));
      }
    });
    const { url, gateway } = await setup([profile("oai", "openai", upstreamUrl)]);

    // 1. GET /v1/models
    const listRes = await fetch(url + "/v1/models", { headers: { "x-agy-bridge-token": gateway.bridgeToken } });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      object: "list",
      data: expect.arrayContaining([expect.objectContaining({ id: "dispatch@effort-high", owned_by: "dispatch" })]),
    });

    // 2. POST /v1/chat/completions (non-streaming + streaming)
    const oaiSync = await fetch(url + "/v1/chat/completions", {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" },
      body: JSON.stringify({ model: "dispatch", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(oaiSync.status).toBe(200);
    expect(await oaiSync.json()).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "sync-via-dispatch" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    });

    const oaiStream = await fetch(url + "/v1/chat/completions", {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json" },
      body: JSON.stringify({ model: "dispatch", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(oaiStream.status).toBe(200);
    const oaiStreamText = await oaiStream.text();
    expect(oaiStreamText).toContain("stream-via-dispatch");
    expect(oaiStreamText).toContain("data: [DONE]");

    // 3. POST /v1/messages (Anthropic client -> Dispatch -> OpenAI upstream, non-streaming + streaming)
    const anthSync = await fetch(url + "/v1/messages", {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "dispatch", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(anthSync.status).toBe(200);
    expect(await anthSync.json()).toMatchObject({
      type: "message", role: "assistant",
      content: [{ type: "text", text: "sync-via-dispatch" }],
      stop_reason: "end_turn",
    });

    const anthStream = await fetch(url + "/v1/messages", {
      method: "POST", headers: { "x-agy-bridge-token": gateway.bridgeToken, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "dispatch", stream: true, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(anthStream.status).toBe(200);
    const anthStreamText = await anthStream.text();
    expect(anthStreamText).toContain("event: message_start");
    expect(anthStreamText).toContain("stream-via-dispatch");
    expect(anthStreamText).toContain("event: message_stop");

    // All 4 reverse requests recorded in Live Inspector!
    expect(gateway.inspector.list()).toHaveLength(4);
  });
});

it("lets updates proceed with an open inspector but waits for model requests", async () => {
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(done => { release = done; });
  const received = new Promise<void>(done => { started = done; });
  const upstream = await mock(async (_req, res) => {
    started();
    await waiting;
    emit(res, [openAIAnswer("done")]);
  });
  const {gateway, admin, generate, url} = await setup([profile("chat", "openai", upstream)]);
  const stream = await admin("inspector/stream");
  expect(stream.status).toBe(200);
  expect(gateway.activeRequests).toBe(0);
  const request = generate({contents:[{role:"user",parts:[{text:"hi"}]}]});
  await received;
  expect(gateway.activeRequests).toBe(1);
  expect(gateway.beginRestart?.()).toBe(false);
  release();
  await (await request).text();
  expect(gateway.activeRequests).toBe(0);
  expect(gateway.beginRestart()).toBe(true);
  const updating = await fetch(url + "/health");
  expect(updating.status).toBe(503);
  expect(updating.headers.get("retry-after")).toBe("5");
  expect(await updating.json()).toEqual({status: "restarting"});
  expect((await generate({contents:[]})).status).toBe(503);
  gateway.cancelRestart();
  expect(await (await fetch(url + "/health")).json()).toEqual({status: "ok"});
  expect((await generate({contents:[{role:"user",parts:[{text:"hi"}]}]})).status).toBe(200);
  await stream.body?.cancel();
});

it("keeps automatic windows in sync through tray switches, edits and upstream defaults", async () => {
  const long = { ...profile("long", "openai", "http://127.0.0.1:1"), defaultModel: "deepseek-flash" };
  const short = { ...profile("short", "openai", "http://127.0.0.1:1"), defaultModel: "deepseek-chat" };
  const config = routes("long");
  const slot = config.slots[0]!;
  slot.kind = "orchestrator";
  slot.autoContext = true;
  slot.targets[0]!.model = "";
  const { gateway, dataDir, admin, url } = await setup([long, short], config);
  gateway.takeover.takeover(gateway.store.getRoutes(), gateway.bridgeToken);
  async function check(window: number) {
    expect(gateway.store.getRoutes().slots[0]?.maxTokens).toBe(window);
    expect(JSON.parse(readFileSync(join(dataDir, "routes.json"), "utf8")).slots[0].maxTokens).toBe(window);
    expect(JSON.parse(readFileSync(join(dataDir, "fixture-config.json"), "utf8")).models.list[0].maxTokens).toBe(window);
    const response = await fetch(url + "/v1beta/models", { headers: { "x-agy-bridge-token": gateway.bridgeToken } });
    expect((await response.json()).models[0].inputTokenLimit).toBe(window);
  }
  await check(1_000_000);
  expect((await admin("routes/primary", "POST", {
    slotId: slot.slotId, previous: slot.targets, upstreamId: short.id,
  })).status).toBe(200);
  await check(131_072);
  expect((await admin("routes", "PUT", config)).status).toBe(200);
  await check(1_000_000);
  long.defaultModel = "deepseek-chat";
  expect((await admin("upstreams", "PUT", { version: 1, upstreams: [long, short] })).status).toBe(200);
  await check(131_072);
  slot.autoContext = false;
  slot.maxTokens = 65_536;
  expect((await admin("routes", "PUT", config)).status).toBe(200);
  await check(65_536);
});

it("rejects new reserved slot IDs and rolls back a failed bridge sync", async () => {
  const config = routes("long");
  const { gateway, dataDir, admin } = await setup([profile("long", "openai", "http://127.0.0.1:1")], config);
  for (const suffix of ["@high", "@effort-high", "@MAX"]) {
    const collision = { ...config.slots[0]!, slotId: "dispatch" + suffix, effortVariants: [] };
    const result = await admin("routes", "PUT", { ...config, slots: [...config.slots, collision] });
    expect(result.status).toBe(400);
  }
  const sync = vi.spyOn(gateway.takeover, "syncBridgedModels").mockImplementationOnce(() => { throw Error("disk"); });
  try {
    const changed = structuredClone(config);
    changed.slots[0]!.maxTokens = 150_000;
    expect((await admin("routes", "PUT", changed)).ok).toBe(false);
    expect(gateway.store.getRoutes()).toEqual(config);
    expect(JSON.parse(readFileSync(join(dataDir, "routes.json"), "utf8"))).toEqual(config);
  } finally {
    sync.mockRestore();
  }
});

it("keeps old conflicting IDs editable without advertising or forwarding ambiguous requests", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-old-ids-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacy = routes("old");
  legacy.slots.push({ ...legacy.slots[0]!, slotId: "dispatch@effort-high", effortVariants: [] });
  writeFileSync(join(dataDir, "routes.json"), JSON.stringify(legacy));
  const gateway = createDispatchServer({ dataDir, port: 0, sandbox: true, watch: false,
    configPath: join(dataDir, "fixture-config.json"), ccSwitchLiveStatePath: join(dataDir, "switch.json") });
  cleanups.push(() => gateway.stop());
  await gateway.start();
  const base = "http://127.0.0.1:" + gateway.port;
  const headers = { "x-agy-bridge-token": gateway.bridgeToken };
  expect(gateway.store.getRoutes().slots).toHaveLength(2);
  expect((await (await fetch(base + "/v1/models", { headers })).json()).data).toEqual([]);
  const response = await fetch(base + "/v1beta/models/dispatch@effort-high:generateContent", {
    headers, method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] }),
  });
  expect(response.status).toBe(409);
  legacy.slots[1]!.slotId = "renamed";
  gateway.store.setRoutes(legacy);
  expect((await (await fetch(base + "/v1/models", { headers })).json()).data).toMatchObject([
    { id: "dispatch@effort-high" }, { id: "renamed" },
  ]);
});


it('rejects a stale primary menu without replacing the selected model', async () => {
  const source = profile('source', 'openai', 'http://127.0.0.1:1');
  const other = { ...profile('other', 'openai', 'http://127.0.0.1:1'), defaultModel: 'remote-source' };
  const { gateway, admin } = await setup([source, other], routes('source'));
  const previous = gateway.store.getRoutes().slots[0]!.targets;
  const change = () => admin('routes/primary', 'POST', {
    slotId: 'dispatch', upstreamId: 'other', previous, expectedModel: 'remote-source',
  });
  for (const defaultModel of ['different', '']) {
    gateway.store.setUpstreams({ version: 1, upstreams: [source, { ...other, defaultModel }] });
    expect((await change()).status).toBe(409);
    expect(gateway.store.getRoutes().slots[0]!.targets).toEqual(previous);
  }
  gateway.store.setUpstreams({ version: 1, upstreams: [source, other] });
  expect((await change()).status).toBe(200);
  expect(gateway.store.getRoutes().slots[0]!.targets).toEqual([{ upstreamId: 'other', model: 'remote-source' }]);
});

it('promotes a route without removing peer models and persists both rotations', async () => {
  const cfg = routes('A', 'B', 'B');
  const targets = cfg.slots[0]!.targets;
  targets.forEach((t, i) => { t.model = 'm' + (i + 1); });
  const { admin, gateway, dataDir } = await setup(['A', 'B'].map(id => profile(id, 'openai', 'http://127.0.0.1:1')), cfg);
  for (const upstreamId of ['B', 'A']) {
    const previous = gateway.store.getRoutes().slots[0]!.targets;
    const response = await admin('routes/primary', 'POST', { slotId: 'dispatch', upstreamId, previous });
    expect(response.status).toBe(200);
    expect((await response.json()).slots[0].targets).toEqual(upstreamId === 'B'
      ? [targets[1], targets[0], targets[2]] : targets);
  }
  await gateway.stop();
  const restored = createDispatchServer({ dataDir, port: 0, configPath: join(dataDir, 'fixture-config.json'), ccSwitchLiveStatePath: join(dataDir, 'fixture-switch.json') });
  expect(restored.store.getRoutes().slots[0]!.targets).toEqual(targets);
});

it('aggregates visible output beyond 100 details and expires without new traffic', async () => {
  const { gateway: { inspector }, admin } = await setup([profile('A', 'openai', 'http://127.0.0.1:1')]);
  const now = Date.now();
  const window = async () => (await admin('inspector/window')).json();
  const empty = { requests: 0, fixes: 0, firstOutputMs: null, samples: 0 };
  expect(await window()).toEqual(empty);
  for (let i = 0; i < 121; i++) inspector.push({
    id: String(i), timestamp: new Date(now).toISOString(), slotId: 'dispatch', upstreamId: 'A',
    upstreamName: 'A', protocol: 'openai', targetModel: 'm1', isStream: true, statusCode: 200,
    totalMs: 5100, ttfbMs: 50, firstOutputMs: [2400, 2400][i], hasImages: false,
    imageCount: 0, toolCount: 0, sanitizations: [], failoverAttempts: [],
  });
  expect(inspector.list()).toHaveLength(100);
  expect(await window()).toEqual({ requests: 121, fixes: 0, firstOutputMs: 2400, samples: 2 });
  expect(inspector.fiveMinutes(now + 299000).requests).toBe(121);
  expect(inspector.fiveMinutes(now + 300000)).toEqual(empty);
  expect((await admin('inspector', 'DELETE')).status).toBe(204);
  expect(await window()).toEqual(empty);
});

describe("ambiguous upstream delivery", () => {
  it.each(["timeout", "socket", "http-timeout"] as const)("sends only once after %s without an explicit backup", async failure => {
    let received = 0;
    const url = await mock((_req, res) => {
      received++;
      if (failure === "socket") res.destroy();
      if (failure === "http-timeout") res.writeHead(504).end();
    });
    const upstream = profile("primary", "openai", url);
    upstream.ttfbTimeoutMs = 250;
    const { gateway, generate } = await setup([upstream]);
    const response = await generate(multimodal);
    expect(response.status).toBe(failure === "socket" ? 502 : 504);
    expect(received).toBe(1);
    const record = gateway.inspector.list().at(-1);
    expect(record?.billing).toHaveLength(1);
    expect(record?.failoverAttempts).toHaveLength(0);
    expect(record?.sanitizations.some(event => event.rule === "transient_retry")).toBe(false);
  });

  it.each(["timeout", "socket", "bad-frame"] as const)("never promotes a global backup after %s", async failure => {
    const calls: string[] = [];
    const primary = await mock((_req, res) => {
      calls.push("primary");
      if (failure === "socket") res.destroy();
      if (failure === "bad-frame") res.writeHead(200, {"content-type":"text/event-stream"}).end("data: {bad}\n\n");
    });
    const backup = await mock((_req,res) => { calls.push("backup"); emit(res, [openAIAnswer("backup")]); });
    const upstream = profile("primary","openai",primary);
    upstream.ttfbTimeoutMs = 250;
    const {gateway,generate}=await setup([upstream,profile("backup","openai",backup)],routes("primary"));
    gateway.store.setRoutes({...gateway.store.getRoutes(),fallbacks:{failure:{upstreamId:"backup",model:"different"}}});
    const response=await generate({contents:[{role:"user",parts:[{text:"hello"}]}]});
    await response.text();
    expect(calls).toEqual(["primary"]);
    expect(gateway.inspector.list().at(-1)?.failoverAttempts).toHaveLength(0);
  });

  it("does not replay a successful but truncated response before its first frame", async () => {
    const calls: string[] = [];
    const primary = await mock((_req, res) => {
      calls.push("primary");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: {invalid}\n\n");
    });
    const fallback = await mock((_req, res) => {
      calls.push("backup");
      emit(res, [openAIAnswer("backup")]);
    });
    const { gateway, generate } = await setup([profile("primary", "openai", primary), profile("backup", "openai", fallback)]);
    await authorizeBackup(gateway, "backup");
    const response = await generate(multimodal);
    expect(response.status).toBe(502);
    expect(calls).toEqual(["primary"]);
  });
});
