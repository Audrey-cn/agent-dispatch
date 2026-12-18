import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { inheritedTargets, withVisionDefault } from "../router/effective-slot.js";
import { requestImages } from "../media.js";
import { hasWebSearchTool } from "../capabilities/web-search.js";
import { blockImages } from "../router/vision-relay.js";
import { matchesToken } from "../config/access.js";
import { UpstreamError } from "../adapters/index.js";
import {
  createAnthropicSseTranslator, createOpenAIResponsesSseTranslator, createOpenAISseTranslator,
  genAIFrameToAnthropicMessage, genAIFrameToOpenAIChat, genAIFrameToOpenAIResponses,
} from "../adapters/inbound.js";
import {
  detectFastTierTask, detectSubagentRole, injectImageSubagentFailFastHint,
  resolveFastTierTarget, resolveSubagentTarget,
} from "../capabilities/fast-tier.js";
import { executeImageSidecar, isImageGenerationRequest, resolveImageSidecarTarget } from "../capabilities/image-sidecar.js";
import { getDispatchMcpStatus, injectDispatchImageMcpHint, resolveAntigravityMcpConfigPath } from "../capabilities/mcp-server.js";
import {
  buildUrlContextBody, extractUrlsFromLatestUserTurn, fetchUrlContexts, hasUrlContextTool, stripUrlContextTool,
} from "../capabilities/url-context.js";
import { applySearchPolicy, isWebSearchRejection } from "../capabilities/search-policy.js";
import { endsWithToolResult, StreamTiming } from "../inspector/stream-timing.js";
import { summarizeGenAIRequest } from "../inspector/ring-buffer.js";
import type { UsageCall, SettleUsage } from "../inspector/usage-budget-types.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import { executeWithFailover, getAuxiliaryRoles, pruneHistoryImages, resolveRouteTarget, type FailoverOptions } from "../router/topology.js";
import type { ClientKey } from "../config/client-keys.js";
import type {
  GenAIRequestBody, GenAIStreamFrame, InspectorRecord, ResolvedExecutionPlan, TopologyContext,
} from "../types.js";
import type { InboundFormat, ServerContext } from "./context.js";
import { HOST, header, json, sse, statelessProfile } from "./http.js";

function formatInboundNonStream(frame: GenAIStreamFrame, modelName: string, format: InboundFormat): unknown {
  if (format === "openai") return genAIFrameToOpenAIChat(frame, modelName);
  if (format === "openai-responses") return genAIFrameToOpenAIResponses(frame, modelName);
  if (format === "anthropic") return genAIFrameToAnthropicMessage(frame, modelName);
  return frame;
}

function makeInboundSseTranslator(modelName: string, format: InboundFormat) {
  if (format === "openai") return createOpenAISseTranslator(modelName);
  if (format === "openai-responses") return createOpenAIResponsesSseTranslator(modelName);
  if (format === "anthropic") return createAnthropicSseTranslator(modelName);
  return undefined;
}

