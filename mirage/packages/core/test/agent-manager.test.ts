import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { AgentManager } from "../src/config/agent-manager.js";
import type { AgentAction, AgentId } from "../src/config/agent-api.js";
import { ClientKeyStore } from "../src/config/client-keys.js";
import * as files from "../src/config/agent-files.js";
import type { ModelSlot } from "../src/types.js";

const folders: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const p of folders.splice(0)) rmSync(p, { recursive: true, force: true });
});
const claude = ".claude/settings.json";
const codex = ".codex/config.toml";
const gemini = ".gemini/.env";
const model = "claude-sonnet-4-5";
const original = '{ "env": { "ANTHROPIC_API_KEY": "fake-original" }, "theme":"dark" }\r\n';

function setup() {
  const root = mkdtempSync(join(tmpdir(), "mirage-agent-"));
  folders.push(root);
  const home = join(root, "clients"), stateDir = join(root, "private"), dataDir = join(root, "gateway");
  const put = (rel: string, text: string) => {
    const path = join(home, rel);
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, text);
  };
  const read = (rel: string) => readFileSync(join(home, rel), "utf8");
  const slot: ModelSlot = {slotId: model, displayName:"A", targets:[{upstreamId:"local",model:"demo"}],
    supportsImages:false, maxTokens:32768,maxOutputTokens:8192};
  const routes: ModelSlot[] = [slot, {...slot, slotId: "other", effortVariants:[{effort:"high"}]}];
  let clock = 0;
  const options = {home, stateDir, dataDir, port:23456, slots:()=>routes, now:()=>clock};
  const mgr = new AgentManager(options);
  const keys = new ClientKeyStore(dataDir);
  const apply = (ids:AgentId[],action:AgentAction="takeover",name=model) =>
    mgr.apply(mgr.preview({ids,action,model:name}).id);
  const info = (id:AgentId) => mgr.list().find(row=>row.id===id)!;
  return {mgr,read,put,home,options,keys,stateDir,apply,routes,info,wait:()=>{clock+=121000;}};
}

it("previews only static paths, binds to exact files and applies once", () => {
  const {mgr,put,read,keys,home,wait} = setup();
  put(claude,original);
  const plan = mgr.preview({ids:["claude"],action:"takeover",model});
  expect(plan.items).toEqual([{id:"claude",files:[claude],ok:true}]);
  expect(JSON.stringify([plan,mgr.list()])).not.toContain(home);
  expect(JSON.stringify([plan,mgr.list()])).not.toContain("fake-original");
  expect(keys.list()).toHaveLength(0);
  expect(read(claude)).toBe(original);
  plan.request.ids.push("codex");
  plan.request.model = "other";
  put(claude,"{}");
  expect(mgr.apply(plan.id)).toMatchObject([{ok:false,issue:"changed"}]);
  expect(() => mgr.apply(plan.id)).toThrow(/expired/);
  expect(read(claude)).toBe("{}");
  const second = mgr.preview({ids:["claude"],action:"takeover",model});
  wait();
  expect(mgr.apply(second.id)[0]?.issue).toBe("expired");
  expect(keys.list()).toEqual([]);
});

