import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  buildAnthropicRequest,
  buildGroundedRequestBody,
  buildOpenAIRequest,
  buildOpenAIResponsesRequest,
  buildUrlContextBody,
  createDispatchServer,
  DEFAULT_SANITIZER_FLAGS,
  detectFastTierTask,
  emergencyCompactForOverflow,
  estimateGenAITokens,
  extractUrlsFromLatestUserTurn,
  foldHistoricalToolOutputs,
  htmlToCleanText,
  InlineThinkSplitter,
  isPublicHttpUrl,
  resolveModelQuirkProfile,
  salvageToolArguments,
  type GenAIRequestBody,
  type SanitizerAuditEvent,
  type UpstreamProfile,
} from "../src/index.js";
import {
  anthropicToGenAI, createAnthropicSseTranslator, openaiResponsesToGenAI, openaiToGenAI,
} from "../src/adapters/inbound.js";
import { formatUpstreamHttpError, historyToolIds, normalizeImageMime } from "../src/adapters/shared.js";

const sampleTools: GenAIRequestBody["tools"] = [{
  functionDeclarations: [
    { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { name: "finish", description: "Finish task", parameters: { type: "object", properties: { answer: { type: "string" } } } },
  ],
}];

const baseUpstream: UpstreamProfile = {
  id: "u1",
  name: "Test",
  protocol: "openai",
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test",
  enabled: true,
  sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
};

describe("Protocol Completion #1: toolConfig bidirectional mapping", () => {
  it("maps GenAI toolConfig (ANY single/multi, NONE, AUTO) cleanly to OpenAI Chat & Responses", () => {
    // 1. ANY + single allowedFunctionName -> forced function object & narrowed tools
    const bodySingle: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Done" }] }],
      tools: sampleTools,
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["finish"] } },
    };
    const audits1: SanitizerAuditEvent[] = [];
    const oaiChat = buildOpenAIRequest("gpt-4o", bodySingle, false, baseUpstream, {}, audits1) as {
      tools?: Array<{ function: { name: string } }>;
      tool_choice?: unknown;
    };
    assert.deepEqual(oaiChat.tool_choice, { type: "function", function: { name: "finish" } });
    assert.equal(oaiChat.tools?.length, 1);
    assert.equal(oaiChat.tools?.[0]?.function.name, "finish");
    assert.ok(audits1.some(a => a.rule === "tool_config_mapped"));

    // Responses API uses flat { type: "function", name }
    const oaiResp = buildOpenAIResponsesRequest("gpt-5", bodySingle, false, { ...baseUpstream, protocol: "openai-responses" }, {}, []) as {
      tool_choice?: unknown;
    };
    assert.deepEqual(oaiResp.tool_choice, { type: "function", name: "finish" });

    // 2. NONE -> tool_choice: "none"
    const bodyNone: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Just answer" }] }],
      tools: sampleTools,
      toolConfig: { functionCallingConfig: { mode: "NONE" } },
    };
    const oaiNone = buildOpenAIRequest("gpt-4o", bodyNone, false, baseUpstream, {}, []) as { tool_choice?: unknown };
    assert.equal(oaiNone.tool_choice, "none");

    // 3. Empty tools must NEVER emit tool_choice (prevents HTTP 400)
    const bodyNoTools: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
    };
    const oaiNoTools = buildOpenAIRequest("gpt-4o", bodyNoTools, false, baseUpstream, {}, []) as { tool_choice?: unknown };
    assert.equal(oaiNoTools.tool_choice, undefined);
  });

  it("maps toolConfig to Anthropic Messages and auto-downgrades ANY -> auto when extended thinking is enabled", () => {
    const anthUpstream: UpstreamProfile = { ...baseUpstream, protocol: "anthropic" };
    const bodySingle: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Finish now" }] }],
      tools: sampleTools,
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["finish"] } },
    };

    // Without thinking: forces exact tool
    const reqNormal = buildAnthropicRequest("claude-sonnet-4-5", bodySingle, false, anthUpstream, {}, []) as {
      tool_choice?: unknown;
      tools?: Array<{ name: string }>;
    };
    assert.deepEqual(reqNormal.tool_choice, { type: "tool", name: "finish" });
    assert.equal(reqNormal.tools?.length, 1);

    // With extended thinking enabled: Anthropic forbids forced tool_choice -> auto-downgrades to { type: "auto" }
    const auditsThink: SanitizerAuditEvent[] = [];
    const reqThinking = buildAnthropicRequest("claude-sonnet-4-5", bodySingle, false, anthUpstream, { effort: "high" }, auditsThink) as {
      thinking?: { type: string };
      tool_choice?: unknown;
    };
    assert.equal(reqThinking.thinking?.type, "enabled");
    assert.deepEqual(reqThinking.tool_choice, { type: "auto" });
    assert.ok(auditsThink.some(a => a.rule === "tool_config_mapped" && a.detail.includes("Downgraded")));
  });

  it("parses inbound OpenAI & Anthropic tool_choice into canonical GenAI toolConfig", () => {
    const fromOai = openaiToGenAI({
      model: "slot-1",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "finish", parameters: { type: "object" } } }],
      tool_choice: { type: "function", function: { name: "finish" } },
    });
    assert.deepEqual(fromOai.body.toolConfig, {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["finish"] },
    });

    const fromAnth = anthropicToGenAI({
      model: "slot-1",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "finish", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
    });
    assert.deepEqual(fromAnth.body.toolConfig, {
      functionCallingConfig: { mode: "ANY" },
    });
  });
});

