import { automaticContext, automaticOutput, getAuxiliaryRoles, LEGACY_CONTEXT, LEGACY_OUTPUT } from '../../core/src/router/group-context';
import type { AuxiliaryRole, Routes, Slot, Upstream } from './api/client';

export const isGroup = (s: Slot) => s.kind === 'orchestrator' || Boolean(s.synergy?.enabled);

export function reorderCatalog(slots: Slot[], fromId: string, toId: string) {
  const from = slots.findIndex(slot => slot.slotId === fromId);
  const to = slots.findIndex(slot => slot.slotId === toId);
  if (from < 0 || to < 0 || from === to) return slots;
  const ordered = slots.slice();
  ordered.splice(to, 0, ...ordered.splice(from, 1));
  return ordered;
}

// Single-slot visionFallback and group vision roles are mutually exclusive on
// disk. Carry the same latest-turn relay into the editor, without issuing a call.
export function asGroupDraft(single: Slot): Slot {
  if (isGroup(single)) return single;
  const { visionFallback, inheritVision: _vision, inheritFailure: _failure, ...slot } = single;
  const roles: AuxiliaryRole[] = visionFallback
    ? [{ id: 'fallback', kind: 'vision', target: visionFallback, visionMode: 'relay', visionScope: 'latest' }]
    : [];
  return {
    ...slot,
    kind: 'orchestrator',
    // A single-slot 64K window isn't evidence of legacy automatic sizing.
    autoContext: slot.autoContext ?? false,
    synergy: { enabled: true, auxiliaryRoles: roles },
  };
}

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

export const CONTEXT_WINDOW_PRESETS = [65_536, 90_000, 128_000, 200_000] as const;

export function uniqueSlotId(model: string, slots: readonly Pick<Slot, 'slotId'>[], ignoreSlotId = ''): string {
  const base = model.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `model-${Date.now()}`;
  const taken = new Set(slots.filter(s => s.slotId !== ignoreSlotId).map(s => s.slotId));
  let id = base;
  let n = 2;
  while (taken.has(id)) id = `${base}-${n++}`;
  return id;
}

export function resolveEditedSlotId(params: {
  origin: string;
  draftSlotId: string;
  slotIdTouched: boolean;
  initialModel: string;
  nextModel: string;
  slots: readonly Pick<Slot, 'slotId'>[];
}): string {
  const { origin, draftSlotId, slotIdTouched, initialModel, nextModel, slots } = params;
  if (slotIdTouched) return draftSlotId.trim();
  if (!origin) return uniqueSlotId(nextModel, slots);
  const prev = initialModel.trim().toLowerCase();
  const next = nextModel.trim().toLowerCase();
  if (!next || prev === next) return origin;
  return uniqueSlotId(nextModel, slots, origin);
}

export function applyContextWindow<T extends Pick<Slot, 'maxTokens' | 'maxOutputTokens' | 'autoContext'>>(
  slot: T,
  maxTokens: number,
): T {
  const safeMax = Math.max(2_048, Math.floor(maxTokens));
  const maxAllowedOutput = Math.floor(safeMax / 2);
  const nextOutput =
    slot.maxOutputTokens > maxAllowedOutput
      ? Math.max(1_024, maxAllowedOutput)
      : slot.maxOutputTokens;
  return {
    ...slot,
    ...(slot.autoContext !== undefined || 'autoContext' in slot ? { autoContext: false } : {}),
    maxTokens: safeMax,
    maxOutputTokens: nextOutput,
  };
}

export function saveGroupDraft(
  routes: Routes,
  origin: string,
  draft: Slot,
  upstreams: Upstream[] = [],
): Routes {
  const context = groupContext(draft, upstreams);
  const slot: Slot = {
    ...draft,
    kind: 'orchestrator',
    autoContext: usesAutoContext(draft),
    maxTokens: context,
    maxOutputTokens: usesAutoContext(draft) ? automaticOutput(draft, upstreams, context) : draft.maxOutputTokens,
    synergy: { enabled: true, auxiliaryRoles: auxiliaryRoles(draft) },
  };
  return {
    ...routes,
    defaultSlotId:
      !routes.defaultSlotId || routes.defaultSlotId === origin ? slot.slotId : routes.defaultSlotId,
    slots: origin ? routes.slots.map((s) => (s.slotId === origin ? slot : s)) : [...routes.slots, slot],
  };
}

export function parseTokenShorthand(raw: string): number | undefined {
  const value = raw.trim().replace(/[_,]/g, '');
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(value);
  if (!match || (!match[2] && value.includes('.'))) return undefined;
  const amount = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  const binary = [4, 8, 16, 32, 64, 128, 256, 512].includes(amount);
  const scale = suffix === 'm' ? 1_000_000 : suffix === 'k' ? (binary ? 1024 : 1000) : 1;
  const tokens = Math.round(amount * scale);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}
