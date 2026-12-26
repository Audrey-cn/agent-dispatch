import { ProviderInUse } from "../router/provider-references.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deflateSync } from "node:zlib";
import { UpstreamError, UpstreamImageRejection } from "../adapters/index.js";
import { withVisionDefault } from "../router/effective-slot.js";
import { slotNameForModel } from "../router/slot-name.js";
import { keysOfUpstream } from "../router/key-pool.js";
import { differentPlans } from "../router/provider-presets.js";
import { lookupModelDefaults } from "../router/model-defaults.js";
import { getDispatchMcpStatus, resolveAntigravityMcpConfigPath } from "../capabilities/mcp-server.js";
import { runExternalSearchCascade } from "../capabilities/web-search.js";
import { object } from "../config/atomic.js";
import { exchange } from "../config/exchange.js";
import { clientDesktopRunning, restartClientDesktop } from "../config/restart.js";
import { SyncConflict, SyncUnverified } from "../config/secure-sync.js";
import { TakeoverConflict } from "../config/takeover.js";
import { runGlobalDiagnostics } from "../inspector/diagnostics.js";
import type { StatsPeriod } from "../inspector/usage-stats.js";
import type { UsageCall } from "../inspector/usage-budget-types.js";
import { readChoice } from "../router/account-import.js";
import { applyCcSwitchImport, previewCcSwitchProviders } from "../router/cc-switch-import.js";
import { planConfigImport } from "../router/import-plan.js";
import { fetchUpstreamModels } from "../router/models-discovery.js";
import {
  applyLocalAppsImport, applyParsedImportCandidates, parseSmartImportText, previewLocalAppsImport,
} from "../router/smart-import.js";
import {
  isPlaceholder, isUpstreamProtocol, maskedUrl, validateCustomHeaders, validateUpstreamUrl,
} from "../router/store.js";
import { auxiliaryKeywords, executeWithFailover, getAuxiliaryRoles, resolveRouteTarget } from "../router/topology.js";
import { verifyProvider } from "../router/verify-import.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import type {
  AuxiliaryRole, GenAIPart, GenAIRequestBody, GenAIStreamFrame, InspectorRecord, ModelSlot,
  ResolvedExecutionPlan, ThinkingEffort, TopologyContext,
} from "../types.js";
import type { ServerContext } from "./context.js";
import { HOST, json, readBody, sse } from "./http.js";
import { authorized, verifyClientKey } from "./middleware.js";

type VisionProbeStatus = "not_tested" | "native_verified" | "relayed_verified" | "inconclusive" | "omitted";
type ProbeTarget = ResolvedExecutionPlan["targets"][number];
// Some providers count reasoning against the same limit as the nine-letter answer.
const VISION_PROBE_LIMIT = 768;
const TEXT_PROBE_LIMIT = 16;
const REASONING_TEXT_PROBE_LIMIT = 512;
const PROBE_TOOLS = [{
  functionDeclarations: [{
    name: "ping_probe",
    description: "Verify tool calling works",
    parameters: { type: "OBJECT", properties: { status: { type: "STRING" } }, required: ["status"] },
  }],
}];

function pngChunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const size = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, payload, checksum]);
}

function visionChallenge(withTools = false) {
  const cells = Array.from(randomBytes(9), byte => byte % 4);
  const expected = cells.map(cell => "RGBY"[cell]).join("");
  const tile = 32;
  const width = tile * 3;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header[8] = 8;
  header[9] = 3;
  const scanlines = Buffer.alloc(width * (width + 1));
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const border = x % tile < 2 || y % tile < 2;
      scanlines[y * (width + 1) + x + 1] = border ? 4 : cells[Math.floor(y / tile) * 3 + Math.floor(x / tile)]!;
    }
  }
  const image = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("PLTE", Buffer.from([240, 0, 0, 0, 190, 0, 0, 90, 240, 252, 221, 0, 244, 244, 244])),
    pngChunk("tEXt", Buffer.from("Nonce\0" + randomUUID())),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  const prompt = "Read the 3 by 3 grid of colored squares in the attached image from left to right, top to bottom. " +
    "Use R for red, G for green, B for blue and Y for yellow. Return only the nine letters in order." +
    (withTools ? " You may return them in the ping_probe status argument instead." : "");
  const body: GenAIRequestBody = {
    contents: [{ role: "user", parts: [
      { text: prompt }, { inlineData: { mimeType: "image/png", data: image.toString("base64") } },
    ] }],
    ...(withTools && { tools: PROBE_TOOLS }),
    generationConfig: { maxOutputTokens: VISION_PROBE_LIMIT },
  };
  return { body, expected };
}

