import { ModalBackdrop } from './ModalBackdrop';
import GuardStats from './GuardStats';
import type {DiagnosticItem, NetworkChange, NetworkMode, RecordEntry, Upstream} from '../api/client';
import {useRef, useState} from 'react';
import {usePendingRequest} from '../usePendingRequest';
import {AlertTriangle, CheckCircle2, RefreshCw, Stethoscope, X, XCircle} from 'lucide-react';
import type {DiagnosticAction, GlobalDiagnosticsReport} from '../api/client';
import {useI18n} from '../i18n.js';

export interface DiagnosticsModalProps {
  records:RecordEntry[];
  onClose: () => void;
  onRun: (deepProbe: boolean) => Promise<GlobalDiagnosticsReport>;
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

export default function DiagnosticsModal({onClose, onRun, onAction, onNetwork, records}: DiagnosticsModalProps) {
  const {t, lang} = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [deepProbe, setDeepProbe] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');
  const [report, setReport] = useState<GlobalDiagnosticsReport | null>(null);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const [saved, setSaved] = useState(new Map<string, NetworkRow>());
  const [networkError, setNetworkError] = useState<{id:string;message:string}>();
  const blocked = loading || !!busyAction;

  const execute = async (deep: boolean) => {
    setLoading(true);
    setError('');
    setReport(null);
    setSaved(new Map());
    setNetworkError(undefined);
    try {
      setReport(await onRun(deep));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  usePendingRequest('initial', () => { void execute(false); });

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
    setBusyAction(id);
    setError('');
    try {
      await onAction(action, id);
      if (action.kind === 'navigate' || action.kind === 'reapply_takeover') onClose();
      else await execute(false);
    } catch {
      setError(L('修复失败，请检查配置后重试。','Repair failed. Review the configuration and retry.'));
    } finally {
      setBusyAction('');
    }
  };

  const iconFor = (sev: 'error' | 'warn' | 'ok') => {
    if (sev === 'error') return <XCircle size={15} style={{color: 'var(--danger)', flexShrink: 0}} />;
    if (sev === 'warn') return <AlertTriangle size={15} style={{color: 'var(--warn)', flexShrink: 0}} />;
    return <CheckCircle2 size={15} style={{color: 'var(--ok)', flexShrink: 0}} />;
  };

  return (
    <ModalBackdrop close={() => { if (!saving.current) onClose(); }}>
      <div className="modal-card" role="dialog" aria-modal="true" style={{maxWidth: 660}} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <Stethoscope size={16} style={{color: 'var(--accent)'}} />
          <h3>{L('全局健康体检', 'Global Health Diagnostics')}</h3>
          <button className="icon-button" title={t.modal.close} aria-label={t.modal.close} disabled={!!busyAction} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{maxHeight: 'min(480px, calc(100vh - 190px))'}}>
          <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10}}>
            <label style={{display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--muted)', cursor: 'pointer'}}>
              <input
                type="checkbox"
                checked={deepProbe}
                onChange={e => setDeepProbe(e.target.checked)}
              />
              <span>{L('同时验证各槽位真实推理（消耗极少量 Token）', 'Include live slot inference probe (tiny token cost)')}</span>
            </label>
            <button type="button" className="secondary-button" disabled={blocked} onClick={() => void execute(deepProbe)}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
              <span>{loading ? L('体检中…', 'Scanning…') : L('重新体检', 'Re-scan')}</span>
            </button>
          </div>

          {error && <p className="error" style={{margin: 0}}>{error}</p>}

          <GuardStats records={records}/>
          {report && (
            <>
              <div style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
                {(['error','warn','ok'] as const).map(severity => {
                  const count=report.items.filter(i=>i.severity===severity && !saved.has(i.id)).length;
                  const label=severity==='error'?L('项阻断异常','Error(s)'):severity==='warn'?L('项建议优化','Warning(s)'):L('项健康','Healthy');
                  return count ? <span key={severity} className={'mini-tag tabular-nums '+(severity==='ok'?'green':severity==='warn'?'amber':'error')}>{count} {label}</span> : null;
                })}
                {!!saved.size && <span className="mini-tag tabular-nums">{saved.size} {L('项已设置','Updated')}</span>}
                <small className="muted tabular-nums" style={{marginLeft: 'auto'}}>{L(`耗时 ${report.durationMs}ms`, `${report.durationMs}ms`)}</small>
              </div>

              <div className="diag-list">
                {report.items.map(item => {
                  const applied=saved.get(item.id);
                  const row=applied ?? item.network;
                  return <div key={item.id} className={'diag-row ' + (applied?'saved':item.severity)}>
                    {iconFor(applied?'ok':item.severity)}
                    <div style={{flex: 1, minWidth: 0}}>
                      {applied ? <div role="status" data-network-saved={applied.id}>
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
                    {row ? <DiagnosticNetworkControl row={row} action={applied ? undefined : item.action}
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
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="secondary-button" disabled={!!busyAction} onClick={onClose}>{t.modal.close}</button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
