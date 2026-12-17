import { originalSearch, preservesSearchOptions, searchIntent } from "../adapters/search-tools.js";
import { UpstreamError, UpstreamImageRejection } from "../adapters/shared.js";
import type { ResolvedExecutionPlan, TopologyContext, UpstreamProfile } from "../types.js";
import type { CapabilitySidecarsConfig, CapabilitySidecarStore } from "./sidecars-store.js";
import {
  buildGroundedRequestBody, buildGroundingMetadata, extractSearchQuery, hasWebSearchTool,
  resolveGeminiSearchUpstream, runExternalSearchCascade, stripWebSearchTools,
} from "./web-search.js";

// An unrelated 400 (schema, image, etc.) must not become a search warning
// simply because a search tool was present on the request.
export function isWebSearchRejection(error: unknown) {
  if (!(error instanceof UpstreamError) || error instanceof UpstreamImageRejection ||
      ![400, 403, 404, 422].includes(error.statusCode)) return false;
  return /web[ _-]?search|google[ _-]?search|search[ _-]?grounding|联网搜索|网络搜索|網路搜尋/i.test(error.message) &&
    /unsupported|not (?:available|supported|allowed|enabled|permitted)|cannot|does not|invalid (?:tool|type)|unknown (?:tool|parameter|field)|requires|disabled|unavailable|不支持|不可用|未启用|不支援|無法/i.test(error.message);
}

interface SearchDecision {
  pinModel?: boolean;
  delegated?: boolean;
  grounding?: ReturnType<typeof buildGroundingMetadata>;
}

export async function applySearchPolicy(
  ctx: TopologyContext, plan: ResolvedExecutionPlan, config: CapabilitySidecarsConfig,
  sidecars: CapabilitySidecarStore, providers: () => UpstreamProfile[], stateless: boolean, hasImages: boolean,
  preflight = false,
): Promise<SearchDecision> {
  const body = plan.transformedBody;
  const primary = plan.targets[0];
  if (ctx.countTokens || !primary || !hasWebSearchTool(body)) return {};
  const mode = stateless ? "auto" : config.search.mode;
  const intent = searchIntent(body);
  const query = extractSearchQuery(ctx.body);
  const strip = () => { plan.transformedBody = stripWebSearchTools(body); };
  const unavailable = (reason: string, status = 422): never => {
    const message = "Web search unavailable. " + reason + " Configure Extensions → Web search (扩展能力 → 联网搜索).";
    ctx.audits.push({ rule: "web_search_unavailable", detail: message });
    throw new UpstreamError(status, message);
  };

  if (intent === "disabled") {
    strip();
    return {};
  }
  const protocol = primary.upstream.protocol;
  // Google accepts a normalized search tool. Other adapters support their own
  // native declarations only. Never substitute an unrelated account.
  const native = protocol === "google-native" || originalSearch(body, protocol);
  const optional = intent === "available" || !query;
  if (!primary.backup && mode !== "off" && native && (mode === "auto" || optional) &&
      preservesSearchOptions(body, protocol)) {
    // Even an optional declaration lets the receiving model run a live search.
    // Keep it off backup, fast-tier and research models.
    plan.targets = [primary];
    ctx.audits.push({ rule: "web_search_routed", detail: "Native search tool forwarded to " + primary.model });
    return { pinModel: true };
  }
  if (optional) {
    strip();
    return {};
  }
  if (primary.backup) return unavailable("The main model is unavailable.");
  if (mode === "off") return unavailable("Gateway search is off.");
  const recipient = mode === "auto" ? protocol : mode === "gemini" ? "google-native" : "external";
  if (!preservesSearchOptions(body, recipient)) {
    return unavailable("The selected service cannot preserve the requested search restrictions.");
  }
  if (mode === "auto") return unavailable("The main model does not support this search tool.");
  if (JSON.stringify(config.search) !== JSON.stringify(sidecars.get().search)) {
    return unavailable("Search settings changed during this request.", 409);
  }
  if (mode === "gemini") {
    const upstream = resolveGeminiSearchUpstream(config, providers());
    if (!upstream) return unavailable("Select a Gemini provider and model.");
    if (hasImages) return unavailable("Images cannot be delegated to a search model.");
    const model = config.search.geminiModel || upstream.defaultModel!;
    plan.targets = [{ upstream, model, billingRole: "search" }];
    ctx.audits.push({ rule: "web_search_routed", detail: "Search delegated to " + upstream.name + " (" + model + ")" });
    return { pinModel: true, delegated: true };
  }
  if (sidecars.getEffectiveStatus(providers()).search.activeTier === "unconfigured") {
    return unavailable("The selected service is not configured.");
  }
  if (preflight) return {};
  const out = await runExternalSearchCascade(query, config, sidecars.getResolvedKeys(), ctx.signal);
  if (!out.results.length) return unavailable(mode + " returned no usable results.", 502);
  plan.transformedBody = buildGroundedRequestBody(body, out);
  ctx.audits.push({ rule: "web_search_synthesized",
    detail: "Web search via " + out.provider + " (" + out.results.length + " results, " + out.elapsedMs + "ms)",
    count: out.results.length });
  return { grounding: buildGroundingMetadata(out.query, out.results) };
}
