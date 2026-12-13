import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const dataDir = mkdtempSync(join(tmpdir(), "mirage-takeover-"));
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

it("does not remove a config changed outside Mirage after a missing-file takeover", () => {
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
