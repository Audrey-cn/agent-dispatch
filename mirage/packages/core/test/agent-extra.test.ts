import { describe, expect, it } from "vitest";
import { parse as jsonc } from "jsonc-parser";
import { parse as yaml } from "yaml";
import { parse as toml } from "smol-toml";
import { extraAdapters } from "../src/config/agent-extra.js";
import type { AgentFiles } from "../src/config/agent-adapter.js";
import type { AgentId } from "../src/config/agent-api.js";

const root = "http://127.0.0.1:23456";
const key = "mrg_" + "1".repeat(24) + "_" + "x".repeat(43);
const model = "claude-sonnet-4-5";
const agent = (id: AgentId) => extraAdapters.find(a => a.id === id)!;
function edit(id: AgentId, files: AgentFiles = {}, action: "add" | "takeover" = "takeover", name = model) {
  const before = structuredClone(files);
  const result = agent(id).edit!({ files, action, root, key, model: name, maxTokens: 65536, maxOutputTokens: 4096 });
  expect(files).toEqual(before);
  expect(Object.keys(result).every(path => agent(id).files.includes(path))).toBe(true);
  expect(Object.values(result).filter(text => text.includes(key))).toHaveLength(1);
  return result;
}

it.each(extraAdapters.map(a => a.id))("only writes declared home-relative files for %s", id => {
  const adapter = agent(id);
  expect(adapter.canAdd).toBe(true);
  expect(adapter.files.every(p => !p.startsWith("/") && !p.includes(".."))).toBe(true);
  for (const action of ["add", "takeover"] as const) {
    const output = edit(id, {}, action);
    expect(output).toEqual(edit(id, {}, action));
    expect(() => edit(id, output, action)).toThrow("conflict");
  }
});

describe("OpenCode", () => {
  const [json, comments] = agent("opencode").files as [string, string];
  it("preserves V1 JSONC comments, original default on add, CRLF, BOM and other providers", () => {
    const raw = '\uFEFF{\r\n // CUSTOM\r\n "provider": {"mine":{"options":{"apiKey":"original"}}},\r\n "model":"mine/m", "small_model":"mine/s",\r\n}\r\n';
    const out = edit("opencode", { [comments]: raw }, "add");
    expect(Object.keys(out)).toEqual([comments]);
    const text = out[comments]!;
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("// CUSTOM");
    expect(text).not.toMatch(/(?<!\r)\n/);
    expect(jsonc(text.slice(1))).toMatchObject({
      model: "mine/m", small_model: "mine/s", provider: {
        mine: { options: { apiKey: "original" } },
        mirage: { npm: "@ai-sdk/openai-compatible", options: { baseURL: root + "/v1", apiKey: key } },
      },
    });
  });
  it("writes native providers and changes only the primary model on takeover", () => {
    const before = { providers: { mine: { name: "Mine" } }, model: "mine/a", small_model: "mine/b", mcp: { x: {} } };
    const result = JSON.parse(edit("opencode", { [json]: JSON.stringify(before) })[json]!);
    expect(result).toMatchObject({ ...before, model: "mirage/" + model, providers: {
      ...before.providers, mirage: { package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: root + "/v1", apiKey: key },
        models: { [model]: { modelID: model, limit: { context: 65536, output: 4096 } } } },
    } });
  });
  it("refuses duplicate keys, other providers named Mirage, conflicting files and endpoint interpolation", () => {
    for (const raw of ['{"provider":{},"provider":{}}','{"provider":{"MIRAGE":{}},"providers":{}}',
      '{"enabled_providers":["only"]}','{"disabled_providers":["mirage"]}']) {
      expect(() => edit("opencode", { [json]: raw })).toThrow("conflict");
    }
    expect(() => edit("opencode", { [comments]: "{}", [json]: "{}" })).toThrow("conflict");
    expect(() => edit("opencode", { [json]: '{"providers":[]}' })).toThrow("invalid");
    expect(() => edit("opencode", {}, "takeover", "{file:other}")).toThrow("unsupported");
  });
});