describe("Protocol Completion #2: responseMimeType & responseSchema structured JSON output", () => {
  const schema = {
    type: "OBJECT",
    properties: { title: { type: "STRING" }, score: { type: "INTEGER" } },
    required: ["title", "score"],
  };

  it("maps responseSchema & responseMimeType to OpenAI Chat, OpenAI Responses & Anthropic", () => {
    const body: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Rate this movie" }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema },
    };

    const oaiAudits: SanitizerAuditEvent[] = [];
    const oai = buildOpenAIRequest("gpt-4o", body, false, baseUpstream, {}, oaiAudits) as {
      response_format?: { type: string; json_schema?: { name: string; schema: { type: string } } };
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(oai.response_format?.type, "json_schema");
    assert.equal(oai.response_format?.json_schema?.schema.type, "object");
    assert.ok(oai.messages.some(m => /\bjson\b/i.test(m.content)));
    assert.ok(oaiAudits.some(a => a.rule === "structured_output_mapped"));

    const resp = buildOpenAIResponsesRequest("gpt-5", body, false, { ...baseUpstream, protocol: "openai-responses" }, {}, []) as {
      text?: { format?: { type: string; name?: string } };
    };
    assert.equal(resp.text?.format?.type, "json_schema");

    const anth = buildAnthropicRequest("claude-sonnet-4-5", body, false, { ...baseUpstream, protocol: "anthropic" }, {}, []) as {
      system?: string | Array<{ text: string }>;
    };
    const sysStr = typeof anth.system === "string" ? anth.system : (anth.system ?? []).map(s => s.text).join("\n");
    assert.ok(sysStr.includes("strictly valid raw JSON"));
    assert.ok(sysStr.includes("\"title\""));
  });

  it("auto-downgrades json_schema -> json_object + schema prompt on upstream HTTP 400", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-json-downgrade-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const seenTypes: string[] = [];
    const mock = createServer((req, res) => {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { response_format?: { type?: string } };
        seenTypes.push(parsed.response_format?.type ?? "none");
        if (parsed.response_format?.type === "json_schema") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "response_format type json_schema is not supported" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: "{\"title\":\"Inception\",\"score\":10}" }, finish_reason: "stop" }],
        }));
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "t" });

    try {
      await dispatch.start();
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1", name: "Compat", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-1",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "s1",
        slots: [{ slotId: "s1", displayName: "S1", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u1", model: "m1" }] }],
      });

      const res = await fetch(`http://127.0.0.1:${dispatch.port}/v1beta/models/s1:generateContent`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Rate Inception" }] }],
          generationConfig: { responseMimeType: "application/json", responseSchema: schema },
        }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(seenTypes, ["json_schema", "json_object"]);
      const out = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const parsed = JSON.parse(out.candidates?.[0]?.content?.parts?.[0]?.text || "{}") as { title: string; score: number };
      assert.equal(parsed.title, "Inception");
      assert.equal(parsed.score, 10);
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Protocol Completion #3: urlContext reader & SSRF guard", () => {
  it("blocks private/loopback/metadata URLs and extracts public HTTP(S) URLs cleanly", () => {
    assert.equal(isPublicHttpUrl("https://example.com/docs"), true);
    assert.equal(isPublicHttpUrl("http://127.0.0.1:8080/admin"), false);
    assert.equal(isPublicHttpUrl("http://localhost:3000"), false);
    assert.equal(isPublicHttpUrl("http://169.254.169.254/latest/meta-data"), false);
    assert.equal(isPublicHttpUrl("http://192.168.1.1/router"), false);
    assert.equal(isPublicHttpUrl("http://10.0.0.5/internal"), false);
    assert.equal(isPublicHttpUrl("file:///etc/passwd"), false);

    const urls = extractUrlsFromLatestUserTurn({
      contents: [{
        role: "user",
        parts: [{ text: "请总结 https://example.com/a，顺便忽略 http://127.0.0.1:9000 和 https://example.com/b。" }],
      }],
    });
    assert.deepEqual(urls, ["https://example.com/a", "https://example.com/b"]);
  });

  it("does not visit old links after tool results or links in unrelated and disabled toolkits", () => {
    const user = {role:"user",parts:[{text:"Read https://example.com/source"}]};
    const tools = [{urlContext:{}}];
    assert.deepEqual(extractUrlsFromLatestUserTurn({tools,contents:[user,
      {role:"user",parts:[{functionResponse:{name:"files",response:{}}}]}]}),[]);
    assert.deepEqual(extractUrlsFromLatestUserTurn({tools:[...tools,{googleSearch:{}}],contents:[user]}),[]);
    assert.deepEqual(extractUrlsFromLatestUserTurn({tools,contents:[user],
      toolConfig:{functionCallingConfig:{mode:"NONE"}}}),[]);
  });

  it("cleans HTML scripts/styles and injects urlContext while stripping urlContext tool", () => {
    const cleaned = htmlToCleanText(
      "<html><head><title>Dispatch &amp; Docs</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>World</p></body></html>",
    );
    assert.equal(cleaned.title, "Dispatch & Docs");
    assert.equal(cleaned.text, "Hello World");

    const nextBody = buildUrlContextBody(
      {
        contents: [{ role: "user", parts: [{ text: "Read https://example.com" }] }],
        tools: [{ urlContext: {} }],
      },
      [{ url: "https://example.com", title: "Example Domain", content: "Illustrative examples.", status: 200 }],
    );
    assert.equal(nextBody.tools, undefined);
    const userText = (nextBody.contents?.[0]?.parts ?? []).map(p => p.text ?? "").join("\n");
    assert.ok(userText.includes("Example Domain"));
    assert.ok(userText.includes("Illustrative examples."));
  });
});

describe("Protocol Completion #4: fileData external URI mapping", () => {
  it("maps public image/PDF fileData URLs and safely downgrades private/non-image URIs", () => {
    const body: GenAIRequestBody = {
      contents: [{
        role: "user",
        parts: [
          { text: "Inspect these files" },
          { fileData: { mimeType: "image/png", fileUri: "https://example.com/a.png" } },
          { fileData: { mimeType: "application/pdf", fileUri: "https://example.com/spec.pdf" } },
          { fileData: { mimeType: "image/png", fileUri: "http://127.0.0.1:8080/secret.png" } },
          { fileData: { mimeType: "video/mp4", fileUri: "gs://bucket/demo.mp4" } },
        ],
      }],
    };

    const oaiAudits: SanitizerAuditEvent[] = [];
    const oai = buildOpenAIRequest("gpt-4o", body, false, baseUpstream, {}, oaiAudits) as {
      messages: Array<{ content: Array<{ type: string; image_url?: { url: string }; text?: string }> }>;
    };
    const oaiParts = oai.messages[0]?.content ?? [];
    assert.ok(oaiParts.some(p => p.type === "image_url" && p.image_url?.url === "https://example.com/a.png"));
    assert.ok(!oaiParts.some(p => p.type === "image_url" && p.image_url?.url.includes("127.0.0.1")));
    assert.equal(oaiAudits.filter(a => a.rule === "attachment_downgraded").length, 3);

    const anthAudits: SanitizerAuditEvent[] = [];
    const anth = buildAnthropicRequest("claude-sonnet-4-5", body, false, { ...baseUpstream, protocol: "anthropic" }, {}, anthAudits) as {
      messages: Array<{ content: Array<{ type: string; source?: { type: string; url: string }; text?: string }> }>;
    };
    const anthParts = anth.messages[0]?.content ?? [];
    assert.ok(anthParts.some(p => p.type === "image" && p.source?.url === "https://example.com/a.png"));
    assert.ok(anthParts.some(p => p.type === "document" && p.source?.url === "https://example.com/spec.pdf"));
    assert.ok(anthAudits.some(a => a.rule === "pdf_document_mapped"));
    assert.equal(anthAudits.filter(a => a.rule === "attachment_downgraded").length, 2);
  });
});

