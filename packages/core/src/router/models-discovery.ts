import { endpoint, readJson, requireOk, UpstreamError } from "../adapters/shared.js";
import { dispatchFetch, probeNetworkAdvice, type NetworkAdvice } from "../adapters/transport.js";
import { object } from "../config/atomic.js";
import type { ModelHint, UpstreamProfile } from "../types.js";
import { findProviderPreset } from "./provider-presets.js";
import { cleanModelHint } from "./model-defaults.js";

type NoiseCategory = "embedding" | "audio" | "image-gen" | "moderation" | "legacy";
const noisePatterns: ReadonlyArray<[NoiseCategory, RegExp]> = [
  ["embedding", /(?:^|[^a-z0-9])(?:embeddings?|bge|rerank(?:er)?)(?=$|[^a-z])/],
  ["audio", /(?:^|[^a-z0-9])(?:whisper|tts|audio|transcri(?:be|ption)|realtime)(?=$|[^a-z])/],
  ["image-gen", /(?:^|[^a-z0-9])(?:dall[-_]?e|imagen|flux|midjourney|sora|veo|cogview|video)(?=$|[^a-z])/],
  ["moderation", /(?:^|[^a-z0-9])moderation(?=$|[^a-z])/],
  ["legacy", /(?:^|[^a-z0-9])(?:davinci|babbage|curie|ada)(?=$|[^a-z])/],
];

export function classifyModelNoise(modelId: string): { isNoise: boolean; category: "chat" | NoiseCategory } {
  const name = modelId.slice(modelId.lastIndexOf("/") + 1).toLowerCase();
  const match = noisePatterns.find(([, pattern]) => pattern.test(name));
  return match ? { isNoise: true, category: match[0] } : { isNoise: false, category: "chat" };
}

type DiscoveryInput = Pick<UpstreamProfile, "protocol" | "baseUrl" | "apiKey" | "customHeaders" | "anthropicVersion" | "networkMode">;
interface DiscoveryResult {
  ok: boolean;
  latencyMs: number;
  models: Array<{ id: string; displayName: string; category: string; isNoise: boolean; hint?: ModelHint }>;
  totalCount: number;
  filteredNoiseCount: number;
  unsupportedListing?: boolean;
  listingStatus?: number;
  networkAdvice?: NetworkAdvice;
  error?: string;
}

// Only pass explicit numeric limits to the shared validator. A provider's
// opaque capabilities and flags are not user settings or evidence of a probe.
function catalogHint(model: Record<string, unknown>, google: boolean, anthropic: boolean): ModelHint | undefined {
  if (google) return cleanModelHint({ maxTokens: model.inputTokenLimit, maxOutputTokens: model.outputTokenLimit });
  const nested = model.top_provider;
  const top = nested && typeof nested === "object" && !Array.isArray(nested) ? object(nested) : undefined;
  // Only the Anthropic listing defines max_tokens as an output limit.
  return cleanModelHint({
    maxTokens: model.context_length ?? model.context_window ?? model.max_context_length ??
      model.max_input_tokens ?? model.input_token_limit ?? top?.context_length,
    maxOutputTokens: model.max_output_tokens ?? model.max_completion_tokens ?? model.output_token_limit ??
      (anthropic ? model.max_tokens : undefined) ?? top?.max_completion_tokens,
  });
}

