import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type UpstreamProfile, type UpstreamProtocol } from "../types.js";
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

function isLoopbackHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractTomlString(toml: string, key: string): string {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m");
  return re.exec(toml)?.[1]?.trim() ?? "";
}

function parseRow(row: Record<string, unknown>): ParsedCandidate | undefined {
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

  const env = (settings.env && typeof settings.env === "object" && !Array.isArray(settings.env))
    ? settings.env as Record<string, unknown>
    : {};

  let protocol: UpstreamProtocol | undefined;
  let baseUrl = "";
  let apiKey = "";
  let defaultModel = "";

  if (appType === "claude") {
    protocol = "anthropic";
    baseUrl = str(env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com";
    apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    defaultModel = str(env.ANTHROPIC_MODEL) || str(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
  } else if (appType === "codex") {
    const configToml = str(settings.config);
    const auth = (settings.auth && typeof settings.auth === "object" && !Array.isArray(settings.auth))
      ? settings.auth as Record<string, unknown>
      : {};
    const wireApi = extractTomlString(configToml, "wire_api");
    protocol = wireApi === "chat" ? "openai" : "openai-responses";
    baseUrl = extractTomlString(configToml, "base_url") || "https://api.openai.com/v1";
    apiKey = str(auth.OPENAI_API_KEY) || str(env.OPENAI_API_KEY);
    defaultModel = extractTomlString(configToml, "model");
  } else if (appType === "gemini") {
    protocol = "google-native";
    baseUrl = str(env.GOOGLE_GEMINI_BASE_URL) || "https://generativelanguage.googleapis.com";
    apiKey = str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY);
    defaultModel = str(env.GEMINI_MODEL);
  } else if (appType === "agy") {
    const gw = (settings.gateway && typeof settings.gateway === "object" && !Array.isArray(settings.gateway))
      ? settings.gateway as Record<string, unknown>
      : {};
    const wire = str(gw.wireProtocol);
    protocol = wire === "openai" ? "openai" : "google-native";
    baseUrl = str(gw.baseUrl) || str(settings.baseUrl) || str(env.ANTHROPIC_BASE_URL);
    apiKey = str(gw.apiKey) || str(settings.apiKey) || str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    defaultModel = str(gw.defaultModel) || str(settings.model);
  } else {
    return undefined;
  }

  if (defaultModel) defaultModel = defaultModel.replace(/\[\d+[kKmM]\]$/, "").trim();

  if (!baseUrl) return undefined;
  let parsedUrl: URL;
  try {
    parsedUrl = validateUpstreamUrl(baseUrl);
  } catch {
    return undefined;
  }
  if (isLoopbackHost(parsedUrl)) return undefined;

  return {
    sourceId: `cc::${appType}::${sourceId}`,
    appType,
    name,
    protocol,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    ...(defaultModel ? { defaultModel, enabledModels: [defaultModel] } : {}),
    apiKey,
    hasApiKey: apiKey.length > 0,
    apiKeyMasked: maskSecret(apiKey),
  };
}

export async function readRowsReadOnly(dbPath: string): Promise<ParsedCandidate[]> {
  if (!existsSync(dbPath)) return [];
  const sqliteModule = await import("node:sqlite") as unknown as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
  };
  const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT id, app_type, name, settings_config FROM providers WHERE app_type IN ('claude', 'codex', 'gemini', 'agy') ORDER BY app_type, sort_index, name",
    ).all();
    return rows.flatMap(row => {
      const parsed = parseRow(row);
      return parsed ? [parsed] : [];
    });
  } finally {
    db.close();
  }
}

export async function previewCcSwitchProviders(
  existingUpstreams: UpstreamProfile[],
  dbPath = DEFAULT_CC_SWITCH_DB_PATH,
): Promise<{ dbExists: boolean; dbPath: string; candidates: CcSwitchCandidate[] }> {
  const parsed = await readRowsReadOnly(dbPath);
  const candidates = previewAccounts(parsed, existingUpstreams).map(item => ({
    ...item, sourceId: item.sourceId.slice(("cc::" + item.appType + "::").length),
  }));
  return { dbExists: existsSync(dbPath), dbPath, candidates };
}

export async function applyCcSwitchImport(
  store: BridgeStore,
  items: Array<AccountChoice & { appType: string }>,
  dbPath = DEFAULT_CC_SWITCH_DB_PATH,
) {
  const choices = items.map(item => ({ ...item, sourceId: `cc::${item.appType}::${item.sourceId}` }));
  return applyAccounts(store, await readRowsReadOnly(dbPath), choices);
}
