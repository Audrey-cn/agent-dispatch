import { describe, expect, it } from "vitest";
import { ResponseGuard } from "../src/sanitizer/response-guard.js";
import type { GenAIRequestBody, GenAIPart, SanitizerAuditEvent } from "../src/types.js";

const args = { CommandLine: "python3 check.py", WaitMsBeforeAsync: 4000 };
const tool = { name: "run_command", parameters: { properties: {
  CommandLine: { type: "STRING" }, WaitMsBeforeAsync: { type: "INTEGER" }, toolSummary: { type: "STRING" },
}, required: ["CommandLine", "WaitMsBeforeAsync", "toolSummary"] } };
const body: GenAIRequestBody = {
  labels: { cascade_id: "dc13bfab-ac7a-49b7-9cfb-c5ef945bdb34", trajectory_id: "1ab8a208-dcc3-4f8e-8208-c0dcdcf28029" },
  contents: [{ role: "user", parts: [{ text: "<USER_REQUEST>检查</USER_REQUEST>" }] }],
  tools: [{ functionDeclarations: [tool] }],
};
const call = (a: Record<string, unknown>) => ({ functionCall: { name: tool.name, args: a } });
const frame = (parts: GenAIPart[], finishReason?: string) => ({
  candidates: [{ index: 0, content: { role: "model" as const, parts }, finishReason }],
});
describe("Desktop command metadata", () => {
  it("only renames unambiguous display metadata without touching execution arguments", () => {
    const audits: SanitizerAuditEvent[] = [];
    const original = call({ ...args, ToolSummary: "Check" });
    const result = new ResponseGuard(body, audits).apply(frame([original], "STOP"));
    expect(result.candidates?.[0]?.content?.parts).toEqual([call({ ...args, toolSummary: "Check" })]);
    expect(original.functionCall.args.ToolSummary).toBe("Check");
    expect(JSON.stringify(audits)).not.toContain(args.CommandLine);
    for (const bad of [{...args, ToolSummary: ""}, {...args, ToolSummary: "Check", toolSummary: "Other"},
      {CommandLine: "cmd", ToolSummary: "Check"}, {...args, ToolSummary: 42}, {...args, ToolSummary:"A", TOOLSUMMARY:"B"}]) {
      const r = new ResponseGuard(body, []).apply(frame([call(bad)], "STOP"));
      expect(r.candidates?.[0]?.content?.parts.some(p => p.functionCall)).toBeFalsy();
    }
  });
  it("blocks missing metadata locally after progress, substantive text and previously issued tools", () => {
    for (const prior of [[{text:"现在运行测试。"}], [{text:"Now running the actual test:"}], [{text:"测试通过。"}],
      [call({...args, toolSummary:"Check"})], [{fileData:{fileUri:"file:x",mimeType:"text/plain"}}]]) {
      const audits: SanitizerAuditEvent[] = [];
      const guard = new ResponseGuard(body, audits);
      expect(guard.apply(frame(prior)).candidates?.[0]?.content?.parts).toEqual(prior);
      const tail = guard.apply(frame([call(args)], "STOP"));
      expect(tail.candidates?.[0]?.content?.parts.some(p => p.functionCall)).toBe(false);
      expect(audits.map(a => a.rule)).toEqual(["tool_arguments_missing"]);
    }
  });
  it("only repairs display spelling, never execution flags, commands or missing values", () => {
    const fixed = new ResponseGuard(body, []).apply(frame([call({ ...args, tool_summary: "Check" })], "STOP"));
    expect(fixed.candidates?.[0]?.content?.parts).toEqual([call({ ...args, toolSummary: "Check" })]);
    for (const candidate of [{command_line: "other", WaitMsBeforeAsync: 100}, {...args, BypassSandbox: true}, {...args, Cwd: "elsewhere"}]) {
      const guard = new ResponseGuard(body, []);
      const out = guard.apply(frame([call({...candidate, ToolSummary:"Check"})], "STOP"));
      expect(out.candidates?.[0]?.content?.parts.some(p => p.functionCall)).toBe(false);
    }
    const off = new ResponseGuard(body, [], { repair: false });
    expect(off.apply(frame([call({...args,ToolSummary:"Check"})],"STOP")).candidates?.[0]?.content?.parts.some(p=>p.functionCall)).toBe(false);
  });
});

