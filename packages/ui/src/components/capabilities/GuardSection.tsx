import type { Dispatch, SetStateAction } from 'react';
import { CheckCircle2, Sparkles } from 'lucide-react';
import { resolveBuiltInGuardProfile } from '../../../../core/src/sanitizer/thought-guard';
import type { Upstream } from '../../api/client';
import { IconThoughtGuard } from '../DispatchIcons';
import { CapabilityHeader } from './CapabilityHeader';
import type { GuardDraft, GuardOverride, SectionKey } from './shared';

const GUARD_PRESETS = [
  { id: 'short', chars: 16000, sec: 60 },
  { id: 'standard', chars: 28000, sec: 60 },
  { id: 'strict', chars: 12000, sec: 35 },
  { id: 'relaxed', chars: 60000, sec: 120 },
  { id: 'off', chars: 0, sec: 0 },
] as const;

export function GuardSection({
  zh,
  openKey,
  toggle,
  enabledUpstreams,
  upstreams,
  noProviders,
  guardedCount,
  guardDrafts,
  setGuardDrafts,
  handleSaveGuards,
  saving,
  setSaving,
  onSaveUpstreams,
  onGoUpstreams,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  enabledUpstreams: Upstream[];
  upstreams: Upstream[];
  noProviders: string;
  guardedCount: number;
  guardDrafts: Record<string, GuardDraft>;
  setGuardDrafts: Dispatch<SetStateAction<Record<string, GuardDraft>>>;
  handleSaveGuards: (upstreamId: string, override?: GuardOverride, responsive?: boolean) => Promise<void>;
  saving: boolean;
  setSaving: (value: boolean) => void;
  onSaveUpstreams: (upstreams: Upstream[]) => Promise<boolean>;
  onGoUpstreams: () => void;
}) {
  return (
    <section className="cap-accordion">
      <CapabilityHeader
        section="guard"
        expanded={openKey === 'guard'}
        onToggle={toggle}
        icon={<IconThoughtGuard size={18} />}
        title={zh ? '思考与断流守护' : 'Thinking & stream guard'}
        description={zh ? '限制重复推理，设置超时和中断后的处理方式' : 'Set thinking limits, timeouts and recovery behavior'}
        status={!enabledUpstreams.length ? noProviders
          : zh ? `已守护 ${guardedCount} / ${enabledUpstreams.length}` : `Guarding ${guardedCount} / ${enabledUpstreams.length}`}
        active={guardedCount > 0}
      />
      {openKey === 'guard' && (
        <div className="cap-accordion-body" id="cap-guard">
          <p className="muted">
            {zh ? '选择策略立即生效。手动修改上限后，请在该行保存。接续和工具纠错最多追加一次请求，可能产生费用。'
              : 'Presets apply immediately. Save manual limits per row. Continuation or tool correction may incur one extra request.'}
          </p>
          <details className="cap-help">
            <summary>{zh ? '高级说明 · 自动档、动态响应与接续上限' : 'Advanced · presets and continuation limits'}</summary>
            <div className="cap-compat-grid">
              <div className="cap-compat-item">
                <Sparkles size={14} style={{ color: 'var(--warn)', flex: 'none', marginTop: 1 }} />
                <div>
                  <strong>{zh ? '高风险长思考模型（自动严格档）' : 'Unbounded-Thinking Models (Auto Strict)'}</strong>
                  <small className="muted">
                    {zh
                      ? 'MiniMax、豆包、DeepSeek R1 等默认 12,000 字，断流超时 35 秒。重复推理会提前触发接续。'
                      : 'MiniMax, Doubao and R1 default to 12K characters and 35 s idle. Repetition can trigger earlier continuation.'}
                  </small>
                </div>
              </div>
              <div className="cap-compat-item">
                <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none', marginTop: 1 }} />
                <div>
                  <strong>{zh ? '通用模型（自动标准档）' : 'General Models (Auto Standard)'}</strong>
                  <small className="muted">
                    {zh
                      ? '默认 28,000 字，断流超时 60 秒。高强度工具任务在输出额度允许时可用 56,000 字。手动上限优先，接续可能额外计费。'
                      : '28K characters and 60 s idle. High-effort tool tasks allow 56K if the output budget permits. Manual limits take priority. Continuations may cost extra.'}
                  </small>
                </div>
              </div>
            </div>

            <p className="muted">
              {zh ? '接续与工具纠错合计最多追加一次，可能额外计费。接续最长 60 秒，普通任务最多 2,048 个输出 token，高强度任务最多 4,096 个，原有较低上限优先。'
                : 'One extra generation at most for continuation or tool correction. Charges may apply. Continuations allow 60 s and up to 2,048 output tokens, or 4,096 for high effort. Lower limits take priority.'}
            </p>
            <p className="muted">{zh
              ? '动态响应按任务选择上限。低强度、常规工具或短输出任务为 16K 字 / 60 秒，常规推理为 28K / 120 秒，高强度工具任务在输出额度至少为 16,384 token 时为 56K / 180 秒。严格档最多 12K / 60 秒。时间从首个思考片段起算，收到后续片段时检查。断流单独计时。'
              : 'Responsive limits are 16K chars / 60s for low effort, short outputs or routine tool use, 28K / 120s for standard reasoning, and 56K / 180s for high-effort tools with at least 16,384 output tokens. Strict models stay at 12K / 60s. Time is checked on frames after thinking starts. Idle timeout is separate.'}</p>
          </details>
          {enabledUpstreams.length === 0 ? (
            <div className="cap-empty">
              <span className="muted">{noProviders}</span>
              <button className="secondary-button" onClick={onGoUpstreams}>{zh ? '管理供应商' : 'Manage providers'}</button>
            </div>
          ) : (
            <div className="guard-table">
              <div className="guard-table-head">
                <span>{zh ? '供应商' : 'Provider'}</span>
                <span>{zh ? '守护策略' : 'Strategy'}</span>
                <span>{zh ? '思考上限' : 'Max Thought'}</span>
                <span>{zh ? '断流超时' : 'Idle Timeout'}</span>
                <span style={{ textAlign: 'right' }}>{zh ? '状态' : 'Status'}</span>
              </div>
              {enabledUpstreams.map(u => {
                const isCustom = u.maxThoughtChars !== undefined || u.streamIdleTimeoutMs !== undefined;
                const profile = resolveBuiltInGuardProfile(u.defaultModel ?? '', u.baseUrl);
                const autoStrict = profile.tier === 'strict';
                const defChars = profile.maxThoughtChars;
                const defSec = profile.streamIdleTimeoutMs / 1000;
                const responsive = u.thoughtPolicy === 'responsive' && u.maxThoughtChars === undefined;
                const savedChars = u.maxThoughtChars ?? defChars;
                const savedSec = Math.round((u.streamIdleTimeoutMs ?? defSec * 1000) / 1000);
                const d = guardDrafts[u.id] ?? { maxThoughtChars: savedChars, streamIdleTimeoutSec: savedSec };
                const dirty = d.maxThoughtChars !== savedChars || d.streamIdleTimeoutSec !== savedSec;

                const matchedPreset = responsive ? 'responsive' : !isCustom
                  ? 'auto'
                  : GUARD_PRESETS.find(p => p.chars === d.maxThoughtChars && p.sec === d.streamIdleTimeoutSec)?.id ?? 'custom';

                const onPresetChange = (val: string) => {
                  if (val === 'auto' || val === 'responsive') {
                    setGuardDrafts(prev => ({ ...prev, [u.id]: { maxThoughtChars: defChars, streamIdleTimeoutSec: defSec } }));
                    void handleSaveGuards(u.id, { maxThoughtChars: undefined, streamIdleTimeoutSec: undefined }, val === 'responsive');
                    return;
                  }
                  const p = GUARD_PRESETS.find(x => x.id === val);
                  if (!p) return;
                  const nextVal = { maxThoughtChars: p.chars, streamIdleTimeoutSec: p.sec };
                  setGuardDrafts(prev => ({ ...prev, [u.id]: nextVal }));
                  void handleSaveGuards(u.id, nextVal);
                };

                return (
                  <div key={u.id} className="guard-table-row">
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ display: 'block', fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {u.name}
                      </strong>
                      <span className="muted" style={{ fontSize: 10.5 }}>
                        {responsive ? (zh ? '按任务调整字符与时间' : 'Task-based length and time') : isCustom
                          ? (zh ? '手动覆写' : 'Custom override')
                          : autoStrict
                            ? (zh ? '自动匹配：严格档' : 'Auto: Strict')
                            : (zh ? '自动匹配：按任务调整' : 'Auto: Adaptive')}
                      </span>
                    </div>

                    <select
                      aria-label={zh ? `${u.name} 守护策略` : `${u.name} guard preset`}
                      value={matchedPreset}
                      onChange={e => onPresetChange(e.target.value)}
                      style={{ padding: '5px 26px 5px 8px', fontSize: 11.5 }}
                    >
                      <option value="auto">{zh ? `自动推荐 (${autoStrict ? '12K/35s' : '28–56K/60s'})` : 'Auto (Recommended)'}</option>
                      <option value="responsive">{zh ? '动态响应（按任务）' : 'Responsive by task'}</option>
                      <option value="short">{zh ? '快速收敛 (16K / 60s)' : 'Short thinking (16K / 60s)'}</option>
                      <option value="standard">{zh ? '标准守护 (28K / 60s)' : 'Standard (28K / 60s)'}</option>
                      <option value="strict">{zh ? '严格防空转 (12K / 35s)' : 'Strict (12K / 35s)'}</option>
                      <option value="relaxed">{zh ? '宽松长思考 (60K / 120s)' : 'Relaxed (60K / 120s)'}</option>
                      <option value="off">{zh ? '关闭拦截 (0)' : 'Off (0)'}</option>
                      {matchedPreset === 'custom' && <option value="custom">{zh ? '自定义数值' : 'Custom'}</option>}
                    </select>

                    {responsive ? <span className="tabular-nums">{autoStrict ? '12K' : '16–56K'}</span> : <div className="guard-num-field">
                      <input
                        type="number"
                        min={0}
                        step={2000}
                        aria-label={zh ? `${u.name} 思考上限字符` : `${u.name} max thought chars`}
                        value={d.maxThoughtChars}
                        onChange={e => setGuardDrafts(prev => ({ ...prev, [u.id]: { ...d, maxThoughtChars: Number(e.target.value) } }))}
                      />
                      <span>{zh ? '字' : 'ch'}</span>
                    </div>}

                    <div className="guard-num-field">
                      <input
                        type="number"
                        min={0}
                        step={5}
                        disabled={responsive}
                        aria-label={zh ? `${u.name} 断流超时秒` : `${u.name} idle timeout seconds`}
                        value={d.streamIdleTimeoutSec}
                        onChange={e => setGuardDrafts(prev => ({ ...prev, [u.id]: { ...d, streamIdleTimeoutSec: Number(e.target.value) } }))}
                      />
                      <span>{zh ? '秒' : 's'}</span>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      {dirty ? (
                        <button
                          type="button"
                          className="primary-button"
                          style={{ padding: '4px 10px', fontSize: 11 }}
                          onClick={() => void handleSaveGuards(u.id)}
                        >
                          {zh ? '保存' : 'Save'}
                        </button>
                      ) : (
                        <span className={'mini-tag ' + (d.maxThoughtChars === 0 && d.streamIdleTimeoutSec === 0 ? '' : autoStrict && !isCustom ? 'amber' : 'green')}>
                          {d.maxThoughtChars === 0 && d.streamIdleTimeoutSec === 0 ? (zh ? '已关闭' : 'Off') : (zh ? '已生效' : 'Active')}
                        </span>
                      )}
                    </div>
                    <div className="guard-continuation">
                      <label>
                        {zh ? '触发后' : 'On interruption'}
                        <select
                          aria-label={zh ? `${u.name} 触发后` : `${u.name} on interruption`}
                          value={u.continuationMode ?? 'conservative'}
                          disabled={saving || dirty}
                          onChange={async e => {
                            const continuationMode = e.target.value as Upstream['continuationMode'];
                            setSaving(true);
                            try {
                              await onSaveUpstreams(upstreams.map(item => item.id === u.id ? { ...item, continuationMode } : item));
                            } finally { setSaving(false); }
                          }}
                        >
                          <option value="conservative">{zh ? '稳妥处理（默认）' : 'Conservative (default)'}</option>
                          <option value="quick">{zh ? '尽快收尾' : 'Finish quickly'}</option>
                          <option value="adaptive">{zh ? '自动判断（试用）' : 'Adaptive (preview)'}</option>
                          <option value="off">{zh ? '不追加请求' : 'No extra request'}</option>
                        </select>
                      </label>
                      <small className="muted">
                        {dirty ? (zh ? '请先保存上限。' : 'Save limits first.')
                          : u.continuationMode === 'off'
                            ? (zh ? '不自动接续或纠正工具参数。' : 'No continuation or argument correction.')
                            : !u.continuationMode || u.continuationMode === 'conservative'
                              ? (zh ? '输出额度耗尽时停止。重复推理、达到字符上限或思考时限时最多收尾一次。' : 'Stop on output exhaustion. Retry once for repetition or a thinking limit.')
                              : u.continuationMode === 'adaptive'
                                ? (zh ? '额度允许时保留有限推理，仍可能无法完成。' : 'Allow limited reasoning when possible. Completion is not guaranteed.')
                                : (zh ? '请求模型直接作答。复杂计算可能出错。' : 'Request a direct answer. Complex calculations may be unreliable.')}
                        {u.continuationMode !== 'off' && !dirty && (zh
                          ? ' 可识别的 Desktop 工具任务优先交还客户端接续。连续三次中断且没有新回执时暂停。'
                          : ' Recognized Desktop tool tasks resume in the client. Three interruptions without new results pause the task.')}
                      </small>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