export async function fetchUpstreamModels(
  input: DiscoveryInput, signal?: AbortSignal, purpose: "catalog" | "diagnostics" = "catalog",
): Promise<DiscoveryResult> {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const timeout = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const advicePromise = probeNetworkAdvice(input.baseUrl, requestSignal, undefined, input.networkMode).catch(() => undefined);
  let transportFailed = false;
  async function adviceFor(listed: boolean) {
    const advice = await advicePromise;
    if (!advice?.recommended || signal?.aborted) return undefined;
    const outage = advice.reason === "direct_unreachable" || advice.reason === "proxy_unreachable";
    // One policy for model discovery, provider editor and global diagnostics.
    // A failed root HEAD cannot invalidate a working endpoint. HTTP errors on
    // /models are not transport failures and should not trigger a route change.
    if (outage ? !transportFailed : !listed) return undefined;
    return advice;
  }

  const fetchList = async (url: URL, headers: Headers, google: boolean, anthropic: boolean): Promise<DiscoveryResult["models"]> => {
    const models: DiscoveryResult["models"] = [];
    const cursors = new Set<string>();
    for (;;) {
      const response = await dispatchFetch(url, { method: "GET", headers, signal: requestSignal, redirect: "manual" }, input.networkMode)
        .catch(error => { transportFailed = true; throw error; });
      await requireOk(response);
      const page = await readJson<Record<string, unknown>>(response);
      const entries = google ? page.models : page.data;
      if (!Array.isArray(entries)) throw new UpstreamError(502, "Upstream returned an invalid model list");
      for (const entry of entries) {
        const model = object(entry);
        const rawId = google ? model.name : model.id;
        const id = typeof rawId === "string" ? (google ? rawId.replace(/^models\//, "") : rawId) : "";
        if (!id.trim()) throw new UpstreamError(502, "Upstream returned an invalid model ID");
        const name = model.displayName ?? model.display_name;
        const hint = catalogHint(model, google, anthropic);
        models.push({ id, displayName: typeof name === "string" && name.trim() ? name : id,
          ...classifyModelNoise(id), ...(hint && { hint }) });
      }

      const nextCursor = google ? page.nextPageToken : anthropic && page.has_more ? page.last_id : undefined;
      if (google ? nextCursor === undefined || nextCursor === null || nextCursor === "" : !(anthropic && page.has_more)) break;
      if (typeof nextCursor !== "string" || !nextCursor || cursors.has(nextCursor)) {
        throw new UpstreamError(502, "Upstream returned an invalid model list cursor");
      }
      cursors.add(nextCursor);
      url.searchParams.set(google ? "pageToken" : "after_id", nextCursor);
    }
    return models;
  };

  try {
    const google = input.protocol === "google-native";
    const catalogPath = findProviderPreset(input)?.catalogPath;
    const anthropic = input.protocol === "anthropic" && !catalogPath;
    const baseUrl = new URL(input.baseUrl);
    baseUrl.pathname = baseUrl.pathname.replace(/\/(?:chat\/completions|responses|messages)\/*$/, "");
    const url = endpoint(baseUrl.href, "/models", google ? "v1beta" : "v1", true);
    if (catalogPath) url.pathname = catalogPath;
    const headers = new Headers(input.customHeaders);
    if (google) headers.set("x-goog-api-key", input.apiKey);
    else if (anthropic) {
      headers.set("x-api-key", input.apiKey);
      headers.set("authorization", "Bearer " + input.apiKey);
      headers.set("anthropic-version", input.anthropicVersion ?? "2023-06-01");
    } else headers.set("authorization", "Bearer " + input.apiKey);

    // Discovery reports only what this endpoint actually listed. Static choices
    // live in the provider picker. Never retry against a different billing path.
    const models = await fetchList(url, headers, google, anthropic);
    const latencyMs = elapsed();
    const networkAdvice = await adviceFor(true);
    return {
      ok: true, latencyMs, models, totalCount: models.length,
      filteredNoiseCount: models.filter(model => model.isNoise).length,
      ...(networkAdvice ? { networkAdvice } : {}),
    };
  } catch (error) {
    let message = "Upstream model discovery failed";
    let unsupportedListing = false;
    if (requestSignal.aborted) message = timeout.aborted ? "Upstream model discovery timed out" : "Upstream model discovery cancelled";
    else if (error instanceof UpstreamError) {
      message = error.message;
      if (error.statusCode === 404 || error.statusCode === 405 || error.statusCode === 501) unsupportedListing = true;
    }
    const latencyMs = elapsed();
    const networkAdvice = transportFailed && !(error instanceof UpstreamError) ? await adviceFor(false) : undefined;
    return {
      ok: false, latencyMs, models: [], totalCount: 0, filteredNoiseCount: 0,
      ...(unsupportedListing ? { unsupportedListing: true } : {}),
      ...(purpose === "diagnostics" && error instanceof UpstreamError ? { listingStatus: error.statusCode } : {}),
      ...(networkAdvice ? { networkAdvice } : {}),
      error: message,
    };
  }
}
