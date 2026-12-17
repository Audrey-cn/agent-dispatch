import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type UpstreamProfile, type UpstreamProtocol } from "../types.js";
import { readRowsReadOnly, DEFAULT_CC_SWITCH_DB_PATH } from "./cc-switch-import.js";
import { applyAccounts, previewAccounts, type Account, type AccountChoice, type AccountMatch } from "./account-import.js";
import { type BridgeStore, isUpstreamProtocol, validateUpstreamUrl } from "./store.js";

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

function extractTomlString(toml: string, key: string): string {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m");
  return re.exec(toml)?.[1]?.trim() ?? "";
}

interface KnownHostProfile {
  match: RegExp;
  name: string;
  protocol?: UpstreamProtocol;
  planHint?: string;
}

const KNOWN_HOSTS: KnownHostProfile[] = [
  { match: /token-plan-cn\.xiaomimimo\.com/i, name: "小米 MiMo · Token Plan", protocol: "openai", planHint: "Token Plan" },
  { match: /api\.xiaomimimo\.com/i, name: "小米 MiMo · 按量 API", protocol: "openai", planHint: "按量 API" },
  { match: /ark\.cn-beijing\.volces\.com\/api\/compatible/i, name: "火山方舟 · Coding Plan", protocol: "anthropic", planHint: "Coding Plan" },
  { match: /ark\.cn-beijing\.volces\.com\/api\/plan/i, name: "火山方舟 · Agent Plan", protocol: "openai", planHint: "Agent Plan" },
  { match: /ark\.cn-beijing\.volces\.com\/api\/coding/i, name: "火山方舟 · Coding Plan", protocol: "openai", planHint: "Coding Plan" },
  { match: /ark\.cn-beijing\.volces\.com/i, name: "火山方舟 · 标准 API", protocol: "openai", planHint: "按量 API" },
  { match: /api\.minimaxi\.com|api\.minimax\.cn/i, name: "MiniMax · 国内 Token Plan", protocol: "anthropic", planHint: "Token Plan" },
  { match: /api\.minimax\.io/i, name: "MiniMax · 国际版", protocol: "anthropic", planHint: "Token Plan" },
  { match: /api\.kimi\.com\/coding/i, name: "Kimi For Coding · 国内", protocol: "openai", planHint: "Coding Plan" },
  { match: /api\.kimi\.ai\/coding/i, name: "Kimi For Coding · 国际", protocol: "openai", planHint: "Coding Plan" },
  { match: /api\.moonshot\.cn/i, name: "Kimi / Moonshot", protocol: "openai", planHint: "按量 API" },
  { match: /open\.bigmodel\.cn\/api\/coding/i, name: "智谱 GLM · Coding Plan", protocol: "openai", planHint: "Coding Plan" },
  { match: /open\.bigmodel\.cn/i, name: "智谱 GLM", protocol: "openai", planHint: "按量 API" },
  { match: /api\.z\.ai/i, name: "Z.AI (智谱国际)", protocol: "openai", planHint: "按量 API" },
  { match: /api\.deepseek\.com\/anthropic/i, name: "DeepSeek 官方 · Anthropic", protocol: "anthropic", planHint: "按量 API" },
  { match: /api\.deepseek\.com/i, name: "DeepSeek 官方", protocol: "openai", planHint: "按量 API" },
  { match: /dashscope\.aliyuncs\.com/i, name: "阿里百炼 DashScope", protocol: "openai", planHint: "按量 API" },
  { match: /api\.siliconflow\.(cn|com)/i, name: "硅基流动 SiliconFlow", protocol: "openai", planHint: "聚合中转" },
  { match: /openrouter\.ai/i, name: "OpenRouter", protocol: "openai", planHint: "聚合中转" },
  { match: /generativelanguage\.googleapis\.com/i, name: "Google AI Studio", protocol: "google-native", planHint: "按量 API" },
  { match: /api\.anthropic\.com/i, name: "Anthropic 官方", protocol: "anthropic", planHint: "按量 API" },
  { match: /api\.openai\.com/i, name: "OpenAI 官方", protocol: "openai", planHint: "按量 API" },
  { match: /opencode\.ai\/(?:zen|inference)\/go/i, name: "OpenCode Go", protocol: "anthropic", planHint: "订阅 Plan" },
  { match: /(?:127\.0\.0\.1|localhost):11434/i, name: "Ollama 本地模型", protocol: "openai", planHint: "本地服务" },
];

