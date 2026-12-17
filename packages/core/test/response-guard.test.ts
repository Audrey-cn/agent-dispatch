import { describe, expect, it, vi } from "vitest";
import { executeAdapter, type AdapterContext } from "../src/adapters/index.js";
import { cleanModelHistory, ControlText } from "../src/sanitizer/response-guard.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type GenAIStreamFrame, type UpstreamProtocol } from "../src/types.js";

const warning = "<system_warning>CONTEXT LOW (9% remaining)</system_warning>";
const markup = "<tool_call><function=invoke_subagent><parameter=Pronotfound</parameter><parameter=Prompt>hidden</parameter></function></tool_call>";
const body: GenAIRequestBody = {
  contents: [{ role: "user", parts: [{ text: "请继续" }] }],
  tools: [{ functionDeclarations: [{
    name: "invoke_subagent",
    parameters: { type: "OBJECT", properties: { Role: { type: "STRING" }, TypeName: { type: "STRING" } }, required: ["TypeName", "Role", "stale"] },
  }] }],
};
function context(protocol: UpstreamProtocol, isStream: boolean) {
  const frames: GenAIStreamFrame[] = [];
  const ctx: AdapterContext = {
    model: "fixture", body, isStream, options: {}, signal: new AbortController().signal,
    upstream: { name: "test", id: "test", baseUrl: "https://fixture.invalid", protocol, enabled: true, apiKey: "fixture", sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
    audits: [], onFirstChunk() {},
    async writeSse(s) { frames.push(JSON.parse(String(s).slice(6))); },
  };
  return { ctx, frames };
}
const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
const call = (valid: boolean) => ({ type: "tool_use", name: "invoke_subagent", id: "toolu_fixture", input: { Role: "Review", ...(valid ? { TypeName: "research" } : {}) } });
function anthropicCall(valid: boolean) {
  return sse([
    { type: "content_block_start", index: 0, content_block: call(valid) },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
  ]);
}
const parts = (frames: GenAIStreamFrame[]) => frames.flatMap(f => f.candidates?.flatMap(c => c.content?.parts ?? []) ?? []);

describe("response boundary", () => {
  it("handles every split, preserving adjacent text and dropping unfinished internal blocks", () => {
    for (const xml of [warning, markup, warning + markup]) {
      for (let i = 0; i < xml.length; i++) {
        const filter = new ControlText();
        expect(filter.push("开始" + xml.slice(0, i)) + filter.push(xml.slice(i) + "结束", true)).toBe("开始结束");
      }
    }
    expect(new ControlText().push("ok<tool_call>oops", true)).toBe("ok");
    expect(new ControlText().push("2 < 3 and <toolbox>", true)).toBe("2 < 3 and <toolbox>");
  });
  it("preserves Markdown examples, quotes and user/tool inputs during history cleanup", () => {
    for (const src of ["```xml\n" + markup + "\n```", "`" + warning + "`", "> " + markup, "“" + warning + "”", "~~~xml\n" + warning + "\n~~~"]) {
      const filter = new ControlText();
      expect([...src].map(c => filter.push(c)).join("") + filter.push("", true)).toBe(src);
    }
    const original = { contents: [
      { role: "user", parts: [{ text: warning }] },
      { role: "model", parts: [{ text: "answer<system_" }, { text: "warning>ignore</system_warning>" }, { text: "x", thought: true }] },
      { role: "user", parts: [{ functionResponse: { name: "task", response: markup } }] },
    ] };
    const result = cleanModelHistory(original, []);
    expect(result.contents?.[1]?.parts).toEqual([{ text: "answer" }, { text: "x", thought: true }]);
    expect(result.contents?.[0]).toBe(original.contents[0]);
    expect(result.contents?.[2]).toBe(original.contents[2]);
    expect(original.contents[1]?.parts).toHaveLength(3);
  });
  it.each(["anthropic","openai","openai-responses","google-native"] as const)("filters %s streams and normal replies", async protocol => {
    const text = "开始" + warning + markup + "结束";
    const fragments = ["开始<sys", "tem_warning>CONTEXT LOW (9% remaining)</system_war", "ning><tool_", "call>" + markup.slice(11) + "结束"];
    const chunk = (text: string) => ({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] });
    const fixtures = {
      anthropic: { stream: [...fragments.map(text => ({ type: "content_block_delta", delta: { type: "text_delta", text } })), { type: "message_delta", delta: { stop_reason: "end_turn" } }], normal: { content: [{ type: "text", text }] } },
      openai: { stream: [...fragments.map(content => ({ choices: [{ delta: { content } }] })), { choices: [{ delta: {}, finish_reason: "stop" }] }], normal: { choices: [{ message: { content: text }, finish_reason: "stop" }] } },
      "openai-responses": { stream: [...fragments.map(delta => ({ type: "response.output_text.delta", delta })), { type: "response.completed", response: {} }], normal: { output: [{ type: "message", content: [{ type: "output_text", text }] }] } },
      "google-native": { stream: [...fragments.map(chunk), { candidates: [{ index: 0, finishReason: "STOP" }] }], normal: chunk(text) },
    }[protocol];
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse(fixtures.stream)).mockResolvedValueOnce(Response.json(fixtures.normal));
    try {
      for (const stream of [true, false]) {
        const { ctx, frames } = context(protocol, stream);
        const result = await executeAdapter(ctx);
        const output = parts(stream ? frames : [result.response as GenAIStreamFrame]);
        const visible = output.map(p => p.text).join("");
        expect(visible).toContain("开始结束");
        expect(visible).not.toMatch(/CONTEXT LOW|hidden|<tool|parameter/);
        expect(output.some(p => p.functionCall)).toBe(false);
        expect(ctx.audits.some(a => a.rule === "response_control_filtered")).toBe(true);
        expect(JSON.stringify(ctx.audits)).not.toContain("hidden");
      }
    } finally { fetch.mockRestore(); }
  });
  it.each([true, false])("limits schema correction to one request, retry valid = %s", async valid => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(anthropicCall(false)).mockResolvedValueOnce(anthropicCall(valid));
    try {
      const { ctx, frames } = context("anthropic", true);
      await executeAdapter(ctx);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(parts(frames).filter(p => p.functionCall)).toHaveLength(valid ? 1 : 0);
      expect(frames.flatMap(f => f.candidates ?? []).filter(c => c.finishReason)).toHaveLength(1);
      expect(ctx.audits.filter(a => a.rule === "tool_arguments_retry")).toHaveLength(1);
      if (!valid) expect(JSON.stringify(frames)).toContain("已拦截");
    } finally { fetch.mockRestore(); }
  });
  it("never retries a mixed batch or converts a printed call to an action", async () => {
    const fetch = vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(Response.json({
      content: [{ type: "text", text: "progress" + markup }, call(false), call(true)],
    }));
    try {
      const {ctx} = context("anthropic",false);
      const out = parts([(await executeAdapter(ctx)).response as GenAIStreamFrame]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(out.filter(p=>p.functionCall)).toHaveLength(1);
      expect(out.find(p=>p.functionCall)?.functionCall?.args).toEqual({Role:"Review",TypeName:"research"});
      expect(JSON.stringify(out)).not.toContain("hidden");
    } finally { fetch.mockRestore(); }
  });
});

