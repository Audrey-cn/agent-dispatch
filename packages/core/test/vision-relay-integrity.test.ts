import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from "../src/index.js";
import type { GenAIContent, GenAIPart, UpstreamProtocol } from "../src/types.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const image: GenAIPart = { inlineData: { mimeType: "image/png", data: pixel } };
const user = (...parts: GenAIPart[]): GenAIContent => ({ role: "user", parts });
const ask = (text: string) => user({ text });
const assistant: GenAIContent = { role: "model", parts: [{ text: "ASSISTANT_HISTORY" }] };
const call = { id: "pixel-1", name: "inspect" };
const toolCall: GenAIContent = { role: "model", parts: [{ functionCall: call }] };
const toolResult = user({ functionResponse: { ...call, response: { secret: "TOOL_BODY" }, parts: [image] } });
const report = "VISUAL REPORT";
const usage = { promptTokenCount: 42, candidatesTokenCount: 5, totalTokenCount: 47 };
const googleResult = (finishReason?: string, parts: GenAIPart[] = [{ text: report }]) => ({
  candidates: [{ finishReason, content: { role: "model", parts } }], usageMetadata: usage,
});

async function setup(protocol: UpstreamProtocol = "google-native", visualReply: unknown = googleResult("STOP")) {
  const dataDir = await mkdtemp(join(tmpdir(), "dispatch-vision-relay-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const visual: string[] = [], primary: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const reader = req.url?.startsWith("/eyes/");
      (reader ? visual : primary).push(raw);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reader ? (typeof visualReply === "function" ? visualReply(visual.length) : visualReply) :
        { choices: [{ message: { content: "done" }, finish_reason: "stop" }] }));
    })().catch(() => res.writeHead(500).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing mock port");
  const gateway = createDispatchServer({
    port: 0, dataDir, sandbox: true, watch: false, maxTransientRetries: 0,
    configPath: join(dataDir, "config.json"), ccSwitchLiveStatePath: join(dataDir, "switch.json"),
  });
  cleanup.push(() => gateway.stop());
  gateway.store.setUpstreams({ version: 1, upstreams: ["eyes", "writer"].map(id => ({
    id, name: id, enabled: true, baseUrl: `http://127.0.0.1:${address.port}/${id}`,
    protocol: id === "eyes" ? protocol : "openai", networkMode: "direct", apiKey: "fixture",
    sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  })) });
  gateway.store.setRoutes({ version: 1, defaultSlotId: "fixture", slots: [{
    slotId: "fixture", displayName: "Fixture", targets: [{ upstreamId: "writer", model: "writer" }],
    supportsImages: false, visionFallback: { upstreamId: "eyes", model: "reader" },
    maxTokens: 65_536, maxOutputTokens: 2_048,
  }] });
  await gateway.start();
  const base = "http://127.0.0.1:" + gateway.port;
  async function send(contents: GenAIContent[], key?: string) {
    const res = await fetch(base + "/v1beta/models/fixture:generateContent", {
      method: "POST", headers: { "content-type": "application/json",
        ...(key ? { authorization: "Bearer " + key } : { "x-agy-bridge-token": gateway.bridgeToken }) },
      body: JSON.stringify({ contents, systemInstruction: { parts: [{ text: "PRIVATE_SYSTEM" }] } }),
    });
    const body = await res.json();
    return { status: res.status, body, record: gateway.inspector.list().at(-1) };
  }
  async function issueKey(name: string) {
    const res = await fetch(base + "/admin/client-keys", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.adminToken },
      body: JSON.stringify({ name, slotIds: ["fixture"] }),
    });
    expect(res.status).toBe(201);
    return (await res.json()).key as string;
  }
  return { visual, primary, send, issueKey };
}

const chat = (finish_reason?: string) => ({ choices: [{ finish_reason, message: { content: report } }] });
const anthropic = (stop_reason?: string) => ({ stop_reason, content: [{ type: "text", text: report }] });
const responses = (status: string, reason?: string) => ({
  status, incomplete_details: { reason },
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: report }] }],
});

