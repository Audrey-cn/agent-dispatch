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
  expect(desktopAdapters).toHaveLength(10);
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
    model: id === "copilot" ? "dispatch/primary" : "custom-local:" + model, mcp: { note: true },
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
      providers: [first, { name: "dispatch", type: "openai", baseUrl: root + "/v1", wireApi: "completions", apiKey: key }],
      models: [firstModel, { id: "primary", provider: "dispatch", name: "Dispatch · " + model, modelId: model, wireModel: model,
        maxContextWindowTokens: 64000, maxOutputTokens: 4096 }], extra: [1, 2],
    });
  });
  it("rejects invalid models or a stale reference instead of binding it to Dispatch", () => {
    for (const raw of ['{"models":[{"provider":"unknown","id":"m"}]}', '{"providers":[{"name":"local"}]}',
      '{"providers":[],"models":null}', '{"providers":[{"name":"x","baseUrl":"url","transport":"websockets"}]}']) {
      expect(() => edit("copilot", { [path]: raw })).toThrow("invalid");
    }
    expect(() => edit("copilot", { [path]: '{"models":[{"provider":"Dispatch","id":"old"}]}' })).toThrow("conflict");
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
    expect(parseComments(text)).toMatchObject([{ name: "Local" }, { name: "Dispatch", vendor: "customendpoint",
      models: [{ id: model, apiType: "chat-completions", url: root + "/v1/chat/completions",
        contextWindow: 64000, maxOutputTokens: 4096, requestHeaders: { Authorization: "Bearer " + key } }],
    }]);
    expect(() => edit("copilot-vscode", { [vs]: '[{"name":"DISPATCH"}]' })).toThrow("conflict");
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
        providerId: "dispatch", providerName: "Dispatch", enabled: true, config: {
          group: "standard-personal", access: { type: "api-key", apiKey: key },
          api: { type: "openai-chat-completions", baseUrl: root + "/v1" },
          personalModelIds: [model], modelOrder: [model],
        },
      }] },
      modelConfigRules: { manualProviderModelRules: [rule], providerModelRules: [
        { providerId: "dispatch", modelId: model, config: { properties: { contextWindow: 64000 }, optionSpecs: { maxOutputTokens: { max: 4096 } } } },
      ] },
    } });
    const fresh = JSON.parse(edit("zcode", {}, { maxTokens: undefined, maxOutputTokens: undefined })[path]!);
    expect(fresh.config.modelConfigRules).toEqual({ providerModelRules: [], manualProviderModelRules: [] });
  });
  it("refuses unknown schemas, partial model layers and dangling rules for the reserved provider", () => {
    expect(() => edit("zcode", { [path]: '{"schemaVersion":2}' })).toThrow("unsupported");
    expect(() => edit("zcode", { [path]: '{"config":{"providerConfigRules":{"templateRules":[]}}}' })).toThrow("unsupported");
    expect(() => edit("zcode", { [path]: '{"config":{"modelConfigRules":{}}}' })).toThrow("invalid");
    const config = { modelConfigRules: { providerModelRules: [], manualProviderModelRules: [{ providerId: "dispatch" }] } };
    expect(() => edit("zcode", { [path]: JSON.stringify({ config }) })).toThrow("conflict");
  });
});

it.each(["qoder", "qoder-cn"] as const)("limits %s to account catalog guidance without opening any file", id => {
  const client = agent(id);
  expect(client.markers).toEqual(["." + id]);
  expect(client.files).toEqual([]);
  expect(client.edit).toBeUndefined();
  expect(client.hint?.zh).toMatch(/\/model.*Custom.*账号目录.*勿向供应商/);
  expect(client.hint?.en).toMatch(/\/model.*Custom.*account.*Never send/);
});

