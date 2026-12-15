import { DesktopTasks } from "./router/continuity.js";
import { localAccessKey, matchesToken } from "./config/access.js";
import { ClientKeyStore, clientModels, permittedModel, type ClientKey, type ClientVerification } from "./config/client-keys.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { desktopRunning, restartDesktop } from "./config/restart.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { estimateGenAITokens, executeGoogleNative, UpstreamError } from "./adapters/index.js";
import {
  anthropicToGenAI, createAnthropicSseTranslator, createOpenAIResponsesSseTranslator, createOpenAISseTranslator,
  genAIFrameToAnthropicMessage, genAIFrameToOpenAIChat, genAIFrameToOpenAIResponses, openaiResponsesToGenAI, openaiToGenAI,
} from "./adapters/inbound.js";
import { CapabilitySidecarStore } from "./capabilities/sidecars-store.js";
import { executeImageSidecar, isImageGenerationRequest, resolveImageSidecarTarget } from "./capabilities/image-sidecar.js";
import {
  detectFastTierTask, detectSubagentRole, injectImageSubagentFailFastHint,
  resolveFastTierTarget, resolveSubagentTarget,
} from "./capabilities/fast-tier.js";
import {
  getMirageMcpStatus, handleMcpRequest, injectMirageImageMcpHint,
  resolveAntigravityMcpConfigPath,
} from "./capabilities/mcp-server.js";
import {
  buildGroundedRequestBody, buildGroundingMetadata, extractSearchQuery,
  hasWebSearchTool, resolveGeminiSearchUpstream, runExternalSearchCascade,
} from "./capabilities/web-search.js";
import {
  buildUrlContextBody, extractUrlsFromLatestUserTurn, fetchUrlContexts, hasUrlContextTool, stripUrlContextTool,
} from "./capabilities/url-context.js";
import { ConfigTakeoverManager, TakeoverConflict } from "./config/takeover.js";
import { object } from "./config/atomic.js";
import { ConfigVersions } from "./config/versions.js";
import { exchange } from "./config/exchange.js";
import { SyncConflict, SyncUnverified } from "./config/secure-sync.js";
import { Balances } from "./inspector/balances.js";
import { RequestHistory } from "./inspector/request-history.js";
import { InspectorRingBuffer, summarizeGenAIRequest } from "./inspector/ring-buffer.js";
import { endsWithToolResult, StreamTiming } from "./inspector/stream-timing.js";
import { UsageStatsStore, type StatsPeriod } from "./inspector/usage-stats.js";
import { UsageBudgetStore } from "./inspector/usage-budget.js";
import type { UsageCall, SettleUsage } from "./inspector/usage-budget-types.js";
import { CapabilityStore } from "./inspector/capabilities.js";
import { ErrorLogStore } from "./inspector/error-log.js";
import { runGlobalDiagnostics } from "./inspector/diagnostics.js";
import { fetchUpstreamModels } from "./router/models-discovery.js";
import { readChoice } from "./router/account-import.js";
import { planConfigImport } from "./router/import-plan.js";
import { verifyProvider } from "./router/verify-import.js";
import { applyCcSwitchImport, previewCcSwitchProviders } from "./router/cc-switch-import.js";
import {
  applyLocalAppsImport, applyParsedImportCandidates, parseSmartImportText, previewLocalAppsImport,
} from "./router/smart-import.js";
import { BridgeStore, isPlaceholder, isUpstreamProtocol, maskedUrl, validateCustomHeaders, validateUpstreamUrl } from "./router/store.js";
import {
  auxiliaryKeywords, DirectSlotPipeline, executeWithFailover, getAuxiliaryRoles, resolveRouteTarget, type FailoverOptions,
} from "./router/topology.js";
import { UpstreamCircuitBreaker, type CircuitBreakerOptions } from "./router/circuit-breaker.js";
import { UpstreamKeyPool } from "./router/key-pool.js";
import { createDispatchGateway, isDispatchSseResult } from "./router/dispatch-gateway.js";
import { parseModelEffort } from "./sanitizer/effort.js";
import {
  DEFAULT_SANITIZER_FLAGS, type AuxiliaryRole, type GenAIPart, type GenAIRequestBody, type GenAIStreamFrame,
  type InspectorRecord, type ResolvedExecutionPlan, type TopologyContext, type UpstreamProfile,
} from "./types.js";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 18765;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const PROBE_IMAGE: GenAIPart = {
  inlineData: {
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  },
};
const PROBE_TOOLS = [{
  functionDeclarations: [{
    name: "ping_probe",
    description: "Verify tool calling works",
    parameters: { type: "OBJECT", properties: { status: { type: "STRING" } }, required: ["status"] },
  }],
}];

function synergyProbeBody(role?: AuxiliaryRole): GenAIRequestBody {
  const generationConfig = { maxOutputTokens: 16 };
  if (role?.kind === "executor") {
    return {
      contents: [
        { role: "user", parts: [{ text: "Check status." }] },
        { role: "model", parts: [{ functionCall: { id: "call_probe_1", name: "ping_probe", args: { status: "check" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "call_probe_1", name: "ping_probe", response: { ok: true } } }] },
      ],
      tools: PROBE_TOOLS,
      generationConfig,
    };
  }
  let parts: GenAIPart[] = [{ text: "Reply OK." }];
  switch (role?.kind) {
    case "vision": parts = [{ text: "Inspect this 1x1 pixel image and reply OK." }, PROBE_IMAGE]; break;
    case "frontend": parts = [{ text: "优化 React .tsx 页面 CSS 样式与布局" }]; break;
    case "custom": parts = [{ text: auxiliaryKeywords(role)[0] ?? "Reply OK." }]; break;
  }
  return { contents: [{ role: "user", parts }], generationConfig };
}

export interface MirageServerOptions {
  port?: number;
  host?: "127.0.0.1";
  dataDir?: string;
  configPath?: string;
  ccSwitchLiveStatePath?: string;
  ccSwitchDbPath?: string;
  watch?: boolean;
  adminToken?: string;
  bridgeToken?: string;
  sandbox?: boolean;
  retryBaseMs?: number;
  maxTransientRetries?: number;
  circuitBreaker?: CircuitBreakerOptions;
  onWorkChange?: (active: number) => void;
  beforeBridgeOff?: () => void;
  // Capture permission before reading the body. The desktop receives only one bit,
  // never an inspector record or a reference to the request.
  beginStreamSample?: () => ((hit: boolean) => void) | undefined;
}

// Imports and verification can await I/O before committing. Keep the receipt
// local to that mutation, without adding UI metadata to saved routes or exports.
const adminWrite = new AsyncLocalStorage<{ changed: boolean }>();
function json(res: ServerResponse, status: number, body: unknown): void {
  if (status === 200 && adminWrite.getStore()?.changed) res.setHeader("x-mirage-antigravity-changed", "1");
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sse(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" });
}

function header(req: IncomingMessage, key: string): string | undefined {
  const value = req.headers[key];
  return typeof value === "string" ? value : undefined;
}

function authorized(req: IncomingMessage, expected: string, url?: URL): boolean {
  const token =
    header(req, "x-admin-token") ??
    header(req, "x-mirage-admin-token") ??
    /^Bearer\s+(.+)$/i.exec(header(req, "authorization") ?? "")?.[1] ??
    url?.searchParams.get("token") ??
    undefined;
  const actual = Buffer.from(token ?? "");
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function applyLocalCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = header(req, "origin");
  if (origin && (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin) || origin === "null")) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  }
  res.setHeader("access-control-expose-headers", "x-mirage-antigravity-changed");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, authorization, x-admin-token, x-mirage-admin-token");
}

async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      req.resume();
      throw new UpstreamError(413, "Request body too large");
    }
    chunks.push(buffer);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
  catch { throw new UpstreamError(400, "Invalid JSON request body"); }
}

