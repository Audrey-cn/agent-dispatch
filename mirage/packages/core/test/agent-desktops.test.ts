import { describe, expect, it } from "vitest";
import { parse as jsonc, type ParseError } from "jsonc-parser";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEdit } from "../src/config/agent-adapter.js";
import type { AgentId } from "../src/config/agent-api.js";
import { desktopAdapters } from "../src/config/agent-desktops.js";
import { AgentManager } from "../src/config/agent-manager.js";
import { ClientKeyStore } from "../src/config/client-keys.js";

const root = "http://127.0.0.1:23456";
const key = "mrg_" + "1".repeat(24) + "_" + "x".repeat(43);
const model = "chat/fast";
const agent = (id: AgentId) => desktopAdapters.find(item => item.id === id)!;
function edit(id: AgentId, files: AgentEdit["files"] = {}, options: Partial<AgentEdit> = {}) {
  const before = structuredClone(files);
  const client = agent(id);
  const result = client.edit!({ action: "add", root, key, model, maxTokens: 64000, maxOutputTokens: 4096, files, ...options });
  expect(files).toEqual(before);
  expect(Object.keys(result).every(name => client.files.includes(name))).toBe(true);
  expect(Object.values(result).join("").split(key)).toHaveLength(2);
  return result;
}
function parseComments(text: string) {
  const errors: ParseError[] = [];
  const result = jsonc(text.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  expect(errors).toEqual([]);
  return result;
}

it("uses independent, fixed user-level model files and never targets account storage", () => {
  expect(desktopAdapters).toHaveLength(8);
  const files = desktopAdapters.flatMap(a => a.files);
  expect(files).toHaveLength(8);
  expect(new Set(files).size).toBe(files.length);
  for (const path of files) {
    expect(path).not.toMatch(/^[/\\]|:|\.\.|auth|credential|session|storage|login/i);
    expect(path).toMatch(/\/(models|settings|providers|chatLanguageModels|provider_config)\.json$/);
  }
});

it.each(desktopAdapters.filter(a => a.edit).map(a => a.id))("is deterministic and refuses collisions and ambiguous documents for %s", id => {
  const client = agent(id);
  const path = client.files[0]!;
  const out = edit(id);
  expect(out).toEqual(edit(id));
  expect(Object.keys(out)).toEqual([path]);
  expect(() => edit(id, out)).toThrow("conflict");
  expect(() => edit(id, { [path]: "[" })).toThrow("invalid");
  expect(() => edit(id, { [path]: '{"x":{"a":1,"\\u0061":2}}' })).toThrow("conflict");
  expect(() => edit(id, {}, { model: "$" + "{USER}" })).toThrow("unsupported");
  if (client.addOnly) expect(() => edit(id, {}, { action: "takeover" })).toThrow("unsupported");
});

it.each(["copilot", "codebuddy"] as const)("updates only %s's model setting on takeover", id => {
  const [path, settings] = agent(id).files as [string, string];
  const input = { [settings]: '\uFEFF{\r\n // keep\r\n "model":"user-default", "mcp":{"note":true},\r\n}\r\n' };
  expect(agent(id).canAdd).toBe(true);
  const add = edit(id, input);
  expect(Object.keys(add)).toEqual([path]);
  const out = edit(id, input, { action: "takeover" });
  expect(out[path]).toBe(add[path]);
  expect(out[settings]).toContain("// keep");
  expect(out[settings]).not.toMatch(/(?<!\r)\n/);
  expect(out[settings]!.startsWith("\uFEFF")).toBe(true);
  expect(parseComments(out[settings]!)).toEqual({
    model: id === "copilot" ? "mirage/primary" : "custom-local:" + model, mcp: { note: true },
  });
  expect(() => edit(id, { [settings]: '{"model":{}}' }, { action: "takeover" })).toThrow("conflict");
  expect(() => edit(id, { [settings]: "[]" })).toThrow("invalid");
  expect(() => edit(id, { [settings]: out[settings] })).toThrow("conflict");
  if (id === "codebuddy") expect(() => edit(id, { [settings]: JSON.stringify({ model }) })).toThrow("conflict");
});

describe("Copilot", () => {
  const path = ".copilot/providers.json";
  it("sets the wire model independently of the picker ID and preserves unrelated providers", () => {
    const first = { name: "local", type: "openai", baseUrl: "http://127.0.0.1:1", headers: { mine: "kept" } };
    const firstModel = { provider: "local", id: "primary" };
    const input = { [path]: JSON.stringify({ providers: [first], models: [firstModel], extra: [1, 2] }) };
    expect(JSON.parse(edit("copilot", input)[path]!)).toEqual({
      providers: [first, { name: "mirage", type: "openai", baseUrl: root + "/v1", wireApi: "completions", apiKey: key }],
      models: [firstModel, { id: "primary", provider: "mirage", name: "Mirage · " + model, modelId: model, wireModel: model,
        maxContextWindowTokens: 64000, maxOutputTokens: 4096 }], extra: [1, 2],
    });
  });
  it("rejects invalid models or a stale reference instead of binding it to Mirage", () => {
    for (const raw of ['{"models":[{"provider":"unknown","id":"m"}]}', '{"providers":[{"name":"local"}]}',
      '{"providers":[],"models":null}', '{"providers":[{"name":"x","baseUrl":"url","transport":"websockets"}]}']) {
      expect(() => edit("copilot", { [path]: raw })).toThrow("invalid");
    }
    expect(() => edit("copilot", { [path]: '{"models":[{"provider":"Mirage","id":"old"}]}' })).toThrow("conflict");
  });
  it("appends to the default VS Code JSONC profile without replacing existing groups", () => {
    const vs = agent("copilot-vscode").files[0]!;
    const dir = process.platform === "darwin" ? "Library/Application Support" : process.platform === "win32" ? "AppData/Roaming" : ".config";
    expect(vs).toBe(dir + "/Code/User/chatLanguageModels.json");
    const before = '\uFEFF[\r\n  // keep\r\n  {"vendor":"user","name":"Local","big":999999999999999999},\r\n]\r\n';
    const text = edit("copilot-vscode", { [vs]: before })[vs]!;
    expect(text).toContain("999999999999999999");
    expect(text).toContain("// keep");
    expect(text).not.toMatch(/(?<!\r)\n/);
    expect(parseComments(text)).toMatchObject([{ name: "Local" }, { name: "Mirage", vendor: "customendpoint",
      models: [{ id: model, apiType: "chat-completions", url: root + "/v1/chat/completions",
        contextWindow: 64000, maxOutputTokens: 4096, requestHeaders: { Authorization: "Bearer " + key } }],
    }]);
    expect(() => edit("copilot-vscode", { [vs]: '[{"name":"MIRAGE"}]' })).toThrow("conflict");
    expect(() => edit("copilot-vscode", { [vs]: "{}" })).toThrow("invalid");
    expect(() => edit("copilot-vscode", {}, { maxTokens: 4096 })).toThrow("unsupported");
  });
});

it.each([
  ["workbuddy", ".workbuddy"], ["workbuddy-global", ".workbuddy-ai"], ["codebuddy", ".codebuddy"],
] as const)("isolates %s models and appends only to existing nonempty visibility lists", (id, dir) => {
  const path = dir + "/models.json";
  expect(agent(id).markers).toEqual([dir]);
  const existing = { id: "keep", vendor: "first", apiKey: "untouched", customMetadata: true };
  for (const visible of [undefined, [], ["keep"], ["keep", "custom-local:" + model]]) {
    const before = { models: [existing], availableModels: visible, other: "kept" };
    const raw = edit(id, { [path]: JSON.stringify(before), ".unrelated/models.json": "unreadable" })[path]!;
    const parsed = JSON.parse(raw);
    expect(parsed.models).toMatchObject([existing, {
      id: model, apiKey: key, url: root + "/v1/chat/completions", maxInputTokens: 64000, maxOutputTokens: 4096,
    }]);
    expect(parsed.other).toBe("kept");
    expect(parsed.availableModels).toEqual(visible?.length === 1 ? ["keep", model] : visible);
  }
  for (const raw of ['{"models":{}}', '{"models":[],"availableModels":false}', '{"models":[],}', '{/* comment */}']) {
    expect(() => edit(id, { [path]: raw })).toThrow("invalid");
  }
  expect(() => edit(id, { [path]: '{"models":[{"id":"custom-local:chat/fast"}]}' })).toThrow("conflict");
  expect(() => edit(id, {}, { model: "custom-local:fast" })).toThrow("unsupported");
});

describe("ZCode", () => {
  const path = ".zcode/v2/provider_config.json";
  it("respects the v1 personal layer and keeps manual overrides and existing order", () => {
    expect(agent("zcode").locks).toEqual([path + ".lock"]);
    const provider = { providerId: "other", config: { enabled: true } };
    const rule = { providerId: "other", modelId: "old", config: { enabled: false } };
    const config = {
      providerConfigRules: { providerRules: [provider], providerOrder: ["other"] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [rule] },
    };
    const out = JSON.parse(edit("zcode", { [path]: JSON.stringify({ schemaVersion: 1, config }) })[path]!);
    expect(out).toEqual({ schemaVersion: 1, config: {
      providerConfigRules: { providerOrder: ["other"], providerRules: [provider, {
        providerId: "mirage", providerName: "Mirage", enabled: true, config: {
          group: "standard-personal", access: { type: "api-key", apiKey: key },
          api: { type: "openai-chat-completions", baseUrl: root + "/v1" },
          personalModelIds: [model], modelOrder: [model],
        },
      }] },
      modelConfigRules: { manualProviderModelRules: [rule], providerModelRules: [
        { providerId: "mirage", modelId: model, config: { properties: { contextWindow: 64000 }, optionSpecs: { maxOutputTokens: { max: 4096 } } } },
      ] },
    } });
    const fresh = JSON.parse(edit("zcode", {}, { maxTokens: undefined, maxOutputTokens: undefined })[path]!);
    expect(fresh.config.modelConfigRules).toEqual({ providerModelRules: [], manualProviderModelRules: [] });
  });
  it("refuses unknown schemas, partial model layers and dangling rules for the reserved provider", () => {
    expect(() => edit("zcode", { [path]: '{"schemaVersion":2}' })).toThrow("unsupported");
    expect(() => edit("zcode", { [path]: '{"config":{"providerConfigRules":{"templateRules":[]}}}' })).toThrow("unsupported");
    expect(() => edit("zcode", { [path]: '{"config":{"modelConfigRules":{}}}' })).toThrow("invalid");
    const config = { modelConfigRules: { providerModelRules: [], manualProviderModelRules: [{ providerId: "mirage" }] } };
    expect(() => edit("zcode", { [path]: JSON.stringify({ config }) })).toThrow("conflict");
  });
});

it.each(["qoder", "qoder-cn"] as const)("limits %s to account catalog guidance without opening any file", id => {
  const client = agent(id);
  expect(client.markers).toEqual(["." + id]);
  expect(client.files).toEqual([]);
  expect(client.edit).toBeUndefined();
  expect(client.hint?.zh).toMatch(/\/model.*Custom.*OpenCode/);
  expect(client.hint?.en).toMatch(/\/model.*Custom.*OpenCode/);
});

it("keeps editions separate through add and restore, refuses locked writes and leaves assisted clients alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "mirage-editions-"));
  try {
    const home = join(dir, "home"), dataDir = join(dir, "gateway"), stateDir = join(dir, "state");
    for (const adapter of desktopAdapters) mkdirSync(join(home, adapter.markers![0]!), { recursive: true });
    const cn = join(home, ".workbuddy/models.json");
    const global = join(home, ".workbuddy-ai/models.json");
    const original = '{ "models": [], "note": "private-note" }\r\n';
    writeFileSync(cn, original);
    const lock = join(home, ".zcode/v2/provider_config.json.lock");
    mkdirSync(lock);
    const mgr = new AgentManager({ home, dataDir, stateDir, port: 23456, slots: () => [{
      slotId: "main", displayName: "Main", targets: [{ upstreamId: "demo", model }],
      supportsImages: false, maxTokens: 64000, maxOutputTokens: 4096,
    }] });
    const keys = new ClientKeyStore(dataDir);
    const ids = desktopAdapters.map(a => a.id);
    const plan = mgr.preview({ ids, action: "add", model: "main" });
    expect(plan.items.filter(item => !item.ok).map(item => item.id)).toEqual(["zcode", "qoder", "qoder-cn"]);
    expect(plan.items.find(row => row.id === "zcode")?.issue).toBe("busy");
    expect(JSON.stringify(plan)).not.toMatch(/private-note|mrg_/);
    expect(keys.list()).toEqual([]);
    const applied = mgr.apply(plan.id).filter(row => row.ok).map(row => row.id);
    expect(applied).toHaveLength(5);
    expect(keys.list()).toHaveLength(5);
    const token = (path: string) => JSON.parse(readFileSync(path, "utf8")).models[0].apiKey;
    expect(token(cn)).not.toEqual(token(global));
    expect(JSON.stringify(mgr.list())).not.toMatch(/private-note|mrg_/);
    expect(mgr.apply(mgr.preview({ ids: applied, action: "restore" }).id).every(row => row.ok)).toBe(true);
    expect(readFileSync(cn, "utf8")).toBe(original);
    expect(existsSync(global)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(keys.list()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
