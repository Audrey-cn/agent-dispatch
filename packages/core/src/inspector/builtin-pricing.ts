/**
 * Built-in offline model reference pricing (USD per 1M tokens).
 *
 * Rates are reference estimates only — never billing evidence. The base list is
 * the CC Switch public catalog (v4.0.57–v4.0.62, December 2026) plus December
 * 2026 flagship aliases that shipped after the snapshot.
 */
import { parseModelEffort } from "../sanitizer/effort.js";

export interface BuiltinModelPrice {
  /** Canonical catalog model id, not the raw lookup key. */
  modelId: string;
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read tokens. */
  cached: number;
  /** DeepSeek V4 family only, when peak pricing is active. */
  tier?: "peak" | "off-peak";
}

export interface BuiltinPriceOptions {
  /** When the call happened; decides the DeepSeek V4 tier. Default: peak rate. */
  timestamp?: string | number | Date;
  /** Set false to always use the off-peak rate for DeepSeek V4. Default: true. */
  deepseekPeakPricing?: boolean;
  /** Multiplier applied to the estimated total (e.g. relay markup). */
  costMultiplier?: number;
}

export interface ReferenceCostEstimate {
  usd: number;
  modelId: string;
  input: number;
  output: number;
  cached: number;
  tier?: "peak" | "off-peak";
}

interface CatalogEntry {
  id: string;
  input: number;
  output: number;
  cached: number;
}

