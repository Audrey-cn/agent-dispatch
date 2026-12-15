import { CheckCircle2, XCircle, Zap } from 'lucide-react';
import type { ModelCapabilityRecord, Slot } from '../../api/client';
import { IconAttachments } from '../MirageIcons';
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
  setProbeMsg,
  handleProbeSlot,
  probeMsg,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  capabilities: ModelCapabilityRecord[];
  probeableSlots: Slot[];
  probeSlotId: string;
  probingSlot: boolean;
  setProbeSelection: (value: string) => void;
  setProbeMsg: (msg: { ok: boolean; message: string } | null) => void;
  handleProbeSlot: () => Promise<void>;
  probeMsg: { ok: boolean; message: string } | null;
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
            <span style={{ fontSize: 12, fontWeight: 600 }}>{zh ? '模型实测能力档案' : 'Verified Model Profiles'}</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
              {probeableSlots.length > 0 && (
                <>
                  <select
                    aria-label={zh ? '选择要实测的槽位' : 'Select slot to probe'}
                    value={probeSlotId}
                    disabled={probingSlot}
                    onChange={e => { setProbeSelection(e.target.value); setProbeMsg(null); }}
                    style={{ padding: '5px 26px 5px 10px', fontSize: 11.5 }}
                  >
                    {probeableSlots.map(s => (
                      <option key={s.slotId} value={s.slotId}>{s.displayName}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="secondary-button"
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

          {probeMsg && (
            <div className="cap-probe-result" role="status">
              {probeMsg.ok ? <CheckCircle2 size={15} color="var(--ok)" /> : <XCircle size={15} color="var(--danger)" />}
              <span>{probeMsg.message}</span>
            </div>
          )}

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
                    {c.supportsImages && <span className="mini-tag green">{zh ? '视觉' : 'Vision'}</span>}
                    {c.supportsTools && <span className="mini-tag green">{zh ? '工具' : 'Tools'}</span>}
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
