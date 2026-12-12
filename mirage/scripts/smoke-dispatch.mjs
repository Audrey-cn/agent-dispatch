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

// node --import tsx scripts/smoke-dispatch.mjs --dev exercises source without replacing packaged output.
const dev = process.argv[2] === "--dev";
const { DesktopDispatch, dispatchWorker } = dev
  ? await import("../apps/desktop/src/dispatch.ts") : await import("../apps/desktop/dist/dispatch.js");

const root = fileURLToPath(new URL("../../", import.meta.url));
const resources = resolve(process.argv[2] ?? join(root, "mirage/output/dispatch-build/dist"));
const worker = dispatchWorker(!dev, resources, root);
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
    model: calls.at(-1).body.model,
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
  const routes = ["worker", "direct", "critic"];
  gateway.store.setRoutes({version:1,defaultSlotId:"worker",slots:routes.map(slotId => ({
    slotId,displayName:slotId,maxTokens:8192,maxOutputTokens:512,supportsImages:false,
    targets:[{upstreamId:"p",model:"example-" + slotId}],
  }))});
  await gateway.start();
  const status = await host.status();
  assert.ok(status.available && status.version, "missing native runtime");
  assert.equal(status.routes.length,3);
  assert.deepEqual(await host.list(),[]);
  const changes = [];
  const unsubscribe = host.onChange((...args) => changes.push(args));
  assert.equal((await host.run({kind:"count",text:"甲\n\n乙",requestId:randomUUID()})).artifact,"2");
  const formatted = await host.run({kind:"json",text:'{"b":2,"a":1}',requestId:randomUUID()});
  assert.deepEqual(JSON.parse(formatted.artifact),{a:1,b:2});
  assert.equal(calls.length,0);
  const input = {kind:"summarize",text:"Synthetic input only",routeId:status.routes[0].id,requestId:randomUUID()};
  const jobs = ["summarize", "prompt", "review"].map((kind, index) => ({
    ...input, kind, requestId:index ? randomUUID() : input.requestId, routeId:status.routes[index].id,
    endpoint:"https://invalid.example/", key:"untrusted", slot:"spoofed", provider:"spoofed",
  }));
  const receipts = await Promise.all(jobs.map(job => host.run(job)));
  assert.deepEqual(changes,[[],[],[],[],[]]);
  unsubscribe();
  const [receipt] = receipts;
  for (const [index, row] of receipts.entries()) {
    const detail = await host.get(row.id);
    assert.equal(detail.slot, routes[index]);
    assert.equal(detail.provider, "Fixture");
    assert.equal(detail.model, "example-" + routes[index]);
    assert.equal(detail.input, input.text);
    assert.match(detail.artifactSha256,/^[a-f0-9]{64}$/);
    assert.equal(detail.events.at(-1).state, "review");
    assert.ok(detail.events.every(e => Number.isSafeInteger(e.at)));
  }
  assert.equal(receipt.state,"review");
  assert.equal(receipt.artifact,"合成摘要");
  assert.equal(receipt.inputTokens,20);
  assert.equal(receipt.outputTokens,12);
  assert.equal((await host.run(input)).id,receipt.id);
  assert.equal(calls.length,3);
  assert.deepEqual(calls.map(c=>c.body.model).sort(), routes.map(r=>"example-"+r).sort());
  assert.ok(calls.every(c => c.key === "Bearer " + mock && c.body.messages[0].content.endsWith(input.text)));
  assert.equal(calls.find(c => c.body.model === "example-direct").body.messages[0].content, input.text);
  assert.notEqual(calls.find(c => c.body.model === "example-critic").body.messages[0].content, input.text);
  const queue = await host.page("review",0);
  assert.equal(queue.total,3);
  assert.deepEqual(await host.page("review",20,queue.items[1].id), {...queue,offset:0});
  assert.deepEqual(await host.page("review",0,"0".repeat(32)), {items:[],total:3,offset:null});
  const overview = await host.overview();
  assert.equal(overview.routeCount, 3);
  assert.equal(overview.waiting, 3);
  assert.equal(overview.today.total, 5);
  assert.equal(overview.tasks.length, 4);
  assert.ok(overview.tasks.every(row => !("input" in row) && !("artifact" in row)));
  assert.ok(queue.items.every(t => !("input" in t) && !("artifact" in t) && !("events" in t)));
  assert.deepEqual(await host.page("review",20), {items:[],total:3});
  await assert.rejects(host.cancel(receipt.id));
  await assert.rejects(host.review(receipt.id,true,"0".repeat(64)));
  for (const row of receipts) {
    const {artifactSha256} = await host.get(row.id);
    assert.equal((await host.review(row.id,true,artifactSha256)).state,"accepted");
  }
  assert.equal(changes.length,5);
  const stats = await host.stats("day");
  assert.equal(stats.total,5);
  assert.equal(stats.accepted,5);
  assert.equal(stats.summarize,1);
  assert.equal(stats.prompt,1);
  assert.equal(stats.reviewText,1);
  assert.equal(stats.review,0);
  await assert.rejects(host.stats("all"));
  await assert.rejects(host.quality("all"));
  const quality = await host.quality("month");
  assert.equal(quality.length, 3);
  assert.ok(quality.every(q => q.accepted === 1 && q.executor === "api" && status.routes.some(r=>r.id === q.routeId)));
  assert.ok(!JSON.stringify(quality).includes("routeKey"));
  assert.ok(!JSON.stringify(quality).includes(input.text));
  host.close();
  host = open();
  assert.equal((await host.get(receipt.id)).state,"accepted");
  const list = await host.list();
  assert.equal(list.length,5);
  assert.ok(list.every(item=>item.artifact === undefined));
  assert.deepEqual(await host.quality("month"), quality);
  // Opt-in only. The native binary receives an isolated home and an in-process loopback server.
  if (process.env.MIRAGE_SMOKE_CLAUDE === "1") {
    assert.equal(status.claudeAvailable, true, "No compatible native Claude Code installation");
    const cli = {...input, kind:"prompt", executor:"claude", requestId:randomUUID()};
    const result = await host.run(cli);
    assert.equal(result.executor, "claude");
    assert.equal(result.state, "review", result.reason);
    assert.equal(result.artifact, "合成摘要");
    assert.equal(result.inputTokens,20);
    assert.equal(result.outputTokens,12);
    assert.equal((await host.run(cli)).id,result.id);
    assert.equal(calls.length,4);
    assert.equal(calls[3].body.messages.length,1);
    assert.equal(calls[3].body.messages[0].content,cli.text);
    assert.equal(calls[3].body.tools,undefined);
    await host.review(result.id,false,result.artifactSha256);
    const reports = await host.quality("month");
    assert.equal(reports.find(q=>q.executor === "claude")?.rejected,1);
    assert.equal(reports.length,4);
    console.log("Native Claude Code passed isolated, metered single-turn review and duplicate protection");
  }
  for (const file of await readdir(profile, {recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue;
    const data = await readFile(join(file.parentPath,file.name),"utf8");
    assert.ok(!data.includes(mock) && !data.includes("mrd_") && !jobs.some(j => data.includes(j.routeId)));
  }
  console.log("Dispatch",status.version,"passed local count/JSON, parallel routes, paging, digest-bound review, restart and secret isolation");
} finally {
  host.close();
  await gateway.stop();
  upstream.closeAllConnections();
  upstream.close();
  await rm(dir,{recursive:true,force:true,maxRetries:5});
}
