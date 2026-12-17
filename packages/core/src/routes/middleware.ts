import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { UpstreamError } from "../adapters/index.js";
import { matchesToken } from "../config/access.js";
import { clientModels, permittedModel, type ClientKey, type ClientVerification } from "../config/client-keys.js";
import type { RequestContext, ServerContext } from "./context.js";
import { header } from "./http.js";

const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;
const CORS_ALLOW_HEADERS = ["content-type", "authorization", "x-admin-token", "x-dispatch-admin-token"];

export function authorized(req: IncomingMessage, expected: string): boolean {
  // The desktop renderer has an opaque origin; only its explicit header is
  // accepted there, never Authorization or a URL query token.
  const token = header(req, "origin") === "null"
    ? header(req, "x-dispatch-admin-token")
    : header(req, "x-admin-token") ??
      header(req, "x-dispatch-admin-token") ??
      /^Bearer\s+(.+)$/i.exec(header(req, "authorization") ?? "")?.[1];
  const actual = Buffer.from(token ?? "");
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function nullOriginAllowed(req: IncomingMessage): boolean {
  if (header(req, "x-dispatch-admin-token")) return true;
  if (req.method !== "OPTIONS") return false;
  const requested = (header(req, "access-control-request-headers") ?? "")
    .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  return requested.includes("x-dispatch-admin-token") &&
    requested.every(value => CORS_ALLOW_HEADERS.includes(value));
}

export function applyLocalCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = header(req, "origin");
  if (origin && (LOCAL_ORIGIN.test(origin) || (origin === "null" && nullOriginAllowed(req)))) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  }
  res.setHeader("access-control-expose-headers", "x-dispatch-antigravity-changed, x-dispatch-vision-issue");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("access-control-allow-headers", CORS_ALLOW_HEADERS.join(", "));
}

export function assertLocalRequest(req: IncomingMessage): void {
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? "") ||
      (req.headers.origin && req.headers.origin !== "null" && !LOCAL_ORIGIN.test(req.headers.origin))) {
    throw new UpstreamError(403, "Dispatch accepts local HTTP requests only");
  }
}

export function authorizeMcpRequest(req: IncomingMessage, mcpToken: string): void {
  if (req.headers.origin === "null" || !matchesToken(header(req, "authorization")?.replace(/^Bearer +/i, ""), mcpToken)) {
    throw new UpstreamError(401, "MCP authorization required");
  }
}

export function clientAccess(ctx: ServerContext, token?: string): ClientKey | undefined {
  if (matchesToken(token, ctx.clientToken)) return;
  const grant = ctx.clientKeys.authenticate(token);
  if (!grant) throw new UpstreamError(401, "Local model access key required");
  return grant;
}

export function verifyClientKey(ctx: ServerContext, token: unknown): ClientVerification {
  // The desktop renderer has an opaque origin. Use the same local checks as
  // /v1/models without relaxing its origin policy or manufacturing activity.
  if (typeof token !== "string") return { kind: "invalid" };
  try {
    const grant = clientAccess(ctx, token);
    return {
      kind: grant ? "scoped" : "shared", clientKeyId: grant?.id,
      models: clientModels(ctx.store.getRoutes().slots, grant).map(m => String(m.modelId)),
    };
  } catch (error) {
    if (error instanceof UpstreamError && error.statusCode === 401) return { kind: "invalid" };
    throw error;
  }
}

export function authenticateV1(request: RequestContext, url: URL, ctx: ServerContext): void {
  const { req } = request;
  const bridge = header(req, "x-agy-bridge-token");
  // Old one-shot and pool credentials must never be reinterpreted as ordinary
  // model requests, even alongside another valid local key.
  const credentials = ["authorization", "x-api-key", "x-goog-api-key"].flatMap(
    key => req.headersDistinct[key] ?? [],
  );
  if ([...credentials, ...url.searchParams.getAll("key")].some(value => /^(?:Bearer\s+)?(?:mrd|mdp)_/i.test(value))) {
    throw new UpstreamError(401, "Retired model access key");
  }
  const client = header(req, "x-api-key") ?? header(req, "x-goog-api-key") ??
    /^Bearer +(.+)$/i.exec(header(req, "authorization") ?? "")?.[1] ?? url.searchParams.get("key") ?? undefined;
  if (req.headers.origin === "null" || (bridge !== undefined &&
      (!matchesToken(bridge, ctx.bridgeToken) || !ctx.takeover.allowsBridge(bridge)))) {
    throw new UpstreamError(401, "Local model access key required");
  }
  if (bridge === undefined) request.grant = clientAccess(ctx, client);
  if (req.method === "POST" && (bridge !== undefined || request.grant)) {
    ctx.clientRequests.set(request.controller, request.grant?.id ?? "antigravity");
  }
  if (request.grant && Object.keys(req.headers).some(name => name.startsWith("x-upstream-"))) {
    throw new UpstreamError(403, "Client keys cannot override upstreams");
  }
}

export function checkClientModel(ctx: ServerContext, grant: ClientKey | undefined, model: string): string {
  if (!grant) return model;
  // Also recheck after reading the body in case the key was revoked mid-upload.
  if (!ctx.clientKeys.active(grant.id)) throw new UpstreamError(401, "Client key revoked");
  const allowed = permittedModel(ctx.store.getRoutes().slots, grant, model);
  if (!allowed) throw new UpstreamError(403, "Model not available to this client key");
  return allowed;
}
