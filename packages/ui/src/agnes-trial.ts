import type { Sanitizer, Upstream } from './api/client';

export const AGNES_MODEL = 'agnes-3.0-flash';
const endpoint = 'https://apihub.agnes-ai.com/v1';

// Create a new record from public settings only. Never clone another provider's credentials.
export function newProviderDraft(
  providers: readonly Pick<Upstream, 'id'>[], defaults: Sanitizer, trial = false,
): Upstream {
  let suffix = Date.now();
  while (providers.some(p => p.id === `upstream-${suffix}`)) suffix++;
  return {
    id: `upstream-${suffix}`, name: trial ? 'Agnes AI' : '', protocol: 'openai',
    baseUrl: trial ? endpoint : '', apiKey: '', apiKeyMasked: '', hasApiKey: false,
    enabled: true, sanitizer: { ...defaults },
    ...(trial ? { enabledModels: [AGNES_MODEL] } : {}),
  };
}

export function isTrialEndpoint(draft: Pick<Upstream, 'protocol' | 'baseUrl'>): boolean {
  return draft.protocol === 'openai' && draft.baseUrl === endpoint;
}

export type TrialMode = 'ready' | 'filled' | 'edited';

export function trialMode(
  draft: Upstream | null, initial: Upstream | null, selected: Record<string, string>,
  pending: boolean,
): TrialMode | null {
  // Only an unsaved, newly-created provider has an initial draft. React edits replace
  // that object, so we can detect a changed key without reading the key itself.
  if (!draft || !initial) return null;
  if (initial.enabledModels?.includes(AGNES_MODEL) && isTrialEndpoint(draft) && AGNES_MODEL in selected) {
    return 'filled';
  }
  return draft === initial && !pending && !draft.enabledModels && !Object.keys(selected).length
    ? 'ready' : 'edited';
}
