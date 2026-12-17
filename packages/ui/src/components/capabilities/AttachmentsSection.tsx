import { CheckCircle2, Zap } from 'lucide-react';
import type { ModelCapabilityRecord, Slot } from '../../api/client';
import type { SlotProbeReport } from '../../slot-probe';
import { IconAttachments } from '../DispatchIcons';
import { SlotProbeResults, slotProbeNotice } from '../SlotProbeResults';
import { CapabilityHeader } from './CapabilityHeader';
import type { SectionKey } from './shared';

export function AttachmentsSection({
  zh,
  openKey,
  toggle,
  capabilities,
  probeableSlots,
  probeSlotId,
  probingSlot,
  setProbeSelection,
  handleProbeSlot,
  report,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  capabilities: ModelCapabilityRecord[];
  probeableSlots: Slot[];
  probeSlotId: string;
  probingSlot: boolean;
  setProbeSelection: (value: string) => void;
  handleProbeSlot: () => Promise<void>;
  report?: SlotProbeReport;
}) {
  return (
    <section className="cap-accordion">
      <CapabilityHeader
        section="attachments"
        expanded={openKey === 'attachments'}
        onToggle={toggle}
        icon={<IconAttachments size={18} />}
        title={zh ? '附件与模型能力' : 'Attachments & model profiles'}
        description={zh ? '查看附件处理方式，实测视觉、工具和思考能力' : 'Review attachment handling and probe model capabilities'}
        status={zh ? `${capabilities.length} 份档案` : `${capabilities.length} profile${capabilities.length === 1 ? '' : 's'}`}
      />
      {openKey === 'attachments' && (
        <div className="cap-accordion-body" id="cap-attachments">
          <details className="cap-help">
            <summary>{zh ? 'PDF、音频和视频的处理方式' : 'How PDF, audio and video are handled'}</summary>
            <div className="cap-compat-grid">
              <div className="cap-compat-item">
                <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none' }} />
                <div>
                  <strong>{zh ? 'Anthropic PDF 原生文档块' : 'Anthropic Native PDF Document'}</strong>
                  <small className="muted">{zh ? '自动将 PDF inlineData 转为原生 document 块，不再误当图片报 400' : 'Maps PDF inlineData to native Anthropic document blocks'}</small>
                </div>
              </div>
              <div className="cap-compat-item">
                <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none' }} />
                <div>
                  <strong>{zh ? 'OpenAI 非图片附件安全降级' : 'OpenAI Non-Image Safe Downgrade'}</strong>
                  <small className="muted">{zh ? '自动将 PDF/音视频转为安全文本说明，防止整轮对话 400 中断' : 'Safely downgrades unsupported PDF/audio/video attachments'}</small>
                </div>
              </div>
            </div>
          </details>
          <div className="cap-probe-toolbar">
            <span style={{ fontSize: 12, fontWeight: 600 }}>{zh ? '模型能力档案' : 'Model Capability Profiles'}</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
              {probeableSlots.length > 0 && (
                <>
                  <select
                    aria-label={zh ? '选择要实测的槽位' : 'Select slot to probe'}
                    value={probeSlotId}
                    disabled={probingSlot}
                    onChange={e => setProbeSelection(e.target.value)}
                    style={{ padding: '5px 26px 5px 10px', fontSize: 11.5 }}
                  >
                    {probeableSlots.map(s => (
                      <option key={s.slotId} value={s.slotId}>{s.displayName}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="secondary-button"
                    aria-describedby="capability-probe-notice"
                    style={{ padding: '5px 10px', fontSize: 11.5 }}
                    disabled={probingSlot || !probeSlotId}
                    onClick={() => void handleProbeSlot()}
                  >
                    <Zap size={12} />
                    <span>{probingSlot ? (zh ? '实测中…' : 'Probing…') : (zh ? '一键实测能力' : 'Probe Now')}</span>
                  </button>
                </>
              )}
            </div>
          </div>
          {probeableSlots.length > 0 && <small id="capability-probe-notice" className="muted">{slotProbeNotice(zh)}</small>}
          {report && <SlotProbeResults report={report} />}

          {capabilities.length === 0 ? (
            <div className="empty compact">
              {probeableSlots.length
                ? (zh ? '实测后会在这里显示模型支持的视觉、工具、思考和缓存能力。' : 'Run a probe to record vision, tools, thinking and cache support.')
                : (zh ? '请先在「模型编排」配置可用的槽位。' : 'Configure a slot in Model orchestration to run a probe.')}
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 6 }}>
              {capabilities.map(c => (
                <div key={c.key} className="sub-row">
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                    <strong style={{ fontSize: 12.5 }}>{c.model}</strong>
                    {c.latencyMs !== undefined && <span className="muted tabular-nums" style={{ fontSize: 12 }}>{c.latencyMs}ms</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {c.imageEvidence === 'rejected' && <span className="mini-tag amber">{zh ? '模型拒收图片' : 'Images rejected'}</span>}
                    {!c.imageEvidence && <span className="mini-tag">{zh ? '原生识图待确认' : 'Native vision unconfirmed'}</span>}
                    {c.imageEvidence === 'manual' && !c.supportsImages &&
                      <span className="mini-tag">{zh ? '已声明仅文本' : 'Text only declared'}</span>}
                    {c.supportsImages && c.imageEvidence === 'verified' &&
                      <span className="mini-tag green">{zh ? '已验证原生识图' : 'Native vision verified'}</span>}
                    {c.supportsImages && c.imageEvidence === 'manual' &&
                      <span className="mini-tag">{zh ? '手动声明原生识图' : 'Native vision declared'}</span>}
                    {!c.imageOnly && c.supportsTools && <span className="mini-tag green">{zh ? '工具' : 'Tools'}</span>}
                    {c.supportsThinking && <span className="mini-tag green">{zh ? '思考链' : 'Thinking'}</span>}
                    {c.respectsThinkingBudget === false && <span className="mini-tag amber">{zh ? '忽略思考预算' : 'Ignores budget'}</span>}
                    {c.supportsPromptCache && <span className="mini-tag green">{zh ? '缓存' : 'Cache'}</span>}
                    <span className="mini-tag">{c.source === 'manual' ? (zh ? '手动覆盖' : 'Manual') : (zh ? '实测' : 'Probed')}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
