import type { Effort, ModelCapabilityRecord } from './api/client';
import { lookupModelDefaults, type ThinkingMode } from '../../core/src/router/model-defaults';
export { lookupModelDefaults, type ModelDefaults, type ThinkingMode } from '../../core/src/router/model-defaults';

/**
 * Combines live probed capability records with curated model defaults to determine
 * the exact thinking tiers appropriate for this model (none / 2-tier toggle / multi-tier levels).
 */
export function resolveAutoThinkingTiers(
  modelId: string,
  cap?: ModelCapabilityRecord,
): { supportsThinking: boolean; mode: ThinkingMode; efforts: Effort[]; source: 'probe' | 'preset' } {
  const d = lookupModelDefaults(modelId);
  if (cap && !cap.imageOnly) {
    if (!cap.supportsThinking) {
      return { supportsThinking: false, mode: 'none', efforts: [], source: 'probe' };
    }
    if (cap.respectsThinkingBudget === false) {
      return { supportsThinking: true, mode: 'toggle', efforts: ['low', 'high'], source: 'probe' };
    }
    if (cap.respectsThinkingBudget === true) {
      return { supportsThinking: true, mode: 'levels', efforts: ['low', 'medium', 'high', 'max'], source: 'probe' };
    }
    return {
      supportsThinking: true,
      mode: d.thinkingMode === 'none' ? 'toggle' : d.thinkingMode,
      efforts: d.recommendedEfforts.length ? d.recommendedEfforts : ['low', 'high'],
      source: 'probe',
    };
  }
  return {
    supportsThinking: d.supportsThinking,
    mode: d.thinkingMode,
    efforts: d.recommendedEfforts,
    source: 'preset',
  };
}
