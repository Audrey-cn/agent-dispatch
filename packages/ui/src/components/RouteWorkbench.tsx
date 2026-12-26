import { PrimaryProvider, type ChangePrimary } from './PrimaryProvider';
import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Brain,
  Plus,
  Check,
  CircleCheck,
  Ellipsis,
  Clock3,
  ChevronRight,
  GripVertical,
  Image,
  Layers,
  Pencil,
  ListOrdered,
  ShieldCheck,
  Terminal,
  Trash2,
  Workflow,
} from 'lucide-react';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import { useI18n } from '../i18n';
import type { ModelCapabilityRecord, Routes, Slot, Upstream, RecordEntry, Target } from '../api/client';
import { auxiliaryRoles, isGroup } from '../orchestration';
import { nativeVisionRecord, sameVisionTarget, visionEvidenceLabel, visionProviderAvailable } from '../vision';
import { SlotGlyph } from './SlotTypePicker';
import { ProviderIcon } from './ProviderIcon';
import { Prompt } from './Workspace';
import { EffectiveSignalFlow } from './EffectiveSignalFlow';
import { prefersNative, inheritedFallbacks } from '../fallbacks';
import { thinkingHint, thinkingLabel } from './SlotThinking';
import { previousProbe, probeLabel, shortProbeLabel, type ProbeSummary } from '../probe-summary';
import type { SlotProbeReport } from '../slot-probe';
import { slotProbeNotice, SlotProbeResults } from './SlotProbeResults';
import { backupReturned, requestResult } from './inspector/analyze';

function modelName(target: Target | undefined, upstream: Upstream | undefined, slotId: string) {
  return parseModelEffort(target?.model || upstream?.defaultModel || slotId).slotId;
}