function probeVisionStatus(
  topology: TopologyContext, parts: GenAIPart[], expected?: string, target?: ProbeTarget,
): VisionProbeStatus {
  if (!expected) return "not_tested";
  const deliveries = topology.audits.flatMap(a => a.delivery ? [a.delivery] : []);
  const final = deliveries.findLast(d => d.upstreamId === target?.upstream.id && d.model === target.model);
  const sawImage = deliveries.some(d => d.sent > 0);
  const correct = (value: unknown) => gridAnswer(value) === expected;
  const answer = parts.filter(p => !p.thought).map(p => p.text ?? "").join("");
  const correctTool = parts.some(p => p.functionCall?.name === "ping_probe" && correct(p.functionCall.args?.status));
  if (correct(answer) || correctTool) {
    if (final?.sent) return "native_verified";
    if (sawImage && final && topology.audits.some(a => a.rule === "vision_relayed" && !a.cached)) {
      return "relayed_verified";
    }
  }
  if (!sawImage && deliveries.some(d => d.omitted > 0)) return "omitted";
  return "inconclusive";
}

// Accept row breaks and separators, but never pull an answer out of prose or multiple guesses.
function gridAnswer(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const code = value.trim().toUpperCase().replace(/[\s,，|]+/gu, "");
  return /^[RGBY]{9}$/.test(code) ? code : undefined;
}

function visionIssue(parts: GenAIPart[], frame: GenAIStreamFrame | undefined, expected: string) {
  const finish = frame?.candidates?.[0]?.finishReason;
  if (finish === "MAX_TOKENS") return "truncated";
  if (finish && finish !== "STOP" || (frame?.candidates?.length ?? 0) > 1) return "incomplete";
  const answer = parts.filter(p => !p.thought).map(p => p.text ?? "").join("").trim();
  const tool = parts.find(p => p.functionCall?.name === "ping_probe")?.functionCall?.args?.status;
  if (!answer && !tool) return "empty";
  const parsed = gridAnswer(answer) ?? gridAnswer(tool);
  if (!parsed) return "format";
  return parsed === expected ? "scope" : "mismatch";
}

function synergyProbeBody(reasoning: boolean, role?: AuxiliaryRole): GenAIRequestBody {
  const generationConfig = { maxOutputTokens: reasoning ? REASONING_TEXT_PROBE_LIMIT : TEXT_PROBE_LIMIT };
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
    case "frontend": parts = [{ text: "优化 React .tsx 页面 CSS 样式与布局" }]; break;
    case "custom": parts = [{ text: auxiliaryKeywords(role)[0] ?? "Reply OK." }]; break;
  }
  return { contents: [{ role: "user", parts }], generationConfig };
}

