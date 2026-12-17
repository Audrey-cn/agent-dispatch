import { useCallback, useEffect, useMemo, useState } from 'react';
import { History, Loader2, RefreshCw, Trash2, X } from 'lucide-react';
import type { DispatchAdminClient } from '../api/client';
import { useI18n } from '../i18n';
import { ModalBackdrop } from './ModalBackdrop';
import './history-browser.css';

type HistoryEntry = {
  id: string;
  timestamp: string;
  slotId: string;
  upstreamId: string;
  targetModel: string;
  statusCode: number;
  totalMs: number;
  tokens?: number;
  failovers: number;
};

type HistoryData = {
  days: number;
  entries: HistoryEntry[];
};

const DAY_OPTIONS = [0, 1, 7, 30];

const PAGE_SIZE = 50;

function toLocalDateKey(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function fmtTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function HistoryBrowser({ client }: { client: DispatchAdminClient }) {
  const zh = useI18n().lang === 'zh';
  const t = (en: string, cn: string) => (zh ? cn : en);

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<HistoryData>({ days: 0, entries: [] });

  const [dateFilter, setDateFilter] = useState('');
  const [slotFilter, setSlotFilter] = useState('');
  const [upstreamFilter, setUpstreamFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const [confirmShorten, setConfirmShorten] = useState<number | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.history();
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const slots = useMemo(() => {
    const s = new Set<string>();
    for (const e of data.entries) s.add(e.slotId);
    return Array.from(s).sort();
  }, [data.entries]);

  const upstreams = useMemo(() => {
    const s = new Set<string>();
    for (const e of data.entries) s.add(e.upstreamId);
    return Array.from(s).sort();
  }, [data.entries]);

  const dates = useMemo(() => {
    const s = new Set<string>();
    for (const e of data.entries) {
      const k = toLocalDateKey(e.timestamp);
      if (k) s.add(k);
    }
    return Array.from(s).sort().reverse();
  }, [data.entries]);

  const filtered = useMemo(() => {
    return data.entries.filter((e) => {
      if (dateFilter && toLocalDateKey(e.timestamp) !== dateFilter) return false;
      if (slotFilter && e.slotId !== slotFilter) return false;
      if (upstreamFilter && e.upstreamId !== upstreamFilter) return false;
      if (statusFilter && String(e.statusCode) !== statusFilter) return false;
      if (modelFilter && !e.targetModel.toLowerCase().includes(modelFilter.toLowerCase())) return false;
      return true;
    });
  }, [data.entries, dateFilter, slotFilter, upstreamFilter, statusFilter, modelFilter]);

  const shown = filtered.slice(0, limit);

  const applyDays = async (next: number) => {
    if (next === data.days) return;
    if (next < data.days) {
      setConfirmShorten(next);
      return;
    }
    await doSetDays(next);
  };

  const doSetDays = async (next: number) => {
    setBusy(true);
    setError(null);
    try {
      const res = await client.setHistoryDays(next);
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setConfirmShorten(null);
    }
  };

  const doClear = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await client.clearHistory();
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setConfirmClear(false);
    }
  };

  const close = useCallback(() => {
    setOpen(false);
    setConfirmShorten(null);
    setConfirmClear(false);
    setError(null);
    setDateFilter('');
    setSlotFilter('');
    setUpstreamFilter('');
    setStatusFilter('');
    setModelFilter('');
    setLimit(PAGE_SIZE);
  }, []);

  return (
    <>
      <button
        type="button"
        className="secondary-button open-history"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        <History size={15} aria-hidden="true" />
        <span>{t('History', '历史')}</span>
      </button>

      {open && (
        <ModalBackdrop close={close}>
          <section
            role="dialog"
            aria-modal="true"
            aria-label={t('History', '历史')}
            className="rh-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="rh-head">
              <h3 className="rh-title">{t('Request History', '请求历史')}</h3>
              <button type="button" className="icon-button" onClick={close} aria-label={t('Close', '关闭')}>
                <X size={15} aria-hidden="true" />
              </button>
            </header>

            <p className="rh-note">
              {t(
                'Stored locally on this machine only. Opt-in. Retains at most 2000 entries. No message content is saved. Changes apply immediately.',
                '开启后仅在本机保留最近 2,000 条请求的时间、路由与用量，不保存消息内容。更改立即生效。',
              )}
            </p>

            <div className="rh-toolbar">
              <label className="rh-field">
                <span>{t('Retention', '保留')}</span>
                <select
                  className="rh-select"
                  value={data.days}
                  disabled={busy || loading || confirmClear || confirmShorten !== null}
                  onChange={(e) => void applyDays(Number(e.target.value))}
                >
                  {DAY_OPTIONS.map((d) => (
                    <option key={d} value={d}>
                      {d === 0 ? t('Off', '关闭') : t(`${d} day${d > 1 ? 's' : ''}`, `${d} 天`)}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="icon-button"
                onClick={() => void load()}
                disabled={loading || busy}
                aria-label={t('Refresh', '刷新')}
              >
                {loading ? (
                  <Loader2 size={15} className="rh-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw size={15} aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                className="icon-button rh-danger"
                onClick={() => setConfirmClear(true)}
                disabled={busy || loading || confirmShorten !== null || data.entries.length === 0}
                aria-label={t('Clear history', '清空历史')}
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </div>

            {error && (
              <div className="rh-error" role="alert">
                {error}
              </div>
            )}

            <div className="rh-filters">
              <select
                className="rh-select"
                aria-label={t('Date', '日期')}
                value={dateFilter}
                onChange={(e) => {
                  setDateFilter(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t('All dates', '全部日期')}</option>
                {dates.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>

              <select
                className="rh-select"
                aria-label={t('Slot', '槽位')}
                value={slotFilter}
                onChange={(e) => {
                  setSlotFilter(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t('All slots', '全部槽位')}</option>
                {slots.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>

              <select
                className="rh-select"
                aria-label={t('Provider', '供应商')}
                value={upstreamFilter}
                onChange={(e) => {
                  setUpstreamFilter(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t('All upstreams', '全部上游')}</option>
                {upstreams.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>

              <select
                className="rh-select"
                aria-label={t('Status', '状态')}
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t('All status', '全部状态')}</option>
                {Array.from(new Set(data.entries.map((entry) => entry.statusCode)))
                  .sort((a, b) => a - b)
                  .map((code) => (
                    <option value={code} key={code}>
                      {code}
                    </option>
                  ))}
              </select>

              <input
                className="rh-input"
                type="text"
                placeholder={t('Model contains', '模型包含')}
                aria-label={t('Model', '模型')}
                value={modelFilter}
                onChange={(e) => {
                  setModelFilter(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              />
            </div>

            <div className="rh-table-wrap">
              <table className="rh-table">
                <thead>
                  <tr>
                    <th>{t('Time', '时间')}</th>
                    <th>{t('Slot', '槽位')}</th>
                    <th>{t('Upstream', '上游')}</th>
                    <th>{t('Model', '模型')}</th>
                    <th>{t('Status', '状态')}</th>
                    <th>{t('ms', '毫秒')}</th>
                    <th>{'Tokens'}</th>
                    <th>{t('Failovers', '备援次数')}</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && shown.length === 0 && (
                    <tr>
                      <td colSpan={8} className="rh-empty">
                        <Loader2 size={15} className="rh-spin" aria-hidden="true" />
                      </td>
                    </tr>
                  )}
                  {!loading && shown.length === 0 && (
                    <tr>
                      <td colSpan={8} className="rh-empty">
                        {t('No entries', '暂无记录')}
                      </td>
                    </tr>
                  )}
                  {shown.map((e) => (
                    <tr key={e.id}>
                      <td>{fmtTime(e.timestamp)}</td>
                      <td>{e.slotId}</td>
                      <td>{e.upstreamId}</td>
                      <td className="rh-model">{e.targetModel}</td>
                      <td>
                        <span
                          className={e.statusCode >= 400 ? 'rh-badge rh-badge-bad' : 'rh-badge rh-badge-ok'}
                        >
                          {e.statusCode}
                        </span>
                      </td>
                      <td>{Math.round(e.totalMs).toLocaleString()}</td>
                      <td>{e.tokens ?? '—'}</td>
                      <td>{e.failovers}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {filtered.length > shown.length && (
              <div className="rh-more">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setLimit((l) => l + PAGE_SIZE)}
                >
                  {t('Show more', '显示更多')} ({filtered.length - shown.length})
                </button>
              </div>
            )}

            {confirmShorten !== null && (
              <div className="rh-confirm">
                <p>
                  {confirmShorten === 0
                    ? t(
                        'Turning history off will delete all saved entries.',
                        '关闭后将删除全部已保存的历史记录。',
                      )
                    : t(
                        'Shortening retention will permanently delete older entries. Continue?',
                        '缩短保留期将永久删除较早的记录，是否继续？',
                      )}
                </p>
                <div className="rh-confirm-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setConfirmShorten(null)}
                    disabled={busy}
                  >
                    {t('Cancel', '取消')}
                  </button>
                  <button
                    type="button"
                    className="secondary-button rh-danger-fill"
                    onClick={() => void doSetDays(confirmShorten)}
                    disabled={busy}
                  >
                    {busy ? (
                      <Loader2 size={15} className="rh-spin" aria-hidden="true" />
                    ) : (
                      t('Confirm', '确认')
                    )}
                  </button>
                </div>
              </div>
            )}

            {confirmClear && (
              <div className="rh-confirm">
                <p>
                  {t(
                    'This will permanently delete all history entries. This cannot be undone.',
                    '这将永久删除所有历史记录，且无法撤销。',
                  )}
                </p>
                <div className="rh-confirm-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setConfirmClear(false)}
                    disabled={busy}
                  >
                    {t('Cancel', '取消')}
                  </button>
                  <button
                    type="button"
                    className="secondary-button rh-danger-fill"
                    onClick={() => void doClear()}
                    disabled={busy}
                  >
                    {busy ? <Loader2 size={15} className="rh-spin" aria-hidden="true" /> : t('Clear', '清空')}
                  </button>
                </div>
              </div>
            )}
          </section>
        </ModalBackdrop>
      )}
    </>
  );
}
