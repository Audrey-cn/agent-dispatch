import { resolveImageSidecarTarget } from "../src/capabilities/image-sidecar.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { CapabilitySidecarStore } from "../src/capabilities/sidecars-store.js";

const externalAttempts = vi.hoisted(() => ({ count: 0 }));
afterEach(() => { assert.equal(externalAttempts.count, 0); });
vi.mock("../src/adapters/transport.js", async importOriginal => {
  const real = await importOriginal<typeof import("../src/adapters/transport.js")>();
  return { ...real, dispatchFetch(input: string | URL, init?: RequestInit) {
    if (new URL(input).hostname !== "127.0.0.1") {
      externalAttempts.count++;
      throw Error("Unexpected external search");
    }
    return real.dispatchFetch(input, init, "direct");
  } };
});
import {
  buildAnthropicRequest,
  buildOpenAIRequest,
  createDispatchServer,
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

describe("Capability Sidecars: Web Search Policy, Image Soft-Degradation & PDF/Attachments", () => {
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

  it("keeps search on the selected provider until explicitly delegated and never cascades after rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-search-cascade-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    let seenSearchPrompt = false;
    const hits = { gemini: 0, search: 0, primary: 0 };
    const mock = await startMock((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.includes(":generateContent") || url.pathname.includes(":streamGenerateContent")) {
        hits.gemini++;
        // Simulate Gemini free-tier 403 on Google Search Grounding
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Search grounding requires paid tier" } }));
        return;
      }
      if (url.pathname === "/search") {
        hits.search++;
        // Mock SearXNG endpoint
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          results: [
            { title: "Dispatch Release Notes", url: "https://dispatch.dev/releases", content: "Dispatch v0.4 adds capability sidecars." },
          ],
        }));
        return;
      }
      hits.primary++;
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { messages?: Array<{ content?: string }>; stream?: boolean };
        const fullText = JSON.stringify(parsed.messages ?? []);
        if (fullText.includes("Dispatch Release Notes")) seenSearchPrompt = true;
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Dispatch v0.4 [1]" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Dispatch v0.4 [1]" }, finish_reason: "stop" }],
          }));
        }
      });
    });

    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      dispatch.store.setUpstreams({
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
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "primary",
        slots: [{
          slotId: "primary", displayName: "Primary", maxTokens: 65536, maxOutputTokens: 4096,
          supportsImages: false, targets: [{ upstreamId: "u-openai", model: "deepseek-chat" }],
        }],
      });

      const set = (search: object) => fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H, body: JSON.stringify({ version: 1, search }),
      }).then(r => r.json()) as Promise<{ effective: { search: { activeTier: string } } }>;
      const send = (tools: object[],more: object={}) => fetch(`${base}/v1beta/models/primary:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Dispatch release?" }] }], tools, ...more }),
      });
      const test = () => fetch(`${base}/admin/capability-sidecars/test-search`,{
        method:"POST", headers:H, body:"{}",
      });
      const geminiUpstreamId = "u-gemini-free";
      const geminiModel = "gemini-test";
      const searxngUrl = `http://127.0.0.1:${mock.port}`;
      const search = [{ googleSearch: {} }];
      assert.equal((await send(search)).status, 422);
      const auto = await set({ mode: "auto", geminiUpstreamId, geminiModel, searxngUrl });
      assert.equal(auto.effective.search.activeTier, "native-auto");
      const unavailable = await send([{google_search_retrieval:{}}]);
      assert.equal(unavailable.status,422);
      assert.match(await unavailable.text(), /Web search/);
      assert.equal((await test()).status,400);
      const logged = await fetch(`${base}/admin/error-logs`, { headers:H }).then(r => r.text());
      assert.match(logged, /web_search_unavailable/);
      for(const id of ["", "missing", "u-openai"]){
        const invalid = await set({mode:"gemini",geminiUpstreamId:id});
        assert.equal(invalid.effective.search.activeTier,"unconfigured");
        assert.equal((await send(search)).status,422);
      }
      assert.deepEqual(hits,{gemini:0,search:0,primary:0});

      const explicit = await set({ mode: "gemini", geminiUpstreamId });
      assert.equal(explicit.effective.search.activeTier,"gemini-reuse");
      assert.equal((await test()).status,400);
      assert.equal((await send(search)).status,403);
      assert.deepEqual(hits,{gemini:1,search:0,primary:0});
      const delegated = dispatch.inspector.list().at(-1)!;
      assert.equal(delegated.upstreamId, geminiUpstreamId);
      assert.equal(delegated.targetModel, geminiModel);
      assert.deepEqual(delegated.billing?.map(call => call.role), ["search"]);
      assert.ok(delegated.sanitizations.some(a => a.rule === "web_search_routed"));
      assert.ok(!delegated.sanitizations.some(a => a.rule === "web_search_unavailable"));
      // Client functions and ubiquitous tool declarations are not external search requests.
      const clientTool = {functionDeclarations:[{name:"search_web"}]};
      assert.equal((await send([clientTool])).status,200);
      assert.equal((await send([...search,clientTool])).status,200);
      assert.equal((await send(search,{toolConfig:{functionCallingConfig:{mode:"NONE"}}})).status,200);
      assert.equal((await send(search,{contents:[{role:"user",parts:[{text:"prior search"}]},
        {role:"user",parts:[{functionResponse:{name:"test",response:{output:"done"}}}]}]})).status,200);
      assert.deepEqual(hits,{gemini:1,search:0,primary:4});

      await set({mode:"searxng"});
      assert.equal((await test()).status,200);
      assert.deepEqual(hits,{gemini:1,search:1,primary:4});

      // 1. Non-streaming GenAI request with googleSearch
      const res = await fetch(`${base}/v1beta/models/primary:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "What is new in Dispatch?" }] }],
          tools: [{ googleSearch: {} }],
        }),
      }).then(r => r.json()) as { candidates?: Array<{ groundingMetadata?: { groundingChunks?: Array<{ web?: { uri: string } }> } }> };

      assert.equal(seenSearchPrompt, true);
      assert.equal(res.candidates?.[0]?.groundingMetadata?.groundingChunks?.[0]?.web?.uri, "https://dispatch.dev/releases");

      // 2. Streaming GenAI SSE request with googleSearch
      const sseText = await fetch(`${base}/v1beta/models/primary:streamGenerateContent?alt=sse`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Dispatch release?" }] }],
          tools: [{ googleSearch: {} }],
        }),
      }).then(r => r.text());
      assert.ok(sseText.includes("groundingMetadata"));
      assert.ok(sseText.includes("https://dispatch.dev/releases"));

      // 3. Anthropic inbound /v1/messages with web_search_20250305 uses the same service
      seenSearchPrompt = false;
      const anthRes = await fetch(`${base}/v1/messages`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          model: "primary",
          max_tokens: 128,
          messages: [{ role: "user", content: "Search Dispatch releases" }],
          tools: [{ type: "web_search_20250305", name: "web_search" }],
        }),
      });
      assert.equal(anthRes.status, 200);
      assert.deepEqual(hits,{gemini:1,search:4,primary:7});
      assert.equal(seenSearchPrompt, true);
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const webSearch = { type:"web_search", filters:{allowed_domains:["example.test"]} };
  const anthropicSearch = { type:"web_search_20250305", name:"web_search", max_uses:1 };
  const messages = [{role:"user", content:"Search Dispatch releases"}];
  it.each([
    ["openai", "/v1/chat/completions",
      {messages, web_search_options:{search_context_size:"low"}}, {search_context_size:"low"}],
    ["openai-responses", "/v1/responses",
      {input:"Search Dispatch releases", tools:[webSearch]}, [webSearch]],
    ["anthropic", "/v1/messages", {messages, max_tokens:128,tools:[anthropicSearch]}, [anthropicSearch]],
    ["google-native", "/v1beta/models/active:generateContent",
      {contents:[{role:"user",parts:[{text:"Search Dispatch releases"}]}],tools:[{google_search:{}}]}, [{googleSearch:{}}]],
  ] as const)("keeps native search on the active %s model and distinguishes unrelated rejections", async (protocol, path, input, tool) => {
    const dir = mkdtempSync(join(tmpdir(),"dispatch-follow-search-"));
    const seen: {url: string; key: string; body: Record<string, unknown>}[] = [];
    const server = await startMock((req,res) => {
      let body = "";
      req.on("data", c => {body += c;});
      req.on("end", () => {
        const key = req.headers["x-goog-api-key"] || req.headers["x-api-key"] || req.headers.authorization;
        seen.push({url: req.url || "", key:String(key), body:JSON.parse(body)});
        const message = seen.length === 1 ? "Invalid tool schema" : "Web search not supported for this model";
        res.writeHead(400, {"content-type":"application/json"}).end(JSON.stringify({error:{message}}));
      });
    });
    const dispatch = createDispatchServer({port:0,dataDir:dir,configPath:join(dir,"agy.json"),adminToken:"token"});
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const provider = {
        enabled:true, apiKey:"selected-key", baseUrl:`http://127.0.0.1:${server.port}/active`,
        sanitizer:{...DEFAULT_SANITIZER_FLAGS},
      };
      dispatch.store.setUpstreams({version:1, upstreams:[
        {...provider,id:"other",name:"Not selected",protocol:"google-native",apiKey:"other-key",baseUrl:`http://127.0.0.1:${server.port}/other`},
        {...provider,id:"selected",name:"Selected",protocol},
      ]});
      dispatch.store.setRoutes({version:1,defaultSlotId:"active", slots:[{
        slotId:"active",displayName:"Active",maxTokens:65536,maxOutputTokens:4096,supportsImages:false,
        targets:[{upstreamId:"selected",model:"primary-model"},{upstreamId:"other",model:"other-model"}],
      }]});
      const headers = {"content-type":"application/json","x-agy-bridge-token":dispatch.bridgeToken};
      for (let index = 0; index < 2; index++) {
        const result = await fetch(base + path,{method:"POST",headers,body:JSON.stringify(protocol==="google-native" ? input : {model:"active",...input})});
        assert.equal(result.status,400);
        const audits = dispatch.inspector.list().at(-1)!.sanitizations;
        assert.ok(audits.some(a => a.rule === "web_search_routed"));
        assert.equal(audits.some(a => a.rule === "web_search_unavailable"),index === 1);
      }
      assert.equal(seen.length,2);
      for(const row of seen) {
        assert.match(row.url,/^\/active/);
        assert.match(row.key,/selected-key$/);
        assert.deepEqual(row.body.tools ?? row.body.web_search_options,tool);
        assert.match(String(protocol==="google-native" ? row.url : row.body.model), /primary-model/);
      }
    } finally {
      await dispatch.stop();
      await server.stop();
      rmSync(dir,{recursive:true,force:true});
    }
  });

  it("keeps image delegation off for new installs and for cached MCP clients after disabling it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-image-off-"));
    const calls: string[] = [];
    const mock = await startMock((req, res) => {
      req.resume();
      calls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    });
    const dispatch = createDispatchServer({ sandbox: true, port: 0, dataDir: dir, configPath: join(dir, "local.json") });
    try {
      dispatch.store.setUpstreams({ version: 1, upstreams: ["google-native", "openai"].map(protocol => ({
        id: protocol, name: protocol, protocol, enabled: true, apiKey: "fixture-" + protocol,
        baseUrl: `http://127.0.0.1:${mock.port}/${protocol}`, sanitizer: DEFAULT_SANITIZER_FLAGS,
      })) });
      dispatch.store.setRoutes({ version: 1, defaultSlotId: "main", slots: [{
        slotId: "main", displayName: "Main", maxTokens: 4096, maxOutputTokens: 256, supportsImages: true,
        targets: [{ upstreamId: "openai", model: "primary" }],
      }] });
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const headers = { Authorization: "Bearer " + dispatch.adminToken, "content-type": "application/json" };
      const sidecars = base + "/admin/capability-sidecars";
      const call = async () => (await fetch(base + "/mcp", {
        method: "POST", headers: { ...headers, Authorization: "Bearer " + dispatch.mcpToken },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "dispatch_generate_image", arguments: { prompt: "test" } } }),
      })).json();
      assert.equal((await (await fetch(sidecars, { headers })).json()).image.mode, "off");
      assert.equal((await call()).result.isError, true);
      const response = await fetch(base + "/v1beta/models/main:generateContent", {
        method: "POST", headers: { ...headers, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Draw" }] }],
          generationConfig: { responseModalities: ["IMAGE", "TEXT"] } }),
      });
      assert.equal(response.status, 200);
      for (const mode of ["auto", "custom", "off"]) {
        const image = { mode, upstreamId: "google-native", model: "fixture-image" };
        assert.equal((await fetch(sidecars, { method: "PUT", headers, body: JSON.stringify({ version: 1, image }) })).status, 200);
        assert.deepEqual(new CapabilitySidecarStore(dir).get().image, image);
      }
      assert.equal((await call()).result.isError, true);
      assert.equal(calls.length, 1);
      assert.match(calls[0]!, /^\/openai\//);
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles image generation via soft-degradation when unconfigured and routes /images/generations when configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-img-sidecar-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const mock = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/v1/images/generations") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ b64_json: tinyPngB64, revised_prompt: "a blue cube" }],
            usage: { input_tokens: 11, output_tokens: 100, total_tokens: 111 } }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      // 1. No image upstream configured -> graceful HTTP 200 soft-degradation (even for unknown image model ID!)
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H, body: JSON.stringify({ version: 1, image: { mode: "auto" } }),
      });
      const softRes = await fetch(`${base}/v1beta/models/gemini-3.1-flash-lite-image:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Draw a cat" }] }],
          generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
        }),
      });
      assert.equal(softRes.status, 200);
      const softJson = await softRes.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.ok(softJson.candidates?.[0]?.content?.parts?.[0]?.text?.includes("未配置可用的图片生成通道"));
      assert.equal(dispatch.inspector.list().at(-1)?.responseState, "incomplete");

      // 2. Bind custom OpenAI-compatible image provider -> returns inlineData PNG
      dispatch.store.setUpstreams({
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
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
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
      assert.equal(dispatch.inspector.list().at(-1)?.responseState, "answer");
      assert.equal(dispatch.inspector.list().at(-1)?.billing?.[0]?.usage?.totalTokenCount, 111);
      const invalid = await fetch(`${base}/v1beta/models/gemini-3.1-flash-lite-image:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [
          { inlineData: { mimeType: "image/png", data: tinyPngB64 } },
        ] }] }),
      });
      assert.equal(invalid.status, 400);
      const stats = await (await fetch(base + "/admin/stats",{headers:H})).json();
      assert.equal(stats.requests, 3);
      assert.equal(stats.totalTokens, 111);
      assert.equal(stats.errors, 1);
      assert.equal(stats.outcomes.incomplete, 1);
      assert.equal(stats.outcomes.answer, 1);
      assert.equal(stats.fixes.image_sidecar_unconfigured, 1);
      assert.equal(stats.fixes.image_sidecar_routed, 1);
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns generated images to OpenAI Chat, Anthropic and Responses inbound callers (stream and non-stream)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-img-inbound-"));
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
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      dispatch.store.setUpstreams({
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
      const headers = { ...H, "x-agy-bridge-token": dispatch.bridgeToken };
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
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts upstream image sidecar errors and refuses private image URLs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-img-guard-"));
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
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      dispatch.store.setUpstreams({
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
      const headers = { ...H, "x-agy-bridge-token": dispatch.bridgeToken };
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
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps PDF inlineData to native Anthropic and Chat blocks with an explicit audio placeholder", () => {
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
      messages: Array<{ content: Array<{ type: string; text?: string; file?: { file_data: string } }> }>;
    };
    const oaiParts = oaiReq.messages[0]?.content ?? [];
    assert.ok(oaiParts.some(part => part.type === "file" && part.file?.file_data === "data:application/pdf;base64,JVBERi0xLjQ="));
    assert.ok(oaiParts.some(part => part.type === "text" && part.text?.includes("audio/mpeg")));
    assert.equal(oaiAudits.filter(a => a.rule === "attachment_downgraded").length, 1);
  });
});


