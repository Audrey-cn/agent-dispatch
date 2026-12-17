import { useState } from 'react';
import type { Upstream } from '../../api/client';

export function useSectionDraft<T extends Record<string, string>>(saved: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const field = (name: keyof T) => (value: string) => {
    setEdits(previous => ({ ...previous, [name]: value }));
  };
  return {
    value: { ...saved, ...edits },
    changed: Object.keys(edits).some(key => edits[key] !== saved[key]),
    field,
    reset: () => setEdits({}),
  };
}

type Choice = { mode: string; upstreamId: string; model: string };

export function readyProvider(upstream: Upstream) {
  return upstream.enabled && upstream.hasApiKey && !upstream.repair;
}

export function missingRoute(choice: Choice, providers: Upstream[]) {
  if (choice.mode !== 'custom') return false;
  const provider = providers.find(p => p.id === choice.upstreamId && readyProvider(p));
  return !provider || !(choice.model.trim() || provider.defaultModel || provider.enabledModels?.[0]);
}

// The API preserves omitted fields. Send empty strings to remove a previous pin.
function target({ mode, upstreamId, model }: Choice) {
  return mode === 'custom' ? { mode, upstreamId, model: model.trim() } : { mode, upstreamId: '', model: '' };
}

export function imagePatch(image: Choice) {
  return { version: 1, image: target(image) };
}

export function routingPatch(fast: Choice, browser: Choice, research: Choice) {
  return { version: 1, fast: target(fast), subagents: { browser: target(browser), research: target(research) } };
}
