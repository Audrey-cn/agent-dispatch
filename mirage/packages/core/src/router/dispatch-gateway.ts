import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { executeAdapter, UpstreamError } from "../adapters/index.js";
import { genAIFrameToAnthropicMessage, genAIFrameToOpenAIChat } from "../adapters/inbound.js";
import type { AdapterReceipt } from "../adapters/shared.js";
import { readHeadlessAccess } from "../config/headless-access.js";
import { readPersonalBinding } from "../config/dispatch-personal.js";
import { object } from "../config/atomic.js";
import type { DispatchRoute } from "../config/dispatch-api.js";
import { BudgetDeclined, type UsageBudgetStore } from "../inspector/usage-budget.js";
import type { UsageCall } from "../inspector/usage-budget-types.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import type { GenAIStreamFrame, InspectorRecord, ModelSlot, UpstreamProfile } from "../types.js";
import type { UpstreamCircuitBreaker } from "./circuit-breaker.js";
import { keysOfUpstream, type UpstreamKeyPool } from "./key-pool.js";
import type { BridgeStore } from "./store.js";
import { isRetryableStatus, resolveRouteTarget } from "./topology.js";

const PATH = "/v1/chat/completions";
const TTL = 120_000;
const MAX_OUTPUT = 1024;

interface Selection {
  route: DispatchRoute;
  slot: ModelSlot;
  upstream: UpstreamProfile;
}

interface Lease {
  routeId: string;
  claude: boolean;
  expires: number;
  used: boolean;
  signal: AbortSignal;
  close(): void;
}

function measured(receipt: AdapterReceipt) {
  return [receipt.input, receipt.output, receipt.cacheRead ?? 0, receipt.cacheCreation ?? 0]
    .every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
}

function authorized(req: IncomingMessage, claude: boolean) {
  if (req.method !== "POST" || req.headers.origin !== undefined) return false;
  const extra = Object.keys(req.headers).filter(h => h.startsWith("x-"));
  return claude
    ? req.url === "/v1/messages" && !req.headersDistinct.authorization &&
      req.headersDistinct["x-api-key"]?.length === 1 && extra.length === 1 &&
      req.headers["anthropic-version"] === "2023-06-01"
    : req.url === PATH && req.headersDistinct.authorization?.length === 1 && !extra.length;
}

function containsCredential(upstream: UpstreamProfile, text: string): boolean {
  const secrets = [upstream.apiKey, ...Object.values(upstream.customHeaders ?? {}).map(v => v.replace(/^Bearer +/i, "")),
    ...new URL(upstream.baseUrl).searchParams.values()];
  return secrets.some(value => value && text.includes(value) &&
    (value.length >= 6 || text === value || text.split(/[^\w-]+/).includes(value)));
}

// Only the worker's single text turn is supported. Do not forward arbitrary OpenAI extensions.
function turn(raw: unknown, selection: Selection) {
  const { slot, upstream, route } = selection;
  const input = object(raw);
  const max = input.max_tokens === undefined ? MAX_OUTPUT : input.max_tokens;
  if (input.model !== route.model || (input.stream !== undefined && input.stream !== false) ||
      typeof max !== "number" || !Number.isSafeInteger(max) || max <= 0 || max > MAX_OUTPUT ||
      Object.keys(input).some(field => !["model", "stream", "max_tokens", "messages"].includes(field)) ||
      !Array.isArray(input.messages) || input.messages.length !== 1) {
    throw new UpstreamError(400, "Invalid Dispatch request");
  }
  const message = object(input.messages[0]);
  if (Object.keys(message).length !== 2 || message.role !== "user" ||
      typeof message.content !== "string" || !message.content.trim()) {
    throw new UpstreamError(400, "Expected a single user message");
  }
  const limit = Math.min(max, slot.maxOutputTokens, slot.targets[0]?.maxOutputTokensCap ?? max,
    upstream.sanitizer.maxOutputTokensCap ?? max);
  return { text: message.content, limit };
}

