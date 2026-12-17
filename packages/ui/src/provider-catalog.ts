import { enrolledHints, modelHint } from '../../core/src/router/model-defaults';
import type { DiscoveredModel, Upstream } from './api/client';
import { findProviderPreset, PROVIDER_PRESETS, type ProviderPreset } from './presets';

export const presetFamilies = new Map<string, ProviderPreset[]>();
for (const item of PROVIDER_PRESETS) {
  const family = item.family ?? item.id;
  const variants = presetFamilies.get(family) ?? [];
  variants.push(item);
  presetFamilies.set(family, variants);
}

export function presetLabel(p: ProviderPreset, zh: boolean) {
  const name = zh ? p.nameZh : p.nameEn;
  const tag = zh ? p.tagZh : p.tagEn;
  return !tag || name.toLowerCase().includes(tag.toLowerCase()) ? name : name + ' · ' + tag;
}

export function providerCatalog(draft: Upstream | null, fetched: DiscoveredModel[], manual: string[]) {
  const list = new Map(fetched.map(m => [m.id, m]));
  const add = (id: string, category: string) => {
    if (!list.has(id)) list.set(id, {id, displayName:id, category, isNoise:false});
  };
  for (const id of manual) add(id, 'manual');
  if (draft) for (const id of findProviderPreset(draft)?.suggestedModels ?? []) add(id, 'preset');
  return [...list.values()];
}

// Explicit enrollment is the boundary for retaining model metadata.
// A refresh can lower a configured ceiling, but must not enlarge it.
export function enrollModels(draft: Upstream, ids: string[], fetched: DiscoveredModel[]): Upstream {
  const byId = new Map(fetched.map(m => [m.id, m.hint]));
  const hints = Object.fromEntries(ids.map(id => {
    const previous = modelHint(draft,id);
    const next = { ...previous };
    const hint = byId.get(id);
    for (const key of ['maxTokens','maxOutputTokens'] as const) {
      if (hint?.[key] !== undefined) next[key] = Math.min(next[key] ?? Infinity, hint[key]);
    }
    if (next.maxTokens && next.maxOutputTokens) next.maxOutputTokens = Math.min(next.maxTokens, next.maxOutputTokens);
    return [id,next];
  }));
  return {
    ...draft, enabledModels: ids.length ? ids : undefined,
    defaultModel: draft.defaultModel && ids.includes(draft.defaultModel) ? draft.defaultModel : ids[0],
    modelHints: enrolledHints(ids, hints),
  };
}