it("adds the shared Pi registry independently of Pi's startup selection", () => {
  const [registry, settings] = agent("pi").files as [string, string];
  const files = { [registry]: '{"providers":{"x":{}},/* keep */}', [settings]: '{"theme":"dark","defaultModel":"old"}' };
  expect(Object.keys(edit("pi", files, "add"))).toEqual([registry]);
  const result = edit("pi", files);
  expect(result[registry]).toContain("/* keep */");
  expect(jsonc(result[registry]!)).toMatchObject({ providers: { x:{}, mirage: {
    api: "openai-completions", apiKey: key, authHeader: true, baseUrl: root + "/v1",
    models: [{id:model,contextWindow:65536,maxTokens:4096}],
  } } });
  expect(JSON.parse(result[settings]!)).toEqual({ theme:"dark",defaultProvider:"mirage",defaultModel:model });
  expect(() => edit("pi", { [settings]: "[]" })).toThrow("invalid");
  expect(() => edit("pi", { [settings]: '{"enabledModels":["old/*"]}' })).toThrow("conflict");
  expect(() => edit("pi", { [settings]: '{"enabledModels":["mirage/*"]}' })).not.toThrow();
});

describe("Hermes", () => {
  const path = agent("hermes").files[0]!;
  it("keeps legacy providers and unknown model settings on older installations", () => {
    const existing = "_config_version: 11\ncustom_providers:\n  - name: old\n    api_key: original\nmodel:\n  provider: old\n  default: old\n  context_length: 2048\n  base_url: https://old.invalid\n# keep\n";
    const raw = edit("hermes", {[path]:existing})[path]!;
    expect(raw).toContain("# keep");
    expect(yaml(raw)).toMatchObject({
      _config_version:11,
      custom_providers: [{name:"old",api_key:"original"},{name:"mirage",api_key:key,base_url:root+"/v1",model}],
      model:{provider:"custom:mirage",default:model,context_length:2048,base_url:root+"/v1"},
    });
    const unversioned = yaml(edit("hermes",{[path]:"model: old\n"})[path]!);
    expect(unversioned.custom_providers[0].name).toBe("mirage");
    expect(unversioned.model).toMatchObject({provider:"custom:mirage",default:model});
  });
  it("extends a modern registry without changing the selected model or unrelated configuration on add", () => {
    const input = "_config_version: 57\nmodel:\n  default: old\nproviders:\n  team:\n    key_env: OLD_KEY\nmemory:\n  enabled: false\nother: yes\n";
    const raw = edit("hermes",{[path]:input},"add","yes")[path]!;
    expect(raw).toContain('"yes"');
    expect(raw).toContain('other: yes');
    expect(yaml(raw)).toMatchObject({
      _config_version:57,model:{default:"old"},memory:{enabled:false},
      providers:{team:{key_env:"OLD_KEY"},mirage:{api:root+"/v1",api_key:key,transport:"chat_completions",default_model:"yes"}},
    });
  });
  it("suspends legacy model key references only during takeover without resolving them", () => {
    const input = "_config_version: 57\nmodel:\n  provider: custom:old\n  default: old\n  key_env: OLD_KEY\n  base_url: https://example.invalid\n  api_mode: responses\nproviders:\n  old:\n    key_env: OLD_KEY\n";
    const added = yaml(edit("hermes", {[path]:input}, "add")[path]!);
    expect(added.model.key_env).toBe("OLD_KEY");
    const managed = yaml(edit("hermes", {[path]:input})[path]!);
    expect(managed.model).not.toHaveProperty("key_env");
    expect(managed.model).toMatchObject({provider:"custom:mirage",base_url:root+"/v1",api_mode:"chat_completions"});
    expect(managed.providers.old.key_env).toBe("OLD_KEY");
    for (const value of ["key_env: [KEY]", "key_cmd: command", "openai_runtime: codex_app_server"]) {
      expect(() => edit("hermes", {[path]:"model:\n  "+value})).toThrow("conflict");
    }
  });
  it("does not expand YAML aliases or permit ambiguous credentials", () => {
    for (const raw of ["model: [", "model: a\nmodel: b", "model: !custom x", "providers: []", "custom_providers: {}"]) {
      expect(() => edit("hermes", {[path]:raw})).toThrow("invalid");
    }
    for (const raw of ["model:\n  api_key: mine", "providers:\n  mine:\n    name: Mirage",
      "custom_providers:\n  - name: MIRAGE"]) {
      expect(() => edit("hermes", {[path]:raw})).toThrow("conflict");
    }
    expect(() => edit("hermes",{[path]:"model: &m {default: old}\nother: *m\n"})).toThrow("unsupported");
    expect(() => edit("hermes",{},"add","{REMOTE}")).toThrow("unsupported");
  });
});

