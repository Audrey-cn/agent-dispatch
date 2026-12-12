// Real Dispatch worker and Mirage gateway. Only a private loopback fixture receives the synthetic input.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMirageServer, DEFAULT_SANITIZER_FLAGS } from "@agy-mirage/core";
import { DesktopDispatch, dispatchWorker } from "../apps/desktop/dist/dispatch.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const resources = resolve(process.argv[2] ?? join(root, "mirage/output/dispatch-build/dist"));
const worker = dispatchWorker(true, resources, root);
if (!process.argv[2]) worker.program = join(resources, "mirage-dispatch", worker.program.split(/[\\/]/).pop());
const dir = await mkdtemp(join(tmpdir(), "mirage-dispatch-test-"));
const mock = "mock-" + randomUUID();
const calls = [];
const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  calls.push({key:req.headers.authorization, body:JSON.parse(raw)});
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    model: "example-chat",
    choices: [{message:{role:"assistant",content:"合成摘要"},finish_reason:"stop"}],
    usage: {prompt_tokens:20,completion_tokens:12,total_tokens:32},
  }));
});
const gateway = createMirageServer({dataDir:join(dir,"data"), port:0, sandbox:true,
  configPath:join(dir,"config.json"),ccSwitchLiveStatePath:join(dir,"other.json")});
const profile = join(dir, "profile");
const open = () => new DesktopDispatch(worker, profile, dir, gateway);
let host = open();
try {
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  gateway.store.setUpstreams({version:1, upstreams:[{
    id:"p",name:"Fixture",protocol:"openai",networkMode:"direct",enabled:true,
    sanitizer:DEFAULT_SANITIZER_FLAGS, apiKey:mock, baseUrl:"http://127.0.0.1:" + upstream.address().port,
  }]});
  gateway.store.setRoutes({version:1,defaultSlotId:"worker",slots:[{
    slotId:"worker",displayName:"Worker",maxTokens:8192,maxOutputTokens:512,supportsImages:false,
    targets:[{upstreamId:"p",model:"example-chat"}],
  }]});
  await gateway.start();
  const status = await host.status();
  assert.ok(status.available && status.version, "missing native runtime");
  assert.equal(status.routes.length,1);
  assert.deepEqual(await host.list(),[]);
  assert.equal((await host.run({kind:"count",text:"甲\n\n乙",requestId:randomUUID()})).artifact,"2");
  const formatted = await host.run({kind:"json",text:'{"b":2,"a":1}',requestId:randomUUID()});
  assert.deepEqual(JSON.parse(formatted.artifact),{a:1,b:2});
  assert.equal(calls.length,0);
  const input = {kind:"summarize",text:"Synthetic input only",routeId:status.routes[0].id,requestId:randomUUID()};
  const receipt = await host.run({...input, endpoint:"https://invalid.example/", key:"untrusted"});
  assert.equal(receipt.state,"review");
  assert.equal(receipt.artifact,"合成摘要");
  assert.equal(receipt.inputTokens,20);
  assert.equal(receipt.outputTokens,12);
  assert.equal((await host.run(input)).id,receipt.id);
  assert.equal(calls.length,1);
  assert.equal(calls[0].key,"Bearer " + mock);
  assert.equal(calls[0].body.model,"example-chat");
  assert.ok(calls[0].body.messages[0].content.endsWith(input.text));
  assert.equal((await host.review(receipt.id,true)).state,"accepted");
  const stats = await host.stats("day");
  assert.equal(stats.total,3);
  assert.equal(stats.accepted,3);
  assert.equal(stats.summarize,1);
  await assert.rejects(host.stats("all"));
  host.close();
  host = open();
  assert.equal((await host.get(receipt.id)).state,"accepted");
  const list = await host.list();
  assert.equal(list.length,3);
  assert.ok(list.every(item=>item.artifact === undefined));
  for (const file of await readdir(profile, {recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue;
    const data = await readFile(join(file.parentPath,file.name),"utf8");
    assert.ok(!data.includes(mock) && !data.includes("mrd_") && !data.includes(input.routeId));
  }
  console.log("Dispatch",status.version,"passed: local count/JSON, single metered summary, review, restart, secret isolation");
} finally {
  host.close();
  await gateway.stop();
  upstream.closeAllConnections();
  upstream.close();
  await rm(dir,{recursive:true,force:true,maxRetries:5});
}