import { vi } from "vitest";
import { DesktopTasks } from "../src/router/continuity.js";
import type { InspectorRecord } from "../src/types.js";

const taskBody = { ...body, labels: { ...(body.labels as object), client: "antigravity-hub" } };
const record = { id: "r", statusCode: 200, sanitizations: [], usage: { totalTokenCount: 123 } } as unknown as InspectorRecord;

function send(tasks: DesktopTasks, parts: GenAIPart[], finish = "STOP", input: GenAIRequestBody = taskBody) {
  const task = tasks.open(input, "slot")!;
  const s = task.transform("data: " + JSON.stringify(frame(parts, finish)) + "\n\n");
  return { trace: task.finish(record), output: JSON.parse(String(s).slice(5)).candidates[0] };
}
describe("Desktop handoff across independent gateway requests", () => {
  it("does not infer identity or permission from prose, missing labels or disabled tools", () => {
    const tasks = new DesktopTasks(vi.fn());
    for (const input of [body, {...taskBody, labels: {}}, {...taskBody, tools: []}, {...taskBody, contents: []},
      {...taskBody, toolConfig:{ functionCallingConfig: {mode: "NONE"} }}, {...taskBody, generationConfig:{responseSchema:{}}}]) {
      expect(tasks.open(input, "slot")).toBeUndefined();
    }
  });

  it("tracks receipt progress without calling it success, and deduplicates only within the interrupted turn", () => {
    const tasks = new DesktopTasks(vi.fn());
    const command = call({...args, toolSummary:"Execute"});
    const original = send(tasks, [command]);
    expect(original.trace.state).toBe("tool");
    const input = {...taskBody, contents:[...body.contents!, {role:"model",parts:[command]},
      {role:"user",parts:[{functionResponse:{name:"run_command",response:{error:"unknown"}}}]}]};
    expect(send(tasks, [], "MAX_TOKENS", input).trace).toMatchObject({state:"handoff",receipts:1,newReceipts:1});
    const replay = send(tasks, [call({...args,WaitMsBeforeAsync:1, toolSummary:"New summary"})], "STOP", input);
    expect(replay.trace).toMatchObject({id:original.trace.id, resumed:1, newReceipts:0, blocked:1, state:"blocked",tokens:369});
    expect(replay.output.content.parts.some((p:GenAIPart) => p.functionCall)).toBe(false);
    expect(JSON.stringify(replay.trace)).not.toContain("python");
    expect(send(tasks, [command], "STOP", {...input,contents:[...input.contents,...body.contents!]}).trace.state).toBe("tool");
    const other = {...input,labels:{...input.labels,cascade_id:"11222222-3333-4444-8888-9abcdef01234"}};
    expect(send(tasks, [command], "STOP", other).trace.state).toBe("tool");
    tasks.clear();
  });

  it("gives two native resumptions, times out only unresolved handoffs, and expires stale tasks", () => {
    vi.useFakeTimers();
    try {
      const notify = vi.fn();
      const tasks = new DesktopTasks(notify);
      const first = send(tasks, [], "MAX_TOKENS");
      expect(first.output.finishReason).toBe("MAX_TOKENS");
      expect(send(tasks, [], "MAX_TOKENS").trace.resumed).toBe(1);
      const third = send(tasks, [], "MAX_TOKENS");
      expect(third.output.finishReason).toBe("STOP");
      expect(third.trace).toMatchObject({state:"stalled",interruptions:3,resumed:2});
      vi.advanceTimersByTime(16 * 60_000);
      expect(notify).not.toHaveBeenCalled();
      expect(send(tasks, [], "MAX_TOKENS").trace.id).not.toBe(first.trace.id);
      vi.advanceTimersByTime(30_000);
      expect(notify).toHaveBeenCalledExactlyOnceWith("r");
      tasks.clear();
    } finally {vi.useRealTimers()}
  });
});

