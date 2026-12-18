import type { NetworkAdvice, Upstream, WebSearchTestResult } from '../../api/client';

export type SectionKey = 'fallbacks' | 'search' | 'image' | 'guard' | 'network' | 'fast' | 'attachments';

export type GuardDraft = { maxThoughtChars?: number; streamIdleTimeoutSec?: number };

// An absent value selects adaptive limits. An explicit zero turns that guard off.
export function guardDraft(u: Upstream): GuardDraft {
  return {
    maxThoughtChars: u.maxThoughtChars,
    streamIdleTimeoutSec: u.streamIdleTimeoutMs === undefined ? undefined : u.streamIdleTimeoutMs / 1000,
  };
}

export function withGuardDraft(u: Upstream, draft: GuardDraft, responsive = false): Upstream {
  const { maxThoughtChars: _m, streamIdleTimeoutMs: _s, thoughtPolicy: _p, ...rest } = u;
  return {
    ...rest,
    ...(responsive ? { thoughtPolicy: 'responsive' as const } : {}),
    ...(draft.maxThoughtChars !== undefined ? { maxThoughtChars: Math.max(0, Math.round(draft.maxThoughtChars)) } : {}),
    ...(draft.streamIdleTimeoutSec !== undefined ? { streamIdleTimeoutMs: Math.max(0, Math.round(draft.streamIdleTimeoutSec * 1000)) } : {}),
  };
}

export type NetResult = { ok: boolean; latencyMs: number; advice?: NetworkAdvice; error?: string; note?: string };

export type SearchModalState = { result?: WebSearchTestResult; error?: string };
