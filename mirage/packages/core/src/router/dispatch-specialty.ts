import type {
  DispatchPoolConfig,
  PoolAgentOption,
  PoolModelOption,
  PoolResourceRef,
  ResolvedRoleAssignment,
  RoleAssignmentRule,
  SpecialtyRoleId,
} from "../config/dispatch-api.js";

/**
 * Shared 5-lane orthogonal engineering specialty model for Agent Dispatch
 * (and reusable by Model Orchestration presets).
 *
 * Rules:
 * - Zero free-text keyword routing: strictly 5 fixed, non-overlapping roles.
 * - Built-in priors provide sensible out-of-the-box lineups with hard exclusions
 *   (e.g. never auto-assign pure-text economy models to `frontend`, never assign
 *   CLI executors or text-only models to `vision`).
 * - Operator manual pins always override auto priors within the authorized pool.
 */
export const SPECIALTY_ROLE_IDS: readonly SpecialtyRoleId[] = [
  "docs",
  "frontend",
  "code",
  "review",
  "vision",
] as const;

export const ROLE_CAPABILITIES: Record<SpecialtyRoleId, readonly string[]> = {
  docs: ["docs", "summarize", "extract", "draft"],
  frontend: ["frontend"],
  code: ["code", "patch"],
  review: ["review"],
  vision: ["vision"],
};

export const ALL_POOL_CAPABILITIES: readonly string[] = [
  "docs",
  "summarize",
  "extract",
  "draft",
  "frontend",
  "code",
  "patch",
  "review",
  "vision",
] as const;

export function apiResourceRef(upstreamId: string, model: string): PoolResourceRef {
  return `api:${upstreamId}::${model}`;
}

export function cliResourceRef(agentId: "claude" | "codex"): PoolResourceRef {
  return `cli:${agentId}`;
}

export function parseResourceRef(
  ref: PoolResourceRef,
): { kind: "api"; upstreamId: string; model: string } | { kind: "cli"; agentId: "claude" | "codex" } | null {
  if (ref === "cli:claude") return { kind: "cli", agentId: "claude" };
  if (ref === "cli:codex") return { kind: "cli", agentId: "codex" };
  if (ref.startsWith("api:")) {
    const rest = ref.slice(4);
    const sep = rest.indexOf("::");
    if (sep > 0 && sep < rest.length - 2) {
      return { kind: "api", upstreamId: rest.slice(0, sep), model: rest.slice(sep + 2) };
    }
  }
  return null;
}

export interface PoolResourceCandidate {
  ref: PoolResourceRef;
  kind: "api" | "cli";
  label: string;
  model?: string;
  provider?: string;
  agentId?: "claude" | "codex";
  supportsImages?: boolean;
  blocked?: boolean;
}

// Media-generation, audio, embedding, or moderation models are never chat/code/vision-analysis workers.
const NON_CHAT_MODEL =
  /(?:^|[-_/:])(?:image|img|video|audio|tts|stt|whisper|embed(?:ding)?|rerank|moderation|dall-e|imagen|flux|midjourney|sora|veo|kling|seedream)(?:[-_./:\d]|$)/i;

// Known pure-text / ultra-economy model families that should NOT be auto-assigned to Frontend UI.
const FRONTEND_EXCLUDED =
  /\bmimo\b|deepseek.*(?:economy|flash|chat|reasoner|r1|coder)|\b(?:haiku|nano|lite)\b|codex-mini/i;

// Known text-only model families that should NOT be auto-assigned to Vision.
const VISION_TEXT_ONLY =
  /\bmimo\b|deepseek(?:-(?:chat|reasoner|r1|flash|coder|v\d[\w.-]*))|qwen[\w.-]*coder|codex-mini/i;

// High-aesthetic frontend UI model families.
const FRONTEND_TOP = /minimax|sonnet|terra|claude-(?:3[.-][57]|4|opus|sonnet)/i;
const FRONTEND_STRONG = /gemini-(?:2\.5-pro|3)|gpt-(?:5|6)(?!.*(?:mini|nano))|opus/i;

