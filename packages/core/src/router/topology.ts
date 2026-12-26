import { resolveWaitPolicy, startUpstreamWait } from "./upstream-wait.js";
import { continueOnce } from "./continuation.js";
import { BudgetDeclined } from "../inspector/usage-budget.js";
import { imageTurnStart, mapImages, requestImages, turnImages } from "../media.js";
import { blockImages, VisionRelay } from "./vision-relay.js";
import { estimateGenAITokens, executeAdapter, UpstreamError, UpstreamImageRejection, type AdapterContext, type AdapterResult } from "../adapters/index.js";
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
import { matchAuxiliaryKeyword } from "./role-keywords.js";
export { getAuxiliaryRoles } from "./group-context.js";
export { auxiliaryKeywords } from "./role-keywords.js";

export function pruneHistoryImages(
  body: GenAIRequestBody,
  maxImages: number,
  audits: TopologyContext["audits"],
): GenAIRequestBody {
  if (maxImages <= 0 || !body.contents?.length) return body;
  const current = imageTurnStart(body.contents);
  const counts = body.contents.map(turn => turnImages(turn).length);
  const historical = counts.slice(0, current).reduce((a, b) => a + b, 0);
  const total = counts.reduce((a, b) => a + b, 0);
  const toPrune = Math.min(historical, total - maxImages);
  if (toPrune <= 0) return body;
  let seen = 0;
  audits.push({
    rule: "history_images_pruned",
    detail: `Pruned ${toPrune} earlier image(s) while keeping latest ${total - toPrune} intact`,
    count: toPrune,
  });
  return {
    ...body,
    contents: body.contents.map((turn, i) => i >= current ? turn : mapImages(turn, part => ++seen <= toPrune
      ? { text: `[Earlier image #${seen} omitted by Dispatch to save context]` } : part)),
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
      const folded = `${raw.slice(0, keepEdge)}\n\n[... Dispatch folded ${omitted} chars of earlier "${part.functionResponse.name}" tool output to prevent context overflow ...]\n\n${raw.slice(-keepEdge)}`;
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
 * 3) Retains the current input's images, or the latest historical image if none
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
          const folded = `${raw.slice(0, keepEdge)}\n\n[... Dispatch emergency-compacted ${omitted} chars of "${part.functionResponse.name}" after context overflow ...]\n\n${raw.slice(-keepEdge)}`;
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
      nextParts.push({ text: "[Earlier reasoning compacted by Dispatch]" });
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
  private readonly relay = new VisionRelay();

  async resolve(ctx: TopologyContext, getUpstream: (id: string) => UpstreamProfile | undefined): Promise<ResolvedExecutionPlan> {
    const resolveTarget = (target: RouteTarget) => resolveRouteTarget(target, ctx.slotId, getUpstream);
    const targets = (ctx.slot?.targets ?? []).flatMap((target, index) => {
      const resolved = resolveTarget(target);
      if (!resolved) return [];
      // A disabled primary must not promote a backup past the spending policy.
      return [{ ...resolved, backup: index > 0, billingRole: index > 0 ? "backup" : "primary" }];
    });
    const synergy = ctx.slot?.synergy;
    const fallback = ctx.slot?.visionFallback;
    const roles: AuxiliaryRole[] = fallback
      ? [{ id: "fallback", kind: "vision", target: fallback, visionMode: "relay", visionScope: "latest" }]
      : synergy?.enabled ? getAuxiliaryRoles(synergy) : [];
    if (!roles.length) return { targets, transformedBody: ctx.body };

    const turns = ctx.body.contents ?? [];
    const latest = turns.at(-1);
    const latestUser = turns.findLast(isUserTurn);
    const text = latestUser?.parts.map(part => part.text ?? "").join("\n") ?? "";
    const legacy = synergy?.auxiliaryRoles === undefined;
    const hasMedia = requestImages(ctx.body).length > 0;
    const currentMedia = hasMedia && turns.slice(imageTurnStart(turns)).some(turn => turnImages(turn).length > 0);
    const vision = roles.filter(role => role.kind === "vision");
    const matched = vision.find(role => hasMedia && (role.visionScope === "any" || currentMedia));
    // A text follow-up must still strip or substitute historical relay images.
    const historical = hasMedia && !matched ? vision.find(role => role.visionMode === "relay") : undefined;
    // A direct vision role already answered the previous turn. Keep that answer,
    // without forwarding old media to a text primary on a plain follow-up.
    let transformedBody = ctx.body;
    if (hasMedia && vision.length && !matched && !historical) {
      let omitted = 0;
      const contents = turns.map(turn => mapImages(turn, () => {
        omitted++;
        return { text: "[Earlier image omitted after direct vision turn. Reattach to inspect.]" };
      }));
      if (omitted) ctx.audits.push({ rule: "history_images_omitted", count: omitted,
        detail: "Omitted historical images outside the current vision turn" });
      transformedBody = { ...ctx.body, contents };
    }
    function matches(role: AuxiliaryRole): boolean {
      switch (role.kind) {
        case "vision": return role === (matched ?? historical);
        case "executor": {
          const turn = legacy ? latest : latestUser;
          return turn !== undefined && isUserTurn(turn) && turn.parts.some(part => part.functionResponse !== undefined);
        }
        case "frontend":
        case "custom":
          return matchAuxiliaryKeyword(role, text) !== undefined;
      }
    }
    for (const role of [...vision, ...roles.filter(role => role.kind !== "vision")]) {
      if (!matches(role)) continue;
      if (role.kind === "vision" && ctx.countTokens && role.visionMode === "relay") {
        return { targets, transformedBody: ctx.body, localImageEstimate: true };
      }
      const auxiliary = resolveTarget(role.target);
      if (!auxiliary) {
        if (role.kind === "vision") blockImages(ctx, "The configured vision target is disabled or missing");
        continue;
      }
      auxiliary.billingRole = role.kind + ":" + role.id;
      if (role.kind === "vision") {
        if (role.visionMode === "relay" && targets[0] && ctx.beforeVisionRelay) {
          await ctx.beforeVisionRelay(targets[0]);
        }
        ctx.onVisionAttempt?.(auxiliary);
        if (auxiliary.upstream.sanitizer.downgradeImagesToText ||
            ctx.imageCapability?.(auxiliary.upstream, auxiliary.model) === false) {
          blockImages(ctx, "The configured vision target omits or does not support images. Choose a different model for vision fallback.");
        }
        if (role.visionMode === "relay") {
          if (!targets.length) blockImages(ctx, "No enabled text target for vision relay");
          const limits = [targets[0]!, auxiliary].map(t => t.upstream.sanitizer.maxHistoryImages ?? 4).filter(n => n > 0);
          // In latest mode historical bytes are only used to match cached descriptions.
          // Trimming that group before hashing can miss the cache or match a different set.
          const body = role.visionScope === "any"
            ? pruneHistoryImages(ctx.body, Math.min(...limits), ctx.audits) : ctx.body;
          return { targets, transformedBody: await this.relay.apply(ctx, body, auxiliary, role.visionScope ?? "latest") };
        }
      }
      const primary = targets.filter(candidate => candidate.upstream.id !== auxiliary.upstream.id || candidate.model !== auxiliary.model);
      const detail = legacy
        ? (role.kind === "vision" ? "Routed multimodal turn to vision auxiliary target" : "Routed tool-loop turn to executor auxiliary target")
        : `Routed turn to ${role.id} (${role.kind}) auxiliary target`;
      ctx.audits.push({ rule: "synergy_routed", detail });
      return { targets: [auxiliary, ...primary], transformedBody };
    }
    return { targets, transformedBody };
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
  /** Preserve the first upstream receipt for a probe with a one-POST budget. */
  singlePost?: boolean;
  globalBackup?: Target;
  /** The primary may have been waiting while the user disabled or replaced a default. */
  globalBackupStillAllowed?(): boolean;
  localBackupStillAllowed?(target: Target): boolean;
  recoverImages?(primary: Target): Promise<GenAIRequestBody>;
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

/** Recheck the final candidate list after auxiliary, search and fast-tier selection. */
function imageTargets(ctx: TopologyContext, plan: ResolvedExecutionPlan): Target[] {
  if (!requestImages(plan.transformedBody).length) return plan.targets;
  const allowed = plan.targets.filter(target => {
    if (target.upstream.sanitizer.downgradeImagesToText) return true;
    const capability = ctx.imageCapability?.(target.upstream, target.model);
    if (capability === false) return false;
    if (target.billingRole?.startsWith("vision:") || target.billingRole?.startsWith("probe:")) return true;
    if (target.backup || (target.billingRole && target.billingRole !== "primary")) return capability === true;
    return ctx.slot?.supportsImages !== false;
  });
  if (!allowed.length && plan.targets.length) {
    blockImages(ctx, "No image-capable route. Configure a vision fallback or choose a model with image support.");
  }
  if (allowed.length !== plan.targets.length) ctx.audits.push({ rule: "image_route_skipped",
    detail: "Skipped routes without image support", count: plan.targets.length - allowed.length });
  return allowed;
}

export async function executeWithFailover(
  ctx: TopologyContext, plan: ResolvedExecutionPlan, options: FailoverOptions,
): Promise<AdapterResult> {
  const extra = { used: false };
  if (options.countTokens && plan.localImageEstimate) return { response: { totalTokens: estimateGenAITokens(plan.transformedBody) } };
  const trackImages = !!requestImages(ctx.body).length || ctx.audits.some(a => a.rule === "vision_relayed");
  // An auxiliary, a primary and a slot backup may resolve to the very same model.
  const unique = new Set<string>();
  const available = imageTargets(ctx, plan).filter(target => {
    const key = JSON.stringify([target.upstream.id, target.model]);
    if (unique.has(key)) return false;
    unique.add(key);
    return true;
  });
  const candidates = options.singlePost
    ? available.slice(0, 1) : [...selectTargetsWithCircuitBreaker(available, options.circuitBreaker, ctx.audits)];
  const rescue = !options.singlePost && !options.countTokens && candidates.length === 1 &&
    options.globalBackup && !unique.has(JSON.stringify([options.globalBackup.upstream.id, options.globalBackup.model])) &&
    options.circuitBreaker?.canTry(options.globalBackup.upstream.id) !== false
    ? options.globalBackup : undefined;
  const maxRetries = options.singlePost ? 0 : Math.max(0, options.maxTransientRetries ?? 2);
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? 600);
  const wait = options.sleep ?? sleepWithSignal;

  let lastError: UpstreamError | undefined;
  let afterExhaustion = false;
  for (const [index, target] of candidates.entries()) {
    const hasNextTarget = index + 1 < candidates.length;
    const singlePost = options.singlePost || target.globalBackup || target.backup;
    if (target.backup && !target.globalBackup && options.localBackupStillAllowed?.(target) === false) {
      ctx.audits.push({ rule: "backup_unavailable", detail: "Slot backup settings changed. No backup request sent." });
      throw lastError ?? new UpstreamError(409, "Slot backup settings changed");
    }
    // A local estimate neither consumes quota nor proves upstream recovery.
    const localCount = options.countTokens && target.upstream.protocol !== "google-native";
    const pool = localCount ? undefined : options.keyPool;
    const keys = pool?.pickOrder(target.upstream) ?? [{ index: 0, key: target.upstream.apiKey }];
    let earliest = Infinity;
    const eligibleKeys = keys.filter(({ key }) => {
      const left = pool?.remainingMs(target.upstream, target.model, key) ?? 0;
      if (!left) return true;
      earliest = Math.min(earliest, left);
      return false;
    });
    if (eligibleKeys.length < keys.length) {
      ctx.audits.push({ rule: "rate_limit_skipped",
        detail: "Skipped " + (keys.length - eligibleKeys.length) + " cooling key(s) for " + target.model +
          " (" + Math.ceil(earliest / 1000) + "s remaining)" });
    }
    const keyEntries = singlePost ? eligibleKeys.slice(0, 1) : eligibleKeys;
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
        trackImages, imageCapability: ctx.imageCapability, observeImagePost: ctx.observeImagePost,
        meter: ctx.meter, keyIndex: keyEntry.index, afterExhaustion,
        // Slot backups carry an explicit flag; prepended auxiliary targets must not turn the primary into a backup.
        backup: !!target.backup,
      };
      const retriesAllowed = singlePost || rescue || hasNextTarget || hasNextKey ? 0 : maxRetries;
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
        let pendingPost = false;
        let acceptedPost = false;
        let rejectedPost = false;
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
        const policy = resolveWaitPolicy(activeTarget.upstream, activeTarget.model, thinking.effort,
          !!hasTools && !singlePost && !options.countTokens && !target.billingRole?.startsWith("probe:"));
        const idleMs = policy.idle.limit;
        const watchdog = startUpstreamWait(policy, ctx.audits, phase => {
          abortReason = phase === "first" ? timeoutError : idleTimeoutError;
          controller.abort(abortReason);
        });
        let toolInProgress = false;
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        const { maxThoughtChars, maxThoughtMs } = guard;
        const thoughtGuard = (!singlePost && !options.countTokens && maxThoughtChars > 0)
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
              singlePost,
              maxOutputTokensCap,
            },
            signal,
            isStream: ctx.isStream,
            countTokens: options.countTokens,
            onPostState(state) {
              pendingPost = state === "unknown";
              acceptedPost = state === "accepted";
              rejectedPost = state === "rejected";
            },
            incomingHeaders: options.incomingHeaders,
            audits: ctx.audits,
            onUnsafeTool() { toolInProgress = true; },
            onUsage: options.onPartialUsage,
            onStreamProgress() {
              toolInProgress = true;
              if (ctx.isStream) watchdog.progress();
            },
            onFirstChunk() {
              signal.throwIfAborted();
              committed = true;
              options.onFirstChunk();
            },
            async writeSse(chunk) {
              signal.throwIfAborted();
              if (ctx.isStream && chunk.length) watchdog.progress();
              if (thoughtGuard && !toolInProgress) {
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
          watchdog.stop();

          signal.throwIfAborted();
          // Non-streaming post-check: if upstream exhausted max_tokens purely on thinking with zero answer, converge!
          if (!singlePost && !ctx.isStream && !options.countTokens && maxThoughtChars > 0 && !toolInProgress) {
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
          watchdog.stop();
          ctx.signal.throwIfAborted();
          if (error instanceof UpstreamImageRejection) {
            if (!options.recoverImages || singlePost || options.countTokens || target.billingRole !== "primary" ||
                controller.signal.aborted || !rejectedPost || committed || extra.used || acceptedPost) throw error;
            options.attempts.push({ upstreamId: target.upstream.id, model: target.model,
              statusCode: error.statusCode, error: "Primary rejected image input" });
            const transformedBody = await options.recoverImages(activeTarget);
            ctx.signal.throwIfAborted();
            // Resume on the same primary once, with no additional relay or backup chain.
            return executeWithFailover(ctx, { targets: [target], transformedBody },
              { ...options, singlePost: true, recoverImages: undefined, globalBackup: undefined });
          }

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

          // A successful POST may have spent tokens even if its first usable
          // frame never arrives. Never replay that response on another model.
          if (extra.used || committed || acceptedPost || pendingPost) {
            ctx.audits.push({ rule: "replay_blocked",
              detail: pendingPost ? "Delivery uncertain. No automatic replay." : "Response started. No automatic replay." });
            if (error instanceof UpstreamError && error.statusCode === 429) noteLimit(error);
            throw abortReason ?? error;
          }
          lastError = controller.signal.aborted ? (abortReason ?? timeoutError)
            : error instanceof UpstreamError ? error : new UpstreamError(500, "Adapter request failed");

          const isHardKeyError = [401, 402, 403].includes(lastError.statusCode);
          const isRateLimit = lastError.statusCode === 429;
          if (rejectedPost && !controller.signal.aborted && target.billingRole === "primary" &&
              !options.countTokens && !singlePost && !hasNextTarget && !rescue && !hasNextKey &&
              isRetryableStatus(lastError.statusCode) && !lastError.isContextOverflow &&
              (retry >= retriesAllowed || (lastError.retryAfterMs ?? 0) > 15_000)) {
            ctx.audits.push({ rule: "backup_unavailable",
              detail: "No eligible backup after HTTP " + lastError.statusCode + " from " + target.model });
          }
          if (isHardKeyError) {
            const message = lastError.message.trim();
            const ambiguous403 = lastError.statusCode === 403 && (
              lastError.isContextOverflow ||
              ((!message || /^upstream returned http 403\s*:?\s*$/i.test(message)) &&
                ((ctx.body.contents?.length ?? 0) >= 16 || estimateGenAITokens(ctx.body) >= 32_000)) ||
              (/(?:\b|_)(?:context|tokens?|length|payload|model[\s_-]+not[\s_-]+allowed)(?:\b|_)/i.test(message) &&
                !/(?:\b|_)(?:keys?|auth\w*|permissions?|quota|account|credentials?)(?:\b|_)/i.test(message))
            );
            if (!ambiguous403) {
              options.keyPool?.recordHardFailure(target.upstream.id, keyEntry.index, keyEntry.key, lastError.statusCode);
            }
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
            if (!canWait && !hasNextKey && !hasNextTarget && !rescue) throw lastError;
            if (hasNextKey && !(rescue && rejectedPost)) {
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
            if (!singlePost && !emergencyCompacted && !options.countTokens) {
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
          // A global fallback is activated by an observed rejection only. It
          // cannot be promoted by a local budget, disabled key or open circuit.
          if (rescue && !target.globalBackup && rejectedPost && !controller.signal.aborted &&
              retryable && !lastError.isContextOverflow) {
            if (options.globalBackupStillAllowed?.() === false) {
              ctx.audits.push({ rule: "backup_unavailable",
                detail: "Backup settings or credentials changed while waiting for the main model. No backup request sent." });
              throw lastError;
            }
            options.attempts.push({ upstreamId: target.upstream.id, model: target.model,
              statusCode: lastError.statusCode, error: lastError.message });
            ctx.audits.push({ rule: "global_failover",
              detail: target.model + " HTTP " + lastError.statusCode + " → " + rescue.model });
            candidates.push({ ...rescue, backup: true, billingRole: "backup", globalBackup: true });
            keyRotatedOut = false;
            break;
          }
          const targetFailoverable = hasNextTarget &&
            (lastError.statusCode === 400 || lastError.statusCode === 404 || lastError.statusCode === 422);
          if (!retryable && !targetFailoverable) throw lastError;

          // Only retry after a definite refusal, within the existing retry budget.
          if (retryable && rejectedPost && retry < retriesAllowed) {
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
          watchdog.stop();
        }
      }
      if (!keyRotatedOut) break;
    }
  }
  throw lastError ?? new UpstreamError(404, "No enabled upstream for this model");
}