export function streamErrorFrames(
  format: InboundFormat | undefined, status: number, message: string, modelName: string,
  translator?: ReturnType<typeof makeInboundSseTranslator>, retryAfter?: number,
): string[] {
  const retry = retryAfter !== undefined ? { retryAfter } : {};
  if (translator) return translator.error(status, message, retryAfter);
  if (format === "anthropic") {
    const errType = status === 400 ? "invalid_request_error"
      : status === 401 ? "authentication_error"
      : status === 403 ? "permission_error"
      : status === 404 ? "not_found_error"
      : status === 429 ? "rate_limit_error"
      : "api_error";
    return [
      `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: errType, message, ...retry } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ];
  }
  if (format === "openai-responses") {
    return [`event: response.failed\ndata: ${JSON.stringify({
      type: "response.failed",
      response: {
        id: "resp_error", object: "response", created_at: Math.floor(Date.now() / 1000),
        status: "failed", model: modelName, output: [], output_text: "",
        error: { code: String(status), message, ...retry },
      },
    })}\n\n`];
  }
  if (format === "openai") {
    const errType = status === 400 ? "invalid_request_error"
      : status === 401 ? "authentication_error"
      : status === 429 ? "rate_limit_error"
      : "api_error";
    return [
      `data: ${JSON.stringify({ error: { message, type: errType, code: String(status), ...retry } })}\n\n`,
      "data: [DONE]\n\n",
    ];
  }
  return [`data: ${JSON.stringify({ error: { code: status, message, ...retry } })}\n\n`];
}

export async function runModel(
  ctx: ServerContext, req: IncomingMessage, res: ServerResponse, signal: AbortSignal, model: string,
  operation: string, body: GenAIRequestBody, inboundFormat: InboundFormat, grant?: ClientKey,
): Promise<void> {
  const { store, sidecars, usageBudget, tasks, pipeline, circuitBreaker, keyPool, options } = ctx;
  const clientInfo = grant ? { clientKeyId: grant.id, clientName: grant.name } : {};
  const { slotId: rawSlot, effort } = parseModelEffort(model);
  const routes = store.getRoutes();
  const stateless = statelessProfile(req);
  if (effort && routes.slots.some(s => s.slotId === model)) {
    throw new UpstreamError(409, "Ambiguous model ID. Rename the slot with a reserved effort suffix.");
  }
  const requestedSlotId = rawSlot || routes.defaultSlotId;
  const exactSlot = routes.slots.find(candidate => candidate.slotId === requestedSlotId);
  const fallbackSlot = !stateless && !exactSlot && routes.defaultSlotId
    ? routes.slots.find(candidate => candidate.slotId === routes.defaultSlotId)
    : undefined;
  const saved = exactSlot ?? fallbackSlot;
  const defaults = !stateless && saved
    ? inheritedTargets(saved, routes, id => store.getUpstream(id), ctx.capabilities) : {};
  const slot = !stateless && saved
    ? withVisionDefault(saved, routes, id => store.getUpstream(id), ctx.capabilities, defaults) : saved;
  const standbyReader = !stateless && saved && !slot?.visionFallback && !saved.synergy?.enabled &&
    saved.kind !== "orchestrator" ? saved.visionFallback ?? defaults.vision : undefined;
  const initialReader = standbyReader && store.getUpstream(standbyReader.upstreamId);
  const slotId = stateless ? requestedSlotId : (slot?.slotId ?? requestedSlotId);
  const initialBackup = defaults.failure && resolveRouteTarget(defaults.failure, slotId, id => store.getUpstream(id));
  const isStream = operation === "streamGenerateContent";
  const start = performance.now();
  const billing: UsageCall[] = [];
  const topology: TopologyContext = {
    requestId: randomUUID(), slotId, effort, isStream,
    meter: stateless || operation === "countTokens" ? undefined : usageBudget.meter(slotId, slot?.maxOutputTokens ?? 8192, billing, clientInfo),
    countTokens: operation === "countTokens",
    body, slot: stateless ? undefined : slot, signal, audits: [],
    visionScopeKey: grant ? "client:" + grant.id :
      matchesToken(header(req, "x-agy-bridge-token"), ctx.bridgeToken) ? "bridge" : "local",
    imageCapability: (upstream, targetModel) => ctx.capabilities.imageCapability(upstream, targetModel),
    observeImagePost: (upstream, targetModel) => ctx.capabilities.observeImagePost(upstream, targetModel),
    onVisionAttempt(target) {
      selected = target;
      if (defaults.vision) topology.audits.push({ rule: "global_vision", detail: "Using the configured global image reader " + target.model });
    },
  };
  if (!stateless && !exactSlot && fallbackSlot && rawSlot) {
    topology.audits.push({
      rule: "failover_triggered",
      detail: `Unknown model alias "${rawSlot}" fell back to default slot "${fallbackSlot.slotId}"`,
    });
  }
  const summary = summarizeGenAIRequest(body);
  const sidecarCfg = sidecars.get();
  // Generation, search and page reading have separate authorizations. A
  // combined request must never be auto-routed to an unrelated image account.
  const combinedGeneration = isImageGenerationRequest(model || slotId, body) &&
    (hasWebSearchTool(body) || hasUrlContextTool(body));
  const slotVision = standbyReader || slot?.visionFallback || (slot?.synergy?.enabled &&
    getAuxiliaryRoles(slot.synergy).some(role => role.kind === "vision"));

  // ── Capability Sidecar 1: Image Generation Modality Interception & Soft Degradation ──
  if (!stateless && !topology.countTokens && !combinedGeneration && sidecarCfg.image.mode !== "off" &&
      isImageGenerationRequest(model || slotId, body) && (!summary.imageCount || !slotVision)) {
    const allUpstreams = store.getUpstreams().upstreams;
    const target = resolveImageSidecarTarget(sidecarCfg, allUpstreams, model || slotId);
    let settle: SettleUsage | undefined;
    let imgResult;
    try {
      // Generation is a separate opt-in. Never auto-select a recipient for reference images.
      if (summary.imageCount && (!target || sidecarCfg.image.mode !== "custom" ||
          target.upstream.protocol !== "google-native" || target.upstream.sanitizer.downgradeImagesToText ||
          topology.imageCapability?.(target.upstream, target.model) !== true)) {
        blockImages(topology, "Reference images require a configured Google image generator with confirmed image input");
      }
      const generationBody = target ? pruneHistoryImages(body, target.upstream.sanitizer.maxHistoryImages ?? 4, topology.audits) : body;
      if (target) settle = topology.meter?.({ ...target, billingRole: "image" }, generationBody);
      imgResult = await executeImageSidecar({
        requestedModel: model || slotId, body: generationBody, config: sidecarCfg, upstreams: allUpstreams, signal, audits: topology.audits,
      });
      settle?.(200, imgResult.frame.usageMetadata);
    } catch (error) {
      const statusCode = signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 502;
      settle?.(statusCode);
      ctx.recordInference({
        ...clientInfo, id: topology.requestId, timestamp: new Date().toISOString(), slotId, billing,
        upstreamId: target?.upstream.id ?? "dispatch-image-sidecar",
        upstreamName: target?.upstream.name ?? "Dispatch Image Sidecar",
        protocol: target?.upstream.protocol ?? "google-native", targetModel: target?.model ?? model, isStream, statusCode,
        errorMessage: signal.aborted ? "Client disconnected" : error instanceof UpstreamError ? error.message : "Image generation failed",
        totalMs: performance.now() - start, hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
        toolCount: summary.toolCount, sanitizations: topology.audits, failoverAttempts: [], inboundSummary: summary,
      });
      throw error;
    }
    const outFrame = imgResult.frame;
    if (isStream) {
      sse(res);
      const sseTranslator = makeInboundSseTranslator(model || slotId, inboundFormat);
      const rawChunk = "data: " + JSON.stringify(outFrame) + "\n\n";
      const payloads = sseTranslator ? [...sseTranslator.transform(rawChunk), ...sseTranslator.finish()] : [rawChunk];
      for (const item of payloads) {
        if (!res.write(item)) await once(res, "drain", { signal });
      }
      res.end();
    } else {
      json(res, 200, formatInboundNonStream(outFrame, model || slotId, inboundFormat));
    }
    ctx.recordInference({
      ...clientInfo,
      ...(billing.length ? { billing } : {}),
      responseState: outFrame.candidates?.some(c => c.content?.parts.some(p => p.inlineData?.mimeType?.startsWith("image/") && p.inlineData.data))
        ? "answer" : "incomplete",
      usage: outFrame.usageMetadata,
      id: topology.requestId, timestamp: new Date().toISOString(), slotId,
      upstreamId: imgResult.upstream?.id ?? "dispatch-image-sidecar",
      upstreamName: imgResult.upstream?.name ?? "Dispatch Image Sidecar",
      protocol: imgResult.upstream?.protocol ?? "google-native",
      targetModel: imgResult.model, isStream, statusCode: 200,
      ttfbMs: performance.now() - start, totalMs: performance.now() - start,
      hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
      toolCount: summary.toolCount, sanitizations: topology.audits, failoverAttempts: [],
      inboundSummary: summary,
    });
    return;
  }

  const attempts: InspectorRecord["failoverAttempts"] = [];

  let selected: ResolvedExecutionPlan["targets"][number] | undefined;
  const timing = operation === "countTokens" ? undefined : new StreamTiming(start);
  let ttfbMs: number | undefined;
  let statusCode = 200;
  let retryAfterSeconds: number | undefined;
  let errorMessage: string | undefined;
  let usage: InspectorRecord["usage"];
  const task = isStream && inboundFormat === "genai" && !stateless &&
    matchesToken(header(req, "x-agy-bridge-token"), ctx.bridgeToken) ? tasks.open(body, slotId) : undefined;
  let activeTask: typeof task;
  const sseTranslator = isStream ? makeInboundSseTranslator(model || slotId, inboundFormat) : undefined;

  // Reject unsupported combinations before paying for a description. The
  // preview has isolated audits and cannot issue an external search.
  if (!stateless && !topology.countTokens && summary.imageCount && hasWebSearchTool(body)) {
    topology.beforeVisionRelay = async primary => {
      const preview: TopologyContext = { ...topology, audits: [] };
      try {
        if (combinedGeneration) {
          const detail = "Separate image generation and search from image reading.";
          preview.audits.push({rule:"web_search_unavailable",detail});
          throw new UpstreamError(422, detail);
        }
        await applySearchPolicy(preview, {targets:[primary],transformedBody:body},
          sidecarCfg, sidecars, () => store.getUpstreams().upstreams, false, true, true);
      } catch (error) {
        selected = primary;
        topology.audits.push(...preview.audits);
        throw error;
      }
    };
  }
  try {
    const plan: ResolvedExecutionPlan = stateless
      ? {
          transformedBody: body,
          targets: [{
            upstream: stateless,
            model: parseModelEffort(header(req, "x-upstream-model") || slotId).slotId,
          }],
        }
      : await pipeline.resolve(topology, id => store.getUpstream(id));

    // When Dispatch's Image Sidecar + MCP image server are active, steer Antigravity's main agent
    // directly to `dispatch_generate_image` on Turn 1 instead of wasting retries on the cloud-only
    // `image-generator` subagent. Static append preserves 100% Prompt Cache hit rate.
    if (!stateless && !topology.countTokens && sidecarCfg.image.mode !== "off") {
      const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
      const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
      if (getDispatchMcpStatus(mcpPath, mcpUrl).installed) {
        plan.transformedBody = injectDispatchImageMcpHint(plan.transformedBody);
      }
    }
    selected = plan.targets[0];
    const incomingHeaders = new Headers();
    const authorization = header(req, "authorization");
    if (authorization && !grant) incomingHeaders.set("authorization", authorization);

    if (combinedGeneration && !topology.countTokens) {
      if (!selected || selected.backup || selected.upstream.protocol !== "google-native" ||
          (hasWebSearchTool(body) && !stateless && sidecarCfg.search.mode !== "auto")) {
        const detail = "Request image generation and web access separately to keep their provider settings independent.";
        topology.audits.push({ rule: hasWebSearchTool(body) ? "web_search_unavailable" : "image_blocked", detail });
        throw new UpstreamError(422, detail);
      }
      plan.targets = [selected];
    }
    // Never fetch a URL mentioned in a previous turn, a tool result, a
    // reader description or a standing list of unrelated agent tools.
    const urls = hasUrlContextTool(body) ? extractUrlsFromLatestUserTurn(body, 3) : [];
    if (!topology.countTokens && selected && hasWebSearchTool(body) && requestImages(plan.transformedBody).length &&
        !selected.upstream.sanitizer.downgradeImagesToText &&
        (topology.imageCapability?.(selected.upstream,selected.model) === false ||
          (selected.billingRole === "primary" && slot?.supportsImages === false))) {
      blockImages(topology, "No image-capable primary. Configure a vision fallback before searching.");
    }
    const search = await applySearchPolicy(topology, plan, sidecarCfg, sidecars,
      () => store.getUpstreams().upstreams, !!stateless, !!summary.imageCount || combinedGeneration);
    if (!urls.length && hasUrlContextTool(plan.transformedBody)) {
      plan.transformedBody = stripUrlContextTool(plan.transformedBody);
    }
    selected = plan.targets[0];
    const synthesizedGrounding = search.grounding;
    const primaryIsGoogle = selected?.upstream.protocol === "google-native";

    // ── Capability Sidecar 2b: URL Context Reader (SSRF-safe, Zero-Key) ──
    if (!summary.imageCount && !topology.countTokens && !primaryIsGoogle && hasUrlContextTool(plan.transformedBody)) {
      if (urls.length) {
        const pages = await fetchUrlContexts(urls, signal);
        plan.transformedBody = buildUrlContextBody(plan.transformedBody, pages);
        if (pages.length) {
          topology.audits.push({
            rule: "url_context_fetched",
            detail: `Fetched ${pages.length}/${urls.length} URL(s) for urlContext`,
            count: pages.length,
          });
        }
      } else {
        plan.transformedBody = stripUrlContextTool(plan.transformedBody);
      }
    }

    // ── Capability Sidecar 2c: Subagent Brain Routing & Fast-Tier Background Task Routing ──
    // A configured browser helper can receive screenshots after capability verification.
    // It must never override a slot's narrower relay or its explicit direct vision route.
    if (!combinedGeneration && !search.pinModel && !search.grounding && !stateless && !topology.countTokens && (!summary.imageCount || !slotVision)) {
      const allUpstreams = store.getUpstreams().upstreams;
      const subagentMatch = detectSubagentRole(plan.transformedBody);
      if (subagentMatch?.role === "browser" || subagentMatch?.role === "research") {
        const subTarget = resolveSubagentTarget(subagentMatch.role, sidecarCfg, allUpstreams);
        const allowMedia = !summary.imageCount || (subagentMatch.role === "browser" && subTarget &&
          !subTarget.upstream.sanitizer.downgradeImagesToText &&
          topology.imageCapability?.(subTarget.upstream, subTarget.model) === true);
        if (subTarget && allowMedia && (plan.targets[0]?.upstream.id !== subTarget.upstream.id || plan.targets[0]?.model !== subTarget.model)) {
          plan.targets = [{ ...subTarget, billingRole: subagentMatch.role }, ...plan.targets];
          topology.audits.push({
            rule: "subagent_routed",
            detail: `${subagentMatch.detail} -> routed to ${subTarget.upstream.name} (${subTarget.model})`,
          });
        }
      } else if (subagentMatch?.role === "image-generator" && sidecarCfg.image.mode !== "off") {
        const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
        const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
        if (getDispatchMcpStatus(mcpPath, mcpUrl).installed) {
          plan.transformedBody = injectImageSubagentFailFastHint(plan.transformedBody);
        }
      } else {
        const fastTarget = resolveFastTierTarget(sidecarCfg, allUpstreams);
        if (fastTarget && !summary.imageCount) {
          const isKnownSlot = Boolean(exactSlot);
          const match = detectFastTierTask(model || slotId, plan.transformedBody, isKnownSlot);
          if (match && (plan.targets[0]?.upstream.id !== fastTarget.upstream.id || plan.targets[0]?.model !== fastTarget.model)) {
            plan.targets = [{ ...fastTarget, billingRole: "fast" }, ...plan.targets];
            topology.audits.push({
              rule: "fast_tier_routed",
              detail: `${match.detail} -> routed to Fast Tier ${fastTarget.upstream.name} (${fastTarget.model})`,
            });
          }
        }
      }
    }

    // Never hand an unresolved POST to another provider or charge a second
    // fallback when an explicit auxiliary route has already taken over.
    const rescue = initialBackup && !topology.countTokens && plan.targets.length === 1 &&
      plan.targets[0]?.billingRole === "primary" &&
      !billing.some(call => call.upstreamId === initialBackup.upstream.id && call.model === initialBackup.model)
      ? initialBackup : undefined;
    const needsImageSupport = !!requestImages(plan.transformedBody).length;
    const canUseRescue = () => rescue && (!needsImageSupport ||
      (!rescue.upstream.sanitizer.downgradeImagesToText &&
       ctx.capabilities.positiveImageEvidence(rescue.upstream, rescue.model) === "verified"));
    const failoverOptions: FailoverOptions = {
      // A rejection is the only path from a native image POST to a reader.
      // Resolve once with the original policy. Never pick another recipient
      // if the selected reader or its credentials changed in flight.
      recoverImages: standbyReader && saved && requestImages(plan.transformedBody).length
        ? async (primary) => {
          const current = store.getRoutes();
          const live = current.slots.find(item => item.slotId === saved.slotId);
          const reader = resolveRouteTarget(standbyReader, slotId, id => store.getUpstream(id));
          if (!reader || !live || JSON.stringify(live) !== JSON.stringify(saved) ||
              JSON.stringify(initialReader) !== JSON.stringify(reader.upstream) ||
              (defaults.vision && (JSON.stringify(current.fallbacks?.vision) !== JSON.stringify(defaults.vision) ||
                ctx.capabilities.positiveImageEvidence(reader.upstream, reader.model) !== "verified")) ||
              (reader.model === primary.model && (reader.upstream.id === primary.upstream.id ||
                reader.upstream.baseUrl.replace(/\/+$/, "") === primary.upstream.baseUrl.replace(/\/+$/, "")))) {
            blockImages(topology, "Image reader unavailable or changed. Check the configured vision fallback.");
          }
          const recovery = await pipeline.resolve({ ...topology, beforeVisionRelay: undefined, body: plan.transformedBody,
            slot: { ...saved, visionFallback: standbyReader } }, id => store.getUpstream(id));
          if (requestImages(recovery.transformedBody).length) blockImages(topology, "Image relay incomplete");
          return recovery.transformedBody;
        } : undefined,
      singlePost: search.delegated,
      globalBackup: !combinedGeneration && !search.pinModel && canUseRescue() ? rescue : undefined,
      localBackupStillAllowed(target) {
        const live = store.getRoutes().slots.find(item => item.slotId === slotId);
        return !!live && JSON.stringify(live) === JSON.stringify(saved) &&
          JSON.stringify(store.getUpstream(target.upstream.id)) === JSON.stringify(target.upstream);
      },
      globalBackupStillAllowed() {
        const current = store.getRoutes();
        const live = current.slots.find(item => item.slotId === slotId);
        return !!rescue && !!canUseRescue() && !!live && JSON.stringify(live) === JSON.stringify(saved) &&
          JSON.stringify(current.fallbacks?.failure) === JSON.stringify(defaults.failure) &&
          JSON.stringify(store.getUpstream(rescue.upstream.id)) === JSON.stringify(rescue.upstream);
      },
      countTokens: operation === "countTokens", incomingHeaders, attempts,
      circuitBreaker,
      keyPool,
      retryBaseMs: options.retryBaseMs,
      maxTransientRetries: options.maxTransientRetries,
      get desktopTask() { return !!activeTask; },
      onPartialUsage(partial) { usage = partial; },
      onAttempt(target) {
        selected = target;
        activeTask = target.upstream.continuationMode === "off" ? undefined : task;
      },
      onFirstChunk() { ttfbMs = performance.now() - start; },
      async writeSse(chunk) {
        signal.throwIfAborted();
        const outgoing = sseTranslator ? chunk : activeTask?.transform(chunk) ?? chunk;
        timing?.observe(outgoing, performance.now());
        if (!res.headersSent) sse(res);
        const payloads = sseTranslator ? sseTranslator.transform(outgoing) : [outgoing];
        for (const item of payloads) {
          if (!res.write(item)) await once(res, "drain", { signal });
        }
      },
    };
    const result = await executeWithFailover(topology, plan, failoverOptions);
    usage = result.usage;
    if (isStream) {
      if (synthesizedGrounding && !sseTranslator) {
        if (!res.headersSent) sse(res);
        const groundingFrame: GenAIStreamFrame = {
          candidates: [{ index: 0, groundingMetadata: synthesizedGrounding }],
        };
        const payload = "data: " + JSON.stringify(groundingFrame) + "\n\n";
        if (!res.write(payload)) await once(res, "drain", { signal });
      }
      if (sseTranslator) {
        if (!res.headersSent) sse(res);
        for (const item of sseTranslator.finish()) {
          if (!res.write(item)) await once(res, "drain", { signal });
        }
      }
      res.end();
    } else {
      ttfbMs = performance.now() - start;
      const rawFrame = result.response as GenAIStreamFrame;
      if (rawFrame) timing?.observeFrame(rawFrame, performance.now());
      if (synthesizedGrounding && rawFrame?.candidates?.[0]) {
        rawFrame.candidates[0] = { ...rawFrame.candidates[0], groundingMetadata: synthesizedGrounding };
      }
      json(res, 200, formatInboundNonStream(rawFrame, model || slotId, inboundFormat));
    }
  } catch (error) {
    statusCode = signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 500;
    if (statusCode === 429 && error instanceof UpstreamError) retryAfterSeconds = error.retryAfterSeconds;
    errorMessage = signal.aborted ? "Client disconnected" : error instanceof UpstreamError ? error.message : "Request failed";
    if (topology.audits.some(a => a.rule === "web_search_routed") && isWebSearchRejection(error)) {
      topology.audits.push({ rule: "web_search_unavailable",
        detail: "Search request rejected (HTTP " + statusCode + "). Check Extensions → Web search." });
    }
    if (res.headersSent && !res.writableEnded && !signal.aborted) {
      const retryAfter = error instanceof UpstreamError ? error.retryAfterSeconds : undefined;
      for (const item of streamErrorFrames(inboundFormat, statusCode, errorMessage, model || slotId, sseTranslator, retryAfter)) {
        res.write(item);
      }
      res.end();
    }
    throw error;
  } finally {
    const target = selected ?? (slot?.targets[0] && topology.audits.some(a => a.rule === "image_blocked")
      ? resolveRouteTarget(slot.targets[0], slotId, id => store.getUpstream(id)) : undefined);
    if (target) {
      const record: InspectorRecord = {
        ...clientInfo,
        ...(billing.length ? { billing } : {}),
        id: topology.requestId, timestamp: new Date().toISOString(), slotId,
        upstreamId: target.upstream.id, upstreamName: target.upstream.name,
        protocol: target.upstream.protocol, targetModel: target.model, isStream, statusCode, ttfbMs,
        ...timing?.finish(performance.now()),
        ...(timing && endsWithToolResult(body) ? { hasToolResult: true } : {}),
        totalMs: performance.now() - start, hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
        toolCount: summary.toolCount, usage, sanitizations: topology.audits, failoverAttempts: attempts,
        errorMessage, retryAfterSeconds, inboundSummary: summary,
      };
      if (activeTask) {
        record.continuity = activeTask.finish(record);
        // Guard explanations are not model output. A suppressed call is not a dispatched tool.
        if (record.continuity.state === "blocked" || record.continuity.state === "stalled") {
          delete record.firstOutputMs;
          record.responseState = "incomplete";
        }
      }
      ctx.recordInference(record);
    }
  }
}
