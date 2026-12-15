import { continueOnce } from "./continuation.js";
import { BudgetDeclined } from "../inspector/usage-budget.js";
import { createHash } from "node:crypto";
import { executeAdapter, UpstreamError, type AdapterContext, type AdapterResult } from "../adapters/index.js";
import {
  extractThoughtOnlyOverflow,
  parseModelEffort,
  resolveTaskGuard,
  usesResponsiveGuard,
  resolveThinkingEffort,
  ThinkingRunawayGuard,
} from "../sanitizer/index.js";
import type {
  AuxiliaryRole, GenAIContent, GenAIPart, GenAIRequestBody, GenAIStreamFrame, InspectorRecord,
  ResolvedExecutionPlan, RouteTarget, SanitizerAuditEvent, TopologyContext, TopologyPipeline, UpstreamProfile,
} from "../types.js";
import type { UpstreamCircuitBreaker } from "./circuit-breaker.js";
import type { UpstreamKeyPool } from "./key-pool.js";

import { getAuxiliaryRoles } from "./group-context.js";
export { getAuxiliaryRoles } from "./group-context.js";

const FRONTEND_KEYWORDS = /\b(?:tsx|jsx|css|tailwind|html|svg|ui|ux)\b|界面|样式|布局|动画|前端|按钮|弹窗|组件|配色|主题/i;

export function auxiliaryKeywords(role: AuxiliaryRole): string[] {
  return role.matchKeywords?.flatMap(value => value.split(",").map(keyword => keyword.trim()).filter(Boolean)) ?? [];
}

function hasImage(part: GenAIPart): boolean {
  return part.inlineData?.mimeType.toLowerCase().startsWith("image/") === true ||
    part.functionResponse?.parts?.some(hasImage) === true;
}

function collectImages(part: GenAIPart, out: GenAIPart[]): void {
  if (part.inlineData?.mimeType.toLowerCase().startsWith("image/")) {
    out.push({ inlineData: part.inlineData });
  }
  if (part.functionResponse?.parts) {
    for (const child of part.functionResponse.parts) collectImages(child, out);
  }
}

export function pruneHistoryImages(
  body: GenAIRequestBody,
  maxImages: number,
  audits: TopologyContext["audits"],
): GenAIRequestBody {
  if (maxImages <= 0 || !body.contents?.length) return body;
  const all: GenAIPart[] = [];
  for (const turn of body.contents) {
    for (const part of turn.parts) collectImages(part, all);
  }
  if (all.length <= maxImages) return body;
  const toPrune = all.length - maxImages;
  let seen = 0;
  function mapPart(part: GenAIPart): GenAIPart {
    if (part.inlineData?.mimeType.toLowerCase().startsWith("image/")) {
      seen++;
      if (seen <= toPrune) {
        return { text: `[Earlier image #${seen} omitted by Mirage to save context]` };
      }
      return part;
    }
    if (part.functionResponse?.parts?.some(hasImage)) {
      return {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          parts: part.functionResponse.parts.map(mapPart),
        },
      };
    }
    return part;
  }
  audits.push({
    rule: "history_images_pruned",
    detail: `Pruned ${toPrune} earlier image(s) while keeping latest ${maxImages} intact`,
    count: toPrune,
  });
  return {
    ...body,
    contents: body.contents.map(turn => ({ ...turn, parts: turn.parts.map(mapPart) })),
  };
}

/**
 * Folds oversized historical tool outputs (older than the last 2 turns) while keeping
 * head (3000 chars) + tail (3000 chars) intact so long agent runs don't hit 64K/128K context overflow.
 */