export async function handleAdmin(
  req: IncomingMessage, res: ServerResponse, url: URL, signal: AbortSignal, ctx: ServerContext,
): Promise<void> {
  const {
    options, store, clientKeys, clientToken, bridgeToken, versions, balances, history,
    circuitBreaker, keyPool, inspector, capabilities, errorLogs, sidecars, takeover,
    usageBudget, usageStats, pipeline,
  } = ctx;
  const getUpstream = (id: string) => store.getUpstream(id);
  function reasoningModel(target?: { upstreamId: string; model: string }) {
    if (!target) return false;
    const model = target.model || getUpstream(target.upstreamId)?.defaultModel || "";
    return lookupModelDefaults(model, getUpstream(target.upstreamId)).supportsThinking || capabilities.get(target.upstreamId, model)?.supportsThinking === true;
  }
  function probeContext(
    slotId: string, body: GenAIRequestBody,
    { slot, effort, outputLimit = slot?.maxOutputTokens }: { slot?: ModelSlot; effort?: ThinkingEffort; outputLimit?: number },
  ) {
    const requestId = randomUUID();
    const billing: UsageCall[] = [];
    const requested = body.generationConfig?.maxOutputTokens ?? TEXT_PROBE_LIMIT;
    const cap = Math.min(requested, outputLimit ?? requested);
    let visualPost: { upstream: ProbeTarget["upstream"]; model: string; currentUpstream: () => ProbeTarget["upstream"] | undefined } | undefined;
    const topology: TopologyContext = {
      requestId, slotId, slot, effort, body, signal, isStream: false, audits: [],
      meter: usageBudget.meter(slotId, cap, billing),
      imageCapability: (upstream, model) => capabilities.imageCapability(upstream, model),
      observeImagePost(upstream, model) {
        const observation = capabilities.observeImagePost(upstream, model);
        visualPost = observation && { upstream, model, currentUpstream: observation.currentUpstream };
        return observation;
      },
      visionScopeKey: requestId,
    };
    body.generationConfig = { ...body.generationConfig, maxOutputTokens: cap };
    return {
      topology, billing,
      verifiedImageUpstream(status: VisionProbeStatus, target: ProbeTarget) {
        if (status === "native_verified" && visualPost?.upstream === target.upstream && visualPost.model === target.model) {
          return visualPost.currentUpstream();
        }
      },
    };
  }
  async function runProbe(
    topology: TopologyContext, plan: ResolvedExecutionPlan, expected?: string,
    attempts: InspectorRecord["failoverAttempts"] = [], onAttempt?: (target: ProbeTarget) => void, singlePost = false,
  ) {
    let target: ProbeTarget | undefined;
    const result = await executeWithFailover(topology, plan, {
      attempts, maxTransientRetries: 0, circuitBreaker, keyPool, singlePost,
      onAttempt(attempted) { target = attempted; onAttempt?.(attempted); },
      onFirstChunk() {}, async writeSse() {},
    });
    const frame = result.response as GenAIStreamFrame | undefined;
    const parts = frame?.candidates?.[0]?.content?.parts ?? [];
    const finish = frame?.candidates?.[0]?.finishReason;
    const visionStatus: VisionProbeStatus = expected && (finish && finish !== "STOP" || (frame?.candidates?.length ?? 0) > 1)
      ? "inconclusive" : probeVisionStatus(topology, parts, expected, target);
    return { result, parts, target, visionStatus };
  }
  function routesView() {
    const routes = store.getRoutes();
    const revision = createHash("sha256").update(JSON.stringify(routes)).digest("hex");
    const probeKeys = Object.fromEntries(routes.slots.map(slot => [slot.slotId, capabilities.slotProbeKey(withVisionDefault(slot, routes, getUpstream, capabilities))]));
    return { ...routes, revision, probeKeys };
  }
  if (options.sandbox && /^\/admin\/import\/(local-apps|cc-switch)\//.test(url.pathname)) {
    throw new UpstreamError(403, "Host imports are disabled in the sandbox");
  }
  if (!authorized(req, ctx.adminToken)) throw new UpstreamError(401, "Admin authorization required");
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
      return json(res, 200, verifyClientKey(ctx, object(await readBody(req)).key));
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
        status: "ok", host: HOST, port: ctx.listeningPort(),
        defaultSlotId: store.getRoutes().defaultSlotId,
        openCircuits: circuitBreaker.snapshot(),
        keyAlerts: keyPool.getStickyAlerts(),
      });
    case "GET /admin/routes": return json(res, 200, url.searchParams.has("versioned") ? routesView() : store.getRoutes());
    case "PUT /admin/routes": {
      const { revision, ...routes } = object(await readBody(req));
      delete routes.probeKeys; // Read-only UI metadata, never part of config or exports.
      if (revision !== undefined && revision !== routesView().revision) throw new UpstreamError(409, "Routes changed");
      const saved = store.setRoutes(routes);
      return json(res, 200, revision !== undefined ? routesView() : saved);
    }
    case "POST /admin/routes/primary": {
      const { slotId, upstreamId, previous, expectedModel } = object(await readBody(req));
      const routes = store.getRoutes();
      const slot = routes.slots.find(s => s.slotId === slotId);
      if (!slot || JSON.stringify(slot.targets) !== JSON.stringify(previous)) {
        throw new UpstreamError(409, "Slot changed");
      }
      const upstream = typeof upstreamId === "string" && store.getUpstream(upstreamId);
      if (!upstream || !upstream.enabled) throw new UpstreamError(409, "Upstream unavailable");
      const bound = slot.targets.find(t => t.upstreamId === upstream.id);
      const target = bound ?? { upstreamId: upstream.id, model: upstream.defaultModel || slot.targets[0]?.model || slot.slotId };
      const resolvedModel = target.model || upstream.defaultModel || slot.slotId;
      // Older clients send only the target list. New menus also bind the displayed model.
      if (expectedModel !== undefined && (expectedModel !== resolvedModel ||
          (!bound && (!upstream.defaultModel || upstream.defaultModel !== slot.targets[0]?.model)))) {
        throw new UpstreamError(409, "Provider model changed");
      }
      const model = parseModelEffort(resolvedModel).slotId;
      if (target !== slot.targets[0]) {
        const old = slot.targets[0];
        const previousModel = old && (old.model || store.getUpstream(old.upstreamId)?.defaultModel);
        Object.assign(slot, slotNameForModel(slot, previousModel || slot.slotId, target.model || model));
        slot.supportsImages = !upstream.sanitizer.downgradeImagesToText &&
          capabilities.imageCapability(upstream, model) === true;
      }
      // Reordering an existing backup keeps the originally approved pool.
      // Choosing a new provider replaces the primary without implicitly
      // allowing a later replay to the previous one.
      slot.targets = slot.targets.includes(target)
        ? [target, ...slot.targets.filter(t => t !== target)]
        : [target, ...slot.targets.slice(1)];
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
    case "POST /admin/upstreams/network-mode": {
      const saved = store.setNetworkModes(object(await readBody(req)).changes);
      if (!saved) throw new UpstreamError(409, "Provider changed. Review again.");
      return json(res, 200, saved);
    }
    case "PUT /admin/upstreams":
    case "POST /admin/upstreams/remove": {
      const body = object(await readBody(req));
      try {
        if (req.method === "PUT") return json(res, 200, store.setUpstreams(body));
        if (typeof body.id !== "string" || typeof body.revision !== "string") throw Error("Missing provider revision");
        const saved = store.removeUpstream(body.id, body.revision);
        if (!saved) throw new UpstreamError(409, "Provider changed. Review again.");
        return json(res, 200, saved);
      } catch (error) {
        if (error instanceof ProviderInUse) return json(res, 409, { error: error.message, references: error.references });
        throw error;
      }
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
        upstreams: store.getMaskedUpstreams().upstreams.map(({ removeRevision: _revision, ...profile }) => profile),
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
        const sameOrigin = new URL(nextBaseUrl).origin === new URL(upstream.baseUrl).origin &&
          !differentPlans(upstream, {baseUrl:nextBaseUrl, protocol:protocol ?? upstream.protocol});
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
      const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : "Antigravity Dispatch";
      const { activeTier } = sidecars.getEffectiveStatus(store.getUpstreams().upstreams).search;
      if (["off", "native-auto", "gemini-reuse", "unconfigured"].includes(activeTier)) {
        throw new UpstreamError(400, "Select and save an external Web search service before testing.");
      }
      const out = await runExternalSearchCascade(query, sidecars.get(), sidecars.getResolvedKeys(), signal);
      return json(res, 200, { ok: out.results.length > 0, ...out });
    }
    case "GET /admin/mcp/status": {
      const mcpPath = resolveAntigravityMcpConfigPath(options.configPath);
      const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
      return json(res, 200, getDispatchMcpStatus(mcpPath, mcpUrl));
    }
    // Keep serving existing image clients. Host configuration belongs to the host.
    case "POST /admin/mcp/install":
      return json(res, 410, { error: "Client integration management is no longer available." });
    case "GET /admin/client-runtime":
    case "POST /admin/client-restart":
    case "GET /admin/antigravity/runtime":
    case "POST /admin/antigravity/restart": {
      const legacy = url.pathname.startsWith("/admin/antigravity/");
      const input = !legacy && req.method === "POST" ? object(await readBody(req)) : undefined;
      const client = legacy ? "antigravity" : input ? input.client : url.searchParams.get("client");
      if (client !== "antigravity" && client !== "claude-desktop" && client !== "codex") {
        throw new UpstreamError(400, "Unknown desktop client");
      }
      if (input?.launchOnly !== undefined && typeof input.launchOnly !== "boolean") {
        throw new UpstreamError(400, "Invalid launchOnly");
      }
      const name = client === "antigravity" ? "Antigravity Desktop" : client === "codex" ? "Codex" : "Claude Desktop";
      const realAgyConfig = resolve(join(homedir(), ".gemini", "config", "config.json"));
      const isSandboxConfig = Boolean(options.configPath && resolve(options.configPath) !== realAgyConfig);
      const simulate = options.sandbox || isSandboxConfig || process.env.DISPATCH_RESTART_DRY_RUN === "1";
      if (req.method === "GET") {
        const running = simulate ? true : process.platform === "darwin" ? await clientDesktopRunning(client).catch(() => null) : null;
        return json(res, 200, { running, busy: ctx.state.pendingWork > 0 || ctx.clientBusy(client) });
      }
      // The restart POST itself counts as one pending operation.
      if (ctx.state.pendingWork > 1 || ctx.clientBusy(client)) return json(res, 200, { restarted: false, busy: true, message: "Gateway busy" });
      if (simulate) {
        return json(res, 200, {
          restarted: false,
          simulated: true,
          message: `沙盒模式已模拟重启 ${name}（未影响本机真实应用）`,
        });
      }
      if (process.platform !== "darwin") {
        return json(res, 200, {
          restarted: false,
          message: `Auto-restart is currently supported on macOS. Please restart ${name} manually.`,
        });
      }
      try {
        const launchOnly = legacy ? url.searchParams.get("launchOnly") === "1" : input?.launchOnly === true;
        await restartClientDesktop(client, launchOnly);
        return json(res, 200, launchOnly
          ? { restarted: false, opened: true, message: `${name} 已打开` }
          : { restarted: true, message: `${name} 已重新启动` });
      } catch {
        throw new UpstreamError(500, `Restart not confirmed. Check ${name} and restart manually.`);
      }
    }
    case "POST /admin/diagnostics/run": {
      const body = object(await readBody(req));
      const deepProbe = body.deepProbe === true;
      return json(res, 200, await runGlobalDiagnostics({
        store, takeover, circuitBreaker, keyPool, capabilities, errorLogs, sidecars, usageBudget, signal, deepProbe,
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
      if (ctx.clientBusy("antigravity")) throw new UpstreamError(423, "Bridge request in progress");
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
      if (ctx.clientBusy("antigravity")) throw new UpstreamError(423, "Bridge request in progress");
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
      if (probe.visionOnly === true && (!isMultimodal || typeof probe.upstreamId !== "string" ||
          typeof probe.model !== "string" || !probe.model.trim() || !slotId.trim())) {
        throw new UpstreamError(400, "Choose a provider and model for the vision check");
      }
      const upstream = typeof probe.upstreamId === "string" ? store.getUpstream(probe.upstreamId) : undefined;
      if (probe.upstreamId !== undefined && !upstream?.enabled) throw new UpstreamError(404, "No enabled probe upstream");
      const explicitSlotId = typeof probe.slotId === "string" ? parseModelEffort(probe.slotId).slotId : undefined;
      const budgetSlotId = upstream ? explicitSlotId ?? (routes.defaultSlotId || "probe:" + upstream.id) : slotId;
      const original = routes.slots.find(candidate => candidate.slotId === budgetSlotId);
      // A dedicated native check targets the primary explicitly. Combined
      // tests exercise the configured reader and must not use a rescue model.
      const slot = original && !upstream && isMultimodal
        ? withVisionDefault(original, routes, getUpstream, capabilities) : original;
      if (upstream && explicitSlotId !== undefined && !slot) throw new UpstreamError(404, "Unknown probe budget slot");
      // A synthetic test may check the primary even when real user pictures
      // are disabled. Never bypass a configured relay or fall through to a backup.
      const hasVisionRoute = slot?.visionFallback || (slot?.synergy?.enabled &&
        getAuxiliaryRoles(slot.synergy).some(role => role.kind === "vision"));
      const automatic = probe.autoVisionRevision !== undefined;
      if (automatic) {
        const primary = slot?.targets[0];
        if (!upstream || !slot || !explicitSlotId || !primary || probe.visionOnly !== true || !isMultimodal ||
            primary.upstreamId !== upstream.id || probe.model !== (primary.model || upstream.defaultModel || slot.slotId) ||
            probe.autoVisionRevision !== routesView().revision || hasVisionRoute || slot.supportsImages ||
            upstream.sanitizer.downgradeImagesToText || upstream.repair || (!keysOfUpstream(upstream).length && !upstream.allowUnauthenticated)) {
          throw new UpstreamError(409, "Automatic vision check no longer applies");
        }
        if (!capabilities.reserveAutoCheck(upstream, slotId)) {
          return json(res, 200, { ok: false, autoVision: "skipped", attempts: [], totalMs: 0 });
        }
      }
      let direct: ProbeTarget | undefined;
      if (upstream) {
        direct = {
          upstream, billingRole: "probe:direct",
          model: parseModelEffort(typeof probe.model === "string" ? probe.model : upstream.defaultModel || slotId).slotId,
        };
      } else if (isMultimodal && slot && !hasVisionRoute && slot.targets[0]) {
        const primary = resolveRouteTarget(slot.targets[0], slot.slotId, getUpstream);
        if (!primary) throw new UpstreamError(400, "The primary provider is unavailable for a vision check");
        if (!slot.supportsImages || capabilities.imageCapability(primary.upstream, primary.model) === false) {
          direct = { ...primary, billingRole: "probe:direct" };
        }
      }
      const visionOnly = probe.visionOnly === true || (!!direct && !upstream);
      const challenge = isMultimodal ? visionChallenge(!visionOnly) : undefined;
      const reasoning = direct ? reasoningModel({upstreamId: direct.upstream.id, model: direct.model})
        : slot?.supportsThinking || reasoningModel(slot?.targets[0]);
      const body = challenge?.body ?? synergyProbeBody(reasoning);
      const { topology, billing, verifiedImageUpstream } = probeContext(budgetSlotId, body, { slot, effort });
      if (direct) topology.imageCapability = undefined;
      if (visionOnly && topology.meter) {
        const meter = topology.meter;
        let sent = false;
        topology.meter = (...args) => {
          if (sent) throw new UpstreamError(409, "Single vision check completed. No retries are allowed.");
          sent = true;
          return meter(...args);
        };
      }
      const started = performance.now();
      const plan = direct ? { targets: [direct], transformedBody: body } : await pipeline.resolve(topology, getUpstream);
      const attempts: InspectorRecord["failoverAttempts"] = [];
      const { result, parts, target, visionStatus: deliveredVision } = await runProbe(
        topology, plan, challenge?.expected, attempts, undefined, visionOnly,
      ).catch(error => {
        if (error instanceof UpstreamImageRejection) res.setHeader("x-dispatch-vision-issue", "rejected");
        throw error;
      });
      const verified = target && verifiedImageUpstream(deliveredVision, target);
      const visionStatus = deliveredVision === "native_verified" && !verified ? "inconclusive" : deliveredVision;
      const totalMs = Math.round(performance.now() - started);
      const firstText = parts.find(part => !part.thought && typeof part.text === "string" && part.text.trim())?.text;
      const thoughtChars = parts.filter(p => p.thought && typeof p.text === "string").reduce((n, p) => n + (p.text?.length ?? 0), 0);
      const toolCallSupported = parts.some(part => Boolean(part.functionCall));
      const thinkingDetected = parts.some(part => part.thought === true);
      const cacheInjected = topology.audits.some(a => a.rule === "prompt_cache_injected");
      const cacheDowngraded = topology.audits.some(a => a.rule === "prompt_cache_downgraded");
      const supportsPromptCache = Boolean((result.usage?.cachedContentTokenCount ?? 0) > 0 || (cacheInjected && !cacheDowngraded));
      const respectsThinkingBudget = thinkingDetected ? thoughtChars <= 4500 : undefined;
      let persistedCapability;
      if (target) {
        persistedCapability = capabilities.recordProbe({
          imageOnly: visionOnly,
          upstreamId: target.upstream.id,
          model: target.model,
          verifiedImageUpstream: verified,
          supportsTools: toolCallSupported,
          supportsThinking: thinkingDetected,
          respectsThinkingBudget,
          supportsPromptCache,
          latencyMs: totalMs,
        });
      }
      // Only a newly configured primary with the automatic option selected can
      // enable itself. Manual tests, old slots, relays and changed drafts are untouched.
      let autoVision: "enabled" | "unchanged" | undefined;
      if (automatic && slot) {
        autoVision = "unchanged";
        if (verified && persistedCapability?.imageEvidence === "verified" && persistedCapability.supportsImages) {
          const current = store.getRoutes();
          const saved = current.slots.find(item => item.slotId === slot.slotId);
          if (saved && JSON.stringify(saved) === JSON.stringify(slot)) {
            saved.supportsImages = true;
            store.setRoutes(current);
            autoVision = "enabled";
          }
        }
      }
      return json(res, 200, {
        ok: true,
        autoVision,
        ...(isMultimodal && direct && { visionDirect: true }),
        ...(challenge && visionStatus === "inconclusive" && {
          visionIssue: visionIssue(parts, result.response as GenAIStreamFrame | undefined, challenge.expected),
        }),
        totalMs,
        attempts,
        capabilities: {
          visionAccepted: visionStatus === "native_verified",
          visionStatus,
          toolCallSupported,
          thinkingDetected,
          respectsThinkingBudget,
          supportsPromptCache,
        },
        persistedCapability,
        replyPreview: firstText?.trim().slice(0, 160).trimEnd() ?? "",
        usage: result.usage,
        billing,
        sanitizations: topology.audits,
      });
    }
    case "POST /admin/synergy/probe": {
      const probe = object(await readBody(req));
      const slotId = typeof probe.slotId === "string" ? parseModelEffort(probe.slotId).slotId : "";
      const slot = store.getRoutes().slots.find(candidate => candidate.slotId === slotId);
      if (!slot) throw new UpstreamError(404, "Unknown model slot");
      const live = probe.live !== false;
      const cases = [undefined, ...getAuxiliaryRoles(slot.synergy)];
      const results = await Promise.all(cases.map(async auxiliary => {
        const roleId = auxiliary?.id ?? "orchestrator";
        const metadata = {
          roleId,
          kind: auxiliary?.kind ?? "orchestrator",
          label: auxiliary?.label ?? auxiliary?.id ?? "Orchestrator",
          role: roleId, // Compatibility with existing Deck clients.
        };
        const challenge = live && auxiliary?.kind === "vision" ? visionChallenge() : undefined;
        const reasoning = auxiliary ? reasoningModel(auxiliary.target) : slot.supportsThinking || reasoningModel(slot.targets[0]);
        const body = challenge?.body ?? synergyProbeBody(reasoning, auxiliary);
        // Probe each auxiliary directly so another match or primary failover cannot mask a failure.
        const { topology, billing, verifiedImageUpstream } = probeContext(slotId, body, { outputLimit: slot.maxOutputTokens });
        const targets = auxiliary ? [auxiliary.target] : slot.targets;
        const plan: ResolvedExecutionPlan = {
          targets: targets.flatMap((target, index) => {
            const resolved = resolveRouteTarget(target, slotId, getUpstream);
            return resolved ? [{ ...resolved, backup: index > 0, billingRole: auxiliary ? "probe:" + roleId : (index ? "backup" : "primary") }] : [];
          }),
          transformedBody: body,
        };
        const chosen = plan.targets[0];
        if (!chosen) return { ...metadata, ok: false, visionStatus: "not_tested", latencyMs: 0, error: "No enabled upstream" };
        const describeTarget = ({ upstream, model }: typeof chosen) => ({
          upstreamId: upstream.id, upstreamName: upstream.name, model,
        });
        if (!live) {
          return { ...metadata, ...describeTarget(chosen), ok: true, visionStatus: "not_tested", latencyMs: 0 };
        }
        const started = performance.now();
        let attempted = chosen;
        try {
          const { parts, target, visionStatus: deliveredVision } = await runProbe(topology, plan, challenge?.expected, [], value => { attempted = value; });
          const latencyMs = Math.round(performance.now() - started);
          const verified = target && verifiedImageUpstream(deliveredVision, target);
          const visionStatus = deliveredVision === "native_verified" && !verified ? "inconclusive" : deliveredVision;
          if (verified && target) capabilities.recordProbe({
            upstreamId: verified.id, model: target.model, verifiedImageUpstream: verified,
            imageOnly: true,
            supportsTools: parts.some(part => Boolean(part.functionCall)),
            supportsThinking: parts.some(part => part.thought === true), latencyMs,
          });
          return { ...metadata, ...describeTarget(attempted), ok: !challenge || visionStatus === "native_verified", latencyMs, visionStatus, billing };
        } catch (error) {
          return {
            ...metadata, ...describeTarget(attempted), ok: false, latencyMs: Math.round(performance.now() - started),
            visionStatus: challenge ? "inconclusive" : "not_tested", billing,
            error: error instanceof UpstreamError ? error.message : "Probe failed",
          };
        }
      }));
      let visionEndToEnd;
      if (live && (slot.visionFallback || cases.some(role => role?.kind === "vision"))) {
        const challenge = visionChallenge();
        const { topology, billing, verifiedImageUpstream } = probeContext(slotId, challenge.body, { slot });
        try {
          const plan = await pipeline.resolve(topology, getUpstream);
          const { target, visionStatus: deliveredVision } = await runProbe(topology, plan, challenge.expected);
          const verified = target && verifiedImageUpstream(deliveredVision, target);
          const visionStatus = deliveredVision === "native_verified" && !verified ? "inconclusive" : deliveredVision;
          const fellBack = visionStatus === "native_verified" && !target?.billingRole?.startsWith("vision:");
          visionEndToEnd = {
            ok: !fellBack && (visionStatus === "native_verified" || visionStatus === "relayed_verified"),
            visionStatus: fellBack ? "inconclusive" : visionStatus,
            ...(fellBack && { error: "The primary or backup model answered instead of the configured vision role" }),
            billing,
          };
        } catch (error) {
          visionEndToEnd = {
            ok: false, visionStatus: "inconclusive", billing,
            error: error instanceof UpstreamError ? error.message : "Probe failed",
          };
        }
      }
      return json(res, 200, { ok: results.every(r => r.ok) && (visionEndToEnd?.ok ?? true), slotId, results, visionEndToEnd });
    }
    default: throw new UpstreamError(404, "Unknown admin endpoint");
  }
}
