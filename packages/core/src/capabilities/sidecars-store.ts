import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, jsonText, object } from "../config/atomic.js";
import { resolveGeminiSearchUpstream } from "./web-search.js";
import type { UpstreamProfile } from "../types.js";

export type WebSearchMode = "auto" | "gemini" | "tavily" | "bocha" | "brave" | "searxng" | "bing-rss" | "off" | "monid" | "keenable" | "searchapi";
export type ImageSidecarMode = "auto" | "custom" | "off";
export type FastTierMode = "off" | "custom";

export interface SubagentTargetConfig {
  mode: FastTierMode;
  upstreamId?: string;
  model?: string;
}

export interface CapabilitySidecarsConfig {
  version: 1;
  search: {
    mode: WebSearchMode;
    geminiUpstreamId?: string;
    geminiModel?: string;
    tavilyApiKey?: string;
    bochaApiKey?: string;
    braveApiKey?: string;
    searchapiApiKey?: string;
    searxngUrl?: string;
    maxResults?: number;
  };
  image: {
    mode: ImageSidecarMode;
    upstreamId?: string;
    model?: string;
  };
  fast?: {
    mode: FastTierMode;
    upstreamId?: string;
    model?: string;
  };
  subagents?: {
    browser?: SubagentTargetConfig;
    research?: SubagentTargetConfig;
  };
}

export interface EffectiveTargetStatus {
  mode: FastTierMode;
  ready: boolean;
  activeLabel: string;
  resolvedUpstreamName?: string;
  resolvedModel?: string;
}

export interface EffectiveCapabilityStatus {
  search: {
    mode: WebSearchMode;
    activeTier: "native-auto" | "unconfigured" | "gemini-reuse" | "tavily" | "bocha" | "brave" | "searxng" | "bing-rss" | "off" | "monid" | "keenable" | "searchapi";
    activeLabel: string;
    geminiAvailable: boolean;
    geminiUpstreamName?: string;
    monidAvailable?: boolean;
    tavilyAvailable: boolean;
    tavilySource?: "config" | "env";
    bochaAvailable: boolean;
    bochaSource?: "config" | "env";
    braveAvailable: boolean;
    braveSource?: "config" | "env";
    searchapiAvailable: boolean;
    searchapiSource?: "config" | "env";
    searxngConfigured: boolean;
  };
  image: {
    mode: ImageSidecarMode;
    ready: boolean;
    activeLabel: string;
    resolvedUpstreamName?: string;
    resolvedModel?: string;
  };
  fast: EffectiveTargetStatus;
  subagents: {
    browser: EffectiveTargetStatus;
    research: EffectiveTargetStatus;
  };
  attachments: {
    anthropicPdfNative: true;
    openaiNonImageSafeDowngrade: true;
  };
}

export interface MaskedCapabilitySidecarsConfig {
  version: 1;
  search: {
    mode: WebSearchMode;
    geminiUpstreamId?: string;
    geminiModel?: string;
    hasTavilyApiKey: boolean;
    tavilyApiKeyMasked: string;
    hasBochaApiKey: boolean;
    bochaApiKeyMasked: string;
    hasBraveApiKey: boolean;
    braveApiKeyMasked: string;
    hasSearchapiApiKey: boolean;
    searchapiApiKeyMasked: string;
    searxngUrl?: string;
    maxResults: number;
  };
  image: {
    mode: ImageSidecarMode;
    upstreamId?: string;
    model?: string;
  };
  fast: {
    mode: FastTierMode;
    upstreamId?: string;
    model?: string;
  };
  subagents: {
    browser: SubagentTargetConfig;
    research: SubagentTargetConfig;
  };
  effective: EffectiveCapabilityStatus;
}

const MASK = "********";
const VALID_SEARCH_MODES = new Set<WebSearchMode>([
  "auto", "gemini", "tavily", "bocha", "brave", "searxng", "bing-rss", "off", "monid", "keenable", "searchapi",
]);
const VALID_IMAGE_MODES = new Set<ImageSidecarMode>(["auto", "custom", "off"]);
const VALID_FAST_MODES = new Set<FastTierMode>(["off", "custom"]);

