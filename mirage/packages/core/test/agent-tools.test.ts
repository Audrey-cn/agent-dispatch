import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import JSON5 from "json5";
import { parse as toml } from "smol-toml";
import { parse } from "yaml";
import { expect, it } from "vitest";
import type { AgentEdit } from "../src/config/agent-adapter.js";
import { AgentManager } from "../src/config/agent-manager.js";
import { toolAdapters } from "../src/config/agent-tools.js";
import { ClientKeyStore } from "../src/config/client-keys.js";

const claw = ".openclaw/openclaw.json";
const mcode = ".minimax/config.yaml";
const kimi = ".kimi-code/config.toml";
const env = ".dsh/.env";
const homePatch = ".dsh/cordis.patch.yml";
const web = ".dsh/profiles/web/cordis.patch.yml";
const desktop = ".dsh/profiles/desktop/cordis.patch.yml";
const acp = ".dsh/profiles/acp/cordis.patch.yml";
const models = ".omp/agent/models.yml";
const settings = ".omp/agent/config.yml";
const root = "http://127.0.0.1:39001";
const key = "fixture-only-key";
const model = "work.v2@effort-high";
const ref = "mirage/" + model;
const api = "openai-completions";
function edit(id: string, files: AgentEdit["files"], action: AgentEdit["action"] = "add", selected = model) {
  return toolAdapters.find(a => a.id === id)!.edit!({
    files, action, root, key, model: selected, maxTokens: 64000, maxOutputTokens: 8192,
  });
}

it("writes only the allowed home paths and rejects selectors carrying expressions", () => {
  expect(toolAdapters.map(a => a.id)).toEqual(["openclaw", "mcode", "kimi", "dsh", "omp"]);
  for (const a of toolAdapters) {
    const output = edit(a.id, {});
    for (const p of Object.keys(output)) {
      expect(a.files).toContain(p);
      expect(p).not.toMatch(/^[/\\]|\\|\.\.|credentials|auth\.json/);
    }
    expect(Object.values(output).filter(text => text.includes(key))).toHaveLength(1);
    expect(() => edit(a.id, {}, "add", "$" + "{outside}")).toThrow("unsupported");
    if (a.addOnly) expect(() => edit(a.id, {}, "takeover")).toThrow("unsupported");
    else expect(a.canAdd).toBe(true);
  }
});

it("patches OpenClaw JSON5 in place and keeps aliases, fallbacks, comments and per-agent overrides", () => {
  const old = [
    "{ // note",
    "  models: {mode: 'replace', providers: { old: {apiKey: '/*old*/',}, }, },",
    "  agents: {defaults: {model: {primary: 'old/m', fallbacks:['old/other']}, models:{'old/m':{alias:'A'}}},",
    "    entries: {bot:{model:'old/m'}}},",
    "  large: 0xFFFFFFFFFFFFABCD,",
    "}",
  ].join("\r\n");
  const files = { [claw]: old };
  const text = edit("openclaw", files, "takeover")[claw]!;
  expect(text).toContain("// note\r\n");
  expect(text).toContain("large: 0xFFFFFFFFFFFFABCD");
  expect(text).toContain("old: {apiKey: '/*old*/',}");
  const config = JSON5.parse(text);
  expect(config.models.providers.mirage).toEqual({
    api, baseUrl: root + "/v1", apiKey: key, authHeader: true,
    models: [{ id: model, name: model, contextWindow: 64000, maxTokens: 8192 }],
  });
  expect(config.agents.defaults.model).toEqual({primary: ref, fallbacks: ["old/other"]});
  expect(config.agents.defaults.models).toEqual({"old/m":{alias:"A"}, [ref]:{}});
  expect(config.agents.entries.bot.model).toBe("old/m");
  expect(JSON5.parse(edit("openclaw", files)[claw]!).agents.defaults.model.primary).toBe("old/m");
  expect(JSON.parse(edit("openclaw", {})[claw]!).agents).toBeUndefined();
  expect(JSON.parse(edit("openclaw", {}, "takeover")[claw]!).agents.defaults.model.primary).toBe(ref);
});

it("honors explicit OpenClaw policy and refuses includes, shadowed keys and native provider collisions", () => {
  const settings = "{agents:{defaults:{model:'old',modelPolicy:{allow:['mirage/*']}}}}";
  expect(JSON5.parse(edit("openclaw", {[claw]:settings}, "takeover")[claw]!).agents.defaults.model).toBe(ref);
  for (const source of [
    "{auth:{profiles:{default:{provider:'mirage'}}}}", settings.replace("mirage/*", "old/*"), "{models:{$include:'outside'}}",
    "{models:{providers:{MIRAGE:{}}}}", "{models:{},'\\u006dodels':{}}",
  ]) expect(() => edit("openclaw", {[claw]: source})).toThrow("conflict");
});

