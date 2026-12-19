import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SANITIZER_FLAGS, executeWithFailover, type TopologyContext, type UpstreamProfile } from "../src/index.js";
import { resolveWaitPolicy } from "../src/router/upstream-wait.js";

const profile: UpstreamProfile = { id:"test", name:"test", protocol:"openai", enabled:true, apiKey:"test",
  baseUrl:"https://fixture.invalid", sanitizer:{...DEFAULT_SANITIZER_FLAGS} };
const model = "deepseek-v4-flash";
const tool = (args: string) => ({ tool_calls: [{ index: 0, id: "a", function: { name: "read_file", arguments: args } }] });

function run(options: Partial<UpstreamProfile> = {}, singlePost = false, tools = true) {
  vi.useFakeTimers();
  const ctx: TopologyContext = { body: {
    contents: [{role:"user", parts:[{text:"read one file"}]}],
    tools: [{functionDeclarations:[{name:"read_file", parameters:{
      type:"OBJECT", properties:{path:{type:"STRING"}}, required:["path"],
    }}]}], toolConfig:{functionCallingConfig:{mode:tools ? "AUTO" : "NONE"}},
  }, effort:"high", requestId:"test", slotId:"test", isStream:true, signal:new AbortController().signal, audits:[] };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.spyOn(globalThis,"fetch").mockImplementation(async (_url, init) => new Response(new ReadableStream({
    start(c) {
      controller = c;
      init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason), {once:true});
    },
  })));
  const first = vi.fn();
  const writes: string[] = [];
  const result = executeWithFailover(ctx, {targets:[{upstream:{...profile,...options},model},
    {upstream:{...profile,id:"backup"},model,backup:true}],transformedBody:ctx.body}, {
    singlePost, attempts:[], onFirstChunk:first, async writeSse(chunk) { writes.push(String(chunk)); },
  }).catch(error => error);
  const send = async (delta:object, finish_reason?:string) => {
    controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify({choices:[{delta,finish_reason}]})+"\n\n"));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { fetch, first, writes, result, send, close:()=>controller.close(), audits:ctx.audits };
}

afterEach(()=>{ vi.restoreAllMocks(); vi.useRealTimers(); });