export function createDispatchGateway(deps: {
  store: BridgeStore;
  usageBudget: UsageBudgetStore;
  keyPool: UpstreamKeyPool;
  circuitBreaker: UpstreamCircuitBreaker;
  record(record: InspectorRecord): void;
}) {
  const { store, usageBudget, keyPool, circuitBreaker } = deps;
  const salt = randomBytes(32);
  const leases = new Map<string, Lease>();

  function selections(): Selection[] {
    const providers = new Map(store.getUpstreams().upstreams.map(u => [u.id, u]));
    return store.getRoutes().slots.flatMap(slot => {
      const primary = slot.targets[0];
      if (!primary || slot.kind === "orchestrator" || slot.synergy?.enabled || parseModelEffort(slot.slotId).effort ||
          (slot.topologyId && slot.topologyId !== "direct")) return [];
      const target = resolveRouteTarget(primary, slot.slotId, id => providers.get(id));
      if (!target) return [];
      const { upstream, model } = target;
      const keys = keysOfUpstream(upstream);
      if (upstream.repair || keys.length > 1 || (!keys.length && !upstream.allowUnauthenticated) ||
          !/^[!-~]{1,256}$/.test(model) || parseModelEffort(model).effort ||
          [slot.slotId, slot.displayName ?? "", upstream.name, model].some(value => containsCredential(upstream, value))) return [];
      // Include the *actual* account (even for providers sharing a URL), headers, caps and model.
      // A public digest would permit offline guessing of credentials. This salt never leaves memory.
      const id = createHmac("sha256", salt).update(JSON.stringify([slot, upstream, model])).digest("hex");
      const route = { id, slot: slot.slotId, displayName:slot.displayName, provider: upstream.name, model };
      return [{ route, slot, upstream: { ...upstream, apiKey: keys[0] ?? "", continuationMode: "off" as const } }];
    });
  }

  function current(routeId: string) {
    const selected = selections().find(s => s.route.id === routeId);
    if (!selected) throw new UpstreamError(409, "Dispatch route changed");
    return selected;
  }

  // Historical quality follows a configured slot/provider/model across restarts and key rotation.
  // It must not grant access or include an account secret, endpoint, or a mutable display name.
  function routeKey(routeId: string) {
    const { route, upstream } = current(routeId);
    return createHash("sha256").update(JSON.stringify([route.slot, upstream.id, route.model])).digest("hex");
  }

  // Durable scope includes the actual account and target. The HMAC key never enters the manifest.
  function personalKey(routeId: string, token: string) {
    const { slot, upstream, route } = current(routeId);
    return createHmac("sha256", token).update(JSON.stringify([slot, upstream, route.model])).digest("hex");
  }

  function personalRoute(token: string, port: number) {
    try {
      const binding = readPersonalBinding(store.dataDir, token);
      if (binding && binding.endpoint === "http://127.0.0.1:" + port + PATH) {
        const access = readHeadlessAccess(store.dataDir);
        if (access.enabled && access.api) {
          const found = routes().find(route => !route.blocked && route.model === binding.model &&
            personalKey(route.id, token) === binding.routeKey);
          if (found) return found.id;
        }
      }
    } catch { /* A missing, invalid or changed grant must not fall through to ordinary routing. */ }
    throw new UpstreamError(403, "Personal project unavailable");
  }

  function routes(): DispatchRoute[] {
    return selections().map(({ route, upstream }) => {
      const poolId = createHmac("sha256", salt).update(upstream.id).digest("hex");
      const terms = usageBudget.dispatchTerms(route.slot, upstream.id, route.model);
      if (!circuitBreaker.canTry(upstream.id) || keyPool.remainingMs(upstream, route.model, upstream.apiKey) > 0) {
        terms.blocked = "unavailable";
      }
      return { ...route, poolId, ...terms };
    });
  }

  function open(routeId: string, port: number, executor?: "claude") {
    if (executor !== undefined && executor !== "claude") throw new Error("Invalid executor");
    const { route } = current(routeId);
    const key = "mrd_" + randomBytes(32).toString("base64url");
    const controller = new AbortController();
    const close = () => {
      clearTimeout(timer);
      leases.delete(key);
      controller.abort();
    };
    const timer = setTimeout(close, TTL).unref();
    leases.set(key, { routeId, claude: executor === "claude", expires: Date.now() + TTL, used: false, signal: controller.signal, close });
    return { endpoint: "http://127.0.0.1:" + port + PATH, key, model: route.model, close };
  }

  async function run(selection: Selection, raw: unknown, key: string, client: AbortSignal, claude: boolean) {
    const { text, limit } = turn(raw, selection);
    if (text.includes(key)) throw new UpstreamError(400, "Invalid Dispatch request");
    const { upstream, slot, route: { model } } = selection;
    // A replacement account may reuse the same provider ID while this POST is in flight.
    const stillCurrent = () => selections().some(s => s.route.id === selection.route.id);
    if (!circuitBreaker.canTry(upstream.id)) throw new UpstreamError(503, "Dispatch provider unavailable");
    const cooldown = keyPool.remainingMs(upstream, model, upstream.apiKey);
    if (cooldown > 0) throw new UpstreamError(429, "Dispatch provider rate limited", cooldown);

    const start = performance.now();
    const billing: UsageCall[] = [];
    const meter = usageBudget.meter(slot.slotId, limit, billing);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new UpstreamError(504)), upstream.ttfbTimeoutMs ?? 30_000);
    const signal = AbortSignal.any([client, controller.signal]);
    let attempted = false;
    let diagnostic: string | undefined;
    let statusCode = 502;
    let responseState: InspectorRecord["responseState"];
    let receipt: AdapterReceipt = {};
    try {
      const result = await executeAdapter({
        upstream, model, keyIndex: 0, billingRole: "primary", backup: false,
        body: { contents: [{ role: "user", parts: [{ text }] }], generationConfig: { maxOutputTokens: limit } },
        // Leave room for visible text within the fixed one-turn cap. The adapter
        // emits only the disable-thinking dialect a supported provider understands.
        options: { maxOutputTokensCap: limit, disableThinking: upstream.protocol === "openai" }, extra: { used: true },
        signal, isStream: false, audits: [], onFirstChunk() {}, async writeSse() { throw new Error("Unexpected stream"); },
        onReceipt(value) { receipt = value; },
        // Every wire POST, including adapter compatibility retries, must pass this gate.
        meter(target, body, outputLimit) {
          signal.throwIfAborted();
          if (attempted) throw new UpstreamError(billing[0]?.statusCode ?? 502);
          if (!outputLimit || outputLimit > limit) throw new UpstreamError(502);
          attempted = true;
          const settle = meter(target, body, outputLimit);
          return (status, usage) => settle(status, claude && !measured(receipt) ? undefined : usage);
        },
      });
      signal.throwIfAborted();
      const candidate = (result.response as GenAIStreamFrame | undefined)?.candidates?.[0];
      const content = candidate?.content?.parts.filter(p => !p.thought && typeof p.text === "string")
        .map(p => p.text).join("") ?? "";
      const truncated = candidate?.finishReason === "MAX_TOKENS";
      if (truncated) diagnostic = "Dispatch output limit reached";
      else if (!content.trim()) diagnostic = "Dispatch received no visible text";
      if ((!content.trim() && !truncated) || content.includes(key) || containsCredential(upstream, content)) {
        throw new UpstreamError(502);
      }
      const usage = billing[0]?.usage;
      if (claude && (receipt.model !== model || !usage || candidate?.finishReason !== "STOP" ||
          candidate.content?.parts.some(part => part.functionCall))) {
        diagnostic ??= "Dispatch could not verify the managed model response";
        throw new UpstreamError(502, "Unverified model response");
      }
      const frame: GenAIStreamFrame = {
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: content }] }, finishReason: candidate?.finishReason }],
        usageMetadata: usage,
      };
      if (stillCurrent()) {
        keyPool.recordSuccess(upstream.id, 0);
        circuitBreaker.recordSuccess(upstream.id);
      }
      statusCode = 200;
      // The worker receives only validated text. A truncated reply isn't a complete answer.
      responseState = candidate?.finishReason === "STOP" ? "answer" : "incomplete";
      if (!claude) return genAIFrameToOpenAIChat(frame, model);
      const message = genAIFrameToAnthropicMessage(frame, model);
      // The shared meter includes both cache reads and writes in promptTokenCount.
      const creation = receipt.cacheCreation ?? 0;
      return { ...message, usage: {
        ...message.usage, input_tokens: message.usage.input_tokens - creation,
        cache_creation_input_tokens: creation, cache_read_input_tokens: receipt.cacheRead ?? 0,
      } };
    } catch (error) {
      statusCode = client.aborted ? 499 : controller.signal.aborted ? 504 :
        error instanceof UpstreamError && error.statusCode >= 400 ? error.statusCode : 502;
      if (error instanceof BudgetDeclined) throw error;
      if (!stillCurrent()) throw new UpstreamError(statusCode, "Dispatch request failed");
      if (statusCode === 429 && error instanceof UpstreamError) {
        keyPool.recordRateLimit(upstream, model, upstream.apiKey, error.cooldownMs);
      } else if ([401, 402, 403].includes(statusCode)) {
        keyPool.recordHardFailure(upstream.id, 0, upstream.apiKey, statusCode);
      } else if (isRetryableStatus(statusCode) && !(claude && billing[0]?.statusCode === 200)) {
        // A provider can answer ordinary calls even when it cannot verify a Claude receipt.
        circuitBreaker.recordFailure(upstream.id);
      }
      // Never pass through an upstream error body, headers, or echoed credentials.
      throw new UpstreamError(statusCode, "Dispatch request failed");
    } finally {
      clearTimeout(timeout);
      deps.record({
        source: "dispatch", responseState, ...(diagnostic && {errorMessage: diagnostic}),
        id: randomUUID(), timestamp: new Date().toISOString(), slotId: slot.slotId,
        upstreamId: upstream.id, upstreamName: upstream.name, protocol: upstream.protocol, targetModel: model,
        isStream: false, statusCode, totalMs: performance.now() - start, hasImages: false, imageCount: 0, toolCount: 0,
        usage: billing[0]?.usage, billing, sanitizations: [], failoverAttempts: [],
      });
    }
  }

  async function handle(req: IncomingMessage, key: string, client: AbortSignal, read: () => Promise<unknown>, port?: number) {
    if (key.startsWith("mdp_") && port) {
      if (!authorized(req, false)) throw new UpstreamError(403, "Invalid project request");
      const routeId = personalRoute(key, port);
      const raw = await read();
      // Never switch accounts, even if the config changes while reading a request.
      if (personalRoute(key, port) !== routeId) throw new UpstreamError(409, "Dispatch route changed");
      return run(current(routeId), raw, key, client, false);
    }
    const lease = leases.get(key);
    if (!lease || lease.used || Date.now() >= lease.expires) throw new UpstreamError(401, "Invalid Dispatch grant");
    lease.used = true; // Claim before the first await, including body upload.
    const abortUpload = () => { if (!req.complete) req.destroy(); };
    lease.signal.addEventListener("abort", abortUpload);
    try {
      if (!authorized(req, lease.claude)) {
        throw new UpstreamError(403, "Dispatch grant cannot access this endpoint");
      }
      const raw = await read();
      const signal = AbortSignal.any([client, lease.signal]);
      if (signal.aborted || Date.now() >= lease.expires) throw new UpstreamError(401, "Invalid Dispatch grant");
      return await run(current(lease.routeId), raw, key, signal, lease.claude);
    } finally {
      lease.signal.removeEventListener("abort", abortUpload);
      lease.close();
    }
  }

  return {
    routes, routeKey, personalKey, open, handle,
    clear() { for (const lease of leases.values()) lease.close(); },
  };
}
