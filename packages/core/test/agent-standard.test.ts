import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parse as jsonc, type ParseError } from "jsonc-parser";
import { parse as toml } from "smol-toml";
import { expect, it } from "vitest";
import type { AgentEdit } from "../src/config/agent-adapter.js";
import { standardAdapters } from "../src/config/agent-standard.js";
import { ClientKeyStore } from "../src/config/client-keys.js";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS, type ModelSlot } from "../src/index.js";

const claude = ".claude/settings.json";
const codex = ".codex/config.toml";
const env = ".gemini/.env";
const gemini = ".gemini/settings.json";
const root = "http://127.0.0.1:18997";
const model = "work@effort-high";
const key = "mrg_" + "a".repeat(24) + "_" + "b".repeat(43);

function edit(id: string, files: AgentEdit["files"] = {}, options: Partial<AgentEdit> = {}) {
  const adapter = standardAdapters.find(a => a.id === id)!;
  const result = adapter.edit!({ files, root, model, key, action: "takeover", ...options });
  for (const path of Object.keys(result)) expect(adapter.files).toContain(path);
  return result;
}

function settings(text: string) {
  const errors: ParseError[] = [];
  const parsed = jsonc(text.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  expect(errors).toEqual([]);
  return parsed;
}

it("uses only supported user files, and does not confuse shared data directories with installations", () => {
  const paths = standardAdapters.map(a => [a.id, a.kind, ...a.files]);
  expect(paths).toEqual([
    ["claude", "cli", claude], ["codex", "shared", codex], ["gemini", "cli", env, gemini],
  ]);
  for (const a of standardAdapters) {
    expect(a.launch !== undefined).toBe(a.id === "claude" || a.id === "gemini");
    if (a.launch) {
      const launched = a.launch({ root, model, key });
      expect(launched.args).toEqual([]);
      expect(Object.values(launched.env)).toContain(key);
      expect(launched.env).not.toHaveProperty("DISPATCH_KEY");
      expect(() => a.launch!({ root: "https://remote.invalid", model, key })).toThrow("invalid");
      expect(() => a.launch!({ root, model, key: "bad key" })).toThrow("invalid");
    }
    expect(a.markers ?? []).not.toContain(".gemini");
    expect(a.markers ?? []).not.toContain(".claude");
    expect(a.markers ?? []).not.toContain(".codex/auth.json");
    if (a.id !== "codex") expect(() => edit(a.id, {}, { action: "add" })).toThrow("unsupported");
  }
});

it("builds environment-only launch contracts for the supported CLIs", () => {
  const claudeAdapter = standardAdapters.find(a => a.id === "claude")!;
  const geminiAdapter = standardAdapters.find(a => a.id === "gemini")!;
  expect(claudeAdapter.launch!({ root, model, key, maxTokens: 4096, maxOutputTokens: 512, catalog: [{ model, maxTokens: 4096, maxOutputTokens: 512 }] }))
    .toEqual({ args: [], env: {
      ANTHROPIC_BASE_URL: root, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: model,
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "4096", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "512",
      ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    } });
  expect(geminiAdapter.launch!({ root, model, key })).toEqual({ args: [], env: {
    GOOGLE_GEMINI_BASE_URL: root, GEMINI_API_KEY: key, GEMINI_MODEL: model,
  } });
});

it("edits only selected Claude settings, keeps JSONC and uses one credential scheme", () => {
  const text = [
    '\uFEFF{', '  // user settings', '  "env": {', '    "ANTHROPIC_API_KEY": "old-key", // old relay',
    '    "ANTHROPIC_BASE_URL": "https://old.invalid",', '    "OTHER": "untouched",',
    '    "CLAUDE_CODE_USE_POWERSHELL_TOOL": "1",', '    "CLAUDE_CODE_SUBAGENT_MODEL": "other",',
    '  },', '  "model": "old-model",', '  "permissions": { "allow": ["Read"] },', '}', "",
  ].join("\r\n");
  const updated = edit("claude", { [claude]: text })[claude]!;
  expect(updated).toContain('    "OTHER": "untouched",');
  expect(updated).toContain('// old relay\r\n');
  expect(updated).toContain('// user settings');
  expect(updated).not.toContain("old-key");
  expect(updated.replaceAll("\r\n","")).not.toContain("\n");
  const doc = settings(updated);
  expect(doc.permissions).toEqual({ allow: ["Read"] });
  expect(doc.env).toMatchObject({
    ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: root, ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
  });
  expect(doc.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  expect(doc.model).toBe(model);
  expect(edit("claude", { [claude]: updated })).toEqual({});
});

it("preserves other Codex providers, comments, session scope, login settings and nested model keys", () => {
  const prior = [
    '# keep', 'model_provider = "relay" # previous', '"model" = \'old-model\' # model',
    'review_model = "old-review"', 'cli_auth_credentials_store = "keyring"',
    'model_reasoning_effort = "high"', '[model_providers.relay]', 'name = "Company"',
    'base_url = "https://example.invalid/v1"', 'env_key = "RELAY_API_KEY"',
    '[projects."/fixture"]', 'trust_level = "trusted"', '[profiles.secondary]', 'model = "secondary"',
    '[features]', 'shell_tool = true',
  ].join("\r\n");
  const files = { [codex]: prior, ".codex/auth.json": "must not be read" };
  const outputs = edit("codex", files);
  expect(Object.keys(outputs)).toEqual([codex]);
  const updated = outputs[codex]!;
  expect(updated).toContain('model_provider = "dispatch" # previous');
  expect(updated).toContain('"model" = "' + model + '" # model');
  expect(updated).toContain(prior.slice(prior.indexOf("cli_auth_credentials_store")));
  expect(updated.replaceAll("\r\n","")).not.toContain("\n");
  expect(toml(updated)).toMatchObject({
    model, model_provider: "dispatch", review_model: model,
    model_providers: { dispatch: {
      name: "Dispatch", base_url: root + "/v1", experimental_bearer_token: key,
      wire_api: "responses", requires_openai_auth: false,
    } },
    profiles: { secondary: { model: "secondary" } },
  });
  expect(files[codex]).toBe(prior);
  const add = edit("codex", files, { action: "add" })[codex]!;
  expect(add.startsWith(prior)).toBe(true);
  expect(toml(add)).toMatchObject({ model: "old-model", model_provider: "relay" });
});

it("inserts root Codex choices before tables without interpreting text inside a multiline string", () => {
  const prior = 'instructions = """\nmodel = "not a setting"\n"""\n[features]\nplugins = false';
  const updated = edit("codex", { [codex]: prior })[codex]!;
  expect(updated).toContain(prior);
  expect(toml(updated)).toMatchObject({ model_provider: "dispatch", model });
  const ambiguous = prior.replace("[features]", 'model = "real"\n[features]');
  expect(() => edit("codex", { [codex]: ambiguous })).toThrow("conflict");
});

it("keeps Gemini login records, unrelated dotenv assignments, quote styles and JSONC comments intact", () => {
  const unrelated = "export KEEP='first\r\nGEMINI_MODEL=not-a-setting\r\nlast'\r\n";
  const dotenv = unrelated + [
    "export GEMINI_API_KEY = 'old#private' # note", 'GEMINI_MODEL="old"',
    "GOOGLE_GEMINI_BASE_URL=https://example.invalid", "GEMINI_SANDBOX=docker", "",
  ].join("\r\n");
  const config = '{\n  "security": { "auth": { "selectedType":"oauth-personal", /* keep */ "extra":true } },\n' +
    '  "model": { "name":"old", "maxSessionTurns": 12 },\n  "ui": {"theme":"dark"}\n}';
  const outputs = edit("gemini", { [env]: dotenv, [gemini]: config });
  expect(outputs[env]!.startsWith(unrelated)).toBe(true);
  expect(outputs[env]).toContain("export GEMINI_API_KEY = '" + key + "' # note\r\n");
  expect(outputs[env]).toContain('GEMINI_MODEL="' + model + '"');
  expect(outputs[env]).not.toContain("old#private");
  expect(outputs[env]).toContain("GEMINI_SANDBOX=docker");
  expect(outputs[gemini]).toContain("/* keep */");
  expect(settings(outputs[gemini]!)).toEqual({
    security: { auth: { selectedType: "gemini-api-key", extra: true } },
    model: { name: model, maxSessionTurns: 12 }, ui: { theme: "dark" },
  });
  expect(edit("gemini", outputs)).toEqual({});
});

it("rejects managed placeholders and ambiguous routing without exposing credentials in diagnostics", () => {
  const conflicts = [
    ["claude", claude, '{"env":{"ANTHROPIC_AUTH_TOKEN":"PROXY_MANAGED"}}'],
    ["claude", claude, '{"env":{"ANTHROPIC_API_KEY":"user","ANTHROPIC_AUTH_TOKEN":"other"}}'],
    ["claude", claude, '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}'],
    ["claude", claude, '{"apiKeyHelper":"do-not-run"}'],
    ["claude", claude, '{"env":{"ANTHROPIC_CUSTOM_HEADERS":"x-api-key: private"}}'],
    ["claude", claude, '{"env":{}, "en\\u0076":{"X":"private"}}'],
    ["codex", codex, '[model_providers.dispatch]\nname="user-defined"'],
    ["codex", codex, 'model_provider="cc-switch-official"'],
    ["codex", codex, 'openai_base_url="http://127.0.0.1:15721/v1"'],
    ["codex", codex, '[model_providers.custom]\nexperimental_bearer_token="PROXY_MANAGED"'],
    ["codex", codex, 'profile="work"'],
    ["gemini", env, "export GEMINI_API_KEY=PROXY_MANAGED # relay"],
    ["gemini", env, "GEMINI_API_KEY=a\nGEMINI_API_KEY=b"],
    ["gemini", env, "GOOGLE_GENAI_USE_VERTEXAI=true"],
    ["gemini", env, "GEMINI_CLI_CUSTOM_HEADERS=x-api-key: private"],
    ["gemini", gemini, '{"security":{"auth":{"enforcedType":"oauth-personal"}}}'],
  ] as const;
  for (const [id, path, text] of conflicts) expect(() => edit(id, { [path]: text })).toThrow(/^conflict$/);
  for (const [id, path, text] of [
    ["claude", claude, '{"env":"secret"}'], ["gemini", gemini, '{"model":[]}' ],
    ["codex", codex, 'model="private"\nmodel="private"'],
    ["claude", claude, '{"env":{"ANTHROPIC_API_KEY":"secret"'],
  ] as const) expect(() => edit(id, { [path]: text })).toThrow(/^invalid$/);
});

it("never accepts non-loopback destinations, argv-like names or env/TOML injection", () => {
  for (const { id } of standardAdapters) {
    for (const options of [
      { root: "http://127.0.0.1@elsewhere.test:80" }, { root: "http://127.0.0.1:70000" },
      { key: "foo\nEXTRA=unsafe" }, { model: "x\n#y" }, { model: "-x" }, { model: "a/../b" },
    ]) expect(() => edit(id, {}, options)).toThrow(/^invalid$/);
  }
});

it("routes each generated credential and selected effort model through the real local gateway", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-standard-"));
  const seen: string[] = [];
  const upstream = createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).model);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "fixture" }, finish_reason: "stop" }] }));
  });
  const gateway = createDispatchServer({
    port: 0, dataDir: dir, configPath: join(dir,"isolated.json"), sandbox: true,
    ccSwitchLiveStatePath: join(dir,"fixture.json"), maxTransientRetries: 0,
  });
  try {
    upstream.listen(0,"127.0.0.1");
    await once(upstream,"listening");
    const address = upstream.address();
    if (!address || typeof address === "string") throw Error("No local port");
    const slots: ModelSlot[] = [{
      slotId:"work", displayName:"Local", maxTokens:65536, maxOutputTokens:2048, supportsImages:false,
      effortVariants:[{effort:"high"}], targets:[{upstreamId:"fixture",model:"resolved"}],
    }];
    gateway.store.setRoutes({version:1,slots,defaultSlotId:"work"});
    gateway.store.setUpstreams({version:1,upstreams:[{
      id:"fixture", name:"fixture", enabled:true, protocol:"openai",
      baseUrl:"http://127.0.0.1:"+address.port, apiKey:"fixture", sanitizer:{...DEFAULT_SANITIZER_FLAGS},
    }]});
    await gateway.start();
    const keys = new ClientKeyStore(dir);
    function generated(id: string) {
      const {key} = keys.create({name:id,slotIds:["work"]},slots);
      return edit(id, {}, {root:"http://127.0.0.1:"+gateway.port,key});
    }
    async function post(url: string, headers: Record<string,string>, data: object) {
      const response = await fetch(url,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(data)});
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain("fixture");
    }
    const a = JSON.parse(generated("claude")[claude]!).env;
    await post(a.ANTHROPIC_BASE_URL+"/v1/messages",{Authorization:"Bearer "+a.ANTHROPIC_AUTH_TOKEN},
      {model:a.ANTHROPIC_MODEL,messages:[{role:"user", content:"test"}]});
    const b = toml(generated("codex")[codex]!) as any;
    const provider = b.model_providers[b.model_provider];
    await post(provider.base_url+"/responses",{Authorization:"Bearer "+provider.experimental_bearer_token},{model:b.model,input:"test"});
    const c = parseEnv(generated("gemini")[env]!);
    await post(c.GOOGLE_GEMINI_BASE_URL+"/v1beta/models/"+encodeURIComponent(c.GEMINI_MODEL!)+":generateContent",
      {"x-goog-api-key":c.GEMINI_API_KEY!},{contents:[{role:"user",parts:[{text:"test"}]}]});
    expect(seen).toEqual(["resolved","resolved","resolved"]);
    expect(keys.list().map(k => k.firstModel)).toEqual([model,model,model]);
  } finally {
    await gateway.stop();
    upstream.closeAllConnections();
    upstream.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

it("declares slot windows on takeover while leaving compaction, login and add-only defaults intact", () => {
  const limits = { maxTokens: 262144, maxOutputTokens: 8192 };
  const before = '{"env":{"CLAUDE_CODE_MAX_CONTEXT_TOKENS":"1000000","CLAUDE_CODE_AUTO_COMPACT_WINDOW":"180000"}}';
  const updated = settings(edit("claude", { [claude]: before }, limits)[claude]!);
  expect(updated.env).toMatchObject({
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "262144", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "180000",
  });
  expect(updated.env.DISABLE_COMPACT).toBeUndefined();
  const config = [
    "model_context_window = 1_000_000 # prior window",
    "model_auto_compact_token_limit = 120000",
    "[profiles.other]",
    "model_context_window = 64000",
  ].join("\n");
  const modified = edit("codex", { [codex]: config }, limits)[codex]!;
  expect(modified).toContain("model_context_window = 262144 # prior window");
  expect(toml(modified)).toMatchObject({
    model_context_window: 262144, model_auto_compact_token_limit: 120000,
    profiles: { other: { model_context_window: 64000 } },
  });
  const added = edit("codex", { [codex]: config }, { ...limits, action: "add" })[codex]!;
  expect(added.startsWith(config)).toBe(true);
  expect(toml(edit("codex", {}, limits)[codex]!).model_context_window).toBe(262144);
  for (const invalid of [NaN, -1, 0, 1.2, Infinity]) {
    expect(() => edit("codex", {}, { maxTokens: invalid })).toThrow("invalid");
    expect(() => edit("claude", {}, { maxOutputTokens: invalid })).toThrow("invalid");
  }
});

it("opts managed clients into native discovery without changing legacy templates", () => {
  const catalog = [{model}, {model:"next"}];
  const command = jsonc(edit("claude", {}, {catalog})[claude]!);
  expect(command.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBe("1");
  expect(command.modelPicker).toMatchObject({replaceBuiltInOptions:true, options:[{model},{model:"next"}]});
  const config = toml(edit("codex", {}, {catalog, maxTokens:65536})[codex]!);
  expect(config.model_context_window).toBeUndefined();
  expect(config.model_providers).toMatchObject({dispatch:{model_catalog_url:root+"/v1/codex/models?default=work%40effort-high"}});
  expect(edit("codex")[codex]).not.toContain("model_catalog_url");
  expect(edit("claude")[claude]).not.toContain("GATEWAY_MODEL_DISCOVERY");
  for (const bad of [[],[{model:"not-default"}],[{model},{model}],[{model},{model:"bad",maxTokens:0}]]) {
    expect(() => edit("gemini", {}, {catalog:bad})).toThrow("invalid");
  }
});

it("appends real model IDs to Claude Code without duplicating rows or touching an allowlist", () => {
  const input = '{"availableModels":["original"], "modelPicker":{"options":[{"model":"next","label":"Mine"}, /*keep*/],"replaceBuiltInOptions":true}}';
  const catalog = [{model}, {model:"next"}];
  const updated = edit("claude",{[claude]:input},{catalog})[claude]!;
  const errors:ParseError[]=[];
  const data = jsonc(updated,errors,{allowTrailingComma:true});
  expect(errors).toEqual([]);
  expect(data.availableModels).toEqual(["original"]);
  expect(data.modelPicker).toEqual({replaceBuiltInOptions:true,
    options:[{model:"next",label:"Mine"},{model,label:model,description:"Dispatch"}]});
  expect(updated).toContain("/*keep*/");
  expect(()=>edit("claude",{[claude]:'{"modelPicker":{"options":false}}'},{catalog})).toThrow("conflict");
});
