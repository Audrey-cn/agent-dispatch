import type { SlotProbeReport } from './slot-probe';

export interface ProbeSummary {
  at: number;
  text: 'ok' | 'empty' | 'error';
  image: 'native' | 'relay' | 'unverified' | 'skipped' | 'error';
}

export function summarizeProbe(report: SlotProbeReport): ProbeSummary {
  const { text, vision } = report;
  const status = 'skipped' in vision ? undefined : vision.result?.capabilities?.visionStatus;
  return {
    at: Date.now(),
    text: !text.result?.ok ? 'error' : text.result.replyPreview?.trim() || text.result.capabilities?.toolCallSupported ? 'ok' : 'empty',
    image: 'skipped' in vision ? 'skipped' : !vision.result?.ok ? 'error'
      : status === 'native_verified' ? 'native' : status === 'relayed_verified' ? 'relay' : 'unverified',
  };
}

// This is a last-test label only, never a capability or a routing input.
// Persist no prompts, replies, provider addresses, slot names or keys.
const storageName = 'dispatch-slot-tests-v1';
function readSummaries(): [string, ProbeSummary][] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageName) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(entry => Array.isArray(entry) &&
      typeof entry[0] === 'string' && /^[0-9a-f]{64}$/.test(entry[0]) && Number.isSafeInteger(entry[1]?.at) &&
      ['ok','empty','error'].includes(entry[1].text) &&
      ['native','relay','unverified','skipped','error'].includes(entry[1].image)).slice(0, 64) : [];
  } catch { return []; }
}
export function previousProbe(key?: string) {
  if (key) return readSummaries().find(([id]) => id === key)?.[1];
}
export function rememberProbe(key: string | undefined, summary: ProbeSummary) {
  if (!key || !/^[0-9a-f]{64}$/.test(key)) return;
  try {
    const list = readSummaries().filter(([id]) => id !== key);
    localStorage.setItem(storageName, JSON.stringify([[key, summary], ...list.slice(0, 63)]));
  } catch { /* Private browsing and full storage still allow live checks. */ }
}
export function probeLabel(item: ProbeSummary, zh: boolean) {
  const text = { ok: '文字通过', empty: '文字待确认', error: '文字失败' };
  const image = { native: '识图通过', relay: '代读通过', skipped: '图片跳过', unverified: '识图待确认', error: '识图失败' };
  const textEn = { ok: 'Text passed', empty: 'Text unclear', error: 'Text failed' };
  const imageEn = { native: 'Vision passed', relay: 'Relay passed', skipped: 'Image skipped', unverified: 'Vision unclear', error: 'Vision failed' };
  return (zh ? text : textEn)[item.text] + ' · ' + (zh ? image : imageEn)[item.image];
}

// Keep the full result in the accessible name and details. The card has room
// for one line even when the group test action is beside it.
export function shortProbeLabel(item: ProbeSummary, zh: boolean) {
  if (item.text === 'error') return zh ? '文字失败' : 'Text failed';
  if (item.text === 'ok' && (item.image === 'native' || item.image === 'relay')) {
    return zh ? '图文通过' : 'Both passed';
  }
  if (zh) return probeLabel(item, true);
  const text = item.text === 'ok' ? 'Text ✓' : 'Text ?';
  const image = { native: 'Vision ✓', relay: 'Relay ✓', skipped: 'Image –', unverified: 'Vision ?', error: 'Vision ✕' };
  return text + ' · ' + image[item.image];
}