it("adds a Kimi alias without touching login or a service and switches the exact dotted alias on request", () => {
  const source = "# note\r\ndefault_model = 'prev' # retain\r\n[providers.prev.oauth]\r\nkey='oauth/test'\r\n" +
    "[models.prev]\r\nprovider='prev'\r\nmodel='old'\r\n[services.search]\r\nbase_url='mock'\r\n";
  const added = edit("kimi", {[kimi]:source})[kimi]!;
  expect(added.startsWith(source)).toBe(true);
  expect(toml(added).default_model).toBe("prev");
  const managed = edit("kimi", {[kimi]:source}, "takeover")[kimi]!;
  expect(managed).toContain('default_model = "' + ref + '" # retain\r\n');
  expect(managed).toContain(source.slice(source.indexOf("[providers.prev")));
  expect(toml(managed)).toMatchObject({
    default_model: ref, providers: {mirage: {type:"openai", base_url: root + "/v1", api_key:key}},
    models: {[ref]: {provider:"mirage", model, max_context_size:64000}},
  });
  for (const source of ["[providers.mirage]", "[models.'" + ref + "']", "[models.old]\nprovider = 'mirage'"]) {
    expect(() => edit("kimi", {[kimi]:source})).toThrow("conflict");
  }
  const multiline = 'text = """\ndefault_model = "nested"\n"""\ndefault_model = "outer"';
  expect(() => edit("kimi", {[kimi]:multiline}, "takeover")).toThrow("unsupported");
});

it("adds only a MiniMax custom provider alongside account providers and both native defaults", () => {
  const source = "defaultModel: old/x\ndefaultLightModel: old/y\ncustom_provider:\n  old: {kind: account} # old\n";
  const text = edit("mcode", {[mcode]:source})[mcode]!;
  expect(text).toContain("  old: {kind: account} # old");
  expect(parse(text)).toMatchObject({
    defaultModel: "old/x", defaultLightModel: "old/y",
    custom_provider: { old: {kind:"account"}, mirage: {
      kind:"custom", enabled:true, api, options:{baseURL:root + "/v1",apiKey:key},
      models:{[model]:{name:model,limit:{context:64000,output:8192}}},
    } },
  });
  expect(() => edit("mcode", {[mcode]:"custom_provider: {mirage: {kind: account}}"})).toThrow("conflict");
  expect(parse(edit("mcode", {[mcode]:"custom_provider:\n"})[mcode]!).custom_provider.mirage.kind).toBe("custom");
});

it("sets MiniMax's native default ref, retiring the stale context without changing light or login", () => {
  const source = "defaultModel: old/x # main\r\ndefaultLightModel: old/y\r\n" +
    "defaultModelContextWindow: 120000 # cap\r\ncustom_provider:\r\n  old: {kind: account} # old\r\n";
  const managed = edit("mcode", {[mcode]:source}, "takeover")[mcode]!;
  expect(managed).toContain("64000 # cap\r\n");
  expect(managed).toContain("  old: {kind: account} # old\r\n");
  expect(parse(managed)).toMatchObject({
    defaultModel: "custom_provider:mirage/" + model, defaultLightModel: "old/y",
    defaultModelContextWindow: 64000, custom_provider: {mirage: {api, options:{baseURL:root + "/v1",apiKey:key}}},
  });
  expect(parse(edit("mcode", {[mcode]:source})[mcode]!).defaultModelContextWindow).toBe(120000);
  const fresh = parse(edit("mcode", {}, "takeover")[mcode]!);
  expect(fresh.defaultModel).toBe("custom_provider:mirage/" + model);
  expect(fresh.defaultModelContextWindow).toBeUndefined();
  for (const bad of ["defaultModel: {}", "custom_provider: {mirage: {}}", "defaultModelContextWindow: auto"]) {
    expect(() => edit("mcode", {[mcode]:bad}, "takeover")).toThrow("conflict");
  }
});

