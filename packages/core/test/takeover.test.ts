import { createHash } from "node:crypto";
import { mkdirSync, rmdirSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigTakeoverManager, type RoutesConfig } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const routes: RoutesConfig = {
  version: 1, defaultSlotId: "fixture-model",
  slots: [{
    slotId: "fixture-model", displayName: "Fixture", supportsImages: true, maxTokens: 100, maxOutputTokens: 120,
    effortVariants: [{ effort: "low" }, { effort: "max", label: "Maximum" }], targets: [],
  }],
};
const bridgeUrl = "http://127.0.0.1:18765";
const original = {
  gateway: { enabled: true, url: "https://fixture.invalid", apiKey: "fixture-not-a-real-key" },
  models: { defaultModelId: "previous", list: [{ modelId: "previous" }] },
  plugins: { fixture: { enabled: true } }, userSettings: { permission: "fixture" },
  sidecars: [{ id: "fixture-sidecar" }], futureField: ["preserve me"],
};

function fixture(setOriginal = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "dispatch-takeover-"));
  dirs.push(dataDir);
  const configPath = join(dataDir, "fixture-config.json");
  const ccSwitchLiveStatePath = join(dataDir, "fixture-live-state.json");
  const raw = JSON.stringify(original, null, 4) + "\n";
  if (setOriginal) writeFileSync(configPath, raw);
  const live = JSON.stringify({ apps: { agy: { mode: "direct" } } });
  writeFileSync(ccSwitchLiveStatePath, live);
  const manager = new ConfigTakeoverManager({ configPath, dataDir, ccSwitchLiveStatePath, bridgeUrl });
  return { manager, configPath, raw, live, ccSwitchLiveStatePath };
}

