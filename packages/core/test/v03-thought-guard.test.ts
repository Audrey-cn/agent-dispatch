import { resolveTaskGuard } from "../src/sanitizer/thought-guard.js";
import { describe, expect, it, vi } from "vitest";
import {
  buildThoughtContinuationBody,
  DEFAULT_SANITIZER_FLAGS,
  executeWithFailover,
  extractThoughtOnlyOverflow,
  ThinkingRunawayGuard,
  type GenAIStreamFrame,
  type ResolvedExecutionPlan,
  type TopologyContext,
  type UpstreamProfile,
} from "../src/index.js";

describe("v0.3 Glass-Box Thought Guard & Continuation Rescue", () => {
  it("detects pure thought_limit runaway when zero answer text appears", () => {
    const guard = new ThinkingRunawayGuard({ maxThoughtChars: 200 });
    expect(guard.observeFrame({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "A".repeat(120) }] } }] })).toBeUndefined();
    expect(guard.observeFrame({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "B".repeat(100) }] } }] })).toBe("thought_limit");
  });

  it("detects repetition_loop in pure thinking stream without false positives after answer starts", () => {
    const guard = new ThinkingRunawayGuard({ maxThoughtChars: 50_000, repetitionWindow: 60, repetitionThreshold: 3 });
    const loopSentence = "Wait let me double check the exact config file path again carefully. ";
    let reason;
    for (let i = 0; i < 6; i++) {
      reason = guard.observeFrame({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: loopSentence }] } }] });
      if (reason) break;
    }
    expect(reason).toBe("repetition_loop");

    // Once answer text appears, guard must NOT trigger
    const okGuard = new ThinkingRunawayGuard({ maxThoughtChars: 100 });
    okGuard.observeFrame({ candidates: [{ content: { role: "model", parts: [{ text: "Final answer." }] } }] });
    expect(okGuard.observeFrame({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "X".repeat(500) }] } }] })).toBeUndefined();
  });

  it("detects thought-only MAX_TOKENS overflow and builds Thought-to-Answer continuation body", () => {
    const overflowFrame: GenAIStreamFrame = {
      candidates: [{
        finishReason: "MAX_TOKENS",
        content: { role: "model", parts: [{ thought: true, text: "Step 1: inspect schema. Step 2: update port." }] },
      }],
    };
    const thought = extractThoughtOnlyOverflow(overflowFrame);
    expect(thought).toContain("Step 1");

    const cont = buildThoughtContinuationBody(
      { contents: [{ role: "user", parts: [{ text: "Fix the bug" }] }], generationConfig: { thinkingConfig: { thinkingBudget: 8192 } } },
      thought!,
    );
    expect(cont.generationConfig?.thinkingConfig).toBeUndefined();
    expect(cont.contents).toHaveLength(2);
    expect(JSON.stringify(cont)).not.toContain("Step 1");
  });

  it("executes Thought-to-Answer Continuation rescue on non-streaming MAX_TOKENS thought-only response", async () => {
    const prevFetch = globalThis.fetch;
    let callCount = 0;
    const seenBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      callCount++;
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")));
      if (callCount === 1) {
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          stop_reason: "max_tokens",
          content: [{ type: "thinking", thinking: "Deep analysis about port binding and schema..." }],
          usage: { input_tokens: 100, output_tokens: 4096 },
        });
      }
      return Response.json({
        id: "msg_2",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Converged final answer." }],
        usage: { input_tokens: 150, output_tokens: 20 },
      });
    }) as typeof fetch;

    try {
      const upstream: UpstreamProfile = {
        id: "mm",
        name: "MiniMax", continuationMode: "quick",
        protocol: "anthropic",
        baseUrl: "https://fixture.invalid/anthropic",
        apiKey: "sk-test",
        enabled: true,
        sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
      };
      const ctx: TopologyContext = {
        requestId: "req-rescue",
        slotId: "mm-slot",
        isStream: false,
        signal: new AbortController().signal,
        audits: [],
        body: { contents: [{ role: "user", parts: [{ text: "Solve this" }] }] },
      };
      const plan: ResolvedExecutionPlan = {
        targets: [{ upstream, model: "MiniMax-M4" }],
        transformedBody: ctx.body,
      };
      const res = await executeWithFailover(ctx, plan, {
        attempts: [],
        maxTransientRetries: 0,
        onFirstChunk() {},
        async writeSse() {},
      });
      expect(callCount).toBe(2);
      expect(seenBodies[1]?.thinking).toEqual({ type: "disabled" });
      expect(ctx.audits.some(a => a.rule === "thinking_runaway_rescued")).toBe(true);
      const frame = res.response as GenAIStreamFrame;
      expect(frame.candidates?.[0]?.content?.parts?.[0]?.text).toBe("Converged final answer.");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

import { resolveBuiltInGuardProfile } from "../src/index.js";

describe("adaptive thought limits", () => {
  it("uses the model family and task instead of assigning a whole multi-model endpoint to strict", () => {
    const ark = "https://ark.cn-beijing.volces.com/api/compatible";
    expect(resolveBuiltInGuardProfile("deepseek-v4-1-flash-261017", ark, "medium", true, 8192)).toMatchObject({maxThoughtChars:28000,streamIdleTimeoutMs:60000});
    expect(resolveBuiltInGuardProfile("doubao-seed-thinking", ark, "max", true, 32768).maxThoughtChars).toBe(12000);
    expect(resolveBuiltInGuardProfile("mimo-v2.6-pro[1M]", "", "max", true, 32768).maxThoughtChars).toBe(56000);
    expect(resolveBuiltInGuardProfile("mimo", "", "max", false, 32768).maxThoughtChars).toBe(28000);
    expect(resolveBuiltInGuardProfile("mimo", "", "max", true, 8192).maxThoughtChars).toBe(28000);
  });
  it("never reintroduces even a truncated private draft as assistant history", () => {
    const cont = buildThoughtContinuationBody({}, "START"+"x".repeat(15000)+"LATEST");
    const draft = cont.contents?.[0]?.parts[0]?.text;
    expect(draft).not.toContain("START");
    expect(draft).not.toContain("LATEST");
    expect(draft!.length).toBeLessThan(4050);
  });
  it("prevents a thought-only stream from terminating without an answer at MAX_TOKENS", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const events = (delta: object, finish: string) => new Response(
      "data: " + JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})+"\n\n");
    fetch.mockResolvedValueOnce(events({reasoning_content:"unfinished reasoning"},"length"))
      .mockResolvedValueOnce(events({content:"continued"},"stop"));
    const ctx: TopologyContext = { requestId:"test",slotId:"test",isStream:true,signal:AbortSignal.timeout(5000),audits:[],
      body:{contents:[{role:"user",parts:[{text:"help"}]}]} };
    const upstream: UpstreamProfile = { id:"test",name:"test",continuationMode:"quick",enabled:true,protocol:"openai",apiKey:"mock",
      baseUrl:"https://fixture.invalid",sanitizer:{...DEFAULT_SANITIZER_FLAGS} };
    const output: string[] = [];
    try {
      await executeWithFailover(ctx,{targets:[{upstream,model:"test"}],transformedBody:ctx.body},
        {attempts:[],maxTransientRetries:0,onFirstChunk(){},async writeSse(s){output.push(String(s))}});
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(output.join("")).toContain("continued");
      expect(output.join("")).not.toContain("MAX_TOKENS");
      expect(ctx.audits.some(a=>a.rule==="thinking_runaway_rescued" && a.detail.includes("max_tokens"))).toBe(true);
    } finally { fetch.mockRestore(); }
  });
});


it("keeps the standard tool budget unless effort or output is explicitly low", () => {
  const settings = { baseUrl: "", thoughtPolicy: "responsive" as const };
  expect(resolveTaskGuard(settings, "standard", undefined, true).maxThoughtChars).toBe(28000);
  expect(resolveTaskGuard(settings, "standard", "low", true).maxThoughtChars).toBe(16000);
  expect(resolveTaskGuard(settings, "standard", "medium", true, 4096).maxThoughtChars).toBe(16000);
  expect(resolveTaskGuard(settings, "standard", "high", true, 16384).maxThoughtChars).toBe(56000);
});
