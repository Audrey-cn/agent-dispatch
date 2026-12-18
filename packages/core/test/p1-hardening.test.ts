import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BridgeStore,
  DEFAULT_SANITIZER_FLAGS,
  DirectSlotPipeline,
  executeOpenAI,
  parseSmartImportText,
  type TopologyContext,
  type UpstreamProfile,
} from "../src/index.js";
import { createAnthropicSseTranslator, createOpenAISseTranslator } from "../src/adapters/inbound.js";

describe("P1 security & streaming hardening regressions", () => {
  it("P1#1: never carries over existing API key when upstream baseUrl origin changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p1-origin-"));
    try {
      const store = new BridgeStore({ dataDir: dir });
      store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1",
          name: "Original",
          protocol: "openai",
          baseUrl: "https://api.deepseek.com/v1",
          apiKey: "sk-original-secret-1234",
          apiKeys: ["sk-original-secret-1234", "sk-backup-secret-5678"],
          enabled: true,
          sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });

      // Same origin + omitted key -> preserved
      store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1",
          name: "Same Origin Updated Path",
          protocol: "openai",
          baseUrl: "https://api.deepseek.com/v1/beta",
          enabled: true,
          sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      expect(store.getUpstream("u1")?.apiKey).toBe("sk-original-secret-1234");
      expect(store.getUpstream("u1")?.apiKeys).toHaveLength(2);

      // Different origin + omitted key -> cleared to empty, never leaked!
      store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1",
          name: "Moved Origin",
          protocol: "openai",
          baseUrl: "https://evil.example.com/v1",
          enabled: true,
          sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      expect(store.getUpstream("u1")?.apiKey).toBe("");
      expect(store.getUpstream("u1")?.apiKeys).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1#1b: smart-import does not broadcast one secret across multiple URLs in the same paragraph", () => {
    const text = "Docs: https://docs.example.com/guide\nAPI: https://api.deepseek.com/v1\nsk-shared1234567890abcdef";
    const parsed = parseSmartImportText(text, []);
    expect(parsed).toHaveLength(2);
    expect(parsed.every(c => c.apiKey === "")).toBe(true);
  });

  it("P1#3: reverse SSE translators buffer split UTF-8 Chinese frames across arbitrary chunks", () => {
    const sseFrame = `data: ${JSON.stringify({
      candidates: [{ index: 0, content: { role: "model", parts: [{ text: "你好，Dispatch 网关！" }] }, finishReason: "STOP" }],
    })}\n\n`;
    const bytes = new TextEncoder().encode(sseFrame);
    // Split right in the middle of a multi-byte Chinese character!
    const mid = Math.floor(bytes.length / 2);
    const chunkA = bytes.slice(0, mid);
    const chunkB = bytes.slice(mid);

    const oai = createOpenAISseTranslator("test-model");
    const oaiOut = [...oai.transform(chunkA), ...oai.transform(chunkB), ...oai.finish()].join("");
    expect(oaiOut).toContain("你好，Dispatch 网关！");
    expect(oaiOut).toContain("[DONE]");

    const anth = createAnthropicSseTranslator("test-model");
    const anthOut = [...anth.transform(chunkA), ...anth.transform(chunkB), ...anth.finish()].join("");
    expect(anthOut).toContain("你好，Dispatch 网关！");
    expect(anthOut).toContain("message_stop");
  });

  it("P1#4: OpenAI premature EOF without finish_reason never emits truncated tool calls", async () => {
    const prevFetch = globalThis.fetch;
    const upstream: UpstreamProfile = {
      id: "oai",
      name: "OAI",
      protocol: "openai",
      baseUrl: "https://fixture.invalid",
      apiKey: "sk-test",
      enabled: true,
      sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
    };
    const truncatedEvent = {
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "delete_file", arguments: "{\"path\":\"/tmp/a" } }] } }],
    };
    globalThis.fetch = (async () => new Response(`data: ${JSON.stringify(truncatedEvent)}\n\n`)) as typeof fetch;
    try {
      const frames: string[] = [];
      await expect(executeOpenAI({
        body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        upstream,
        model: "gpt-test",
        isStream: true,
        options: {},
        signal: new AbortController().signal,
        audits: [],
        onFirstChunk() {},
        async writeSse(chunk) { frames.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); },
      })).rejects.toThrow(/incomplete tool arguments/i);
      expect(frames.join("")).not.toContain("delete_file");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("P1#5: countTokens skips vision relay sidecar so zero upstream generation calls occur", async () => {
    const prevFetch = globalThis.fetch;
    const called: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      called.push(String(url));
      return Response.json({ choices: [{ message: { content: "should not be called" } }] });
    }) as typeof fetch;

    try {
      const make = (id: string): UpstreamProfile => ({
        id, name: id, protocol: "openai", baseUrl: "https://fixture.invalid", apiKey: "sk-test",
        enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
      });
      const primary = make("primary");
      const vision = make("vision");
      const ctx: TopologyContext = {
        requestId: "req-count",
        slotId: "relay-slot",
        isStream: false,
        countTokens: true,
        signal: new AbortController().signal,
        audits: [],
        slot: {
          slotId: "relay-slot",
          displayName: "Relay Slot",
          maxTokens: 131072,
          maxOutputTokens: 8192,
          supportsImages: true,
          targets: [{ upstreamId: "primary", model: "main" }],
          synergy: {
            enabled: true,
            auxiliaryRoles: [{ id: "vision", kind: "vision", visionMode: "relay", target: { upstreamId: "vision", model: "vis" } }],
          },
        },
        body: { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }] },
      };
      const plan = await new DirectSlotPipeline().resolve(ctx, id => (id === "primary" ? primary : vision));
      expect(called).toHaveLength(0);
      expect(plan.targets[0]?.upstream.id).toBe("primary");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("P1#21: notifies desktop listeners on upstream-only configuration changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-p1-upstreams-"));
    try {
      const store = new BridgeStore({ dataDir: dir });
      const seen: boolean[] = [];
      store.onRoutesChanged(publish => seen.push(publish));
      const upstream = {
        id: "u1", name: "Original", protocol: "openai" as const, baseUrl: "https://api.example.com/v1",
        apiKey: "sk-first", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
      };
      store.setUpstreams({ version: 1, upstreams: [upstream] });
      expect(seen).toEqual([true]);
      store.setUpstreams({ version: 1, upstreams: [{ ...upstream, name: "Renamed" }] });
      expect(seen).toEqual([true, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
