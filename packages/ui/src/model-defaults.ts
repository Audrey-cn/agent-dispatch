import type { Effort, ModelCapabilityRecord, Slot, Upstream } from './api/client';
import { lookupModelDefaults, modelHint, type ThinkingMode } from '../../core/src/router/model-defaults';
export { lookupModelDefaults, type ModelDefaults, type ThinkingMode } from '../../core/src/router/model-defaults';

type ThinkingDefaults = { supportsThinking: boolean; mode: ThinkingMode; efforts: Effort[]; source: 'probe' | 'preset' };

// Client effort aliases are suggestions. A successful budget probe alone does
// not prove that every native effort is available.
export function resolveAutoThinkingTiers(
  modelId: string, cap?: ModelCapabilityRecord, provider?: Upstream,
): ThinkingDefaults {
  const d = lookupModelDefaults(modelId, provider);
  if (cap && !cap.imageOnly) {
    if (!cap.supportsThinking) return { supportsThinking: false, mode: 'none', efforts: [], source: 'probe' };
    if (cap.respectsThinkingBudget === false)
      return { supportsThinking: true, mode: 'toggle', efforts: ['low', 'high'], source: 'probe' };
    if (!d.recommendedEfforts.length && cap.respectsThinkingBudget === true)
      return { supportsThinking: true, mode: 'levels', efforts: ['low', 'medium', 'high', 'max'], source: 'probe' };
    return {
      supportsThinking: true,
      mode: d.thinkingMode === 'none' ? 'toggle' : d.thinkingMode,
      efforts: d.recommendedEfforts.length ? d.recommendedEfforts : ['low', 'high'],
      source: 'probe',
    };
  }
  return { supportsThinking: d.supportsThinking, mode: d.thinkingMode, efforts: d.recommendedEfforts, source: 'preset' };
}

export function thinkingDefaults(model: string, cap?: ModelCapabilityRecord, provider?: Upstream) {
  const auto = resolveAutoThinkingTiers(model, cap, provider);
  const preferred = modelHint(provider, model)?.defaultEffort;
  return {
    supportsThinking: auto.supportsThinking,
    effortVariants: auto.efforts.map(effort => ({ effort })),
    defaultEffort: preferred && auto.efforts.includes(preferred) ? preferred : undefined,
    thinkingLevel: undefined,
    thinkingBudget: undefined,
  };
}

// Apply only when picking a new primary. Reopening an editor, polling the
// gateway or returning to the original target must preserve saved overrides.
export function primarySettings(model: string, provider?: Upstream, cap?: ModelCapabilityRecord, original?: Slot) {
  const first = original?.targets[0];
  if (original && first && first.upstreamId === provider?.id && (first.model || provider.defaultModel) === model) {
    const { maxTokens, maxOutputTokens, supportsThinking, effortVariants, defaultEffort, thinkingLevel, thinkingBudget } = original;
    return { maxTokens, maxOutputTokens, supportsThinking, effortVariants, defaultEffort, thinkingLevel, thinkingBudget };
  }
  const { maxTokens, maxOutputTokens } = lookupModelDefaults(model, provider);
  return { maxTokens, maxOutputTokens, ...thinkingDefaults(model, cap, provider) };
}