describe("Grok Build", () => {
  const path = agent("grokbuild").files[0]!;
  it("appends a profile and retains comments, other model declarations and large integer literals", () => {
    const raw = '# comment\r\nlarge = 9223372036854775807\r\n[models]\r\ndefault = "old" # note\r\n[model.old]\r\nname = "Old"\r\n';
    const added = edit("grokbuild",{[path]:raw},"add")[path]!;
    expect(added.startsWith(raw)).toBe(true);
    const selected = edit("grokbuild",{[path]:raw})[path]!;
    expect(selected.startsWith(raw.replace('default = "old"', 'default = "mirage"'))).toBe(true);
    expect(toml(selected,{integersAsBigInt:"asNeeded"})).toMatchObject({
      large:9223372036854775807n,models:{default:"mirage"},model:{old:{name:"Old"},mirage:{
        model,name:"Mirage",api_backend:"chat_completions",base_url:root+"/v1",api_key:key,
        context_window:65536,max_completion_tokens:4096,
      }},
    });
  });
  it("respects allowlists and never edits a misleading header inside a multiline string", () => {
    expect(() => edit("grokbuild",{[path]:'[models]\nallowed_models = ["other"]'})).toThrow("conflict");
    expect(() => edit("grokbuild",{[path]:'note = """\n[models]\ndefault = "text"\n"""\n[models]\ndefault = "old"\n'})).toThrow("unsupported");
    expect(() => edit("grokbuild",{[path]:'[models]\n{'})).toThrow("invalid");
  });
});

describe("Claude Desktop", () => {
  const [normal, third, meta, profile] = agent("claude-desktop").files as [string,string,string,string];
  const files = {
    [normal]:'{"deploymentMode":"1p","mcpServers":{"old":{}}}', [third]:'{"theme":"dark"}',
    [meta]:'{"entries":[{"id":"old","name":"Old"}],"appliedId":"old","version":2}',
  };
  it("keeps the current profile active on add and switches both modes on takeover", () => {
    const added = edit("claude-desktop",files,"add");
    expect(Object.keys(added).sort()).toEqual([meta,profile].sort());
    expect(JSON.parse(added[meta]!).appliedId).toBe("old");
    expect(JSON.parse(added[profile]!)).toMatchObject({ inferenceProvider: "gateway", inferenceModels: [model] });
    const result = edit("claude-desktop",files);
    expect(JSON.parse(result[normal]!)).toEqual({deploymentMode:"3p",mcpServers:{old:{}}});
    expect(JSON.parse(result[third]!)).toEqual({theme:"dark",deploymentMode:"3p"});
    const metadata = JSON.parse(result[meta]!);
    expect(metadata.entries).toEqual([{id:"old",name:"Old"},{id:metadata.appliedId,name:"Mirage"}]);
    expect(profile.endsWith(metadata.appliedId + ".json")).toBe(true);
    expect(JSON.parse(result[profile]!)).toEqual({
      inferenceProvider:"gateway",inferenceGatewayBaseUrl:root,inferenceGatewayAuthScheme:"bearer",
      inferenceGatewayApiKey:key,inferenceModels:[model],
    });
  });
  it("rejects unsupported routes, managed settings and pre-existing Mirage profiles", () => {
    for (const name of ["general", "claude-sonnet-", "claude-opus-4[1m]", "claude-opus-4@high"]) {
      expect(() => edit("claude-desktop",files,"takeover",name)).toThrow("unsupported");
      expect(() => edit("claude-desktop",files,"add",name)).toThrow("unsupported");
    }
    for (const input of [{[normal]:'{"enterpriseConfig":{"inferenceProvider":"gateway"}}'},
      {[third]:'{"managedSettings":{}}'},{[profile]:"{}"},{[meta]:'{"entries":[{"name":"Mirage"}]}'}]) {
      expect(() => edit("claude-desktop",input)).toThrow("conflict");
    }
    expect(() => edit("claude-desktop",{[meta]:'{"entries":null}'})).toThrow("invalid");
  });
});
