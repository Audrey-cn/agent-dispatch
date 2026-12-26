import { CheckCircle2, ChevronRight, CircleAlert, CircleX } from 'lucide-react';
import type { RecordEntry } from '../../api/client';
import { useI18n } from '../../i18n.js';
import { recordOutputTokPerSec, recordThinkingEffort, requestResult } from './analyze';
import { compact, duration, guardCount } from './constants';

export function RequestRow({
  record: r,
  selected,
  open,
}: {
  record: RecordEntry;
  selected: boolean;
  open: () => void;
}) {
  const speed = recordOutputTokPerSec(r);
  const effort = recordThinkingEffort(r);
  const { lang, t } = useI18n();
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  const date = new Date(r.timestamp);
  const result = requestResult(r, lang);
  const Icon = result.tone === 'ok' ? CheckCircle2 : result.tone === 'error' ? CircleX : CircleAlert;
  const guards = guardCount(r);
  return (
    <button
      type="button"
      className="feed-row request-columns"
      aria-haspopup="dialog"
      aria-current={selected ? 'true' : undefined}
      onClick={open}
    >
      <time dateTime={r.timestamp} title={date.toLocaleString(locale)}>
        {date.toLocaleTimeString(locale, { hour12: false })}
        {date.toDateString() !== new Date().toDateString() && (
          <small>{date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}</small>
        )}
      </time>
      <span className="request-model">
        <strong title={r.targetModel}>{r.targetModel || r.slotId}</strong>
        <small title={[r.clientName, r.upstreamName, r.slotId].filter(Boolean).join(' · ')}>
          {r.clientName && r.clientName + ' · '}{r.upstreamName} · {r.slotId}{effort && ' · ' + effort}
        </small>
      </span>
      <span className={'request-result request-' + result.tone}>
        <span>
          <Icon size={14} />
          HTTP {r.statusCode}
        </span>
        <small title={result.label}>{result.label}</small>
      </span>
      <span className="request-tokens" title={r.usage?.totalTokenCount.toLocaleString()}>
        {r.usage ? compact(r.usage.totalTokenCount) : '—'}
        {guards > 0 && <small>{lang === 'zh' ? guards + ' 项守护' : guards + ' guarded'}</small>}
      </span>
      <span className="request-duration" title={Math.round(r.totalMs) + ' ' + t.inspector.ms}>
        {duration(r.totalMs)}
        {speed !== undefined && <small>{speed} tok/s</small>}
      </span>
      <ChevronRight size={16} aria-label={t.inspector.detail} />
    </button>
  );
}
