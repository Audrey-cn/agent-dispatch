import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-midstream-"));
  const mock = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ error: { message: "late upstream failure" } })}\n\n`);
      res.end();
    });
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const address = mock.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ gateway: { enabled: false } }));
  const dispatch = createDispatchServer({
    dataDir: dir, port: 0, sandbox: true, configPath,
    ccSwitchLiveStatePath: join(dir, "live.json"),
  });
  cleanups.push(async () => {
    await dispatch.stop();
    mock.closeAllConnections();
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  dispatch.store.setUpstreams({
    version: 1,
    upstreams: [{
      id: "u", name: "Upstream", protocol: "openai", networkMode: "direct", enabled: true,
      sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
      apiKey: "fixture-key", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    }],
  });
  dispatch.store.setRoutes({
    version: 1, defaultSlotId: "s1",
    slots: [{
      slotId: "s1", displayName: "S1", maxTokens: 8192, maxOutputTokens: 512, supportsImages: false,
      targets: [{ upstreamId: "u", model: "m1" }],
    }],
  });
  await dispatch.start();
  return { base: "http://127.0.0.1:" + dispatch.port, token: dispatch.clientToken };
}

describe("mid-stream protocol error framing", () => {
  it("closes Anthropic streams with content_block_stop, event: error and message_stop", async () => {
    const { base, token } = await fixture();
    const response = await fetch(base + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "s1", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("event: content_block_start");
    expect(text).toContain("event: content_block_stop");
    expect(text).toContain("event: error");
    expect(text).toContain('"type":"error"');
    expect(text).toContain("event: message_stop");
    expect(text).not.toContain("data: {\"error\"");
  });

  it("emits response.failed for Responses streams and [DONE] for Chat streams", async () => {
    const { base, token } = await fixture();
    const responses = await fetch(base + "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ model: "s1", input: "hi", stream: true }),
    });
    expect(responses.status).toBe(200);
    const failed = await responses.text();
    expect(failed).toContain("event: response.output_text.delta");
    expect(failed).toContain("event: response.failed");
    expect(failed).toContain('"status":"failed"');
    expect(failed).not.toContain("event: response.completed");

    const chat = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ model: "s1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chat.status).toBe(200);
    const text = await chat.text();
    expect(text).toContain('"error":');
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });
});