export function foldHistoricalToolOutputs(
  body: GenAIRequestBody,
  maxToolChars: number,
  audits: SanitizerAuditEvent[],
): GenAIRequestBody {
  if (maxToolChars <= 0 || !body.contents || body.contents.length <= 2) return body;
  const keepEdge = Math.min(3000, Math.floor(maxToolChars / 3));
  const cutoff = body.contents.length - 2;
  let foldedCount = 0;
  let savedChars = 0;

  const nextContents = body.contents.map((turn, idx) => {
    if (idx >= cutoff) return turn;
    let changed = false;
    const nextParts = turn.parts.map(part => {
      if (!part.functionResponse) return part;
      const raw = typeof part.functionResponse.response === "string"
        ? part.functionResponse.response
        : JSON.stringify(part.functionResponse.response ?? null);
      if (raw.length <= maxToolChars) return part;
      const omitted = raw.length - keepEdge * 2;
      if (omitted <= 0) return part;
      const folded = `${raw.slice(0, keepEdge)}\n\n[... Mirage folded ${omitted} chars of earlier "${part.functionResponse.name}" tool output to prevent context overflow ...]\n\n${raw.slice(-keepEdge)}`;
      foldedCount++;
      savedChars += omitted;
      changed = true;
      return {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          response: typeof part.functionResponse.response === "string" ? folded : { output: folded },
        },
      };
    });
    return changed ? { ...turn, parts: nextParts } : turn;
  });

  if (foldedCount === 0) return body;
  audits.push({
    rule: "history_tool_output_folded",
    detail: `Folded ${foldedCount} oversized historical tool output(s), saving ~${savedChars} chars`,
    count: foldedCount,
  });
  return { ...body, contents: nextContents };
}

/**
 * Second-stage emergency compaction triggered when an upstream returns HTTP 400/413 context overflow:
 * 1) Strips historical assistant `thought` parts (older than the latest turn)
 * 2) Aggressively folds historical tool outputs (> 2,000 chars -> 1,000 head + 1,000 tail)
 * 3) Prunes historical images down to at most 1 latest image
 */
export function emergencyCompactForOverflow(
  body: GenAIRequestBody,
  audits: SanitizerAuditEvent[],
): { body: GenAIRequestBody; compacted: boolean } {
  if (!body.contents?.length) return { body, compacted: false };
  const lastIdx = body.contents.length - 1;
  let strippedThoughts = 0;
  let foldedTools = 0;
  let savedChars = 0;

  const afterThoughtAndTools: GenAIContent[] = body.contents.map((turn, idx) => {
    if (idx === lastIdx) return turn;
    let changed = false;
    const nextParts: GenAIPart[] = [];
    for (const part of turn.parts) {
      if (part.thought) {
        strippedThoughts++;
        savedChars += (part.text ?? "").length;
        changed = true;
        continue;
      }
      if (part.functionResponse) {
        const raw = typeof part.functionResponse.response === "string"
          ? part.functionResponse.response
          : JSON.stringify(part.functionResponse.response ?? null);
        if (raw.length > 2000) {
          const keepEdge = 1000;
          const omitted = raw.length - keepEdge * 2;
          const folded = `${raw.slice(0, keepEdge)}\n\n[... Mirage emergency-compacted ${omitted} chars of "${part.functionResponse.name}" after context overflow ...]\n\n${raw.slice(-keepEdge)}`;
          foldedTools++;
          savedChars += omitted;
          changed = true;
          nextParts.push({
            ...part,
            functionResponse: {
              ...part.functionResponse,
              response: typeof part.functionResponse.response === "string" ? folded : { output: folded },
            },
          });
          continue;
        }
      }
      nextParts.push(part);
    }
    if (changed && nextParts.length === 0) {
      nextParts.push({ text: "[Earlier reasoning compacted by Mirage]" });
    }
    return changed ? { ...turn, parts: nextParts } : turn;
  });

  const imgAudits: SanitizerAuditEvent[] = [];
  const afterImages = pruneHistoryImages({ ...body, contents: afterThoughtAndTools }, 1, imgAudits);
  const prunedImgCount = imgAudits.reduce((sum, a) => sum + (a.count ?? 1), 0);

  const compacted = strippedThoughts > 0 || foldedTools > 0 || prunedImgCount > 0;
  if (!compacted) return { body, compacted: false };

  audits.push({
    rule: "context_overflow_compacted",
    detail: `Emergency compacted context on overflow (stripped ${strippedThoughts} thought(s), folded ${foldedTools} tool output(s), pruned ${prunedImgCount} image(s), saved ~${savedChars} chars)`,
    count: strippedThoughts + foldedTools + prunedImgCount,
  });
  return { body: afterImages, compacted: true };
}

const VISION_RELAY_CACHE = new Map<string, string>();
const MAX_VISION_CACHE_ENTRIES = 64;

