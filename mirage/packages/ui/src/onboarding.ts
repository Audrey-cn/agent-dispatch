import { parseModelEffort } from '../../core/src/sanitizer/effort';
import type { Routes, Slot, Upstream } from './api/client';
import { auxiliaryRoles, isGroup } from './orchestration';
import { loopbackUrl } from './provider-maintenance';

const paths = ['welcome', 'models', 'import', 'dispatch', 'dispatch-models'] as const;
export type GuidePath = typeof paths[number];
export type GuideMode = 'hidden' | 'modal' | 'minimized' | 'provider' | 'slot' | 'import' | 'advance' | 'ready';
export interface Guide { mode: GuideMode; path: GuidePath; fresh: boolean }
export type GuideAction = 'models' | 'import' | 'dispatch' | 'later' | 'skip' | 'resume' |
  'test' | 'api' | 'clients' | 'finish' | 'return-dispatch' | 'back';

const seen = 'mirage-welcome-seen';
const pending = 'mirage-setup-path';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

// Persist an intent only. Reloading never reconstructs secrets, opens an editor,
// starts an import or assumes the user's previous configuration is still valid.
export function initialGuide(storage: Store): Guide {
  const saved = storage.getItem(pending);
  const path = paths.find(p => p === saved);
  if (path) return {mode:'minimized', path, fresh:false};
  const fresh = storage.getItem(seen) !== '1';
  return {mode:fresh ? 'modal' : 'hidden', path:'welcome', fresh};
}

export function saveGuide(storage: Store, path: GuidePath | null) {
  storage.setItem(seen, '1');
  if (path) storage.setItem(pending, path);
  else storage.removeItem(pending);
}

export function afterGuideForm(previous: Guide, saved: boolean): Guide {
  if (!['slot','provider','import'].includes(previous.mode)) return previous;
  return {...previous, mode:saved ? 'advance' : 'minimized',
    path:saved && previous.path === 'import' ? 'models' : previous.path};
}

export function providerReady(p: Upstream) {
  return p.enabled && !p.repair && /^https?:\/\//i.test(p.baseUrl) && URL.canParse(p.baseUrl) &&
    (p.hasApiKey || (p.allowUnauthenticated && loopbackUrl(p.baseUrl)));
}

export interface ModelProgress {
  step: 'provider' | 'repair' | 'slot' | 'ready';
  provider?: Upstream;
  slot?: Slot;
}

// Local configuration is distinct from a successful request. Dispatch still
// checks the authoritative list of eligible direct routes before any grant.
export function modelProgress(providers: Upstream[], routes: Routes, dispatch = false, selected?: string): ModelProgress {
  const usable = providers.filter(p => providerReady(p) && (!dispatch || (p.apiKeyCount ?? 1) <= 1));
  if (!usable.length) {
    const repair = providers.find(p => !providerReady(p));
    return repair ? {step:'repair', provider:repair} : {step:'provider'};
  }
  const ids = new Set(usable.map(p => p.id));
  const slots = routes.slots.filter(slot => {
    const primary = slot.targets[0];
    if (!slot.slotId || !primary?.model.trim() || !ids.has(primary.upstreamId)) return false;
    if (dispatch) return !isGroup(slot) && !parseModelEffort(slot.slotId).effort &&
      (!slot.topologyId || slot.topologyId === 'direct') && /^[!-~]{1,256}$/.test(primary.model) &&
      !parseModelEffort(primary.model).effort;
    return !isGroup(slot) || auxiliaryRoles(slot).every(({target}) => target.model.trim() && ids.has(target.upstreamId));
  });
  const slot = slots.find(s => s.slotId === selected) ?? slots.find(s => s.slotId === routes.defaultSlotId) ?? slots[0];
  return slot ? {step:'ready',slot} : {step:'slot',provider:usable.length === 1 ? usable[0] : undefined};
}