const CATALOG: CatalogEntry[] = [
  // ── CC Switch public catalog snapshot (83 models) ──
  { id: "claude-fable-5-1", input: 10, output: 50, cached: 0.25 },
  { id: "claude-fable-5-2", input: 8, output: 40, cached: 0.2 },
  { id: "claude-haiku-5-5", input: 0.1, output: 0.5, cached: 0.01 },
  { id: "claude-opus-5", input: 5, output: 25, cached: 0.5 },
  { id: "claude-opus-5-5", input: 4, output: 20, cached: 0.2 },
  { id: "claude-sonnet-5", input: 2, output: 10, cached: 0.2 },
  { id: "claude-sonnet-5-5", input: 2, output: 10, cached: 0.1 },
  { id: "deepseek-flash", input: 0.15, output: 0.6, cached: 0.003 },
  { id: "deepseek-v4-pro", input: 0.66, output: 1.98, cached: 0.022 },
  { id: "gemini-3.5-flash-lite", input: 0.3, output: 2.5, cached: 0.03 },
  { id: "gemini-3.6-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { id: "gemini-3.7-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { id: "gemini-3.8-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { id: "gemini-4-argon", input: 4, output: 20, cached: 0.2 },
  { id: "gemini-4-carbon", input: 4, output: 20, cached: 0.2 },
  { id: "gemini-4-hydrogen", input: 1.5, output: 7.5, cached: 0.075 },
  { id: "gemini-4-neon", input: 3, output: 15, cached: 0.15 },
  { id: "gemini-flash-latest", input: 0.75, output: 3.75, cached: 0.075 },
  { id: "gemini-flash-lite-latest", input: 0.3, output: 2.5, cached: 0.03 },
  { id: "glm-5.1", input: 1.4, output: 4.4, cached: 0.26 },
  { id: "glm-5.2", input: 1.4, output: 4.4, cached: 0.26 },
  { id: "glm-5.3", input: 1.4, output: 4.4, cached: 0.26 },
  { id: "glm-5.3-flash", input: 0.15, output: 0.5, cached: 0.03 },
  { id: "glm-5.3-flashx", input: 0.37, output: 1.25, cached: 0.075 },
  { id: "glm-5.3-flashx-legal", input: 0.37, output: 1.25, cached: 0.075 },
  { id: "glm-5.4", input: 1.4, output: 4.4, cached: 0.26 },
  { id: "glm-5v-turbo", input: 1.2, output: 4, cached: 0.24 },
  { id: "gpt-6-astra", input: 10, output: 50, cached: 1 },
  { id: "gpt-6-astra-healthcare", input: 10, output: 50, cached: 1 },
  { id: "gpt-6-luna", input: 0.1, output: 0.5, cached: 0.01 },
  { id: "gpt-6-luna-healthcare", input: 0.1, output: 0.5, cached: 0.01 },
  { id: "gpt-6-sol", input: 2, output: 10, cached: 0.2 },
  { id: "gpt-6.1-sol", input: 2, output: 10, cached: 0.1 },
  { id: "gpt-6.1-sol-healthcare", input: 2, output: 10, cached: 0.1 },
  { id: "gpt-6.1-terra", input: 1, output: 5, cached: 0.05 },
  { id: "gpt-6.1-terra-healthcare", input: 1, output: 5, cached: 0.05 },
  { id: "gpt-6.2-astra", input: 8, output: 40, cached: 0.4 },
  { id: "gpt-6.2-astra-healthcare", input: 8, output: 40, cached: 0.4 },
  { id: "gpt-6.2-sol", input: 2, output: 10, cached: 0.1 },
  { id: "gpt-6.2-sol-healthcare", input: 2, output: 10, cached: 0.1 },
  { id: "gpt-6.3-astra", input: 8, output: 40, cached: 0.4 },
  { id: "gpt-6.3-astra-healthcare", input: 8, output: 40, cached: 0.4 },
  { id: "gpt-daybreak-blue-latest", input: 4, output: 20, cached: 0.4 },
  { id: "gpt-daybreak-red-latest", input: 12.5, output: 75, cached: 1.25 },
  { id: "grok-4.20-0309-non-reasoning", input: 1.25, output: 2.5, cached: 0.2 },
  { id: "grok-4.20-0309-reasoning", input: 1.25, output: 2.5, cached: 0.2 },
  { id: "grok-4.3", input: 1.25, output: 2.5, cached: 0.2 },
  { id: "grok-4.5", input: 2, output: 6, cached: 0.3 },
  { id: "grok-4.6", input: 2, output: 6, cached: 0.5 },
  { id: "grok-4.7", input: 2, output: 6, cached: 0.5 },
  { id: "grok-build-0.1", input: 1, output: 2, cached: 0.2 },
  { id: "kimi-k2.6", input: 0.95, output: 4, cached: 0.16 },
  { id: "kimi-k2.7-code", input: 0.95, output: 4, cached: 0.19 },
  { id: "kimi-k2.7-code-highspeed", input: 1.9, output: 8, cached: 0.38 },
  { id: "kimi-k3", input: 3, output: 15, cached: 0.3 },
  { id: "kimi-k3.1-pro", input: 2, output: 10, cached: 0.2 },
  { id: "kimi-k3.1-pro-highspeed", input: 4, output: 20, cached: 0.2 },
  { id: "longcat-2.0", input: 0.3, output: 1.2, cached: 0.006 },
  { id: "longcat-2.5", input: 0.3, output: 1.2, cached: 0.006 },
  { id: "longcat-2.5-preview", input: 0.3, output: 1.2, cached: 0.006 },
  { id: "mimo-v2.5", input: 0.14, output: 0.28, cached: 0.0028 },
  { id: "mimo-v2.5-pro", input: 0.435, output: 0.87, cached: 0.0036 },
  { id: "mimo-v2.5-pro-ultraspeed", input: 1.305, output: 2.61, cached: 0.0108 },
  { id: "mimo-v2.6-flash", input: 0.14, output: 0.28, cached: 0.0028 },
  { id: "mimo-v2.6-pro", input: 0.435, output: 0.87, cached: 0.0036 },
  { id: "mimo-v2.6-pro-ultraspeed", input: 4.35, output: 8.7, cached: 0.036 },
  { id: "minimax-m2.1", input: 0.3, output: 1.2, cached: 0.03 },
  { id: "minimax-m2.5", input: 0.3, output: 1.2, cached: 0.03 },
  { id: "minimax-m2.5-highspeed", input: 0.6, output: 2.4, cached: 0.06 },
  { id: "minimax-m2.7", input: 0.3, output: 1.2, cached: 0.06 },
  { id: "minimax-m2.7-highspeed", input: 0.6, output: 2.4, cached: 0.06 },
  { id: "minimax-m3", input: 0.3137, output: 1.2549, cached: 0.0627 },
  { id: "minimax-m3.1-flash", input: 0.1494, output: 0.5976, cached: 0.0149 },
  { id: "minimax-m4", input: 0.7491, output: 2.9963, cached: 0.0449 },
  { id: "minimax-m4-highspeed", input: 1.4981, output: 5.9925, cached: 0.0899 },
  { id: "qwen3.7-flash", input: 0.03, output: 0.13, cached: 0.006 },
  { id: "qwen3.7-max", input: 2.5, output: 7.5, cached: 0.5 },
  { id: "qwen3.7-plus", input: 0.4, output: 1.6, cached: 0.08 },
  { id: "qwen3.8-flash", input: 0.113, output: 0.382, cached: 0.014 },
  { id: "qwen3.8-max", input: 2, output: 6, cached: 0.25 },
  { id: "qwen3.8-omni-flash", input: 0.15, output: 0.47, cached: 0.016 },
  { id: "qwen4-35b-a3b", input: 0.06, output: 0.36, cached: 0.003 },
  { id: "qwen4-max", input: 1.413, output: 4.24, cached: 0.071 },
  // ── December 2026 flagship & Claude 4.6 entries ──
  // Dot forms (claude-opus-5.6, claude-sonnet-4.6, deepseek-v4.1-flash, ...) normalize to these keys.
  { id: "claude-opus-4-6", input: 5, output: 25, cached: 0.5 },
  { id: "claude-sonnet-4-6", input: 3, output: 15, cached: 0.3 },
  { id: "claude-opus-5-6", input: 4, output: 20, cached: 0.2 },
  { id: "claude-sonnet-5-6", input: 2, output: 10, cached: 0.1 },
  { id: "gemini-4-helium", input: 1.25, output: 10, cached: 0.125 },
  { id: "kimi-k3.2-flash", input: 0.2, output: 1, cached: 0.04 },
  { id: "doubao-seed-2.2-turbo", input: 0.15, output: 0.6, cached: 0.03 },
  { id: "step-5", input: 0.5, output: 2, cached: 0.1 },
  { id: "hy4flash-free", input: 0, output: 0, cached: 0 },
  // DeepSeek V4.1 tier aliases, priced like deepseek-flash.
  { id: "deepseek-v4-1-flash", input: 0.15, output: 0.6, cached: 0.003 },
  { id: "deepseek-v4-1-flash-economy", input: 0.15, output: 0.6, cached: 0.003 },
];

/** Canonical lookup key: effort-free, namespace-free, dot/hyphen-insensitive. */
function normalize(modelId: string): string {
  const id = parseModelEffort(modelId.trim()).slotId.toLowerCase();
  return id.slice(id.lastIndexOf("/") + 1).replace(/\[\d+[km]\]$/, "").replace(/\./g, "-");
}

/**
 * Match tries the id as given first so real `-max` models (qwen4-max) are never
 * stripped into junk, then progressively relaxes effort suffixes and trailing
 * date snapshots (deepseek-v4-1-flash-economy-261214). Unknown strings stay unmatched.
 */
function candidates(id: string): string[] {
  const out = new Set<string>();
  for (const form of [id, id.replace(/-(?:low|medium|high|xhigh|max)$/, "")]) {
    out.add(form);
    const noDate = form.replace(/-(?:\d{6}|\d{8})$/, "");
    if (noDate !== form) {
      out.add(noDate);
      out.add(noDate.replace(/-[^-]+$/, "")); // snapshot trails a variant suffix (…-economy-261214)
    }
  }
  return [...out];
}

const PRICE_BY_ID = new Map<string, CatalogEntry>();
for (const entry of CATALOG) {
  const key = normalize(entry.id);
  if (PRICE_BY_ID.has(key)) throw new Error(`duplicate builtin price id: ${entry.id}`);
  PRICE_BY_ID.set(key, entry);
}

const isDeepseekV4 = (id: string) => id.startsWith("deepseek-v4") || id.startsWith("deepseek-flash");

/**
 * DeepSeek's own hours: peak is 01:00–04:00 and 06:00–10:00 UTC (09:00–12:00 and
 * 14:00–18:00 in Beijing), Monday to Friday. The catalog has the off-peak rate,
 * and the peak rate is twice that. Chinese public holidays are off-peak too, but
 * are not known here, so they count as normal days. No timestamp prices at peak.
 * https://api-docs.deepseek.com/quick_start/pricing
 */
function deepseekTier(timestamp: string | number | Date | undefined): "peak" | "off-peak" {
  if (timestamp === undefined) return "peak";
  const at = new Date(timestamp);
  if (Number.isNaN(at.getTime())) return "peak";
  // In these hours the weekday is the same in UTC and in Beijing.
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)) ? "peak" : "off-peak";
}

