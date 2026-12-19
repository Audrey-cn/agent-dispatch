import { resolveBuiltInGuardProfile } from "../sanitizer/thought-guard.js";
import type { SanitizerAuditEvent, ThinkingEffort, UpstreamProfile } from "../types.js";

type Phase = "first" | "idle";

export function resolveWaitPolicy(
  upstream: Pick<UpstreamProfile, "baseUrl" | "ttfbTimeoutMs" | "streamIdleTimeoutMs">,
  model: string, effort: ThinkingEffort | undefined, adaptive: boolean,
) {
  const profile = resolveBuiltInGuardProfile(model, upstream.baseUrl);
  const standard = adaptive && profile.tier === "standard";
  const mediumOrHigher = standard && (effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max");
  const deep = standard && (effort === "xhigh" || effort === "max");
  const firstLimit = deep ? 90_000 : mediumOrHigher ? 60_000 : 30_000;
  const tierIdleLimit = deep ? 180_000 : mediumOrHigher ? 120_000 : profile.streamIdleTimeoutMs;
  const autoIdleLimit = upstream.ttfbTimeoutMs != null
    ? Math.max(tierIdleLimit, upstream.ttfbTimeoutMs)
    : tierIdleLimit;
  return {
    first: { base: 30_000, limit: upstream.ttfbTimeoutMs ?? firstLimit, auto: upstream.ttfbTimeoutMs == null },
    idle: {
      base: profile.streamIdleTimeoutMs,
      limit: upstream.streamIdleTimeoutMs ?? autoIdleLimit,
      auto: upstream.streamIdleTimeoutMs == null,
    },
  };
}

/** Wait on the original POST. A buffered tool fragment indicates progress, never client commitment. */
export function startUpstreamWait(
  policy: ReturnType<typeof resolveWaitPolicy>, audits: SanitizerAuditEvent[], expire: (phase: Phase) => void,
) {
  const recorded = new Set<Phase>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let threshold: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function clear() {
    clearTimeout(timer);
    clearTimeout(threshold);
  }
  function stop() {
    stopped = true;
    clear();
  }
  function arm(phase: Phase) {
    if (stopped) return;
    clear();
    const { base, limit, auto } = policy[phase];
    if (phase === "idle" && limit === 0) return;
    if (auto && limit > base && !recorded.has(phase)) {
      threshold = setTimeout(() => {
        recorded.add(phase);
        audits.push({ rule: "wait_extended", detail: phase + " " + base + " -> " + limit + " ms" });
      }, base);
    }
    timer = setTimeout(() => { stop(); expire(phase); }, limit);
  }
  arm("first");
  return { progress() { arm("idle"); }, stop };
}
