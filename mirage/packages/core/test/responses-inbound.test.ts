import { describe, expect, it } from "vitest";
import { createOpenAIResponsesSseTranslator } from "../src/adapters/inbound.js";

function events(parts: unknown[][], finishReason = "STOP") {
  const translator = createOpenAIResponsesSseTranslator("studio");
  const wire = parts.map(group => "data: " + JSON.stringify({ candidates: [{ content: { parts: group } }] }) + "\r\n\r\n")
    .join("") + "data: " + JSON.stringify({
      candidates: [{ finishReason }],
      usageMetadata: { promptTokenCount: 19, candidatesTokenCount: 4, totalTokenCount: 23, cachedContentTokenCount: 5 },
    });
  const bytes = Buffer.from(wire);
  const chunks: string[] = [];
  // Split UTF-8, event fields and the final metadata frame at arbitrary offsets.
  for (let i = 0; i < bytes.length; i += 3) chunks.push(...translator.transform(bytes.subarray(i, i + 3)));
  chunks.push(...translator.finish());
  expect(translator.finish()).toEqual([]);
  expect(translator.transform(wire)).toEqual([]);
  return chunks.map((raw, sequence) => {
    const [name, line] = raw.split("\n");
    const event = JSON.parse(line!.slice(6));
    expect(name).toBe("event: " + event.type);
    expect(event.sequence_number).toBe(sequence);
    return event;
  });
}

describe("Codex-compatible Responses input", () => {
  it("opens the assistant item before the first delta and commits its complete text before response.completed", () => {
    const flow = events([[{ thought: true, text: "private" }, { text: "你好" }], [{ text: "！" }]]);
    expect(flow.map(e => e.type)).toEqual([
      "response.created", "response.in_progress", "response.output_item.added", "response.content_part.added",
      "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
      "response.output_item.done", "response.completed",
    ]);
    const item = flow[2].item;
    expect(item).toMatchObject({ type: "message", role: "assistant", status: "in_progress", content: [] });
    expect(item.id).toMatch(/^msg_/);
    for (const e of flow.slice(3, 8)) {
      expect(e).toMatchObject({ item_id: item.id, output_index: 0, content_index: 0 });
    }
    expect(flow[6].text).toBe("你好！");
    expect(flow[7].part).toEqual(flow[8].item.content[0]);
    expect(flow[8].item).toMatchObject({ id: item.id, status: "completed", content: [{ type: "output_text", text: "你好！" }] });
    expect(flow[9].response).toMatchObject({
      id: flow[0].response.id, status: "completed", output: [flow[8].item], output_text: "你好！",
      usage: { input_tokens: 19, output_tokens: 4, total_tokens: 23, input_tokens_details: { cached_tokens: 5 } },
    });
    expect(JSON.stringify(flow)).not.toContain("private");
  });

  it("preserves item order and identities across text, parallel calls and resumed text", () => {
    const flow = events([
      [{ text: "Start." }],
      [{ functionCall: { id: "call_1", name: "one", args: { n: 1 } } }, { functionCall: { name: "two" } }],
      [{ text: "Done." }],
    ]);
    const added = flow.filter(e => e.type === "response.output_item.added");
    const done = flow.filter(e => e.type === "response.output_item.done");
    expect(added.map(e => e.item.type)).toEqual(["message", "function_call", "function_call", "message"]);
    expect(new Set(added.map(e => e.item.id)).size).toBe(4);
    expect(done.map(e => e.item.id)).toEqual(added.map(e => e.item.id));
    expect(done.map(e => e.output_index)).toEqual([0, 1, 2, 3]);
    expect(done[0].sequence_number).toBeLessThan(added[1].sequence_number);
    for (const index of [1, 2]) {
      const item = done[index].item;
      const calls = flow.filter(e => e.output_index === index);
      expect(calls.map(e => e.type)).toEqual([
        "response.output_item.added", "response.function_call_arguments.delta",
        "response.function_call_arguments.done", "response.output_item.done",
      ]);
      expect(calls[0].item).toMatchObject({ id: item.id, arguments: "", call_id: item.call_id, status: "in_progress" });
      expect(calls[1]).toMatchObject({ item_id: item.id, delta: item.arguments });
      expect(calls[2]).toMatchObject({ item_id: item.id, arguments: item.arguments });
    }
    expect(done[1].item).toMatchObject({ call_id: "call_1", name: "one", arguments: '{"n":1}' });
    expect(done[2].item.call_id).toMatch(/^call_/);
    expect(flow.at(-1).response.output).toEqual(done.map(e => e.item));
  });

  it("supports tool-only streams and signals output truncation without a completed event", () => {
    const tools = events([[{ functionCall: { name: "only" } }]]);
    expect(tools.at(-1).response.output.map((item: { type: string }) => item.type)).toEqual(["function_call"]);
    expect(tools[2]).toMatchObject({ type: "response.output_item.added", output_index: 0 });
    const truncated = events([[{ text: "partial" }]], "MAX_TOKENS");
    expect(truncated.at(-2).item.status).toBe("incomplete");
    expect(truncated.at(-1)).toMatchObject({
      type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    });
    expect(truncated.some(e => e.type === "response.completed")).toBe(false);
  });
});
