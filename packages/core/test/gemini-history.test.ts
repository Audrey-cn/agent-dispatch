import { afterEach, expect, it, vi } from "vitest";
import { executeGoogleNative } from "../src/adapters/google-native.js";
import {
  createOpenAISseTranslator, genAIFrameToOpenAIChat, genAIFrameToOpenAIResponses,
  openaiResponsesToGenAI, openaiToGenAI,
} from "../src/adapters/inbound.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIContent, type GenAIRequestBody, type SanitizerAuditEvent } from "../src/types.js";

const call = {functionCall:{name:"lookup",args:{},id:"a"}};
const signed = {...call,thoughtSignature:"opaque-original"};
const user: GenAIContent = {role:"user",parts:[{text:"Run a test"}]};
const result: GenAIContent = {role:"user",parts:[{functionResponse:{name:"lookup",response:{ok:true},parts:[{text:"ZINC17"}]}}]};
const frame = {candidates:[{index:0,content:{role:"model" as const,parts:[signed]}}]};
afterEach(()=>vi.unstubAllGlobals());

async function replay(contents: GenAIContent[], model = "gemini-4-neon") {
  const sent:GenAIRequestBody[]=[];
  const audits:SanitizerAuditEvent[]=[];
  vi.stubGlobal("fetch",vi.fn(async (_url:URL,init:RequestInit)=>{
    sent.push(JSON.parse(String(init.body)));
    return Response.json({});
  }));
  const before = structuredClone(contents);
  await executeGoogleNative({ model, body:{contents}, audits, upstream:{
    id:"fixture",name:"Fixture",protocol:"google-native",baseUrl:"https://example.invalid",
    enabled:true,apiKey:"",sanitizer:{...DEFAULT_SANITIZER_FLAGS},
  },options:{},isStream:false,signal:new AbortController().signal,onFirstChunk(){},async writeSse(){} });
  expect(contents).toEqual(before);
  expect(sent).toHaveLength(1);
  return {turns:sent[0]!.contents!,audits};
}
it("repairs unsigned imported steps only once per parallel group in the current turn", async()=>{
  const step:GenAIContent={role:"model",parts:[call,{...call,functionCall:{...call.functionCall,id:"b"}}]};
  const {turns,audits}=await replay([user,step,result,user,step,result,{role:"model",parts:[signed]},result]);
  expect(turns[1]).toEqual(step);
  expect(turns[4]!.parts[0]!.thoughtSignature).toBe("skip_thought_signature_validator");
  expect(turns[4]!.parts[1]).toEqual(step.parts[1]);
  expect(turns[5]!.parts[0]!.functionResponse).toEqual({name:"lookup",response:{ok:true,attachmentText:"ZINC17"}});
  expect(turns[6]!.parts[0]).toEqual(signed);
  expect(audits.filter(e=>e.rule==="google_unsigned_tool")).toHaveLength(1);
  expect(JSON.stringify(audits)).not.toContain("opaque-original");
});
it.each(["gemini-2.5-pro","other-model"])("does not rewrite %s",async model=>{
  const {turns}=await replay([user,{role:"model",parts:[call]},result],model);
  expect(turns[1]!.parts[0]).toEqual(call);
});
it("round trips opaque signatures through chat and Responses tool items including streaming chat",()=>{
  const msg=genAIFrameToOpenAIChat(frame,"slot").choices[0]!.message;
  expect(openaiToGenAI({model:"slot",messages:[msg]}).body.contents?.[0]?.parts[0]).toEqual(signed);
  const response=genAIFrameToOpenAIResponses(frame,"slot");
  expect(openaiResponsesToGenAI({model:"slot",input:response.output}).body.contents?.[0]?.parts[0]).toEqual(signed);
  const stream=createOpenAISseTranslator("slot");
  expect(stream.transform("data: "+JSON.stringify(frame)+"\n\n").join("")).toContain("opaque-original");
});

it.each([
  ["gemini-4-neon", "xhigh", "xhigh"],
  ["gemini-4-hydrogen", "max", "xhigh"],
  ["gemini-4-carbon", "xhigh", "high"],
  ["gemini-4-argon", "low", "low"],
  ["unknown", "high", undefined],
] as const)("forwards the client tier to %s without conflicting budget fields", async (model, effort, expected)=>{
  const sent:GenAIRequestBody[]=[];
  vi.stubGlobal("fetch", vi.fn(async (_url:URL,init:RequestInit)=>{
    sent.push(JSON.parse(String(init.body)));
    return Response.json({});
  }));
  const body = {contents:[user],generationConfig:{thinkingConfig:{includeThoughts:true,thinkingBudget:2000}}};
  const before = structuredClone(body);
  await executeGoogleNative({model,body,audits:[],upstream:{
    id:"fixture",name:"Fixture",protocol:"google-native",baseUrl:"https://example.invalid",
    enabled:true,apiKey:"",sanitizer:{...DEFAULT_SANITIZER_FLAGS},
  },options:{effort},isStream:false,signal:new AbortController().signal,onFirstChunk(){},async writeSse(){} });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.generationConfig?.thinkingConfig).toEqual(expected
    ? {includeThoughts:true,thinkingLevel:expected} : before.generationConfig.thinkingConfig);
  expect(body).toEqual(before);
});
