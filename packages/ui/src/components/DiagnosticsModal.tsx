import { ModalBackdrop } from './ModalBackdrop';
import GuardStats from './GuardStats';
import type {DiagnosticItem, NetworkChange, NetworkMode, RecordEntry, Upstream} from '../api/client';
import {useRef, useState} from 'react';
import {healthKey, readHealthHistory, rememberHealth} from '../diagnostic-history';
import {AlertTriangle, CheckCircle2, RefreshCw, Stethoscope, X, XCircle} from 'lucide-react';
import type {DiagnosticAction, GlobalDiagnosticsReport} from '../api/client';
import {useI18n} from '../i18n.js';

export interface DiagnosticsModalProps {
  open: boolean;
  gateway: string;
  providers: Upstream[];
  records:RecordEntry[];
  onClose: () => void;
  onRun: () => Promise<GlobalDiagnosticsReport>;
  onAction: (action: DiagnosticAction, id: string) => Promise<void>;
  onNetwork: (changes: NetworkChange[]) => Promise<Upstream[]>;
}

type NetworkRow = NonNullable<DiagnosticItem['network']>;

function networkLabel(mode: NetworkMode, zh: boolean) {
  if (mode === 'direct') return zh ? '直连' : 'Direct';
  if (mode === 'system-proxy') return zh ? '系统代理' : 'System proxy';
  return zh ? '自动' : 'Auto';
}

export function DiagnosticNetworkControl({row, action, zh, disabled, busy, change}: {
  row: NetworkRow; action?: DiagnosticAction; zh: boolean; disabled: boolean; busy: boolean;
  change: (networkMode: NetworkMode) => void;
}) {
  const recommended = action?.kind === 'apply_network_mode' && action.upstreamId === row.id && action.networkMode;
  if (busy) return <small role="status">{zh ? '保存中…' : 'Saving…'}</small>;
  if (recommended && action) {
    const label = zh ? action.labelZh : action.labelEn;
    return <button type="button" className="secondary-button diagnostic-switch" data-diagnostic-suggestion={row.id}
      disabled={disabled} aria-label={row.name+' · '+label} onClick={() => change(recommended)}>{label}</button>;
  }
  return <select className="diagnostic-switch" data-diagnostic-network={row.id} value={row.networkMode}
    aria-label={row.name+(zh ? ' 出站网络模式' : ' network mode')} disabled={disabled}
    onChange={e=>change(e.currentTarget.value as NetworkMode)}>
    {(['auto','direct','system-proxy'] as const).map(mode=><option key={mode} value={mode}>{networkLabel(mode,zh)}</option>)}
  </select>;
}