/**
 * Look up built-in reference pricing (USD per 1M tokens) for a model id.
 * Accepts provider prefixes (`openai/gpt-6.2-sol`), context suffixes
 * (`[1m]`/`[200k]`), effort suffixes (`-high`, `@effort-high`), dot/hyphen
 * variants (`claude-sonnet-5.6` = `claude-sonnet-5-6`) and trailing date
 * snapshots. Returns undefined for anything not in the catalog.
 */
export function lookupBuiltinModelPrice(modelId: string, options?: BuiltinPriceOptions): BuiltinModelPrice | undefined {
  const entry = candidates(normalize(modelId)).map(key => PRICE_BY_ID.get(key)).find(Boolean);
  if (!entry) return undefined;
  const tier = isDeepseekV4(normalize(entry.id)) && options?.deepseekPeakPricing !== false
    ? deepseekTier(options?.timestamp)
    : undefined;
  const scale = tier === "peak" ? 2 : 1;
  return { modelId: entry.id, input: entry.input * scale, output: entry.output * scale, cached: entry.cached * scale, ...(tier ? { tier } : {}) };
}

/**
 * Offline reference cost estimate. Both cache-read and cache-creation tokens are
 * counted inside `promptTokenCount` (house convention): cache reads are charged
 * at the cache-read rate, cache writes at 1.25× input (Anthropic 5m TTL).
 * Returns undefined when the model has no built-in price.
 */
export function estimateReferenceUsd(
  modelId: string,
  usage: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    cachedContentTokenCount?: number;
    cacheCreationInputTokenCount?: number;
  },
  options?: BuiltinPriceOptions,
): ReferenceCostEstimate | undefined {
  const price = lookupBuiltinModelPrice(modelId, options);
  if (!price) return undefined;
  const cached = Math.min(Math.max(0, usage.cachedContentTokenCount ?? 0), usage.promptTokenCount);
  const cacheCreate = Math.min(Math.max(0, usage.cacheCreationInputTokenCount ?? 0), usage.promptTokenCount - cached);
  const uncached = usage.promptTokenCount - cached - cacheCreate;
  const usd = (uncached * price.input + cached * price.cached + cacheCreate * price.input * 1.25 + usage.candidatesTokenCount * price.output)
    / 1e6 * (options?.costMultiplier ?? 1);
  return { usd, modelId: price.modelId, input: price.input, output: price.output, cached: price.cached, ...(price.tier ? { tier: price.tier } : {}) };
}
