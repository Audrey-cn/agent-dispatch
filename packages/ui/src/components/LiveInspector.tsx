import { useEffect, useRef, useState } from 'react';
import { FolderCog, Radio } from 'lucide-react';
import type { DispatchAdminClient, RecordEntry, RedactedErrorLogEntry, StatsPeriod, UsageStats } from '../api/client';
import { HistoryBrowser } from './HistoryBrowser';
import { UsageBudgetPanel } from './UsageBudgetPanel';
import { useI18n } from '../i18n.js';
import { observedStats, requestResult, type ConfigureRequest } from './inspector/analyze';
import { RecordManager, type RecordAction } from './inspector/RecordManager';
import { RequestDetails } from './inspector/RequestDetails';
import { RequestRow } from './inspector/RequestRow';
import { UsageOverview } from './inspector/UsageOverview';

export { RecordManager };

interface InspectorProps {
  configure?: ConfigureRequest;
  client?: DispatchAdminClient;
  inspectId?: string;
  onInspected?: () => void;
  records: RecordEntry[];
  clear: (resetStats?: boolean) => void;
  streaming: boolean;
  fetchStats: (period: StatsPeriod) => Promise<UsageStats>;
  fetchErrorLogs?: () => Promise<RedactedErrorLogEntry[]>;
  clearErrorLogs?: () => Promise<void>;
}

