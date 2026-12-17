import { describe, expect, it } from "vitest";
import { anthropicToGenAI, openaiResponsesToGenAI, openaiToGenAI } from "../src/adapters/inbound.js";
import { searchIntent } from "../src/adapters/search-tools.js";
import { applySearchPolicy } from "../src/capabilities/search-policy.js";
import type { CapabilitySidecarStore, CapabilitySidecarsConfig, WebSearchMode } from "../src/capabilities/sidecars-store.js";
import { DEFAULT_SANITIZER_FLAGS } from "../src/index.js";
import type { GenAIRequestBody, ResolvedExecutionPlan, TopologyContext, UpstreamProfile } from "../src/types.js";

const messages = [{role:"user", content:"Open a file"}];
const functionTool = {type:"function",function:{name:"get_files"}};
const search = {type:"web_search"};
const anthropicSearch = {type:"web_search_20250305",name:"web_search"};
const contents = [{role:"user",parts:[{text:"Open a file"}]}];
const provider = (id:string, protocol:UpstreamProfile["protocol"]):UpstreamProfile => ({
  id, name:id, protocol, apiKey:id, enabled:true, baseUrl:"http://127.0.0.1:1",
  sanitizer:{...DEFAULT_SANITIZER_FLAGS}, defaultModel:id,
});
async function resolve(body:GenAIRequestBody, protocol:UpstreamProfile["protocol"], mode:WebSearchMode="gemini", preflight=false) {
  const main = provider("main",protocol);
  const other = provider("other","google-native");
  const config:CapabilitySidecarsConfig = {
    version:1, image:{mode:"off"}, search:{mode,geminiUpstreamId:"other",geminiModel:"secondary",searxngUrl:"http://127.0.0.1:1"},
  };
  const ctx:TopologyContext = {
    slotId:"main", requestId:"unit", body, signal:new AbortController().signal, isStream:false, audits:[],
  };
  const plan:ResolvedExecutionPlan = {
    transformedBody:body, targets:[{upstream:main,model:"main"},{upstream:other,model:"backup",backup:true}],
  };
  const state = {get:()=>config,getEffectiveStatus:()=>({search:{activeTier:mode}}),
    getResolvedKeys:()=>{throw Error("unexpected external search");}};
  const policy = await applySearchPolicy(ctx,plan,config,state as unknown as CapabilitySidecarStore,
    ()=>[main,other],false,false,preflight);
  return {policy,plan,audits:ctx.audits};
}