// Fast / high-throughput text & docs models.
const DOCS_TOP = /\bmimo\b|economy|flash|mini(?!max)|haiku|nano|lite|deepseek-chat/i;

// Strong coding & engineering models.
const CODE_TOP = /deepseek|sol\b|astra|codex|coder|sonnet|gpt-(?:5|6)|o[34]\b|kimi/i;
const CODE_GOOD = /minimax|gemini.*pro|glm|qwen/i;

// Strong architectural review & deep reasoning models.
const REVIEW_TOP = /astra|opus|reasoner|\br1\b|deepseek.*pro|\bo[134]\b|sonnet|\bsol\b/i;
const REVIEW_GOOD = /gpt-(?:5|6)|gemini.*pro|minimax|deepseek|kimi/i;

// Known multimodal-capable vision model families.
const VISION_TOP =
  /gemini|gpt-(?:4o|4\.1|5|6)|claude|sonnet|opus|haiku|minimax|vision|-vl\b|vl-|glm-4v|pixtral|qwen.*vl/i;

/**
 * Return affinity score for auto-assigning a resource to a specialty lane.
 * - `-1` = hard-excluded from auto-assignment for this lane.
 * - `1..100` = higher means stronger specialty fit.
 */
export function scoreResourceForRole(candidate: PoolResourceCandidate, role: SpecialtyRoleId): number {
  const blockedPenalty = candidate.blocked ? 35 : 0;

  if (candidate.kind === "cli") {
    switch (role) {
      case "vision":
        // project.py strictly forbids CLI routes on `vision`.
        return -1;
      case "code":
        return candidate.agentId === "codex" ? 94 : 92;
      case "review":
        return 88;
      case "frontend":
        return candidate.agentId === "claude" ? 78 : 65;
      case "docs":
        return 30;
    }
  }

  const sig = `${candidate.provider ?? ""} ${candidate.model ?? ""}`.toLowerCase();
  const modelName = (candidate.model ?? "").toLowerCase();
  if (NON_CHAT_MODEL.test(modelName)) return -1;

  switch (role) {
    case "docs": {
      if (DOCS_TOP.test(sig)) return Math.max(1, 94 - blockedPenalty);
      if (REVIEW_TOP.test(modelName) && !/mimo/i.test(sig)) return Math.max(1, 48 - blockedPenalty);
      return Math.max(1, 68 - blockedPenalty);
    }
    case "frontend": {
      if (FRONTEND_EXCLUDED.test(sig)) return -1;
      if (FRONTEND_TOP.test(sig)) return Math.max(1, 96 - blockedPenalty);
      if (FRONTEND_STRONG.test(sig)) return Math.max(1, 84 - blockedPenalty);
      return Math.max(1, 45 - blockedPenalty);
    }
    case "code": {
      if (/\bmimo\b|\b(?:nano|lite|haiku)\b/i.test(sig)) return Math.max(1, 42 - blockedPenalty);
      if (CODE_TOP.test(sig)) return Math.max(1, 88 - blockedPenalty);
      if (CODE_GOOD.test(sig)) return Math.max(1, 74 - blockedPenalty);
      return Math.max(1, 58 - blockedPenalty);
    }
    case "review": {
      if (/\bmimo\b|economy|\b(?:flash|mini(?!max)|nano|lite|haiku)\b/i.test(sig)) {
        return Math.max(1, 38 - blockedPenalty);
      }
      if (REVIEW_TOP.test(sig)) return Math.max(1, 94 - blockedPenalty);
      if (REVIEW_GOOD.test(sig)) return Math.max(1, 74 - blockedPenalty);
      return Math.max(1, 55 - blockedPenalty);
    }
    case "vision": {
      if (!hardVisionFit(candidate)) return -1;
      if (VISION_TOP.test(sig)) return Math.max(1, 92 - blockedPenalty);
      // Unknown/custom provider endpoints remain eligible fallback unless explicitly marked non-vision.
      return Math.max(1, 45 - blockedPenalty);
    }
  }
}

