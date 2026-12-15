import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { matchesToken } from "../config/access.js";
import { executeGoogleNative, UpstreamError } from "../adapters/index.js";
import {
  createAnthropicSseTranslator, createOpenAIResponsesSseTranslator, createOpenAISseTranslator,
  genAIFrameToAnthropicMessage, genAIFrameToOpenAIChat, genAIFrameToOpenAIResponses,
} from "../adapters/inbound.js";
import {
  detectFastTierTask, detectSubagentRole, injectImageSubagentFailFastHint,
  resolveFastTierTarget, resolveSubagentTarget,
} from "../capabilities/fast-tier.js";
import { executeImageSidecar, isImageGenerationRequest, resolveImageSidecarTarget } from "../capabilities/image-sidecar.js";
import { getMirageMcpStatus, injectMirageImageMcpHint, resolveAntigravityMcpConfigPath } from "../capabilities/mcp-server.js";
import {
  buildUrlContextBody, extractUrlsFromLatestUserTurn, fetchUrlContexts, hasUrlContextTool, stripUrlContextTool,
} from "../capabilities/url-context.js";
import {
  buildGroundedRequestBody, buildGroundingMetadata, extractSearchQuery,
  hasWebSearchTool, resolveGeminiSearchUpstream, runExternalSearchCascade,
} from "../capabilities/web-search.js";
import { endsWithToolResult, StreamTiming } from "../inspector/stream-timing.js";
import { summarizeGenAIRequest } from "../inspector/ring-buffer.js";
import type { UsageCall, SettleUsage } from "../inspector/usage-budget-types.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import { executeWithFailover, type FailoverOptions } from "../router/topology.js";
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
  finishSample?: (hit: boolean) => void,
): Promise<void> {
  const { store, inspector, errorLogs, sidecars, usageBudget, tasks, pipeline, circuitBreaker, keyPool, options } = ctx;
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
  const slot = exactSlot ?? fallbackSlot;
  const slotId = stateless ? requestedSlotId : (slot?.slotId ?? requestedSlotId);
  const isStream = operation === "streamGenerateContent";
  const start = performance.now();
  const billing: UsageCall[] = [];
  const topology: TopologyContext = {
    requestId: randomUUID(), slotId, effort, isStream,
    meter: stateless || operation === "countTokens" ? undefined : usageBudget.meter(slotId, slot?.maxOutputTokens ?? 8192, billing, clientInfo),
    countTokens: operation === "countTokens",
    body, slot, signal, audits: [],
  };
  if (!stateless && !exactSlot && fallbackSlot && rawSlot) {
    topology.audits.push({
      rule: "failover_triggered",
      detail: `Unknown model alias "${rawSlot}" fell back to default slot "${fallbackSlot.slotId}"`,
    });
  }
  const summary = summarizeGenAIRequest(body);
  const sidecarCfg = sidecars.get();

  // ── Capability Sidecar 1: Image Generation Modality Interception & Soft Degradation ──
  if (!stateless && !topology.countTokens && sidecarCfg.image.mode !== "off" && isImageGenerationRequest(model || slotId, body)) {
    const allUpstreams = store.getUpstreams().upstreams;
    const target = resolveImageSidecarTarget(sidecarCfg, allUpstreams, model || slotId);
    let settle: SettleUsage | undefined;
    let imgResult;
    try {
      if (target) settle = topology.meter?.({ ...target, billingRole: "image" }, body);
      imgResult = await executeImageSidecar({
        requestedModel: model || slotId, body, config: sidecarCfg, upstreams: allUpstreams, signal, audits: topology.audits,
      });
      settle?.(200, imgResult.frame.usageMetadata);
    } catch (error) {
      const statusCode = signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 502;
      settle?.(statusCode);
      if (target) {
        const record: InspectorRecord = {
          ...clientInfo, id: topology.requestId, timestamp: new Date().toISOString(), slotId, billing,
          upstreamId: target.upstream.id, upstreamName: target.upstream.name,
          protocol: target.upstream.protocol, targetModel: target.model, isStream, statusCode,
          totalMs: performance.now() - start, hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
          toolCount: summary.toolCount, sanitizations: topology.audits, failoverAttempts: [], inboundSummary: summary,
        };
        inspector.push(record);
        errorLogs.recordIfNotable(record);
      }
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
    inspector.push({
      ...clientInfo,
      ...(billing.length ? { billing } : {}),
      id: topology.requestId, timestamp: new Date().toISOString(), slotId,
      upstreamId: imgResult.upstream?.id ?? "mirage-image-sidecar",
      upstreamName: imgResult.upstream?.name ?? "Mirage Image Sidecar",
      protocol: imgResult.upstream?.protocol ?? "google-native",
      targetModel: imgResult.model, isStream, statusCode: 200,
      ttfbMs: performance.now() - start, totalMs: performance.now() - start,
      hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
      toolCount: summary.toolCount, sanitizations: topology.audits, failoverAttempts: [],
      inboundSummary: summary,
    });
    return;
  }

  const plan: ResolvedExecutionPlan = stateless
    ? {
        transformedBody: body,
        targets: [{
          upstream: stateless,
          model: parseModelEffort(header(req, "x-upstream-model") || slotId).slotId,
        }],
      }
    : await pipeline.resolve(topology, id => store.getUpstream(id));

  // When Mirage's Image Sidecar + MCP image server are active, steer Antigravity's main agent
  // directly to `mirage_generate_image` on Turn 1 instead of wasting retries on the cloud-only
  // `image-generator` subagent. Static append preserves 100% Prompt Cache hit rate.
  if (!stateless && !topology.countTokens && sidecarCfg.image.mode !== "off") {
    const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
    const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
    if (getMirageMcpStatus(mcpPath, mcpUrl).installed) {
      plan.transformedBody = injectMirageImageMcpHint(plan.transformedBody);
    }
  }
  const attempts: InspectorRecord["failoverAttempts"] = [];
  let routeAttempts = 0;

  let selected: (typeof plan.targets)[number] | undefined;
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

  try {
    const incomingHeaders = new Headers();
    const authorization = header(req, "authorization");
    if (authorization && !grant) incomingHeaders.set("authorization", authorization);

    // ── Capability Sidecar 2: 4-Tier Web Search Grounding Cascade ──
    let synthesizedGrounding: ReturnType<typeof buildGroundingMetadata> | undefined;
    const primaryIsGoogle = plan.targets[0]?.upstream.protocol === "google-native";
    if (!topology.countTokens && !primaryIsGoogle && sidecarCfg.search.mode !== "off" && hasWebSearchTool(plan.transformedBody)) {
      const allUpstreams = store.getUpstreams().upstreams;
      const geminiSearch = resolveGeminiSearchUpstream(sidecarCfg, allUpstreams);
      let geminiHandled = false;
      if (geminiSearch) {
        const searchModel = sidecarCfg.search.geminiModel || geminiSearch.defaultModel || "gemini-2.5-flash";
        let wroteAny = false;
        try {
          selected = { upstream: geminiSearch, model: searchModel };
          const gRes = await executeGoogleNative({
            meter: topology.meter, billingRole: "search",
            upstream: geminiSearch,
            model: searchModel,
            body: plan.transformedBody,
            options: {},
            signal,
            isStream,
            incomingHeaders,
            audits: topology.audits,
            onFirstChunk() { ttfbMs = performance.now() - start; },
            async writeSse(chunk) {
              timing?.observe(chunk, performance.now());
              wroteAny = true;
              signal.throwIfAborted();
              if (!res.headersSent) sse(res);
              const payloads = sseTranslator ? sseTranslator.transform(chunk) : [chunk];
              for (const item of payloads) {
                if (!res.write(item)) await once(res, "drain", { signal });
              }
            },
          });
          topology.audits.push({
            rule: "web_search_routed",
            detail: `Routed googleSearch to Gemini sidecar ${geminiSearch.name} (${searchModel})`,
          });
          usage = gRes.usage;
          if (isStream) {
            if (sseTranslator) {
              if (!res.headersSent) sse(res);
              for (const item of sseTranslator.finish()) {
                if (!res.write(item)) await once(res, "drain", { signal });
              }
            }
            res.end();
          } else {
            ttfbMs = performance.now() - start;
            if (gRes.response) timing?.observeFrame(gRes.response as GenAIStreamFrame, performance.now());
            json(res, 200, formatInboundNonStream(gRes.response as GenAIStreamFrame, model || slotId, inboundFormat));
          }
          geminiHandled = true;
        } catch (err) {
          if (signal.aborted || wroteAny) throw err;
          // Free-tier 403/429 or transient error on Gemini search -> transparently fall through to Tier 2/3!
          const code = err instanceof UpstreamError ? err.statusCode : 500;
          attempts.push({
            upstreamId: geminiSearch.id,
            model: searchModel,
            statusCode: code,
            error: `Gemini search sidecar fallback (HTTP ${code})`,
          });
          selected = undefined;
        }
      }
      if (geminiHandled) return;

      const query = extractSearchQuery(plan.transformedBody);
      if (query) {
        const searchOut = await runExternalSearchCascade(query, sidecarCfg, sidecars.getResolvedKeys(), signal);
        plan.transformedBody = buildGroundedRequestBody(plan.transformedBody, searchOut);
        synthesizedGrounding = buildGroundingMetadata(searchOut.query, searchOut.results);
        topology.audits.push({
          rule: "web_search_synthesized",
          detail: `Web search via ${searchOut.provider} (${searchOut.results.length} results, ${searchOut.elapsedMs}ms) + synthesized groundingMetadata`,
          count: searchOut.results.length,
        });
      }
    }

    // ── Capability Sidecar 2b: URL Context Reader (SSRF-safe, Zero-Key) ──
    if (!topology.countTokens && !primaryIsGoogle && hasUrlContextTool(plan.transformedBody)) {
      const urls = extractUrlsFromLatestUserTurn(plan.transformedBody, 3);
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
    if (!stateless && !topology.countTokens) {
      const allUpstreams = store.getUpstreams().upstreams;
      const subagentMatch = detectSubagentRole(plan.transformedBody);
      if (subagentMatch?.role === "browser" || subagentMatch?.role === "research") {
        const subTarget = resolveSubagentTarget(subagentMatch.role, sidecarCfg, allUpstreams);
        if (subTarget && (plan.targets[0]?.upstream.id !== subTarget.upstream.id || plan.targets[0]?.model !== subTarget.model)) {
          plan.targets = [{ ...subTarget, billingRole: subagentMatch.role }, ...plan.targets];
          topology.audits.push({
            rule: "subagent_routed",
            detail: `${subagentMatch.detail} -> routed to ${subTarget.upstream.name} (${subTarget.model})`,
          });
        }
      } else if (subagentMatch?.role === "image-generator" && sidecarCfg.image.mode !== "off") {
        const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
        const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
        if (getMirageMcpStatus(mcpPath, mcpUrl).installed) {
          plan.transformedBody = injectImageSubagentFailFastHint(plan.transformedBody);
        }
      } else {
        const fastTarget = resolveFastTierTarget(sidecarCfg, allUpstreams);
        if (fastTarget) {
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

    const failoverOptions: FailoverOptions = {
      countTokens: operation === "countTokens", incomingHeaders, attempts,
      circuitBreaker,
      keyPool,
      retryBaseMs: options.retryBaseMs,
      maxTransientRetries: options.maxTransientRetries,
      get desktopTask() { return !!activeTask; },
      onPartialUsage(partial) { usage = partial; },
      onAttempt(target) {
        routeAttempts++;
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
    if (res.headersSent && !res.writableEnded && !signal.aborted) {
      const retryAfter = error instanceof UpstreamError ? error.retryAfterSeconds : undefined;
      for (const item of streamErrorFrames(inboundFormat, statusCode, errorMessage, model || slotId, sseTranslator, retryAfter)) {
        res.write(item);
      }
      res.end();
    }
    throw error;
  } finally {
    const target = selected;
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
      if (finishSample && isStream && !stateless && routeAttempts > 0) {
        const hit = statusCode === 200 && !signal.aborted &&
          (record.responseState === "answer" || record.responseState === "tool") &&
          routeAttempts === 1 && !attempts.length &&
          !topology.audits.some(event => event.continuation?.extra || event.rule === "tool_arguments_retry");
        try { finishSample(hit); } catch { /* Optional research must not affect inference. */ }
      }
      ctx.recordInference(record);
    }
  }
}