function stripImagesWithRelay(turns: GenAIContent[], relayText: string): GenAIContent[] {
  let imageIdx = 0;
  function mapPart(part: GenAIPart): GenAIPart {
    if (part.inlineData?.mimeType.toLowerCase().startsWith("image/")) {
      imageIdx++;
      return { text: `[Image #${imageIdx} — described in Mirage Vision Relay below]` };
    }
    if (part.functionResponse?.parts?.some(hasImage)) {
      return {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          parts: part.functionResponse.parts.map(mapPart),
        },
      };
    }
    return part;
  }
  const stripped = turns.map(turn => ({ ...turn, parts: turn.parts.map(mapPart) }));
  // Inject relayText directly as a top-level text part in the latest user turn (NEVER buried inside functionResponse.parts)
  for (let i = stripped.length - 1; i >= 0; i--) {
    const turn = stripped[i];
    if (turn && (!turn.role || turn.role === "user")) {
      stripped[i] = { ...turn, parts: [{ text: relayText }, ...turn.parts] };
      return stripped;
    }
  }
  return [...stripped, { role: "user", parts: [{ text: relayText }] }];
}

async function runVisionRelay(
  ctx: TopologyContext,
  auxiliary: Target,
  visionScope: "latest" | "any",
  focusText: string,
): Promise<GenAIRequestBody | undefined> {
  const turns = ctx.body.contents ?? [];
  const sourceTurns = visionScope === "any" ? turns : turns.slice(-1);
  const images: GenAIPart[] = [];
  for (const turn of sourceTurns) {
    for (const part of turn.parts) collectImages(part, images);
  }
  if (!images.length) return undefined;

  const hasher = createHash("sha256");
  hasher.update(`${auxiliary.upstream.id}:${auxiliary.model}:`);
  for (const img of images) {
    hasher.update(img.inlineData?.data ?? "");
    hasher.update("|");
  }
  const cacheKey = hasher.digest("hex");
  const cached = VISION_RELAY_CACHE.get(cacheKey);
  if (cached) {
    const header = `[Mirage Vision Relay · ${auxiliary.model} · ${images.length} image(s) · cached]\n${cached}`;
    ctx.audits.push({
      rule: "vision_relayed",
      detail: `Relayed ${images.length} image(s) via ${auxiliary.model} (cache hit, 0ms)`,
      count: images.length,
    });
    return {
      ...ctx.body,
      contents: stripImagesWithRelay(turns, header),
    };
  }

  const relayBody: GenAIRequestBody = {
    systemInstruction: {
      parts: [{
        text: "You are a precision visual perception sidecar for a coding & UI agent. Describe the attached image(s) concisely and accurately: exact visible text, code, error messages, UI layout, alignment, colors, and anomalies. Never invent unseen details.",
      }],
    },
    contents: [{
      role: "user",
      parts: [
        { text: focusText ? `User focus: ${focusText.slice(0, 600)}\n\nAnalyze the attached image(s):` : "Analyze the attached image(s):" },
        ...images,
      ],
    }],
    generationConfig: { maxOutputTokens: 1024 },
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new UpstreamError(504, "Vision relay timeout")), auxiliary.upstream.ttfbTimeoutMs ?? 30_000);
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  try {
    const result = await executeAdapter({
      ...auxiliary,
      meter: ctx.meter,
      body: relayBody,
      options: { maxOutputTokensCap: auxiliary.maxOutputTokensCap },
      signal,
      isStream: false,
      audits: [],
      onFirstChunk() {},
      async writeSse() {},
    });
    const frame = result.response as GenAIStreamFrame | undefined;
    const description = (frame?.candidates ?? [])
      .flatMap(c => c.content?.parts ?? [])
      .filter(p => !p.thought && typeof p.text === "string" && p.text.trim())
      .map(p => p.text!.trim())
      .join("\n")
      .trim();
    if (!description) return undefined;
    if (VISION_RELAY_CACHE.size >= MAX_VISION_CACHE_ENTRIES) {
      const oldest = VISION_RELAY_CACHE.keys().next().value;
      if (oldest) VISION_RELAY_CACHE.delete(oldest);
    }
    VISION_RELAY_CACHE.set(cacheKey, description);
    const header = `[Mirage Vision Relay · ${auxiliary.model} · ${images.length} image(s)]\n${description}`;
    ctx.audits.push({
      rule: "vision_relayed",
      detail: `Relayed ${images.length} image(s) via ${auxiliary.model} to primary orchestrator`,
      count: images.length,
    });
    return {
      ...ctx.body,
      contents: stripImagesWithRelay(turns, header),
    };
  } catch {
    ctx.signal.throwIfAborted();
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

function isUserTurn(turn: GenAIContent): boolean {
  return turn.role === "user" || turn.role === undefined;
}

export function resolveRouteTarget(
  target: RouteTarget, slotId: string, getUpstream: (id: string) => UpstreamProfile | undefined,
): Target | undefined {
  const upstream = getUpstream(target.upstreamId);
  if (!upstream?.enabled) return undefined;
  return {
    upstream,
    model: parseModelEffort(target.model || upstream.defaultModel || slotId).slotId,
    maxOutputTokensCap: target.maxOutputTokensCap,
  };
}

export class DirectSlotPipeline implements TopologyPipeline {
  readonly id = "direct";
  readonly name = "Direct slot";

  async resolve(ctx: TopologyContext, getUpstream: (id: string) => UpstreamProfile | undefined): Promise<ResolvedExecutionPlan> {
    const resolveTarget = (target: RouteTarget) => resolveRouteTarget(target, ctx.slotId, getUpstream);
    const targets = (ctx.slot?.targets ?? []).flatMap((target, index) => {
      const resolved = resolveTarget(target);
      if (!resolved) return [];
      // A disabled primary must not promote a backup past the spending policy.
      return [{ ...resolved, backup: index > 0, billingRole: index > 0 ? "backup" : "primary" }];
    });
    const synergy = ctx.slot?.synergy;
    if (!synergy?.enabled) return { targets, transformedBody: ctx.body };

    const turns = ctx.body.contents ?? [];
    const latest = turns.at(-1);
    const latestUser = turns.findLast(isUserTurn);
    const text = latestUser?.parts.map(part => part.text ?? "").join("\n").toLowerCase() ?? "";
    const legacy = synergy.auxiliaryRoles === undefined;
    const instructions = ctx.body.systemInstruction ?? ctx.body.system_instruction;
    function matches(role: AuxiliaryRole): boolean {
      switch (role.kind) {
        case "vision":
          return role.visionScope === "any"
            ? turns.some(turn => turn.parts.some(hasImage)) || (legacy && instructions?.parts?.some(hasImage) === true)
            : latest?.parts.some(hasImage) === true;
        case "executor": {
          const turn = legacy ? latest : latestUser;
          return turn !== undefined && isUserTurn(turn) && turn.parts.some(part => part.functionResponse !== undefined);
        }
        case "frontend":
        case "custom":
          if (role.kind === "frontend" && role.matchKeywords === undefined) return FRONTEND_KEYWORDS.test(text);
          return auxiliaryKeywords(role).some(keyword => text.includes(keyword.toLowerCase()));
      }
    }
    for (const role of getAuxiliaryRoles(synergy)) {
      if (!matches(role)) continue;
      const auxiliary = resolveTarget(role.target);
      if (!auxiliary) continue;
      auxiliary.billingRole = role.kind + ":" + role.id;
      if (role.kind === "vision" && role.visionMode === "relay" && targets.length > 0) {
        if (ctx.countTokens) {
          return { targets, transformedBody: ctx.body };
        }
        const relayedBody = await runVisionRelay(ctx, auxiliary, role.visionScope ?? "any", text);
        if (relayedBody) {
          return { targets, transformedBody: relayedBody };
        }
      }
      const primary = targets.filter(candidate => candidate.upstream.id !== auxiliary.upstream.id || candidate.model !== auxiliary.model);
      const detail = legacy
        ? (role.kind === "vision" ? "Routed multimodal turn to vision auxiliary target" : "Routed tool-loop turn to executor auxiliary target")
        : `Routed turn to ${role.id} (${role.kind}) auxiliary target`;
      ctx.audits.push({ rule: "synergy_routed", detail });
      return { targets: [auxiliary, ...primary], transformedBody: ctx.body };
    }
    return { targets, transformedBody: ctx.body };
  }
}

type Target = ResolvedExecutionPlan["targets"][number];
export interface FailoverOptions extends Pick<AdapterContext, "incomingHeaders" | "countTokens" | "writeSse" | "onFirstChunk"> {
  onAttempt?(target: Target): void;
  onPartialUsage?(usage: NonNullable<AdapterResult["usage"]>): void;
  desktopTask?: boolean;
  attempts: InspectorRecord["failoverAttempts"];
  circuitBreaker?: UpstreamCircuitBreaker;
  keyPool?: UpstreamKeyPool;
  /** Max transient retries on the final/only target before failing. Default: 2 */
  maxTransientRetries?: number;
  /** Base backoff delay in ms for transient retries. Default: 600 */
  retryBaseMs?: number;
  /** Optional custom sleep for deterministic tests */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export function isRetryableStatus(statusCode: number): boolean {
  return RETRYABLE_STATUSES.has(statusCode);
}

export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function selectTargetsWithCircuitBreaker(
  targets: Target[],
  circuitBreaker: UpstreamCircuitBreaker | undefined,
  audits: TopologyContext["audits"],
): Target[] {
  if (!circuitBreaker || targets.length <= 1) return targets;
  const healthy: Target[] = [];
  const skipped: Target[] = [];
  for (const target of targets) {
    if (circuitBreaker.canTry(target.upstream.id)) {
      healthy.push(target);
    } else {
      skipped.push(target);
    }
  }
  if (healthy.length > 0) {
    for (const target of skipped) {
      const remainSec = Math.ceil(circuitBreaker.remainingCooldownMs(target.upstream.id) / 1000);
      audits.push({
        rule: "circuit_breaker_skipped",
        detail: `Skipped open-circuit upstream ${target.upstream.name} (${remainSec}s cooldown left)`,
      });
    }
    return healthy;
  }
  // Safety fallback: if every target is open, probe the one closest to cooldown expiry.
  const sorted = [...targets].sort(
    (a, b) => circuitBreaker.remainingCooldownMs(a.upstream.id) - circuitBreaker.remainingCooldownMs(b.upstream.id),
  );
  return [sorted[0]!];
}

export async function executeWithFailover(
  ctx: TopologyContext, plan: ResolvedExecutionPlan, options: FailoverOptions,
): Promise<AdapterResult> {
  const extra = { used: false };
  const candidates = selectTargetsWithCircuitBreaker(plan.targets, options.circuitBreaker, ctx.audits);
  const maxRetries = Math.max(0, options.maxTransientRetries ?? 2);
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? 600);
  const wait = options.sleep ?? sleepWithSignal;

  let lastError: UpstreamError | undefined;
  let afterExhaustion = false;
  for (const [index, target] of candidates.entries()) {
    const hasNextTarget = index + 1 < candidates.length;
    // A local estimate neither consumes quota nor proves upstream recovery.
    const localCount = options.countTokens && target.upstream.protocol !== "google-native";
    const pool = localCount ? undefined : options.keyPool;
    const keys = pool?.pickOrder(target.upstream) ?? [{ index: 0, key: target.upstream.apiKey }];
    let earliest = Infinity;
    const keyEntries = keys.filter(({ key }) => {
      const left = pool?.remainingMs(target.upstream, target.model, key) ?? 0;
      if (!left) return true;
      earliest = Math.min(earliest, left);
      return false;
    });
    if (keyEntries.length < keys.length) {
      ctx.audits.push({ rule: "rate_limit_skipped",
        detail: "Skipped " + (keys.length - keyEntries.length) + " cooling key(s) for " + target.model +
          " (" + Math.ceil(earliest / 1000) + "s remaining)" });
    }
    if (!keyEntries.length) {
      if (!lastError || (lastError.statusCode === 429 && earliest < lastError.cooldownMs)) {
        options.onAttempt?.(target);
        lastError = new UpstreamError(429, "Upstream quota cooling down", earliest);
      }
      continue;
    }

    let keyRotatedOut = false;
    const maxImgs = target.upstream.sanitizer.maxHistoryImages ?? 4;
    const maxToolChars = target.upstream.sanitizer.maxHistoryToolChars ?? 16_000;
    let activeBody = !options.countTokens
      ? foldHistoricalToolOutputs(pruneHistoryImages(plan.transformedBody, maxImgs, ctx.audits), maxToolChars, ctx.audits)
      : plan.transformedBody;
    let emergencyCompacted = false;

    for (let kIdx = 0; kIdx < keyEntries.length; kIdx++) {
      const keyEntry = keyEntries[kIdx]!;
      const hasNextKey = kIdx + 1 < keyEntries.length;
      const activeTarget: Target = keyEntry.key === target.upstream.apiKey
        ? target
        : { ...target, upstream: { ...target.upstream, apiKey: keyEntry.key } };
      const billing = {
        meter: ctx.meter, keyIndex: keyEntry.index, afterExhaustion,
        // Slot backups carry an explicit flag; prepended auxiliary targets must not turn the primary into a backup.
        backup: !!target.backup,
      };
      const retriesAllowed = (hasNextTarget || hasNextKey) ? 0 : maxRetries;
      const noteLimit = (error: UpstreamError, retrying = false) => {
        // Respect explicit delays across concurrent requests, even during a short inline wait.
        if (!retrying || error.retryAfterMs !== undefined) {
          pool?.recordRateLimit(target.upstream, target.model, keyEntry.key, error.cooldownMs);
        }
        ctx.audits.push({ rule: "rate_limited",
          detail: "HTTP 429" + (error.rateLimit ? " " + error.rateLimit : "") +
            (retrying ? " (retry pending)" : " (" + error.retryAfterSeconds + "s cooldown)") });
      };

      for (let retry = 0; retry <= retriesAllowed; retry++) {
        ctx.signal.throwIfAborted();
        options.onAttempt?.(activeTarget);
        let committed = false;
        const controller = new AbortController();
        const timeoutError = new UpstreamError(504, "Upstream first-chunk timeout");
        const idleTimeoutError = new UpstreamError(504, "Upstream stream stalled (idle watchdog)");
        let abortReason: UpstreamError | undefined;
        const thinking = resolveThinkingEffort(ctx.effort, activeBody);
        const outputLimit = Math.min(
          activeBody.generationConfig?.maxOutputTokens ?? Infinity, ctx.slot?.maxOutputTokens ?? Infinity,
          activeTarget.maxOutputTokensCap ?? Infinity, activeTarget.upstream.sanitizer.maxOutputTokensCap ?? Infinity,
        );
        // The wire request must use the same ceiling as the responsive guard.
        const maxOutputTokensCap = usesResponsiveGuard(activeTarget.upstream) && Number.isFinite(outputLimit)
          ? outputLimit : activeTarget.maxOutputTokensCap;
        const toolConfig = activeBody.toolConfig?.functionCallingConfig;
        const hasTools = toolConfig?.mode?.toUpperCase() !== "NONE" && activeBody.tools?.some(tool =>
          tool.functionDeclarations?.some(fn => !toolConfig?.allowedFunctionNames?.length ||
            toolConfig.allowedFunctionNames.includes(fn.name)));
        const guard = resolveTaskGuard(activeTarget.upstream, activeTarget.model, thinking.effort, hasTools,
          Number.isFinite(outputLimit) ? outputLimit : undefined);
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const idleMs = guard.streamIdleTimeoutMs;
        const resetIdleTimer = () => {
          if (!ctx.isStream || idleMs <= 0) return;
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            abortReason = idleTimeoutError;
            controller.abort(idleTimeoutError);
          }, idleMs);
        };
        const timeout = setTimeout(() => {
          abortReason = timeoutError;
          controller.abort(timeoutError);
        }, activeTarget.upstream.ttfbTimeoutMs ?? 30_000);
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        const { maxThoughtChars, maxThoughtMs } = guard;
        const thoughtGuard = (!options.countTokens && maxThoughtChars > 0)
          ? new ThinkingRunawayGuard({ maxThoughtChars, maxThoughtMs })
          : undefined;
        let runawayAborted = false;
        const resume = (reason: NonNullable<ThinkingRunawayGuard["runawayReason"]>, text: string, usage?: AdapterResult["usage"]) =>
          continueOnce({
            ...activeTarget, ...billing, body: activeBody, extra, options: { ...thinking, maxOutputTokensCap },
            signal: ctx.signal, isStream: ctx.isStream, incomingHeaders: options.incomingHeaders, audits: ctx.audits,
            onFirstChunk() { if (!committed) { committed = true; options.onFirstChunk(); } },
            writeSse: options.writeSse,
          }, reason, text, outputLimit, idleMs, usage, options.desktopTask).catch(error => {
            // Keep the measured first pass even when no result returns to runModel.
            if (usage) options.onPartialUsage?.(usage);
            // A committed stream cannot be replayed. Still cool down the next request.
            if (runawayAborted && error instanceof UpstreamError && error.statusCode === 429) noteLimit(error);
            throw error;
          });
        try {
          let result = await executeAdapter({
            ...activeTarget,
            ...billing,
            body: activeBody, extra,
            options: {
              ...thinking,
              maxOutputTokensCap,
            },
            signal,
            isStream: ctx.isStream,
            countTokens: options.countTokens,
            incomingHeaders: options.incomingHeaders,
            audits: ctx.audits,
            onFirstChunk() {
              clearTimeout(timeout);
              committed = true;
              resetIdleTimer();
              options.onFirstChunk();
            },
            async writeSse(chunk) {
              resetIdleTimer();
              if (thoughtGuard) {
                const reason = thoughtGuard.observeSseChunk(chunk);
                if (reason) {
                  runawayAborted = true;
                  const err = new UpstreamError(502, `Thinking runaway: ${reason}`);
                  controller.abort(err);
                  throw err;
                }
              }
              await options.writeSse(chunk);
            },
          });
          clearTimeout(timeout);
          if (idleTimer) clearTimeout(idleTimer);

          // Non-streaming post-check: if upstream exhausted max_tokens purely on thinking with zero answer, converge!
          if (!ctx.isStream && !options.countTokens && maxThoughtChars > 0) {
            const overflowThought = extractThoughtOnlyOverflow(result.response as GenAIStreamFrame | undefined);
            if (overflowThought) {
              result = await resume("max_tokens", overflowThought, result.usage);
            }
          }

          if (!localCount) {
            pool?.recordSuccess(target.upstream.id, keyEntry.index);
            options.circuitBreaker?.recordSuccess(target.upstream.id);
          }
          return result;
        } catch (error) {
          clearTimeout(timeout);
          if (idleTimer) clearTimeout(idleTimer);
          ctx.signal.throwIfAborted();

          // A local policy rejection did not reach the provider or invalidate a key.
          if (error instanceof BudgetDeclined) {
            if (committed || extra.used) throw error;
            lastError = error;
            if (error.reason === "exhausted" && !hasNextKey) afterExhaustion = true;
            keyRotatedOut = hasNextKey;
            break;
          }

          // Mid-stream runaway thinking intercepted -> Thought-to-Answer Continuation rescue!
          if (runawayAborted && thoughtGuard) {
            const reason = thoughtGuard.runawayReason ?? "thought_limit";
            const rescueResult = await resume(reason, thoughtGuard.thoughtText, thoughtGuard.usage);
            options.keyPool?.recordSuccess(target.upstream.id, keyEntry.index);
            options.circuitBreaker?.recordSuccess(target.upstream.id);
            return rescueResult;
          }

          if (extra.used || committed) {
            if (error instanceof UpstreamError && error.statusCode === 429) noteLimit(error);
            throw abortReason ?? error;
          }
          lastError = controller.signal.aborted ? (abortReason ?? timeoutError)
            : error instanceof UpstreamError ? error : new UpstreamError(500, "Adapter request failed");

          const isHardKeyError = [401, 402, 403].includes(lastError.statusCode);
          const isRateLimit = lastError.statusCode === 429;
          if (isHardKeyError) {
            options.keyPool?.recordHardFailure(target.upstream.id, keyEntry.index, keyEntry.key, lastError.statusCode);
            if (hasNextKey) {
              options.attempts.push({
                upstreamId: target.upstream.id, model: target.model,
                statusCode: lastError.statusCode, error: lastError.message,
              });
              ctx.audits.push({
                rule: "key_rotated",
                detail: `Key #${keyEntry.index + 1} failed with HTTP ${lastError.statusCode}; rotated to Key #${keyEntries[kIdx + 1]!.index + 1}`,
              });
              keyRotatedOut = true;
              break;
            }
            // A paid fallback after an exhausted plan must pass explicit pool authorization.
            if (lastError.statusCode === 402 && hasNextTarget && ctx.meter) {
              afterExhaustion = true;
              options.attempts.push({
                upstreamId: target.upstream.id, model: target.model, statusCode: 402, error: lastError.message,
              });
              keyRotatedOut = false;
              break;
            }
            throw lastError;
          }

          if (isRateLimit) {
            // Long quota windows should not tie up a client connection or be shortened to 15s.
            const canWait = (lastError.retryAfterMs ?? 0) <= 15_000;
            noteLimit(lastError, canWait && retry < retriesAllowed);
            if (!canWait && !hasNextKey && !hasNextTarget) throw lastError;
            if (hasNextKey) {
              options.attempts.push({
                upstreamId: target.upstream.id, model: target.model,
                statusCode: lastError.statusCode, error: lastError.message,
              });
              ctx.audits.push({
                rule: "key_rotated",
                detail: `Key #${keyEntry.index + 1} hit HTTP 429; rotated to Key #${keyEntries[kIdx + 1]!.index + 1}`,
              });
              keyRotatedOut = true;
              break;
            }
          }

          if (lastError.isContextOverflow) {
            // Stage 1: Single-node emergency compaction self-rescue before escalating or throwing
            if (!emergencyCompacted && !options.countTokens) {
              const rescue = emergencyCompactForOverflow(activeBody, ctx.audits);
              if (rescue.compacted) {
                emergencyCompacted = true;
                activeBody = rescue.body;
                options.attempts.push({
                  upstreamId: target.upstream.id, model: target.model,
                  statusCode: lastError.statusCode, error: lastError.message,
                });
                retry--;
                continue;
              }
            }
            if (hasNextTarget) {
              options.attempts.push({
                upstreamId: target.upstream.id, model: target.model,
                statusCode: lastError.statusCode, error: lastError.message,
              });
              ctx.audits.push({
                rule: "context_overflow_failover",
                detail: `Context overflow on ${target.upstream.name} (HTTP ${lastError.statusCode}); escalated to backup node`,
              });
              keyRotatedOut = false;
              break;
            }
          }

          const retryable = isRetryableStatus(lastError.statusCode);
          if (retryable && !isRateLimit) {
            options.circuitBreaker?.recordFailure(target.upstream.id);
          }
          const targetFailoverable = hasNextTarget &&
            (lastError.statusCode === 400 || lastError.statusCode === 404 || lastError.statusCode === 422);
          if (!retryable && !targetFailoverable) throw lastError;

          if (retryable && retry < retriesAllowed) {
            const jitter = retryBaseMs > 0 ? Math.floor(Math.random() * Math.min(300, retryBaseMs)) : 0;
            const delayMs = lastError.retryAfterMs ?? Math.min(8_000, retryBaseMs * (2 ** retry) + jitter);
            options.attempts.push({
              upstreamId: target.upstream.id, model: target.model,
              statusCode: lastError.statusCode, error: lastError.message,
            });
            ctx.audits.push({
              rule: "transient_retry",
              detail: `Retried ${target.upstream.name} after HTTP ${lastError.statusCode} (attempt ${retry + 1}/${retriesAllowed}, ${delayMs}ms)`,
            });
            await wait(delayMs, ctx.signal);
            continue;
          }

          if (!hasNextTarget) throw lastError;
          options.attempts.push({
            upstreamId: target.upstream.id, model: target.model,
            statusCode: lastError.statusCode, error: lastError.message,
          });
          ctx.audits.push({ rule: "failover_triggered", detail: "Trying the next upstream after HTTP " + lastError.statusCode });
          keyRotatedOut = false;
          break;
        } finally {
          clearTimeout(timeout);
        }
      }
      if (!keyRotatedOut) break;
    }
  }
  throw lastError ?? new UpstreamError(404, "No enabled upstream for this model");
}