export function buildPoolCandidates(
  catalog: readonly PoolModelOption[],
  enabledModels: ReadonlyArray<{ upstreamId: string; model: string }>,
  agents: readonly PoolAgentOption[],
  enabledAgents: ReadonlyArray<"claude" | "codex">,
  hasBackingModel: boolean,
): PoolResourceCandidate[] {
  const catalogMap = new Map(catalog.map((item) => [`${item.upstreamId}::${item.model}`, item]));
  const out: PoolResourceCandidate[] = [];
  const seen = new Set<string>();

  for (const choice of enabledModels) {
    const item = catalogMap.get(`${choice.upstreamId}::${choice.model}`);
    if (!item || NON_CHAT_MODEL.test(item.model)) continue;
    const ref = apiResourceRef(item.upstreamId, item.model);
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({
      ref,
      kind: "api",
      label: `${item.provider} · ${item.model}`,
      model: item.model,
      provider: item.provider,
      supportsImages: item.supportsImages,
      blocked: Boolean(item.blocked),
    });
  }

  if (hasBackingModel && out.length) {
    for (const agentId of enabledAgents) {
      const info = agents.find((a) => a.id === agentId);
      if (!info?.installed) continue;
      const ref = cliResourceRef(agentId);
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.push({
        ref,
        kind: "cli",
        label: info.name,
        agentId,
        supportsImages: false,
      });
    }
  }

  return out;
}

/**
 * Resolve effective ordered route candidates for all 5 fixed specialty roles.
 */
export function resolveRoleAssignments(
  candidates: readonly PoolResourceCandidate[],
  overrides?: Partial<Record<SpecialtyRoleId, RoleAssignmentRule>>,
  maxAutoPerRole = 3,
): ResolvedRoleAssignment[] {
  const byRef = new Map(candidates.map((c) => [c.ref, c]));

  return SPECIALTY_ROLE_IDS.map((role) => {
    const rule = overrides?.[role];
    const allowedByProtocol = (ref: PoolResourceRef | undefined): boolean => {
      if (!ref) return false;
      const item = byRef.get(ref);
      if (!item) return false;
      if (!manualFit(item, role)) return false;
      return true;
    };

    if (rule?.mode === "manual") {
      const pinned: PoolResourceRef[] = [];
      if (allowedByProtocol(rule.primary)) pinned.push(rule.primary!);
      if (rule.primary && allowedByProtocol(rule.backup) && rule.backup !== rule.primary) pinned.push(rule.backup!);
      return {
        role,
        mode: "manual",
        candidates: pinned,
        source: pinned.length > 0 ? "manual" : "none",
      };
    }

    const ranked = candidates
      .map((item, index) => ({ item, index, score: scoreResourceForRole(item, role) }))
      .filter((entry) => entry.score > 0 && !entry.item.blocked)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, maxAutoPerRole)
      .map((entry) => entry.item.ref);

    return {
      role,
      mode: "auto",
      candidates: ranked,
      source: ranked.length > 0 ? "auto" : "none",
    };
  });
}

/**
 * Pick the highest-fit backing API model from the operator's enabled pool for a
 * local CLI route (`claude` / `codex`) on a given specialty role.
 *
 * Strictly stays inside `selectedModels` when any models are explicitly enabled
 * (never pulls unauthorized providers from outside the pool). In `auto` mode,
 * respects hard exclusions (e.g. never backs `frontend` CLI with pure-text MiMo
 * when excluded). In `manual` mode, falls back to the first healthy pool model
 * so an explicit operator pin still works.
 */
export function selectCliBackingModel(
  role: SpecialtyRoleId,
  selectedModels: readonly PoolModelOption[],
  _fallbackCatalog: readonly PoolModelOption[] = [],
  allowExcludedFallback = false,
): PoolModelOption | undefined {
  if (role === "vision") return undefined;
  const pool = selectedModels.filter(m => !NON_CHAT_MODEL.test(m.model));
  if (!pool.length) return undefined;

  const ranked = pool
    .map((item, index) => ({
      item,
      index,
      score: scoreResourceForRole(
        {
          ref: apiResourceRef(item.upstreamId, item.model),
          kind: "api",
          label: `${item.provider} · ${item.model}`,
          model: item.model,
          provider: item.provider,
          supportsImages: item.supportsImages,
          blocked: Boolean(item.blocked),
        },
        role,
      ),
    }))
    .filter((entry) => entry.score > 0 && !entry.item.blocked)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  if (ranked.length > 0) return ranked[0]!.item;
  if (!allowExcludedFallback) return undefined;
  return pool.find((item) => !item.blocked) ?? pool[0];
}