export function recentMedian(records: RecordEntry[], slot: Slot, now: number, upstream?: Upstream) {
  const target = slot.targets[0];
  if (!target) return null;
  const model = modelName(target, upstream, slot.slotId);
  const values = records
    .filter((r) => {
      const time = Date.parse(r.timestamp);
      return (
        r.slotId === slot.slotId &&
        r.upstreamId === target.upstreamId &&
        r.targetModel === model &&
        time <= now &&
        r.statusCode >= 200 &&
        r.statusCode < 300 &&
        r.ttfbMs != null && Number.isFinite(r.ttfbMs) && r.ttfbMs >= 0 &&
        time >= now - 300000
      );
    })
    .map((r) => r.ttfbMs!)
    .sort((a, b) => a - b);
  const n = values.length;
  return n ? Math.round((values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2) : null;
}
export function RouteWorkbench({
  create,
  onSortingChange,
  routes,
  upstreams,
  records,
  sidecars, capabilities = [],
  edit,
  remove,
  reorder,
  run,
  multimodal = true,
  setDefault,
  choose,
  testing, test,
  inspect,
  selectedSlot,
  selectSlot,
  probeGroup,
}: {
  routes: Routes;
  upstreams: Upstream[];
  records: RecordEntry[];
  sidecars?: import('../api/client').CapabilitySidecarsState | null;
  capabilities?: ModelCapabilityRecord[];
  edit: (s: Slot, section?: 'image' | 'backup' | 'thinking') => void;
  test?: { slotId: string; key?: string; report?: SlotProbeReport; summary?: ProbeSummary };
  remove: (s: Slot) => void;
  reorder: (from: string, to: string) => void;
  create: () => void;
  onSortingChange?: (active: boolean) => void;
  run?: (s: Slot) => void;
  multimodal?: boolean;
  setDefault: (s: Slot) => void;
  choose: ChangePrimary;
  testing: boolean;
  inspect: (r: RecordEntry) => void;
  selectedSlot: string;
  probeGroup: (s: Slot) => void;
  selectSlot: (id: string) => void;
}) {
  const { lang, t } = useI18n(),
    zh = lang === 'zh';
  const id = selectedSlot || routes.defaultSlotId,
    pick = selectSlot,
    [drag, start] = useState(''),
    [over, hover] = useState('');
  const [question, ask] = useState<'group' | 'remove' | null>(null),
    [saving, setSaving] = useState(false);
  const slots = routes.slots,
    s = slots.find((v) => v.slotId === id) ?? slots.find(v => v.slotId === routes.defaultSlotId) ?? slots[0];
  const providers = useMemo(() => new Map(upstreams.map((u) => [u.id, u])), [upstreams]);
  const provider = (key?: string) => (key ? providers.get(key) : undefined);
  const bySlot = useMemo(() => {
    const grouped = new Map<string, RecordEntry[]>();
    for (const record of records) {
      const batch = grouped.get(record.slotId);
      if (batch) batch.push(record);
      else grouped.set(record.slotId, [record]);
    }
    return grouped;
  }, [records]);
  const [more, setMore] = useState('');
  const [showProbe, setShowProbe] = useState(false);
  const [sorting, setSorting] = useState(false);
  // Each move saves immediately. Offer a single restart when sorting ends.
  useEffect(() => {
    if (!sorting) return;
    onSortingChange?.(true);
    return () => onSortingChange?.(false);
  }, [sorting, onSortingChange]);
  useEffect(() => {
    ask(null);
    setMore('');
    setShowProbe(false);
  }, [s?.slotId]);
  const add = <button type="button" className="new-route" onClick={create} aria-haspopup="dialog">
    <Plus size={17} />
    {upstreams.length ? (zh ? '添加槽位' : 'Add slot') : (zh ? '添加供应商' : 'Add provider')}
  </button>;
  if (!s)
    return (
      <div className="empty-work">
        <Layers size={32} />
        <h2>{zh ? '创建第一个模型槽位' : 'Create your first model slot'}</h2>
        <p>
          {upstreams.length
            ? zh ? '选择单个模型或模型编排组，所有客户端共用这份列表。' : 'Choose one model or a model group for your shared catalog.'
            : zh ? '先添加供应商，再把模型分配给槽位。' : 'Add a provider before assigning models to a slot.'}
        </p>
        {add}
      </div>
    );
  const target = s.targets[0],
    primary = provider(target?.upstreamId),
    index = slots.indexOf(s);
  const name = s.displayName || s.slotId;
  const model = modelName(target, primary, s.slotId);
  const isDefault = routes.defaultSlotId === s.slotId;
  const targetLabel = (item?: Target) => {
    if (!item) return t.routing.noUpstream;
    const source = provider(item.upstreamId);
    return (source?.name || item.upstreamId || t.routing.noUpstream) + ' · ' + modelName(item, source, s.slotId);
  };
  const targetPath = (item: Target) => {
    const source = provider(item.upstreamId);
    return <><i>{source?.name || item.upstreamId || t.routing.noUpstream}</i> · {modelName(item, source, s.slotId)}</>;
  };
  const last = bySlot.get(s.slotId)?.find((r) =>
    Number.isFinite(Date.parse(r.timestamp)) && (
      (r.upstreamId === target?.upstreamId && r.targetModel === model) ||
      r.failoverAttempts?.some(a => a.upstreamId === target?.upstreamId && a.model === model)
    ),
  );
  const outcome = last && requestResult(last, lang);
  const shift = (step: number) => reorder(s.slotId, slots[index + step]!.slotId);
  const now = Date.now();
  const medians = slots.map((v) => recentMedian(bySlot.get(v.slotId) ?? [], v, now, provider(v.targets[0]?.upstreamId)));
  const hasLatency = medians.some((ms) => ms !== null);
  const roles = auxiliaryRoles(s);
  const fallback = s.targets[1];
  const inherited = inheritedFallbacks(s, routes, upstreams, capabilities);
  const backupCount = Math.max(0, s.targets.length - 1);
  const probeKey = routes.probeKeys?.[s.slotId];
  const current = test?.slotId === s.slotId && test.key === probeKey ? test : undefined;
  const summary = current?.summary ?? previousProbe(probeKey);
  const pending = testing && !!current;
  const passed = summary?.text === 'ok' && (summary.image === 'native' || summary.image === 'relay');
  const checkedAt = summary && new Date(summary.at).toLocaleString(zh ? 'zh-CN' : 'en-US', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const visionProfile = target && nativeVisionRecord({ ...target, model }, capabilities);
  const readers = roles.filter(role => role.kind === 'vision');
  const usesReader = !!s.visionFallback || readers.length > 0;
  const primaryRejected = !usesReader && visionProfile?.imageEvidence === 'rejected';
  const nativeVision = !usesReader && visionProviderAvailable(primary) &&
    s.supportsImages && visionProfile?.supportsImages !== false;
  const verifiedOff = !usesReader && !nativeVision && visionProviderAvailable(primary) &&
    visionProfile?.imageEvidence === 'verified' && visionProfile.supportsImages;
  const thinkingProfile = target && capabilities.find(profile =>
    !profile.imageOnly && sameVisionTarget(profile, { ...target, model }));
  const visionTitle = verifiedOff ? (zh
    ? '合成图测试已通过。日常图片接收单独控制，点击开启主模型原生识图。'
    : 'The synthetic image test passed. Image delivery is controlled separately. Click to enable native vision.')
    : s.visionFallback ? targetLabel(s.visionFallback)
    : readers.length ? readers.map(role => targetLabel(role.target)).join(' · ')
    : targetLabel(target) + ' · ' + visionEvidenceLabel(model, visionProfile, zh);
  const visionLabel = s.visionFallback ? (zh ? '独立代读' : 'Local relay')
    : readers.length ? (readers[0]?.visionMode === 'relay' ? (zh ? '代读' : 'Relay') : (zh ? '直接回答' : 'Direct'))
    : primaryRejected ? (zh ? '已拒收' : 'Rejected')
    : nativeVision ? (zh ? '原生' : 'Native')
    : verifiedOff ? (zh ? '支持 · 未开启' : 'Verified · off')
    : visionProfile?.supportsImages && visionProviderAvailable(primary) ? (zh ? '未开启' : 'Off')
    : (zh ? '未设置' : 'Not set');
  const notice = slotProbeNotice(zh, multimodal);
  const fullResult = summary ? probeLabel(summary, zh) + ' · ' + checkedAt : '';
  const delivery = verifiedOff && !isGroup(s) ? (zh
    ? '合成图测试已通过，日常图片接收单独控制。请在编辑的高级设置中开启。'
    : 'The synthetic check passed. Enable regular image delivery in advanced settings.') : '';
  const probeTitle = [summary && fullResult, delivery, summary ? (zh ? '点击复测' : 'Retest') + ' · ' + notice : notice]
    .filter(Boolean).join('\n');
  return (
    <div className="work-grid">
      <div
        className="ordered-list"
        data-sorting={sorting}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && sorting) {
            setSorting(false);
            e.currentTarget.querySelector<HTMLButtonElement>('.sort-list')?.focus();
          }
        }}
      >
        <div className="work-label">
          <span>{zh ? '客户端共享槽位' : 'Shared slots'} · {slots.length}</span>
            <div>
              {sorting && [-1, 1].map((v) => (
                <button
                  key={v}
                  className="icon-button"
                  disabled={!slots[index + v]}
                  onClick={() => shift(v)}
                  aria-label={v < 0 ? (zh ? '上移' : 'Move up') : zh ? '下移' : 'Move down'}
                >
                  {v < 0 ? <ArrowUp size={15} /> : <ArrowDown size={15} />}
                </button>
              ))}
              <button className="sort-list" aria-pressed={sorting} onClick={() => setSorting(!sorting)}>
                {sorting ? <Check size={15} /> : <ListOrdered size={16} />}
                {sorting ? (zh ? '完成' : 'Done') : (zh ? '排序' : 'Sort')}
              </button>
            </div>
        </div>
        {slots.map((v, i) => {
          const a = v.targets[0],
            source = provider(a?.upstreamId),
            label = v.displayName || v.slotId,
            resolvedModel = modelName(a, source, v.slotId),
            ms = medians[i] ?? null;
          return (
            <button
              key={v.slotId}
              data-slot={v.slotId}
              className={'work-row' + (over === v.slotId ? ' over' : '')}
              aria-pressed={v === s}
              onClick={() => pick(v.slotId)}
              onKeyDown={(e) => {
                if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
                const next =
                  e.key === 'ArrowUp'
                    ? i - 1
                    : e.key === 'ArrowDown'
                      ? i + 1
                      : e.key === 'Home'
                        ? 0
                        : e.key === 'End'
                          ? slots.length - 1
                          : -1;
                if (!slots[next]) return;
                e.preventDefault();
                pick(slots[next]!.slotId);
                e.currentTarget.parentElement
                  ?.querySelectorAll<HTMLButtonElement>('.work-row')
                  [next]?.focus();
              }}
              title={label + ' · ' + resolvedModel}
              onDragStart={(e) => {
                if (!sorting) return;
                start(v.slotId);
                e.dataTransfer.setData('text/plain', v.slotId);
              }}
              onDragOver={(e) => {
                if (!drag || !sorting) return;
                e.preventDefault();
                hover(v.slotId);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag && sorting && drag !== v.slotId) {
                  pick(drag);
                  reorder(drag, v.slotId);
                }
                hover('');
              }}
              onDragEnd={() => {
                start('');
                hover('');
              }}
            >
              {sorting && (
                <span draggable className="gripper">
                  <GripVertical size={15} />
                </span>
              )}
              {source && !isGroup(v) ? (
                <ProviderIcon provider={source} size={37} />
              ) : (
                <span className={'route-tile' + (isGroup(v) ? ' tint2' : '')}>
                  <SlotGlyph group={isGroup(v)} />
                </span>
              )}
              <span className="work-name">
                <span className="slot-title">
                  <strong>{label}</strong>
                  {isGroup(v) && <em className="group-badge">{zh ? '编排组' : 'Group'}</em>}
                  {routes.defaultSlotId === v.slotId && <em><Check size={12} />{zh ? '默认' : 'Default'}</em>}
                </span>
                <small>
                  {resolvedModel} · {source?.name || t.routing.noUpstream}
                </small>
              </span>
              {hasLatency && <span className="latency">{ms === null ? '—' : ms + ' ms'}</span>}
            </button>
          );
        })}
        {!sorting && add}
        {hasLatency && (
          <div className="work-note">
            <Clock3 size={14} />
            {zh ? '近 5 分钟首字节延迟中位数' : 'Median time to first byte · last 5 min'}
          </div>
        )}
      </div>
      <section className="route-detail" aria-label={name}
        data-native-verified={!isGroup(s) && visionProfile?.imageEvidence === 'verified' &&
          prefersNative(s, upstreams, capabilities) || undefined}>
        <div className="slot-key">
          <div className="identity">
            <h2 title={name}>{name}</h2>
            <small>{isGroup(s) ? (zh ? '模型编排组' : 'Model group') : (zh ? '单个模型' : 'Single model')}</small>
          </div>
          <button className="secondary-button edit-route" onClick={() => edit(s)}>
            <Pencil size={15} />
            {zh ? '编辑' : 'Edit'}
          </button>
          <div
            className="more-actions"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setMore('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setMore('');
                e.currentTarget.querySelector('button')?.focus();
              }
            }}
          >
            <button
              className="icon-button extra"
              aria-label={zh ? '更多槽位操作' : 'More slot actions'}
              aria-expanded={more === s.slotId}
              onClick={() => setMore(more === s.slotId ? '' : s.slotId)}
            >
              <Ellipsis size={18} />
            </button>
            {more === s.slotId && (
              <div className="action-pop">
                {summary && <button type="button" data-open-probe aria-haspopup="dialog"
                  onClick={event => {
                    event.currentTarget.closest('.more-actions')?.querySelector('button')?.focus();
                    setMore('');
                    setShowProbe(true);
                  }}>
                  <Activity size={15} />{zh ? '上次测试详情' : 'Last test details'}
                </button>}
                <button
                  disabled={isDefault || saving}
                  onClick={() => {
                    setMore('');
                    setDefault(s);
                  }}
                >
                  <CircleCheck size={15} />
                  {isDefault ? (zh ? '已是默认槽位' : 'Already default') : (zh ? '设为默认槽位' : 'Make default')}
                </button>
                <button
                  disabled={saving}
                  onClick={(e) => {
                    e.currentTarget.closest('.more-actions')?.querySelector('button')?.focus();
                    setMore('');
                    ask('remove');
                  }}
                >
                  <Trash2 size={15} />
                  {zh ? '删除槽位…' : 'Delete slot…'}
                </button>
              </div>
            )}
          </div>
        </div>

        <PrimaryProvider slot={s} upstreams={upstreams} zh={zh} disabled={saving || testing}
          choose={async (slot, id, nextModel) => {
            setSaving(true);
            try {
              await choose(slot, id, nextModel);
            } finally {
              setSaving(false);
            }
          }}
        />

        <EffectiveSignalFlow slot={s} zh={zh} isDefault={isDefault} primary={primary}
          resolvedModel={model} nativeVision={!!nativeVision} sidecars={sidecars}
          readerProviderName={provider((s.visionFallback ?? readers[0]?.target ?? inherited.vision)?.upstreamId)?.name}
          readerModel={(() => {
            const readerTarget = s.visionFallback ?? readers[0]?.target ?? inherited.vision;
            return readerTarget ? modelName(readerTarget, provider(readerTarget.upstreamId), s.slotId) : undefined;
          })()}
          synergyMembers={isGroup(s) ? roles.filter(r => r.kind !== 'vision').map(role => {
            const src = provider(role.target.upstreamId);
            return {
              id: role.id,
              roleLabel: role.label?.trim() || t.v23.roleKinds[role.kind],
              model: modelName(role.target, src, s.slotId),
              providerName: src?.name,
              triggerHint: role.kind === 'executor'
                ? (zh ? '工具轮次分流' : 'Tool turns')
                : (zh ? '规则匹配分流' : 'Rule match'),
              enabled: src ? Boolean(src.enabled) : true,
            };
          }) : undefined}
          firstBackupProvider={provider(fallback?.upstreamId)}
          inheritedFailureProvider={provider(inherited.failure?.upstreamId)}
          activeFlow={pending || !!bySlot.get(s.slotId)?.some(record => {
            const age = now - Date.parse(record.timestamp);
            return age >= 0 && age <= 60000 && record.statusCode >= 200 && record.statusCode < 300;
          })}
          onEditPrimary={() => edit(s)} onEditSynergy={() => edit(s)}
          onEditVision={() => edit(s, 'image')} onEditStandby={() => edit(s, 'backup')}
        />
        <div className="path-rows">
          {isGroup(s) && !roles.length && (
            <small>{zh ? '暂无辅助位，点击编辑添加' : 'Edit to add auxiliary roles'}</small>
          )}
          {isGroup(s) && roles.map((role) => {
            if (role.kind === 'vision') return null;
            const RoleIcon = role.kind === 'executor' ? Terminal : Workflow;
            return (
              <div className="path-item" key={role.id}>
                <RoleIcon size={15} />
                <small>
                  {role.label || t.v23.roleKinds[role.kind]}
                </small>
                <span>{targetPath(role.target)}</span>
              </div>
            );
          })}
          {isGroup(s) && target && <button type="button" className="path-item" data-edit-image title={visionTitle}
            data-native-verified={nativeVision && visionProfile?.imageEvidence === 'verified' || undefined}
            onClick={() => edit(s, 'image')}>
            <Image size={15} />
            <small>{zh ? '图片处理' : 'Image handling'}</small>
            <span>{visionLabel}</span>
            <ChevronRight size={14} />
          </button>}
          {isGroup(s) && target && <button type="button" className="path-item" data-edit-backup onClick={() => edit(s, 'backup')}>
            <ShieldCheck size={16} />
            <small>{zh ? '故障备援' : 'Failover'}</small>
            <span title={s.targets.slice(1).map(targetLabel).join(' → ')}>
              {fallback ? (zh ? backupCount + ' 个' : backupCount + (backupCount === 1 ? ' backup' : ' backups'))
                : (zh ? '未设置' : 'Not set')}
            </span>
            <ChevronRight size={14} />
          </button>}
          {target && <button type="button" className="path-item" data-edit-thinking title={thinkingHint(s, zh)} onClick={() => edit(s, 'thinking')}>
            <Brain size={15} />
            <small>{zh ? '思考' : 'Thinking'}</small>
            <span title={s.effortVariants?.map(v => v.label || t.routing.effort[v.effort]).join(' · ')}>
              {thinkingLabel(s, zh, thinkingProfile)}
            </span>
            <ChevronRight size={14} />
          </button>}
        </div>

        <div className="latest-flow">
          {!primary?.enabled && <small>{zh ? '供应商不可用' : 'Provider unavailable'}</small>}
          {last && outcome ? (
            <button className="inspect-request" onClick={() => inspect(last)} title={outcome.label}>
              <span>{outcome.tone === 'warning' || last.statusCode === 504 || backupReturned(last)
                ? outcome.label : (zh ? '最近请求' : 'Latest request')}</span>
              <time dateTime={last.timestamp}>{new Date(last.timestamp).toLocaleTimeString(zh ? 'zh-CN' : 'en-US')}</time>
              <em className={outcome.tone === 'ok' ? 'success' : outcome.tone}>HTTP {last.statusCode}</em>
              <ChevronRight size={15} />
            </button>
          ) : primary?.enabled && (
            <small>{zh ? '暂无该模型的请求记录' : 'No requests for this model'}</small>
          )}
        </div>

        <div className="route-actions">
          <button
            className="secondary-button test-route"
            disabled={saving || testing || !primary?.enabled || !run}
            aria-describedby="route-probe-notice" title={probeTitle}
            aria-label={pending ? undefined : summary ? fullResult + ' · ' + (zh ? '复测' : 'Retest') : undefined}
            aria-live="polite" aria-busy={pending}
            data-outcome={pending || !summary ? undefined : passed ? 'passed' : 'partial'}
            onClick={() => run?.(s)}
          >
            <Activity size={16} />
            {pending ? (zh ? '测试中…' : 'Testing…') : summary ?
              <span data-probe-label>{shortProbeLabel(summary, zh)}</span>
              : (zh ? '一键测试' : 'Test model')}
          </button>
          {isGroup(s) && (
            <button
              className="secondary-button test-group"
              disabled={saving || testing}
              onClick={() => ask('group')}
            >
              <Workflow size={16} />
              {zh ? '测试编排…' : 'Test group…'}
            </button>
          )}
        </div>
        <span id="route-probe-notice">{notice}</span>
      </section>
      {showProbe && summary && <Prompt title={zh ? '上次测试详情' : 'Last test details'} close={() => setShowProbe(false)}>
        <div data-inline-probe>
          <p>{fullResult}</p>
          {current?.report ? <SlotProbeResults report={current.report} />
            : <small>{zh ? '仅保留检测状态，未保存模型回复。' : 'Only the result status is saved. Model replies are not stored.'}</small>}
        </div>
      </Prompt>}
      {question && (
        <Prompt
          title={(question === 'remove' ? (zh ? '删除槽位' : 'Delete slot') : (zh ? '测试编排' : 'Test group')) + ' · ' + name}
          close={() => ask(null)}
        >
          <p>
            {question === 'group'
              ? zh
                ? '将测试编排成员的通路，并在适用时发送测试图验证槽位的识图通路。调用可能产生费用。'
                : 'This checks group members and, when applicable, sends a test image through the slot. Charges may apply.'
                : zh
                  ? '将从模型列表中移除此槽位。'
                  : 'Remove this slot from the model list?'}
          </p>
          {question !== 'remove' && (
            <div className="preview-targets">
              <div>
                <strong>{zh ? '主模型' : 'Primary'}</strong>
                <span>{targetLabel(target)}</span>
              </div>
              {question === 'group' && roles.map((role) => (
                <div key={role.id}>
                  <strong>{role.label || t.v23.roleKinds[role.kind]}</strong>
                  <span>{targetLabel(role.target)}</span>
                </div>
              ))}
              {fallback && (
                <small>{zh ? '主模型不可用时可能调用备援模型。' : 'A fallback model may be called if the primary is unavailable.'}</small>
              )}
            </div>
          )}
          <button className="secondary-button" onClick={() => ask(null)}>{zh ? '取消' : 'Cancel'}</button>
          <button
            className={question === 'remove' ? 'primary-button discard' : 'primary-button'}
            disabled={saving || (question !== 'remove' && testing)}
            onClick={() => {
              if (question === 'remove') remove(s);
              else probeGroup(s);
              ask(null);
            }}
          >
            {question === 'remove' ? (zh ? '确认删除' : 'Delete slot') : (zh ? '开始测试' : 'Run test')}
          </button>
        </Prompt>
      )}
    </div>
  );
}
