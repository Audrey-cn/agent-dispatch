import type { IncomingMessage, ServerResponse } from "node:http";
import { UpstreamError } from "../adapters/index.js";
import { handleAdmin } from "./admin.js";
import type { RequestContext, ServerContext } from "./context.js";
import { handleDispatchTask } from "./dispatch.js";
import { streamErrorFrames } from "./gateway.js";
import { adminWrite, HOST, json } from "./http.js";
import { handleMcpRoute } from "./mcp.js";
import { applyLocalCors, assertLocalRequest, extractTaskKey } from "./middleware.js";
import { handleV1 } from "./v1.js";

export function createRequestHandler(ctx: ServerContext) {
  const { options } = ctx;
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    const blocksRestart = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    if (blocksRestart && ctx.state.restarting) {
      res.setHeader("Retry-After", "5");
      return json(res, 503, { error: { message: "Mirage is restarting" } });
    }
    ctx.active.add(controller);
    if (blocksRestart) {
      ctx.state.pendingWork++;
      options.onWorkChange?.(ctx.state.pendingWork);
    }
    req.once("close", () => { if (!req.complete) controller.abort(); });
    res.once("close", () => {
      ctx.active.delete(controller);
      ctx.clientRequests.delete(controller);
      if (blocksRestart) {
        ctx.state.pendingWork--;
        options.onWorkChange?.(ctx.state.pendingWork);
      }
      if (!res.writableFinished) controller.abort();
    });
    const request: RequestContext = { req, res, controller, signal, inference: false, activeModel: "" };
    try {
      assertLocalRequest(req);
      const taskKey = extractTaskKey(req);
      if (taskKey) {
        await handleDispatchTask(req, res, taskKey, signal, ctx);
        return;
      }
      applyLocalCors(req, res);
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      const parsedUrl = new URL(req.url ?? "/", "http://" + HOST);
      const path = parsedUrl.pathname;
      if (path.startsWith("/admin/")) {
        if (blocksRestart) return await adminWrite.run({ changed: false }, () => handleAdmin(req, res, parsedUrl, signal, ctx));
        return await handleAdmin(req, res, parsedUrl, signal, ctx);
      }
      if (req.method === "GET" && path === "/health") return json(res, 200, { status: "ok" });
      if (path === "/mcp" || path === "/mcp/") return await handleMcpRoute(req, res, signal, ctx);
      if (/^\/v1(?:beta)?\//.test(path) && await handleV1(req, res, parsedUrl, request, ctx)) return;
      throw new UpstreamError(404, "Unknown endpoint");
    } catch (error) {
      if (request.grant && request.inference) {
        ctx.clientKeys.note(request.grant.id, signal.aborted ? 499 : error instanceof UpstreamError ? error.statusCode : 400);
      }
      if (signal.aborted || res.destroyed || res.writableEnded) return;
      const upstream = error instanceof UpstreamError;
      const status = upstream ? (error.statusCode >= 400 ? error.statusCode : 502) : 400;
      const message = upstream ? error.message : "Invalid request or configuration";
      const reqPath = (req.url ?? "").split("?")[0] ?? "";
      const retryAfter = upstream ? error.retryAfterSeconds : undefined;
      if (retryAfter !== undefined && !res.headersSent) res.setHeader("Retry-After", retryAfter);
      if (res.headersSent) {
        res.end(streamErrorFrames(request.activeFormat ?? (reqPath.startsWith("/v1/messages") ? "anthropic"
          : reqPath === "/v1/responses" ? "openai-responses" : reqPath === "/v1/chat/completions" ? "openai" : undefined),
        status, message, request.activeModel, undefined, retryAfter).join(""));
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
  };
}
