import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SANITIZER_FLAGS, ThinkingRunawayGuard, buildThoughtContinuationBody, executeWithFailover,
  type GenAIRequestBody, type GenAIStreamFrame, type TopologyContext, type UpstreamProfile,
} from "../src/index.js";
import { BridgeStore } from "../src/router/store.js";
import { decideContinuation } from "../src/router/continuation.js";

const upstream: UpstreamProfile = { id:"fixture", name:"fixture", protocol:"anthropic",
  baseUrl:"https://fixture.invalid", apiKey:"fixture", enabled:true, sanitizer:{...DEFAULT_SANITIZER_FLAGS} };
const secret = "PRIVATE_DRAFT_42";
const generation = { maxOutputTokens:2048, thinkingConfig:{thinkingBudget:1024} };
const body: GenAIRequestBody = { contents:[{role:"user",parts:[{text:"read one record"}]}], generationConfig:generation,
  tools:[{functionDeclarations:[{name:"read_record",parameters:{type:"OBJECT",properties:{key:{type:"STRING"}},required:["key"]}},
    {name:"delete_file"}]}], toolConfig:{functionCallingConfig:{mode:"AUTO",allowedFunctionNames:["read_record","delete_file"]}} };
const thought = {type:"thinking",thinking:secret};
const answer = {type:"text",text:"42"};
const tool = (input:object,name="read_record") => ({type:"tool_use",id:"toolu_1",name,input});
function response(content: object[], stop_reason = "end_turn") {
  return Response.json({content,stop_reason,usage:{input_tokens:10,output_tokens:7}});
}
function stream(text: string, thinking = true, stop_reason = "max_tokens") {
  const events = [{type:"message_start",message:{usage:{input_tokens:10}}},
    {type:"content_block_delta",index:0,delta:thinking ? {type:"thinking_delta",thinking:text} : {type:"text_delta",text}},
    {type:"message_delta",delta:{stop_reason},usage:{output_tokens:7}}];
  return new Response(events.map(x => "data: "+JSON.stringify(x)+"\n\n").join(""));
}
function run(responses: Response[], profile: Partial<UpstreamProfile> = {}, request=body, isStream=false, desktopTask=false) {
  const controller = new AbortController();
  const ctx: TopologyContext = {requestId:"test",slotId:"test",isStream,signal:controller.signal,audits:[],body:request};
  const fetch = vi.spyOn(globalThis,"fetch").mockImplementation(async () => {
    if (!responses.length) throw Error("unexpected extra request");
    return responses.shift()!;
  });
  const frames: GenAIStreamFrame[] = [];
  const execute = () => executeWithFailover(ctx,{targets:[{upstream:{...upstream,...profile},model:"test"}],transformedBody:request},
    {desktopTask,attempts:[],maxTransientRetries:0,onFirstChunk(){},async writeSse(s){frames.push(JSON.parse(String(s).slice(5)))}});
  const trace = () => ctx.audits.find(a=>a.continuation)?.continuation;
  return {ctx,controller,execute,trace,frames,fetch};
}
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers()});
describe("continuation decisions",()=>{
  it("caps reasoning without overriding manual limits or spending a second generation",()=>{
    const input = {reason:"max_tokens",mode:"adaptive",spent:false,high:true,limit:8192,manual:false} as const;
    expect(decideContinuation(input)).toMatchObject({action:"limited",cap:4096,budget:2048});
    expect(decideContinuation({...input,limit:2100,budget:1024})).toMatchObject({cap:2100,budget:1024});
    expect(decideContinuation({...input,reason:"thought_limit",manual:true}).budget).toBe(0);
    expect(decideContinuation({...input,reason:"repetition_loop"}).action).toBe("quick");
    expect(decideContinuation({...input,spent:true}).action).toBe("stop");
    expect(decideContinuation({...input,limit:999}).budget).toBe(0);
  });
  it("keeps the original schema and only explicitly permitted reads, without private drafts",()=>{
    const request = {...body,generationConfig:{...generation,responseMimeType:"application/json"}};
    const next = buildThoughtContinuationBody(request,secret);
    expect(next.generationConfig?.responseMimeType).toBe("application/json");
    expect(next.tools?.[0]?.functionDeclarations?.map(d=>d.name)).toEqual(["read_record"]);
    expect(JSON.stringify(next)).not.toContain(secret);
    for (const no of [{...body,toolConfig:undefined},{...body,toolConfig:{functionCallingConfig:{mode:"NONE"}}},
      {...body,contents:[{role:"user",parts:[{text:"禁止使用工具"}]}]}]) {
      expect(buildThoughtContinuationBody(no).tools).toEqual([]);
    }
    expect(body.tools![0]!.functionDeclarations).toHaveLength(2);
  });
  it("persists per-provider modes through masked edits and rejects unknown ones",()=>{
    const dataDir=mkdtempSync(join(tmpdir(),"dispatch-guard-"));
    try {
      const store=new BridgeStore({dataDir});
      const saved=store.setUpstreams({version:1,upstreams:[{...upstream,continuationMode:"adaptive",thoughtPolicy:"responsive"}]});
      store.setUpstreams(saved);
      expect(new BridgeStore({dataDir}).getUpstream("fixture")).toMatchObject({
        continuationMode: "adaptive", thoughtPolicy: "responsive",
      });
      expect(()=>store.setUpstreams({version:1,upstreams:[{...upstream,thoughtPolicy:"bad"}]})).toThrow(/thoughtPolicy/);
      expect(()=>store.setUpstreams({version:1,upstreams:[{...upstream,continuationMode:"bad"}]})).toThrow(/continuationMode/);
    } finally {rmSync(dataDir,{recursive:true,force:true})}
  });
  it("allows long non-repeated progress, but stops at 56K or a genuine loop",()=>{
    const g=new ThinkingRunawayGuard({maxThoughtChars:56000});
    const check=(guard:ThinkingRunawayGuard,text:string)=>guard.observeFrame({candidates:[{content:{role:"model",parts:[{text,thought:true}]}}]});
    const text=Array.from({length:12000},(_,i)=>String(i).padStart(5,"0")).join("");
    expect(check(g,text.slice(0,35000))).toBeUndefined();
    expect(check(g,text.slice(35000,56000))).toBe("thought_limit");
    expect(check(new ThinkingRunawayGuard(),"a".repeat(620))).toBe("repetition_loop");
  });
  it("never replays a safety stop, another candidate, an attachment, a tool or a partial answer",()=>{
    for(const candidate of [{finishReason:"SAFETY"},{index:1},...[{text:"partial"},{inlineData:{data:"x",mimeType:"image/png"}},
      {functionCall:{name:"read_record",args:{key:"1"}}}].map(p=>({content:{role:"model",parts:[p]}}))]){
      const guard=new ThinkingRunawayGuard();
      guard.observeFrame({candidates:[candidate]});
      expect(guard.observeFrame({candidates:[{finishReason:"MAX_TOKENS",content:{role:"model",parts:[{thought:true,text:secret}]}}]})).toBeUndefined();
    }
  });
});
describe("continuation execution",()=>{
  it.each([undefined,"off","conservative"] as const)("returns one unfinished terminal by default or with %s",async mode=>{
    const t=run([stream(secret)],{continuationMode:mode},body,true);
    await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.trace()).toMatchObject({action:"stop",outcome:"incomplete",extra:0});
    expect(t.frames.flatMap(f=>f.candidates?.map(c=>c.finishReason).filter(Boolean)??[])).toEqual(["MAX_TOKENS"]);
  });
  it.each([false,true])("totals both generations only once, stream=%s",async live=>{
    const t=run(live?[stream(secret),stream("42",false,"end_turn")]:[response([thought],"max_tokens"),response([answer])],
      {continuationMode:"adaptive"},body,live);
    const result=await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(2);
    const second=JSON.parse(String(t.fetch.mock.calls[1]![1]!.body));
    expect(second).toMatchObject({max_tokens:2048,thinking:{budget_tokens:1024}});
    expect(JSON.stringify([second,t.ctx.audits])).not.toContain(secret);
    expect(result.usage?.totalTokenCount).toBe(34);
    const frame=live?t.frames.at(-1):result.response as GenAIStreamFrame;
    expect(frame?.usageMetadata?.totalTokenCount).toBe(34);
    expect(t.trace()).toMatchObject({action:"limited",outcome:"answer",extra:1,usageComplete:true});
  });
  it("marks another exhaustion incomplete and does not request a third generation",async()=>{
    const t=run([stream(secret),stream("still working")],{continuationMode:"adaptive"},body,true);
    await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.trace()?.outcome).toBe("incomplete");
    expect(t.frames.flatMap(f=>f.candidates??[]).filter(c=>c.finishReason)).toHaveLength(1);
  });
  it("reports partial usage when local protection interrupts before usage arrives",async()=>{
    const t=run([stream(secret),stream("ok",false,"end_turn")],{maxThoughtChars:5},body,true);
    await t.execute();
    expect(t.trace()).toMatchObject({trigger:"thought_limit",usageComplete:false,action:"quick"});
  });
  it("never follows blocked tool arguments with a correction POST or a continuation",async()=>{
    const t=run([response([tool({})],"tool_use")],{continuationMode:"adaptive"});
    const result = await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.trace()).toBeUndefined();
    expect(JSON.stringify(result.response)).not.toContain("functionCall");
    expect(t.ctx.audits.some(a=>a.rule==="tool_arguments_missing")).toBe(true);
  });
  it("does not follow a continuation with argument correction or forward malformed calls",async()=>{
    const t=run([response([thought],"max_tokens"),response([tool({})],"tool_use")],{continuationMode:"adaptive"});
    const res=await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(res.response)).not.toContain("functionCall");
    expect(t.trace()?.outcome).toBe("incomplete");
  });
  it("forwards at most one allowed read, no write",async()=>{
    const t=run([response([thought],"max_tokens"),response([tool({},"delete_file"),tool({key:"A"}),tool({key:"B"})],"tool_use")],{continuationMode:"adaptive"});
    const res=await t.execute();
    const parts=(res.response as GenAIStreamFrame).candidates?.[0]?.content?.parts;
    expect(parts?.map(p=>p.functionCall?.args)).toEqual([{key:"A"}]);
    expect(t.trace()).toMatchObject({outcome:"tool",tools:1});
  });
  it("respects cancellation before the extra generation begins",async()=>{
    const t=run([response([thought],"max_tokens")],{continuationMode:"adaptive"});
    t.fetch.mockImplementationOnce(async()=>{t.controller.abort();return response([thought],"max_tokens")});
    await expect(t.execute()).rejects.toThrow();
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
  it("aborts the extra generation at the absolute deadline without failover",async()=>{
    vi.useFakeTimers();
    const t=run([],{continuationMode:"adaptive",ttfbTimeoutMs:90000});
    t.fetch.mockResolvedValueOnce(response([thought],"max_tokens")).mockImplementationOnce((_,init)=>new Promise((_,reject)=>{
      init!.signal!.addEventListener("abort",()=>reject(init!.signal!.reason));
    }));
    const check=expect(t.execute()).rejects.toMatchObject({statusCode:504});
    await vi.advanceTimersByTimeAsync(60001);
    await check;
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.trace()?.outcome).toBe("failed");
  });
});


