import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type UpstreamProfile, type UpstreamProtocol } from "../types.js";
import { parseCodexAccount, readRowsReadOnly, DEFAULT_CC_SWITCH_DB_PATH } from "./cc-switch-import.js";
import { applyAccounts, previewAccounts, type Account, type AccountChoice, type AccountMatch } from "./account-import.js";
import { type BridgeStore, isUpstreamProtocol, validateUpstreamUrl } from "./store.js";
import { PROVIDER_PRESETS, findProviderPreset } from "./provider-presets.js";

export type LocalImportSource = "cc-switch" | "claude-code" | "codex" | "gemini-cli" | "opencode" | "smart-paste";

export interface LocalImportCandidate extends AccountMatch {
  sourceId: string;
  source: LocalImportSource;
  sourceLabel: string;
  appType: string;
  name: string;
  protocol: UpstreamProtocol;
  baseUrl: string;
  defaultModel?: string;
  enabledModels?: string[];
  modelHints?: UpstreamProfile["modelHints"];
  hasApiKey: boolean;
  apiKeyMasked: string;
  alreadyExists: boolean;
  planHint?: string;
}

export interface ParsedPasteCandidate extends LocalImportCandidate {
  /** Raw secret kept in memory on the client until Apply; never logged by server */
  apiKey: string;
  confidence: "high" | "medium";
}

interface InternalLocalCandidate extends Omit<LocalImportCandidate, keyof AccountMatch> {
  apiKey: string;
}