describe("wait on the original connection", () => {
  it("keeps explicit, ordinary, strict and disabled settings independent", () => {
    const policy = (m:string, active:boolean, options:Partial<UpstreamProfile>={}) =>
      resolveWaitPolicy({...profile,...options},m,"high",active);
    expect(policy(model,true)).toMatchObject({first:{limit:60000},idle:{limit:120000}});
    expect(resolveWaitPolicy(profile,model,"medium",true)).toMatchObject({first:{limit:60000},idle:{limit:120000}});
    expect(resolveWaitPolicy(profile,model,"xhigh",true)).toMatchObject({first:{limit:90000},idle:{limit:180000}});
    expect(resolveWaitPolicy(profile,model,"max",true)).toMatchObject({first:{limit:90000},idle:{limit:180000}});
    expect(resolveWaitPolicy({...profile,ttfbTimeoutMs:150000},model,"medium",true)).toMatchObject({first:{limit:150000},idle:{limit:150000}});
    expect(policy("minimax-m4",true)).toMatchObject({first:{limit:30000},idle:{limit:35000}});
    expect(policy(model,false)).toMatchObject({first:{limit:30000},idle:{limit:60000}});
    expect(policy(model,true,{ttfbTimeoutMs:40,streamIdleTimeoutMs:0})).toMatchObject({first:{limit:40},idle:{limit:0}});
    expect(resolveWaitPolicy(profile,model,"low",true).first.limit).toBe(30000);
  });
  it("survives both original deadlines, dispatches one complete tool, and never starts a second generation", async()=>{
    const t = run();
    await vi.advanceTimersByTimeAsync(31000);
    await t.send(tool('{"path":"'));
    await vi.advanceTimersByTimeAsync(90000);
    await t.send(tool("file"));
    await vi.advanceTimersByTimeAsync(90000);
    expect(t.first).not.toHaveBeenCalled();
    await t.send(tool('.ts"}'), "tool_calls");
    t.close();
    expect(await t.result).not.toBeInstanceOf(Error);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.first).toHaveBeenCalledTimes(1);
    expect(t.writes.join("")).toContain('"path":"file.ts"');
    expect(t.writes.join("").match(/"functionCall"/g)).toHaveLength(1);
    expect(t.audits.filter(a=>a.rule==="wait_extended").map(a=>a.detail)).toEqual([
      "first 30000 -> 60000 ms", "idle 60000 -> 120000 ms",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("allows progress under manual limits without silently extending them", async()=>{
    const t = run({ttfbTimeoutMs:50,streamIdleTimeoutMs:100});
    await t.send(tool('{"path":"'));
    await vi.advanceTimersByTimeAsync(99);
    await t.send(tool("file"));
    await vi.advanceTimersByTimeAsync(99);
    await t.send(tool('"}'), "tool_calls");
    t.close();
    expect(await t.result).not.toBeInstanceOf(Error);
    expect(t.writes.join("")).toContain("functionCall");
    expect(t.audits.some(a=>a.rule==="wait_extended")).toBe(false);
  });
  it.each([[true,true,30000],[false,false,30000],[false,true,60000]] as const)(
    "times out once without replay (probe %s, tools %s)", async(single,tools,deadline)=>{
      const t = run({},single,tools);
      await vi.advanceTimersByTimeAsync(deadline);
      expect(await t.result).toMatchObject({statusCode:504,message:"Upstream first-chunk timeout"});
      expect(t.audits.some(a=>a.rule==="replay_blocked")).toBe(true);
      expect(t.fetch).toHaveBeenCalledTimes(1);
      expect(t.writes).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  it("does not let empty fragments keep a stalled call alive or release partial arguments", async()=>{
    const t = run();
    await t.send(tool('{"path":"'));
    await vi.advanceTimersByTimeAsync(119999);
    await t.send(tool(""));
    await vi.advanceTimersByTimeAsync(1);
    expect(await t.result).toMatchObject({statusCode:504,message:"Upstream stream stalled (idle watchdog)"});
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.writes).toHaveLength(0);
  });
  it("rejects truncated commands even with a valid finish marker",async()=>{
    const t = run();
    await t.send(tool('{"path":"half'),"tool_calls");
    expect(await t.result).toMatchObject({statusCode:502});
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.writes).toHaveLength(0);
  });
});

it("deduplicates equivalent route targets and never retries the backup itself", async () => {
  const ctx: TopologyContext = { requestId:"test", slotId:"slot", body:{ contents:[{role:"user",parts:[{text:"hello"}]}] },
    isStream:false, signal:new AbortController().signal, audits:[] };
  const main = { upstream:profile, model };
  const backup = { upstream:profile, model:"other", backup:true };
  const fetch = vi.spyOn(globalThis,"fetch").mockImplementation(async()=>new Response("unavailable",{status:503}));
  await expect(executeWithFailover(ctx, {targets:[main,{...main,backup:true},backup,backup], transformedBody:ctx.body},
    {attempts:[],retryBaseMs:0,onFirstChunk(){},async writeSse(){}})).rejects.toMatchObject({statusCode:503});
  expect(fetch.mock.calls.map(([,init])=>JSON.parse(String(init?.body)).model)).toEqual([model,"other"]);
});

it("does not trigger a new generation for a truncated tool wrapped in pure thought", async () => {
  const t = run({continuationMode:"adaptive"});
  await t.send({...tool('{"path":"invalid'),reasoning_content:"draft"},"length");
  t.close();
  expect(await t.result).not.toBeInstanceOf(Error);
  expect(t.writes.join("")).not.toContain("functionCall");
  expect(t.audits.some(a=>a.rule==="tool_arguments_missing")).toBe(true);
  expect(t.fetch).toHaveBeenCalledTimes(1);
});