export default function LiveInspector({
  configure,
  client,
  inspectId,
  onInspected,
  records,
  clear,
  streaming,
  fetchStats,
  fetchErrorLogs,
  clearErrorLogs,
}: InspectorProps) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [period, setPeriod] = useState<StatsPeriod>('day');
  const [stats, setStats] = useState<UsageStats | null>();
  const [model, setModel] = useState('');
  const [status, setStatus] = useState('');
  const [history, setHistory] = useState(false);
  const [errorHistory, setErrorHistory] = useState<RedactedErrorLogEntry[]>([]);
  const [logStatus, setLogStatus] = useState<'loading' | 'failed' | 'ready' | 'clearFailed'>('loading');
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<RecordEntry>();
  const [missing, setMissing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [resetVersion, setResetVersion] = useState(0);
  const [management, setManagement] = useState<'choose' | RecordAction | null>(null);
  const [clearingLogs, setClearingLogs] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  // App supplies fresh callbacks on every render. Observe the feed, not callback identity.
  const statsRef = useRef(fetchStats);
  statsRef.current = fetchStats;
  const logsRef = useRef(fetchErrorLogs);
  logsRef.current = fetchErrorLogs;
  useEffect(() => {
    let active = true;
    statsRef
      .current(period)
      .then((data) => {
        if (active) setStats(data);
      })
      .catch(() => {
        if (active) setStats(null);
      });
    return () => {
      active = false;
    };
  }, [period, records, resetVersion]);
  useEffect(() => {
    if (!history || !logsRef.current) return;
    let active = true;
    logsRef
      .current()
      .then((logs) => {
        if (!active) return;
        setErrorHistory(logs);
        setLogStatus('ready');
      })
      .catch(() => {
        if (active) setLogStatus('failed');
      });
    return () => {
      active = false;
    };
  }, [history, records, retry]);
  function openRequest(entry: RecordEntry) {
    setMissing(false);
    setSelected(entry.id);
    setDetail(entry);
  }
  useEffect(() => {
    if (!inspectId) return;
    setManagement(null);
    setHistory(false);
    setModel('');
    setStatus('');
    const entry = records.find((item) => item.id === inspectId);
    if (entry) openRequest(entry);
    else {
      setMissing(true);
      setDetail(undefined);
      setSelected('');
    }
    onInspected?.();
  }, [inspectId, onInspected, records]);
  const active: RecordEntry[] = history ? errorHistory : records;
  const currentStats = stats?.period === period ? stats : observedStats(records, period);
  const models = new Set([...active.map((r) => r.targetModel), ...currentStats.models.map((m) => m.model)]);
  if (model) models.add(model);
  const filtered = active.filter((r) => {
    if (model && r.targetModel !== model) return false;
    if (history) return true;
    if (status === 'error') return r.statusCode >= 400;
    if (status === 'fixed') return r.sanitizations.length > 0;
    if (status === 'pending') return r.statusCode < 400 && requestResult(r, lang).tone === 'warning';
    return true;
  });
  const logLoading = history && logStatus === 'loading';
  const canClear =
    active.length > 0 &&
    (!history || (!!clearErrorLogs && !logLoading && !clearingLogs && logStatus !== 'failed'));
  function closeManager() {
    setManagement(null);
    requestAnimationFrame(() => manageButton.current?.focus());
  }
  async function confirmAction(action: RecordAction) {
    if (action !== management || (action === 'errors') !== history) return;
    if (action !== 'reset' && !canClear) return;
    closeManager();
    setModel('');
    setSelected('');
    if (action === 'errors') {
      if (!clearErrorLogs) return;
      setClearingLogs(true);
      try {
        await clearErrorLogs();
        setErrorHistory([]);
        setLogStatus('ready');
        setRetry((n) => n + 1);
      } catch {
        setLogStatus('clearFailed');
      } finally {
        setClearingLogs(false);
      }
      return;
    }
    clear(action === 'reset');
    if (action === 'reset') setResetVersion((v) => v + 1);
  }
  function changeFeed(persisted: boolean) {
    if (history === persisted) return;
    setManagement(null);
    setHistory(persisted);
    setMissing(false);
    setModel('');
    setSelected('');
    if (persisted) setLogStatus('loading');
  }
  return (
    <div className="request-inspector">
      <UsageOverview
        period={period}
        setPeriod={setPeriod}
        stats={currentStats}
        records={records}
        model={model}
        limited={stats === null}
      />
      {client && <UsageBudgetPanel client={client} period={period} records={records} />}
      <section className="request-feed" aria-label={L('请求列表', 'Request list')}>
        <div className="request-toolbar">
          {fetchErrorLogs && (
            <div className="segmented" role="group" aria-label={L('视图切换', 'Feed mode')}>
              <button
                type="button"
                className={!history ? 'on' : ''}
                aria-pressed={!history}
                onClick={() => changeFeed(false)}
              >
                <i
                  className={streaming ? 'connected' : ''}
                  title={streaming ? t.inspector.live : t.inspector.reconnecting}
                />
                {L('实时请求', 'Live feed')}
              </button>
              <button
                type="button"
                className={history ? 'on' : ''}
                aria-pressed={history}
                onClick={() => changeFeed(true)}
              >
                {L('异常日志', 'Error log')}
              </button>
            </div>
          )}
          {!fetchErrorLogs && <span>{streaming ? t.inspector.live : t.inspector.reconnecting}</span>}
          <select
            aria-label={L('模型筛选', 'Filter by model')}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">{L('全部模型', 'All models')}</option>
            {Array.from(models)
              .filter(Boolean)
              .map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
          </select>
          {!history && (
            <select
              aria-label={L('状态筛选', 'Filter by status')}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">{L('全部状态', 'All statuses')}</option>
              <option value="error">{L('仅异常', 'Errors only')}</option>
              <option value="pending">{L('待核实', 'Unconfirmed')}</option>
              <option value="fixed">{L('仅触发守护', 'Guarded only')}</option>
            </select>
          )}
          {client && <HistoryBrowser client={client} />}
          <button
            ref={manageButton}
            type="button"
            className="manage"
            aria-haspopup="dialog"
            onClick={() => setManagement('choose')}
          >
            <FolderCog size={15} />
            {L('管理记录', 'Manage')}
          </button>
        </div>
        {management && (
          <RecordManager
            step={management}
            history={history}
            canClear={canClear}
            choose={setManagement}
            confirm={confirmAction}
            close={closeManager}
          />
        )}
        {missing && (
          <p className="request-hint" role="status">
            {L(
              '该请求已离开实时列表，可在异常日志中查找。',
              'Request no longer in the live feed. Check the error log.',
            )}
          </p>
        )}
        {!history && !streaming && fetchErrorLogs && (
          <p className="request-hint" role="status">
            {t.inspector.reconnecting}
          </p>
        )}
        {history && (
          <p className="request-hint">
            {L(
              '保留最近 200 条脱敏记录，含重试后成功的请求。',
              'The latest 200 redacted entries persist across restarts, including successful retries.',
            )}
          </p>
        )}
        {history && logStatus === 'clearFailed' && (
          <p className="request-hint error" role="alert">
            {L('清空失败，请重试。', 'Could not clear the log. Please retry.')}
          </p>
        )}
        {history && logStatus === 'failed' && (
          <p className="request-hint error" role="alert">
            {L('异常日志读取失败。', 'Error log unavailable.')}{' '}
            <button className="text-button" onClick={() => setRetry((n) => n + 1)}>
              {L('重试', 'Retry')}
            </button>
          </p>
        )}
        {logLoading ? (
          <p className="request-hint" role="status">
            {L('正在载入…', 'Loading…')}
          </p>
        ) : filtered.length > 0 ? (
          <div className="feed-list">
            <div className="request-columns request-labels" aria-hidden="true">
              <span>{t.inspector.col.time}</span>
              <span>
                {t.inspector.col.model} / {t.inspector.col.upstream}
              </span>
              <span>{t.inspector.col.status}</span>
              <span>Tokens</span>
              <span>{L('耗时', 'Duration')}</span>
            </div>
            {filtered.map((entry) => (
              <RequestRow
                key={entry.id}
                record={entry}
                selected={selected === entry.id}
                open={() => openRequest(entry)}
              />
            ))}
          </div>
        ) : active.length ? (
          <div className="request-empty">
            <span>{L('没有符合筛选条件的记录', 'No records match the current filters')}</span>
            <button
              className="text-button"
              onClick={() => {
                setStatus('');
                setModel('');
              }}
            >
              {L('重置筛选', 'Reset filters')}
            </button>
          </div>
        ) : history ? (
          logStatus !== 'failed' && (
            <div className="request-empty">{L('暂无异常日志', 'No entries in the error log')}</div>
          )
        ) : (
          <div className="request-empty">
            <Radio size={22} />
            <strong>{t.inspector.waiting}</strong>
            <span>{t.inspector.waitingDesc}</span>
          </div>
        )}
      </section>
      {detail && (
        <RequestDetails
          configure={configure}
          key={detail.id}
          record={active.find((r) => r.id === detail.id) ?? detail}
          close={() => setDetail(undefined)}
        />
      )}
    </div>
  );
}