it("separates model discovery from verified inference, keeps the first snapshot across rekeys", () => {
  const {mgr,put,read,home,keys,stateDir,apply,info,options} = setup();
  put(claude,original);
  chmodSync(join(home,claude),0o640);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const token = read(claude).match(/mrg_[\w-]+/)![0];
  const key = keys.authenticate(token)!;
  expect(key.slotIds).toEqual([model]);
  expect(JSON.stringify(mgr.list())).not.toContain(token);
  const state = join(stateDir,"claude.json");
  expect(mgr.backupPath("claude")).toBe(state);
  expect(mgr.backupPath("../unknown")).toBeUndefined();
  expect(readFileSync(state,"utf8")).not.toContain(token);
  if (process.platform !== "win32") {
    expect(statSync(state).mode & 0o777).toBe(0o600);
    expect(statSync(join(home,claude)).mode & 0o777).toBe(0o600);
  }
  keys.note(key.id);
  keys.note(key.id,403,model);
  expect(info("claude").verified).toBe(false);
  keys.note(key.id,200,model);
  expect(info("claude").verified).toBe(true);
  expect(new AgentManager({...options,port:12345}).list().find(r=>r.id==="claude")?.issue).toBe("unavailable");
  keys.revoke(key.id);
  expect(info("claude").issue).toBe("revoked");
  expect(apply(["claude"],"takeover","other@effort-high")[0]?.ok).toBe(true);
  expect(keys.list()[0]?.slotIds).toEqual(["other"]);
  expect(info("claude").verified).toBe(false);
  const second = keys.list()[0]!;
  expect(apply(["claude"])[0]?.ok).toBe(true);
  expect(keys.active(second.id)).toBe(false);
  expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
  expect(keys.list()).toEqual([]);
  expect(read(claude)).toBe(original);
  expect(existsSync(state)).toBe(false);
  expect(mgr.backupPath("claude")).toBeUndefined();
  if (process.platform !== "win32") expect(statSync(join(home,claude)).mode & 0o777).toBe(0o640);
});

it("blocks stale route plans, unlisted paths, duplicate IDs, missing clients and broken templates", () => {
  const {mgr,put,apply,keys,routes} = setup();
  put(codex,"model='first'\n");
  const plan = mgr.preview({ids:["codex"],action:"takeover",model});
  routes[0]!.targets[0]!.model = "changed";
  expect(mgr.apply(plan.id)[0]?.issue).toBe("changed");
  expect(() => apply(["../../other" as AgentId])).toThrow();
  expect(() => apply(["antigravity"])).toThrow();
  expect(() => apply(["codex","codex"])).toThrow();
  expect(() => apply(["codex","claude"],"forget")).toThrow();
  expect(() => apply(["claude"],"launch" as AgentAction)).toThrow();
  expect(apply(["gemini"])[0]?.issue).toBe("missing");
  expect(apply(["codex"],"takeover","absent")[0]?.issue).toBe("unavailable");
  put(claude,'{"private":"fake-broken"');
  const result = apply(["claude"]);
  expect(result[0]?.issue).toBe("invalid");
  expect(JSON.stringify(result)).not.toContain("fake-broken");
  expect(keys.list()).toEqual([]);
});

it("keeps independent batch outcomes, add mode, and no-clobber release", () => {
  const {mgr,put,read,apply,info,keys} = setup();
  put(codex,"model='previous'\n");
  put(claude,original);
  const plan=mgr.preview({ids:["claude","codex"],action:"takeover",model});
  put(codex,"model='edit'\n");
  expect(mgr.apply(plan.id)).toMatchObject([{ok:true},{ok:false,issue:"changed"}]);
  expect(read(codex)).toBe("model='edit'\n");
  expect(apply(["codex"],"add")[0]?.ok).toBe(true);
  expect(info("codex").state).toBe("added");
  expect(read(codex)).toContain("model='edit'");
  expect(apply(["codex"])[0]?.ok).toBe(true);
  expect(info("codex").state).toBe("managed");
  put(claude,'{"new":"from client"}');
  expect(info("claude").actions).toEqual(["forget"]);
  expect(apply(["claude","codex"],"restore")).toMatchObject([{ok:false},{ok:true}]);
  expect(keys.list()).toHaveLength(1);
  expect(read(codex)).toBe("model='edit'\n");
  expect(apply(["claude"],"forget")[0]?.ok).toBe(true);
  expect(read(claude)).toBe('{"new":"from client"}');
  expect(keys.list()).toEqual([]);
});

