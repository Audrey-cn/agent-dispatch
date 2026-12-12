import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMirageServer } from "../src/index.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const path = "/v1beta/models/chat:";
const stream = path + "streamGenerateContent";
const prompt = { contents: [{ role: "user", parts: [{ text: "private input" }] }] };
const chat = { model: "chat", stream: true, messages: [{ role: "user", content: "private input" }] };
const delta = (text: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const end = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });
const answer = [delta("completed"), end("end_turn")];

async function fixture(sandbox = false) {
  const done = vi.fn<(hit: boolean) => void>();
  const begin = vi.fn<() => typeof done | undefined>(() => done);
  const replies: Array<object[] | number | "stall"> = [];
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("/images/generations")) return res.end('{"data":[{"b64_json":"YWJj"}]}');
    const search = req.url?.includes(":streamGenerateContent");
    if (!search && !JSON.parse(raw).stream) {
      return res.end('{"content":[{"type":"text","text":"nonstream"}],"stop_reason":"end_turn"}');
    }
    calls++;
    const response = search
      ? [{ candidates: [{ content: { parts: [{ text: "grounded" }] }, finishReason: "STOP" }] }]
      : replies.shift() ?? answer;
    if (typeof response === "number") return res.writeHead(response).end('{"error":"failed"}');
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (response === "stall") return res.write("data: " + JSON.stringify(delta("partial")) + "\n\n");
    for (const event of response) res.write("data: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw Error("No fixture port");
  const baseUrl = "http://127.0.0.1:" + addr.port;
  const dataDir = mkdtempSync(join(tmpdir(), "mirage-research-"));
  const app = createMirageServer({
    dataDir, port: 0, sandbox, beginStreamSample: begin, retryBaseMs: 0, maxTransientRetries: 1,
    configPath: join(dataDir, "external.json"), ccSwitchLiveStatePath: join(dataDir, "switch.json"),
  });
  cleanup.push(async () => {
    await app.stop();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  });
  app.store.setUpstreams({ version: 1, upstreams: ["anthropic", "google-native", "openai"].map(protocol => ({
    id: protocol, name: protocol, protocol, baseUrl, apiKey: "fixture", enabled: true, continuationMode: "adaptive",
  })) });
  app.store.setRoutes({ version: 1, defaultSlotId: "chat", slots: [{
    slotId: "chat", displayName: "Chat", maxTokens: 65536, maxOutputTokens: 2048, supportsImages: true,
    targets: [{ upstreamId: "anthropic", model: "fixture" }],
  }] });
  await app.start();
  const url = "http://127.0.0.1:" + app.port;
  const headers = { authorization: "Bearer " + app.clientToken, "content-type": "application/json" };
  async function post(endpoint = stream, body: object = prompt, extra = {}, status = 200) {
    const res = await fetch(url + endpoint, {
      method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.status, endpoint).toBe(status);
    return text;
  }
  return { app, url, headers, baseUrl, begin, done, post, replies, calls: () => calls };
}

it("reports exactly one boolean for each single-pass answer or dispatched tool", async () => {
  const { begin, done, post, replies } = await fixture();
  expect(await post("/v1/chat/completions", chat)).toContain("completed");
  replies.push([
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "one", name: "lookup", input: {} } },
    { type: "content_block_stop", index: 0 }, end("tool_use"),
  ]);
  expect(await post(stream, { ...prompt, tools: [{ functionDeclarations: [{ name: "lookup" }] }] })).toContain("functionCall");
  expect(begin.mock.calls).toEqual([[], []]);
  expect(done.mock.calls).toEqual([[true], [true]]);
});

it("reports one miss for a recovered retry, an extra continuation, or an interrupted stream", async () => {
  const { post, replies, calls, done, url, headers } = await fixture();
  replies.push(503, answer, [
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "draft" } },
    end("max_tokens"),
  ], answer, "stall");
  expect(await post()).toContain("completed");
  expect(calls()).toBe(2);
  expect(await post()).toContain("completed");
  expect(calls()).toBe(4);
  const res = await fetch(url + stream, { method: "POST", headers, body: JSON.stringify(prompt) });
  const reader = res.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("partial");
  await reader.cancel();
  await vi.waitFor(() => expect(done.mock.calls).toEqual([[false], [false], [false]]));
  expect(calls()).toBe(5);
});

it("counts a selected target's HTTP error and a truncated HTTP 200 as misses", async () => {
  const { post, replies, done, calls } = await fixture();
  replies.push(400, [delta("truncated"), end("max_tokens")]);
  await post(stream, prompt, {}, 400);
  expect(await post()).toContain("truncated");
  expect(calls()).toBe(2);
  expect(done.mock.calls).toEqual([[false], [false]]);
});

it("excludes unauthorized requests, probes, non-streams, token counts, stateless and independent sidecars", async () => {
  const { app, post, begin, done, baseUrl } = await fixture();
  const admin = { authorization: "Bearer " + app.adminToken };
  await post(stream, prompt, { authorization: "Bearer invalid" }, 401);
  await post("/admin/probe", { slotId: "chat" }, admin);
  expect(begin).not.toHaveBeenCalled();
  expect(await post(path + "generateContent")).toContain("nonstream");
  expect(await post(path + "countTokens")).toContain("totalTokens");
  expect(await post(stream, prompt, { "x-upstream-url": baseUrl, "x-upstream-protocol": "anthropic" })).toContain("completed");
  const settings = { image: { mode: "custom", upstreamId: "openai", model: "fixture" } };
  const updated = await fetch("http://127.0.0.1:" + app.port + "/admin/capability-sidecars", {
    method: "PUT", headers: admin, body: JSON.stringify(settings),
  });
  expect(updated.status).toBe(200);
  await updated.text();
  expect(await post(stream, { ...prompt, generationConfig: { responseModalities: ["IMAGE"] } })).toContain("inlineData");
  // An empty query also prevents any fallback to external search providers.
  expect(await post(stream, { contents: [], tools: [{ googleSearch: {} }] })).toContain("grounded");
  app.store.setUpstreams({ version: 1, upstreams: [] });
  await post(stream, prompt, {}, 404);
  expect(done).not.toHaveBeenCalled();
});

it("takes permission before the body arrives and never retroactively includes a pending upload", async () => {
  const { app, url, headers, begin, done } = await fixture();
  begin.mockReturnValueOnce(undefined);
  const started = once(app.server, "request");
  const req = request(url + "/v1/chat/completions", { method: "POST", headers });
  const response = once(req, "response");
  req.flushHeaders();
  await started;
  const beforeBody = begin.mock.calls.length;
  req.end(JSON.stringify(chat));
  const [res] = await response;
  let text = "";
  for await (const chunk of res) text += chunk;
  expect(text).toContain("completed");
  expect(beforeBody).toBe(1);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(done).not.toHaveBeenCalled();
});

it("keeps inference available when either research callback throws", async () => {
  const { begin, done, post } = await fixture();
  const fail = () => { throw Error("research unavailable"); };
  begin.mockImplementationOnce(fail);
  done.mockImplementationOnce(fail);
  expect(await post()).toContain("completed");
  expect(await post()).toContain("completed");
  expect(done.mock.calls).toEqual([[true]]);
});

it("never requests permission in sandbox mode", async () => {
  const { begin, post } = await fixture(true);
  expect(await post()).toContain("completed");
  expect(begin).not.toHaveBeenCalled();
});
