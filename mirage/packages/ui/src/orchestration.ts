import { automaticContext, getAuxiliaryRoles, LEGACY_CONTEXT, LEGACY_OUTPUT } from '../../core/src/router/group-context';
import type { AuxiliaryRole, Routes, Slot, Upstream } from './api/client';

export const isGroup = (s: Slot) => s.kind === 'orchestrator' || Boolean(s.synergy?.enabled);

// Older files use one target per role. Follow the gateway's precedence, including explicit [].
export function auxiliaryRoles(slot: Slot): AuxiliaryRole[] {
  return getAuxiliaryRoles(slot.synergy);
}

// Older group editors always saved 64K / 8K, regardless of the selected models.
// Preserve imported limits and any explicitly pinned window, including a manual 64K.
export function usesAutoContext(slot: Slot) {
  return slot.autoContext ?? (slot.maxTokens === LEGACY_CONTEXT && slot.maxOutputTokens === LEGACY_OUTPUT);
}

export function groupContext(slot: Slot, upstreams: Upstream[] = []) {
  return usesAutoContext(slot) ? automaticContext(slot, upstreams) : slot.maxTokens;
}

export function saveGroupDraft(
  routes: Routes,
  origin: string,
  draft: Slot,
  upstreams: Upstream[] = [],
): Routes {
  const slot: Slot = {
    ...draft,
    kind: 'orchestrator',
    autoContext: usesAutoContext(draft),
    maxTokens: groupContext(draft, upstreams),
    synergy: { enabled: true, auxiliaryRoles: auxiliaryRoles(draft) },
  };
  return {
    ...routes,
    defaultSlotId:
      !routes.defaultSlotId || routes.defaultSlotId === origin ? slot.slotId : routes.defaultSlotId,
    slots: origin ? routes.slots.map((s) => (s.slotId === origin ? slot : s)) : [...routes.slots, slot],
  };
}