export const DEFAULT_CAPABILITY_SIDECARS: CapabilitySidecarsConfig = {
  version: 1,
  search: { mode: "auto", maxResults: 5 },
  image: { mode: "off" },
  fast: { mode: "off" },
};

function cleanStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function isKnownOpenAIImageHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === "api.openai.com" ||
      isAgnesHost(host) ||
      host.endsWith(".siliconflow.cn") ||
      host === "api.siliconflow.cn" ||
      host === "api-inference.modelscope.cn" ||
      host.endsWith(".volces.com") ||
      host === "open.bigmodel.cn" ||
      host === "api.together.xyz"
    );
  } catch {
    return false;
  }
}

function isAgnesHost(host: string): boolean {
  return host === "agnes-ai.com" || host.endsWith(".agnes-ai.com");
}

export function configuredImageModel(upstream: UpstreamProfile, model = "", mode: ImageSidecarMode = "auto"): string {
  if (!/^agnes-/i.test(model)) return model;
  if (upstream.protocol === "google-native") return "";
  if (mode === "custom") return model;
  try {
    return isAgnesHost(new URL(upstream.baseUrl).hostname.toLowerCase()) ? model : "";
  } catch {
    return "";
  }
}

export function defaultImageModelForUpstream(u: UpstreamProfile): string {
  if (u.protocol === "google-native") return "gemini-3.1-flash-lite-image";
  try {
    const host = new URL(u.baseUrl).hostname.toLowerCase();
    if (isAgnesHost(host)) return "agnes-image-2.1-flash";
    if (host.includes("siliconflow")) return "black-forest-labs/FLUX.1-schnell";
    if (host.includes("modelscope.cn")) return "AI-ModelScope/FLUX.1-dev";
    if (host.includes("bigmodel.cn")) return "cogview-4-250304";
    if (host.includes("volces.com")) return "doubao-seedream-3-0-t2i-250415";
  } catch { /* ignore */ }
  return "gpt-image-1";
}

