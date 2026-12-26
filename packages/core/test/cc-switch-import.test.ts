import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyCcSwitchImport, previewCcSwitchProviders, readRowsReadOnly } from "../src/router/cc-switch-import.js";
import { applyLocalAppsImport, parseSmartImportText, previewLocalAppsImport } from "../src/router/smart-import.js";
import { BridgeStore } from "../src/router/store.js";

const sandbox = vi.hoisted(() => ({ home: "fixture-home" }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: () => sandbox.home,
}));
let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dispatch-cc-switch-"));
  sandbox.home = dir;
  dbPath = join(dir, "cc-switch.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fixtures(app: string, rows: unknown[]) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, sort_index INTEGER)");
    const add = db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?)");
    rows.forEach((row, i) => add.run(String(i), app, "test " + i, JSON.stringify(row), i));
  } finally {
    db.close();
  }
}

const codexToml = [
  'model_provider = "active.relay"', 'model = "example"', 'model_context_window = 230_000',
  'model_auto_compact_token_limit = 180000', 'model_reasoning_effort = "xhigh"',
  '[model_providers.old]', 'base_url = "https://old.test/v1"', 'wire_api = "chat"',
  'experimental_bearer_token = "old-private-key"',
  '[model_providers."active.relay"]', 'base_url = "https://selected.test/v1/"',
  'experimental_bearer_token = "selected-private-key"', 'wire_api = "responses"',
].join("\n");

it("uses one selected Codex table for endpoint, wire protocol and bearer, with only top-level model settings", async () => {
  fixtures("codex", [
    { config: codexToml, auth: { OPENAI_API_KEY: "unrelated-private-key" } },
    { config: 'model = "other"\n[model_providers.only]\nbase_url = "https://only.test"\nwire_api = "chat"', auth: { OPENAI_API_KEY: "only-private-key" } },
    { config: 'base_url = "https://legacy.test/v1"\nmodel = "legacy"\n', auth: { OPENAI_API_KEY: "legacy-private-key" } },
  ]);
  const rows = await readRowsReadOnly(dbPath);
  expect(rows).toMatchObject([
    { baseUrl: "https://selected.test/v1", protocol: "openai-responses", apiKey: "selected-private-key", defaultModel: "example",
      modelHints: { example: { maxTokens: 230000, defaultEffort: "xhigh" } } },
    { baseUrl: "https://only.test", protocol: "openai", apiKey: "only-private-key" },
    { baseUrl: "https://legacy.test/v1", defaultModel: "legacy" },
  ]);
  expect(rows[0]!.modelHints?.example).not.toHaveProperty("efforts");
  const preview = await previewCcSwitchProviders([], dbPath);
  expect(JSON.stringify(preview)).not.toContain("private-key");
});

it("skips invalid, ambiguous or indirect Codex providers without forwarding the global key", async () => {
  const header = '[model_providers.relay]\nbase_url = "https://relay.test"\n';
  fixtures("codex", [
    codexToml.replace('model_provider = "active.relay"', ''),
    codexToml.replace('model_provider = "active.relay"', 'model_provider = "missing"'),
    'model_provider = "relay"\n[model_providers.relay]\nname = "No endpoint"',
    'model_provider = "relay"\nbase_url = "https://other.test"',
    'bad = "\n' + header, header + 'wire_api = "unsupported"',
    header + 'env_key = "SOME_OTHER_KEY"', header + 'auth = { command = "never" }',
    header + 'aws = {}', header + 'gateway_oauth = {}', header + 'env_http_headers = {}',
    header + 'experimental_bearer_token = false', header + 'http_headers = { Authorization = "other" }',
  ].map(config => ({ config, auth: { OPENAI_API_KEY: "must-not-leak" } })));
  expect(await readRowsReadOnly(dbPath)).toEqual([]);
});

it("reads AGY row credentials from Gemini env and keeps only valid hints for models in this row", async () => {
  const env = { GOOGLE_GEMINI_BASE_URL: "https://agy.test/v1", GEMINI_API_KEY: "private-agy-key" };
  fixtures("agy", [
    { env, gateway: { wireProtocol: "openai", models: ["a", "b", "a", "", "c", "d"], defaultModel: "b",
      modelOptions: {
        a: { maxTokens: 1048576, maxOutputTokens: 65536, effortVariants: ["low", "high", "xhigh", "high", "unknown"], defaultEffort: "high", supportsImages: false },
        b: { maxTokens: 200000, maxOutputTokens: 32000, supportsThinking: true, customHeaders: { Authorization: "literal-secret" } },
        c: { maxTokens: 5, maxOutputTokens: -1, effortVariants: ["unsupported"], supportsImages: "false" },
        d: { maxTokens: 4096, maxOutputTokens: 8096, supportsThinking: false, effortVariants: ["low"], defaultEffort: "high" },
        unlisted: { maxTokens: 50000 },
      } } },
    { env, gateway: { models: ["first", "second"] } },
    { gateway: { baseUrl: "https://legacy.test", apiKey: "legacy-agy-key", wireProtocol: "genai", defaultModel: "single" } },
  ]);
  const before = readFileSync(dbPath);
  const rows = await readRowsReadOnly(dbPath);
  expect(rows).toMatchObject([
    { protocol: "openai", baseUrl: "https://agy.test/v1", apiKey: "private-agy-key", enabledModels: ["b", "a", "c", "d"], defaultModel: "b" },
    { protocol: "google-native", defaultModel: "first", enabledModels: ["first", "second"] },
    { protocol: "google-native", defaultModel: "single", enabledModels: ["single"] },
  ]);
  expect(rows[0]!.modelHints).toEqual({
    a: { maxTokens: 1048576, maxOutputTokens: 65536, efforts: ["low", "high", "xhigh"], defaultEffort: "high", supportsImages: false },
    b: { maxTokens: 200000, maxOutputTokens: 32000, supportsThinking: true },
    d: { maxTokens: 4096, supportsThinking: false },
  });
  expect(rows[1]!.modelHints).toBeUndefined();
  const preview = await previewCcSwitchProviders([], dbPath);
  expect(JSON.stringify(preview)).not.toMatch(/literal-secret|private-agy-key/);
  expect(readFileSync(dbPath)).toEqual(before);
});