export default function DiagnosticsModal({open, gateway, providers, onClose, onRun, onAction, onNetwork, records}: DiagnosticsModalProps) {
  const {t, lang} = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [key] = useState(() => healthKey(gateway));
  const [history, setHistory] = useState(() => readHealthHistory(key));
  const [loading, setLoading] = useState(false);
  const running = useRef(false);
  const [reset, setReset] = useState(new Set<string>());
  const [busyAction, setBusyAction] = useState('');
  const [report, setReport] = useState<GlobalDiagnosticsReport | null>(null);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const [saved, setSaved] = useState(new Map<string, NetworkRow>());
  const [networkError, setNetworkError] = useState<{id:string;message:string}>();
  const blocked = loading || !!busyAction;

  // Closing hides the dialog but keeps the scan and its repair receipts alive.
  // Only an explicit press can incur inference costs, never a mount or repair.
  if (!open) return null;
  const last = report ?? history?.last;
  const execute = async () => {
    if (blocked || running.current || saving.current) return;
    running.current = true;
    if (!history) {
      rememberHealth(key);
      setHistory({});
    }
    setLoading(true);
    setError('');
    try {
      const next = await onRun();
      setReport(next);
      rememberHealth(key, next);
      setSaved(new Map());
      setReset(new Set());
      setNetworkError(undefined);
    } catch {
      setError(L('未能完成体检，请检查网关连接后重试。','Scan failed. Check the gateway connection and try again.'));
    } finally {
      running.current = false;
      setLoading(false);
    }
  };

  const changeNetwork = async (id: string, row: NetworkRow, networkMode: NetworkMode) => {
    if (blocked || saving.current || networkMode === row.networkMode) return;
    saving.current = true;
    setBusyAction(id);
    setNetworkError(undefined);
    try {
      const providers = await onNetwork([{id:row.id, revision:row.revision, networkMode}]);
      const provider = providers.find(u=>u.id===row.id);
      if (!provider?.removeRevision || provider.networkMode!==networkMode) throw Error('409');
      const next = {...row, networkMode, revision:provider.removeRevision};
      setSaved(old=>new Map(old).set(id, next));
    } catch (e) {
      const message = e instanceof Error && e.message==='409'
        ? L('供应商已变更，请重新体检后再切换。','Provider changed. Re-scan before switching.')
        : L('未能确认保存，请重新体检核对网络模式。','Save unconfirmed. Re-scan to check the network mode.');
      setNetworkError({id,message});
    } finally {
      setBusyAction('');
      saving.current = false;
    }
  };

  const handleAction = async (id: string, action: DiagnosticAction) => {
    if (blocked || saving.current || running.current) return;
    saving.current = true;
    setBusyAction(id);
    setError('');
    try {
      await onAction(action, id);
      if (action.kind === 'navigate' || action.kind === 'reapply_takeover') onClose();
      else if (action.kind === 'reset_circuit') setReset(old => new Set(old).add(id));
    } catch {
      setError(L('修复失败，请检查配置后重试。','Repair failed. Review the configuration and retry.'));
    } finally {
      setBusyAction('');
      saving.current = false;
    }
  };

  const iconFor = (sev: 'error' | 'warn' | 'ok') => {
    if (sev === 'error') return <XCircle size={15} style={{color: 'var(--danger)', flexShrink: 0}} />;
    if (sev === 'warn') return <AlertTriangle size={15} style={{color: 'var(--warn)', flexShrink: 0}} />;
    return <CheckCircle2 size={15} style={{color: 'var(--ok)', flexShrink: 0}} />;
  };

  return (
    <ModalBackdrop close={() => { if (!saving.current) onClose(); }}>
      <div className="modal-card" role="dialog" aria-modal="true" style={{maxWidth: history ? 660 : 440}} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <Stethoscope size={16} style={{color: 'var(--accent)'}} />
          <h3>{L('网关体检', 'Gateway health check')}</h3>
          <button className="icon-button" title={t.modal.close} aria-label={t.modal.close} disabled={!!busyAction} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{maxHeight: 'min(480px, calc(100vh - 190px))'}}>
          {!history ? <p className="diagnostic-intro" data-diagnostic-notice>
            {L('每次体检会向各主模型发送一条简短测试请求，可能消耗少量额度。同一供应商的相同模型只测一次。以后打开只查看上次结果，点击「重新体检」才会再次调用。',
              'Each scan sends a short test to each primary model once per provider. Usage charges may apply. Reopening shows the last result. Only Re-scan sends new requests.')}
          </p> : <div className="diagnostic-toolbar">
            <small className="muted tabular-nums" role="status">
              {last && <time dateTime={last.checkedAt} data-checked-at={last.checkedAt}>
                {L('上次体检 ', 'Last scan ')}{new Date(last.checkedAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')}
              </time>}
            </small>
            <button type="button" data-diagnostic-rescan className="secondary-button" disabled={blocked} onClick={() => void execute()}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
              <span>{loading ? L('体检中…', 'Scanning…') : L('重新体检', 'Re-scan')}</span>
            </button>
          </div>}

          {error && <p className="error" role="alert" style={{margin: 0}}>{error}</p>}

          {history && <GuardStats records={records}/>}
          {last && (
            <>
              <div style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
                {(['error','warn','ok'] as const).map(severity => {
                  const count=report ? report.items.filter(i=>i.severity===severity && !saved.has(i.id) && !reset.has(i.id)).length
                    : last.summary[severity==='error'?'errors':severity==='warn'?'warnings':'ok'];
                  const label=severity==='error'?L('项阻断异常','Error(s)'):severity==='warn'?L('项建议优化','Warning(s)'):L('项健康','Healthy');
                  return count ? <span key={severity} className={'mini-tag tabular-nums '+(severity==='ok'?'green':severity==='warn'?'amber':'error')}>{count} {label}</span> : null;
                })}
                {!!(saved.size + reset.size) && <span className="mini-tag tabular-nums">{saved.size + reset.size} {L('项已设置','Updated')}</span>}
                <small className="muted tabular-nums" style={{marginLeft: 'auto'}}>{L(`耗时 ${last.durationMs}ms`, `${last.durationMs}ms`)}</small>
              </div>

              {!report ? <small data-diagnostic-summary className="muted">
                {L('已保留上次统计，重新体检可查看最新明细。','Last summary saved. Re-scan to see fresh details.')}
              </small> : <div className="diag-list">
                {report.items.map(item => {
                  const applied=saved.get(item.id);
                  const row=applied ?? item.network;
                  const stale=row && providers.find(p=>p.id===row.id)?.removeRevision!==row.revision;
                  if (reset.has(item.id)) return <div className="diag-row saved" key={item.id} role="status">
                    {iconFor('ok')}<div><strong>{lang==='zh'?item.titleZh:item.titleEn}</strong>
                    <small>{L('已复位，重新体检可验证。','Circuit reset. Re-scan to verify.')}</small></div>
                  </div>;
                  return <div key={item.id} className={'diag-row ' + (applied?'saved':item.severity)}>
                    {iconFor(applied?'ok':item.severity)}
                    <div style={{flex: 1, minWidth: 0}}>
                      {stale ? <div role="status" data-network-stale={row.id}>
                        <strong>{row.name}</strong>
                        <small className="muted">{L('供应商配置已更改，重新体检可查看当前网络。','Provider settings changed. Re-scan to see the current network.')}</small>
                      </div> : applied ? <div role="status" data-network-saved={applied.id}>
                        <strong>{applied.name} · {L('已保存','Saved')} · {networkLabel(applied.networkMode,lang==='zh')}</strong>
                        <small className="muted">{L('下次请求生效。重新体检可验证新链路。','Applies to the next request. Re-scan to test this connection.')}</small>
                      </div> : <>
                        <strong>{lang === 'zh' ? item.titleZh : item.titleEn}</strong>
                        <small className="muted">
                          {row && item.action?.kind==='apply_network_mode' && L('当前 ','Current ')+networkLabel(row.networkMode,lang==='zh')+' · '}
                          {lang === 'zh' ? item.detailZh : item.detailEn}
                        </small>
                      </>}
                      {networkError?.id===item.id && <small className="error" role="alert">{networkError.message}</small>}
                    </div>
                    {row ? !stale && <DiagnosticNetworkControl row={row} action={applied ? undefined : item.action}
                      zh={lang==='zh'} busy={busyAction===item.id} disabled={blocked}
                      change={mode=>void changeNetwork(item.id,row,mode)}/> : item.action && item.action.kind!=='apply_network_mode' && (
                      <button
                        type="button"
                        className="secondary-button"
                        style={{padding: '5px 10px', fontSize: 11.5, flexShrink: 0}}
                        disabled={blocked}
                        onClick={() => void handleAction(item.id, item.action!)}
                      >
                        {busyAction === item.id ? L('处理中…', 'Working…') : (lang === 'zh' ? item.action.labelZh : item.action.labelEn)}
                      </button>
                    )}
                  </div>;
                })}
              </div>}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="secondary-button" disabled={!!busyAction} onClick={onClose}>{history ? t.modal.close : L('取消','Cancel')}</button>
          {!history && <button type="button" className="primary-button" data-diagnostic-start onClick={()=>void execute()}>
            {L('开始体检','Start scan')}
          </button>}
        </div>
      </div>
    </ModalBackdrop>
  );
}
