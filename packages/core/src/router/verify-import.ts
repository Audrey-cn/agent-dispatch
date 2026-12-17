import { randomUUID } from "node:crypto";
import { UpstreamError } from "../adapters/shared.js";
import { type GenAIRequestBody } from "../types.js";
import { fetchUpstreamModels } from "./models-discovery.js";
import { type BridgeStore, maskedUrl } from "./store.js";
import { executeWithFailover } from "./topology.js";

export async function verifyProvider(store: BridgeStore, input: Record<string, unknown>, signal: AbortSignal) {
  const upstream = typeof input.id === "string" ? store.getUpstream(input.id) : undefined;
  if (!upstream) throw new UpstreamError(404, "Unknown provider");
  if (upstream.repair?.length) throw new UpstreamError(409, "Missing credentials");
  const activate = input.activate === true;
  if (activate && !upstream.repair) throw new UpstreamError(409, "Provider already repaired");
  const live = input.live === true;
  const model = upstream.defaultModel || upstream.enabledModels?.[0];
  if (live && !model) throw new Error("Choose a model before running a live probe");
  const keys = new Set([upstream.apiKey, ...(upstream.apiKeys ?? [])]);
  if (live && (input.expectedModel !== model || input.expectedCalls !== keys.size ||
      input.expectedBaseUrl !== maskedUrl(upstream.baseUrl))) {
    throw new UpstreamError(409, "Live check changed. Confirm again.");
  }
  const start = performance.now();
  for (const apiKey of keys) {
    signal.throwIfAborted();
    const candidate = { ...upstream, apiKey, apiKeys: undefined };
    if (!live) {
      const listing = await fetchUpstreamModels(candidate, signal);
      if (!listing.ok || listing.unsupportedListing) {
        const error = listing.error?.match(/HTTP [45]\d\d/)?.[0];
        return { ok: false, error, unsupportedListing: !!listing.unsupportedListing, latencyMs: performance.now() - start };
      }
      continue;
    }
    const body: GenAIRequestBody = {
      contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
      generationConfig: { maxOutputTokens: 64 },
    };
    await executeWithFailover({
      requestId: randomUUID(), slotId: upstream.id, body, signal, isStream: false, audits: [],
    }, {
      targets: [{ upstream: candidate, model: model! }], transformedBody: body,
    }, { attempts: [], maxTransientRetries: 0, onFirstChunk() {}, async writeSse() {} });
  }
  signal.throwIfAborted();
  return {
    ok: true, latencyMs: performance.now() - start,
    ...(activate ? store.enableVerified(upstream) : {}),
  };
}