it("allows one recovery from a replay with a receipt, blocks a second, and resets checks after edits", () => {
  const tasks = new DesktopTasks(vi.fn());
  const command = call({...args,toolSummary:"Check"});
  const write = {functionCall:{name:"write_file",args:{Path:"meter.py",Content:"changed"}}};
  send(tasks, [command]);
  const input = {...taskBody, contents:[...body.contents!, {role:"model",parts:[command]},
    {role:"user",parts:[{functionResponse:{name:"run_command",response:{output:"ok"}}}]}]};
  send(tasks, [], "MAX_TOKENS", input);
  const recovered = send(tasks, [command],"STOP",input);
  expect(recovered.trace).toMatchObject({state:"handoff",blocked:1});
  expect(recovered.output.content.parts).toHaveLength(0);
  expect(send(tasks, [command], "STOP", input).trace.state).toBe("blocked");
  expect(send(tasks, [write],"STOP",input).trace.state).toBe("tool");
  const changed = {...input, contents:[...input.contents,{role:"model",parts:[write]},
    {role:"user",parts:[{functionResponse:{name:"write_file",response:{output:"ok"}}}]}]};
  expect(send(tasks, [command], "STOP", changed).trace.state).toBe("tool");
  tasks.clear();
});

it("blocks the same command twice in one reply and after a broken stream even if IDs and display metadata change", () => {
  const tasks = new DesktopTasks(vi.fn());
  const command = call({...args, toolSummary:"First"});
  const repeated = call({...args, toolSummary:"Again", WaitMsBeforeAsync: 5000});
  const task = tasks.open(taskBody, "slot")!;
  const payload = task.transform("data: " + JSON.stringify(frame([command, repeated])) + "\n\n");
  expect(String(payload).match(/"functionCall"/g)).toHaveLength(1);
  expect(task.finish({...record, statusCode:502}).interruptions).toBe(1);
  const replay = send(tasks, [repeated]);
  expect(replay.trace.state).toBe("blocked");
  expect(JSON.stringify(replay.output)).not.toContain("functionCall");
  expect(send(tasks,[call({...args,CommandLine:"python3 other.py",toolSummary:"Different"})]).trace.state).toBe("tool");
  tasks.clear();
});

it("matches out-of-order tool results and lets new receipts reset replay-block gating", () => {
  const tasks = new DesktopTasks(vi.fn());
  const read = { functionCall: { name: "read_file", args: { Path: "a.ts" } } };
  const first = call({ ...args, toolSummary: "First" });
  const second = call({ ...args, CommandLine: "python3 other.py", toolSummary: "Second" });
  const task = tasks.open(taskBody, "slot")!;
  task.transform("data: " + JSON.stringify(frame([first, second])) + "\n\n");
  task.finish(record);

  const mixed = { ...taskBody, contents: [...body.contents!,
    { role: "model", parts: [first, second] },
    { role: "user", parts: [{ functionResponse: { name: "other_tool", response: { output: "ignored" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "run_command", response: { output: "ok" } } }] },
  ] };
  send(tasks, [], "MAX_TOKENS", mixed);
  const replay = send(tasks, [call({ ...args, toolSummary: "First" })], "STOP", mixed);
  expect(replay.trace).toMatchObject({ state: "handoff", blocked: 1 });
  expect(send(tasks, [call({ ...args, toolSummary: "First" })], "STOP", mixed).trace.state).toBe("blocked");

  const progressed = { ...mixed, contents: [...mixed.contents,
    { role: "model", parts: [read] },
    { role: "user", parts: [{ functionResponse: { name: "read_file", response: { output: "done" } } }] },
  ] };
  send(tasks, [read], "STOP", progressed);
  const retried = send(tasks, [call({ ...args, toolSummary: "First" })], "STOP", progressed);
  expect(retried.trace).toMatchObject({ state: "handoff", blocked: 3 });
  const retriedAgain = send(tasks, [call({ ...args, toolSummary: "First" })], "STOP", progressed);
  expect(retriedAgain.trace).toMatchObject({ state: "blocked", blocked: 4 });
  tasks.clear();
});

it("allows six substantive thought interruptions across streamed frames", () => {
  const tasks = new DesktopTasks(vi.fn());
  for (let turn = 1; turn <= 6; turn++) {
    const task = tasks.open(taskBody, "slot")!;
    for (const text of ["a".repeat(2000), "b".repeat(2000)]) {
      task.transform("data: " + JSON.stringify(frame([{ thought: true, text }], "")) + "\n\n");
    }
    task.transform("data: " + JSON.stringify(frame([], "MAX_TOKENS")) + "\n\n");
    expect(task.finish(record)).toMatchObject({ interruptions: turn, state: turn === 6 ? "stalled" : "handoff" });
  }
});
