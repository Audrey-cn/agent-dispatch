/**
 * Thinking-effort parsing/mapping and Antigravity models.list[] expansion.
 */
import type { GenAIRequestBody, ModelSlot, ThinkingEffort } from "../types.js";

const EFFORTS = new Set<ThinkingEffort>(["low", "medium", "high", "xhigh", "max"]);

const ANTHROPIC_BUDGETS: Record<ThinkingEffort, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

export function parseModelEffort(rawModelId: string): { slotId: string; effort?: ThinkingEffort } {
  const match = /^(.+)@(?:effort-)?(low|medium|high|xhigh|max)$/i.exec(rawModelId);
  if (!match) return { slotId: rawModelId };
  return { slotId: match[1] as string, effort: match[2]!.toLowerCase() as ThinkingEffort };
}

export function resolveThinkingEffort(
  parsedEffort: ThinkingEffort | undefined,
  body: GenAIRequestBody,
): { effort?: ThinkingEffort; budgetTokens?: number } {
  const thinkingConfig = body.generationConfig?.thinkingConfig;
  const effort = parsedEffort ?? toEffort(thinkingConfig?.thinkingLevel);
  const budgetTokens =
    typeof thinkingConfig?.thinkingBudget === "number" && thinkingConfig.thinkingBudget > 0
      ? thinkingConfig.thinkingBudget
      : undefined;
  return { effort, budgetTokens };
}

export function mapEffortToOpenAI(effort: ThinkingEffort): "low" | "medium" | "high" {
  if (effort === "low") return "low";
  if (effort === "medium") return "medium";
  return "high";
}

export function mapEffortToAnthropicBudget(effort: ThinkingEffort, explicitBudget?: number): number {
  return explicitBudget ?? ANTHROPIC_BUDGETS[effort];
}

export function mapEffortToAnthropicEffort(effort: ThinkingEffort): "low" | "medium" | "high" | "max" {
  return effort === "xhigh" ? "max" : effort;
}

/** Antigravity language_server hard rule: maxTokens >= 2 * maxOutputTokens. */
export function enforceContextWindowInvariant(
  maxTokens: number,
  maxOutputTokens: number,
): { maxTokens: number; maxOutputTokens: number; adjusted: boolean } {
  const required = maxOutputTokens * 2;
  if (maxTokens >= required) return { maxTokens, maxOutputTokens, adjusted: false };
  return { maxTokens: required, maxOutputTokens, adjusted: true };
}

export function clientModelIds(slot: Pick<ModelSlot, "slotId" | "effortVariants">): string[] {
  return slot.effortVariants?.length
    ? slot.effortVariants.map(variant => `${slot.slotId}@effort-${variant.effort}`)
    : [slot.slotId];
}

/** Match by public ID. A reserved legacy ID can hide an earlier variant in the list. */
export function clientModelDisplayName(slot: Pick<ModelSlot, "slotId" | "displayName" | "effortVariants">, id: string): string {
  const variant = slot.effortVariants?.find(item => id === `${slot.slotId}@effort-${item.effort}`);
  return variant ? `${slot.displayName} (${variant.label ?? capitalize(variant.effort)})` : slot.displayName;
}

// Legacy IDs ending in an effort suffix can shadow an expanded ID. Keep the
// original slots editable, but publish only unambiguous client IDs.
export function discoverableSlots<T extends Pick<ModelSlot, "slotId" | "effortVariants">>(slots: T[]) {
  const conflicts = slots.filter(slot => parseModelEffort(slot.slotId).effort);
  const reserved = new Set(conflicts.map(slot => slot.slotId));
  const groups = slots.filter(slot => !reserved.has(slot.slotId))
    .map(slot => ({ slot, ids: clientModelIds(slot).filter(id => !reserved.has(id)) }))
    .filter(group => group.ids.length);
  return { conflicts, groups };
}

export function discoverableModels(slots: ModelSlot[]) {
  return discoverableSlots(slots).groups.flatMap(({ slot, ids }) =>
    expandSlotToAntigravityModels(slot).filter(entry => ids.includes(entry.modelId as string)));
}

export function expandSlotToAntigravityModels(slot: ModelSlot): Array<Record<string, unknown>> {
  const variants = slot.effortVariants ?? [];
  const ids = clientModelIds(slot);
  // When effortVariants are configured, emit ONLY the @effort-* entries so Antigravity Desktop
  // groups them cleanly into ONE model item with a collapsible thinking-level picker (no 2x duplicate).
  if (variants.length > 0) {
    return variants.map((variant, index) => {
      const level = variant.thinkingLevel ?? (variant.effort === "max" ? "xhigh" : variant.effort);
      return buildEntry(
        slot,
        ids[index]!,
        clientModelDisplayName(slot, ids[index]!),
        true,
        level,
        variant.thinkingBudget,
      );
    });
  }

  return [
    buildEntry(slot, slot.slotId, slot.displayName, slot.supportsThinking, slot.thinkingLevel, slot.thinkingBudget),
  ];
}

function buildEntry(
  slot: ModelSlot,
  modelId: string,
  displayName: string,
  supportsThinking: boolean | undefined,
  thinkingLevel: string | undefined,
  thinkingBudget: number | undefined,
): Record<string, unknown> {
  const { maxTokens, maxOutputTokens } = enforceContextWindowInvariant(slot.maxTokens, slot.maxOutputTokens);
  const entry: Record<string, unknown> = {
    modelId,
    displayName,
    maxTokens,
    maxOutputTokens,
    supportsImages: slot.supportsImages || !!slot.visionFallback || !!(slot.synergy?.enabled &&
      (slot.synergy.auxiliaryRoles?.some(role => role.kind === "vision") ?? slot.synergy.visionTarget)),
  };
  if (supportsThinking !== undefined) entry["supportsThinking"] = supportsThinking;
  if (thinkingBudget !== undefined) entry["thinkingBudget"] = thinkingBudget;
  if (thinkingLevel !== undefined) entry["thinkingLevel"] = thinkingLevel;
  return entry;
}

function toEffort(value: unknown): ThinkingEffort | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.toLowerCase() as ThinkingEffort;
  return EFFORTS.has(lower) ? lower : undefined;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
