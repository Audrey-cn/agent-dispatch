import type { IncomingMessage, ServerResponse } from "node:http";
import { estimateGenAITokens, UpstreamError } from "../adapters/index.js";
import { anthropicToGenAI, openaiResponsesToGenAI, openaiToGenAI } from "../adapters/inbound.js";
import { clientModels, permittedModel } from "../config/client-keys.js";
import { getAuxiliaryRoles, resolveRouteTarget } from "../router/topology.js";
import type { GenAIRequestBody, ModelSlot, RouteTarget } from "../types.js";
import type { InboundFormat, RequestContext, ServerContext } from "./context.js";
import { withVisionDefault } from "../router/effective-slot.js";
import { runModel } from "./gateway.js";
import { genaiBody, header, json, readBody } from "./http.js";
import { authenticateV1, checkClientModel } from "./middleware.js";

// Local aliases have no provider publication date. Use the Unix epoch
// consistently with the OpenAI-compatible list's created: 0.
function anthropicModel(entry: Record<string, unknown>) {
  return { id:entry.modelId, type:"model", display_name:entry.displayName || entry.modelId,
    created_at:"1970-01-01T00:00:00Z", max_input_tokens:entry.maxTokens, max_tokens:entry.maxOutputTokens };
}

// Reflect the effective slot route without writing composite capability to the primary model.
function catalogSlot(ctx: ServerContext, slot: ModelSlot): ModelSlot {
  const accepts = (target?: RouteTarget) => {
    if (!target) return false;
    const resolved = resolveRouteTarget(target, slot.slotId, id => ctx.store.getUpstream(id));
    return !!resolved && !resolved.upstream.sanitizer.downgradeImagesToText &&
      ctx.capabilities.imageCapability(resolved.upstream, resolved.model) !== false;
  };
  const role = slot.synergy?.enabled ? getAuxiliaryRoles(slot.synergy).find(r => r.kind === "vision") : undefined;
  const vision = slot.visionFallback ?? role?.target;
  const needsText = slot.visionFallback || role?.visionMode === "relay";
  const ready = !needsText || slot.targets.some(t => ctx.store.getUpstream(t.upstreamId)?.enabled);
  const supportsImages = vision ? ready && accepts(vision) : slot.supportsImages && accepts(slot.targets[0]);
  return { ...slot, supportsImages, visionFallback: undefined, synergy: undefined };
}