describe("protocol parity", () => {
  it.each(["google-native","openai","openai-responses"] as const)("handles %s streaming and normal exhaustion, preserving JSON", async protocol => {
    const sse=(events: object[])=>new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""));
    const json='{"count":42}';
    const google=(first:boolean)=>({candidates:[{index:0,content:{role:"model",parts:[first?{text:secret,thought:true}:{text:json}]},
      finishReason:first?"MAX_TOKENS":"STOP"}]});
    const chat=(first:boolean,live:boolean)=>({choices:[{index:0,[live?"delta":"message"]:first?{reasoning_content:secret}:{content:json},
      finish_reason:first?"length":"stop"}]});
    const resp=(first:boolean)=>first?{status:"incomplete",incomplete_details:{reason:"max_output_tokens"},output:[{type:"reasoning",summary:[{text:secret}]}]}:
      {status:"completed",output:[{type:"message",content:[{type:"output_text",text:json}]}]};
    for (const live of [false,true]) {
      const replies=[true,false].map(first=>{
        const event=protocol==="openai"?chat(first,live):protocol==="google-native"?google(first):resp(first);
        if(!live)return Response.json(event);
        if(protocol!=="openai-responses")return sse([event]);
        return sse([{type:first?"response.reasoning_summary_text.delta":"response.output_text.delta",delta:first?secret:json},
          {type:first?"response.incomplete":"response.completed",response:event}]);
      });
      const t=run(replies,{protocol,continuationMode:"adaptive"},{...body,generationConfig:{...generation,responseMimeType:"application/json"}},live);
      const result=await t.execute();
      expect(t.trace()?.outcome).toBe("answer");
      expect(t.fetch).toHaveBeenCalledTimes(2);
      expect(String(t.fetch.mock.calls[1]![1]?.body)).not.toContain(secret);
      const frames=live?t.frames:[result.response as GenAIStreamFrame];
      const candidates=frames.flatMap(f=>f.candidates??[]);
      expect(candidates.filter(c=>c.finishReason)).toHaveLength(1);
      expect(candidates.flatMap(c=>c.content?.parts??[]).filter(p=>!p.thought).map(p=>p.text).join("")).toBe(json);
      t.fetch.mockRestore();
    }
  });
  it("rejects even a syntactically valid call when explicitly forbidden",async()=>{
    const t=run([response([thought],"max_tokens"),response([tool({key:"denied"})],"tool_use")],{continuationMode:"adaptive"},
      {...body,toolConfig:{functionCallingConfig:{mode:"NONE"}}});
    const res=await t.execute();
    expect(JSON.stringify(res.response)).not.toContain("functionCall");
    expect(t.trace()).toMatchObject({outcome:"incomplete",tools:0});
  });
  it("rejects a truncated tool call without regenerating it",async()=>{
    const t=run([response([thought,tool({key:"sent"})],"max_tokens")],{continuationMode:"adaptive"});
    await expect(t.execute()).rejects.toMatchObject({statusCode:502});
    expect(t.ctx.audits.some(a=>a.rule==="tool_arguments_missing")).toBe(true);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.trace()).toBeUndefined();
  });
});