it("resolves persisted Agnes models only for Agnes endpoints", () => {
  const dir = mkdtempSync(join(tmpdir(), "image-model-"));
  try {
    const model = "Agnes-image-2.1-flash";
    writeFileSync(join(dir, "capability-sidecars.json"), JSON.stringify({ image: { mode: "auto", model } }));
    const store = new CapabilitySidecarStore(dir);
    const upstream: UpstreamProfile = {
      id: "image", name: "image", protocol: "google-native", enabled: true, apiKey: "fixture",
      baseUrl: "https://generativelanguage.googleapis.com", sanitizer: DEFAULT_SANITIZER_FLAGS,
    };
    const resolve = (requested: string) => resolveImageSidecarTarget(store.get(), [upstream], requested)?.model;
    assert.equal(resolve("gemini-2.5-flash-image"), "gemini-2.5-flash-image");
    assert.equal(resolve(model), "gemini-3.1-flash-lite-image");
    assert.equal(store.getEffectiveStatus([upstream]).image.resolvedModel, "gemini-3.1-flash-lite-image");
    upstream.protocol = "openai";
    upstream.baseUrl = "https://api.openai.com";
    assert.equal(resolve(model), "gpt-image-1");
    upstream.baseUrl = "https://apihub.agnes-ai.com";
    assert.equal(resolve("other"), model);
    assert.equal(store.getEffectiveStatus([upstream]).image.resolvedModel, model);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