it("shares a unique DSH reference across web, desktop and existing optional profiles only", () => {
  const source = "- id: llm-pi-ai\n  config:\n    retryPolicy: {mode: normal}\n    providers:\n      old: {apiKeyEnv: EXISTING} # keep\n";
  const vars = "# original\r\nEXISTING=fixture\r\n";
  const other = "- id: other\n  config:\n    value: !!js process.env.TEST_VALUE\n";
  const output = edit("dsh", {[env]:vars,[web]:source,[acp]:other,[homePatch]:"[]"});
  expect(Object.keys(output).sort()).toEqual([env,web,desktop,acp].sort());
  expect(output[env]!.endsWith(vars)).toBe(true);
  const name = output[env]!.split("=")[0]!;
  expect(name).toMatch(/^MIRAGE_DSH_API_KEY_[A-F0-9]{24}$/);
  expect(output[env]).toBe(name + "=" + key + "\r\n" + vars);
  for (const path of [web,desktop,acp]) {
    expect(output[path]).not.toContain(key);
    expect(parse(output[path]!, {logLevel:"silent"})[0].config.providers.mirage).toEqual({
      displayName:"Mirage", api, baseURL: root + "/v1", apiKeyEnv:name,
      models:[{id:model,name:model,contextWindow:64000,maxTokens:8192}],
    });
  }
  expect(output[web]).toContain("      old: {apiKeyEnv: EXISTING} # keep");
  expect(output[acp]).toContain(other);
  expect(() => edit("dsh", {[web]:other.replace("other","llm-pi-ai")})).toThrow("unsupported");
  for (const files of [
    {[homePatch]:source}, {[desktop]:source.replace("old:", "mirage:")}, {[web]:source + source},
    {[env]:output[env]}, {[web]:"- id: llm-pi-ai\n  disabled: true"},
  ]) expect(() => edit("dsh", files)).toThrow("conflict");
});

it("sets DSH defaults for fresh sessions without changing unrelated profile overrides", () => {
  const headless = ".dsh/profiles/headless/cordis.patch.yml";
  const defaults = "- id: agent-default-model\n  config:\n    provider: old # keep\n    model: legacy\n";
  const routes = "- id: llm-pi-ai\n  config:\n    providers: {old: {apiKeyEnv: ORIGINAL}}\n";
  const files = {[web]:defaults, [desktop]:routes + defaults, [acp]:routes};
  const added = edit("dsh", files);
  expect(added[web]).toContain(defaults);
  expect(added[headless]).toBeUndefined();
  const managed = edit("dsh", files, "takeover");
  expect(managed[web]).toContain("# keep");
  expect(managed[desktop]).toContain("old: {apiKeyEnv: ORIGINAL}");
  expect(edit("dsh", {})[acp]).toBeUndefined();
  expect(parse(edit("dsh", {}, "takeover")[acp]!)).toContainEqual({id:"acp", config:{provider:"mirage", model}});
  for (const path of [web, desktop, headless, acp]) {
    const rows = parse(managed[path]!);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({id:path === acp ? "acp" : "agent-default-model", config:{provider:"mirage", model}});
    expect(rows).toContainEqual(expect.objectContaining({id:"llm-pi-ai"}));
    expect(managed[path]).not.toContain(key);
  }
  for (const conflicts of [
    {[homePatch]:defaults}, {[web]:defaults + defaults}, {[desktop]:defaults + "  disabled: true\n"},
    {[homePatch]:defaults.replace("agent-default-model", "acp"), [acp]:"[]"},
    {[web]:defaults + "    reasoningEffort: high\n"}, {[headless]:routes.replace("old:", "mirage:")},
  ]) expect(() => edit("dsh", conflicts, "takeover")).toThrow("conflict");
  expect(() => edit("dsh", {[web]:defaults.replace("legacy","!!js x")}, "takeover")).toThrow("unsupported");
});