it("leaves the tool loop with Desktop even in adaptive mode, without starting an extra generation", async () => {
  const x = run([stream(secret)], {continuationMode:"adaptive"}, body, true, true);
  await x.execute();
  expect(x.fetch).toHaveBeenCalledTimes(1);
  expect(x.trace()).toMatchObject({action:"handoff", extra:0, outcome:"incomplete"});
  expect(x.frames.flatMap(f=>f.candidates??[]).filter(c=>c.finishReason).map(c=>c.finishReason)).toEqual(["MAX_TOKENS"]);
});

const longThought = Array.from({length:5000}, (_,i) => String(i)).join("").slice(0,16001);

it("interrupts a long responsive tool stream before 28K and gives desktop exactly one handoff", async () => {
  const t = run([stream(longThought)], { thoughtPolicy:"responsive" }, body, true, true);
  await t.execute();
  expect(t.trace()).toMatchObject({ trigger:"thought_limit", action:"handoff", extra:0 });
  expect(t.fetch).toHaveBeenCalledTimes(1);
  expect(t.frames.at(-1)?.candidates?.[0]?.finishReason).toBe("MAX_TOKENS");
});

it("retains the automatic default and respects an explicitly disabled guard", async () => {
  for (const profile of [{}, { thoughtPolicy:"responsive" as const, maxThoughtChars:0 }]) {
    const t = run([stream(longThought,true,"end_turn")], profile, body, true, true);
    await t.execute();
    expect(t.trace()).toBeUndefined();
  }
});