export function inferProtocolAndHint(baseUrl: string, contextHint = ""): {
  protocol: UpstreamProtocol;
  suggestedName?: string;
  planHint?: string;
} {
  const known = KNOWN_HOSTS.find(k => k.match.test(baseUrl));
  const lowerUrl = baseUrl.toLowerCase();
  const lowerCtx = contextHint.toLowerCase();

  let protocol: UpstreamProtocol = known?.protocol ?? "openai";
  if (!known?.protocol) {
    if (lowerUrl.includes("generativelanguage.googleapis.com") || lowerUrl.includes("/v1beta/models") || /\bgemini[-_\s]?native\b/.test(lowerCtx)) {
      protocol = "google-native";
    } else if (lowerUrl.includes("/anthropic") || lowerUrl.includes("/messages") || lowerUrl.includes("/api/compatible") || /\banthropic\b|\bclaude\b/.test(lowerCtx)) {
      protocol = "anthropic";
    } else if (lowerUrl.includes("/responses") || /\bresponses\b|\bcodex\b/.test(lowerCtx)) {
      protocol = "openai-responses";
    } else {
      protocol = "openai";
    }
  }
  return { protocol, suggestedName: known?.name, planHint: known?.planHint };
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
    const toml = existsSync(codexTomlPath) ? readFileSync(codexTomlPath, "utf8") : "";
    const baseUrl = extractTomlString(toml, "base_url") || "https://api.openai.com/v1";
    const wireApi = extractTomlString(toml, "wire_api");
    const defaultModel = extractTomlString(toml, "model");
    const apiKey = str(codexAuth?.OPENAI_API_KEY);
    try {
      const parsed = validateUpstreamUrl(baseUrl);
      if (apiKey && !isLoopbackHost(parsed)) {
        const inferred = inferProtocolAndHint(baseUrl, wireApi || "codex");
        out.push({
          sourceId: "local-codex",
          source: "codex",
          sourceLabel: "Codex CLI",
          appType: "codex",
          name: inferred.suggestedName ? `${inferred.suggestedName} (Codex)` : "Codex 当前配置",
          protocol: wireApi === "chat" ? "openai" : "openai-responses",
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
  return raw
    .trim()
    .replace(/[.,;]+$/, "")
    .replace(/\/(chat\/completions|responses|messages|models)\/?$/i, "")
    .replace(/\/+$/, "");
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
      const apiKey = str(obj.apiKey) || str(obj.api_key) || str(obj.token) || str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY) || str(env.OPENAI_API_KEY) || str(env.GEMINI_API_KEY);
      if (!baseUrl) continue;
      const rawModels = Array.isArray(obj.enabledModels) ? obj.enabledModels : Array.isArray(obj.models) ? obj.models : [];
      const models = rawModels.map(m => typeof m === "string" ? m : str((m as Record<string, unknown>)?.id)).filter(Boolean);
      const defModel = str(obj.defaultModel) || str(obj.model) || str(env.ANTHROPIC_MODEL);
      if (defModel) models.unshift(defModel);
      const protocol = isUpstreamProtocol(obj.protocol) ? obj.protocol : undefined;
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

    const inferred = inferProtocolAndHint(baseUrl, contextText);
    const protocol = explicitProtocol ?? inferred.protocol;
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
    if (new Set(urls.map(cleanEndpointUrl)).size === 1) {
      const keys = [...new Set(chunk.split("\n").map(extractKeyFromChunk).filter(Boolean))];
      if (keys.length > 1) {
        const entries = chunk.split(/(?=https?:\/\/)/i).filter(part => /https?:\/\//i.test(part));
        const byAccount = entries.length === keys.length && entries.every((part, i) => extractKeyFromChunk(part) === keys[i]);
        keys.forEach((credential, i) => {
          const part = byAccount ? entries[i]! : chunk;
          pushCandidate(nameHint, urls[0]!, credential, extractModelsFromChunk(part), part);
        });
        continue;
      }
    }

    if (urls.length === 1) {
      pushCandidate(nameHint, urls[0]!, key, models, chunk);
    } else if (urls.length > 1) {
      // Never broadcast a single secret across multiple URLs in the same paragraph.
      const uniqueUrls = [...new Set(urls.map(cleanEndpointUrl))].filter(Boolean);
      for (const u of uniqueUrls) {
        pushCandidate(nameHint, u, uniqueUrls.length === 1 ? key : "", models, chunk);
      }
    } else if (key) {
      // Bare key without URL — infer official endpoint from key prefix!
      if (key.startsWith("sk-ant-")) {
        pushCandidate(nameHint || "Anthropic 官方", "https://api.anthropic.com", key, models, chunk);
      } else if (key.startsWith("AIza")) {
        pushCandidate(nameHint || "Google AI Studio", "https://generativelanguage.googleapis.com", key, models, chunk);
      } else if (key.startsWith("tp-")) {
        pushCandidate(nameHint || "小米 MiMo · Token Plan", "https://token-plan-cn.xiaomimimo.com/v1", key, models, chunk);
      } else if (key.startsWith("sk-or-v1-")) {
        pushCandidate(nameHint || "OpenRouter", "https://openrouter.ai/api/v1", key, models, chunk);
      }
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
