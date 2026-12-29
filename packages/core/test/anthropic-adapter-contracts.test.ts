import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAnthropicRequest, executeAnthropic } from "../src/adapters/anthropic.js";
import { executeGoogleNative } from "../src/adapters/google-native.js";
import {
  anthropicToGenAI,
  createAnthropicSseTranslator,
  genAIFrameToAnthropicMessage,
} from "../src/adapters/inbound.js";
import { extractRedactedUpstreamErrorDetail, formatUpstreamHttpError } from "../src/adapters/shared.js";
import { UsageBudgetStore } from "../src/inspector/usage-budget.js";
import type { UsageCall } from "../src/inspector/usage-budget-types.js";
import {
  DEFAULT_SANITIZER_FLAGS,
  type GenAIStreamFrame,
  type RoutesConfig,
  type SanitizerAuditEvent,
  type UpstreamProfile,
} from "../src/types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function anthropicProfile(baseUrl: string): UpstreamProfile {
  return {
    id: "anth",
    name: "Anthropic Fixture",
    protocol: "anthropic",
    baseUrl,
    apiKey: "sk-test-fixture-key",
    enabled: true,
    networkMode: "direct",
    sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  };
}

describe("Upstream error normalization, cache accounting and adaptive thinking", () => {
  it("deduplicates repeated and nested (request id: ...) suffixes while keeping useful text", () => {
    const repeated = JSON.stringify({
      error: {
        message: "messages.0: user messages must have non-empty content (request id: id-first-1) (request id: id-second-2)",
      },
    });
    expect(extractRedactedUpstreamErrorDetail(repeated)).toBe(
      "messages.0: user messages must have non-empty content (request id: id-first-1)",
    );

    const nested = "Upstream error: invalid field (request id: outer-1 (request id: inner-2)): retry later (request id: tail-3)";
    expect(extractRedactedUpstreamErrorDetail(nested)).toBe(
      "Upstream error: invalid field (request id: outer-1): retry later",
    );

    const emptyFirst = "bad request (request id:   ) (request id: valid-id-9) with key sk-secret1234567890";
    expect(formatUpstreamHttpError(400, emptyFirst)).toBe(
      "Upstream returned HTTP 400: bad request (request id: valid-id-9) with key [REDACTED]",
    );
  });

  it("preserves cache_creation_input_tokens without inflating input_tokens and bills write-cache at 1.25x", async () => {
    let mode: "sse" | "json" = "sse";
    const mock = createServer((_req, res) => {
      if (mode === "json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          content: [{ type: "text", text: "JSON OK" }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 90,
            cache_creation_input_tokens: 2356,
            cache_read_input_tokens: 100,
            output_tokens: 35,
          },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = [
        {
          type: "message_start",
          message: {
            usage: { input_tokens: 14, cache_creation_input_tokens: 1899, cache_read_input_tokens: 0, output_tokens: 1 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SSE OK" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ];
      for (const evt of events) res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      res.end();
    });
    mock.listen(0, "127.0.0.1");
    await once(mock, "listening");
    cleanups.push(async () => { mock.close(); });
    const addr = mock.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const upstream = anthropicProfile(`http://127.0.0.1:${addr.port}`);

    // 1. Streaming Anthropic response -> GenAI -> Anthropic SSE translator
    const sseChunks: string[] = [];
    let streamedUsage: GenAIStreamFrame["usageMetadata"];
    const sseRes = await executeAnthropic({
      upstream,
      model: "claude-sonnet-4-6",
      body: { contents: [{ role: "user", parts: [{ text: "Hi" }] }] },
      options: {},
      isStream: true,
      signal: new AbortController().signal,
      audits: [],
      onFirstChunk() {},
      onUsage(u) { streamedUsage = u; },
      async writeSse(chunk) { sseChunks.push(String(chunk)); },
    });
    expect(sseRes.usage).toEqual({
      promptTokenCount: 1913,
      candidatesTokenCount: 4,
      totalTokenCount: 1917,
      cacheCreationInputTokenCount: 1899,
    });
    expect(streamedUsage).toEqual(sseRes.usage);

    const tr = createAnthropicSseTranslator("claude-sonnet-4-6");
    const translated = [...sseChunks.flatMap(c => tr.transform(c)), ...tr.finish()].join("");
    const deltaPayload = JSON.parse(translated.split("event: message_delta\ndata: ")[1]!.split("\n")[0]!);
    expect(deltaPayload.usage).toEqual({
      input_tokens: 14,
      output_tokens: 4,
      cache_creation_input_tokens: 1899,
    });

    // 2. Non-stream Anthropic response -> GenAI -> Anthropic Message JSON
    mode = "json";
    const jsonRes = await executeAnthropic({
      upstream,
      model: "claude-sonnet-4-6",
      body: { contents: [{ role: "user", parts: [{ text: "Hi" }] }] },
      options: {},
      isStream: false,
      signal: new AbortController().signal,
      audits: [],
      onFirstChunk() {},
      async writeSse() {},
    });
    expect(jsonRes.usage).toEqual({
      promptTokenCount: 2546,
      candidatesTokenCount: 35,
      totalTokenCount: 2581,
      cachedContentTokenCount: 100,
      cacheCreationInputTokenCount: 2356,
    });
    const outMsg = genAIFrameToAnthropicMessage(jsonRes.response as GenAIStreamFrame, "claude-sonnet-4-6");
    expect(outMsg.usage).toEqual({
      input_tokens: 90,
      output_tokens: 35,
      cache_creation_input_tokens: 2356,
      cache_read_input_tokens: 100,
    });

    // 3. Budget metering bills cache_creation_input_tokens at 1.25x input rate
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cache-create-"));
    try {
      const store = new UsageBudgetStore(dir);
      const calls: UsageCall[] = [];
      const routes: RoutesConfig = {
        version: 1,
        defaultSlotId: "chat",
        slots: [{
          slotId: "chat", displayName: "Chat", maxTokens: 8192, maxOutputTokens: 1024, supportsImages: false,
          targets: [{ upstreamId: upstream.id, model: "claude-sonnet-4-6" }],
        }],
      };
      const report = store.report("day", routes, [upstream]);
      store.update({
        revision: report.revision,
        policy: {
          prices: [{ upstreamId: upstream.id, model: "claude-sonnet-4-6", input: 4, output: 20, cached: 0.4 }],
          slots: [],
        },
      });
      const settle = store.meter("chat", 1024, calls)({ upstream, model: "claude-sonnet-4-6" }, {});
      settle(200, {
        promptTokenCount: 1_000_000,
        candidatesTokenCount: 0,
        totalTokenCount: 1_000_000,
        cachedContentTokenCount: 200_000,
        cacheCreationInputTokenCount: 400_000,
      });
      // 400k uncached @4 (=1.6) + 200k cached @0.4 (=0.08) + 400k write-cache @4*1.25 (=2.0) = 3.68
      expect(calls[0]?.estimatedUsd).toBeCloseTo(3.68, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports thinking.type=adaptive + output_config.effort and avoids enabled+budget_tokens on claude-haiku-5-5", async () => {
    const upstream = anthropicProfile("https://fixture.invalid");

    // 1. Anthropic inbound adaptive + output_config.effort -> outbound passthrough + tool_choice guard
    const inbound = anthropicToGenAI({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      tool_choice: { type: "any" },
      tools: [{ name: "get_weather", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Weather in Tokyo?" }],
    });
    expect(inbound.body.generationConfig?.thinkingConfig).toEqual({
      thinkingMode: "adaptive",
      includeThoughts: true,
      thinkingLevel: "high",
    });

    const audits: SanitizerAuditEvent[] = [];
    const outboundAdaptive = buildAnthropicRequest("claude-sonnet-4-6", inbound.body, false, upstream, {}, audits);
    expect(outboundAdaptive.thinking).toEqual({ type: "adaptive" });
    expect(outboundAdaptive.output_config).toEqual({ effort: "high" });
    expect(outboundAdaptive.max_tokens).toBe(1024);
    expect(outboundAdaptive.tool_choice).toEqual({ type: "auto" });

    // 2. Inbound thinking.type=disabled is preserved
    const disabledInbound = anthropicToGenAI({
      model: "claude-haiku-5-5",
      max_tokens: 512,
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "Hi" }],
    });
    const outboundDisabled = buildAnthropicRequest("claude-haiku-5-5", disabledInbound.body, false, upstream, { effort: "high" }, []);
    expect(outboundDisabled.thinking).toEqual({ type: "disabled" });
    expect(outboundDisabled.output_config).toBeUndefined();

    // 3. claude-haiku-5-5 with effort / thinkingConfig uses adaptive + output_config instead of enabled+budget_tokens
    const haikuReq = buildAnthropicRequest(
      "anthropic/claude-haiku-5-5[1m]",
      { contents: [{ role: "user", parts: [{ text: "Solve" }] }], generationConfig: { maxOutputTokens: 1200 } },
      false,
      upstream,
      { effort: "xhigh" },
      [],
    );
    expect(haikuReq.thinking).toEqual({ type: "adaptive" });
    expect(haikuReq.output_config).toEqual({ effort: "max" });
    expect(haikuReq.max_tokens).toBe(1200);

    // 4. Cross-protocol google-native strips internal thinkingMode before sending over the wire
    let geminiWire: Record<string, unknown> | undefined;
    const googleMock = createServer((req, res) => {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        geminiWire = JSON.parse(raw || "{}") as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] }));
      });
    });
    googleMock.listen(0, "127.0.0.1");
    await once(googleMock, "listening");
    cleanups.push(async () => { googleMock.close(); });
    const gAddr = googleMock.address();
    if (!gAddr || typeof gAddr === "string") throw new Error("Expected TCP address");
    await executeGoogleNative({
      upstream: { ...upstream, protocol: "google-native", baseUrl: `http://127.0.0.1:${gAddr.port}` },
      model: "gemini-4-neon",
      body: inbound.body,
      options: {},
      isStream: false,
      signal: new AbortController().signal,
      audits: [],
      onFirstChunk() {},
      async writeSse() {},
    });
    const sentThinking = (geminiWire?.generationConfig as { thinkingConfig?: Record<string, unknown> } | undefined)?.thinkingConfig;
    expect(sentThinking).toEqual({ includeThoughts: true, thinkingLevel: "high" });
    expect(sentThinking).not.toHaveProperty("thinkingMode");
  });
});
