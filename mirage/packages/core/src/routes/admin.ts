import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { UpstreamError } from "../adapters/index.js";
import { getMirageMcpStatus, resolveAntigravityMcpConfigPath } from "../capabilities/mcp-server.js";
import { runExternalSearchCascade } from "../capabilities/web-search.js";
import { object } from "../config/atomic.js";
import { exchange } from "../config/exchange.js";
import { desktopRunning, restartDesktop } from "../config/restart.js";
import { SyncConflict, SyncUnverified } from "../config/secure-sync.js";
import { TakeoverConflict } from "../config/takeover.js";
import { runGlobalDiagnostics } from "../inspector/diagnostics.js";
import type { StatsPeriod } from "../inspector/usage-stats.js";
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
  AuxiliaryRole, GenAIPart, GenAIRequestBody, GenAIStreamFrame, InspectorRecord,
  ResolvedExecutionPlan, TopologyContext,
} from "../types.js";
import type { ServerContext } from "./context.js";
import { HOST, json, readBody, sse } from "./http.js";
import { authorized, verifyClientKey } from "./middleware.js";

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

export async function handleAdmin(
  req: IncomingMessage, res: ServerResponse, url: URL, signal: AbortSignal, ctx: ServerContext,
): Promise<void> {
  const {
    options, store, clientKeys, clientToken, bridgeToken, versions, balances, history,
    circuitBreaker, keyPool, inspector, capabilities, errorLogs, sidecars, takeover,
    usageBudget, usageStats, pipeline,
  } = ctx;
  function routesView() {
    const routes = store.getRoutes();
    const revision = createHash("sha256").update(JSON.stringify(routes)).digest("hex");
    return { ...routes, revision };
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
      const mcpUrl = `http://${HOST}:${ctx.listeningPort()}/mcp`;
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
        return json(res, 200, { running, busy: ctx.state.pendingWork > 0 });
      }
      // The restart POST itself counts as one pending operation.
      if (ctx.state.pendingWork > 1) return json(res, 200, { restarted: false, busy: true, message: "Gateway busy" });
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
      const topology: TopologyContext = {
        requestId: randomUUID(), slotId, effort, body, signal, isStream: false, audits: [],
        slot: routes.slots.find(slot => slot.slotId === slotId),
      };
      const upstream = typeof probe.upstreamId === "string" ? store.getUpstream(probe.upstreamId) : undefined;
      if (probe.upstreamId !== undefined && !upstream?.enabled) throw new UpstreamError(404, "No enabled probe upstream");
      const plan = upstream
        ? { targets: [{ upstream, model: parseModelEffort(typeof probe.model === "string" ? probe.model : upstream.defaultModel || slotId).slotId }], transformedBody: body }
        : await pipeline.resolve(topology, id => store.getUpstream(id));
      const started = performance.now();
      const attempts: InspectorRecord["failoverAttempts"] = [];
      let attemptedTarget = plan.targets[0];
      const result = await executeWithFailover(topology, plan, {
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
      const cacheInjected = topology.audits.some(a => a.rule === "prompt_cache_injected");
      const cacheDowngraded = topology.audits.some(a => a.rule === "prompt_cache_downgraded");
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
        sanitizations: topology.audits,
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
        const topology: TopologyContext = { requestId: randomUUID(), slotId, body, signal, isStream: false, audits: [] };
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
          await executeWithFailover(topology, plan, {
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