function maskSecret(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isLoopbackHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isOllamaLocal(url: URL): boolean {
  return isLoopbackHost(url) && (url.port === "11434" || url.hostname.toLowerCase() === "ollama");
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

// Paths distinguish a subscription from a metered API even on the same host.
// Never infer billing from a host substring, URL query, or model name.
export function inferProtocolAndHint(rawUrl: string, contextHint = "", explicitProtocol?: UpstreamProtocol): {
  protocol: UpstreamProtocol;
  suggestedName?: string;
  planHint?: string;
} {
  const baseUrl = cleanEndpointUrl(rawUrl);
  const matches = PROVIDER_PRESETS.filter(p => p.baseUrl && p.baseUrl === baseUrl);
  const path = rawUrl.split(/[?#]/, 1)[0]!.replace(/\/+$/, "").toLowerCase();
  const text = contextHint.replace(URL_RE, "").toLowerCase();
  const method = path.endsWith("/responses") ? "openai-responses"
    : path.endsWith("/chat/completions") ? "openai"
    : path.endsWith("/messages") ? "anthropic"
    : path.endsWith("/v1beta/models") ? "google-native" : undefined;
  const fallback = /\bgemini[-_\s]?native\b/.test(text) ? "google-native"
    : /\/(anthropic|api\/compatible)$/.test(path) || /\banthropic\b|\bclaude\b/.test(text) ? "anthropic"
    : /\bresponses\b|\bcodex\b/.test(text) ? "openai-responses" : "openai";
  const preferred = explicitProtocol ?? method ?? (isUpstreamProtocol(contextHint) ? contextHint : undefined);
  const protocol = preferred ?? (matches.length === 1 ? matches[0]!.protocol :
    matches.length && !matches.some(p => p.protocol === fallback) ? "openai" : fallback);
  const preset = findProviderPreset({ baseUrl, protocol });
  return { protocol, suggestedName: preset?.nameZh, planHint: preset?.tagZh };
}

function scanLocalDirectTools(): InternalLocalCandidate[] {
  const home = homedir();
  const out: InternalLocalCandidate[] = [];

  // 1. Claude Code (~/.claude/settings.json)
  const claudeSettings = readJsonSafe(join(home, ".claude", "settings.json"));
  if (claudeSettings) {
    const env = (claudeSettings.env && typeof claudeSettings.env === "object" && !Array.isArray(claudeSettings.env))
      ? claudeSettings.env as Record<string, unknown>
      : {};
    const baseUrl = str(env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com";
    const apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    const defaultModel = str(env.ANTHROPIC_MODEL) || str(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    try {
      const parsed = validateUpstreamUrl(baseUrl);
      if (apiKey && !isLoopbackHost(parsed)) {
        const inferred = inferProtocolAndHint(baseUrl, "anthropic");
        out.push({
          sourceId: "local-claude-code",
          source: "claude-code",
          sourceLabel: "Claude Code",
          appType: "claude-code",
          name: inferred.suggestedName ? `${inferred.suggestedName} (Claude Code)` : "Claude Code 当前配置",
          protocol: "anthropic",
          baseUrl: baseUrl.replace(/\/+$/, ""),
          ...(defaultModel ? { defaultModel, enabledModels: [defaultModel] } : {}),
          apiKey,
          hasApiKey: true,
          apiKeyMasked: maskSecret(apiKey),
          planHint: inferred.planHint,
        });
      }
    } catch { /* ignore invalid */ }
  }

  // 2. Codex CLI (~/.codex/config.toml + ~/.codex/auth.json)
  const codexTomlPath = join(home, ".codex", "config.toml");
  const codexAuth = readJsonSafe(join(home, ".codex", "auth.json"));
  if (existsSync(codexTomlPath) || codexAuth) {
    try {
      const toml = existsSync(codexTomlPath) ? readFileSync(codexTomlPath, "utf8") : "";
      const account = parseCodexAccount(toml, str(codexAuth?.OPENAI_API_KEY), "codex");
      if (account?.apiKey && !isLoopbackHost(validateUpstreamUrl(account.baseUrl))) {
        const inferred = inferProtocolAndHint(account.baseUrl, account.protocol);
        out.push({
          sourceId: "local-codex",
          source: "codex",
          sourceLabel: "Codex CLI",
          appType: "codex",
          name: inferred.suggestedName ? `${inferred.suggestedName} (Codex)` : "Codex 当前配置",
          ...account, baseUrl: normalizeUrl(account.baseUrl),
          hasApiKey: true,
          apiKeyMasked: maskSecret(account.apiKey),
          planHint: inferred.planHint,
        });
      }
    } catch { /* Ignore invalid or unreadable local settings. */ }
  }

  // 3. Gemini CLI (~/.gemini/settings.json)
  const geminiSettings = readJsonSafe(join(home, ".gemini", "settings.json"));
  if (geminiSettings) {
    const env = (geminiSettings.env && typeof geminiSettings.env === "object" && !Array.isArray(geminiSettings.env))
      ? geminiSettings.env as Record<string, unknown>
      : {};
    const baseUrl = str(env.GOOGLE_GEMINI_BASE_URL) || "https://generativelanguage.googleapis.com";
    const apiKey = str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY);
    const defaultModel = str(env.GEMINI_MODEL);
    try {
      const parsed = validateUpstreamUrl(baseUrl);
      if (apiKey && !isLoopbackHost(parsed)) {
        out.push({
          sourceId: "local-gemini-cli",
          source: "gemini-cli",
          sourceLabel: "Gemini CLI",
          appType: "gemini-cli",
          name: "Gemini CLI 当前配置",
          protocol: "google-native",
          baseUrl: baseUrl.replace(/\/+$/, ""),
          ...(defaultModel ? { defaultModel, enabledModels: [defaultModel] } : {}),
          apiKey,
          hasApiKey: true,
          apiKeyMasked: maskSecret(apiKey),
          planHint: "按量 API",
        });
      }
    } catch { /* ignore invalid */ }
  }

  // 4. OpenCode (~/.config/opencode/opencode.json or %APPDATA%/opencode/opencode.json on Windows)
  const opencodeConfig =
    readJsonSafe(join(home, ".config", "opencode", "opencode.json")) ||
    (process.env.APPDATA ? readJsonSafe(join(process.env.APPDATA, "opencode", "opencode.json")) : undefined);
  if (opencodeConfig && opencodeConfig.provider && typeof opencodeConfig.provider === "object") {
    const providers = opencodeConfig.provider as Record<string, Record<string, unknown>>;
    for (const [key, cfg] of Object.entries(providers)) {
      const opts = (cfg?.options && typeof cfg.options === "object") ? cfg.options as Record<string, unknown> : {};
      const baseUrl = str(opts.baseURL) || str(cfg?.baseURL);
      const apiKey = str(opts.apiKey) || str(cfg?.apiKey);
      if (!baseUrl) continue;
      try {
        const parsed = validateUpstreamUrl(baseUrl);
        if (isLoopbackHost(parsed) && !isOllamaLocal(parsed)) continue;
        const npmPkg = str(cfg?.npm);
        const inferred = inferProtocolAndHint(baseUrl, npmPkg);
        const modelsObj = (cfg?.models && typeof cfg.models === "object") ? cfg.models as Record<string, unknown> : {};
        const modelIds = Object.keys(modelsObj).slice(0, 12);
        out.push({
          sourceId: `local-opencode-${key}`,
          source: "opencode",
          sourceLabel: "OpenCode",
          appType: "opencode",
          name: str(cfg?.name) || `${key} (OpenCode)`,
          protocol: npmPkg.includes("anthropic") ? "anthropic" : npmPkg.includes("google") ? "google-native" : inferred.protocol,
          baseUrl: baseUrl.replace(/\/+$/, ""),
          ...(modelIds[0] ? { defaultModel: modelIds[0], enabledModels: modelIds } : {}),
          apiKey,
          hasApiKey: apiKey.length > 0,
          apiKeyMasked: maskSecret(apiKey),
          planHint: inferred.planHint,
        });
      } catch { /* ignore invalid */ }
    }
  }

  return out;
}

async function scanImportAccounts(ccSwitchDbPath: string): Promise<InternalLocalCandidate[]> {
  const rows = await readRowsReadOnly(ccSwitchDbPath);
  const cc = rows.map(item => ({
    ...item, source: "cc-switch" as const, sourceLabel: "CC Switch · " + item.appType,
    planHint: inferProtocolAndHint(item.baseUrl, item.appType).planHint,
  }));
  return [...cc, ...scanLocalDirectTools()];
}

export async function previewLocalAppsImport(
  existingUpstreams: UpstreamProfile[],
  ccSwitchDbPath = DEFAULT_CC_SWITCH_DB_PATH,
) {
  const all = previewAccounts(await scanImportAccounts(ccSwitchDbPath), existingUpstreams);
  const countBy = (src: LocalImportSource) => all.filter(c => c.source === src).length;
  const allSources: Array<{ id: LocalImportSource; label: string; count: number }> = [
    { id: "cc-switch", label: "CC Switch", count: countBy("cc-switch") },
    { id: "claude-code", label: "Claude Code", count: countBy("claude-code") },
    { id: "codex", label: "Codex CLI", count: countBy("codex") },
    { id: "gemini-cli", label: "Gemini CLI", count: countBy("gemini-cli") },
    { id: "opencode", label: "OpenCode", count: countBy("opencode") },
  ];
  const sources = allSources.filter(s => s.count > 0);

  return { sources, candidates: all };
}

export async function applyLocalAppsImport(
  store: BridgeStore,
  sourceIds: Array<string | AccountChoice>,
  ccSwitchDbPath = DEFAULT_CC_SWITCH_DB_PATH,
) {
  const selections = sourceIds.map(choice => typeof choice === "string" ? { sourceId: choice } : choice);
  return applyAccounts(store, await scanImportAccounts(ccSwitchDbPath), selections);
}

// ── Smart Paste / Notes / .env / JSON / curl Parser (100% Local) ──

const URL_RE = /https?:\/\/[^\s"'`<>)}\]]+/gi;
const API_KEY_PATTERNS: RegExp[] = [
  /\b(sk-ant-[A-Za-z0-9_-]{16,})\b/,
  /\b(sk-or-v1-[A-Za-z0-9_-]{16,})\b/,
  /\b(sk-[A-Za-z0-9_-]{16,})\b/,
  /\b(tp-[A-Za-z0-9_-]{16,})\b/,
  /\b(AIza[0-9A-Za-z_-]{28,})\b/,
  /\b(ak-[A-Za-z0-9_-]{16,})\b/,
  /\b(xai-[A-Za-z0-9_-]{16,})\b/,
  /\b(gsk_[A-Za-z0-9_-]{16,})\b/,
  /(?:api[_-]?key|auth[_-]?token|bearer|token|密钥|key)\s*[:=\s]+\s*["']?([A-Za-z0-9._-]{16,})["']?/i,
];

const MODEL_ID_RE = /\b((?:deepseek|mimo|minimax|claude|gpt|gemini|glm|kimi|moonshot|qwen|step|o[134])[-_./a-zA-Z0-9:]{2,48})\b/gi;

function extractKeyFromChunk(chunk: string): string {
  for (const re of API_KEY_PATTERNS) {
    const m = re.exec(chunk);
    if (m?.[1] && !m[1].startsWith("http")) return m[1].trim();
  }
  return "";
}

function extractModelsFromChunk(chunk: string): string[] {
  // A provider name in an endpoint (e.g. minimax.cn/v1) is not a model ID.
  chunk = chunk.replace(URL_RE, "");
  const found = new Set<string>();
  const explicitRe = /(?:model|模型|default_model|defaultModel)\s*[:=]\s*["']?([A-Za-z0-9._:/-]{3,64})["']?/gi;
  for (const m of chunk.matchAll(explicitRe)) {
    const id = m[1]?.trim();
    if (id && !id.startsWith("http")) found.add(id);
  }
  for (const m of chunk.matchAll(MODEL_ID_RE)) {
    const id = m[1]?.trim();
    if (id && !id.includes("://") && !id.endsWith(".com") && !id.endsWith(".cn") && !id.endsWith(".ai") && !id.endsWith(".io")) {
      found.add(id);
    }
  }
  return [...found].slice(0, 12);
}

function cleanEndpointUrl(raw: string): string {
  const url = raw.trim().replace(/[.,;]+$/, "");
  if (/[?#]/.test(url)) return url;
  const base = url.replace(/\/+$/, "").replace(/\/(chat\/completions|responses|messages|models)$/i, "");
  // Our Anthropic adapter adds /v1/messages to unversioned preset URLs.
  if (/\/v1\/messages\/*$/i.test(url)) {
    const preset = findProviderPreset({ baseUrl: base.slice(0, -3), protocol: "anthropic" });
    if (preset) return preset.baseUrl;
  }
  return base;
}

function tryParseJsonBlocks(text: string): Array<{ name?: string; baseUrl: string; apiKey: string; protocol?: UpstreamProtocol; models?: string[] }> {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.upstreams)
        ? parsed.upstreams
        : [parsed];
    const results: Array<{ name?: string; baseUrl: string; apiKey: string; protocol?: UpstreamProtocol; models?: string[] }> = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const env = (obj.env && typeof obj.env === "object") ? obj.env as Record<string, unknown> : {};
      const baseUrl = str(obj.baseUrl) || str(obj.base_url) || str(obj.baseURL) || str(obj.url) || str(env.ANTHROPIC_BASE_URL) || str(env.OPENAI_BASE_URL) || str(env.GOOGLE_GEMINI_BASE_URL);
      if (!baseUrl) continue;
      const protocol = isUpstreamProtocol(obj.protocol) ? obj.protocol :
        baseUrl === str(env.ANTHROPIC_BASE_URL) ? "anthropic" :
        baseUrl === str(env.GOOGLE_GEMINI_BASE_URL) ? "google-native" :
        baseUrl === str(env.OPENAI_BASE_URL) && !/\/responses\/?$/i.test(baseUrl) ? "openai" : undefined;
      const family = protocol ?? inferProtocolAndHint(baseUrl).protocol;
      const [envBase, envKey, envModel] = family === "anthropic"
        ? [str(env.ANTHROPIC_BASE_URL), str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY), str(env.ANTHROPIC_MODEL)]
        : family === "google-native"
          ? [str(env.GOOGLE_GEMINI_BASE_URL), str(env.GEMINI_API_KEY), str(env.GEMINI_MODEL)]
          : [str(env.OPENAI_BASE_URL), str(env.OPENAI_API_KEY), str(env.OPENAI_MODEL)];
      const sameEndpoint = !envBase || normalizeUrl(envBase) === normalizeUrl(baseUrl);
      const apiKey = str(obj.apiKey) || str(obj.api_key) || str(obj.token) || (sameEndpoint && envKey) || "";
      const rawModels = Array.isArray(obj.enabledModels) ? obj.enabledModels : Array.isArray(obj.models) ? obj.models : [];
      const models = rawModels.map(m => typeof m === "string" ? m : str((m as Record<string, unknown>)?.id)).filter(Boolean);
      const defModel = str(obj.defaultModel) || str(obj.model) || (sameEndpoint && envModel);
      if (defModel) models.unshift(defModel);
      results.push({ name: str(obj.name) || undefined, baseUrl, apiKey, models: [...new Set(models)], protocol });
    }
    return results;
  } catch {
    return [];
  }
}

export function parseSmartImportText(
  rawText: string,
  existingUpstreams: UpstreamProfile[],
): ParsedPasteCandidate[] {
  const results: Array<InternalLocalCandidate & { confidence: "high" | "medium" }> = [];
  function preview() {
    return previewAccounts(results, existingUpstreams).map((candidate, i) => ({
      ...candidate, baseUrl: results[i]!.baseUrl, apiKey: results[i]!.apiKey,
    }));
  }
  const seen = new Set<string>();

  const pushCandidate = (
    nameHint: string | undefined,
    rawUrl: string,
    apiKey: string,
    models: string[],
    contextText: string,
    explicitProtocol?: UpstreamProtocol,
  ) => {
    const baseUrl = cleanEndpointUrl(rawUrl);
    if (!baseUrl) return;
    let parsedUrl: URL;
    try {
      parsedUrl = validateUpstreamUrl(baseUrl);
    } catch {
      return;
    }
    if (isLoopbackHost(parsedUrl) && !isOllamaLocal(parsedUrl)) return;

    const inferred = inferProtocolAndHint(rawUrl, contextText, explicitProtocol);
    const protocol = inferred.protocol;
    const dedupe = JSON.stringify([protocol, normalizeUrl(baseUrl), apiKey, models[0]]);
    if (seen.has(dedupe)) return;
    seen.add(dedupe);

    const cleanHeading = nameHint?.replace(/^[#*\-\d.\s【\[]+|[】\]：:\s]+$/g, "").trim();
    const hostFallback = parsedUrl.hostname.replace(/^api\./, "");
    const name = cleanHeading && cleanHeading.length <= 42 && !cleanHeading.includes("http")
      ? cleanHeading
      : inferred.suggestedName || hostFallback;

    results.push({
      sourceId: `paste-${results.length + 1}-${hostFallback.replace(/[^a-z0-9]+/gi, "-")}`,
      source: "smart-paste",
      sourceLabel: "智能识别",
      appType: "smart-paste",
      name,
      protocol,
      baseUrl,
      ...(models[0] ? { defaultModel: models[0], enabledModels: models } : {}),
      apiKey,
      hasApiKey: apiKey.length > 0,
      apiKeyMasked: maskSecret(apiKey),
      planHint: inferred.planHint,
      confidence: apiKey ? "high" : "medium",
    });
  };

  // Strategy 1: Structured JSON input
  const jsonBlocks = tryParseJsonBlocks(rawText);
  if (jsonBlocks.length > 0) {
    for (const block of jsonBlocks) {
      pushCandidate(block.name, block.baseUrl, block.apiKey, block.models ?? [], block.name ?? "", block.protocol);
    }
    return preview();
  }

  // Strategy 2: Split freeform notes / .env / curl into logical paragraphs
  const chunks = rawText
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+|(?=^#{1,3}\s)|(?=^---+$)/m)
    .map(c => c.trim())
    .filter(Boolean);

  for (const chunk of chunks) {
    const urls = [...chunk.matchAll(URL_RE)].map(m => m[0]);
    const key = extractKeyFromChunk(chunk);
    const models = extractModelsFromChunk(chunk);
    const firstLine = chunk.split("\n")[0]?.trim() ?? "";
    const nameHint = !/https?:\/\//i.test(firstLine) && !API_KEY_PATTERNS.some(re => re.test(firstLine)) ? firstLine : undefined;

    // Adjacent notes can describe several accounts on exactly one service.
    // Never associate keys across different URLs in an ambiguous paragraph.
    const sameBase = new Set(urls.map(cleanEndpointUrl)).size === 1;
    const sameProtocol = sameBase && new Set(urls.map(url => inferProtocolAndHint(url).protocol)).size === 1;
    if (sameBase) {
      const keys = [...new Set(chunk.split("\n").map(extractKeyFromChunk).filter(Boolean))];
      if (keys.length > 1) {
        const entries = chunk.split(/(?=https?:\/\/)/i).filter(part => /https?:\/\//i.test(part));
        const byAccount = entries.length === keys.length && entries.every((part, i) => extractKeyFromChunk(part) === keys[i]);
        if (byAccount || sameProtocol) {
          keys.forEach((credential, i) => {
            const part = byAccount ? entries[i]! : chunk;
            pushCandidate(nameHint, byAccount ? urls[i]! : urls[0]!, credential, extractModelsFromChunk(part), part);
          });
          continue;
        }
      }
    }

    if (urls.length === 1) {
      pushCandidate(nameHint, urls[0]!, key, models, chunk);
    } else if (urls.length > 1) {
      // Never broadcast a single secret across multiple URLs in the same paragraph.
      for (const u of new Set(urls)) {
        pushCandidate(nameHint, u, sameProtocol ? key : "", models, chunk);
      }
    } else if (key) {
      const presetId = key.startsWith("sk-ant-") ? "anthropic" : key.startsWith("AIza") ? "google"
        : key.startsWith("tp-") ? "mimo-plan" : key.startsWith("sk-or-v1-") ? "openrouter" : undefined;
      const preset = PROVIDER_PRESETS.find(p => p.id === presetId);
      if (preset) pushCandidate(nameHint, preset.baseUrl, key, models, chunk, preset.protocol);
    }
  }

  return preview();
}

export function applyParsedImportCandidates(
  store: BridgeStore,
  items: Array<Omit<Account, "sourceId"> & Partial<AccountChoice>>,
) {
  const accounts: Account[] = [];
  const choices: AccountChoice[] = [];
  for (const [index, item] of items.entries()) {
    const sourceId = item.sourceId || "paste-" + (index + 1);
    if (!sourceId.startsWith("paste-")) throw new Error("Invalid paste identity");
    choices.push({ ...item, sourceId });
    const baseUrl = cleanEndpointUrl(item.baseUrl);
    let url: URL;
    try { url = validateUpstreamUrl(baseUrl); }
    catch { continue; }
    if (isLoopbackHost(url) && !isOllamaLocal(url)) continue;
    accounts.push({ ...item, sourceId, baseUrl, apiKey: item.apiKey.trim(),
      name: item.name.trim() || url.hostname, defaultModel: item.defaultModel?.trim() || item.enabledModels?.[0] });
  }
  return applyAccounts(store, accounts, choices);
}