it("restores a multi-file client after an interrupted publish, including new files", () => {
  const {put,read,mgr,apply,options,stateDir,home,keys} = setup();
  put(gemini,"# existing\n");
  expect(apply(["gemini"])[0]?.ok).toBe(true);
  const path=join(stateDir,"gemini.json");
  const j=JSON.parse(readFileSync(path,"utf8"));
  j.pending=Object.fromEntries(Object.keys(j.original).map(name=>[name,files.digest(j.original[name])]));
  writeFileSync(path,JSON.stringify(j));
  rmSync(join(home,".gemini/settings.json"));
  const reopened = new AgentManager(options);
  expect(reopened.list().find(r=>r.id==="gemini")).toMatchObject({issue:"interrupted",actions:["restore"]});
  expect(reopened.apply(reopened.preview({ids:["gemini"], action:"restore"}).id)[0]?.ok).toBe(true);
  expect(read(gemini)).toBe("# existing\n");
  expect(keys.list()).toEqual([]);
  expect(mgr.list().find(r=>r.id==="gemini")?.state).toBe("off");
});

it("rolls back the first file and revokes the new key when writing the second fails", () => {
  const {put,read,home,apply,keys,stateDir} = setup();
  put(gemini,"# initial\n");
  const originalWrite = files.writeImage;
  let calls = 0;
  vi.spyOn(files,"writeImage").mockImplementation((...args) => {
    if (++calls === 2) throw Error("fake disk failure");
    return originalWrite(...args);
  });
  expect(apply(["gemini"])).toMatchObject([{ok:false,issue:"failed"}]);
  expect(keys.list()).toEqual([]);
  expect(read(gemini)).toBe("# initial\n");
  expect(existsSync(join(home,".gemini/settings.json"))).toBe(false);
  expect(existsSync(join(stateDir,"gemini.json"))).toBe(false);
});

it.each([false, true])("rolls back a published file when its readback fails (rekey: %s)", rekey => {
  const {mgr,put,read,apply,keys,info} = setup();
  put(claude,original);
  if (rekey) expect(apply(["claude"])[0]?.ok).toBe(true);
  const before = read(claude);
  const grants = keys.list();
  const write = files.writeImage;
  vi.spyOn(files,"writeImage").mockImplementationOnce((...args) => {
    write(...args);
    throw Error("simulated readback failure after publishing");
  });
  expect(apply(["claude"])).toMatchObject([{ok:false,issue:"failed"}]);
  expect(read(claude)).toBe(before);
  expect(keys.list()).toEqual(grants);
  expect(info("claude").state).toBe(rekey ? "managed" : "off");
  if (rekey) {
    expect(mgr.backupPath("claude")).toBeDefined();
    expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
    expect(read(claude)).toBe(original);
  } else expect(mgr.backupPath("claude")).toBeUndefined();
});

