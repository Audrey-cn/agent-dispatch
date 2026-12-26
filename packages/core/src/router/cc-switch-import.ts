import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { ModelHint, UpstreamProfile, UpstreamProtocol } from "../types.js";
import { cleanModelHint } from "./model-defaults.js";
import { type BridgeStore, validateUpstreamUrl } from "./store.js";

import { applyAccounts, previewAccounts, type AccountChoice, type AccountMatch } from "./account-import.js";

export const DEFAULT_CC_SWITCH_DB_PATH = join(homedir(), ".cc-switch", "cc-switch.db");

export interface CcSwitchCandidate extends AccountMatch {
  sourceId: string;
  appType: string;
  name: string;
  protocol: UpstreamProtocol;
  baseUrl: string;
  defaultModel?: string;
  enabledModels?: string[];
  modelHints?: Record<string, ModelHint>;
  hasApiKey: boolean;
  apiKeyMasked: string;
  alreadyExists: boolean;
}

interface ParsedCandidate extends Omit<CcSwitchCandidate, keyof AccountMatch> {
  apiKey: string;
}

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function maskSecret(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function isGatewayLoopback(url: URL, excludeLoopbackPorts: readonly number[] = []): boolean {
  const host = url.hostname.replace(/\.$/, "");
  const loopback = /^127\.\d+\.\d+\.\d+$/.test(host) || host === "localhost" || host === "[::1]";
  const port = Number(url.port);
  return loopback && ([18765, 19765, 15721].includes(port) || excludeLoopbackPorts.includes(port));
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function modelId(value: unknown) {
  const id = str(value);
  return id.length > 256 || /[\u0000-\u001f\u007f]/.test(id) || ["__proto__", "prototype", "constructor"].includes(id) ? "" : id;
}

function envLimit(value: unknown) {
  return typeof value === "number" ? value : /^\d+$/.test(str(value)) ? Number(value) : undefined;
}

function singleModel(name: unknown, options: Record<string, unknown> = {}) {
  const suffix = /\[(\d+)([km])\]$/i.exec(str(name));
  const defaultModel = modelId(suffix ? str(name).slice(0, -suffix[0].length) : name);
  if (!defaultModel) return {};
  const context = suffix && Number(suffix[1]) * (suffix[2]!.toLowerCase() === "m" ? 1_000_000 : 1_000);
  const hint = cleanModelHint({ ...options, maxTokens: options.maxTokens ?? context });
  return { defaultModel, enabledModels: [defaultModel],
    ...(hint ? { modelHints: { [defaultModel]: hint } } : {}) };
}

// A CC Switch row can store just one implicit provider. In a live Codex
// config, even a lone provider may be dormant and unrelated to auth.json.
export function parseCodexAccount(toml: string, rowKey: string, source: "cc-switch" | "codex") {
  let root: Record<string, unknown>;
  try {
    root = parseToml(toml.replace(/^\uFEFF/, ""), { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
  } catch {
    return undefined; // TOML errors may quote credentials.
  }
  if (root.profile !== undefined) return undefined;
  const providers = record(root.model_providers);
  if (root.model_providers !== undefined && !providers) return undefined;
  const ids = Object.keys(providers ?? {});
  const selected = str(root.model_provider);
  if (root.model_provider !== undefined && !selected) return undefined;
  const id = selected || (source === "cc-switch" && ids.length === 1 ? ids[0] : undefined);
  let table = root;
  if (ids.length || (id && id !== "openai")) {
    if (!providers || !id || !Object.hasOwn(providers, id)) return undefined;
    const active = record(providers[id]);
    if (!active || !str(active.base_url)) return undefined;
    table = active;
  }
  if (["aws", "auth", "gateway_oauth", "env_http_headers"].some(key => Object.hasOwn(table, key))) return undefined;
  if (table.env_key !== undefined && table.env_key !== "OPENAI_API_KEY") return undefined;
  if (table.wire_api !== undefined && table.wire_api !== "chat" && table.wire_api !== "responses") return undefined;
  if (table.base_url !== undefined && !str(table.base_url)) return undefined;
  if (table === root && root.openai_base_url !== undefined && !str(root.openai_base_url)) return undefined;
  if (table.experimental_bearer_token !== undefined && !str(table.experimental_bearer_token)) return undefined;
  if (Object.keys(record(table.http_headers) ?? {}).some(key => /^(authorization|x-api-key|api-key)$/i.test(key))) return undefined;
  // A local relay can opt out of OpenAI auth. Its credential cannot then
  // be inferred from the user's independent official account.
  if (source === "codex" && !table.experimental_bearer_token &&
      (table.requires_openai_auth === false || table.env_key !== undefined)) return undefined;
  const baseUrl = str(table.base_url) || str(root.openai_base_url) || "https://api.openai.com/v1";
  const protocol: UpstreamProtocol = table.wire_api === "chat" ? "openai" : "openai-responses";
  const apiKey = str(table.experimental_bearer_token) || rowKey;
  const effort = str(root.model_reasoning_effort);
  return { protocol, baseUrl, apiKey, ...singleModel(root.model, {
    maxTokens: root.model_context_window, defaultEffort: effort,
    ...(effort === "none" ? { supportsThinking: false } : {}),
  }) };
}

function agyModels(gateway: Record<string, unknown>, legacyModel: unknown) {
  const listed = Array.isArray(gateway.models) ? gateway.models.map(modelId).filter(Boolean) : [];
  const defaultModel = modelId(gateway.defaultModel) || listed[0] || modelId(legacyModel);
  if (!defaultModel) return {};
  const enabledModels = [...new Set([defaultModel, ...listed])];
  const options = record(gateway.modelOptions);
  const modelHints: Record<string, ModelHint> = {};
  for (const model of enabledModels) {
    const raw = record(options?.[model]);
    if (!raw) continue;
    const hint = cleanModelHint({ ...raw, efforts: raw.effortVariants });
    if (hint) modelHints[model] = hint;
  }
  return { defaultModel, enabledModels, ...(Object.keys(modelHints).length ? { modelHints } : {}) };
}

function parseRow(row: Record<string, unknown>, excludeLoopbackPorts: readonly number[]): ParsedCandidate | undefined {
  const sourceId = str(row.id);
  const appType = str(row.app_type);
  const name = str(row.name) || sourceId;
  const rawConfig = str(row.settings_config);
  if (!sourceId || !rawConfig) return undefined;

  let settings: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawConfig);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    settings = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const env = record(settings.env) ?? {};
  let protocol: UpstreamProtocol;
  let baseUrl: string;
  let apiKey: string;
  let models: Pick<CcSwitchCandidate, "defaultModel" | "enabledModels" | "modelHints">;
  if (appType === "claude" || appType === "claude-desktop") {
    protocol = "anthropic";
    baseUrl = str(env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com";
    apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    models = singleModel(str(env.ANTHROPIC_MODEL) || str(env.ANTHROPIC_DEFAULT_SONNET_MODEL), {
      maxTokens: envLimit(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS),
      maxOutputTokens: envLimit(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS),
    });
  } else if (appType === "hermes" || appType === "dsh") {
    const options = record(settings.options);
    const hermes = appType === "hermes";
    baseUrl = str(hermes ? settings.base_url : options?.baseURL);
    apiKey = str(hermes ? settings.api_key : options?.apiKey);
    if (!apiKey) return undefined;
    const mode = str(hermes ? settings.api_mode : options?.api_mode ?? options?.protocol);
    if (hermes) {
      protocol = mode === "anthropic" ? "anthropic" : mode === "responses" ? "openai-responses" : "openai";
    } else {
      protocol = mode === "anthropic" || /\/anthropic(?:\/|$)/i.test(baseUrl) ? "anthropic" : "openai";
    }
    const listed = Array.isArray(settings.models) ? settings.models
      : hermes ? [] : Object.keys(record(settings.models) ?? {});
    const ids = listed.map(modelId).filter(Boolean);
    const preferred = hermes ? str(settings.default_model) || str(settings.model) : "";
    const selected: typeof models = singleModel(preferred || ids[0], {
      maxTokens: hermes && typeof settings.context_length === "number" ? settings.context_length : undefined,
    });
    models = selected.defaultModel
      ? { ...selected, enabledModels: [...new Set([selected.defaultModel, ...ids])] }
      : {};
  } else if (appType === "codex") {
    if (settings.config !== undefined && typeof settings.config !== "string") return undefined;
    const key = str(record(settings.auth)?.OPENAI_API_KEY) || str(env.OPENAI_API_KEY);
    const account = parseCodexAccount(str(settings.config), key, "cc-switch");
    if (!account) return undefined;
    ({ protocol, baseUrl, apiKey, ...models } = account);
  } else if (appType === "gemini") {
    protocol = "google-native";
    baseUrl = str(env.GOOGLE_GEMINI_BASE_URL) || "https://generativelanguage.googleapis.com";
    apiKey = str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY);
    models = singleModel(env.GEMINI_MODEL);
  } else if (appType === "agy") {
    const gw = record(settings.gateway) ?? {};
    const wire = str(gw.wireProtocol);
    if (wire && wire !== "genai" && wire !== "openai") return undefined;
    protocol = wire === "openai" ? "openai" : "google-native";
    // CC Switch stores the endpoint and credential in Gemini env, with
    // gateway holding only the protocol and model table. Keep legacy pairs.
    if (str(env.GOOGLE_GEMINI_BASE_URL)) {
      baseUrl = str(env.GOOGLE_GEMINI_BASE_URL);
      apiKey = str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY);
    } else if (str(gw.baseUrl) || str(gw.url)) {
      baseUrl = str(gw.baseUrl) || str(gw.url);
      apiKey = str(gw.apiKey);
    } else if (str(settings.baseUrl)) {
      baseUrl = str(settings.baseUrl);
      apiKey = str(settings.apiKey);
    } else {
      baseUrl = str(env.ANTHROPIC_BASE_URL);
      apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    }
    models = agyModels(gw, settings.model);
  } else {
    return undefined;
  }

  if (!baseUrl) return undefined;
  let parsedUrl: URL;
  try {
    parsedUrl = validateUpstreamUrl(baseUrl);
  } catch {
    return undefined;
  }
  if (isGatewayLoopback(parsedUrl, excludeLoopbackPorts)) return undefined;

  return {
    sourceId: `cc::${appType}::${sourceId}`,
    appType,
    name,
    protocol,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    ...models,
    apiKey,
    hasApiKey: apiKey.length > 0,
    apiKeyMasked: maskSecret(apiKey),
  };
}

export async function readRowsReadOnly(dbPath: string, excludeLoopbackPorts: readonly number[] = []): Promise<ParsedCandidate[]> {
  if (!existsSync(dbPath)) return [];
  const sqliteModule = await import("node:sqlite") as unknown as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
  };
  const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT id, app_type, name, settings_config FROM providers WHERE app_type IN ('claude', 'codex', 'gemini', 'agy', 'claude-desktop', 'hermes', 'dsh') ORDER BY app_type, sort_index, name",
    ).all();
    return rows.flatMap(row => {
      const parsed = parseRow(row, excludeLoopbackPorts);
      return parsed ? [parsed] : [];
    });
  } finally {
    db.close();
  }
}

export async function previewCcSwitchProviders(
  existingUpstreams: UpstreamProfile[],
  dbPath = DEFAULT_CC_SWITCH_DB_PATH,
  excludeLoopbackPorts: readonly number[] = [],
): Promise<{ dbExists: boolean; dbPath: string; candidates: CcSwitchCandidate[] }> {
  const parsed = await readRowsReadOnly(dbPath, excludeLoopbackPorts);
  const candidates = previewAccounts(parsed, existingUpstreams).map(item => ({
    ...item, sourceId: item.sourceId.slice(("cc::" + item.appType + "::").length),
  }));
  return { dbExists: existsSync(dbPath), dbPath, candidates };
}

export async function applyCcSwitchImport(
  store: BridgeStore,
  items: Array<AccountChoice & { appType: string }>,
  dbPath = DEFAULT_CC_SWITCH_DB_PATH,
  excludeLoopbackPorts: readonly number[] = [],
) {
  const choices = items.map(item => ({ ...item, sourceId: `cc::${item.appType}::${item.sourceId}` }));
  return applyAccounts(store, await readRowsReadOnly(dbPath, excludeLoopbackPorts), choices);
}