describe("server search intent", () => {
  it.each([
    ["chat forced function",openaiToGenAI({model:"main",messages,web_search_options:{},
      tools:[functionTool],tool_choice:functionTool}).body, "disabled"],
    ["chat auto",openaiToGenAI({model:"main",messages,web_search_options:{},tool_choice:"auto"}).body,"available"],
    ["chat plus function",openaiToGenAI({model:"main",messages,web_search_options:{},tools:[functionTool]}).body,"available"],
    ["responses auto",openaiResponsesToGenAI({model:"main",input:"Question",tools:[search],tool_choice:"auto"}).body,"available"],
    ["responses hosted tools",openaiResponsesToGenAI({model:"main",input:"Question",tools:[search,{type:"file_search"}]}).body,"available"],
    ["responses other hosted choice",openaiResponsesToGenAI({model:"main",input:"Question",tools:[search,{type:"file_search"}],
      tool_choice:{type:"file_search"}}).body,"disabled"],
    ["anthropic auto", anthropicToGenAI({model:"main",messages,tools:[anthropicSearch],tool_choice:{type:"auto"}}).body,"available"],
    ["google auto",{contents,tools:[{googleSearch:{}}],toolConfig:{functionCallingConfig:{mode:"AUTO"}}},"available"],
    ["google unknown mixed separate",{contents,tools:[{googleSearch:{}},{fileSearch:{}}]},"available"],
    ["google unknown mixed inline",{contents,tools:[{googleSearch:{},fileSearch:{}}]},"available"],
  ] as const)("does not delegate %s", async (_label, input, intent) => {
    const body = input as GenAIRequestBody;
    expect(searchIntent(body)).toBe(intent);
    const {plan,policy} = await resolve(body,"openai");
    expect(policy.delegated).toBeUndefined();
    expect(plan.targets[0]?.model).toBe("main");
  });
  it.each([null,false,[],true,"",0])("strips invalid Google declarations (%j) before selecting any service",async value => {
    const input = {contents,tools:[{googleSearch:value}]} as unknown as GenAIRequestBody;
    const {plan,policy} = await resolve(input,"google-native");
    expect(policy.delegated).toBeUndefined();
    expect(plan.transformedBody.tools).toBeUndefined();
  });

  it("honors the selected service even when the primary is Google and checks it without charging in preflight",async ()=>{
    const input = {contents,tools:[{googleSearch:{}}]};
    const {plan,policy} = await resolve(input,"google-native");
    expect(policy.delegated).toBe(true);
    expect(plan.targets.map(t=>t.model)).toEqual(["secondary"]);
    const preflight=await resolve(input,"google-native","searxng",true);
    expect(preflight.policy).toEqual({});
    expect(preflight.audits).toEqual([]);
    await expect(resolve(input,"google-native","searxng")).rejects.toThrow("unexpected external search");
    await expect(resolve({contents,tools:[{googleSearchRetrieval:{dynamicRetrievalConfig:{mode:"MODE_DYNAMIC"}}}]},
      "google-native","searxng",true)).rejects.toThrow("search restrictions");
  });

  const constrained = {type:"web_search",external_web_access:false,filters:{allowed_domains:["example.test"]}};
  it.each([
    anthropicToGenAI({model:"main",messages,tools:[{...anthropicSearch,max_uses:1,allowed_domains:["example.test"]}],
      tool_choice:{type:"tool",name:"web_search"}}).body,
    openaiResponsesToGenAI({model:"main",input:"Question",tools:[constrained],tool_choice:search}).body,
    openaiToGenAI({model:"main",messages,web_search_options:{user_location:{type:"approximate"}}}).body,
  ])("does not widen native restrictions across protocols",async input=>{
    for (const mode of ["auto","gemini","searxng"] as const) {
      await expect(resolve(input,"google-native",mode)).rejects.toThrow("search restrictions");
      await expect(resolve(input,"google-native",mode,true)).rejects.toThrow("search restrictions");
    }
  });

  it("removes a restricted optional declaration instead of handing it to Google",async ()=>{
    const input=openaiResponsesToGenAI({model:"main",input:"Question",tools:[constrained,{type:"function",name:"get_files"}]}).body;
    const {plan,policy,audits} = await resolve(input,"google-native","auto");
    expect(policy).toEqual({});
    expect(audits).toEqual([]);
    expect(plan.transformedBody.tools).toHaveLength(1);
    expect(plan.transformedBody.tools?.[0]?.functionDeclarations?.[0]?.name).toBe("get_files");
  });

  it.each([
    ["standing toolkit",{contents,tools:[{googleSearch:{}},{functionDeclarations:[{name:"send_message"},{name:"read_file"}]}]}],
    ["continuation",{contents:[{role:"user",parts:[{functionResponse:{name:"get_files",response:{files:[]}}}]}],tools:[{googleSearch:{}}]}],
  ] as const)("pins native %s to the main model and records where the tool was forwarded",async (_label,input)=>{
    const {plan,policy,audits} = await resolve(input as unknown as GenAIRequestBody,"google-native","auto");
    expect(policy.pinModel).toBe(true);
    expect(plan.targets.map(t=>t.model)).toEqual(["main"]);
    expect(plan.transformedBody.tools).toEqual(input.tools);
    expect(audits.map(a=>a.rule)).toEqual(["web_search_routed"]);
  });
  it.each([
    anthropicToGenAI({model:"main",messages,tools:[anthropicSearch,{name:"get_files"}],
      tool_choice:{type:"tool",name:"web_search"}}).body,
    openaiResponsesToGenAI({model:"main",input:"Question",tools:[search,{type:"file_search"}],tool_choice:search}).body,
  ])("retains explicit search selection among mixed tools",async input=>{
    const {plan,policy} = await resolve(input,"openai");
    expect(policy.delegated).toBe(true);
    expect(plan.targets.map(t=>t.model)).toEqual(["secondary"]);
  });
});