it("previews, takes over atomically with 0600, preserves settings and expands valid effort models", () => {
  const { manager, configPath, raw, ccSwitchLiveStatePath, live } = fixture();
  expect(manager.status()).toMatchObject({ status: "unmanaged", ccSwitchDetected: true, ccSwitchAgyMode: "direct" });
  const diff = manager.previewTakeoverDiff(routes, "fixture-token");
  expect(JSON.stringify(diff)).not.toContain("fixture-not-a-real-key");
  expect(JSON.stringify(diff)).not.toContain("fixture-token");
  expect(diff.after.models.list.map(model => model.modelId)).toEqual(["fixture-model@effort-low", "fixture-model@effort-max"]);
  expect(readFileSync(configPath, "utf8")).toBe(raw);
  const status = manager.takeover(routes, "fixture-token");
  expect(status).toMatchObject({ status: "bridged", currentGatewayUrl: bridgeUrl });
  if (process.platform !== "win32") expect(statSync(configPath).mode & 0o777).toBe(0o600);
  const current = JSON.parse(readFileSync(configPath, "utf8"));
  expect(current).toMatchObject({
    plugins: original.plugins, sidecars: original.sidecars, userSettings: original.userSettings,
    futureField: original.futureField, gateway: {
      url: bridgeUrl, apiKey: "", wireProtocol: "genai", customHeaders: { "x-agy-bridge-token": "fixture-token" },
    },
  });
  for (const model of current.models.list) expect(model.maxTokens).toBeGreaterThanOrEqual(2 * model.maxOutputTokens);
  expect(current.models.list.at(-1)).toMatchObject({ thinkingLevel: "xhigh", displayName: "Fixture (Maximum)" });
  expect(status.backups).toHaveLength(2);
  for (const backup of status.backups) {
    expect(backup.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
    if (process.platform !== "win32") expect(statSync(backup.path).mode & 0o777).toBe(0o600);
  }
  expect(readFileSync(ccSwitchLiveStatePath, "utf8")).toBe(live);
});

it("detects external drift and restores the preserved baseline, a timestamped backup and official settings", () => {
  const { configPath, manager, raw } = fixture();
  manager.takeover(routes, "fixture-token");
  const edited = { ...original, userSettings: { permission: "edited" } };
  writeFileSync(configPath, JSON.stringify(edited));
  expect(manager.status().status).toBe("external_drift");
  const second = manager.takeover(routes, "fixture-next-token");
  expect(second.status).toBe("bridged");
  const editedHash = createHash("sha256").update(JSON.stringify(edited)).digest("hex");
  const backup = second.backups.find(entry => !entry.isBaseline && entry.sha256 === editedHash);
  expect(backup).toBeDefined();
  expect(() => manager.restore("../fixture-config.json")).toThrow(/filename/);
  expect(manager.restore(backup!.filename).status).toBe("unmanaged");
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(edited);
  expect(manager.restore("baseline").status).toBe("unmanaged");
  expect(readFileSync(configPath, "utf8")).toBe(raw);
  manager.takeover(routes, "fixture-token");
  expect(manager.restore("official").status).toBe("unmanaged");
  const { gateway: _gateway, models: _models, ...official } = original;
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(official);
  if (process.platform !== "win32") expect(statSync(configPath).mode & 0o777).toBe(0o600);
});

it("can take over an isolated missing config and blocks malformed existing JSON", () => {
  const { configPath, manager } = fixture(false);
  expect(manager.status().status).toBe("missing");
  expect(manager.takeover(routes, "fixture-token").status).toBe("bridged");
  manager.restore("baseline");
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({});
  writeFileSync(configPath, "{");
  expect(() => manager.takeover(routes, "fixture-token")).toThrow();
  expect(readFileSync(configPath, "utf8")).toBe("{");
});

it("restores absence after a previous configuration was deleted, independent of the original baseline", () => {
  const {manager,configPath,raw,ccSwitchLiveStatePath} = fixture();
  manager.takeover(routes,"first");
  manager.restore("previous");
  expect(readFileSync(configPath,"utf8")).toBe(raw);
  rmSync(configPath);
  manager.takeover(routes,"second");
  manager.takeover(routes,"renewed");
  const reopened = new ConfigTakeoverManager({configPath, dataDir: manager.dataDir, ccSwitchLiveStatePath, bridgeUrl});
  expect(reopened.previewTakeoverDiff(routes,"","previous").after).toMatchObject({
    configExists:false, gateway:{enabled:false}, models:{modelIds:[]},
  });
  expect(reopened.restore("previous")).toMatchObject({status:"missing",configExists:false});
  expect(existsSync(configPath)).toBe(false);
  expect(reopened.restore("previous").status).toBe("missing");
  reopened.restore("baseline");
  expect(readFileSync(configPath,"utf8")).toBe(raw);
});

it("does not remove a config changed outside Dispatch after a missing-file takeover", () => {
  const {manager,configPath} = fixture(false);
  manager.takeover(routes,"first");
  const managed = readFileSync(configPath,"utf8");
  const edited = JSON.stringify({ ...JSON.parse(managed), userSettings: { changed: true } });
  writeFileSync(configPath,edited);
  expect(() => manager.restore("previous")).toThrow(/changed/i);
  expect(readFileSync(configPath,"utf8")).toBe(edited);
  writeFileSync(configPath,managed);
  expect(manager.restore("previous").status).toBe("missing");
});

it("recognizes the older missing-file reference without changing explicit baseline restores", () => {
  const {manager,configPath,raw} = fixture();
  manager.takeover(routes,"first");
  manager.restore("previous");
  rmSync(configPath);
  manager.takeover(routes,"second");
  writeFileSync(join(manager.dataDir,"backups","previous.ref"),"baseline-original.json");
  expect(manager.restore("previous").status).toBe("missing");
  expect(existsSync(configPath)).toBe(false);
  manager.restore("baseline");
  expect(readFileSync(configPath,"utf8")).toBe(raw);
});

it("keeps an external edit made between preview and restore of an existing file", () => {
  const {manager, configPath} = fixture();
  manager.takeover(routes,"fixture-token");
  expect(manager.previewTakeoverDiff(routes,"","previous").after).toMatchObject({configExists:true});
  const changed = '{"preferences":{"external":true}}';
  writeFileSync(configPath, changed);
  expect(() => manager.restore("previous")).toThrow(/changed/i);
  expect(readFileSync(configPath, "utf8")).toBe(changed);
});

it("keeps new settings when a previously absent file drifts and the user chooses direct", () => {
  const {manager,configPath} = fixture(false);
  manager.takeover(routes, "demo-key");
  const changed = JSON.stringify({...JSON.parse(readFileSync(configPath,"utf8")), preference: { keep:true }});
  writeFileSync(configPath,changed);
  const {currentSha256} = manager.status();
  expect(() => manager.restore("previous",currentSha256)).toThrow(/changed/i);
  expect(readFileSync(configPath, "utf8")).toBe(changed);
  expect(manager.restore("official",currentSha256).status).toBe("unmanaged");
  expect(JSON.parse(readFileSync(configPath,"utf8"))).toEqual({preference:{keep:true}});
});

it("keeps the first connection through drift, explicit re-apply, synchronization and restart", () => {
  const {manager,configPath}=fixture();
  if (process.platform!=="win32") chmodSync(configPath,0o640);
  manager.takeover(routes,"first");
  const changed={...JSON.parse(readFileSync(configPath,"utf8")),theme:"dark"};
  writeFileSync(configPath,JSON.stringify(changed));
  expect(manager.status()).toMatchObject({status:"external_drift",canRestorePreservingEdits:true});
  manager.takeover(routes,"second");
  manager.syncBridgedModels({...routes, slots:routes.slots.map(s=>({...s,displayName:"Revised"}))},"second");
  const reopened=new ConfigTakeoverManager({configPath,dataDir:manager.dataDir,bridgeUrl,
    ccSwitchLiveStatePath:join(manager.dataDir,"unused.json")});
  expect(reopened.restore("previous").status).toBe("unmanaged");
  expect(JSON.parse(readFileSync(configPath,"utf8"))).toEqual({...original,theme:"dark"});
  if (process.platform!=="win32") expect(statSync(configPath).mode&0o777).toBe(0o640);
});

it.each([true,false])("restores only the owned fields after review with original file %s", existed=>{
  const {manager,configPath}=fixture(existed);
  manager.takeover(routes,"token");
  const changed={...JSON.parse(readFileSync(configPath,"utf8")),theme:{active:"light"}};
  writeFileSync(configPath,JSON.stringify(changed));
  const {currentSha256}=manager.status();
  expect(()=>manager.restore("preserve")).toThrow(/changed/i);
  expect(()=>manager.restore("preserve","stale")).toThrow(/changed/i);
  expect(manager.restore("preserve",currentSha256).status).toBe("unmanaged");
  expect(JSON.parse(readFileSync(configPath,"utf8"))).toEqual({...existed?original:{},theme:changed.theme});
});

it("does not adopt or automatically update an unowned local endpoint",()=>{
  const {manager,configPath}=fixture();
  const text=JSON.stringify({gateway:{url:bridgeUrl,enabled:true,wireProtocol:"genai"}});
  writeFileSync(configPath,text);
  expect(manager.status()).toMatchObject({status:"external_drift",unownedBridge:true});
  expect(manager.syncBridgedModels(routes,"token")).toBeUndefined();
  expect(()=>manager.takeover(routes,"token")).toThrow(/changed/i);
  expect(readFileSync(configPath,"utf8")).toBe(text);
});

it("does not silently take ownership of a new route, or a deleted managed file",()=>{
  const {manager,configPath}=fixture();
  manager.takeover(routes,"token");
  const cfg=JSON.parse(readFileSync(configPath,"utf8"));
  cfg.models.defaultModelId="changed";
  writeFileSync(configPath,JSON.stringify(cfg));
  expect(manager.status().canRestorePreservingEdits).not.toBe(true);
  expect(()=>manager.restore("preserve",manager.status().currentSha256)).toThrow(/changed/i);
  rmSync(configPath);
  expect(manager.status().status).toBe("external_drift");
  expect(()=>manager.restore("previous")).toThrow(/changed/i);
});

it("does not overwrite edits interleaved during apply or synchronization",()=>{
  for (const sync of [true,false]) {
    const {manager,configPath}=fixture();
    if (sync) manager.takeover(routes,"token");
    const prepare=manager["bridgedConfig"].bind(manager);
    manager["bridgedConfig"]=(...args)=>{
      const result=prepare(...args);
      writeFileSync(configPath,JSON.stringify({keep:true}));
      return result;
    };
    const next={...routes,slots:routes.slots.map(s=>({...s,displayName:"Revised"}))};
    expect(()=>sync?manager.syncBridgedModels(next,"token"):manager.takeover(next,"token")).toThrow(/changed/i);
    expect(readFileSync(configPath,"utf8")).toBe('{"keep":true}');
  }
});

it("settles a staged restore only after any displaced file has been recovered", () => {
  const {manager,configPath,raw}=fixture();
  const {currentSha256:before}=manager.takeover(routes,"token");
  const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
  const pending=join(manager.dataDir,"bridge-pending.json");
  const recovery=join(dirname(configPath),"."+basename(configPath)+".dispatch-recovery");
  writeFileSync(pending,JSON.stringify({path:hash(configPath),before,after:hash(raw),next:null}));
  writeFileSync(configPath,raw);
  mkdirSync(recovery);
  expect(manager.status().status).toBe("external_drift");
  expect(existsSync(pending)).toBe(true);
  expect(()=>manager.takeover(routes,"token")).toThrow();
  rmdirSync(recovery);
  expect(manager.status().status).toBe("unmanaged");
  expect(existsSync(pending)).toBe(false);
  expect(existsSync(join(manager.dataDir,"takeover.sha256"))).toBe(false);
  expect(readFileSync(configPath,"utf8")).toBe(raw);
});

it("reconciles a pre-publish exit but never overwrites a third version", () => {
  const {manager,configPath,raw}=fixture();
  const {currentSha256:before}=manager.takeover(routes,"token");
  const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
  const pending=join(manager.dataDir,"bridge-pending.json");
  const managed=readFileSync(configPath,"utf8");
  writeFileSync(pending,JSON.stringify({path:hash(configPath),before,after:hash(raw),next:null}));
  writeFileSync(configPath,'{"other":1}');
  expect(manager.status().status).toBe("external_drift");
  expect(()=>manager.restore("previous")).toThrow();
  expect(readFileSync(configPath,"utf8")).toBe('{"other":1}');
  writeFileSync(configPath,managed);
  expect(manager.status().status).toBe("bridged");
  expect(existsSync(pending)).toBe(false);
  expect(manager.restore("previous").status).toBe("unmanaged");
  expect(readFileSync(configPath,"utf8")).toBe(raw);
});

it("rejects ambiguous and unrepresentable configurations without modifying them", () => {
  const {manager,configPath}=fixture();
  for(const raw of ['{"gateway":{},"gateway":{}}','{"models":{"value":9007199254740993}}']){
    writeFileSync(configPath,raw);
    expect(manager.status().configInvalid).toBe(true);
    expect(()=>manager.takeover(routes,"token")).toThrow();
    expect(readFileSync(configPath,"utf8")).toBe(raw);
  }
});

it("uses an imported default effort only when the model publishes that variant", () => {
  const {manager, configPath} = fixture();
  const config = structuredClone(routes);
  config.slots[0]!.defaultEffort = "max";
  manager.takeover(config,"fixture-token");
  expect(JSON.parse(readFileSync(configPath,"utf8")).models.defaultModelId).toBe("fixture-model@effort-max");
  config.slots[0]!.defaultEffort = "high";
  expect(()=>manager.previewTakeoverDiff(config,"fixture-token")).toThrow(/Default effort/);
});