function genaiBody(value: unknown): GenAIRequestBody {
  const body = object(value) as GenAIRequestBody;
  const generation = body.generationConfig;
  if (generation !== undefined) {
    object(generation);
    if (generation.maxOutputTokens !== undefined &&
        (!Number.isSafeInteger(generation.maxOutputTokens) || generation.maxOutputTokens <= 0)) {
      throw new Error("Invalid maxOutputTokens");
    }
    if (generation.thinkingConfig !== undefined) {
      const thinking = object(generation.thinkingConfig);
      if (thinking.thinkingBudget !== undefined && !Number.isSafeInteger(thinking.thinkingBudget)) {
        throw new Error("Invalid thinking budget");
      }
    }
  }
  function checkParts(parts: unknown): void {
    if (!Array.isArray(parts)) throw new Error("Invalid content parts");
    for (const value of parts) {
      const part = object(value);
      if (part.text !== undefined && typeof part.text !== "string") throw new Error("Invalid text part");
      if (part.inlineData !== undefined) {
        const image = object(part.inlineData);
        if (typeof image.mimeType !== "string" || typeof image.data !== "string") throw new Error("Invalid inlineData part");
      }
      for (const key of ["functionCall", "functionResponse"] as const) {
        if (part[key] !== undefined && typeof object(part[key]).name !== "string") throw new Error("Invalid function part");
      }
      if (part.functionResponse !== undefined) {
        const response = object(part.functionResponse);
        if (response.parts !== undefined) checkParts(response.parts);
      }
    }
  }
  if (body.contents !== undefined) {
    if (!Array.isArray(body.contents)) throw new Error("Invalid contents");
    for (const turn of body.contents) checkParts(object(turn).parts);
  }
  for (const instruction of [body.systemInstruction, body.system_instruction]) {
    if (instruction !== undefined) checkParts(object(instruction).parts ?? []);
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new Error("Invalid tools");
    for (const tool of body.tools) {
      const declarations = object(tool).functionDeclarations;
      if (declarations === undefined) continue;
      if (!Array.isArray(declarations)) throw new Error("Invalid function declarations");
      for (const declaration of declarations) {
        if (typeof object(declaration).name !== "string") throw new Error("Invalid function declaration");
      }
    }
  }
  return body;
}

function statelessProfile(req: IncomingMessage): UpstreamProfile | undefined {
  const baseUrl = header(req, "x-upstream-url");
  if (baseUrl === undefined) return undefined;
  const url = validateUpstreamUrl(baseUrl);
  const protocol = header(req, "x-upstream-protocol") ??
    (url.hostname === "generativelanguage.googleapis.com" ? "google-native" : "openai");
  if (!isUpstreamProtocol(protocol)) throw new Error("Invalid upstream protocol");
  return {
    id: "stateless", name: "Header upstream", baseUrl, protocol,
    apiKey: header(req, "x-upstream-key") ?? "", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  };
}

