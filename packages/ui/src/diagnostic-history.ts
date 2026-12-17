import type { GlobalDiagnosticsReport } from './api/client';

type ScanSummary = Pick<GlobalDiagnosticsReport, 'checkedAt' | 'durationMs' | 'summary'>;

// Only store the acknowledgement and aggregate counts. Full results can include
// local paths, key hints, provider responses and revision-bound actions.
export type HealthHistory = { last?: ScanSummary };

export function healthKey(baseUrl: string) {
  return 'dispatch-health-v1:' + (URL.canParse(baseUrl) ? new URL(baseUrl).origin : 'invalid');
}

export function readHealthHistory(key: string): HealthHistory | null {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (data?.confirmed !== true) return null;
    const { at, durationMs, errors, warnings, ok } = data;
    if (![at, durationMs, errors, warnings, ok].every(n => Number.isSafeInteger(n) && n >= 0)
      || at > 8.64e15) return {};
    return { last: { checkedAt: new Date(at).toISOString(), durationMs, summary: { errors, warnings, ok } } };
  } catch { return null; }
}

export function rememberHealth(key: string, report?: GlobalDiagnosticsReport) {
  try {
    const counts = report?.summary;
    localStorage.setItem(key, JSON.stringify({
      confirmed: true, at: report && Date.parse(report.checkedAt), durationMs: report?.durationMs,
      errors: counts?.errors, warnings: counts?.warnings, ok: counts?.ok,
    }));
  } catch { /* The open session still retains the result when storage is unavailable. */ }
}