it("keeps explicit Claude model windows as hints instead of forwarding context suffixes", async () => {
  fixtures("claude", [
    { env: { ANTHROPIC_MODEL: "example[1m]" } },
    { env: { ANTHROPIC_MODEL: "other[200K]", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000" } },
  ]);
  expect(await readRowsReadOnly(dbPath)).toMatchObject([
    { defaultModel: "example", enabledModels: ["example"], modelHints: { example: { maxTokens: 1000000 } } },
    { defaultModel: "other", modelHints: { other: { maxTokens: 128000, maxOutputTokens: 16000 } } },
  ]);
});

it("binds preview to AGY metadata, persists only reviewed hints, and leaves customized providers and slots untouched", async () => {
  const dataDir = join(dir, "store");
  const store = new BridgeStore({ dataDir });
  const source = (maxTokens: number) => ({
    env: { GOOGLE_GEMINI_BASE_URL: "https://gateway.test", GEMINI_API_KEY: "provider-secret-key" },
    gateway: { models: ["active", "second"], modelOptions: {
      active: { maxTokens, maxOutputTokens: 8192, effortVariants: ["high", "low", "high", "bad"], defaultEffort: "max",
        customHeaders: { Authorization: "do-not-import" }, notes: "do-not-import" },
      second: { maxTokens: 99999999, maxOutputTokens: 1.5, supportsImages: false },
      disabled: { maxTokens: 32768 },
    } },
  });
  fixtures("agy", [source(100000)]);
  const update = (window: number) => {
    const db = new DatabaseSync(dbPath);
    try { db.prepare("UPDATE providers SET settings_config = ?").run(JSON.stringify(source(window))); }
    finally { db.close(); }
  };
  const preview = async () => (await previewCcSwitchProviders(store.getUpstreams().upstreams, dbPath)).candidates;
  const stale = await preview();
  update(128000);
  await expect(applyCcSwitchImport(store, stale, dbPath)).rejects.toThrow("Preview again");
  expect(store.getUpstreams().upstreams).toEqual([]);
  const current = await preview();
  const hints = { active: { maxTokens: 128000, maxOutputTokens: 8192, efforts: ["high", "low"] }, second: { supportsImages: false } };
  expect(current[0]!.modelHints).toEqual(hints);
  const applied = await applyCcSwitchImport(store, current, dbPath);
  expect(applied.imported).toBe(1);
  expect(applied.upstreams[0]!.modelHints).toEqual(hints);
  expect(JSON.stringify(applied)).not.toMatch(/provider-secret-key|do-not-import/);
  const reopened = new BridgeStore({ dataDir });
  const provider = reopened.getUpstreams().upstreams[0]!;
  expect(provider.modelHints).toEqual(hints);
  expect(provider.apiKey).toBe("provider-secret-key");
  expect(readFileSync(join(dataDir, "upstreams.json"), "utf8")).not.toContain("do-not-import");

  // A second import must not replace a local override, even after the source changes.
  reopened.setUpstreams({ version: 1, upstreams: [{ ...provider, name: "Local", modelHints: {
    active: { maxTokens: 64000, supportsThinking: false, efforts: ["high"], arbitrary: "private-value" },
    missing: { maxTokens: 64000 },
  } }] });
  expect(reopened.getUpstream(provider.id)?.modelHints).toEqual({ active: { maxTokens: 64000, supportsThinking: false } });
  reopened.setRoutes({ version: 1, defaultSlotId: "local", slots: [{ slotId: "local", displayName: "Custom",
    maxTokens: 48000, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: provider.id, model: "active" }] }] });
  const persisted = () => ["upstreams.json", "routes.json"].map(file => readFileSync(join(dataDir, file), "utf8"));
  const original = persisted();
  update(200000);
  const again = await previewCcSwitchProviders(reopened.getUpstreams().upstreams, dbPath);
  expect(again.candidates[0]!.alreadyExists).toBe(true);
  expect((await applyCcSwitchImport(reopened, again.candidates, dbPath)).outcomes[0]!.reason).toBe("duplicate");
  expect(persisted()).toEqual(original);
});

