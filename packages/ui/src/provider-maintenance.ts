import type { Upstream } from './api/client';

export function copyProvider(u: Upstream, name: string): Upstream {
  const repair = [...(u.repair ?? [])];
  if (u.baseUrl.includes('?')) repair.push('query');
  for (const key of Object.keys(u.customHeaders ?? {})) repair.push('header:' + key);
  if (!u.allowUnauthenticated) repair.push('apiKey');
  return {
    id: 'upstream-' + crypto.randomUUID(), name, protocol: u.protocol,
    baseUrl: u.baseUrl.split('?')[0]!, defaultModel: u.defaultModel,
    enabledModels: u.enabledModels, networkMode: u.networkMode,
    sanitizer: { ...u.sanitizer }, anthropicVersion: u.anthropicVersion,
    ttfbTimeoutMs: u.ttfbTimeoutMs, streamIdleTimeoutMs: u.streamIdleTimeoutMs,
    continuationMode: u.continuationMode, thoughtPolicy: u.thoughtPolicy, maxThoughtChars: u.maxThoughtChars,
    apiKeyMasked: '', hasApiKey: false, enabled: false,
    repair: [...new Set(repair)], allowUnauthenticated: u.allowUnauthenticated,
  };
}

export function loopbackUrl(address: string) {
  if (!URL.canParse(address)) return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname);
}

export async function checkBatch(providers: Upstream[], check: (item: Upstream) => Promise<boolean>) {
  const failed: string[] = [];
  const queue = providers.values();
  async function worker() {
    for (const item of queue) {
      if (!await check(item).catch(() => false)) failed.push(item.id);
    }
  }
  await Promise.all(Array.from({length: Math.min(providers.length, 3)}, worker));
  return failed;
}
