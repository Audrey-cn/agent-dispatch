import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { standardAdapters } from "../src/config/agent-standard.js";
import { extraAdapters } from "../src/config/agent-extra.js";
import { toolAdapters } from "../src/config/agent-tools.js";
import { desktopAdapters } from "../src/config/agent-desktops.js";
import { ClientKeyStore } from "../src/config/client-keys.js";
import { createMirageServer, DEFAULT_SANITIZER_FLAGS, type ModelSlot } from "../src/index.js";

const adapters = [...standardAdapters, ...extraAdapters, ...toolAdapters, ...desktopAdapters];
const model = "claude-sonnet-4-5";
const limits = {maxTokens: 65536, maxOutputTokens: 4096};
const messages = [{role: "user", content: "test"}];
const parameters = { type:"object", properties:{ items:{ type:"array", maxItems:"12", items:{type:"string"} } } };
const tool = {name:"check", description:"check", parameters};
const genai = {
  contents:[{role:"user", parts:[{text:"test"}]}], generationConfig:{maxOutputTokens:2048},
  tools:[{functionDeclarations:[tool]}],
};
function request(id: string) {
  switch (id) {
    case "antigravity": case "gemini":
      return {path:"/v1beta/models/"+model+":generateContent", body:genai};
    case "claude": case "claude-desktop":
      return {path:"/v1/messages", body:{model, messages, max_tokens:2048,
        tools:[{name:tool.name, description:tool.description, input_schema:parameters}]}};
    case "codex":
      return {path:"/v1/responses", body:{model, input:"test", max_output_tokens:2048, tools:[{type:"function",...tool}]}};
    default:
      return {path:"/v1/chat/completions", body:{model, messages, max_tokens:2048, tools:[{type:"function",function:tool}]}};
  }
}

// Check the endpoints written by each adapter with real HTTP. This exercises
// the gateway, independently of whether a third-party app selects this entry.
it("routes each writable adapter and the Antigravity bridge through the same repair and authorization chain", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "mirage-forwarding-"));
  const configPath = join(dataDir,"isolated.json");
  const seen: unknown[] = [];
  let activeId = "";
  let onRequest: (()=>void) | undefined;
  const upstream = createServer(async (req,res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    onRequest?.();
    seen.push({url:req.url, auth:req.headers.authorization, body:JSON.parse(raw)});
    res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify({
      choices:[{message:{role:"assistant",content:"fixture"}, finish_reason:"stop"}],
    }));
  });
  const gateway = createMirageServer({port:0, dataDir, configPath, sandbox:true, maxTransientRetries:0,
    ccSwitchLiveStatePath:join(dataDir,"cc.json")});
  try {
    upstream.listen(0,"127.0.0.1");
    await once(upstream,"listening");
    const address = upstream.address();
    if (!address || typeof address === "string") throw Error("No local port");
    const slots: ModelSlot[] = [model, "private"].map(slotId => ({
      slotId, displayName:slotId, ...limits, supportsImages:false, targets:[{upstreamId:"fixture",model:"resolved"}],
    }));
    gateway.store.setRoutes({version:1,slots,defaultSlotId:model});
    gateway.store.setUpstreams({version:1,upstreams:[{
      id:"fixture",name:"fixture",enabled:true,protocol:"openai", networkMode:"direct",
      baseUrl:"http://127.0.0.1:"+address.port, apiKey:"upstream-only",
      sanitizer:{...DEFAULT_SANITIZER_FLAGS,maxOutputTokensCap:512},
    }]});
    await gateway.start();
    const root = "http://127.0.0.1:"+gateway.port;
    const keys = new ClientKeyStore(dataDir);
    const post = (url:string, headers:Record<string,string>, body:object) => fetch(url,{
      method:"POST", headers:{"content-type":"application/json", ...headers},body:JSON.stringify(body),
    });
    async function send(id:string, url:string, headers:Record<string,string>) {
      const count = seen.length;
      const {path,body} = request(id);
      expect(url,id).toBe(root+path);
      let during = false;
      onRequest = () => { during = gateway.clientBusy(activeId); };
      const res = await post(url,headers,body);
      expect(during,id).toBe(true);
      expect(gateway.clientBusy(activeId),id).toBe(false);
      expect(await res.text(),id).toContain("fixture");
      expect(res.status,id).toBe(200);
      expect(seen,id).toHaveLength(count+1);
      expect(seen[count],id).toMatchObject({
        url:"/v1/chat/completions",auth:"Bearer upstream-only",
        body:{model:"resolved",max_tokens:512,tools:[{function:{parameters:{properties:{items:{maxItems:12}}}}}]},
      });
    }
    expect(adapters.filter(a => !a.edit).map(a=>a.id).sort()).toEqual(["qoder","qoder-cn"]);
    for (const adapter of adapters) {
      if (!adapter.edit) continue;
      const {id} = adapter;
      const {key,client} = keys.create({name:id,slotIds:[model]},slots);
      const output = adapter.edit({action:adapter.addOnly?"add":"takeover", files:{}, model, key, root,...limits});
      const raw = Object.values(output).join("\n");
      expect(raw,id).toContain(key);
      expect(raw,id).toContain(model);
      const base = raw.match(/http:\/\/127\.0\.0\.1:\d+(?:\/v1(?:\/chat\/completions)?)?/)?.[0];
      expect(base,id).toBeDefined();
      const suffix = request(id).path.slice(base!.length-root.length);
      const headers: Record<string,string> = id === "gemini" ? {"x-goog-api-key":key} : {Authorization:"Bearer "+key};
      if (id === "codex") {
        expect((await fetch(root+"/v1/models",{headers})).status).toBe(200);
        const count = await post(root+"/v1/responses/input_tokens",headers,{model,input:"test"});
        expect(await count.json()).toMatchObject({object:"response.input_tokens",input_tokens:expect.any(Number)});
        for (const path of ["/v1/responses/input_tokens","/v1/responses"]) {
          expect((await post(root+path,headers,{model:"private",input:"denied"})).status).toBe(403);
        }
        expect(keys.list().find(k=>k.id===client.id)?.lastSuccessAt).toBeUndefined();
      }
      activeId = client.id;
      await send(id,base+suffix,headers);
      expect(keys.list().find(k=>k.id===client.id)?.lastSuccessAt,id).toBeTruthy();
      keys.revoke(client.id);
      expect((await post(root+request(id).path,headers,request(id).body)).status,id).toBe(401);
    }
    gateway.takeover.takeover(gateway.store.getRoutes(),gateway.bridgeToken);
    const {gateway:bridge} = JSON.parse(readFileSync(configPath,"utf8"));
    activeId = "antigravity";
    await send("antigravity",bridge.url+request("antigravity").path,bridge.customHeaders);
    expect(seen).toHaveLength(adapters.filter(a=>a.edit).length+1);
  } finally {
    await gateway.stop();
    upstream.closeAllConnections();
    upstream.close();
    rmSync(dataDir,{recursive:true,force:true});
  }
}, 30000);