it("preserves existing model hints when explicitly pooling a second account and includes newly enrolled models", async () => {
  const dataDir = join(dir, "store");
  const store = new BridgeStore({ dataDir });
  store.setUpstreams({ version: 1, upstreams: [{
    id: "local", name: "Local", protocol: "google-native", baseUrl: "https://gateway.test", apiKey: "existing-secret", enabled: true,
    defaultModel: "a", enabledModels: ["a"], modelHints: { a: { maxTokens: 64000 } },
  }] });
  fixtures("agy", [{ env: { GOOGLE_GEMINI_BASE_URL: "https://gateway.test", GEMINI_API_KEY: "new-secret" },
    gateway: { models: ["a", "b"], modelOptions: { a: { maxTokens: 120000 }, b: { maxTokens: 200000 } } } }]);
  const { candidates } = await previewCcSwitchProviders(store.getUpstreams().upstreams, dbPath);
  const result = await applyCcSwitchImport(store, [{ ...candidates[0]!, action: "pool", poolId: "provider:local" }], dbPath);
  expect(result.outcomes[0]!.action).toBe("pooled");
  expect(new BridgeStore({ dataDir }).getUpstream("local")).toMatchObject({
    defaultModel: "a", enabledModels: ["a", "b"], modelHints: { a: { maxTokens: 64000 }, b: { maxTokens: 200000 } },
  });
});

it("uses the same selected provider for local Codex without sending auth.json to a dormant table", async () => {
  const home = join(dir, ".codex");
  mkdirSync(home);
  writeFileSync(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "unrelated-private-key" }));
  const scan = async (text: string) => {
    writeFileSync(join(home, "config.toml"), text);
    return (await previewLocalAppsImport([], dbPath)).candidates.filter(c => c.source === "codex");
  };
  const candidates = await scan(codexToml);
  expect(candidates).toMatchObject([{ baseUrl: "https://selected.test/v1", protocol: "openai-responses",
    modelHints: { example: { maxTokens: 230000, defaultEffort: "xhigh" } } }]);
  const dataDir = join(dir, "store");
  expect((await applyLocalAppsImport(new BridgeStore({ dataDir }), candidates, dbPath)).imported).toBe(1);
  expect(new BridgeStore({ dataDir }).getUpstream("local-codex")).toMatchObject({
    apiKey: "selected-private-key", modelHints: { example: { maxTokens: 230000, defaultEffort: "xhigh" } },
  });
  expect(await scan('[model_providers.dormant]\nbase_url = "https://dormant.test"')).toEqual([]);
  expect(await scan('model_provider = "unknown"\n[model_providers.dormant]\nbase_url = "https://dormant.test"')).toEqual([]);
  const relay = 'model_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.test"\n';
  expect(await scan(relay + "requires_openai_auth = false")).toEqual([]);
  expect(await scan(relay + 'env_key = "OPENAI_API_KEY"')).toEqual([]);
  expect(await scan(relay + "requires_openai_auth = true")).toMatchObject([{ baseUrl: "https://relay.test" }]);
});

it.each(["hermes", "dsh", "claude-desktop"])("imports %s local accounts while excluding gateway ports", async app => {
  function row(port: number, key = "fixture-key") {
    const url = "http://localhost:" + port + (app === "dsh" ? "/anthropic" : "/v1");
    if (app === "hermes") return {
      base_url: url, api_key: key, key_env: "TOKEN", default_model: "a", models: ["b", "a"],
      context_length: 65536, api_mode: "responses",
    };
    if (app === "dsh") return { options: { baseURL: url, apiKey: key }, models: { a: {}, b: {} } };
    return { env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: key, ANTHROPIC_MODEL: "a" } };
  }
  fixtures(app, [8000, 11434, 1234, 8080, 18765, 19765, 15721].map(port => row(port))
    .concat(app === "claude-desktop" ? [] : [row(9000, "")]));
  const rows = await readRowsReadOnly(dbPath);
  expect(rows).toHaveLength(4);
  expect(rows[0]).toMatchObject({ defaultModel: "a", protocol: app === "hermes" ? "openai-responses" : "anthropic" });
  if (app !== "claude-desktop") expect(rows[0]?.enabledModels).toEqual(["a", "b"]);
  if (app === "hermes") expect(rows[0]?.modelHints).toEqual({ a: { maxTokens: 65536 } });
  expect(await readRowsReadOnly(dbPath, [8000])).toHaveLength(3);
});

it("applies the same gateway port exclusions to pasted local accounts", () => {
  const urls = ["http://127.0.0.1:8000/v1", "http://[::1]:1234/v1", "http://localhost:18765/v1",
    "http://127.0.0.1:19765/v1", "http://[::1]:15721/v1"];
  const input = urls.map(baseUrl => ({ baseUrl, apiKey: "fixture-key", model: "local" }));
  expect(parseSmartImportText(JSON.stringify(input), []).map(item => item.baseUrl)).toEqual(urls.slice(0, 2));
});