it("retains the recovery journal when a third-party edit races post-publication verification", () => {
  const {mgr,put,read,apply,keys,info,options} = setup();
  put(claude,original);
  let published = "";
  const write = files.writeImage;
  vi.spyOn(files,"writeImage").mockImplementationOnce((...args) => {
    write(...args);
    published = read(claude);
    put(claude,'{"external":true}');
    throw Error("changed");
  });
  expect(apply(["claude"])).toMatchObject([{ok:false,issue:"interrupted"}]);
  expect(read(claude)).toBe('{"external":true}');
  expect(keys.list()).toEqual([]);
  expect(info("claude")).toMatchObject({issue:"changed",actions:["forget"]});
  expect(JSON.parse(readFileSync(mgr.backupPath("claude")!,"utf8")).original[claude].text).toBe(original);
  // Only a known image permits automatic recovery, including after restart.
  put(claude,published);
  const reopened = new AgentManager(options);
  expect(reopened.apply(reopened.preview({ids:["claude"],action:"restore"}).id)[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
});

it("recovers a newly published file after read access is lost through the rollback attempt", () => {
  const {mgr,put,read,apply,keys,info,options} = setup();
  put(claude,original);
  const write = files.writeImage;
  vi.spyOn(files,"writeImage").mockImplementationOnce((...args) => {
    write(...args);
    vi.spyOn(files,"readImage").mockImplementationOnce(() => { throw Error("permission"); });
    throw Error("permission");
  });
  expect(apply(["claude"])).toMatchObject([{ok:false,issue:"interrupted"}]);
  expect(keys.list()).toEqual([]);
  expect(mgr.backupPath("claude")).toBeDefined();
  expect(info("claude")).toMatchObject({state:"conflict",issue:"interrupted",actions:["restore"]});
  const reopened = new AgentManager(options);
  expect(reopened.apply(reopened.preview({ids:["claude"],action:"restore"}).id)[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
  expect(mgr.backupPath("claude")).toBeUndefined();
});

it("keeps a valid backup discoverable while the client file is busy or unsafe", () => {
  const {mgr,put,read,apply,info,home} = setup();
  const path = ".zcode/v2/provider_config.json";
  put(path,"{}");
  expect(apply(["zcode"],"add")[0]?.ok).toBe(true);
  const managed = read(path);
  const backup = mgr.backupPath("zcode");
  const {keyId} = info("zcode");
  expect(backup).toBeDefined();
  expect(keyId).toBeDefined();
  const lock = join(home,path + ".lock");
  mkdirSync(lock);
  expect(info("zcode")).toMatchObject({keyId,issue:"busy",actions:[]});
  expect(mgr.backupPath("zcode")).toBe(backup);
  rmSync(lock,{recursive:true});
  put(path,"\0invalid");
  expect(info("zcode")).toMatchObject({keyId,issue:"invalid",actions:[]});
  expect(mgr.backupPath("zcode")).toBe(backup);
  expect(apply(["zcode"],"restore")[0]?.ok).toBe(false);
  expect(read(path)).toBe("\0invalid");
  put(path,managed);
  expect(apply(["zcode"],"restore")[0]?.ok).toBe(true);
  expect(read(path)).toBe("{}");
});

it.skipIf(process.platform === "win32")("rejects linked files, directory aliases and binary input", () => {
  const {put,home,apply,read,keys} = setup();
  put("other/settings.json",original);
  symlinkSync(join(home,"other"),join(home,".claude"));
  expect(apply(["claude"])[0]?.issue).toBe("unsafe");
  mkdirSync(join(home,".codex"));
  linkSync(join(home,"other/settings.json"),join(home,codex));
  expect(apply(["codex"])[0]?.issue).toBe("unsafe");
  put(gemini,"\0not-env");
  expect(apply(["gemini"])[0]?.issue).toBe("invalid");
  expect(read("other/settings.json")).toBe(original);
  expect(keys.list()).toEqual([]);
});

it("can connect the original eight default profiles, then restore them after restart", () => {
  const {options,keys,home} = setup();
  const installed = { ...options, installed: () => true };
  const desk = new AgentManager(installed);
  const inventory = desk.list();
  expect(new Set(inventory.map(a=>a.id)).size).toBe(21);
  expect(inventory.filter(a=>a.actions.includes("takeover"))).toHaveLength(13);
  expect(inventory.filter(a=>a.state==="assisted").map(a=>a.id).sort()).toEqual(["qoder","qoder-cn"]);
  const ids = inventory.filter(a=>["claude","codex","gemini","opencode","pi","hermes","grokbuild","claude-desktop"].includes(a.id)).map(a=>a.id);
  expect(new Set(ids).size).toBe(8);
  const plan = desk.preview({ids,action:"takeover",model});
  expect(plan.items.filter(item=>!item.ok)).toEqual([]);
  expect(desk.apply(plan.id).every(item=>item.ok)).toBe(true);
  const clients = new AgentManager(installed);
  const active = clients.list().filter(a => ids.includes(a.id));
  expect(active.every(a=>a.state==="managed" && a.model===model && !a.verified)).toBe(true);
  expect(new Set(active.map(a=>a.keyId)).size).toBe(8);
  expect(keys.list()).toHaveLength(8);
  for (const agent of active) {
    const tokens = agent.files.flatMap(file=>readFileSync(join(home,file),"utf8").match(/mrg_[A-Za-z0-9_-]+/g)??[]);
    expect(tokens).toHaveLength(1);
    expect(keys.authenticate(tokens[0])).toMatchObject({id:agent.keyId,slotIds:[model]});
  }
  expect(clients.apply(clients.preview({ids,action:"restore"}).id).every(item=>item.ok)).toBe(true);
  expect(keys.list()).toEqual([]);
  for (const agent of active) for (const path of agent.files) expect(existsSync(join(home,path))).toBe(false);
});