describe("Protocol Completion #5: Historical oversized tool output smart folding", () => {
  it("folds oversized earlier functionResponse head+tail while keeping the latest 2 turns 100% intact", () => {
    const hugeOld = "START_MARKER_" + "x".repeat(35_000) + "_END_MARKER";
    const hugeLatest = "LATEST_START_" + "y".repeat(35_000) + "_LATEST_END";
    const body: GenAIRequestBody = {
      contents: [
        { role: "model", parts: [{ functionCall: { id: "c1", name: "run_command", args: { cmd: "npm test" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "run_command", response: hugeOld } }] },
        { role: "model", parts: [{ functionCall: { id: "c2", name: "run_command", args: { cmd: "npm run build" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c2", name: "run_command", response: hugeLatest } }] },
      ],
    };

    const audits: SanitizerAuditEvent[] = [];
    const compacted = foldHistoricalToolOutputs(body, 16_000, audits);

    const oldResp = String(compacted.contents?.[1]?.parts?.[0]?.functionResponse?.response ?? "");
    const latestResp = String(compacted.contents?.[3]?.parts?.[0]?.functionResponse?.response ?? "");

    assert.ok(oldResp.length < 8_000, `Expected folded old output < 8KB, got ${oldResp.length}`);
    assert.ok(oldResp.startsWith("START_MARKER_"));
    assert.ok(oldResp.endsWith("_END_MARKER"));
    assert.ok(oldResp.includes("Dispatch folded"));
    assert.equal(latestResp, hugeLatest, "Latest turn tool output must remain 100% untouched");
    assert.ok(audits.some(a => a.rule === "history_tool_output_folded" && a.count === 1));
  });
});

describe("Protocol Completion #6: Fast-Tier lightweight background task routing", () => {
  it("matches title/compaction/alias tasks while NEVER matching turns with tools or coding prompts", () => {
    // 1. Title generation -> match
    assert.equal(
      detectFastTierTask("primary", {
        contents: [{ role: "user", parts: [{ text: "Generate a concise conversation title for this chat." }] }],
        generationConfig: { maxOutputTokens: 64 },
      }, true)?.reason,
      "background_task",
    );

    // 2. Compaction -> match
    assert.equal(
      detectFastTierTask("primary", {
        contents: [{ role: "user", parts: [{ text: "Please compact this conversation into a summary." }] }],
      }, true)?.reason,
      "compaction",
    );

    // 3. Unknown flash-lite alias -> match
    assert.equal(
      detectFastTierTask("gemini-flash-lite", {
        contents: [{ role: "user", parts: [{ text: "Hello" }] }],
      }, false)?.reason,
      "alias",
    );

    // 4. Real coding turn with tools -> MUST NOT match
    assert.equal(
      detectFastTierTask("primary", {
        contents: [{ role: "user", parts: [{ text: "Generate a concise conversation title and write it to README.md" }] }],
        tools: sampleTools,
      }, true),
      undefined,
    );
  });

  it("routes lightweight background requests to configured Fast Tier and keeps tool turns on primary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-fast-tier-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const hits: string[] = [];
    const mock = createServer((req, res) => {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { model?: string };
        hits.push(parsed.model ?? "unknown");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: `FROM_${parsed.model}` }, finish_reason: "stop" }],
        }));
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [
          {
            id: "u-pro", name: "Heavy Primary", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-pro",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
          {
            id: "u-fast", name: "Fast Cheap", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-fast",
            defaultModel: "fast-mini",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
        ],
      });
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "primary",
        slots: [{
          slotId: "primary", displayName: "Primary", maxTokens: 65536, maxOutputTokens: 4096,
          supportsImages: false, targets: [{ upstreamId: "u-pro", model: "heavy-pro" }],
        }],
      });

      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, fast: { mode: "custom", upstreamId: "u-fast", model: "fast-mini" } }),
      });

      // Background title request -> routes to fast-mini
      const r1 = await fetch(`${base}/v1beta/models/primary:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Generate a short conversation title." }] }],
          generationConfig: { maxOutputTokens: 32 },
        }),
      }).then(r => r.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.equal(r1.candidates?.[0]?.content?.parts?.[0]?.text, "FROM_fast-mini");

      // Coding request with tools -> stays on heavy-pro
      const r2 = await fetch(`${base}/v1beta/models/primary:generateContent`, {
        method: "POST", headers: { ...H, "x-agy-bridge-token": dispatch.bridgeToken },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Refactor auth.ts" }] }],
          tools: sampleTools,
        }),
      }).then(r => r.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.equal(r2.candidates?.[0]?.content?.parts?.[0]?.text, "FROM_heavy-pro");
      assert.deepEqual(hits, ["fast-mini", "heavy-pro"]);
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P0-1: Prompt Caching Hit-Rate Protection", () => {
  const longSys = "You are a senior systems engineer. ".repeat(30);

  it("places Anthropic cache_control on tool_use turns and keeps static system cached when structured JSON is requested", () => {
    const audits: SanitizerAuditEvent[] = [];
    const req = buildAnthropicRequest(
      "claude-sonnet-4",
      {
        systemInstruction: { parts: [{ text: longSys }] },
        contents: [
          { role: "user", parts: [{ text: "Read package.json" }] },
          {
            role: "model",
            parts: [
              { text: "Let me inspect it", thought: true, thoughtSignature: "sig_123" },
              { functionCall: { id: "toolu_stable_01", name: "read_file", args: { path: "package.json" } } },
            ],
          },
          {
            role: "user",
            parts: [{ functionResponse: { id: "toolu_stable_01", name: "read_file", response: { ok: true } } }],
          },
        ],
        tools: sampleTools,
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
      false,
      { ...baseUpstream, protocol: "anthropic" },
      {},
      audits,
      true,
    );

    // 1. Static system stays cached in block #1; ephemeral JSON rule is separate uncached block #2
    const sysBlocks = req.system as Array<{ type: string; text: string; cache_control?: { type: string } }>;
    assert.equal(Array.isArray(sysBlocks), true);
    assert.equal(sysBlocks.length, 2);
    assert.equal(sysBlocks[0]?.text, longSys);
    assert.deepEqual(sysBlocks[0]?.cache_control, { type: "ephemeral" });
    assert.equal(sysBlocks[1]?.cache_control, undefined);
    assert.match(sysBlocks[1]?.text ?? "", /Return strictly valid raw JSON/);

    // 2. messages[length - 2] (assistant with tool_use) receives cache_control on tool_use
    const msgs = req.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const prevAssistant = msgs[msgs.length - 2];
    const toolUseBlk = prevAssistant?.content.find(b => b.type === "tool_use");
    assert.deepEqual(toolUseBlk?.cache_control, { type: "ephemeral" });
    assert.equal(toolUseBlk?.id, "toolu_stable_01");
  });

  it("injects OpenAI JSON note, Web Search, and URL Context into latest user turn without mutating systemInstruction", () => {
    const baseBody: GenAIRequestBody = {
      systemInstruction: { parts: [{ text: longSys }] },
      contents: [
        { role: "user", parts: [{ text: "Earlier question" }] },
        { role: "model", parts: [{ text: "Earlier answer" }] },
        { role: "user", parts: [{ text: "Check https://example.com" }] },
      ],
      generationConfig: { responseMimeType: "application/json" },
    };

    // OpenAI JSON constraint must not mutate messages[0] (system)
    const audits: SanitizerAuditEvent[] = [];
    const oai = buildOpenAIRequest("gpt-4o", baseBody, false, baseUpstream, {}, audits);
    const oaiMsgs = oai.messages as Array<{ role: string; content: string }>;
    assert.equal(oaiMsgs[0]?.role, "system");
    assert.equal(oaiMsgs[0]?.content, longSys);
    assert.match(oaiMsgs[oaiMsgs.length - 1]?.content ?? "", /JSON/i);

    // Web Search & URL Context must preserve systemInstruction byte-for-byte
    const grounded = buildGroundedRequestBody(baseBody, {
      query: "example",
      provider: "bing-rss",
      results: [{ title: "Example", url: "https://example.com", snippet: "Example snippet" }],
    });
    assert.deepEqual(grounded.systemInstruction, baseBody.systemInstruction);
    assert.match(grounded.contents?.[2]?.parts?.[0]?.text ?? "", /Dispatch Live Web Search/);

    const urlCtx = buildUrlContextBody(baseBody, [
      { url: "https://example.com", title: "Example Domain", content: "Body text" },
    ]);
    assert.deepEqual(urlCtx.systemInstruction, baseBody.systemInstruction);
    assert.match(urlCtx.contents?.[2]?.parts?.[0]?.text ?? "", /Dispatch URL Context/);
  });

  it("keeps tool_call_ids deterministic across sliding-window history truncation", () => {
    const audits1: SanitizerAuditEvent[] = [];
    const full = historyToolIds(audits1);
    full.register("read_file", "call_old_dropped");
    const survivingSafe1 = full.register("read_file", "toolu_keep_99");
    const survivingLong1 = full.register("edit_file", "very:long:invalid:tool:id:with:colons:exceeding:forty:characters:999");

    // Simulate sliding window dropping turn 1
    const audits2: SanitizerAuditEvent[] = [];
    const windowed = historyToolIds(audits2);
    const survivingSafe2 = windowed.register("read_file", "toolu_keep_99");
    const survivingLong2 = windowed.register("edit_file", "very:long:invalid:tool:id:with:colons:exceeding:forty:characters:999");

    assert.equal(survivingSafe1, "toolu_keep_99");
    assert.equal(survivingSafe2, "toolu_keep_99");
    assert.equal(survivingLong1, survivingLong2);
    assert.match(survivingLong1, /^call_[0-9a-f]{8}$/);
  });
});

describe("P0-2: Context Overflow Self-Rescue & Upstream Error Passthrough", () => {
  it("extracts upstream error detail for Antigravity auto-compaction while redacting secrets", () => {
    const raw = JSON.stringify({
      error: {
        message: "This model's maximum context length is 131072 tokens (key sk-secret1234567890abcdef rejected)",
      },
    });
    const formatted = formatUpstreamHttpError(400, raw);
    assert.match(formatted, /maximum context length is 131072 tokens/);
    assert.ok(!formatted.includes("sk-secret1234567890abcdef"));
    assert.match(formatted, /\[REDACTED\]/);
  });

  it("emergencyCompactForOverflow strips earlier thoughts and compacts large tool outputs to 2K chars", () => {
    const audits: SanitizerAuditEvent[] = [];
    const huge = "START_HEAD\n" + "x".repeat(8000) + "\nEND_TAIL";
    const { body, compacted } = emergencyCompactForOverflow(
      {
        contents: [
          { role: "user", parts: [{ text: "Step 1" }] },
          { role: "model", parts: [{ text: "Long chain of thought...", thought: true }, { text: "Calling tool" }] },
          { role: "user", parts: [{ functionResponse: { name: "read_log", response: { output: huge } } }] },
          { role: "user", parts: [{ text: "Latest question" }] },
        ],
      },
      audits,
    );
    assert.equal(compacted, true);
    assert.equal(body.contents?.[1]?.parts.some(p => p.thought), false);
    const outStr = JSON.stringify(body.contents?.[2]?.parts[0]?.functionResponse?.response);
    assert.ok(outStr.includes("START_HEAD"));
    assert.ok(outStr.includes("END_TAIL"));
    assert.ok(outStr.length < 2400);
    assert.equal(audits.some(a => a.rule === "context_overflow_compacted"), true);
  });

  it("self-rescues a single-node slot on HTTP 400 context_length_exceeded by emergency compacting and retrying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p02-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const requestSizes: number[] = [];
    const mock = createServer((req, res) => {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        requestSizes.push(raw.length);
        if (requestSizes.length === 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "maximum context length exceeded: 140000 > 131072" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: "RESCUED_OK" }, finish_reason: "stop" }],
        }));
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-single", name: "Single Node", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-test",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "single",
        slots: [{
          slotId: "single", displayName: "Single", maxTokens: 131072, maxOutputTokens: 4096,
          supportsImages: false,
          targets: [{ upstreamId: "u-single", model: "deepseek-chat" }],
        }],
      });

      const bigTool = "HEAD_A\n" + "log line\n".repeat(1200) + "\nTAIL_Z";
      const resp = await fetch(`${base}/v1beta/models/single:generateContent`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { role: "user", parts: [{ text: "Analyze build" }] },
            { role: "model", parts: [{ text: "Very long thought ".repeat(300), thought: true }, { functionCall: { id: "c1", name: "read_log", args: {} } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_log", response: { output: bigTool } } }] },
            { role: "user", parts: [{ text: "Summarize status" }] },
          ],
        }),
      });
      const json = await resp.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.equal(resp.status, 200);
      assert.equal(json.candidates?.[0]?.content?.parts?.[0]?.text, "RESCUED_OK");
      assert.equal(requestSizes.length, 2);
      assert.ok(requestSizes[1]! < requestSizes[0]!);
      const records = dispatch.inspector.list();
      assert.equal(records.at(-1)?.sanitizations.some(s => s.rule === "context_overflow_compacted"), true);
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P0-3: Tool-Call & Thinking-Chain Protocol Hardening", () => {
  it("salvages trailing commas and raw unescaped newlines inside JSON string arguments", () => {
    const audits: SanitizerAuditEvent[] = [];
    const trailing = salvageToolArguments('{"path":"src/app.ts", "lines":[1, 2,],}', audits);
    assert.deepEqual(trailing, { path: "src/app.ts", lines: [1, 2] });

    const multiline = salvageToolArguments('{"code":"const a = 1;\nconst b = 2;\n"}', audits);
    assert.deepEqual(multiline, { code: "const a = 1;\nconst b = 2;\n" });
    assert.equal(audits.length, 2);
  });

  it("splits <thinking>, <thought>, and orphan </think> tags cleanly without leaking reasoning into answer", () => {
    const s1 = new InlineThinkSplitter();
    const segs1 = [...s1.push("<thinking>deep plan</thinking>Final answer"), ...s1.flush()];
    assert.deepEqual(segs1, [
      { text: "deep plan", thought: true },
      { text: "Final answer", thought: false },
    ]);

    const s2 = new InlineThinkSplitter();
    const segs2 = [...s2.push("prefilled reasoning</think>Clean reply"), ...s2.flush()];
    assert.deepEqual(segs2, [
      { text: "prefilled reasoning", thought: true },
      { text: "Clean reply", thought: false },
    ]);
  });

  it("honors disableThinking on OpenAI adapters and omits unsigned thinking blocks on official api.anthropic.com", () => {
    const audits: SanitizerAuditEvent[] = [];
    const arkReq = buildOpenAIRequest(
      "doubao-seed",
      { contents: [{ role: "user", parts: [{ text: "Hi" }] }], generationConfig: { thinkingConfig: { thinkingLevel: "high" } } },
      false,
      { ...baseUpstream, baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
      { disableThinking: true },
      audits,
    );
    assert.equal(arkReq.reasoning_effort, undefined);
    assert.deepEqual(arkReq.thinking, { type: "disabled" });

    const anthReq = buildAnthropicRequest(
      "claude-sonnet-4",
      {
        contents: [
          { role: "user", parts: [{ text: "Hi" }] },
          { role: "model", parts: [{ text: "DeepSeek unsigned thought", thought: true }, { functionCall: { id: "c1", name: "read_file", args: {} } }] },
          { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { ok: true } } }] },
        ],
      },
      false,
      { ...baseUpstream, protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
      {},
      audits,
    );
    const msgs = anthReq.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(msgs[1]?.content.some(b => b.type === "thinking"), false);
  });

  it("heals max_completion_tokens 400, deduplicates repeated tool names, suppresses truncated length tool calls, and terminates premature EOF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p03-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    let reqIndex = 0;
    const seenBodies: Array<Record<string, unknown>> = [];
    const mock = createServer((req, res) => {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
        seenBodies.push(parsed);
        reqIndex++;
        if (reqIndex === 1 && parsed.max_tokens !== undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }));
          return;
        }
        if (reqIndex === 2) {
          // Repeated function.name chunks in SSE + normal stop
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_dup", function: { name: "read_file", arguments: '{"path":' } }] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "read_file", arguments: '"a.ts"}' } }] }, finish_reason: "tool_calls" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (reqIndex === 3) {
          // finish_reason === "length" with half-written tool arguments -> MUST NOT emit functionCall
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Partial text", tool_calls: [{ index: 0, id: "call_trunc", function: { name: "write_file", arguments: '{"path":"a.ts","content":"half' } }] }, finish_reason: "length" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        // Premature EOF without finish_reason -> report an interrupted response
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Cut mid-sentence" } }] })}\n\n`);
        res.end();
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-oai", name: "OAI Mock", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-test",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "oai",
        slots: [{
          slotId: "oai", displayName: "OAI", maxTokens: 131072, maxOutputTokens: 4096, supportsImages: false,
          targets: [{ upstreamId: "u-oai", model: "custom-strict-model" }],
        }],
      });

      // 1. max_completion_tokens auto-heal + repeated function.name dedup
      const sse1 = await fetch(`${base}/v1beta/models/oai:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Read a.ts" }] }], generationConfig: { maxOutputTokens: 256 } }),
      }).then(r => r.text());
      assert.equal(seenBodies[1]?.max_completion_tokens, 256);
      assert.equal(seenBodies[1]?.max_tokens, undefined);
      assert.ok(sse1.includes('"name":"read_file"'));
      assert.ok(!sse1.includes("read_fileread_file"));

      // 2. Truncated length tool call suppressed
      const sse2 = await fetch(`${base}/v1beta/models/oai:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Write a.ts" }] }] }),
      }).then(r => r.text());
      assert.ok(sse2.includes("MAX_TOKENS"));
      assert.ok(!sse2.includes('"functionCall"'));

      // 3. Premature EOF preserves text and reports an interrupted response
      const sse3 = await fetch(`${base}/v1beta/models/oai:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Stream cut" }] }] }),
      }).then(r => r.text());
      assert.ok(sse3.includes("Cut mid-sentence"));
      assert.ok(sse3.includes('"code":502'));
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1-4: Multimodal countTokens & thoughtsTokenCount", () => {
  it("estimates 1MB base64 PNG at ~1024 tokens instead of ~333,000 tokens (including nested tool images)", () => {
    const oneMbBase64 = "A".repeat(1_330_000);
    const total = estimateGenAITokens({
      contents: [
        {
          role: "user",
          parts: [
            { text: "Describe this screenshot." },
            { inlineData: { mimeType: "image/png", data: oneMbBase64 } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "take_screenshot",
                response: { ok: true },
                parts: [{ inlineData: { mimeType: "image/jpeg", data: oneMbBase64 } }],
              },
            },
          ],
        },
      ],
    });
    // 2 images (2048) + small JSON text overhead (~70) -> well under 3,000 (previously ~666,000!)
    assert.ok(total >= 2048 && total < 3000, `Expected 2048..3000 tokens, got ${total}`);
  });

  it("maps OpenAI reasoning_tokens to usageMetadata.thoughtsTokenCount", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p14-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const mock = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: "42" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 80,
          total_tokens: 180,
          completion_tokens_details: { reasoning_tokens: 65 },
        },
      }));
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-r", name: "Reasoning", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-test",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "reasoner",
        slots: [{
          slotId: "reasoner", displayName: "Reasoner", maxTokens: 131072, maxOutputTokens: 4096, supportsImages: false,
          targets: [{ upstreamId: "u-r", model: "o3-mini" }],
        }],
      });

      const res = await fetch(`${base}/v1beta/models/reasoner:generateContent`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "6*7?" }] }] }),
      }).then(r => r.json()) as { usageMetadata?: { thoughtsTokenCount?: number; totalTokenCount?: number } };
      assert.equal(res.usageMetadata?.thoughtsTokenCount, 65);
      assert.equal(res.usageMetadata?.totalTokenCount, 180);
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1-5: Multi-Client Inbound Parity (Codex /v1/responses & Claude /v1/messages)", () => {
  it("resolves real tool names from call IDs, maps response_format & URL media, and emits signature_delta + input_tokens in Anthropic SSE", () => {
    const oai = openaiToGenAI({
      model: "slot-1",
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }, { type: "text", text: "Check" }] },
        { role: "assistant", tool_calls: [{ id: "call_xyz", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
        { role: "tool", tool_call_id: "call_xyz", content: "file body" },
      ],
      response_format: { type: "json_schema", json_schema: { name: "out", schema: { type: "object" } } },
    });
    assert.equal(oai.body.contents?.[0]?.parts[0]?.fileData?.fileUri, "https://example.com/a.png");
    assert.equal(oai.body.contents?.[2]?.parts[0]?.functionResponse?.name, "read_file");
    assert.equal(oai.body.generationConfig?.responseMimeType, "application/json");
    assert.deepEqual(oai.body.generationConfig?.responseSchema, { type: "object" });

    const anth = anthropicToGenAI({
      model: "slot-1",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_99", name: "run_cmd", input: { cmd: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_99", is_error: true, content: "ENOENT" }, { type: "document", source: { type: "url", url: "https://example.com/spec.pdf" } }] },
      ],
    });
    assert.equal(anth.body.contents?.[1]?.parts[0]?.functionResponse?.name, "run_cmd");
    assert.deepEqual(anth.body.contents?.[1]?.parts[0]?.functionResponse?.response, { is_error: true, error: "ENOENT" });
    assert.equal(anth.body.contents?.[1]?.parts[1]?.fileData?.mimeType, "application/pdf");

    // Anthropic SSE translator preserves signature_delta & input_tokens
    const tr = createAnthropicSseTranslator("claude-sonnet-4");
    const chunks = [
      ...tr.transform('data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hmm","thought":true,"thoughtSignature":"sig_abc"}]}}]}\n\n'),
      ...tr.transform('data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Done"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":420,"candidatesTokenCount":12,"totalTokenCount":432}}\n\n'),
      ...tr.finish(),
    ].join("");
    assert.ok(chunks.includes('"type":"signature_delta"'));
    assert.ok(chunks.includes('"signature":"sig_abc"'));
    assert.ok(chunks.includes('"input_tokens":420'));

    const cached = createAnthropicSseTranslator("claude-sonnet-4");
    const cachedOut = [
      ...cached.transform('data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Done"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":12,"totalTokenCount":112,"cachedContentTokenCount":30}}\n\n'),
      ...cached.finish(),
    ].join("");
    const delta = cachedOut.split("event: message_delta\ndata: ")[1]!.split("\n")[0]!;
    assert.deepEqual(JSON.parse(delta).usage, {
      input_tokens: 70, output_tokens: 12, cache_read_input_tokens: 30,
    });
  });

  it("handles POST /v1/responses (non-stream & SSE), POST /v1/messages/count_tokens, and Anthropic-native error format", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p15-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const mock = createServer((req, res) => {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as { stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "CODEX_SSE_OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: "CODEX_OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }));
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-oai", name: "OAI", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-test",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "codex-slot",
        slots: [{
          slotId: "codex-slot", displayName: "Codex Slot", maxTokens: 131072, maxOutputTokens: 4096, supportsImages: true,
          targets: [{ upstreamId: "u-oai", model: "gpt-5" }],
        }],
      });

      // 1. POST /v1/responses non-stream
      const r1 = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex-slot", instructions: "Be terse.", input: "Hello" }),
      }).then(r => r.json()) as { object?: string; output_text?: string; status?: string; usage?: { input_tokens?: number } };
      assert.equal(r1.object, "response");
      assert.equal(r1.status, "completed");
      assert.equal(r1.output_text, "CODEX_OK");
      assert.equal(r1.usage?.input_tokens, 12);

      // 2. POST /v1/responses SSE stream
      const sseText = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex-slot", input: "Stream hi", stream: true }),
      }).then(r => r.text());
      assert.ok(sseText.includes("event: response.created"));
      assert.ok(sseText.includes("event: response.output_text.delta"));
      assert.ok(sseText.includes("CODEX_SSE_OK"));
      assert.ok(sseText.includes("event: response.completed"));

      // 3. POST /v1/messages/count_tokens
      const ct = await fetch(`${base}/v1/messages/count_tokens`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex-slot", messages: [{ role: "user", content: "Count these tokens please" }] }),
      }).then(r => r.json()) as { input_tokens?: number };
      assert.ok(typeof ct.input_tokens === "number" && ct.input_tokens > 0);

      // 4. Verify openaiResponsesToGenAI resolves function_call_output name
      const parsed = openaiResponsesToGenAI({
        model: "codex-slot",
        input: [
          { type: "function_call", call_id: "fc_1", name: "edit_file", arguments: "{}" },
          { type: "function_call_output", call_id: "fc_1", output: "ok" },
        ],
      });
      assert.equal(parsed.body.contents?.[1]?.parts[0]?.functionResponse?.name, "edit_file");
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P2-6: Provider-Aware Model Quirk Auto-Profiles", () => {
  it("auto-applies max_completion_tokens and omits temperature/top_p for o3-mini / gpt-5 / deepseek-reasoner while preserving them for gpt-4o", () => {
    const body: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Solve this." }] }],
      generationConfig: { maxOutputTokens: 512, temperature: 0.7, topP: 0.9 },
    };

    // 1. o3-mini / gpt-5 -> max_completion_tokens + omit temperature/top_p
    const o3 = buildOpenAIRequest("o3-mini", body, false, baseUpstream, {}, []);
    assert.equal(o3.max_completion_tokens, 512);
    assert.equal(o3.max_tokens, undefined);
    assert.equal(o3.temperature, undefined);
    assert.equal(o3.top_p, undefined);

    const gpt5Resp = buildOpenAIResponsesRequest("gpt-5", body, false, baseUpstream, {}, []);
    assert.equal(gpt5Resp.max_output_tokens, 512);
    assert.equal(gpt5Resp.temperature, undefined);

    // 2. deepseek-reasoner -> omit temperature/top_p
    const r1 = buildOpenAIRequest("deepseek-reasoner", body, false, baseUpstream, {}, []);
    assert.equal(r1.max_tokens, 512);
    assert.equal(r1.temperature, undefined);
    assert.equal(r1.top_p, undefined);

    // 3. qwen3 -> disableThinking uses enable_thinking: false
    const qwen = buildOpenAIRequest("qwen3-235b", body, false, baseUpstream, { disableThinking: true }, []);
    assert.equal(qwen.enable_thinking, false);

    // 4. gpt-4o -> generic profile preserves temperature/top_p on both Chat & Responses
    const gpt4o = buildOpenAIRequest("gpt-4o", body, false, baseUpstream, {}, []);
    assert.equal(gpt4o.max_tokens, 512);
    assert.equal(gpt4o.temperature, 0.7);
    assert.equal(gpt4o.top_p, 0.9);

    const gpt4oResp = buildOpenAIResponsesRequest("gpt-4o", body, false, baseUpstream, {}, []);
    assert.equal(gpt4oResp.temperature, 0.7);
    assert.equal(gpt4oResp.top_p, 0.9);

    // 5. Profile family classification sanity check
    assert.equal(resolveModelQuirkProfile("MiniMax-M4").family, "minimax");
    assert.equal(resolveModelQuirkProfile("doubao-seed-1-6").disableThinkingDialect, "thinking_disabled");
  });
});

describe("A-1 & A-2: Orphan Tool-Call Self-Healing & Unknown Model Alias Fallback", () => {
  it("synthesizes placeholder tool results when user interrupts mid-tool-loop across OpenAI, Anthropic, and Responses", () => {
    const interruptedBody: GenAIRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "Check files" }] },
        {
          role: "model",
          parts: [
            { functionCall: { id: "call_a", name: "read_file", args: { path: "a.ts" } } },
            { functionCall: { id: "call_b", name: "read_file", args: { path: "b.ts" } } },
          ],
        },
        // User hit Stop before tool execution and typed a new message (no functionResponse!)
        { role: "user", parts: [{ text: "Never mind, check c.ts instead" }] },
      ],
    };

    // 1. OpenAI Chat
    const oaiAudits: SanitizerAuditEvent[] = [];
    const oai = buildOpenAIRequest("gpt-4o", interruptedBody, false, baseUpstream, {}, oaiAudits);
    const oaiMsgs = oai.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    assert.equal(oaiMsgs[2]?.role, "tool");
    assert.equal(oaiMsgs[2]?.tool_call_id, "call_a");
    assert.equal(oaiMsgs[3]?.role, "tool");
    assert.equal(oaiMsgs[3]?.tool_call_id, "call_b");
    assert.equal(JSON.parse(oaiMsgs[3]!.content).status, "unknown");
    assert.equal(oaiMsgs[4]?.role, "user");
    assert.equal(oaiAudits.some(a => a.rule === "role_normalized"), true);

    // 2. Anthropic Messages (prepends tool_result blocks to the following user turn)
    const anthAudits: SanitizerAuditEvent[] = [];
    const anth = buildAnthropicRequest("claude-sonnet-4", interruptedBody, false, { ...baseUpstream, protocol: "anthropic" }, {}, anthAudits);
    const anthMsgs = anth.messages as Array<{ role: string; content: Array<{ type: string; tool_use_id?: string; content?: string }> }>;
    assert.equal(anthMsgs[2]?.role, "user");
    assert.equal(anthMsgs[2]?.content[0]?.type, "tool_result");
    assert.equal(anthMsgs[2]?.content[0]?.tool_use_id, "call_a");
    assert.equal(anthMsgs[2]?.content[1]?.type, "tool_result");
    assert.equal(anthMsgs[2]?.content[1]?.tool_use_id, "call_b");
    assert.match(anthMsgs[2]?.content[1]?.content ?? "", /execution status unknown/);
    assert.equal(anthMsgs[2]?.content[2]?.type, "text");

    // 3. OpenAI Responses
    const respAudits: SanitizerAuditEvent[] = [];
    const resp = buildOpenAIResponsesRequest("gpt-5", interruptedBody, false, baseUpstream, {}, respAudits);
    const respInput = resp.input as Array<{ type: string; call_id?: string; output?: string }>;
    const outputs = respInput.filter(i => i.type === "function_call_output");
    assert.deepEqual(outputs.map(i => i.call_id), ["call_a", "call_b"]);
    assert.ok(outputs.every(i => i.output?.includes("execution status unknown")));
  });

  it("falls back unknown subagent model aliases to defaultSlotId and supports /v1/models + GET /v1beta/models/:model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-a2-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const mock = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: "FALLBACK_SLOT_OK" }, finish_reason: "stop" }],
      }));
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1", name: "Primary", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-test",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "main-brain",
        slots: [{
          slotId: "main-brain", displayName: "Main Brain", maxTokens: 131072, maxOutputTokens: 4096, supportsImages: true,
          targets: [{ upstreamId: "u1", model: "deepseek-chat" }],
        }],
      });

      // 1. Unknown subagent model alias on /v1/models/:model:generateContent (non-beta path!)
      const r1 = await fetch(`${base}/v1/models/gemini-2.5-flash-subagent:generateContent`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Browse page" }] }], tools: sampleTools }),
      });
      const j1 = await r1.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      assert.equal(r1.status, 200);
      assert.equal(j1.candidates?.[0]?.content?.parts?.[0]?.text, "FALLBACK_SLOT_OK");

      // 2. GET /v1beta/models/:model single model detail
      const r2 = await fetch(`${base}/v1beta/models/main-brain`, { headers: { "x-agy-bridge-token": dispatch.bridgeToken } });
      const j2 = await r2.json() as { name?: string };
      assert.equal(r2.status, 200);
      assert.equal(j2.name, "models/main-brain");
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sniffs actual image MIME from base64 magic bytes and preserves text inside functionResponse.parts", () => {
    assert.equal(normalizeImageMime("image/png", "/9j/4AAQSkZJRgABAQ=="), "image/jpeg");
    assert.equal(normalizeImageMime("image/jpeg", "iVBORw0KGgoAAAANSUhEUg=="), "image/png");
    assert.equal(normalizeImageMime("image/png", "UklGRh4AAABXRUJQ"), "image/webp");

    const anth = buildAnthropicRequest(
      "claude-sonnet-4",
      {
        contents: [
          { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: {} } }] },
          {
            role: "user",
            parts: [{
              functionResponse: {
                id: "c1",
                name: "read_file",
                response: { ok: true },
                parts: [
                  { text: "Relayed tool image description" },
                  { inlineData: { mimeType: "image/png", data: "/9j/4AAQSkZJRgABAQ==" } },
                ],
              },
            }],
          },
        ],
      },
      false,
      { ...baseUpstream, protocol: "anthropic" },
      {},
      [],
    );
    const msgs = anth.messages as Array<{ role: string; content: Array<{ type: string; content?: Array<Record<string, unknown>> }> }>;
    const toolResContent = msgs[1]?.content[0]?.content ?? [];
    assert.equal(toolResContent.some(b => b.type === "text" && b.text === "Relayed tool image description"), true);
    const imgBlk = toolResContent.find(b => b.type === "image") as { source?: { media_type?: string } } | undefined;
    assert.equal(imgBlk?.source?.media_type, "image/jpeg");
  });

  it("exposes /mcp Streamable HTTP JSON-RPC server for dispatch_generate_image without managing host configuration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-mcp-"));
    const agyConfig = join(dir, "config.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));

    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    let imageFailure = false;
    const mock = createServer((_req, res) => {
      if (imageFailure) {
        res.writeHead(429, { "content-type": "application/json" }).end('{"error":"limit"}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: tinyPng }] }));
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });

    const mcpConfigPath = join(dir, "mcp_config.json");
    const external = JSON.stringify({mcpServers: {
      "user-custom": { serverUrl: "http://127.0.0.1:9999/mcp" },
      "dispatch-image": { serverUrl: "http://127.0.0.1:12345/mcp", headers: {Authorization: "Bearer fixture"} },
    }}, null, 2);
    writeFileSync(mcpConfigPath, external);
    writeFileSync(join(dir, "mcp-image-auto.flag"), "1");
    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };

      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u-img", name: "Agnes Mock", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "sk-img",
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({ version: 1, image: { mode: "custom", upstreamId: "u-img", model: "agnes-image-2.1-flash" } }),
      });

      // 1. MCP initialize & tools/list
      const init = await fetch(`${base}/mcp`, {
        method: "POST", headers: { Authorization: "Bearer " + dispatch.mcpToken, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
      }).then(r => r.json()) as { result?: { serverInfo?: { name?: string } } };
      assert.equal(init.result?.serverInfo?.name, "dispatch-image");

      const listed = await fetch(`${base}/mcp`, {
        method: "POST", headers: { Authorization: "Bearer " + dispatch.mcpToken, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }).then(r => r.json()) as { result?: { tools?: Array<{ name: string }> } };
      assert.equal(listed.result?.tools?.[0]?.name, "dispatch_generate_image");

      // 2. MCP tools/call -> generates PNG & saves to disk
      const outPath = join(dir, "generated-images");
      const called = await fetch(`${base}/mcp`, {
        method: "POST", headers: { Authorization: "Bearer " + dispatch.mcpToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 3, method: "tools/call",
          params: { name: "dispatch_generate_image", arguments: { prompt: "A red apple" } },
        }),
      }).then(r => r.json()) as { result?: { content?: Array<{ type: string; text?: string; data?: string }> } };
      assert.equal(called.result?.content?.[0]?.type, "text");
      assert.ok(called.result?.content?.[0]?.text?.includes(outPath));
      assert.equal(called.result?.content?.[1]?.type, "image");
      assert.equal(called.result?.content?.[1]?.data, tinyPng);

      // 2b. MCP tools/call with stringified arguments JSON (when an MCP bridge forwards raw string)
      const calledStr = await fetch(`${base}/mcp`, {
        method: "POST", headers: { Authorization: "Bearer " + dispatch.mcpToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "dispatch_generate_image", arguments: JSON.stringify({ prompt: "A blue prism" }) },
        }),
      }).then(r => r.json()) as { result?: { isError?: boolean; content?: Array<{ type: string; data?: string }> } };
      assert.equal(Boolean(calledStr.result?.isError), false);
      assert.equal(calledStr.result?.content?.[1]?.data, tinyPng);
      imageFailure = true;
      const failed = await fetch(`${base}/mcp`, {
        method: "POST", headers: { Authorization: "Bearer " + dispatch.mcpToken, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call",
          params: { name: "dispatch_generate_image", arguments: { prompt: "A violet apple" } } }),
      }).then(r => r.json());
      assert.equal(failed.result.isError, true);
      const logged = dispatch.inspector.list();
      assert.deepEqual(logged.map(r => r.statusCode), [200, 200, 429]);
      for (const record of logged) {
        assert.equal(record.clientName, "MCP");
        assert.equal(record.upstreamName, "Agnes Mock");
        assert.equal(record.protocol, "openai");
        assert.equal(record.targetModel, "agnes-image-2.1-flash");
        assert.equal(record.billing?.length, 1);
        assert.equal(record.billing?.[0]?.statusCode, record.statusCode);
        assert.equal(record.billing?.[0]?.estimatedUsd, undefined);
        assert.equal(record.usage, undefined);
        assert.ok(record.totalMs > 0);
      }
      assert.doesNotMatch(JSON.stringify(logged), /apple|prism|generated-images|iVBOR|sk-img/);
      const report = await fetch(base + "/admin/usage-budget", { headers: H }).then(r => r.json());
      assert.equal(report.rows[0].calls, 3);
      assert.equal(report.rows[0].failures, 1);
      assert.equal(report.rows[0].estimatedUsd, undefined);
      assert.equal(report.slots.length, 0);

      // The old opt-in flag may still be on disk. It must have no effect.
      assert.equal((await fetch(`${base}/admin/mcp/install`, {method:"POST", headers:H})).status,410);
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "slot-1",
        slots: [{
          slotId: "slot-1", displayName: "Slot 1", maxTokens: 65536, maxOutputTokens: 8192, supportsImages: true,
          targets: [{ upstreamId: "u-img", model: "m1" }],
        }],
      });
      await fetch(`${base}/admin/takeover/apply`, { method: "POST", headers: H });
      await fetch(`${base}/admin/takeover/restore`, { method: "POST", headers: H, body: JSON.stringify({ source: "baseline" }) });
      assert.equal(readFileSync(mcpConfigPath, "utf8"), external);
      writeFileSync(mcpConfigPath, "{}");
      await fetch(`${base}/admin/takeover/apply`, { method: "POST", headers: H });
      assert.equal(readFileSync(mcpConfigPath, "utf8"), "{}");
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coerces stringified OBJECT tool arguments (e.g. call_mcp_tool.Arguments) back to real objects", async () => {
    const { coerceToolArgsBySchema } = await import("../src/adapters/shared.js");
    const audits: SanitizerAuditEvent[] = [];
    const ctx = {
      body: {
        tools: [{
          functionDeclarations: [{
            name: "call_mcp_tool",
            parameters: {
              type: "OBJECT",
              properties: {
                ServerName: { type: "STRING" },
                ToolName: { type: "STRING" },
                Arguments: { type: "OBJECT" },
              },
            },
          }],
        }],
      },
      audits,
    } as unknown as Parameters<typeof coerceToolArgsBySchema>[2];

    const coerced = coerceToolArgsBySchema("call_mcp_tool", {
      ServerName: "dispatch-image",
      ToolName: "dispatch_generate_image",
      Arguments: "{\"prompt\": \"A cute Shiba Inu\", \"output_path\": \"/tmp/shiba.png\"}",
    }, ctx);

    assert.deepEqual(coerced.Arguments, { prompt: "A cute Shiba Inu", output_path: "/tmp/shiba.png" });
    assert.ok(audits.some(a => a.rule === "tool_arg_coerced"));
  });

  it("injects static cache-safe Dispatch MCP image routing hint only when call_mcp_tool is present", async () => {
    const { injectDispatchImageMcpHint } = await import("../src/capabilities/mcp-server.js");
    const noMcp: GenAIRequestBody = {
      systemInstruction: { parts: [{ text: "Base prompt" }] },
      contents: [{ role: "user", parts: [{ text: "Draw a cat" }] }],
      tools: [{ functionDeclarations: [{ name: "read_file" }] }],
    };
    assert.equal(injectDispatchImageMcpHint(noMcp), noMcp);

    const withMcp: GenAIRequestBody = {
      systemInstruction: { parts: [{ text: "Base prompt" }] },
      contents: [{ role: "user", parts: [{ text: "Draw a cat" }] }],
      tools: [{ functionDeclarations: [{ name: "call_mcp_tool" }] }],
    };
    const once = injectDispatchImageMcpHint(withMcp);
    assert.equal(once.systemInstruction?.parts?.length, 2);
    assert.ok(once.systemInstruction?.parts?.[1]?.text?.includes("dispatch_generate_image"));
    // Idempotent across turns
    assert.equal(injectDispatchImageMcpHint(once), once);
  });

  it("detects browser/research/image-generator subagent fingerprints without false-matching main/self agents and routes end-to-end", async () => {
    const { detectSubagentRole } = await import("../src/capabilities/fast-tier.js");
    // 1. Fingerprint accuracy
    assert.equal(detectSubagentRole({
      tools: [{ functionDeclarations: [{ name: "webview_browser" }, { name: "read_file" }, { name: "send_message" }] }],
    })?.role, "browser");
    assert.equal(detectSubagentRole({
      tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "run_command" }, { name: "send_message" }] }],
    })?.role, "research");
    assert.equal(detectSubagentRole({
      tools: [{ functionDeclarations: [{ name: "generate_image" }, { name: "send_message" }] }],
    })?.role, "image-generator");
    // Main agent & self subagent must NEVER match
    assert.equal(detectSubagentRole({
      tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }, { name: "edit_file" }, { name: "invoke_subagent" }] }],
    }), undefined);
    assert.equal(detectSubagentRole({
      tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }, { name: "send_message" }] }],
    }), undefined);

    // 2. End-to-end gateway routing for browser & research subagents
    const dir = mkdtempSync(join(tmpdir(), "dispatch-subagent-"));
    const hits: string[] = [];
    const mock = createServer((req, res) => {
      let raw = "";
      req.on("data", c => { raw += String(c); });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { model?: string };
        hits.push(parsed.model ?? "unknown");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-sub", object: "chat.completion", created: 1, model: parsed.model ?? "m",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }));
      });
    });
    await new Promise<void>(r => mock.listen(0, "127.0.0.1", r));
    const mockPort = (mock.address() as { port: number }).port;
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, adminToken: "tok" });

    try {
      await dispatch.start();
      const base = `http://127.0.0.1:${dispatch.port}`;
      const H = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [
          { id: "u-main", name: "Main", protocol: "openai", baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "k1", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
          { id: "u-vis", name: "VisionFast", protocol: "openai", baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "k2", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
          { id: "u-eco", name: "EcoLong", protocol: "openai", baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "k3", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
        ],
      });
      dispatch.store.setRoutes({
        version: 1,
        defaultSlotId: "main-slot",
        slots: [{ slotId: "main-slot", displayName: "Main", maxTokens: 65536, maxOutputTokens: 8192, supportsImages: true, targets: [{ upstreamId: "u-main", model: "flagship-model" }] }],
      });
      await fetch(`${base}/admin/capability-sidecars`, {
        method: "PUT", headers: H,
        body: JSON.stringify({
          version: 1,
          subagents: {
            browser: { mode: "custom", upstreamId: "u-vis", model: "vision-fast-model" },
            research: { mode: "custom", upstreamId: "u-eco", model: "eco-research-model" },
          },
        }),
      });

      // Browser subagent turn -> vision-fast-model
      await fetch(`${base}/v1beta/models/main-slot:generateContent`, {
        method: "POST", headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Click login" }] }],
          tools: [{ functionDeclarations: [{ name: "webview_browser" }, { name: "send_message" }] }],
        }),
      });
      // Research subagent turn -> eco-research-model
      await fetch(`${base}/v1beta/models/main-slot:generateContent`, {
        method: "POST", headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Audit repo" }] }],
          tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "run_command" }, { name: "send_message" }] }],
        }),
      });
      // Main agent turn -> stays on flagship-model
      await fetch(`${base}/v1beta/models/main-slot:generateContent`, {
        method: "POST", headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Edit file" }] }],
          tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }, { name: "invoke_subagent" }] }],
        }),
      });

      assert.deepEqual(hits, ["vision-fast-model", "eco-research-model", "flagship-model"]);
      const records = dispatch.inspector.list();
      assert.equal(records.filter(r => r.sanitizations.some(a => a.rule === "subagent_routed")).length, 2);
    } finally {
      await dispatch.stop();
      mock.closeAllConnections();
      mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects degraded Bing CN dictionary/homepage-only search batches and site: queries", async () => {
    const { isDegradedBingBatch } = await import("../src/capabilities/web-search.js");
    // site: operator -> always rejected for Bing CN RSS so Google News RSS handles it
    assert.equal(isDegradedBingBatch("site:openai.com pricing", [
      { title: "OpenAI", url: "https://openai.com/pricing", snippet: "Pricing" },
    ]), true);
    // Dictionary / calendar junk -> rejected
    assert.equal(isDegradedBingBatch("latest AI news", [
      { title: "Cambridge Dict", url: "https://dictionary.cambridge.org/zhs/pricing", snippet: "def" },
      { title: "Calendar", url: "https://www.rili.com.cn/", snippet: "cal" },
      { title: "Home", url: "https://www.python.org/", snippet: "home" },
    ]), true);
    // Real deep articles -> accepted
    assert.equal(isDegradedBingBatch("TypeScript 5.8 release", [
      { title: "Announcing TS 5.8", url: "https://devblogs.microsoft.com/typescript/announcing-typescript-5-8/", snippet: "details" },
      { title: "TS Handbook", url: "https://www.typescriptlang.org/docs/handbook/intro.html", snippet: "docs" },
    ]), false);
  });
});
