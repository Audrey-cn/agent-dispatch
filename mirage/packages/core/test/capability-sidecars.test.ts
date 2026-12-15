import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  buildAnthropicRequest,
  buildOpenAIRequest,
  createMirageServer,
  DEFAULT_SANITIZER_FLAGS,
  parseBingRssXml,
  type GenAIRequestBody,
  type SanitizerAuditEvent,
  type UpstreamProfile,
} from "../src/index.js";

async function startMock(
  handler: Parameters<typeof createServer>[0],
): Promise<{ server: Server; port: number; stop(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    server,
    port,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe("Capability Sidecars: Web Search Cascade, Image Soft-Degradation & PDF/Attachments", () => {
  it("parses Bing CN RSS XML cleanly with entity decoding", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
<item><title><![CDATA[TypeScript &amp; Node]]></title><link>https://example.com/ts?a=1&amp;b=2</link><description>Fast &lt;b&gt;typed&lt;/b&gt; JS</description></item>
<item><title>Second Result</title><link>https://example.com/2</link><description>Summary 2</description></item>
</channel></rss>`;
    const items = parseBingRssXml(xml, 5);
    assert.equal(items.length, 2);
    assert.equal(items[0]?.title, "TypeScript & Node");
    assert.equal(items[0]?.url, "https://example.com/ts?a=1&b=2");
    assert.equal(items[0]?.snippet, "Fast typed JS");
  });

  it("cascades Gemini 403 -> SearXNG -> primary OpenAI model and synthesizes groundingMetadata (GenAI + Anthropic)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirage-search-cascade-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    let seenSearchPrompt = false;
    const mock = await startMock((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.includes(":generateContent") || url.pathname.includes(":streamGenerateContent")) {
        // Simulate Gemini free-tier 403 on Google Search Grounding
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Search grounding requires paid tier" } }));
        return;
      }
      if (url.pathname === "/search") {
        // Mock SearXNG endpoint
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          results: [
            { title: "Mirage Release Notes", url: "https://mirage.dev/releases", content: "Mirage v0.4 adds capability sidecars." },
          ],
        }));
        return;
      }
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { messages?: Array<{ content?: string }>; stream?: boolean };
        const fullText = JSON.stringify(parsed.messages ?? []);
        if (fullText.includes("Mirage Release Notes")) seenSearchPrompt = true;
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Mirage v0.4 [1]" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Mirage v0.4 [1]" }, finish_reason: "stop" }],
          }));
        }
      });
    });

    const mirage = createMirageServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await mirage.start();
      const base = `http://127.0.0.1:${mirage.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      mirage.store.setUpstreams({
        version: 1,
        upstreams: [
          {
            id: "u-openai", name: "Primary OpenAI", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-1",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
          {
            id: "u-gemini-free", name: "Gemini Free", protocol: "google-native",
            baseUrl: `http://127.0.0.1:${mock.port}/v1beta`, apiKey: "AIza-free",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
        ],
      });
      mirage.store.setRoutes({
        version: 1, defaultSlotId: "primary",
        slots: [{
          slotId: "primary", displayName: "Primary", maxTokens: 65536, maxOutputTokens: 4096,
          supportsImages: false, targets: [{ upstreamId: "u-openai", model: "deepseek-chat" }],
        }],
      });

      // Configure SearXNG URL as Tier 2 fallback (auto mode tries Gemini -> SearXNG)
      const savedSidecars = await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, search: { mode: "auto", searxngUrl: `http://127.0.0.1:${mock.port}` } }),
      }).then(r => r.json()) as { effective: { search: { activeTier: string } } };
      assert.equal(savedSidecars.effective.search.activeTier, "gemini-reuse");

      // 1. Non-streaming GenAI request with googleSearch
      const res = await fetch(`${base}/v1beta/models/primary:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": mirage.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "What is new in Mirage?" }] }],
          tools: [{ googleSearch: {} }],
        }),
      }).then(r => r.json()) as { candidates?: Array<{ groundingMetadata?: { groundingChunks?: Array<{ web?: { uri: string } }> } }> };

      assert.equal(seenSearchPrompt, true);
      assert.equal(res.candidates?.[0]?.groundingMetadata?.groundingChunks?.[0]?.web?.uri, "https://mirage.dev/releases");

      // 2. Streaming GenAI SSE request with googleSearch
      const sseText = await fetch(`${base}/v1beta/models/primary:streamGenerateContent?alt=sse`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": mirage.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Mirage release?" }] }],
          tools: [{ googleSearch: {} }],
        }),
      }).then(r => r.text());
      assert.ok(sseText.includes("groundingMetadata"));
      assert.ok(sseText.includes("https://mirage.dev/releases"));

      // 3. Anthropic inbound /v1/messages with web_search_20250305 shares the same cascade
      seenSearchPrompt = false;
      const anthRes = await fetch(`${base}/v1/messages`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": mirage.bridgeToken },
        body: JSON.stringify({
          model: "primary",
          max_tokens: 128,
          messages: [{ role: "user", content: "Search Mirage releases" }],
          tools: [{ type: "web_search_20250305", name: "web_search" }],
        }),
      });
      assert.equal(anthRes.status, 200);
      assert.equal(seenSearchPrompt, true);
    } finally {
      await mirage.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles image generation via soft-degradation when unconfigured and routes /images/generations when configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirage-img-sidecar-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const mock = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: tinyPngB64, revised_prompt: "a blue cube" }] }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    const mirage = createMirageServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await mirage.start();
      const base = `http://127.0.0.1:${mirage.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      // 1. No image upstream configured -> graceful HTTP 200 soft-degradation (even for unknown image model ID!)
      const softRes = await fetch(`${base}/v1beta/models/gemini-3.1-flash-lite-image:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": mirage.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Draw a cat" }] }],
          generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
        }),
      });
      assert.equal(softRes.status, 200);
      const softJson = await softRes.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.ok(softJson.candidates?.[0]?.content?.parts?.[0]?.text?.includes("未配置可用的图片生成通道"));

      // 2. Bind custom OpenAI-compatible image provider -> returns inlineData PNG
      mirage.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-img", name: "Mock Flux", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-img",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, image: { mode: "custom", upstreamId: "u-img", model: "flux-schnell" } }),
      });

      const imgRes = await fetch(`${base}/v1beta/models/gemini-3.1-flash-lite-image:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": mirage.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Draw a blue cube" }] }],
          generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
        }),
      });
      assert.equal(imgRes.status, 200);
      const imgJson = await imgRes.json() as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType: string; data: string } }> } }> };
      const imgPart = imgJson.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
      assert.equal(imgPart?.inlineData?.mimeType, "image/png");
      assert.equal(imgPart?.inlineData?.data, tinyPngB64);
    } finally {
      await mirage.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns generated images to OpenAI Chat, Anthropic and Responses inbound callers (stream and non-stream)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirage-img-inbound-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const mock = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: tinyPngB64, revised_prompt: "a blue cube" }] }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    const mirage = createMirageServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await mirage.start();
      const base = `http://127.0.0.1:${mirage.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      mirage.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-img", name: "Mock Flux", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-img",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, image: { mode: "custom", upstreamId: "u-img", model: "flux-schnell" } }),
      });
      const headers = { ...H, "x-agy-bridge-token": mirage.bridgeToken };
      const dataUrl = `data:image/png;base64,${tinyPngB64}`;

      const chat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", messages: [{ role: "user", content: "Draw a blue cube" }] }),
      }).then(r => r.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      assert.deepEqual(chat.choices?.[0]?.message?.content, [
        { type: "text", text: "a blue cube" },
        { type: "image_url", image_url: { url: dataUrl } },
      ]);

      const chatStream = await fetch(`${base}/v1/chat/completions`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", stream: true, messages: [{ role: "user", content: "Draw a blue cube" }] }),
      }).then(r => r.text());
      assert.ok(chatStream.includes('"type":"image_url"'));
      assert.ok(chatStream.includes(dataUrl));
      assert.ok(chatStream.includes("[DONE]"));

      const anthropic = await fetch(`${base}/v1/messages`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", max_tokens: 256, messages: [{ role: "user", content: "Draw a blue cube" }] }),
      }).then(r => r.json()) as { content?: Array<Record<string, unknown>> };
      assert.deepEqual(anthropic.content, [
        { type: "text", text: "a blue cube" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: tinyPngB64 } },
      ]);

      const anthropicStream = await fetch(`${base}/v1/messages`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", max_tokens: 256, stream: true, messages: [{ role: "user", content: "Draw a blue cube" }] }),
      }).then(r => r.text());
      assert.ok(anthropicStream.includes('"content_block":{"type":"image","source":{"type":"base64","media_type":"image/png"'));
      assert.ok(anthropicStream.includes("event: message_stop"));

      const responses = await fetch(`${base}/v1/responses`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", input: "Draw a blue cube" }),
      }).then(r => r.json()) as { output?: Array<Record<string, unknown>> };
      assert.ok(responses.output?.some(item => item.type === "image_generation_call" && item.result === tinyPngB64));

      const responsesStream = await fetch(`${base}/v1/responses`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", input: "Draw a blue cube", stream: true }),
      }).then(r => r.text());
      assert.ok(responsesStream.includes("event: response.output_item.done"));
      assert.ok(responsesStream.includes('"type":"image_generation_call"'));
      assert.ok(responsesStream.includes(tinyPngB64));
      assert.ok(responsesStream.includes("event: response.completed"));
    } finally {
      await mirage.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts upstream image sidecar errors and refuses private image URLs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mirage-img-guard-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
    const privateRequests: string[] = [];
    const mock = await startMock((req, res) => {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        if (req.method === "GET") {
          privateRequests.push(req.url ?? "");
          res.writeHead(200, { "content-type": "image/png" }).end("unexpected");
          return;
        }
        if (req.url !== "/v1/images/generations") {
          res.writeHead(404).end();
          return;
        }
        const prompt = String((JSON.parse(raw || "{}") as { prompt?: string }).prompt ?? "");
        if (prompt.includes("private")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${req.socket.localPort}/private.png` }] }));
          return;
        }
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key sk-live-secret1234567890" } }));
      });
    });
    const mirage = createMirageServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await mirage.start();
      const base = `http://127.0.0.1:${mirage.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      mirage.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-img", name: "Mock Flux", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-img",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, image: { mode: "custom", upstreamId: "u-img", model: "flux-schnell" } }),
      });
      const headers = { ...H, "x-agy-bridge-token": mirage.bridgeToken };
      const invoke = (text: string) => fetch(`${base}/v1/chat/completions`, {
        method: "POST", headers,
        body: JSON.stringify({ model: "gpt-image-1", messages: [{ role: "user", content: text }] }),
      });

      const leaked = await invoke("secret error");
      assert.equal(leaked.status, 500);
      const leakedText = await leaked.text();
      assert.ok(!leakedText.includes("sk-live-secret1234567890"));
      assert.ok(leakedText.includes("[REDACTED]"));

      const privateUrl = await invoke("private url");
      assert.equal(privateUrl.status, 502);
      assert.ok((await privateUrl.text()).includes("not allowed"));
      assert.deepEqual(privateRequests, []);
    } finally {
      await mirage.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps PDF inlineData to Anthropic native document block and safely downgrades non-image attachments on OpenAI", () => {
    const body: GenAIRequestBody = {
      contents: [{
        role: "user",
        parts: [
          { text: "Summarize this PDF and audio" },
          { inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQ=" } },
          { inlineData: { mimeType: "audio/mpeg", data: "SUQz" } },
        ],
      }],
    };
    const baseUpstream: UpstreamProfile = {
      id: "u1", name: "Test", protocol: "anthropic", baseUrl: "https://api.example.com",
      apiKey: "sk-1", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
    };

    const anthAudits: SanitizerAuditEvent[] = [];
    const anthReq = buildAnthropicRequest("claude-sonnet-4-5", body, false, baseUpstream, {}, anthAudits) as {
      messages: Array<{ content: Array<{ type: string; source?: { media_type?: string } }> }>;
    };
    const anthBlocks = anthReq.messages[0]?.content ?? [];
    assert.ok(anthBlocks.some(b => b.type === "document" && b.source?.media_type === "application/pdf"));
    assert.ok(anthAudits.some(a => a.rule === "pdf_document_mapped"));
    assert.ok(anthAudits.some(a => a.rule === "attachment_downgraded"));

    const oaiAudits: SanitizerAuditEvent[] = [];
    const oaiReq = buildOpenAIRequest("gpt-4o", body, false, { ...baseUpstream, protocol: "openai" }, {}, oaiAudits) as {
      messages: Array<{ content: string }>;
    };
    assert.equal(typeof oaiReq.messages[0]?.content, "string");
    assert.ok(oaiReq.messages[0]?.content.includes("application/pdf"));
    assert.ok(oaiReq.messages[0]?.content.includes("audio/mpeg"));
    assert.equal(oaiAudits.filter(a => a.rule === "attachment_downgraded").length, 2);
  });
});