it.each(["qoder-desktop", "qoder-desktop-cn"] as const)("keeps %s independent from the CLI and user settings", id => {
  const client = agent(id);
  expect(client.kind).toBe("desktop");
  expect(client.markers?.[0]?.endsWith(id === "qoder-desktop" ? "/Qoder" : "/Qoder CN")).toBe(true);
  expect(client.markers?.some(p=>p.endsWith("/com.qoder.app.stable"))).toBe(id === "qoder-desktop");
  expect(client.files).toEqual([]);
  expect(client.edit).toBeUndefined();
  expect(client.hint?.zh).toMatch(/添加模型.*添加 Model ID.*显示名称/);
  expect(client.hint?.en).toMatch(/Add model.*Add Model ID.*display names/);
  expect(client.hint?.en).not.toContain("/model");
});

it("keeps editions separate through add and restore, refuses locked writes and leaves assisted clients alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-editions-"));
  try {
    const home = join(dir, "home"), dataDir = join(dir, "gateway"), stateDir = join(dir, "state");
    for (const adapter of desktopAdapters) mkdirSync(join(home, adapter.markers![0]!), { recursive: true });
    const cn = join(home, ".workbuddy/models.json");
    const global = join(home, ".workbuddy-ai/models.json");
    const original = '{ "models": [], "note": "private-note" }\r\n';
    writeFileSync(cn, original);
    const lock = join(home, ".zcode/v2/provider_config.json.lock");
    mkdirSync(lock);
    const slot = {
      slotId: "main", displayName: "Main", targets: [{ upstreamId: "demo", model }],
      supportsImages: false, maxTokens: 64000, maxOutputTokens: 4096,
    };
    const slots = [slot, { ...slot, slotId:"other", effortVariants:[{effort:"high" as const}] }];
    const options = { home, dataDir, stateDir, port: 23456, slots: () => slots };
    const mgr = new AgentManager(options);
    const keys = new ClientKeyStore(dataDir);
    const ids = desktopAdapters.map(a => a.id);
    const plan = mgr.preview({ ids, action: "add", model: "main" });
    expect(plan.items.filter(item => !item.ok).map(item => item.id))
      .toEqual(["zcode", "qoder", "qoder-cn", "qoder-desktop", "qoder-desktop-cn"]);
    expect(plan.items.find(row => row.id === "zcode")?.issue).toBe("busy");
    expect(JSON.stringify(plan)).not.toMatch(/private-note|mrg_/);
    expect(keys.list()).toEqual([]);
    const applied = mgr.apply(plan.id).filter(row => row.ok).map(row => row.id);
    expect(applied).toHaveLength(5);
    expect(keys.list()).toHaveLength(5);
    const token = (path: string) => JSON.parse(readFileSync(path, "utf8")).models[0].apiKey;
    expect(token(cn)).not.toEqual(token(global));
    for (const path of [cn, global]) {
      const data = JSON.parse(readFileSync(path,"utf8"));
      expect(data.models.map((m:{id:string}) => m.id)).toEqual(["main","other@effort-high"]);
      expect(data.models[1].apiKey).toBe(token(path));
    }
    expect(JSON.stringify(mgr.list())).not.toMatch(/private-note|mrg_/);
    // A removed slot must not make the installed profile impossible to restore.
    slots.pop();
    const restarted = new AgentManager(options);
    expect(restarted.apply(restarted.preview({ ids: applied, action: "restore" }).id).every(row => row.ok)).toBe(true);
    expect(readFileSync(cn, "utf8")).toBe(original);
    expect(existsSync(global)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(keys.list()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-model registries", () => {
  const second = "review/slot@effort-high";
  const catalog = [
    {model:second,maxTokens:32000,maxOutputTokens:2048},
    {model,maxTokens:64000,maxOutputTokens:4096},
  ];
  const options = {model, catalog, root, key, files:{}, action:"add"} as const;
  it("registers all Copilot wire IDs and reserves primary for the selected model", () => {
    const [path, settings] = agent("copilot").files as [string,string];
    const out = agent("copilot").edit!({...options, action:"takeover"});
    const models = JSON.parse(out[path]!).models;
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({provider:"dispatch",modelId:second,wireModel:second,maxContextWindowTokens:32000,maxOutputTokens:2048});
    expect(models[0].id).not.toMatch(/\/|primary/);
    expect(models[1]).toMatchObject({provider:"dispatch",id:"primary",modelId:model,wireModel:model});
    expect(JSON.parse(out[settings]!).model).toBe("dispatch/primary");
    const reversed = agent("copilot").edit!({...options,catalog:[...catalog].reverse()});
    expect(JSON.parse(reversed[path]!).models[1].id).toBe(models[0].id);
    const file = JSON.stringify({model:"dispatch/" + models[0].id});
    expect(() => agent("copilot").edit!({...options,files:{[settings]:file}})).toThrow("conflict");
  });
  it("registers all VS Code models with their own limits and flags invalid secondary limits", () => {
    const adapter = agent("copilot-vscode");
    const out = adapter.edit!(options);
    const [group] = parseComments(out[adapter.files[0]!]!);
    expect(group.models).toMatchObject(catalog.map(({model:id,maxTokens,maxOutputTokens}) => ({
      id,contextWindow:maxTokens,maxOutputTokens,requestHeaders:{Authorization:"Bearer " + key},
    })));
    expect(() => adapter.edit!({...options,catalog:[...catalog,{model:"no-limits"}]})).toThrow("unsupported");
  });
  it.each(["workbuddy","workbuddy-global","codebuddy"] as const)("extends %s visibility and detects collisions on every ID", id => {
    const adapter = agent(id);
    const path = adapter.files[0]!;
    const files = {[path]: JSON.stringify({availableModels:["previous","custom-local:" + model]})};
    const out = JSON.parse(adapter.edit!({...options,files})[path]!);
    expect(out.availableModels).toEqual(["previous","custom-local:" + model,second]);
    expect(out.models).toMatchObject(catalog.map(({model:id,maxTokens,maxOutputTokens}) => ({
      id,apiKey:key,maxInputTokens:maxTokens,maxOutputTokens,
    })));
    expect(new Set(out.models.map((entry:{name:string}) => entry.name)).size).toBe(2);
    const conflict = {[path]:JSON.stringify({models:[{id:"custom-local:" + second}]})};
    expect(() => adapter.edit!({...options,files:conflict})).toThrow("conflict");
    if (id === "codebuddy") {
      const settings = adapter.files[1]!;
      expect(JSON.parse(adapter.edit!({...options,action:"takeover"})[settings]!).model).toBe("custom-local:" + model);
      for (const current of [second, "custom-local:" + second]) {
        const files = {[settings]:JSON.stringify({model:current})};
        expect(() => adapter.edit!({...options,files})).toThrow("conflict");
      }
    }
  });
  it("appends one catalog to populated registries without rounding literals or changing EOLs", () => {
    const client = agent("codebuddy");
    const path = client.files[0]!;
    const text = '\uFEFF{\r\n\t"models":[{"id":"old","large":999999999999999999}],\r\n\t"availableModels":["old"]\r\n}';
    const output = client.edit!({...options, files:{[path]:text}})[path]!;
    expect(output).not.toMatch(/(?<!\r)\n/);
    expect(output).toContain("999999999999999999");
    expect(output.startsWith("\uFEFF")).toBe(true);
    const data = JSON.parse(output.slice(1));
    expect(data.availableModels).toEqual(["old",second,model]);
    expect(data.models.map((m:{id:string}) => m.id)).toEqual(data.availableModels);
  });
  it("installs ZCode model order and token rules for each model", () => {
    const adapter = agent("zcode");
    const out = JSON.parse(adapter.edit!(options)[adapter.files[0]!]!).config;
    const provider = out.providerConfigRules.providerRules[0].config;
    expect(provider.personalModelIds).toEqual([second,model]);
    expect(provider.modelOrder).toEqual([second,model]);
    expect(out.modelConfigRules.providerModelRules).toEqual(catalog.map(entry => ({
      providerId:"dispatch",modelId:entry.model,
      config:{properties:{contextWindow:entry.maxTokens}, optionSpecs:{maxOutputTokens:{max:entry.maxOutputTokens}}},
    })));
  });
});
