import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { standardAdapters } from "../src/config/agent-standard.js";
import { BridgeStore } from "../src/router/store.js";
import { watchAgentCatalogs } from "../../../apps/desktop/src/agent-sync.js";
import { AgentManager } from "../src/config/agent-manager.js";
import type { AgentAction, AgentId, AgentLaunchRequest } from "../src/config/agent-api.js";
import { ClientKeyStore } from "../src/config/client-keys.js";
import * as files from "../src/config/agent-files.js";
import * as atomic from "../src/config/atomic.js";
import type { ModelSlot } from "../src/types.js";

const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const p of folders.splice(0)) rmSync(p, { recursive: true, force: true });
});
const claude = ".claude/settings.json";
const codex = ".codex/config.toml";
const gemini = ".gemini/.env";
const model = "claude-sonnet-4-5";
const original = '{ "env": { "ANTHROPIC_API_KEY": "fake-original" }, "theme":"dark" }\r\n';

function setup() {
  const root = mkdtempSync(join(tmpdir(), "dispatch-agent-"));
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
  expect(key).toMatchObject({allSlots:true,slotIds:[model,"other"]});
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
  expect(keys.list()[0]?.slotIds).toEqual([model,"other"]);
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
  expect(() => apply(["claude"],"unknown" as AgentAction)).toThrow();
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
  expect(apply(["claude","codex"],"restore")).toMatchObject([{ok:false},{ok:true,restoreToAdded:true}]);
  expect(info("codex").state).toBe("added");
  expect(keys.list()).toHaveLength(2);
  expect(apply(["codex"],"restore")[0]?.ok).toBe(true);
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
  expect(new Set(inventory.map(a=>a.id)).size).toBe(23);
  expect(inventory.filter(a=>a.actions.includes("takeover"))).toHaveLength(15);
  expect(inventory.filter(a=>a.state==="assisted").map(a=>a.id).sort())
    .toEqual(["qoder","qoder-cn","qoder-desktop","qoder-desktop-cn"]);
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
    expect(new Set(tokens).size).toBe(1);
    expect(keys.authenticate(tokens[0])).toMatchObject({id:agent.keyId,allSlots:true,slotIds:[model,"other"]});
  }
  expect(clients.apply(clients.preview({ids,action:"restore"}).id).every(item=>item.ok)).toBe(true);
  expect(keys.list()).toEqual([]);
  for (const agent of active) for (const path of agent.files) expect(existsSync(join(home,path))).toBe(false);
});

it("retains independent Claude JSONC edits and first credentials across rekey, without publishing keys in the plan", () => {
  const {mgr,put,read,apply,info,routes,keys} = setup();
  put(claude, '\uFEFF{\r\n  // original comment\r\n  "env": { "ANTHROPIC_API_KEY": "fixture" },\r\n  "theme":"dark",\r\n}\r\n');
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const managed = read(claude);
  put(claude, managed.replace('"theme":"dark"', '"theme":"light", "editor":{"font":15}'));
  routes[0]!.maxTokens = 65536;
  expect(info("claude")).toMatchObject({state:"managed",preserveEdits:true,defaultCapable:true});
  const plan = mgr.preview({ids:["claude"],action:"restore"});
  expect(plan.items[0]).toMatchObject({ok:true,preserveEdits:true});
  expect(JSON.stringify(plan)).not.toMatch(/fixture|mrg_|"editor"/);
  put(claude,read(claude).replace('"font":15','"font":16'));
  expect(mgr.apply(plan.id)[0]?.issue).toBe("changed");
  expect(apply(["claude"],"takeover","other@effort-high")[0]?.ok).toBe(true);
  expect(readFileSync(mgr.backupPath("claude")!,"utf8")).not.toContain("mrg_");
  expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
  const restored = read(claude);
  expect(restored.startsWith("\uFEFF")).toBe(true);
  for (const snippet of ["// original comment",'"font":16','"theme":"light"','"fixture"']) expect(restored).toContain(snippet);
  expect(restored).not.toMatch(/mrg_|ANTHROPIC_BASE_URL/);
  expect(keys.list()).toEqual([]);
});

it("undoes Codex takeover to the previous added slot, then restores the first profile with new projects", () => {
  const {put,read,apply,info,mgr,options,keys} = setup();
  put(codex,"# preferred\nmodel='previous'\nmodel_provider = 'openai'\n");
  expect(apply(["codex"],"add","other@effort-high")[0]?.ok).toBe(true);
  const addedKey = keys.list()[0]!.id;
  expect(apply(["codex"])[0]?.ok).toBe(true);
  expect(keys.active(addedKey)).toBe(false);
  expect(apply(["codex"],"takeover",model)[0]?.ok).toBe(true);
  put(codex,read(codex)+'\n[projects."sandbox"]\ntrust_level = "trusted"\n');
  expect(info("codex")).toMatchObject({state:"managed",restoreToAdded:true,preserveEdits:true});
  const reopened = new AgentManager(options);
  const plan = reopened.preview({ids:["codex"],action:"restore"});
  expect(plan.items[0]).toMatchObject({ok:true,restoreToAdded:true,preserveEdits:true});
  expect(reopened.apply(plan.id)[0]?.ok).toBe(true);
  expect(info("codex")).toMatchObject({state:"added",model:"other@effort-high"});
  expect(info("codex").restoreToAdded).toBeUndefined();
  expect(keys.list()).toHaveLength(1);
  expect(keys.list()[0]!.slotIds).toEqual([model,"other"]);
  expect(read(codex)).toContain("[model_providers.dispatch]");
  expect(read(codex)).toContain("model='previous'");
  expect(mgr.backupPath("codex")).toBeDefined();
  expect(apply(["codex"],"restore")[0]?.ok).toBe(true);
  expect(read(codex)).toContain('trust_level = "trusted"');
  expect(read(codex)).toContain('# preferred');
  expect(read(codex)).not.toMatch(/mrg_|model_providers\.dispatch/);
  expect(keys.list()).toHaveLength(0);
});

