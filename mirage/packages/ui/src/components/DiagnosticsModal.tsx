import { ModalBackdrop } from './ModalBackdrop';
import GuardStats from './GuardStats';
import type {RecordEntry} from '../api/client';
import {useEffect, useState} from 'react';
import {AlertTriangle, CheckCircle2, RefreshCw, Stethoscope, X, XCircle} from 'lucide-react';
import type {DiagnosticAction, GlobalDiagnosticsReport} from '../api/client';
import {useI18n} from '../i18n.js';

export interface DiagnosticsModalProps {
  records:RecordEntry[];
  onClose: () => void;
  onRun: (deepProbe: boolean) => Promise<GlobalDiagnosticsReport>;
  onAction: (action: DiagnosticAction) => Promise<void>;
}

export default function DiagnosticsModal({onClose, onRun, onAction, records}: DiagnosticsModalProps) {
  const {t, lang} = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [deepProbe, setDeepProbe] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');
  const [report, setReport] = useState<GlobalDiagnosticsReport | null>(null);
  const [error, setError] = useState('');

  const execute = async (deep: boolean) => {
    setLoading(true);
    setError('');
    try {
      setReport(await onRun(deep));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void execute(false);
  }, []);

  const handleAction = async (id: string, action: DiagnosticAction) => {
    setBusyAction(id);
    setError('');
    try {
      await onAction(action);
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
    <ModalBackdrop close={onClose}>
      <div className="modal-card" role="dialog" aria-modal="true" style={{maxWidth: 660}} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <Stethoscope size={16} style={{color: 'var(--accent)'}} />
          <h3>{L('全局健康体检', 'Global Health Diagnostics')}</h3>
          <button className="icon-button" title={t.modal.close} aria-label={t.modal.close} onClick={onClose}>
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
            <button type="button" className="secondary-button" disabled={loading} onClick={() => void execute(deepProbe)}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
              <span>{loading ? L('体检中…', 'Scanning…') : L('重新体检', 'Re-scan')}</span>
            </button>
          </div>

          {error && <p className="error" style={{margin: 0}}>{error}</p>}

          <GuardStats records={records}/>
          {report && (
            <>
              <div style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
                {report.summary.errors > 0 && <span className="mini-tag error tabular-nums">{L(`${report.summary.errors} 项阻断异常`, `${report.summary.errors} Error(s)`)}</span>}
                {report.summary.warnings > 0 && <span className="mini-tag amber tabular-nums">{L(`${report.summary.warnings} 项建议优化`, `${report.summary.warnings} Warning(s)`)}</span>}
                <span className="mini-tag green tabular-nums">{L(`${report.summary.ok} 项健康`, `${report.summary.ok} Healthy`)}</span>
                <small className="muted tabular-nums" style={{marginLeft: 'auto'}}>{L(`耗时 ${report.durationMs}ms`, `${report.durationMs}ms`)}</small>
              </div>

              <div className="diag-list">
                {report.items.map(item => (
                  <div key={item.id} className={'diag-row ' + item.severity}>
                    {iconFor(item.severity)}
                    <div style={{flex: 1, minWidth: 0}}>
                      <strong style={{display: 'block', fontSize: 12.5}}>{lang === 'zh' ? item.titleZh : item.titleEn}</strong>
                      <small className="muted" style={{marginTop: 2}}>{lang === 'zh' ? item.detailZh : item.detailEn}</small>
                    </div>
                    {item.action && (
                      <button
                        type="button"
                        className="secondary-button"
                        style={{padding: '5px 10px', fontSize: 11.5, flexShrink: 0}}
                        disabled={busyAction === item.id}
                        onClick={() => void handleAction(item.id, item.action!)}
                      >
                        {busyAction === item.id ? L('处理中…', 'Working…') : (lang === 'zh' ? item.action.labelZh : item.action.labelEn)}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="secondary-button" onClick={onClose}>{t.modal.close}</button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