export class CapabilitySidecarStore {
  private readonly filePath: string;
  private config: CapabilitySidecarsConfig = structuredClone(DEFAULT_CAPABILITY_SIDECARS);

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "capability-sidecars.json");
    this.reload();
  }

  reload(): void {
    if (!existsSync(this.filePath)) {
      this.config = structuredClone(DEFAULT_CAPABILITY_SIDECARS);
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      this.config = this.validate(raw, this.config);
    } catch {
      this.config = structuredClone(DEFAULT_CAPABILITY_SIDECARS);
    }
  }

  get(): CapabilitySidecarsConfig {
    return structuredClone(this.config);
  }

  getResolvedKeys(): { tavily?: string; bocha?: string; brave?: string; searchapi?: string } {
    return {
      tavily: this.config.search.tavilyApiKey || cleanStr(process.env.TAVILY_API_KEY),
      bocha: this.config.search.bochaApiKey || cleanStr(process.env.BOCHA_API_KEY),
      brave: this.config.search.braveApiKey || cleanStr(process.env.BRAVE_API_KEY),
      searchapi: this.config.search.searchapiApiKey || cleanStr(process.env.SEARCHAPI_API_KEY),
    };
  }

  getEffectiveStatus(upstreams: UpstreamProfile[]): EffectiveCapabilityStatus {
    const enabled = upstreams.filter(u => u.enabled && Boolean(u.apiKey));
    const geminiUpstream = resolveGeminiSearchUpstream(this.config, enabled);

    const tavilyEnv = cleanStr(process.env.TAVILY_API_KEY);
    const bochaEnv = cleanStr(process.env.BOCHA_API_KEY);
    const monidAvailable = Boolean(cleanStr(process.env.MONID_API_KEY));
    const braveEnv = cleanStr(process.env.BRAVE_API_KEY);
    const searchapiEnv = cleanStr(process.env.SEARCHAPI_API_KEY);

    const tavilySource = this.config.search.tavilyApiKey ? "config" : tavilyEnv ? "env" : undefined;
    const bochaSource = this.config.search.bochaApiKey ? "config" : bochaEnv ? "env" : undefined;
    const braveSource = this.config.search.braveApiKey ? "config" : braveEnv ? "env" : undefined;
    const searchapiSource = this.config.search.searchapiApiKey ? "config" : searchapiEnv ? "env" : undefined;
    const searxngConfigured = Boolean(this.config.search.searxngUrl);

    const mode = this.config.search.mode;
    let activeTier: EffectiveCapabilityStatus["search"]["activeTier"] = "unconfigured";
    let activeLabel = "未配置";

    if (mode === "auto") {
      activeTier = "native-auto";
      activeLabel = "跟随主模型";
    } else if (mode === "off") {
      activeTier = "off";
      activeLabel = "已关闭";
    } else if (mode === "gemini" && geminiUpstream) {
      activeTier = "gemini-reuse";
      activeLabel = `${geminiUpstream.name} · ${this.config.search.geminiModel || geminiUpstream.defaultModel}`;
    } else if (mode === "tavily" && tavilySource) {
      activeTier = "tavily";
      activeLabel = "Tavily Search API";
    } else if (mode === "bocha" && bochaSource) {
      activeTier = "bocha";
      activeLabel = "博查 Bocha AI Search";
    } else if (mode === "brave" && braveSource) {
      activeTier = "brave";
      activeLabel = "Brave Search API";
    } else if (mode === "searchapi" && searchapiSource) {
      activeTier = "searchapi";
      activeLabel = "SearchApi (Google)";
    } else if (mode === "searxng" && searxngConfigured) {
      activeTier = "searxng";
      activeLabel = "SearXNG 自建搜索";
    } else if (mode === "monid" && monidAvailable) {
      activeTier = "monid";
      activeLabel = "Monid (EveryInfra)";
    } else if (mode === "keenable") {
      activeTier = "keenable";
      activeLabel = "Keenable（免 Key）";
    } else if (mode === "bing-rss") {
      activeTier = "bing-rss";
      activeLabel = "Bing 中文 RSS（免 Key）";
    }

    // Image sidecar resolution
    const imageMode = this.config.image.mode;
    let imgUpstream: UpstreamProfile | undefined;
    if (imageMode === "custom" && this.config.image.upstreamId) {
      imgUpstream = enabled.find(u => u.id === this.config.image.upstreamId);
    } else if (imageMode === "auto") {
      imgUpstream =
        enabled.find(u => u.protocol === "google-native") ??
        enabled.find(u => u.protocol === "openai" && isKnownOpenAIImageHost(u.baseUrl));
    }
    const resolvedModel = imgUpstream
      ? (configuredImageModel(imgUpstream, this.config.image.model, imageMode) || defaultImageModelForUpstream(imgUpstream))
      : undefined;

    return {
      search: {
        mode,
        activeTier,
        activeLabel,
        geminiAvailable: Boolean(geminiUpstream),
        geminiUpstreamName: geminiUpstream?.name,
        ...(monidAvailable ? { monidAvailable } : {}),
        tavilyAvailable: Boolean(tavilySource),
        tavilySource,
        bochaAvailable: Boolean(bochaSource),
        bochaSource,
        braveAvailable: Boolean(braveSource),
        braveSource,
        searchapiAvailable: Boolean(searchapiSource),
        searchapiSource,
        searxngConfigured,
      },
      image: {
        mode: imageMode,
        ready: imageMode !== "off" && Boolean(imgUpstream),
        activeLabel: imageMode === "off"
          ? "已关闭"
          : imgUpstream
            ? `${imageMode === "custom" ? "已指定" : "自动选择"} (${imgUpstream.name} · ${resolvedModel})`
            : "未配置",
        resolvedUpstreamName: imgUpstream?.name,
        resolvedModel,
      },
      fast: (() => {
        const fm = this.config.fast?.mode ?? "off";
        const fu = fm === "custom" && this.config.fast?.upstreamId
          ? enabled.find(u => u.id === this.config.fast?.upstreamId)
          : undefined;
        const fModel = fu ? (this.config.fast?.model || fu.defaultModel || fu.enabledModels?.[0]) : undefined;
        const ready = fm === "custom" && Boolean(fu && fModel);
        return {
          mode: fm,
          ready,
          activeLabel: ready ? `已启用 (${fu!.name} · ${fModel})` : "未启用（跟随主脑）",
          resolvedUpstreamName: fu?.name,
          resolvedModel: fModel,
        };
      })(),
      subagents: {
        browser: (() => {
          const cfg = this.config.subagents?.browser;
          const m = cfg?.mode ?? "off";
          const u = m === "custom" && cfg?.upstreamId ? enabled.find(x => x.id === cfg.upstreamId) : undefined;
          const mdl = u ? (cfg?.model || u.defaultModel || u.enabledModels?.[0]) : undefined;
          const ready = m === "custom" && Boolean(u && mdl);
          return {
            mode: m,
            ready,
            activeLabel: ready ? `已启用 (${u!.name} · ${mdl})` : "未启用（跟随主脑）",
            resolvedUpstreamName: u?.name,
            resolvedModel: mdl,
          };
        })(),
        research: (() => {
          const cfg = this.config.subagents?.research;
          const m = cfg?.mode ?? "off";
          const u = m === "custom" && cfg?.upstreamId ? enabled.find(x => x.id === cfg.upstreamId) : undefined;
          const mdl = u ? (cfg?.model || u.defaultModel || u.enabledModels?.[0]) : undefined;
          const ready = m === "custom" && Boolean(u && mdl);
          return {
            mode: m,
            ready,
            activeLabel: ready ? `已启用 (${u!.name} · ${mdl})` : "未启用（跟随主脑）",
            resolvedUpstreamName: u?.name,
            resolvedModel: mdl,
          };
        })(),
      },
      attachments: {
        anthropicPdfNative: true,
        openaiNonImageSafeDowngrade: true,
      },
    };
  }

  getMasked(upstreams: UpstreamProfile[]): MaskedCapabilitySidecarsConfig {
    const s = this.config.search;
    return {
      version: 1,
      search: {
        mode: s.mode,
        geminiUpstreamId: s.geminiUpstreamId,
        geminiModel: s.geminiModel,
        hasTavilyApiKey: Boolean(s.tavilyApiKey),
        tavilyApiKeyMasked: s.tavilyApiKey ? MASK : "",
        hasBochaApiKey: Boolean(s.bochaApiKey),
        bochaApiKeyMasked: s.bochaApiKey ? MASK : "",
        hasBraveApiKey: Boolean(s.braveApiKey),
        braveApiKeyMasked: s.braveApiKey ? MASK : "",
        hasSearchapiApiKey: Boolean(s.searchapiApiKey),
        searchapiApiKeyMasked: s.searchapiApiKey ? MASK : "",
        searxngUrl: s.searxngUrl,
        maxResults: s.maxResults ?? 5,
      },
      image: { ...this.config.image },
      fast: { mode: this.config.fast?.mode ?? "off", upstreamId: this.config.fast?.upstreamId, model: this.config.fast?.model },
      subagents: {
        browser: {
          mode: this.config.subagents?.browser?.mode ?? "off",
          upstreamId: this.config.subagents?.browser?.upstreamId,
          model: this.config.subagents?.browser?.model,
        },
        research: {
          mode: this.config.subagents?.research?.mode ?? "off",
          upstreamId: this.config.subagents?.research?.upstreamId,
          model: this.config.subagents?.research?.model,
        },
      },
      effective: this.getEffectiveStatus(upstreams),
    };
  }

  set(input: unknown, upstreams: UpstreamProfile[]): MaskedCapabilitySidecarsConfig {
    const next = this.validate(input, this.config);
    atomicWrite(this.filePath, jsonText(next));
    this.config = next;
    return this.getMasked(upstreams);
  }

  private validate(raw: unknown, prev: CapabilitySidecarsConfig): CapabilitySidecarsConfig {
    const obj = object(raw);
    const searchRaw = obj.search !== undefined ? object(obj.search) : {};
    const imageRaw = obj.image !== undefined ? object(obj.image) : {};
    const fastRaw = obj.fast !== undefined ? object(obj.fast) : {};
    const subagentsRaw = obj.subagents !== undefined ? object(obj.subagents) : {};
    const browserRaw = subagentsRaw.browser !== undefined ? object(subagentsRaw.browser) : {};
    const researchRaw = subagentsRaw.research !== undefined ? object(subagentsRaw.research) : {};
    const parseSubTarget = (rawTarget: Record<string, unknown>, prevTarget?: SubagentTargetConfig): SubagentTargetConfig => {
      const m = typeof rawTarget.mode === "string" && VALID_FAST_MODES.has(rawTarget.mode as FastTierMode)
        ? (rawTarget.mode as FastTierMode)
        : (prevTarget?.mode ?? "off");
      return {
        mode: m,
        upstreamId: rawTarget.upstreamId === undefined ? prevTarget?.upstreamId : cleanStr(rawTarget.upstreamId),
        model: rawTarget.model === undefined ? prevTarget?.model : cleanStr(rawTarget.model),
      };
    };

    const searchMode = typeof searchRaw.mode === "string" && VALID_SEARCH_MODES.has(searchRaw.mode as WebSearchMode)
      ? (searchRaw.mode as WebSearchMode)
      : prev.search.mode;
    const imageMode = typeof imageRaw.mode === "string" && VALID_IMAGE_MODES.has(imageRaw.mode as ImageSidecarMode)
      ? (imageRaw.mode as ImageSidecarMode)
      : prev.image.mode;
    const fastMode = typeof fastRaw.mode === "string" && VALID_FAST_MODES.has(fastRaw.mode as FastTierMode)
      ? (fastRaw.mode as FastTierMode)
      : (prev.fast?.mode ?? "off");

    const resolveSecret = (incoming: unknown, old?: string): string | undefined => {
      if (incoming === undefined) return old;
      if (typeof incoming !== "string") throw new Error("Invalid sidecar API key");
      const trimmed = incoming.trim();
      if (!trimmed) return undefined;
      return trimmed === MASK ? old : trimmed;
    };

    const searxngUrl = searchRaw.searxngUrl === undefined
      ? prev.search.searxngUrl
      : cleanStr(searchRaw.searxngUrl);
    if (searxngUrl) {
      const parsed = new URL(searxngUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new Error("Invalid SearXNG URL");
      }
    }

    const maxResultsRaw = searchRaw.maxResults ?? prev.search.maxResults ?? 5;
    const maxResults = typeof maxResultsRaw === "number" && Number.isSafeInteger(maxResultsRaw)
      ? Math.min(10, Math.max(1, maxResultsRaw))
      : 5;

    return {
      version: 1,
      search: {
        mode: searchMode,
        geminiUpstreamId: searchRaw.geminiUpstreamId === undefined ? prev.search.geminiUpstreamId : cleanStr(searchRaw.geminiUpstreamId),
        geminiModel: searchRaw.geminiModel === undefined ? prev.search.geminiModel : cleanStr(searchRaw.geminiModel),
        tavilyApiKey: resolveSecret(searchRaw.tavilyApiKey, prev.search.tavilyApiKey),
        bochaApiKey: resolveSecret(searchRaw.bochaApiKey, prev.search.bochaApiKey),
        braveApiKey: resolveSecret(searchRaw.braveApiKey, prev.search.braveApiKey),
        searchapiApiKey: resolveSecret(searchRaw.searchapiApiKey, prev.search.searchapiApiKey),
        searxngUrl,
        maxResults,
      },
      image: {
        mode: imageMode,
        upstreamId: imageRaw.upstreamId === undefined ? prev.image.upstreamId : cleanStr(imageRaw.upstreamId),
        model: imageRaw.model === undefined ? prev.image.model : cleanStr(imageRaw.model),
      },
      fast: {
        mode: fastMode,
        upstreamId: fastRaw.upstreamId === undefined ? prev.fast?.upstreamId : cleanStr(fastRaw.upstreamId),
        model: fastRaw.model === undefined ? prev.fast?.model : cleanStr(fastRaw.model),
      },
      subagents: {
        browser: parseSubTarget(browserRaw, prev.subagents?.browser),
        research: parseSubTarget(researchRaw, prev.subagents?.research),
      },
    };
  }
}