export async function handleV1(
  req: IncomingMessage, res: ServerResponse, url: URL, request: RequestContext, ctx: ServerContext,
): Promise<boolean> {
  const { signal } = request;
  const path = url.pathname;
  authenticateV1(request, url, ctx);
  const grant = request.grant;
  if (req.method === "GET" && path === "/v1/codex/models") {
    const routes = ctx.store.getRoutes();
    const expanded = clientModels(routes.slots.map(slot =>
      catalogSlot(ctx, withVisionDefault(slot, routes, id => ctx.store.getUpstream(id), ctx.capabilities))), grant);
    const preferred = url.searchParams.get("default");
    if (grant) ctx.clientKeys.note(grant.id);
    const models = expanded.map((entry, index) => ({
      slug: entry.modelId, display_name: entry.displayName || entry.modelId,
      priority: entry.modelId === preferred ? 0 : index + 1,
      visibility: "list", supported_in_api: true,
      context_window: entry.maxTokens, input_modalities: entry.supportsImages ? ["text","image"] : ["text"],
      // Each public effort ID is selectable. Do not promise a second effort control.
      supported_reasoning_levels: [], support_verbosity: false, experimental_supported_tools: [],
      base_instructions: "", shell_type: "shell_command", truncation_policy: {mode:"tokens",limit:10000},
    }));
    json(res, 200, {models});
    return true;
  }
  if (req.method === "GET" && (path === "/v1beta/models" || path === "/v1/models")) {
    const expanded = clientModels(ctx.store.getRoutes().slots, grant);
    if (grant) ctx.clientKeys.note(grant.id);
    if (path === "/v1beta/models") {
      const models = expanded.map(entry => ({
        name: "models/" + entry.modelId, displayName: entry.displayName,
        inputTokenLimit: entry.maxTokens, outputTokenLimit: entry.maxOutputTokens,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
      }));
      json(res, 200, { models });
      return true;
    }
    if (header(req, "anthropic-version")) {
      const data = expanded.map(anthropicModel);
      json(res, 200, { data, has_more:false, first_id:data[0]?.id ?? null, last_id:data.at(-1)?.id ?? null });
      return true;
    }
    const data = expanded.map(entry => ({
      id: entry.modelId, object: "model", created: 0, owned_by: "dispatch",
    }));
    json(res, 200, { object: "list", data });
    return true;
  }
  const singleModelMatch = /^\/v1(?:beta)?\/models\/(.+)$/.exec(path);
  if (singleModelMatch && req.method === "GET") {
    const requested = decodeURIComponent(singleModelMatch[1]!);
    const slots = ctx.store.getRoutes().slots;
    const expanded = clientModels(slots, grant);
    const id = grant ? permittedModel(slots, grant, requested) : requested;
    const found = expanded.find(e => e.modelId === id);
    if (grant && !found) throw new UpstreamError(404, "Model not available");
    if (!found) throw new UpstreamError(404, "No model configured");
    if (grant) ctx.clientKeys.note(grant.id);
    if (path.startsWith("/v1beta/")) {
      json(res, 200, {
        name: "models/" + found.modelId, displayName: found.displayName,
        inputTokenLimit: found.maxTokens, outputTokenLimit: found.maxOutputTokens,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
      });
      return true;
    }
    if (header(req, "anthropic-version")) {
      json(res, 200, anthropicModel(found));
      return true;
    }
    json(res, 200, { id: found.modelId, object: "model", created: 0, owned_by: "dispatch" });
    return true;
  }
  const checkModel = (model: string) => checkClientModel(ctx, grant, model);
  const dispatch = async (model: string, operation: string, body: GenAIRequestBody, format: InboundFormat) => {
    request.inference = operation !== "countTokens";
    request.activeFormat = format;
    request.activeModel = model;
    const allowed = checkModel(model);
    await runModel(ctx, req, res, signal, grant?.claudeDesktop ? allowed : model, operation, body, format, grant);
    if (grant && !signal.aborted) ctx.clientKeys.note(grant.id, request.inference ? res.statusCode : undefined, allowed);
  };
  if (req.method === "POST" && path === "/v1/chat/completions") {
    const { model, isStream, body } = openaiToGenAI(await readBody(req));
    await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "openai");
    return true;
  }
  if (req.method === "POST" && path === "/v1/responses") {
    const { model, isStream, body } = openaiResponsesToGenAI(await readBody(req));
    await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "openai-responses");
    return true;
  }
  if (req.method === "POST" && path === "/v1/responses/input_tokens") {
    // The client may preflight here even when it uses Chat for generation.
    // This is a local estimate, never an inference or a verification event.
    const { model, body } = openaiResponsesToGenAI(await readBody(req));
    checkModel(model);
    if (grant) ctx.clientKeys.note(grant.id);
    json(res, 200, { object: "response.input_tokens", input_tokens: estimateGenAITokens(body) });
    return true;
  }
  if (req.method === "POST" && path === "/v1/messages/count_tokens") {
    const { model, body } = anthropicToGenAI(await readBody(req));
    checkModel(model);
    if (grant) ctx.clientKeys.note(grant.id);
    json(res, 200, { input_tokens: estimateGenAITokens(body) });
    return true;
  }
  if (req.method === "POST" && path === "/v1/messages") {
    const { model, isStream, body } = anthropicToGenAI(await readBody(req));
    await dispatch(model, isStream ? "streamGenerateContent" : "generateContent", body, "anthropic");
    return true;
  }
  const match = /^\/v1(?:beta)?\/models\/(.+):(streamGenerateContent|generateContent|countTokens)$/.exec(path);
  if (match && req.method === "POST") {
    const body = genaiBody(await readBody(req));
    await dispatch(decodeURIComponent(match[1]!), match[2]!, body, "genai");
    return true;
  }
  return false;
}
