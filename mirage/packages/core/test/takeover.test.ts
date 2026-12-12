import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