/**
 * First-run smart default pool selector: balances models round-robin across
 * distinct healthy upstreams instead of taking all 6 from the first 1-2 providers.
 */
export function selectDefaultPoolModels(
  catalog: readonly PoolModelOption[],
  maxCount = 6,
): Array<{ upstreamId: string; model: string }> {
  const healthy = catalog.filter((c) => !c.blocked && !NON_CHAT_MODEL.test(c.model));
  const buckets: PoolModelOption[][] = [];
  const byUpstream = new Map<string, PoolModelOption[]>();
  for (const item of healthy) {
    let list = byUpstream.get(item.upstreamId);
    if (!list) {
      list = [];
      byUpstream.set(item.upstreamId, list);
      buckets.push(list);
    }
    list.push(item);
  }
  const picked: Array<{ upstreamId: string; model: string }> = [];
  let depth = 0;
  while (picked.length < maxCount) {
    let progressed = false;
    for (const bucket of buckets) {
      if (depth < bucket.length) {
        const item = bucket[depth]!;
        picked.push({ upstreamId: item.upstreamId, model: item.model });
        progressed = true;
        if (picked.length >= maxCount) break;
      }
    }
    if (!progressed) break;
    depth += 1;
  }
  return picked;
}


function hardVisionFit(item: PoolResourceCandidate): boolean {
  const signature = `${item.provider ?? ""} ${item.model ?? ""}`.toLowerCase();
  return item.kind === "api" && item.supportsImages === true &&
    !NON_CHAT_MODEL.test(item.model ?? "") && !VISION_TEXT_ONLY.test(signature);
}

export function manualFit(item: PoolResourceCandidate, role: SpecialtyRoleId): boolean {
  return role === "vision" ? hardVisionFit(item) : !NON_CHAT_MODEL.test(item.model ?? "");
}

export function normalizePool(config: DispatchPoolConfig): DispatchPoolConfig {
  const roleAssignments = { ...config.roleAssignments };
  let capabilities = config.capabilities;
  for (const role of SPECIALTY_ROLE_IDS) {
    const rule = roleAssignments[role];
    const caps = ROLE_CAPABILITIES[role];
    if (rule?.mode === 'manual' && !rule.primary) capabilities = capabilities.filter(k => !caps.includes(k));
    if (!caps.some(k => capabilities.includes(k))) delete roleAssignments[role];
  }
  return {...config, capabilities, roleAssignments: Object.keys(roleAssignments).length ? roleAssignments : undefined};
}

export function poolPlan(catalog: readonly PoolModelOption[], agents: readonly PoolAgentOption[], config: DispatchPoolConfig, win: boolean) {
  const selectedModels = config.enabledModels.flatMap(m => catalog.filter(i => i.upstreamId === m.upstreamId && i.model === m.model));
  const candidates = buildPoolCandidates(catalog, selectedModels, agents, config.enabledAgents, !win);
  const backingForRole = (role: SpecialtyRoleId, mode: 'auto' | 'manual') =>
    win ? undefined : selectCliBackingModel(role, selectedModels, [], mode === 'manual');
  const eligible = (role: SpecialtyRoleId, manual: boolean) => candidates.filter(i =>
    ROLE_CAPABILITIES[role].some(k => config.capabilities.includes(k)) &&
    ((!manual && role !== "vision") || manualFit(i, role)) && (i.kind === 'api' || !!backingForRole(role, manual ? 'manual' : 'auto')));
  const resolvedRoles = SPECIALTY_ROLE_IDS.map((role, i) =>
    resolveRoleAssignments(eligible(role, config.roleAssignments?.[role]?.mode === 'manual'), config.roleAssignments)[i]!);
  return {selectedModels, candidates, backingForRole, eligible, resolvedRoles};
}