it("removes newly created empty DSH profiles on full restore", () => {
  const dir = mkdtempSync(join(tmpdir(),"dsh-profiles-"));
  try {
    const home = join(dir,"home");
    mkdirSync(home);
    const manager = new AgentManager({home, dataDir:join(dir,"data"), stateDir:join(dir,"state"),
      port:39001, installed:a => a.id === "dsh", slots:()=>[{slotId:"work", displayName:"Work",
        targets:[{upstreamId:"test",model:"x"}], supportsImages:false, maxTokens:64000,maxOutputTokens:8192}]});
    const take = manager.preview({ids:["dsh"],action:"takeover",model:"work"});
    expect(manager.apply(take.id)[0]?.ok).toBe(true);
    expect(existsSync(join(home,".dsh/profiles/headless/cordis.patch.yml"))).toBe(true);
    expect(existsSync(join(home,acp))).toBe(true);
    expect(manager.apply(manager.preview({ids:["dsh"],action:"restore"}).id)[0]?.ok).toBe(true);
    expect(existsSync(join(home,".dsh"))).toBe(false);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it("uses the native OMP extension, preserves other roles and observes model scopes", () => {
  const otherModels = models.replace(".yml",".yaml");
  const otherConfig = settings.replace(".yml",".yaml");
  const files = {
    [otherModels]: "providers: {other: {apiKey: old}} # models\n",
    [otherConfig]: "enabledModels: ['mirage/*']\nmodelRoles:\n  default: old/x # user\n  plan: old/y\n",
  };
  expect(Object.keys(edit("omp",files))).toEqual([otherModels]);
  const managed = edit("omp",files,"takeover");
  expect(parse(managed[otherModels]!)).toMatchObject({providers:{
    other:{apiKey:"old"}, mirage:{api, baseUrl:root + "/v1", apiKey:key, authHeader:true, models:[{id:model}]},
  }});
  expect(parse(managed[otherConfig]!).modelRoles).toEqual({default:ref, plan:"old/y"});
  expect(managed[otherConfig]).toContain(" # user\n  plan: old/y");
  for (const bad of [
    {...files,[models]:"{}"}, {".omp/agent/models.json":"{}"}, {[models]:"providers: {mirage: {}}"},
    {[settings]:"disabledProviders: [mirage]"}, {[settings]:"enabledModels: ['other/*']"},
  ]) expect(() => edit("omp",bad,"takeover")).toThrow("conflict");
});

it("rejects ambiguous YAML and never includes the parser source in diagnostics", () => {
  for (const bad of ["custom_provider: &alias {}\nother: *alias", "custom_provider: {<<: {}}", "---\n{}\n---\n{}"]) {
    expect(() => edit("mcode",{[mcode]:bad})).toThrow(/^(unsupported|invalid)$/);
  }
  for (const [app,path] of [["mcode",mcode], ["kimi",kimi], ["openclaw",claw], ["omp",models], ["dsh",web]] as const) {
    expect(() => edit(app,{[path]:"{DO_NOT_PRINT: ["})).toThrow(/^invalid$/);
  }
});

it("checks native locks, persists scoped keys and restores every original byte using the manager", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-adapters-"));
  try {
    const home = join(dir,"home");
    const dataDir = join(dir,"data");
    const original = {[claw]:"{ /*note*/ }", [mcode]:"# old\n", [env]:"SENTINEL=private\r\n",
      [kimi]:"default_model = 'prev'\r\n", [web]:"[]\n", [models]:"providers: {}\n"};
    for (const [name, text] of Object.entries(original)) {
      mkdirSync(dirname(join(home,name)), {recursive:true});
      writeFileSync(join(home,name),text);
    }
    const manager = new AgentManager({home, dataDir, stateDir:join(dir,"state"), port:39001,
      slots:()=>[{slotId:"work.v2", displayName:"Work", targets:[{upstreamId:"test",model:"x"}],
        effortVariants:[{effort:"high"}], supportsImages:false, maxTokens:64000,maxOutputTokens:8192}]});
    const keys = new ClientKeyStore(dataDir);
    for (const adapter of toolAdapters) {
      const ids = [adapter.id];
      const request = {ids,action:"add" as const,model};
      if (adapter.locks?.length) {
        const lock = join(home,adapter.locks[0]!);
        mkdirSync(lock,{recursive:true});
        expect(manager.preview(request).items[0]?.issue).toBe("busy");
        rmSync(lock,{recursive:true});
      }
      const plan = manager.preview(request);
      expect(JSON.stringify(plan)).not.toContain("SENTINEL");
      expect(manager.apply(plan.id)[0]?.ok).toBe(true);
      if (adapter.canAdd) expect(manager.apply(manager.preview({...request,action:"takeover"}).id)[0]?.ok).toBe(true);
      expect(keys.list()).toMatchObject([{slotIds:["work.v2"]}]);
      const active = manager.list().find(a => a.id === adapter.id)!;
      const issued = active.files.flatMap(name => readFileSync(join(home,name),"utf8").match(/mrg_[a-zA-Z0-9_-]+/g) ?? []);
      expect(issued).toHaveLength(1);
      expect(keys.authenticate(issued[0])).toMatchObject({id:active.keyId,slotIds:["work.v2"]});
      if (adapter.canAdd) {
        const undo = manager.preview({ids, action:"restore"});
        expect(undo.items[0]?.restoreToAdded).toBe(true);
        expect(manager.apply(undo.id)[0]?.ok).toBe(true);
        expect(manager.list().find(a => a.id === adapter.id)?.state).toBe("added");
        expect(keys.list()).toHaveLength(1);
      }
      expect(manager.apply(manager.preview({ids, action:"restore"}).id)[0]?.ok).toBe(true);
      expect(keys.list()).toHaveLength(0);
      expect(keys.authenticate(issued[0])).toBeUndefined();
      for (const name of adapter.files) {
        const old = (original as Record<string,string>)[name];
        const path = join(home,name);
        if (old === undefined) expect(existsSync(path)).toBe(false);
        else expect(readFileSync(path,"utf8")).toBe(old);
      }
    }
  } finally { rmSync(dir,{recursive:true, force:true}); }
});
