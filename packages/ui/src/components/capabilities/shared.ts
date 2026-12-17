import type { NetworkAdvice, WebSearchTestResult } from '../../api/client';

export type SectionKey = 'fallbacks' | 'search' | 'image' | 'guard' | 'network' | 'fast' | 'attachments';

export type GuardDraft = { maxThoughtChars: number; streamIdleTimeoutSec: number };

export type GuardOverride = { maxThoughtChars?: number; streamIdleTimeoutSec?: number };

export type NetResult = { ok: boolean; latencyMs: number; advice?: NetworkAdvice; error?: string; note?: string };

export type SearchModalState = { result?: WebSearchTestResult; error?: string };