it("allows full restore only for an explicit single upgraded profile, even after its original slot disappears", () => {
  const {put,read,apply,info,mgr,routes,keys} = setup();
  const raw = "model='old'\n";
  put(codex,raw);
  expect(apply(["codex"],"add","other@effort-high")[0]?.ok).toBe(true);
  const full = () => mgr.preview({ids:["codex"],action:"restore",fullRestore:true});
  expect(full().items[0]?.ok).toBe(false);
  expect(() => mgr.preview({ids:["codex","claude"],action:"restore",fullRestore:true})).toThrow("invalid");
  expect(() => mgr.preview({ids:["codex"],action:"takeover",model,fullRestore:true})).toThrow("invalid");
  expect(apply(["codex"])[0]?.ok).toBe(true);
  routes.pop();
  expect(info("codex").restoreToAdded).toBe(true);
  expect(apply(["codex"],"restore")[0]?.issue).toBe("unavailable");
  expect(keys.list()).toHaveLength(1);
  const plan = full();
  expect(plan.request.fullRestore).toBe(true);
  expect(plan.items[0]?.restoreToAdded).toBeUndefined();
  expect(mgr.apply(plan.id)[0]?.ok).toBe(true);
  expect(read(codex)).toBe(raw);
  expect(keys.list()).toEqual([]);
});

it("keeps newly written Gemini settings and unrelated .env assignments, including on a missing original file", () => {
  const {put,read,apply,info,keys} = setup();
  const settings = ".gemini/settings.json";
  put(gemini,'# existing\r\nGEMINI_API_KEY="fixture" # local\r\nOTHER=before\r\n');
  expect(apply(["gemini"])[0]?.ok).toBe(true);
  const config = JSON.parse(read(settings));
  config.ui = {theme:"night"};
  config.security.warn = true;
  put(settings,JSON.stringify(config));
  put(gemini,read(gemini).replace("OTHER=before","OTHER=after") + "EXTRA=true\r\n");
  expect(info("gemini").preserveEdits).toBe(true);
  expect(apply(["gemini"],"restore")[0]?.ok).toBe(true);
  expect(JSON.parse(read(settings))).toEqual({ui:{theme:"night"},security:{warn:true}});
  for (const text of ['GEMINI_API_KEY="fixture" # local',"OTHER=after","EXTRA=true"]) expect(read(gemini)).toContain(text);
  expect(read(gemini)).not.toMatch(/mrg_|GOOGLE_GEMINI_BASE_URL/);
  expect(keys.list()).toEqual([]);
});

it("does not drop comments from a separately edited OpenCode JSONC document", () => {
  const {put,read,apply,info} = setup();
  const config = ".config/opencode/opencode.jsonc";
  put(config,'{\n  // keep preferences\n  "theme": "dark",\n}\n');
  expect(apply(["opencode"],"add")[0]?.ok).toBe(true);
  put(config,read(config).replace('"dark"','"light"'));
  expect(info("opencode")).toMatchObject({state:"added",preserveEdits:true});
  expect(apply(["opencode"],"restore")[0]?.ok).toBe(true);
  expect(read(config)).toContain("// keep preferences");
  expect(read(config)).toContain('"light"');
  expect(read(config)).not.toMatch(/mrg_|providers/);
});

it.each([
  ["claude", claude, "{}", (text:string)=>text.replace('"ANTHROPIC_BASE_URL": "', '"ANTHROPIC_BASE_URL": "elsewhere-')],
  ["claude", claude, "{}", (text:string)=>text.replace("{", '{"extra":1,"extra":2,')],
  ["codex", codex, "model='old'\n", (text:string)=>text.replace('model_provider = "dispatch"', 'model_provider = "external"')],
  ["gemini", gemini, "# local\n", (text:string)=>text.replace("GEMINI_MODEL=", "GEMINI_MODEL=external-")],
] as const)("rejects conflicting or ambiguous edits for %s without replacing the live image", (id,name,raw,edit) => {
  const {put,read,apply,info,mgr,keys} = setup();
  put(name,raw);
  expect(apply([id])[0]?.ok).toBe(true);
  const edited = edit(read(name));
  expect(edited !== read(name)).toBe(true);
  put(name,edited);
  expect(info(id)).toMatchObject({state:"conflict",issue:"changed",actions:["forget"]});
  expect(apply([id],"restore")[0]?.ok).toBe(false);
  expect(read(name) === edited).toBe(true);
  expect(mgr.backupPath(id)).toBeDefined();
  expect(keys.list()).toHaveLength(1);
});

it("reads only the target grant and restores independently of corrupt key records", () => {
  const {put,apply,info,read,options,keys} = setup();
  put(claude,original);put(codex,"model='local'\n");
  expect(apply(["claude","codex"]).every(item => item.ok)).toBe(true);
  writeFileSync(join(options.dataDir,"client-keys",info("codex").keyId+".json"),"{");
  expect(info("claude")).toMatchObject({state:"managed",verified:false});
  expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
  expect(info("codex").actions).toEqual(["restore"]);
  expect(apply(["codex"],"restore")[0]?.ok).toBe(true);
  expect(keys.list()).toEqual([]);
});