export function createMirageServer(options: MirageServerOptions = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const adminToken = options.adminToken || randomBytes(32).toString("hex");
  const store: BridgeStore = new BridgeStore({
    dataDir: options.dataDir,
    beforeChange: kind => { versions.capture(kind); },
    afterChange: (before,after) => { keyPool.reconcile(before.upstreams,after.upstreams); balances.sync(after.upstreams); },
    syncRoutes: routes => { takeover.syncBridgedModels(routes, bridgeToken); },
  });
  const inspector = new InspectorRingBuffer();
  const history = new RequestHistory(store.dataDir);
  inspector.subscribe(record => history.record(record));
  const usageStats = new UsageStatsStore(store.dataDir);
  const usageBudget = new UsageBudgetStore(store.dataDir);
  const capabilities = new CapabilityStore(store.dataDir);
  const errorLogs = new ErrorLogStore(store.dataDir);
  const tasks = new DesktopTasks(id => {
    const record = inspector.unconfirmed(id);
    if (record) usageStats.markUnconfirmed(record);
  });
  const sidecars = new CapabilitySidecarStore(store.dataDir);
  // Track only authenticated, pending model traffic, independently of the
  // admin call requesting a configuration change. Never retain client tokens.
  const clientRequests = new Map<AbortController, string>();
  const clientBusy = (id: string) => {
    for (const activeId of clientRequests.values()) if (activeId === id) return true;
    return false;
  };
  const takeover = new ConfigTakeoverManager({
    beforeBridgeOff: options.beforeBridgeOff,
    onConfigChanged: () => {
      const write = adminWrite.getStore();
      if (write) write.changed = true;
    },
    dataDir: store.dataDir, configPath: options.configPath,
    ccSwitchLiveStatePath: options.ccSwitchLiveStatePath, bridgeUrl: "http://" + HOST + ":" + port,
  });
  const bridgeToken = options.bridgeToken || localAccessKey(store.dataDir, "bridge", takeover.previousBridgeKey());
  const mcpToken = localAccessKey(store.dataDir, "mcp");
  const clientToken = localAccessKey(store.dataDir, "client");
  const clientKeys = new ClientKeyStore(store.dataDir);

  function clientAccess(token?: string): ClientKey | undefined {
    if (matchesToken(token, clientToken)) return;
    const grant = clientKeys.authenticate(token);
    if (!grant) throw new UpstreamError(401, "Local model access key required");
    return grant;
  }

  function verifyClientKey(token: unknown): ClientVerification {
    // The desktop renderer has an opaque origin. Use the same local checks as
    // /v1/models without relaxing its origin policy or manufacturing activity.
    if (typeof token !== "string") return { kind: "invalid" };
    try {
      const grant = clientAccess(token);
      return {
        kind: grant ? "scoped" : "shared", clientKeyId: grant?.id,
        models: clientModels(store.getRoutes().slots, grant).map(m => String(m.modelId)),
      };
    } catch (error) {
      if (error instanceof UpstreamError && error.statusCode === 401) return { kind: "invalid" };
      throw error;
    }
  }
  const pipeline = new DirectSlotPipeline();
  const circuitBreaker = new UpstreamCircuitBreaker(options.circuitBreaker);
  const vaultKey=localAccessKey(store.dataDir,"vault");
  const versions=new ConfigVersions(store,sidecars,vaultKey);
  const balances = new Balances(store.dataDir,vaultKey);
  balances.sync(store.getUpstreams().upstreams);
  usageBudget.setBalanceReader((id,index)=>balances.read(id,index));
  const keyPool = new UpstreamKeyPool({ dataDir: store.dataDir });
  function recordInference(record: InspectorRecord) {
    inspector.push(record);
    usageStats.record(record);
    errorLogs.recordIfNotable(record);
  }
  const dispatchGateway = createDispatchGateway({ store, usageBudget, keyPool, circuitBreaker, record: recordInference });
  const active = new Set<AbortController>();
  // The desktop keeps a read-only inspector stream open for its entire lifetime.
  // Only model calls, probes and mutations should block an update.
  let pendingWork = 0;
  let restarting = false;

  function listeningPort(): number {
    const address = server.address();
    return address && typeof address === "object" ? address.port : port;
  }

  type InboundFormat = "genai" | "openai" | "openai-responses" | "anthropic";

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

  function streamErrorFrames(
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

  async function runModel(
    req: IncomingMessage, res: ServerResponse, signal: AbortSignal, model: string, operation: string,
    body: GenAIRequestBody, inboundFormat: InboundFormat, grant?: ClientKey,
    finishSample?: (hit: boolean) => void,
  ): Promise<void> {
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
    const ctx: TopologyContext = {
      requestId: randomUUID(), slotId, effort, isStream,
      meter: stateless || operation === "countTokens" ? undefined : usageBudget.meter(slotId, slot?.maxOutputTokens ?? 8192, billing, clientInfo),
      countTokens: operation === "countTokens",
      body, slot, signal, audits: [],
    };
    if (!stateless && !exactSlot && fallbackSlot && rawSlot) {
      ctx.audits.push({
        rule: "failover_triggered",
        detail: `Unknown model alias "${rawSlot}" fell back to default slot "${fallbackSlot.slotId}"`,
      });
    }
    const summary = summarizeGenAIRequest(body);
    const sidecarCfg = sidecars.get();

    // ── Capability Sidecar 1: Image Generation Modality Interception & Soft Degradation ──
    if (!stateless && !ctx.countTokens && sidecarCfg.image.mode !== "off" && isImageGenerationRequest(model || slotId, body)) {
      const allUpstreams = store.getUpstreams().upstreams;
      const target = resolveImageSidecarTarget(sidecarCfg, allUpstreams, model || slotId);
      let settle: SettleUsage | undefined;
      let imgResult;
      try {
        if (target) settle = ctx.meter?.({ ...target, billingRole: "image" }, body);
        imgResult = await executeImageSidecar({
          requestedModel: model || slotId, body, config: sidecarCfg, upstreams: allUpstreams, signal, audits: ctx.audits,
        });
        settle?.(200, imgResult.frame.usageMetadata);
      } catch (error) {
        const statusCode = signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 502;
        settle?.(statusCode);
        if (target) {
          const record: InspectorRecord = {
            ...clientInfo, id: ctx.requestId, timestamp: new Date().toISOString(), slotId, billing,
            upstreamId: target.upstream.id, upstreamName: target.upstream.name,
            protocol: target.upstream.protocol, targetModel: target.model, isStream, statusCode,
            totalMs: performance.now() - start, hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
            toolCount: summary.toolCount, sanitizations: ctx.audits, failoverAttempts: [], inboundSummary: summary,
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
        id: ctx.requestId, timestamp: new Date().toISOString(), slotId,
        upstreamId: imgResult.upstream?.id ?? "mirage-image-sidecar",
        upstreamName: imgResult.upstream?.name ?? "Mirage Image Sidecar",
        protocol: imgResult.upstream?.protocol ?? "google-native",
        targetModel: imgResult.model, isStream, statusCode: 200,
        ttfbMs: performance.now() - start, totalMs: performance.now() - start,
        hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
        toolCount: summary.toolCount, sanitizations: ctx.audits, failoverAttempts: [],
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
      : await pipeline.resolve(ctx, id => store.getUpstream(id));

    // When Mirage's Image Sidecar + MCP image server are active, steer Antigravity's main agent
    // directly to `mirage_generate_image` on Turn 1 instead of wasting retries on the cloud-only
    // `image-generator` subagent. Static append preserves 100% Prompt Cache hit rate.
    if (!stateless && !ctx.countTokens && sidecarCfg.image.mode !== "off") {
      const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
      const mcpUrl = `http://${HOST}:${listeningPort()}/mcp`;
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
      matchesToken(header(req, "x-agy-bridge-token"), bridgeToken) ? tasks.open(body, slotId) : undefined;
    let activeTask: typeof task;
    const sseTranslator = isStream ? makeInboundSseTranslator(model || slotId, inboundFormat) : undefined;

    try {
      const incomingHeaders = new Headers();
      const authorization = header(req, "authorization");
      if (authorization && !grant) incomingHeaders.set("authorization", authorization);

      // ── Capability Sidecar 2: 4-Tier Web Search Grounding Cascade ──
      let synthesizedGrounding: ReturnType<typeof buildGroundingMetadata> | undefined;
      const primaryIsGoogle = plan.targets[0]?.upstream.protocol === "google-native";
      if (!ctx.countTokens && !primaryIsGoogle && sidecarCfg.search.mode !== "off" && hasWebSearchTool(plan.transformedBody)) {
        const allUpstreams = store.getUpstreams().upstreams;
        const geminiSearch = resolveGeminiSearchUpstream(sidecarCfg, allUpstreams);
        let geminiHandled = false;
        if (geminiSearch) {
          const searchModel = sidecarCfg.search.geminiModel || geminiSearch.defaultModel || "gemini-2.5-flash";
          let wroteAny = false;
          try {
            selected = { upstream: geminiSearch, model: searchModel };
            const gRes = await executeGoogleNative({
              meter: ctx.meter, billingRole: "search",
              upstream: geminiSearch,
              model: searchModel,
              body: plan.transformedBody,
              options: {},
              signal,
              isStream,
              incomingHeaders,
              audits: ctx.audits,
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
            ctx.audits.push({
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
          ctx.audits.push({
            rule: "web_search_synthesized",
            detail: `Web search via ${searchOut.provider} (${searchOut.results.length} results, ${searchOut.elapsedMs}ms) + synthesized groundingMetadata`,
            count: searchOut.results.length,
          });
        }
      }

      // ── Capability Sidecar 2b: URL Context Reader (SSRF-safe, Zero-Key) ──
      if (!ctx.countTokens && !primaryIsGoogle && hasUrlContextTool(plan.transformedBody)) {
        const urls = extractUrlsFromLatestUserTurn(plan.transformedBody, 3);
        if (urls.length) {
          const pages = await fetchUrlContexts(urls, signal);
          plan.transformedBody = buildUrlContextBody(plan.transformedBody, pages);
          if (pages.length) {
            ctx.audits.push({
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
      if (!stateless && !ctx.countTokens) {
        const allUpstreams = store.getUpstreams().upstreams;
        const subagentMatch = detectSubagentRole(plan.transformedBody);
        if (subagentMatch?.role === "browser" || subagentMatch?.role === "research") {
          const subTarget = resolveSubagentTarget(subagentMatch.role, sidecarCfg, allUpstreams);
          if (subTarget && (plan.targets[0]?.upstream.id !== subTarget.upstream.id || plan.targets[0]?.model !== subTarget.model)) {
            plan.targets = [{ ...subTarget, billingRole: subagentMatch.role }, ...plan.targets];
            ctx.audits.push({
              rule: "subagent_routed",
              detail: `${subagentMatch.detail} -> routed to ${subTarget.upstream.name} (${subTarget.model})`,
            });
          }
        } else if (subagentMatch?.role === "image-generator" && sidecarCfg.image.mode !== "off") {
          const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
          const mcpUrl = `http://${HOST}:${listeningPort()}/mcp`;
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
              ctx.audits.push({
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
      const result = await executeWithFailover(ctx, plan, failoverOptions);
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
          id: ctx.requestId, timestamp: new Date().toISOString(), slotId,
          upstreamId: target.upstream.id, upstreamName: target.upstream.name,
          protocol: target.upstream.protocol, targetModel: target.model, isStream, statusCode, ttfbMs,
          ...timing?.finish(performance.now()),
          ...(timing && endsWithToolResult(body) ? { hasToolResult: true } : {}),
          totalMs: performance.now() - start, hasImages: summary.imageCount > 0, imageCount: summary.imageCount,
          toolCount: summary.toolCount, usage, sanitizations: ctx.audits, failoverAttempts: attempts,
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
            !ctx.audits.some(event => event.continuation?.extra || event.rule === "tool_arguments_retry");
          try { finishSample(hit); } catch { /* Optional research must not affect inference. */ }
        }
        recordInference(record);
      }
    }
  }

  function routesView() {
    const routes = store.getRoutes();
    const revision = createHash("sha256").update(JSON.stringify(routes)).digest("hex");
    return { ...routes, revision };
  }

  async function admin(req: IncomingMessage, res: ServerResponse, url: URL, signal: AbortSignal): Promise<void> {
    if (options.sandbox && /^\/admin\/import\/(local-apps|cc-switch)\//.test(url.pathname)) {
      throw new UpstreamError(403, "Host imports are disabled in the sandbox");
    }
    if (!authorized(req, adminToken, url)) throw new UpstreamError(401, "Admin authorization required");
    const path = url.pathname;
    switch (req.method + " " + path) {
      case "GET /admin/client-key": return json(res, 200, { key: clientToken });
      case "GET /admin/client-keys": return json(res, 200, { clients: clientKeys.list() });
      case "POST /admin/client-keys": {
        const input = await readBody(req);
        return json(res, 201, clientKeys.create(input, store.getRoutes().slots));
      }
      case "POST /admin/client-keys/catalog": {
        const input = object(await readBody(req));
        if (typeof input.name !== "string" || input.scope !== "current-and-future" || input.slotIds !== undefined)
          throw new UpstreamError(400, "Explicit catalog permission required");
        return json(res, 201, clientKeys.createForCatalog(input.name, store.getRoutes().slots));
      }
      case "POST /admin/client-keys/verify":
        return json(res, 200, verifyClientKey(object(await readBody(req)).key));
      case "DELETE /admin/client-keys": {
        const { id } = object(await readBody(req));
        if (typeof id !== "string") throw new UpstreamError(400, "Missing client ID");
        if (!clientKeys.revoke(id)) throw new UpstreamError(404, "Unknown client ID");
        return json(res, 200, { revoked: true });
      }
      case "POST /admin/sync": {
        try {
          return json(res, 200, await exchange(store, await readBody(req), !!options.sandbox));
        } catch (e) {
          if (e instanceof SyncConflict) throw new UpstreamError(409, "Sync conflict");
          if (e instanceof SyncUnverified) throw new UpstreamError(502, "Remote write unverified");
          throw e;
        }
      }
      case "GET /admin/versions": return json(res,200,versions.list());
      case "POST /admin/versions": versions.capture("manual"); return json(res,200,versions.list());
      case "PUT /admin/versions": {
        const {keep,interval}=object(await readBody(req));
        if(typeof keep!=="number"||typeof interval!=="number")throw Error("Invalid retention");
        versions.configure(keep,interval);
        return json(res,200,versions.list());
      }
      case "POST /admin/versions/preview":
      case "POST /admin/versions/restore": {
        const {id,revision}=object(await readBody(req));
        if(typeof id!=="string")throw Error("Invalid version");
        if(path.endsWith("/preview"))return json(res,200,versions.preview(id));
        if(typeof revision!=="string")throw Error("Missing revision");
        try{versions.restore(id,revision)}
        catch(e){if(e instanceof SyncConflict)throw new UpstreamError(409,"Stale preview");throw e}
        return json(res,200,versions.list());
      }
      case "GET /admin/balances": return json(res,200,balances.list());
      case "PUT /admin/balances": balances.configure(await readBody(req)); return json(res,200,balances.list());
      case "POST /admin/balances/check": {
        const {id,keyIndex}=object(await readBody(req));
        if(typeof id!=="string"||typeof keyIndex!=="number")throw Error("Invalid provider key");
        await balances.check(id,keyIndex);
        return json(res,200,balances.list());
      }
      case "GET /admin/history": return json(res, 200, history.list());
      case "PUT /admin/history": {
        const { days } = object(await readBody(req));
        if (typeof days !== "number") throw new Error("Invalid retention");
        history.configure(days);
        return json(res, 200, history.list());
      }
      case "DELETE /admin/history": history.clear(); return json(res, 200, history.list());
      case "GET /admin/status":
        return json(res, 200, {
          status: "ok", host: HOST, port: listeningPort(),
          defaultSlotId: store.getRoutes().defaultSlotId,
          openCircuits: circuitBreaker.snapshot(),
          keyAlerts: keyPool.getStickyAlerts(),
        });
      case "GET /admin/routes": return json(res, 200, url.searchParams.has("versioned") ? routesView() : store.getRoutes());
      case "PUT /admin/routes": {
        const { revision, ...routes } = object(await readBody(req));
        if (revision !== undefined && revision !== routesView().revision) throw new UpstreamError(409, "Routes changed");
        const saved = store.setRoutes(routes);
        return json(res, 200, revision !== undefined ? routesView() : saved);
      }
      case "POST /admin/routes/primary": {
        const { slotId, upstreamId, previous } = object(await readBody(req));
        const routes = store.getRoutes();
        const slot = routes.slots.find(s => s.slotId === slotId);
        if (!slot || JSON.stringify(slot.targets) !== JSON.stringify(previous)) {
          throw new UpstreamError(409, "Slot changed");
        }
        const upstream = typeof upstreamId === "string" && store.getUpstream(upstreamId);
        if (!upstream || !upstream.enabled) throw new UpstreamError(409, "Upstream unavailable");
        const target = slot.targets.find(t => t.upstreamId === upstream.id) ??
          { upstreamId: upstream.id, model: upstream.defaultModel || slot.targets[0]?.model || slot.slotId };
        slot.targets = [target, ...slot.targets.filter(t => t !== target)];
        store.setRoutes(routes);
        return json(res, 200, routesView());
      }
      case "POST /admin/circuits/reset": {
        const body = object(await readBody(req));
        const upstreamId = typeof body.upstreamId === "string" && body.upstreamId.trim() ? body.upstreamId.trim() : undefined;
        circuitBreaker.reset(upstreamId);
        keyPool.clearUpstream(upstreamId);
        return json(res, 200, { openCircuits: circuitBreaker.snapshot(), keyAlerts: keyPool.getStickyAlerts() });
      }
      case "GET /admin/upstreams": return json(res, 200, store.getMaskedUpstreams());
      case "PUT /admin/upstreams": {
        const saved = store.setUpstreams(await readBody(req));
        return json(res, 200, saved);
      }
      case "GET /admin/import/cc-switch/preview":
        return json(res, 200, await previewCcSwitchProviders(store.getUpstreams().upstreams, options.ccSwitchDbPath));
      case "POST /admin/import/cc-switch/apply": {
        const body = object(await readBody(req));
        if (!Array.isArray(body.items)) throw new Error("Invalid import items");
        const items = body.items.map(entry => {
          const item = object(entry);
          if (typeof item.sourceId !== "string" || typeof item.appType !== "string") {
            throw new Error("Invalid import item");
          }
          return { ...readChoice(item), appType: item.appType };
        });
        return json(res, 200, await applyCcSwitchImport(store, items, options.ccSwitchDbPath));
      }
      case "GET /admin/import/local-apps/preview":
        return json(res, 200, await previewLocalAppsImport(store.getUpstreams().upstreams, options.ccSwitchDbPath));
      case "POST /admin/import/local-apps/apply": {
        const body = object(await readBody(req));
        if (!Array.isArray(body.sourceIds)) throw new Error("Invalid sourceIds");
        const sourceIds = body.sourceIds.map(choice => typeof choice === "string" ? choice : readChoice(choice));
        return json(res, 200, await applyLocalAppsImport(store, sourceIds, options.ccSwitchDbPath));
      }
      case "POST /admin/import/parse-text": {
        const body = object(await readBody(req));
        if (typeof body.text !== "string") throw new Error("Invalid text");
        return json(res, 200, { candidates: parseSmartImportText(body.text, store.getUpstreams().upstreams) });
      }
      case "POST /admin/import/apply-parsed": {
        const body = object(await readBody(req));
        if (!Array.isArray(body.items)) throw new Error("Invalid items");
        const items = body.items.map(entry => {
          const item = object(entry);
          if (typeof item.name !== "string" || typeof item.baseUrl !== "string" || !isUpstreamProtocol(item.protocol)) {
            throw new Error("Invalid parsed import item");
          }
          return {
            ...(item.sourceId === undefined ? {} : readChoice(item)),
            name: item.name,
            protocol: item.protocol,
            baseUrl: item.baseUrl,
            apiKey: typeof item.apiKey === "string" ? item.apiKey : "",
            defaultModel: typeof item.defaultModel === "string" ? item.defaultModel : undefined,
            enabledModels: Array.isArray(item.enabledModels) ? item.enabledModels.filter((m): m is string => typeof m === "string") : undefined,
          };
        });
        return json(res, 200, applyParsedImportCandidates(store, items));
      }
      case "GET /admin/config/export":
        return json(res, 200, {
          version: 1,
          exportedAt: new Date().toISOString(),
          upstreams: store.getMaskedUpstreams().upstreams,
          routes: store.getRoutes(),
        });
      case "POST /admin/import/verify":
        return json(res, 200, await verifyProvider(store, object(await readBody(req)), signal));
      case "POST /admin/config/import/preview":
      case "POST /admin/config/import": {
        const bundle = object(await readBody(req));
        const { imported, preview } = planConfigImport(store, bundle);
        if (url.pathname.endsWith("/preview")) return json(res, 200, preview);
        store.importBundle(imported, bundle.routes, routes => { takeover.syncBridgedModels(routes, bridgeToken); }, true);
        return json(res, 200, {
          pending: preview.pending,
          upstreams: store.getMaskedUpstreams().upstreams,
          routes: routesView(),
        });
      }
      case "POST /admin/upstreams/fetch-models": {
        const { upstreamId, protocol, baseUrl, apiKey, customHeaders, anthropicVersion, networkMode } = object(await readBody(req));
        if (networkMode !== undefined && networkMode !== "auto" && networkMode !== "direct" && networkMode !== "system-proxy") {
          throw new Error("Invalid upstream discovery input");
        }
        if (anthropicVersion !== undefined && typeof anthropicVersion !== "string") {
          throw new Error("Invalid upstream discovery input");
        }
        if (upstreamId !== undefined) {
          if (typeof upstreamId !== "string" || !upstreamId.trim()) throw new Error("Invalid upstream ID");
          const upstream = store.getUpstream(upstreamId);
          if (!upstream) throw new UpstreamError(404, "Unknown upstream");
          if (upstream.repair?.length) throw new UpstreamError(409, "Missing credentials");
          if (protocol !== undefined && !isUpstreamProtocol(protocol)) throw new Error("Invalid upstream discovery input");
          let nextBaseUrl = upstream.baseUrl;
          if (baseUrl !== undefined) {
            if (typeof baseUrl !== "string") throw new Error("Invalid upstream discovery input");
            const trimmed = baseUrl.trim();
            if (trimmed && trimmed !== maskedUrl(upstream.baseUrl)) {
              if (isPlaceholder(trimmed)) throw new Error("Incomplete upstream URL");
              validateUpstreamUrl(trimmed);
              nextBaseUrl = trimmed;
            }
          }
          const sameOrigin = new URL(nextBaseUrl).origin === new URL(upstream.baseUrl).origin;
          const nextApiKey = typeof apiKey === "string" && apiKey.trim() ? apiKey : sameOrigin ? upstream.apiKey : "";
          if (isPlaceholder(nextApiKey)) throw new Error("Incomplete upstream API key");
          const existingHeaders = sameOrigin ? upstream.customHeaders : undefined;
          const nextHeaders = customHeaders !== undefined ? validateCustomHeaders(customHeaders, existingHeaders) : existingHeaders;
          return json(res, 200, await fetchUpstreamModels({
            ...upstream,
            protocol: protocol ?? upstream.protocol,
            baseUrl: nextBaseUrl,
            apiKey: nextApiKey,
            customHeaders: nextHeaders,
            anthropicVersion: anthropicVersion ?? upstream.anthropicVersion,
            networkMode: networkMode ?? upstream.networkMode,
          }, signal));
        }
        if (!isUpstreamProtocol(protocol) || typeof baseUrl !== "string" || typeof apiKey !== "string") {
          throw new Error("Invalid upstream discovery input");
        }
        if (isPlaceholder(baseUrl) || isPlaceholder(apiKey)) throw new Error("Incomplete upstream configuration");
        validateUpstreamUrl(baseUrl);
        const headers = validateCustomHeaders(customHeaders);
        return json(res, 200, await fetchUpstreamModels({ protocol, baseUrl, apiKey, customHeaders: headers, anthropicVersion, networkMode }, signal));
      }
      case "GET /admin/inspector/window": return json(res, 200, inspector.fiveMinutes());
      case "GET /admin/inspector": return json(res, 200, inspector.list());
      case "GET /admin/capabilities": return json(res, 200, { records: capabilities.list() });
      case "PUT /admin/capabilities": {
        const body = object(await readBody(req));
        if (typeof body.upstreamId !== "string" || typeof body.model !== "string" || !body.upstreamId.trim() || !body.model.trim()) {
          throw new Error("Invalid capability override input");
        }
        const saved = capabilities.setManualOverride({
          upstreamId: body.upstreamId,
          model: body.model,
          ...(typeof body.supportsImages === "boolean" ? { supportsImages: body.supportsImages } : {}),
          ...(typeof body.supportsTools === "boolean" ? { supportsTools: body.supportsTools } : {}),
          ...(typeof body.supportsThinking === "boolean" ? { supportsThinking: body.supportsThinking } : {}),
        });
        return json(res, 200, saved);
      }
      case "GET /admin/error-logs": return json(res, 200, { entries: errorLogs.list() });
      case "DELETE /admin/error-logs":
        errorLogs.clear();
        res.writeHead(204).end();
        return;
      case "GET /admin/capability-sidecars":
        return json(res, 200, sidecars.getMasked(store.getUpstreams().upstreams));
      case "PUT /admin/capability-sidecars": {
        const body = await readBody(req);
        versions.capture("extensions");
        return json(res, 200, sidecars.set(body, store.getUpstreams().upstreams));
      }
      case "POST /admin/capability-sidecars/test-search": {
        const body = object(await readBody(req));
        const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : "Antigravity Mirage";
        const out = await runExternalSearchCascade(query, sidecars.get(), sidecars.getResolvedKeys(), signal);
        return json(res, 200, { ok: out.results.length > 0, ...out });
      }
      case "GET /admin/mcp/status": {
        const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
        const mcpUrl = `http://${HOST}:${listeningPort()}/mcp`;
        return json(res, 200, getMirageMcpStatus(mcpPath, mcpUrl));
      }
      // Keep serving existing image clients. Host configuration belongs to the host.
      case "POST /admin/mcp/install":
        return json(res, 410, { error: "Client integration management is no longer available." });
      case "GET /admin/antigravity/runtime":
      case "POST /admin/antigravity/restart": {
        const realAgyConfig = resolve(join(homedir(), ".gemini", "config", "config.json"));
        const isSandboxConfig = Boolean(options.configPath && resolve(options.configPath) !== realAgyConfig);
        const simulate = options.sandbox || isSandboxConfig || process.env.MIRAGE_RESTART_DRY_RUN === "1";
        if (req.method === "GET") {
          const running = simulate ? true : process.platform === "darwin" ? await desktopRunning().catch(() => null) : null;
          return json(res, 200, { running, busy: pendingWork > 0 });
        }
        // The restart POST itself counts as one pending operation.
        if (pendingWork > 1) return json(res, 200, { restarted: false, busy: true, message: "Gateway busy" });
        if (simulate) {
          return json(res, 200, {
            restarted: false,
            simulated: true,
            message: "沙盒模式已模拟重启 Antigravity（未影响本机真实应用）",
          });
        }
        if (process.platform !== "darwin") {
          return json(res, 200, {
            restarted: false,
            message: "Auto-restart is currently supported on macOS; please restart Antigravity Desktop manually.",
          });
        }
        try {
          const launchOnly = url.searchParams.get("launchOnly") === "1";
          await restartDesktop(undefined, launchOnly);
          return json(res, 200, launchOnly
            ? { restarted: false, opened: true, message: "Antigravity Desktop 已打开" }
            : { restarted: true, message: "Antigravity Desktop 已重新启动" });
        } catch {
          throw new UpstreamError(500, "Restart not confirmed. Check Antigravity and restart manually.");
        }
      }
      case "POST /admin/diagnostics/run": {
        const body = object(await readBody(req));
        const deepProbe = body.deepProbe === true;
        return json(res, 200, await runGlobalDiagnostics({
          store, takeover, circuitBreaker, keyPool, capabilities, errorLogs, sidecars, signal, deepProbe,
        }));
      }
      case "GET /admin/usage-budget":
      case "PUT /admin/usage-budget": {
        if (req.method === "PUT") usageBudget.update(await readBody(req));
        const raw = url.searchParams.get("period");
        const period = raw === "week" || raw === "month" || raw === "year" ? raw : "day";
        return json(res, 200, usageBudget.report(period, store.getRoutes(), store.getUpstreams().upstreams));
      }
      case "GET /admin/stats": {
        const raw = url.searchParams.get("period") ?? "day";
        const period: StatsPeriod = raw === "week" || raw === "month" || raw === "year" ? raw : "day";
        return json(res, 200, usageStats.query(period));
      }
      case "DELETE /admin/inspector":
        inspector.clear();
        if (url.searchParams.get("resetStats") === "1") {
          usageBudget.clear();
          usageStats.clear();
        }
        res.writeHead(204).end();
        return;
      case "GET /admin/inspector/stream": {
        sse(res);
        res.write(": connected\n\n");
        const unsubscribe = inspector.subscribe(record => {
          if (!res.write("data: " + JSON.stringify(record) + "\n\n")) res.destroy();
        });
        signal.addEventListener("abort", () => {
          unsubscribe();
          res.end();
        }, { once: true });
        return;
      }
      case "GET /admin/takeover/status": {
        const state=takeover.status();
        return json(res,200,{...state,modelsOutOfSync:state.status==="bridged"&&!takeover.matchesModels(store.getRoutes())});
      }
      case "GET /admin/takeover/preview":
      case "POST /admin/takeover/preview": {
        const source = url.searchParams.get("source") ?? undefined;
        return json(res, 200, takeover.previewTakeoverDiff(store.getRoutes(), "", source));
      }
      case "POST /admin/takeover/apply": {
        if (clientBusy("antigravity")) throw new UpstreamError(423, "Bridge request in progress");
        const expected=url.searchParams.get("expected");
        if (expected!==null && expected!==(takeover.status().currentSha256??"missing"))throw new UpstreamError(409,"External configuration changed");
        try { return json(res, 200, takeover.takeover(store.getRoutes(), bridgeToken, expected ?? undefined)); }
        catch (error) {
          if (error instanceof TakeoverConflict) throw new UpstreamError(409, error.message);
          throw error;
        }
      }
      case "POST /admin/takeover/restore": {
        const { source = "baseline", expected } = object(await readBody(req));
        if (typeof source !== "string" || (expected !== undefined && typeof expected !== "string")) {
          throw new UpstreamError(400, "Invalid restore request");
        }
        if (clientBusy("antigravity")) throw new UpstreamError(423, "Bridge request in progress");
        try {
          return json(res, 200, takeover.restore(source, expected));
        } catch (error) {
          if (error instanceof TakeoverConflict) throw new UpstreamError(409, error.message);
          throw error;
        }
      }
      case "POST /admin/probe": {
        const probe = object(await readBody(req));
        const routes = store.getRoutes();
        const requestedModel = probe.model ?? probe.slotId ?? routes.defaultSlotId;
        if (typeof requestedModel !== "string") throw new Error("Invalid probe model");
        const { slotId, effort } = parseModelEffort(requestedModel);
        const isMultimodal = probe.multimodal === true;
        const body: GenAIRequestBody = {
          contents: [{
            role: "user",
            parts: isMultimodal
              ? [
                  { text: "Inspect this 1x1 pixel image and call ping_probe if available, otherwise reply OK." },
                  PROBE_IMAGE,
                ]
              : [{ text: "Reply with OK." }],
          }],
          ...(isMultimodal ? { tools: PROBE_TOOLS } : {}),
          generationConfig: { maxOutputTokens: 64 },
        };
        const ctx: TopologyContext = {
          requestId: randomUUID(), slotId, effort, body, signal, isStream: false, audits: [],
          slot: routes.slots.find(slot => slot.slotId === slotId),
        };
        const upstream = typeof probe.upstreamId === "string" ? store.getUpstream(probe.upstreamId) : undefined;
        if (probe.upstreamId !== undefined && !upstream?.enabled) throw new UpstreamError(404, "No enabled probe upstream");
        const plan = upstream
          ? { targets: [{ upstream, model: parseModelEffort(typeof probe.model === "string" ? probe.model : upstream.defaultModel || slotId).slotId }], transformedBody: body }
          : await pipeline.resolve(ctx, id => store.getUpstream(id));
        const started = performance.now();
        const attempts: InspectorRecord["failoverAttempts"] = [];
        let attemptedTarget = plan.targets[0];
        const result = await executeWithFailover(ctx, plan, {
          attempts, maxTransientRetries: 0,
          onAttempt(target) { attemptedTarget = target; },
          onFirstChunk() {}, async writeSse() {},
        });
        const totalMs = Math.round(performance.now() - started);
        const frame = result.response as GenAIStreamFrame | undefined;
        const parts = frame?.candidates?.flatMap(candidate => candidate.content?.parts ?? []) ?? [];
        const firstText = parts.find(part => !part.thought && typeof part.text === "string" && part.text.trim())?.text;
        const thoughtChars = parts.filter(p => p.thought && typeof p.text === "string").reduce((n, p) => n + (p.text?.length ?? 0), 0);
        const toolCallSupported = parts.some(part => Boolean(part.functionCall));
        const thinkingDetected = parts.some(part => part.thought === true);
        const cacheInjected = ctx.audits.some(a => a.rule === "prompt_cache_injected");
        const cacheDowngraded = ctx.audits.some(a => a.rule === "prompt_cache_downgraded");
        const supportsPromptCache = Boolean((result.usage?.cachedContentTokenCount ?? 0) > 0 || (cacheInjected && !cacheDowngraded));
        const respectsThinkingBudget = thinkingDetected ? thoughtChars <= 4500 : undefined;
        let persistedCapability;
        if (attemptedTarget) {
          persistedCapability = capabilities.recordProbe({
            upstreamId: attemptedTarget.upstream.id,
            model: attemptedTarget.model,
            supportsImages: isMultimodal,
            supportsTools: toolCallSupported,
            supportsThinking: thinkingDetected,
            respectsThinkingBudget,
            supportsPromptCache,
            latencyMs: totalMs,
          });
        }
        return json(res, 200, {
          ok: true,
          totalMs,
          attempts,
          capabilities: {
            visionAccepted: isMultimodal,
            toolCallSupported,
            thinkingDetected,
            respectsThinkingBudget,
            supportsPromptCache,
          },
          persistedCapability,
          replyPreview: firstText?.trim().slice(0, 160).trimEnd() ?? "",
          usage: result.usage,
          sanitizations: ctx.audits,
        });
      }
      case "POST /admin/synergy/probe": {
        const probe = object(await readBody(req));
        const slotId = typeof probe.slotId === "string" ? parseModelEffort(probe.slotId).slotId : "";
        const slot = store.getRoutes().slots.find(candidate => candidate.slotId === slotId);
        if (!slot) throw new UpstreamError(404, "Unknown model slot");
        const live = probe.live !== false;
        const getUpstream = (id: string) => store.getUpstream(id);
        const cases = [undefined, ...getAuxiliaryRoles(slot.synergy)];
        const results = await Promise.all(cases.map(async auxiliary => {
          const roleId = auxiliary?.id ?? "orchestrator";
          const metadata = {
            roleId,
            kind: auxiliary?.kind ?? "orchestrator",
            label: auxiliary?.label ?? auxiliary?.id ?? "Orchestrator",
            role: roleId, // Compatibility with existing Deck clients.
          };
          const body = synergyProbeBody(auxiliary);
          // Probe each auxiliary directly so another match or primary failover cannot mask a failure.
          const ctx: TopologyContext = { requestId: randomUUID(), slotId, body, signal, isStream: false, audits: [] };
          const targets = auxiliary ? [auxiliary.target] : slot.targets;
          const plan: ResolvedExecutionPlan = {
            targets: targets.flatMap(target => resolveRouteTarget(target, slotId, getUpstream) ?? []),
            transformedBody: body,
          };
          const chosen = plan.targets[0];
          if (!chosen) return { ...metadata, ok: false, latencyMs: 0, error: "No enabled upstream" };
          const describeTarget = ({ upstream, model }: typeof chosen) => ({
            upstreamId: upstream.id, upstreamName: upstream.name, model,
          });
          if (!live) {
            return { ...metadata, ...describeTarget(chosen), ok: true, latencyMs: 0 };
          }
          const started = performance.now();
          let attempted = chosen;
          try {
            await executeWithFailover(ctx, plan, {
              attempts: [], maxTransientRetries: 0, onAttempt(target) { attempted = target; }, onFirstChunk() {}, async writeSse() {},
            });
            return { ...metadata, ...describeTarget(attempted), ok: true, latencyMs: Math.round(performance.now() - started) };
          } catch (error) {
            return {
              ...metadata, ...describeTarget(attempted), ok: false, latencyMs: Math.round(performance.now() - started),
              error: error instanceof UpstreamError ? error.message : "Probe failed",
            };
          }
        }));
        return json(res, 200, { ok: results.every(r => r.ok), slotId, results });
      }
      default: throw new UpstreamError(404, "Unknown admin endpoint");
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let grant: ClientKey | undefined;
    let inference = false;
    let activeFormat: InboundFormat | undefined;
    let activeModel = "";
    const controller = new AbortController();
    const { signal } = controller;
    const blocksRestart = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    if (blocksRestart && restarting) {
      res.setHeader("Retry-After", "5");
      return json(res, 503, { error: { message: "Mirage is restarting" } });
    }
    active.add(controller);
    if (blocksRestart) {
      pendingWork++;
      options.onWorkChange?.(pendingWork);
    }
    req.once("close", () => { if (!req.complete) controller.abort(); });
    res.once("close", () => {
      active.delete(controller);
      clientRequests.delete(controller);
      if (blocksRestart) {
        pendingWork--;
        options.onWorkChange?.(pendingWork);
      }
      if (!res.writableFinished) controller.abort();
    });
    try {
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? "") ||
          (req.headers.origin && req.headers.origin !== "null" && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.origin))) {
        throw new UpstreamError(403, "Mirage accepts local HTTP requests only");
      }
      const taskKey = /^Bearer +((?:mrd|mdp)_.+)$/i.exec(header(req, "authorization") ?? "")?.[1] ??
        /^((?:mrd|mdp)_.+)$/.exec(header(req, "x-api-key") ?? "")?.[1];
      if (taskKey) {
        const bodyLimit = taskKey.startsWith("mdp_") ? 6 * 1024 * 1024 : 1024 * 1024;
        const result = await dispatchGateway.handle(req, taskKey, signal, () => readBody(req, bodyLimit), listeningPort());
        if (isDispatchSseResult(result)) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
          res.end(result.__dispatchSse);
          return;
        }
        return json(res, 200, result);
      }
      applyLocalCors(req, res);
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      const parsedUrl = new URL(req.url ?? "/", "http://" + HOST);
      const path = parsedUrl.pathname;
      if (path.startsWith("/admin/")) {
        if (blocksRestart) return await adminWrite.run({ changed: false }, () => admin(req, res, parsedUrl, signal));
        return await admin(req, res, parsedUrl, signal);
      }
      if (req.method === "GET" && path === "/health") return json(res, 200, { status: "ok" });
      if (path === "/mcp" || path === "/mcp/") {
        if (req.headers.origin === "null" || !matchesToken(header(req, "authorization")?.replace(/^Bearer +/i, ""), mcpToken)) {
          throw new UpstreamError(401, "MCP authorization required");
        }
        if (req.method === "DELETE") {
          res.writeHead(204).end();
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST, DELETE, OPTIONS" }).end();
          return;
        }
        const mcpOut = await handleMcpRequest(await readBody(req), {
          dataDir: store.dataDir,
          config: sidecars.get(),
          upstreams: store.getUpstreams().upstreams,
          signal,
        });
        if (mcpOut.status === 202 || !mcpOut.body) {
          res.writeHead(mcpOut.status).end();
          return;
        }
        return json(res, mcpOut.status, mcpOut.body);
      }
      if (/^\/v1(?:beta)?\//.test(path)) {
        const bridge = header(req, "x-agy-bridge-token");
        const client = header(req, "x-api-key") ?? header(req, "x-goog-api-key") ??
          /^Bearer +(.+)$/i.exec(header(req, "authorization") ?? "")?.[1] ?? parsedUrl.searchParams.get("key") ?? undefined;
        if (req.headers.origin === "null" || (bridge !== undefined && !matchesToken(bridge, bridgeToken))) {
          throw new UpstreamError(401, "Local model access key required");
        }
        if (bridge === undefined) grant = clientAccess(client);
        if (req.method === "POST" && (bridge !== undefined || grant)) {
          clientRequests.set(controller, grant?.id ?? "antigravity");
        }
        if (grant && Object.keys(req.headers).some(name => name.startsWith("x-upstream-"))) {
          throw new UpstreamError(403, "Client keys cannot override upstreams");
        }
      }
      if (req.method === "GET" && path === "/v1/codex/models") {
        const routes = store.getRoutes();
        const expanded = clientModels(routes.slots, grant);
        const preferred = parsedUrl.searchParams.get("default");
        if (grant) clientKeys.note(grant.id);
        const models = expanded.map((entry, index) => ({
          slug: entry.modelId, display_name: entry.displayName || entry.modelId,
          priority: entry.modelId === preferred ? 0 : index + 1,
          visibility: "list", supported_in_api: true,
          context_window: entry.maxTokens, input_modalities: entry.supportsImages ? ["text","image"] : ["text"],
          // Each public effort ID is selectable. Do not promise a second effort control.
          supported_reasoning_levels: [], support_verbosity: false, experimental_supported_tools: [],
          base_instructions: "", shell_type: "shell_command", truncation_policy: {mode:"tokens",limit:10000},
        }));
        return json(res, 200, {models});
      }
      // Local aliases have no provider publication date. Use the Unix epoch
      // consistently with the OpenAI-compatible list's created: 0.
      function anthropicModel(entry: Record<string, unknown>) {
        return { id:entry.modelId, type:"model", display_name:entry.displayName || entry.modelId,
          created_at:"1970-01-01T00:00:00Z", max_input_tokens:entry.maxTokens, max_tokens:entry.maxOutputTokens };
      }
      if (req.method === "GET" && (path === "/v1beta/models" || path === "/v1/models")) {
        const expanded = clientModels(store.getRoutes().slots, grant);
        if (grant) clientKeys.note(grant.id);
        if (path === "/v1beta/models") {
          const models = expanded.map(entry => ({
            name: "models/" + entry.modelId, displayName: entry.displayName,
            inputTokenLimit: entry.maxTokens, outputTokenLimit: entry.maxOutputTokens,
            supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
          }));
          return json(res, 200, { models });
        }
        if (header(req, "anthropic-version")) {
          const data = expanded.map(anthropicModel);
          return json(res, 200, { data, has_more:false, first_id:data[0]?.id ?? null, last_id:data.at(-1)?.id ?? null });
        }
        const data = expanded.map(entry => ({
          id: entry.modelId, object: "model", created: 0, owned_by: "mirage",
        }));
        return json(res, 200, { object: "list", data });
      }
      const singleModelMatch = /^\/v1(?:beta)?\/models\/(.+)$/.exec(path);
      if (singleModelMatch && req.method === "GET") {
        const requested = decodeURIComponent(singleModelMatch[1]!);
        const slots = store.getRoutes().slots;
        const expanded = clientModels(slots, grant);
        const id = grant ? permittedModel(slots, grant, requested) : requested;
        const found = expanded.find(e => e.modelId === id);
        if (grant && !found) throw new UpstreamError(404, "Model not available");
        if (!found) throw new UpstreamError(404, "No model configured");
        if (grant) clientKeys.note(grant.id);
        if (path.startsWith("/v1beta/")) {
          return json(res, 200, {
            name: "models/" + found.modelId, displayName: found.displayName,
            inputTokenLimit: found.maxTokens, outputTokenLimit: found.maxOutputTokens,
            supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
          });
        }
        if (header(req, "anthropic-version")) return json(res, 200, anthropicModel(found));
        return json(res, 200, { id: found.modelId, object: "model", created: 0, owned_by: "mirage" });
      }
      const checkModel = (model: string) => {
        if (!grant) return model;
        // Also recheck after reading the body in case the key was revoked mid-upload.
        if (!clientKeys.active(grant.id)) throw new UpstreamError(401, "Client key revoked");
        const allowed = permittedModel(store.getRoutes().slots, grant, model);
        if (!allowed) throw new UpstreamError(403, "Model not available to this client key");
        return allowed;
      };
      let finishSample: ((hit: boolean) => void) | undefined;
      if (req.method === "POST" && /^\/v1(?:beta)?\//.test(path) && !options.sandbox) {
        try { finishSample = options.beginStreamSample?.(); } catch { /* Skip unavailable research. */ }
      }
      const dispatch = async (model: string, operation: string, body: GenAIRequestBody, format: InboundFormat) => {
        inference = operation !== "countTokens";
        activeFormat = format;
        activeModel = model;
        const allowed = checkModel(model);
        await runModel(req, res, signal, grant?.claudeDesktop ? allowed : model, operation, body, format, grant, finishSample);
        if (grant && !signal.aborted) clientKeys.note(grant.id, inference ? res.statusCode : undefined, allowed);
      };
      if (req.method === "POST" && path === "/v1/chat/completions") {
        const { model, isStream, body } = openaiToGenAI(await readBody(req));
        return await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "openai");
      }
      if (req.method === "POST" && path === "/v1/responses") {
        const { model, isStream, body } = openaiResponsesToGenAI(await readBody(req));
        return await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "openai-responses");
      }
      if (req.method === "POST" && path === "/v1/responses/input_tokens") {
        // The client may preflight here even when it uses Chat for generation.
        // This is a local estimate, never an inference or a verification event.
        const { model, body } = openaiResponsesToGenAI(await readBody(req));
        checkModel(model);
        if (grant) clientKeys.note(grant.id);
        return json(res, 200, { object: "response.input_tokens", input_tokens: estimateGenAITokens(body) });
      }
      if (req.method === "POST" && path === "/v1/messages/count_tokens") {
        const { model, body } = anthropicToGenAI(await readBody(req));
        checkModel(model);
        if (grant) clientKeys.note(grant.id);
        return json(res, 200, { input_tokens: estimateGenAITokens(body) });
      }
      if (req.method === "POST" && path === "/v1/messages") {
        const { model, isStream, body } = anthropicToGenAI(await readBody(req));
        return await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "anthropic");
      }
      const match = /^\/v1(?:beta)?\/models\/(.+):(streamGenerateContent|generateContent|countTokens)$/.exec(path);
      if (match && req.method === "POST") {
        const body = genaiBody(await readBody(req));
        return await dispatch(decodeURIComponent(match[1]!), match[2]!, body, "genai");
      }
      throw new UpstreamError(404, "Unknown endpoint");
    } catch (error) {
      if (grant && inference) clientKeys.note(grant.id, signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 400);
      if (signal.aborted || res.destroyed || res.writableEnded) return;
      const upstream = error instanceof UpstreamError;
      const status = upstream ? (error.statusCode >= 400 ? error.statusCode : 502) : 400;
      const message = upstream ? error.message : "Invalid request or configuration";
      const reqPath = (req.url ?? "").split("?")[0] ?? "";
      const retryAfter = upstream ? error.retryAfterSeconds : undefined;
      if (retryAfter !== undefined && !res.headersSent) res.setHeader("Retry-After", retryAfter);
      if (res.headersSent) {
        res.end(streamErrorFrames(activeFormat ?? (reqPath.startsWith("/v1/messages") ? "anthropic"
          : reqPath === "/v1/responses" ? "openai-responses" : reqPath === "/v1/chat/completions" ? "openai" : undefined),
        status, message, activeModel, undefined, retryAfter).join(""));
      } else if (reqPath.startsWith("/v1/messages")) {
        const errType = status === 400 ? "invalid_request_error"
          : status === 401 ? "authentication_error"
          : status === 403 ? "permission_error"
          : status === 404 ? "not_found_error"
          : status === 429 ? "rate_limit_error"
          : "api_error";
        json(res, status, { type: "error", error: { type: errType, message } });
      } else if (reqPath === "/v1/chat/completions" || reqPath === "/v1/responses" || reqPath === "/v1/responses/input_tokens") {
        const errType = status === 400 ? "invalid_request_error"
          : status === 401 ? "authentication_error"
          : status === 429 ? "rate_limit_error"
          : "api_error";
        json(res, status, { error: { message, type: errType, code: String(status) } });
      } else {
        json(res, status, { error: { code: status, message } });
      }
    }
  }

  const server = createServer((req, res) => { void handle(req, res); });
  return {
    server, store, inspector, takeover, versions, usageBudget, adminToken, bridgeToken, mcpToken, clientToken, host: HOST,
    dispatchRoutes: dispatchGateway.routes,
    dispatchRouteKey: dispatchGateway.routeKey,
    dispatchPersonalKey: dispatchGateway.personalKey,
    dispatchPoolCatalog: dispatchGateway.poolCatalog,
    dispatchPoolRouteKey: dispatchGateway.poolRouteKey,
    openDispatch(routeId: string, executor?: "claude") {
      if (!server.listening || restarting) throw new Error("Mirage is unavailable");
      return dispatchGateway.open(routeId, listeningPort(), executor);
    },
    clientBusy,
    get activeRequests() { return pendingWork; },
    // Close admission atomically with the final idle check, before launching the installer.
    beginRestart() {
      if (restarting || pendingWork) return false;
      restarting = true;
      return true;
    },
    cancelRestart() { restarting = false; },
    get port() { return listeningPort(); },
    async start(): Promise<void> {
      if (server.listening) return;
      const ready = once(server, "listening");
      server.listen(port, HOST);
      await ready;
      takeover.setBridgeUrl("http://" + HOST + ":" + listeningPort());
      if (options.watch) store.watch();
      versions.start();
      if (!options.sandbox) balances.start();
    },
    async stop(): Promise<void> {
      dispatchGateway.clear();
      versions.stop();
      balances.stop();
      tasks.clear();
      store.close();
      for (const controller of active) controller.abort();
      if (!server.listening) return;
      const stopped = new Promise<void>((resolve, reject) => {
        server.close(error => { if (error) reject(error); else resolve(); });
      });
      server.closeAllConnections();
      await stopped;
    },
  };
}