it.each([
  ["google-native", "truncated", googleResult("MAX_TOKENS")],
  ["google-native", "unreported finish", googleResult()],
  ["google-native", "thought only", googleResult("STOP", [{ thought: true, text: report }])],
  ["google-native", "unexpected tool", googleResult("STOP", [{ text: report }, { functionCall: call }])],
  ["google-native", "embedded error", { ...googleResult("STOP"), error: { code: 500, message: "UPSTREAM_SECRET" } }],
  ["openai", "truncated", chat("length")],
  ["openai", "unreported finish", chat()],
  ["anthropic", "truncated", anthropic("max_tokens")],
  ["anthropic", "unreported finish", anthropic()],
  ["openai-responses", "truncated", responses("incomplete", "max_output_tokens")],
  ["openai-responses", "not completed", responses("in_progress")],
] satisfies Array<[UpstreamProtocol, string, unknown]>)("rejects a %s %s relay without caching it", async (protocol, scenario, reply) => {
  const { visual, primary, send } = await setup(protocol, reply);
  const original = user({ text: "Read this" }, image);
  const failed = await send([original]);
  expect(failed.status).toBe(502);
  expect(failed.body.error.message).toContain("Vision relay failed");
  expect(JSON.stringify(failed.record)).not.toContain("UPSTREAM_SECRET");
  expect(failed.record?.sanitizations).toContainEqual(expect.objectContaining({ rule: "vision_relay_failed" }));
  expect(primary).toHaveLength(0);
  if (scenario === "embedded error") {
    expect(failed.record?.billing).toMatchObject([{ role: "vision:fallback", statusCode: 502 }]);
  } else if (protocol === "google-native") {
    expect(failed.record?.billing).toMatchObject([{ role: "vision:fallback", statusCode: 200, usage }]);
  }
  const followup = await send([original, assistant, ask("Any details?")]);
  expect(followup.status).toBe(200);
  expect(primary[0]).toContain("Earlier image omitted");
  expect(primary[0]).not.toContain(report);
  expect((await send([original])).status).toBe(502);
  expect(visual).toHaveLength(2);
});

it("replays split tool images only in the matching cached logical turn, with local image numbering", async () => {
  const { visual, primary, send, issueKey } = await setup();
  const a = await issueKey("A"), b = await issueKey("B");
  const history = [ask("PRIVATE_HISTORY"), assistant, toolCall, toolResult, user({ text: "CURRENT_FOCUS" }, image)];
  expect((await send(history, a)).status).toBe(200);
  expect(visual).toHaveLength(1);
  const read = JSON.parse(visual[0]!);
  expect(read.contents[0].parts).toEqual([
    expect.objectContaining({ text: expect.stringContaining("CURRENT_FOCUS") }),
    { text: "Image #1:" }, image, { text: "Image #2:" }, image,
  ]);
  for (const withheld of ["PRIVATE_HISTORY", "PRIVATE_SYSTEM", "ASSISTANT_HISTORY", "TOOL_BODY", call.id]) {
    expect(visual[0]).not.toContain(withheld);
  }
  expect(primary[0]).toContain("Image #1 described");
  expect(primary[0]).toContain("Image #2 described");
  expect(primary[0]).not.toContain(pixel);
  const messages = JSON.parse(primary[0]!).messages;
  expect(messages.findIndex((m: { role: string }) => m.role === "tool"))
    .toBeLessThan(messages.findIndex((m: unknown) => JSON.stringify(m).includes("CURRENT_FOCUS")));

  const replay = [...history, assistant, ask("Read it again")];
  expect((await send(replay, a)).record?.sanitizations).toContainEqual(expect.objectContaining({
    rule: "vision_relayed", cached: true, count: 2,
  }));
  expect(primary[1]).toContain(report);
  expect((await send(replay, b)).status).toBe(200);
  expect(primary[2]).not.toContain(report);
  expect(primary[2]?.match(/Earlier image omitted/g)).toHaveLength(2);
  expect((await send([...history.slice(0, -1), user({ text: "DIFFERENT_FOCUS" }, image), assistant, ask("Again")], a)).status)
    .toBe(200);
  expect(primary[3]).not.toContain(report);
  expect(visual).toHaveLength(1);
});

it("uses a generic prompt for a bare screenshot even when the preceding call matches", async () => {
  const { visual, send } = await setup();
  const previous = ask("MATCHED_USER_QUESTION");
  expect((await send([ask("PRIVATE_HISTORY"), assistant, previous, toolCall, toolResult])).status).toBe(200);
  expect(visual[0]).toContain("Analyze the attached image(s)");
  expect(visual[0]).not.toContain("User focus");
  expect(visual[0]).not.toContain("MATCHED_USER_QUESTION");
  expect(visual[0]).not.toContain("PRIVATE_HISTORY");
  expect(visual[0]).not.toContain("TOOL_BODY");
});

it("omits a historical public URL after an unsuccessful active refresh", async () => {
  const { visual, primary, send } = await setup("google-native", (attempt: number) =>
    googleResult(attempt === 1 ? "STOP" : "MAX_TOKENS"));
  const url = "https://example.org/fixture.png";
  const original = user({ text: "Read the screenshot" }, { fileData: { mimeType: "image/png", fileUri: url } });
  expect((await send([original])).status).toBe(200);
  expect(primary[0]).toContain(report);
  expect((await send([original])).status).toBe(502);
  expect((await send([original, assistant, ask("Any details?")])).status).toBe(200);
  expect(visual).toHaveLength(2);
  expect(primary[1]).toContain("Earlier image omitted");
  expect(primary.join("")).not.toContain(url);
  expect(primary[1]).not.toContain(report);
});