it("rolls back the previous files if revoking a replaced grant fails", () => {
  const {put,apply,keys,info,read,mgr} = setup();
  put(claude,original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const managed = read(claude), before = keys.list(), journal = readFileSync(mgr.backupPath("claude")!);
  vi.spyOn(ClientKeyStore.prototype,"revoke").mockImplementationOnce(() => { throw Object.assign(Error("denied"),{code:"EACCES"}); });
  expect(apply(["claude"],"takeover","other@effort-high")[0]).toMatchObject({ok:false,issue:"permission"});
  expect(read(claude) === managed).toBe(true);
  expect(info("claude").state).toBe("managed");
  expect(keys.list()).toEqual(before);
  expect(readFileSync(mgr.backupPath("claude")!).equals(journal)).toBe(true);
});

it("continues safe rollback when a different file gets a concurrent edit", () => {
  const {put,apply,keys,info,read,mgr} = setup();
  const settings = ".gemini/settings.json";
  put(gemini,"# original\n");put(settings,original);
  expect(apply(["gemini"])[0]?.ok).toBe(true);
  const managed = read(settings), edited = read(gemini) + "# new setting\n";
  const write = files.writeImage;
  vi.spyOn(files,"writeImage").mockImplementationOnce((...args) => {
    write(...args);
    put(gemini,edited);
  });
  expect(apply(["gemini"],"restore")[0]).toMatchObject({ok:false,issue:"changed"});
  expect(read(settings) === managed).toBe(true);
  expect(read(gemini) === edited).toBe(true);
  expect(mgr.backupPath("gemini")).toBeDefined();
  expect(keys.list()).toHaveLength(1);
  expect(info("gemini")).toMatchObject({state:"managed",preserveEdits:true});
  expect(apply(["gemini"],"restore")[0]?.ok).toBe(true);
  expect(read(settings)).toBe(original);
  expect(read(gemini)).toContain("# new setting");
  expect(keys.list()).toHaveLength(0);
});

it("cleans up only newly created empty directories, preserving pre-existing and populated folders", () => {
  const {options,home,put,info} = setup();
  mkdirSync(join(home,".codex"),{recursive:true});
  const installed = new AgentManager({...options,installed:()=>true});
  const ids: AgentId[] = ["codex","pi","opencode","hermes"];
  const run = (action: AgentAction) => installed.apply(installed.preview({ids,action,model}).id);
  expect(run("takeover").every(item => item.ok)).toBe(true);
  put(".pi/agent/client-owned","keep");
  expect(run("restore").every(item => item.ok)).toBe(true);
  expect(existsSync(join(home,".codex"))).toBe(true);
  expect(existsSync(join(home,".pi/agent/client-owned"))).toBe(true);
  expect(info("opencode").detected).toBe(false);
  expect(info("hermes").detected).toBe(false);
});

it("requires the selected gateway origin as well as the credential in each adapter render", () => {
  const {mgr,put,read,apply,keys} = setup();
  put(claude,original);
  const adapter = standardAdapters.find(a => a.id === "claude")!;
  const edit = vi.spyOn(adapter as Required<Pick<typeof adapter,"edit">>,"edit");
  for (const url of ["https://example.invalid", "http://127.0.0.1:234560/v1", "http://127.0.0.1:23456.example.invalid"]) {
    edit.mockImplementationOnce(ctx => ({[claude]:JSON.stringify({url, token:ctx.key})}));
    expect(apply(["claude"])[0]).toMatchObject({ok:false,issue:"invalid"});
  }
  let renders = 0;
  edit.mockImplementation(ctx => ({[claude]:JSON.stringify({url: ++renders < 3 ? ctx.root : "outside", token:ctx.key})}));
  expect(apply(["claude"])[0]).toMatchObject({ok:false,issue:"invalid"});
  expect(renders).toBe(3);
  expect(mgr.backupPath("claude")).toBeUndefined();
  expect(keys.list()).toEqual([]);
  expect(read(claude)).toBe(original);
});

it("releases a separate defaults file on returning to an added provider", () => {
  const {put,read,apply,info,home} = setup();
  const settings = ".pi/agent/settings.json", models = ".pi/agent/models.json";
  put(settings,original);
  expect(apply(["pi"],"add")[0]?.ok).toBe(true);
  expect(apply(["pi"],"takeover","other@effort-high")[0]?.ok).toBe(true);
  expect(apply(["pi"],"restore")[0]?.restoreToAdded).toBe(true);
  expect(read(settings)).toBe(original);
  expect(info("pi").files).toEqual([models]);
  const edited = '{"defaultProvider":"elsewhere"}';
  put(settings,edited);
  expect(apply(["pi"],"restore")[0]?.ok).toBe(true);
  expect(read(settings)).toBe(edited);
  expect(existsSync(join(home,models))).toBe(false);
});

it("restores all writable clients, including both stages of every upgrade", () => {
  const {options,keys,home,routes,read} = setup();
  const installed = {...options,installed:()=>true};
  const mgr = new AgentManager(installed);
  const editable = mgr.list().filter(a => a.actions.length);
  expect(editable).toHaveLength(19);
  for (const a of editable) {
    const run = (action: AgentAction) => {
      const reopened = new AgentManager(installed);
      return reopened.apply(reopened.preview({ids:[a.id],action,model}).id)[0]!;
    };
    const canAdd = a.actions.includes("add");
    expect(a.defaultCapable).toBe(a.actions.includes("takeover"));
    expect(run(canAdd ? "add" : "takeover"),a.id).toMatchObject({ok:true});
    const first = keys.list()[0]!.id;
    routes.reverse();
    const label = "Refreshed · " + a.id;
    routes.find(slot => slot.slotId === model)!.displayName = label;
    if (a.id !== "codex") expect(mgr.syncCatalogs(a.id), a.id).toMatchObject([{ok:true}]);
    if (["claude", "opencode", "pi", "grokbuild", "openclaw", "mcode", "dsh", "omp",
      "copilot", "copilot-vscode", "workbuddy", "workbuddy-global", "codebuddy"].includes(a.id)) {
      const output = mgr.list().find(row => row.id === a.id)!.files.map(read).join("\n");
      expect(output, a.id).toContain(label);
      expect(output, a.id).toContain(model);
    }
    expect(keys.active(first)).toBe(true);
    expect(run(a.defaultCapable ? "takeover" : "add"),a.id).toMatchObject({ok:true});
    expect(keys.active(first)).toBe(false);
    if (canAdd && a.defaultCapable) {
      expect(run("restore"),a.id).toMatchObject({ok:true,restoreToAdded:true});
      expect(mgr.list().find(row => row.id === a.id)?.state).toBe("added");
    }
    expect(keys.list()).toHaveLength(1);
    expect(run("restore"),a.id).toMatchObject({ok:true});
    expect(keys.list()).toHaveLength(0);
    for (const name of a.files) expect(existsSync(join(home,name)),name).toBe(false);
  }
  expect(new AgentManager(options).list().filter(row => row.detected)).toEqual([]);
}, 30000);

it("offers a safe retry after restoring preferences when final credential revocation is denied", () => {
  const {put,read,apply,keys,options,info} = setup();
  put(claude,original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const live = JSON.parse(read(claude));
  live.theme = "night";
  put(claude,JSON.stringify(live));
  vi.spyOn(ClientKeyStore.prototype,"revoke").mockImplementationOnce(() => { throw Error("permission"); });
  expect(apply(["claude"],"restore")[0]).toMatchObject({ok:false,issue:"interrupted"});
  expect(JSON.parse(read(claude))).toEqual({ ...JSON.parse(original), theme:"night" });
  expect(keys.list()).toHaveLength(1);
  expect(info("claude")).toMatchObject({issue:"interrupted",actions:["restore"]});
  const reopened = new AgentManager(options);
  expect(reopened.apply(reopened.preview({ids:["claude"],action:"restore"}).id)[0]?.ok).toBe(true);
  expect(keys.list()).toHaveLength(0);
  expect(JSON.parse(read(claude)).theme).toBe("night");
});

it("can reconcile a version-one snapshot without cached limits only if the exact publication can be proven", () => {
  const {put,read,apply,mgr,info,routes} = setup();
  put(claude,original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const path = mgr.backupPath("claude")!;
  const record = JSON.parse(readFileSync(path,"utf8"));
  delete record.limits;
  writeFileSync(path,JSON.stringify(record));
  put(claude,JSON.stringify({...JSON.parse(read(claude)),theme:"new"}));
  expect(info("claude").preserveEdits).toBe(true);
  routes[0]!.maxTokens += 1;
  expect(info("claude")).toMatchObject({issue:"changed",actions:["forget"]});
  routes[0]!.maxTokens -= 1;
  expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
  expect(JSON.parse(read(claude)).theme).toBe("new");
});

it("refuses adoption of a changed field even when its original value already matched the managed choice", () => {
  const {put,read,apply,info} = setup();
  put(claude,JSON.stringify({model}));
  expect(apply(["claude"])[0]?.ok).toBe(true);
  put(claude,JSON.stringify({...JSON.parse(read(claude)),model:"external"}));
  expect(info("claude")).toMatchObject({issue:"changed",actions:["forget"]});
  expect(apply(["claude"],"restore")[0]?.ok).toBe(false);
});

it("never removes an empty replacement directory at the same path", () => {
  const {options,home} = setup();
  const installed = new AgentManager({...options,installed:()=>true});
  const run = (action: AgentAction) => installed.apply(installed.preview({ids:["codex"],action,model}).id)[0];
  expect(run("takeover")?.ok).toBe(true);
  const profile = join(home,".codex"), moved = join(home,"previous");
  renameSync(profile,moved);
  mkdirSync(profile);
  renameSync(join(moved,"config.toml"),join(home,codex));
  expect(run("restore")?.ok).toBe(true);
  expect(existsSync(join(home,codex))).toBe(false);
  expect(existsSync(profile)).toBe(true);
});

it("defers restoration if this client starts a request after preview", () => {
  const {options,put,apply,info,read,keys} = setup();
  put(claude,original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const managed = read(claude);
  let active = "unrelated";
  const manager = new AgentManager({...options, clientBusy:id => id===active});
  const plan = manager.preview({ids:["claude"],action:"restore"});
  expect(plan.items[0]?.ok).toBe(true);
  active = info("claude").keyId!;
  expect(manager.apply(plan.id)[0]).toMatchObject({ok:false,issue:"busy"});
  expect(read(claude)).toBe(managed);
  expect(keys.active(active)).toBe(true);
  expect(manager.preview(plan.request).items[0]).toMatchObject({ok:false,issue:"busy"});
  active = "";
  expect(manager.apply(manager.preview(plan.request).id)[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
});

it("pins every slot, including non-default targets, between review and apply", () => {
  const {put,mgr,routes,keys,read} = setup();
  put(claude,original);
  const create = () => mgr.preview({ids:["claude"],action:"takeover",model});
  const first = create();
  routes[1]!.targets = [{upstreamId:"other",model:"new"}];
  expect(mgr.apply(first.id)[0]).toMatchObject({ok:false,issue:"changed"});
  const second = create();
  routes.push({...routes[0]!,slotId:"third"});
  expect(mgr.apply(second.id)[0]).toMatchObject({ok:false,issue:"changed"});
  expect(keys.list()).toEqual([]);
  expect(read(claude)).toBe(original);
});

it("tracks a live directory independently of the last exported list and restores without re-rendering with new slots", () => {
  const {put,read,keys,info,apply,routes} = setup();
  put(claude,original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  expect(info("claude")).toMatchObject({allSlots:true, model});
  const key = keys.list()[0]!;
  routes.push({...routes[0]!,slotId:"third"});
  expect(info("claude").catalogChanged).toBe(true);
  const live = JSON.parse(read(claude));
  put(claude,JSON.stringify({...live,theme:"changed"}));
  expect(info("claude").preserveEdits).toBe(true);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  expect(keys.active(key.id)).toBe(false);
  expect(info("claude").catalogChanged).toBeFalsy();
  expect(apply(["claude"],"restore")[0]?.ok).toBe(true);
  expect(JSON.parse(read(claude))).toEqual({...JSON.parse(original),theme:"changed"});
});

it("does not ask to reissue the Codex key when its live catalog changes", () => {
  const {put,info,apply,routes,read} = setup();
  put(codex,"# existing");
  expect(apply(["codex"])[0]?.ok).toBe(true);
  expect(read(codex)).toContain("model_catalog_url");
  routes.push({...routes[0]!,slotId:"third"});
  expect(info("codex")).toMatchObject({allSlots:true,catalogChanged:false});
  routes.shift();
  expect(info("codex").issue).toBe("unavailable");
  expect(apply(["codex"],"restore")[0]?.ok).toBe(true);
  expect(read(codex)).toBe("# existing");
});

it("never upgrades a legacy added credential merely by inspecting it or undoing takeover", () => {
  const {put,keys,stateDir,options,apply,info} = setup();
  put(codex,"# prior");
  expect(apply(["codex"],"add")[0]?.ok).toBe(true);
  const active = keys.list()[0]!;
  const path = join(options.dataDir,"client-keys", active.id+".json");
  const journalPath = join(stateDir,"codex.json");
  const old = JSON.parse(readFileSync(journalPath,"utf8"));
  delete old.catalog;
  writeFileSync(journalPath,JSON.stringify(old));
  const grant = JSON.parse(readFileSync(path,"utf8"));
  delete grant.allSlots;
  grant.slotIds = [model];
  writeFileSync(path,JSON.stringify(grant));
  expect(info("codex").allSlots).toBe(false);
  expect(keys.list()[0]?.slotIds).toEqual([model]);
  expect(apply(["codex"])[0]?.ok).toBe(true);
  expect(keys.list()[0]?.allSlots).toBe(true);
  expect(apply(["codex"],"restore")[0]?.ok).toBe(true);
  expect(keys.list()[0]?.allSlots).toBeFalsy();
  expect(keys.list()[0]?.slotIds).toEqual([model]);
});

it("refreshes ordered public IDs, display names and limits without rotating the grant or losing the first snapshot", () => {
  const {put, read, keys, mgr, info, apply, routes} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const key = read(claude).match(/mrg_[\w-]+/)![0];
  keys.note(keys.authenticate(key)!.id, 200, model);
  const grants = keys.list();
  const path = mgr.backupPath("claude")!;
  const snapshot = () => JSON.parse(readFileSync(path, "utf8"));
  const before = snapshot();
  const stale = mgr.preview({ids:["claude"], action:"restore"});
  const write = vi.spyOn(files, "writeImage");
  routes[0]!.targets[0]!.model = "private-upstream";
  expect(mgr.syncCatalogs()).toEqual([]);
  expect(mgr.syncCatalogs("claude")).toEqual([{id:"claude", ok:true, files:[]}]);
  expect(write).not.toHaveBeenCalled();
  routes[0]!.displayName = "主模型";
  routes[0]!.maxTokens *= 2;
  routes[1]!.effortVariants = [{effort:"low", label:"Quick"}, {effort:"high"}];
  routes.reverse();
  routes.push({...routes[1]!, slotId:"third", displayName:"Third"});
  expect(mgr.syncCatalogs()).toEqual([{id:"claude", ok:true, files:[claude]}]);
  expect(mgr.apply(stale.id)[0]?.issue).toBe("changed");
  expect(info("claude")).toMatchObject({model, verified:true, catalogChanged:false});
  expect(snapshot().catalog).toMatchObject([
    {model:"other@effort-low", displayName:"A (Quick)"},
    {model:"other@effort-high", displayName:"A (High)"},
    {model, displayName:"主模型", maxTokens:65536},
    {model:"third", displayName:"Third"},
  ]);
  const rows = () => JSON.parse(read(claude)).modelPicker.options.map((entry:{model:string}) => entry.model);
  expect(rows()).toEqual(["other@effort-low","other@effort-high",model,"third"]);
  routes.shift();
  expect(mgr.syncCatalogs("claude")[0]?.ok).toBe(true);
  expect(rows()).toEqual([model,"third"]);
  routes[1]!.displayName = "Renamed";
  expect(mgr.syncCatalogs("claude")[0]?.ok).toBe(true);
  expect(snapshot().catalog[1].displayName).toBe("Renamed");
  expect(JSON.parse(read(claude)).modelPicker.options).toMatchObject([
    {model, label:"主模型"}, {model:"third", label:"Renamed"},
  ]);
  expect(snapshot().original).toEqual(before.original);
  expect(snapshot().pending).toBeUndefined();
  expect(readFileSync(path,"utf8")).not.toContain(key);
  expect(read(claude)).toContain(key);
  expect(read(claude)).not.toContain("private-upstream");
  expect(keys.list()).toEqual(grants);
  expect(mgr.syncCatalogs()).toEqual([]);
  expect(apply(["claude"], "restore")[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
  expect(keys.list()).toEqual([]);
});

it("keeps independent client edits through repeated sync, restart and restore", () => {
  const {put, read, mgr, apply, routes, options} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const path = mgr.backupPath("claude")!;
  for (const theme of ["first", "second"]) {
    put(claude, JSON.stringify({...JSON.parse(read(claude)), theme}));
    routes.push({...routes[0]!, slotId:theme});
    const manager = new AgentManager(options);
    expect(manager.syncCatalogs()).toMatchObject([{ok:true, preserveEdits:true}]);
    expect(JSON.parse(read(claude)).theme).toBe(theme);
    expect(JSON.parse(readFileSync(path,"utf8")).original[claude].text).toBe(original);
    expect(readFileSync(path,"utf8")).not.toContain("mrg_");
  }
  expect(apply(["claude"], "restore")[0]?.ok).toBe(true);
  expect(JSON.parse(read(claude))).toEqual({...JSON.parse(original),theme:"second"});
});

it("updates add-only registries without taking ownership of the user's default file", () => {
  const {put, read, mgr, apply, routes, info} = setup();
  const models = ".pi/agent/models.json", defaults = ".pi/agent/settings.json";
  put(models, "{}\n");
  put(defaults, '{"defaultProvider":"other"}');
  expect(apply(["pi"],"add")[0]?.ok).toBe(true);
  const selected = '{"defaultProvider":"new", "defaultModel":"mine"}';
  put(defaults, selected);
  routes.push({...routes[0]!, slotId:"new-slot"});
  expect(mgr.syncCatalogs()).toEqual([{id:"pi", ok:true, files:[models]}]);
  expect(read(models)).toContain("new-slot");
  expect(read(defaults)).toBe(selected);
  expect(info("pi").state).toBe("added");
  expect(apply(["pi"])[0]?.ok).toBe(true);
  routes.reverse();
  expect(mgr.syncCatalogs()[0]?.ok).toBe(true);
  expect(apply(["pi"],"restore")[0]).toMatchObject({ok:true, restoreToAdded:true});
  expect(read(defaults)).toBe(selected);
  expect(apply(["pi"],"restore")[0]?.ok).toBe(true);
  expect(read(models)).toBe("{}\n");
  expect(read(defaults)).toBe(selected);
});

it("never expands the set of owned files when a previously matching default changes independently", () => {
  const {put, read, mgr, apply, routes, info} = setup();
  const models = ".pi/agent/models.json", defaults = ".pi/agent/settings.json";
  put(models, "{}");
  put(defaults, JSON.stringify({defaultProvider:"dispatch", defaultModel:model}));
  expect(apply(["pi"])[0]?.ok).toBe(true);
  expect(info("pi").files).toEqual([models]);
  const published = read(models);
  put(defaults, "{}");
  routes.reverse();
  expect(mgr.syncCatalogs("pi")).toMatchObject([{ok:false, issue:"changed"}]);
  expect(read(defaults)).toBe("{}");
  expect(read(models)).toBe(published);
});

it("skips dynamic and unmanaged clients and refuses a busy, conflicted or missing-default publication", () => {
  const {put, read, mgr, apply, routes, info, options, keys} = setup();
  put(claude, original);
  put(codex, "# existing");
  put(gemini, "UNCHANGED=true");
  expect(apply(["claude","codex"])).toMatchObject([{ok:true},{ok:true}]);
  const published = read(claude), live = read(codex);
  const grants = keys.list();
  const keyId = info("claude").keyId;
  routes.reverse();
  for (const manager of [
    new AgentManager({...options, clientBusy:id => id === keyId}),
    new AgentManager({...options, syncBlocked:id => id === "claude"}),
  ]) expect(manager.syncCatalogs()).toMatchObject([{id:"claude", ok:false, issue:"busy"}]);
  expect(new AgentManager({...options, port:12345}).syncCatalogs()[0]?.issue).toBe("unavailable");
  routes.pop();
  expect(mgr.syncCatalogs()).toMatchObject([{id:"claude", ok:false, issue:"unavailable"}]);
  expect(mgr.syncCatalogs("codex")[0]?.issue).toBe("unsupported");
  expect(mgr.syncCatalogs("gemini")[0]?.issue).toBe("unsupported");
  expect(() => mgr.syncCatalogs("../../invalid" as AgentId)).toThrow("invalid");
  expect(read(codex)).toBe(live);
  expect(read(gemini)).toBe("UNCHANGED=true");
  expect(read(claude)).toBe(published);
  put(claude, "{}");
  expect(mgr.syncCatalogs()).toMatchObject([{id:"claude", ok:false, issue:"changed"}]);
  expect(read(claude)).toBe("{}");
  expect(keys.list()).toEqual(grants);
});

it("never refreshes stale, revoked or narrowed grants, even if the file fingerprint still matches", () => {
  const {put, read, mgr, apply, routes, options, keys} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const published = read(claude), active = keys.list()[0]!;
  const path = join(options.dataDir, "client-keys", active.id + ".json");
  const grant = JSON.parse(readFileSync(path,"utf8"));
  routes.reverse();
  writeFileSync(path, JSON.stringify({...grant, allSlots:undefined}));
  expect(mgr.syncCatalogs()).toEqual([]);
  expect(mgr.syncCatalogs("claude")[0]?.issue).toBe("unsupported");
  writeFileSync(path, JSON.stringify({...grant, hash:"0".repeat(64)}));
  expect(mgr.syncCatalogs()[0]?.issue).toBe("revoked");
  keys.revoke(active.id);
  expect(mgr.syncCatalogs()[0]?.issue).toBe("revoked");
  expect(read(claude)).toBe(published);
  expect(keys.list()).toEqual([]);
});

it("rolls back a refresh after publication failure without revoking the existing credential", () => {
  const {put, read, mgr, apply, routes, keys} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const published = read(claude), grants = keys.list();
  const path = mgr.backupPath("claude")!;
  const before = readFileSync(path,"utf8");
  routes.reverse();
  const write = files.writeImage;
  vi.spyOn(files, "writeImage").mockImplementationOnce((...args) => {
    write(...args);
    throw Error("permission");
  });
  expect(mgr.syncCatalogs()).toMatchObject([{ok:false, issue:"permission"}]);
  expect(read(claude)).toBe(published);
  expect(readFileSync(path,"utf8")).toBe(before);
  expect(keys.list()).toEqual(grants);
  expect(mgr.syncCatalogs()[0]?.ok).toBe(true);
  expect(apply(["claude"], "restore")[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
});

it("requires explicit reissue to migrate an unflagged Claude Desktop grant", () => {
  const {options, routes, keys, read} = setup();
  const manager = new AgentManager({...options, installed:() => true});
  const id = "claude-desktop";
  const run = (action:AgentAction) => manager.apply(manager.preview({ids:[id], action, model}).id)[0];
  expect(run("takeover")?.ok).toBe(true);
  const grant = keys.list()[0]!;
  expect(grant.claudeDesktop).toBe(true);
  const path = join(options.dataDir,"client-keys",grant.id + ".json");
  const record = JSON.parse(readFileSync(path,"utf8"));
  delete record.claudeDesktop;
  writeFileSync(path,JSON.stringify(record));
  const names = manager.list().find(a => a.id === id)!.files;
  const published = names.map(read);
  routes.push({...routes[0]!,slotId:"claude-opus-4"});
  expect(manager.syncCatalogs(id)[0]?.issue).toBe("unsupported");
  expect(names.map(read)).toEqual(published);
  expect(keys.active(grant.id)).toBe(true);
  expect(run("takeover")?.ok).toBe(true);
  expect(keys.active(grant.id)).toBe(false);
  const current = keys.list();
  expect(current[0]?.claudeDesktop).toBe(true);
  routes.reverse();
  expect(manager.syncCatalogs(id)[0]?.ok).toBe(true);
  expect(keys.list()).toEqual(current);
  expect(manager.list().find(a => a.id === id)).toMatchObject({model, catalogChanged:false});
  expect(run("restore")?.ok).toBe(true);
});

it("returns to the prior client and journal when the final refresh journal write fails", () => {
  const {put, read, mgr, apply, routes, keys} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const published = read(claude), grants = keys.list();
  const path = mgr.backupPath("claude")!;
  const before = readFileSync(path,"utf8");
  routes.reverse();
  const write = atomic.atomicWrite;
  let saves = 0;
  vi.spyOn(atomic, "atomicWrite").mockImplementation((...args) => {
    if (args[0] === path && ++saves === 2) throw Error("permission");
    return write(...args);
  });
  expect(mgr.syncCatalogs()).toMatchObject([{ok:false, issue:"permission"}]);
  expect(read(claude)).toBe(published);
  expect(readFileSync(path,"utf8")).toBe(before);
  expect(keys.list()).toEqual(grants);
});

it("keeps secrets out of user-facing model labels during refresh", () => {
  const {put, read, mgr, apply, routes} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const token = read(claude).match(/mrg_[\w-]+/)![0];
  routes[0]!.displayName = token;
  expect(mgr.syncCatalogs()[0]?.ok).toBe(true);
  const journal = readFileSync(mgr.backupPath("claude")!,"utf8");
  expect(journal).not.toContain(token);
  expect(JSON.parse(journal).catalog[0].displayName).toBe(model);
});

it("retains explicit picker labels and writes no file or environment expansion in managed names", () => {
  const {put, read, mgr, apply, routes} = setup();
  const open = ".config/opencode/opencode.json";
  const custom = JSON.stringify({modelPicker:{options:[{model, label:"My own label"}]}});
  put(claude, custom);
  put(open, "{}");
  expect(apply(["claude","opencode"])).toMatchObject([{ok:true},{ok:true}]);
  routes[0]!.displayName = "{file:fixture.txt}";
  routes[1]!.displayName = "${EXAMPLE_TOKEN}";
  expect(mgr.syncCatalogs()).toMatchObject([{ok:true},{ok:true}]);
  for (const name of [claude, open]) expect(read(name)).not.toMatch(/fixture\.txt|EXAMPLE_TOKEN/);
  expect(JSON.parse(read(claude)).modelPicker.options).toMatchObject([
    {model, label:"My own label"}, {model:"other@effort-high", label:"other@effort-high"},
  ]);
  expect(JSON.parse(read(open)).providers.dispatch.models[model]).toMatchObject({name:model, modelID:model});
  expect(apply(["claude","opencode"],"restore")).toMatchObject([{ok:true},{ok:true}]);
  expect(read(claude)).toBe(custom);
  expect(read(open)).toBe("{}");
});

it("debounces committed routes, ignores rollback and cancels publication for local-only undo", () => {
  const {options, routes} = setup();
  const update = {version:1 as const, defaultSlotId:model, slots:routes};
  let fail = false;
  const store = new BridgeStore({dataDir:options.dataDir, syncRoutes:() => { if (fail) throw Error("rollback"); }});
  vi.useFakeTimers();
  const syncCatalogs = vi.fn(() => [{id:"claude" as const, ok:true, files:[claude]}]);
  const refresh = vi.fn();
  const hook = watchAgentCatalogs(store, {syncCatalogs}, () => false, refresh);
  vi.advanceTimersByTime(500);
  expect(syncCatalogs).toHaveBeenCalledTimes(1);
  store.setRoutes(update);
  vi.advanceTimersByTime(300);
  store.setRoutes({...update,slots:[...routes].reverse()});
  vi.advanceTimersByTime(300);
  expect(syncCatalogs).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(200);
  expect(syncCatalogs).toHaveBeenCalledTimes(2);
  fail = true;
  expect(() => store.setRoutes(update)).toThrow("rollback");
  vi.advanceTimersByTime(500);
  expect(syncCatalogs).toHaveBeenCalledTimes(2);
  fail = false;
  store.setRoutes(update);
  store.restoreLocal(store.getUpstreams(), {...update,slots:[...routes].reverse()}, {}, {});
  vi.advanceTimersByTime(500);
  expect(syncCatalogs).toHaveBeenCalledTimes(2);
  store.setRoutes(update);
  hook.close();
  store.setRoutes(update);
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it.each([true, false])("resumes after a long busy interval with or without focus (%s)", focus => {
  const {options, put, apply, routes, read} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const before = read(claude);
  const store = new BridgeStore({dataDir:options.dataDir});
  let active = true;
  const manager = new AgentManager({...options, slots:()=>store.getRoutes().slots, clientBusy:()=>active});
  vi.useFakeTimers();
  const refresh = vi.fn();
  const hook = watchAgentCatalogs(store, manager, () => false, refresh);
  store.setRoutes({version:1, defaultSlotId:model, slots:[...routes,{...routes[0]!,slotId:"added"}]});
  vi.advanceTimersByTime(60_000);
  expect(read(claude)).toBe(before);
  expect(refresh).not.toHaveBeenCalled();
  active = false;
  if (focus) hook.focus();
  vi.advanceTimersByTime(focus ? 500 : 31_000);
  expect(read(claude)).toContain("added");
  expect(refresh).toHaveBeenCalledTimes(1);
  hook.close();
});

it("publishes validated external route edits via the store watcher", async () => {
  const {options, routes, put, read, apply} = setup();
  put(claude, original);
  expect(apply(["claude"])[0]?.ok).toBe(true);
  const store = new BridgeStore({dataDir:options.dataDir, watch:true});
  const config = {version:1, defaultSlotId:model, slots:routes};
  store.setRoutes(config);
  const manager = new AgentManager({...options, slots:()=>store.getRoutes().slots});
  const observed = vi.fn();
  const unsubscribe = store.onRoutesChanged(observed);
  const hook = watchAgentCatalogs(store, manager, () => false, () => {});
  try {
    const external = {...config, slots:[...routes,{...routes[0]!, slotId:"external"}]};
    writeFileSync(join(options.dataDir,"routes.json"), JSON.stringify(external));
    await vi.waitFor(() => expect(read(claude)).toContain("external"), {timeout:4000});
    expect(observed).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    unsubscribe();
    hook.close();
    store.close();
  }
});

it("reconciles a missed external rename once, retains valid state on partial writes and stops on close", () => {
  vi.useFakeTimers();
  const {options, routes} = setup();
  const store = new BridgeStore({dataDir:options.dataDir, watch:true});
  const config = {version:1, defaultSlotId:model, slots:routes};
  store.setRoutes(config);
  const observer = vi.fn();
  store.onRoutesChanged(observer);
  const file = join(options.dataDir,"routes.json");
  const external = {...config, slots:[...routes,{...routes[0]!,slotId:"external"}]};
  try {
    // Stay in the same event-loop turn so that no native watcher can have fired.
    writeFileSync(file, JSON.stringify(external));
    vi.advanceTimersByTime(500);
    expect(store.getRoutes()).toEqual(external);
    vi.advanceTimersByTime(3000);
    writeFileSync(file, "{");
    vi.advanceTimersByTime(3000);
    expect(store.getRoutes()).toEqual(external);
    expect(observer).toHaveBeenCalledTimes(1);
    writeFileSync(file, JSON.stringify(config));
    vi.advanceTimersByTime(3000);
    expect(store.getRoutes()).toEqual(config);
    expect(observer).toHaveBeenCalledTimes(2);
  } finally { store.close(); }
  writeFileSync(file, JSON.stringify(external));
  vi.advanceTimersByTime(6000);
  expect(observer).toHaveBeenCalledTimes(2);
});

it("launches a detected CLI with a temporary environment key and no configuration changes", async () => {
  const {options, put, read, keys} = setup();
  put(claude, original);
  const requests: AgentLaunchRequest[] = [];
  let release!: () => void;
  const exited = new Promise<void>(resolve => { release = resolve; });
  const launch = vi.fn((request: AgentLaunchRequest) => { requests.push(request); return { exited }; });
  const manager = new AgentManager({...options, installed: () => true, launch});
  expect(manager.list().find(a => a.id === "claude")).toMatchObject({actions: expect.arrayContaining(["takeover", "launch"])});
  const plan = manager.preview({ids: ["claude"], action: "launch", model});
  expect(plan).toEqual({id: expect.any(String), request: {ids: ["claude"], action: "launch", model}, items: [{id: "claude", ok: true, files: []}]});
  expect(JSON.stringify(plan)).not.toMatch(/mrg_|ANTHROPIC/);
  expect(keys.list()).toEqual([]);
  const result = manager.apply(plan.id);
  expect(result).toEqual([{id: "claude", ok: true, files: []}]);
  expect(read(claude)).toBe(original);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({command: "claude", args: []});
  expect(requests[0]!.env).toMatchObject({
    ANTHROPIC_BASE_URL: "http://127.0.0.1:23456", ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
  });
  const token = requests[0]!.env.ANTHROPIC_AUTH_TOKEN!;
  expect(token).toMatch(/^mrg_[a-f0-9]{24}_[A-Za-z0-9_-]{43}$/);
  expect(requests[0]!.args.join(" ")).not.toContain(token);
  expect(keys.list()).toHaveLength(1);
  expect(keys.list()[0]).toMatchObject({temporary: true, slotIds: [model]});
  expect(keys.list()[0]!.allSlots).toBeUndefined();
  expect(keys.authenticate(token)?.id).toBe(keys.list()[0]!.id);
  expect(JSON.stringify([plan, result, manager.list()])).not.toContain(token);
  expect(() => manager.apply(plan.id)).toThrow(/expired/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(keys.list()).toEqual([]);
});

it("validates launch targets and revokes temporary keys on failure, quit and restart", () => {
  const {options, put, keys, routes} = setup();
  put(claude, original);
  const missingRuntime = new AgentManager({...options, installed: () => true});
  expect(missingRuntime.list().find(a => a.id === "claude")?.actions).not.toContain("launch");
  expect(missingRuntime.preview({ids: ["claude"], action: "launch", model}).items[0]?.issue).toBe("unsupported");
  expect(() => missingRuntime.preview({ids: ["claude", "gemini"], action: "launch", model})).toThrow();
  expect(() => missingRuntime.preview({ids: ["claude"], action: "launch"})).toThrow();
  const undefinedExit = new AgentManager({...options, installed: () => true, launch: () => ({exited: undefined as unknown as Promise<void>})});
  const runtime = new AgentManager({...options, installed: () => true, launch: () => ({exited: new Promise<void>(() => {})})});
  expect(runtime.list().find(a => a.id === "codex")?.actions).not.toContain("launch");
  expect(runtime.preview({ids: ["codex"], action: "launch", model}).items[0]?.issue).toBe("unsupported");
  expect(runtime.preview({ids: ["gemini"], action: "launch", model}).items[0]).toMatchObject({id: "gemini", ok: true});
  const unavailable = runtime.preview({ids: ["claude"], action: "launch", model: "absent"});
  expect(unavailable.items[0]?.issue).toBe("unavailable");
  routes[0]!.slotId = "renamed";
  const changed = runtime.preview({ids: ["claude"], action: "launch", model});
  expect(changed.items[0]?.issue).toBe("unavailable");
  routes[0]!.slotId = model;
  const bad = undefinedExit.preview({ids: ["claude"], action: "launch", model});
  expect(undefinedExit.apply(bad.id)[0]).toMatchObject({ok: false, issue: "unsupported"});
  expect(keys.list()).toEqual([]);
  const failing = new AgentManager({...options, installed: () => true, launch: () => { throw Error("missing"); }});
  const plan = failing.preview({ids: ["claude"], action: "launch", model});
  expect(failing.apply(plan.id)[0]).toMatchObject({ok: false, issue: "missing"});
  expect(keys.list()).toEqual([]);
  const active = new AgentManager({...options, installed: () => true, launch: () => ({exited: new Promise<void>(() => {})})});
  const live = active.preview({ids: ["claude"], action: "launch", model});
  expect(active.apply(live.id)[0]?.ok).toBe(true);
  expect(keys.list()).toHaveLength(1);
  active.close();
  expect(keys.list()).toEqual([]);
  keys.createForCatalog("stale temporary", routes, undefined, {temporary: true});
  expect(keys.list()).toHaveLength(1);
  new AgentManager(options);
  expect(keys.list()).toEqual([]);
});

it("gates launch availability without spawning and keeps preview validation aligned", () => {
  const {options, put, keys} = setup();
  put(claude, original);
  const blocked = new AgentManager({...options, installed: () => true, launch: () => { throw Error("should not run"); }, launchReady: () => false});
  expect(blocked.list().find(a => a.id === "claude")?.actions).not.toContain("launch");
  expect(blocked.preview({ids: ["claude"], action: "launch", model}).items[0]?.issue).toBe("unsupported");
  const manager = new AgentManager({...options, installed: () => true, launch: () => ({exited: new Promise<void>(() => {})}), launchReady: () => true});
  const plan = manager.preview({ids: ["claude"], action: "launch", model});
  expect(plan.items[0]).toMatchObject({id: "claude", ok: true, files: []});
  expect(keys.list()).toEqual([]);
});

it("prunes stale temporary keys individually when another grant is damaged", () => {
  const {options, keys, routes} = setup();
  keys.createForCatalog("stale temporary", routes, undefined, {temporary: true});
  const tempId = keys.list()[0]!.id;
  const dir = join(options.dataDir, "client-keys");
  const damaged = "a".repeat(24) + ".json";
  writeFileSync(join(dir, damaged), "{bad");
  new AgentManager(options);
  expect(existsSync(join(dir, tempId + ".json"))).toBe(false);
  expect(existsSync(join(dir, damaged))).toBe(true);
});

it.skipIf(process.platform === "win32")("keeps temporary launch available when client config cannot be read", () => {
  const {options, home, put, keys} = setup();
  put("other/settings.json", original);
  symlinkSync(join(home, "other"), join(home, ".claude"));
  const manager = new AgentManager({...options, installed: () => true, launch: () => ({exited: new Promise<void>(() => {})})});
  expect(manager.list().find(a => a.id === "claude")?.actions).toContain("launch");
  const plan = manager.preview({ids: ["claude"], action: "launch", model});
  expect(plan.items[0]).toMatchObject({id: "claude", ok: true, files: []});
  expect(manager.apply(plan.id)[0]).toMatchObject({ok: true, files: []});
  expect(keys.list()).toMatchObject([{temporary: true, slotIds: [model]}]);
  manager.close();
  expect(keys.list()).toEqual([]);
});

it("binds Claude tiers independently through catalog refresh and restores the original bytes", () => {
  const {mgr, put, read, routes, info, apply} = setup();
  put(claude, original);
  const tierModels = { opus: "other@effort-high", fable: "other@effort-high" };
  const request = { ids: ["claude" as const], action: "takeover" as const, model, tierModels };
  expect(mgr.preview({...request, tierModels: { haiku: "missing" }}).items[0]?.ok).toBe(false);
  const plan = mgr.preview(request);
  expect(plan.request.tierModels).toEqual(tierModels);
  expect(mgr.apply(plan.id)[0]?.ok).toBe(true);
  expect(info("claude").tierModels).toEqual(tierModels);
  routes.push({...routes[0]!, slotId: "added"});
  expect(mgr.syncCatalogs("claude")[0]?.ok).toBe(true);
  expect(JSON.parse(read(claude)).env).toMatchObject({
    ANTHROPIC_DEFAULT_OPUS_MODEL: "other@effort-high", ANTHROPIC_DEFAULT_FABLE_MODEL: "other@effort-high",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
  });
  expect(apply(["claude"], "restore")[0]?.ok).toBe(true);
  expect(read(claude)).toBe(original);
});
