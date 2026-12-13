import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Brain,
  Box,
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
import { useI18n, fill } from '../i18n';
import type { Routes, Slot, Upstream, RecordEntry, Target } from '../api/client';
import { auxiliaryRoles, isGroup } from '../orchestration';
import { Prompt } from './Workspace';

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
  onSortingChange,
  routes,
  upstreams,
  records,
  edit,
  remove,
  reorder,
  run,
  setDefault,
  choose,
  testing,
  inspect,
  selectedSlot,
  selectSlot,
  groups,
  probeGroup,
}: {
  routes: Routes;
  upstreams: Upstream[];
  records: RecordEntry[];
  edit: (s: Slot) => void;
  remove: (s: Slot) => void;
  reorder: (from: string, to: string) => void;
  onSortingChange?: (active: boolean) => void;
  run: (s: Slot) => void;
  setDefault: (s: Slot) => void;
  choose: (slot: Slot, id: string) => Promise<void>;
  testing: boolean;
  inspect: (r: RecordEntry) => void;
  selectedSlot: string;
  groups: boolean;
  probeGroup: (s: Slot) => void;
  selectSlot: (id: string) => void;
}) {
  const { lang, t } = useI18n(),
    zh = lang === 'zh';
  const id = selectedSlot || routes.defaultSlotId,
    pick = selectSlot,
    [drag, start] = useState(''),
    [over, hover] = useState('');
  const [question, ask] = useState<'test' | 'group' | 'remove' | null>(null),
    [saving, setSaving] = useState(false);
  const slots = groups ? routes.slots.filter(isGroup) : routes.slots,
    s = slots.find((v) => v.slotId === id) ?? slots[0];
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
  const [sorting, setSorting] = useState(false);
  // Each move saves immediately. Offer a single restart when sorting ends.
  useEffect(() => {
    if (!sorting) return;
    onSortingChange?.(true);
    return () => onSortingChange?.(false);
  }, [sorting, onSortingChange]);
  useEffect(() => {
    setSorting(false);
    start('');
    hover('');
  }, [groups]);
  useEffect(() => {
    ask(null);
    setMore('');
  }, [s?.slotId]);
  if (!s)
    return (
      <div className="empty-work">
        <Layers size={32} />
        <h2>{groups ? t.orchestrator.createFirst : zh ? '创建第一条路由' : 'Create your first route'}</h2>
        <p>
          {upstreams.length
            ? zh
              ? groups
                ? '选择主模型，再按需添加视觉、执行或自定义角色。'
                : '给槽位取一个名字，再选择供应商和模型。'
              : groups
                ? 'Choose a primary model and add vision, executor or custom roles.'
                : 'Name a slot and choose a provider and model.'
            : zh
              ? '先连接一个供应商，再选择模型。'
              : 'Connect a provider before choosing a model.'}
        </p>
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
  const valid = upstreams.filter(
    (u) => u.enabled && (s.targets.some((x) => x.upstreamId === u.id) || (target?.model && u.defaultModel === target.model)),
  );
  const last = bySlot.get(s.slotId)?.find((r) =>
    r.upstreamId === target?.upstreamId && r.targetModel === model && Number.isFinite(Date.parse(r.timestamp)),
  );
  const shift = (step: number) => reorder(s.slotId, slots[index + step]!.slotId);
  const now = Date.now();
  const medians = slots.map((v) => recentMedian(bySlot.get(v.slotId) ?? [], v, now, provider(v.targets[0]?.upstreamId)));
  const hasLatency = medians.some((ms) => ms !== null);
  const roles = auxiliaryRoles(s);
  const fallback = s.targets[1];
  const testTitle = question === 'group' ? (zh ? '测试编排' : 'Test group') : (zh ? '测试路由' : 'Test route');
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
          <span>
            {groups
              ? zh
                ? '每个编排占一个模型槽位'
                : 'Each group uses one model slot'
              : zh
                ? 'Antigravity 显示顺序'
                : 'Antigravity display order'}
          </span>
          {!groups && (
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
          )}
        </div>
        {slots.map((v, i) => {
          const a = v.targets[0],
            source = provider(a?.upstreamId),
            label = v.displayName || v.slotId,
            resolvedModel = modelName(a, source, v.slotId),
            ms = medians[i] ?? null,
            Icon = isGroup(v) ? Layers : Box;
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
                if (!sorting || groups) return;
                start(v.slotId);
                e.dataTransfer.setData('text/plain', v.slotId);
              }}
              onDragOver={(e) => {
                if (!drag || !sorting || groups) return;
                e.preventDefault();
                hover(v.slotId);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag && sorting && !groups && drag !== v.slotId) {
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
              {!groups && sorting && (
                <span draggable className="gripper">
                  <GripVertical size={15} />
                </span>
              )}
              <span className={'route-tile' + (isGroup(v) ? ' tint2' : '')}>
                <Icon size={20} />
              </span>
              <span className="work-name">
                <span className="slot-title">
                  <strong>{label}</strong>
                  {routes.defaultSlotId === v.slotId && <em><Check size={12} />{zh ? '默认' : 'Default'}</em>}
                </span>
                <small>
                  {resolvedModel} · {source?.name || t.routing.noUpstream}
                </small>
                {groups && auxiliaryRoles(v).length > 0 && (
                  <small className="role-summary">
                    {auxiliaryRoles(v)
                      .map(
                        (r) =>
                          (r.label || t.v23.roleKinds[r.kind]) +
                          ' · ' +
                          (r.target.model || provider(r.target.upstreamId)?.name || '—'),
                      )
                      .join('　')}
                  </small>
                )}
              </span>
              {hasLatency && <span className="latency">{ms === null ? '—' : ms + ' ms'}</span>}
            </button>
          );
        })}
        {hasLatency && (
          <div className="work-note">
            <Clock3 size={14} />
            {zh ? '近 5 分钟首字节延迟中位数' : 'Median time to first byte · last 5 min'}
          </div>
        )}
      </div>
      <section className="route-detail" aria-label={name}>
        <div className="slot-key">
          <div className="identity">
            <h2 title={name}>{name}</h2>
            <small>{isGroup(s) ? (zh ? '协同编排' : 'Orchestration') : (zh ? '单个模型' : 'Single model')}</small>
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

        <label className="pick-primary">
          <span className="work-label">
            <strong>{zh ? '主供应商' : 'Primary provider'}</strong>
            <small>{zh ? '下次请求生效' : 'Applies on next request'}</small>
          </span>
          <select
            aria-label={zh ? '切换主供应商' : 'Change primary provider'}
            title={targetLabel(target)}
            disabled={saving || !target}
            value={primary?.id ?? ''}
            onChange={async (e) => {
              setSaving(true);
              try {
                await choose(s, e.currentTarget.value);
              } finally {
                setSaving(false);
              }
            }}
          >
            {!valid.some((u) => u.id === primary?.id) && (
              <option value={primary?.id ?? ''} disabled>{targetLabel(target)}</option>
            )}
            {valid.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name || u.id} · {modelName(s.targets.find(x => x.upstreamId === u.id), u, s.slotId)}
              </option>
            ))}
          </select>
        </label>

        <div className="path-rows">
          {isGroup(s) && !roles.length && (
            <small>{zh ? '暂无辅助位，点击编辑添加' : 'Edit to add auxiliary roles'}</small>
          )}
          {isGroup(s) && roles.map((role) => {
            const RoleIcon = role.kind === 'vision' ? Image : role.kind === 'executor' ? Terminal : Workflow;
            return (
              <div className="path-item" key={role.id}>
                <RoleIcon size={15} />
                <small>
                  {role.label || t.v23.roleKinds[role.kind]}
                  {role.kind === 'vision' && role.visionMode === 'relay' && (zh ? ' · 接力' : ' · Relay')}
                </small>
                <span>{targetPath(role.target)}</span>
              </div>
            );
          })}
          <div className="path-item">
            <ShieldCheck size={16} />
            <small>{zh ? '自动备援' : 'Fallback'}</small>
            <span title={s.targets.slice(1).map(targetLabel).join(' → ')}>
              {fallback ? targetPath(fallback) : (zh ? '未设置' : 'None')}
              {s.targets.length > 2 && ' +' + (s.targets.length - 2)}
            </span>
          </div>
        </div>

        {(s.supportsImages || s.supportsThinking) && (
          <div className="slot-abilities">
            <small>{zh ? '槽位能力' : 'Capabilities'}</small>
            {s.supportsImages && (
              <span data-tooltip={t.routing.imagesOn}>
                <Image size={14} />
                {zh ? '视觉' : 'Vision'}
              </span>
            )}
            {s.supportsThinking && (
              <span data-tooltip={fill(t.routing.effortCount, { n: s.effortVariants?.length || 0 })}>
                <Brain size={14} />
                {zh ? '思考' : 'Thinking'}
              </span>
            )}
          </div>
        )}

        <div className="latest-flow">
          {!primary?.enabled && <small>{zh ? '供应商不可用' : 'Provider unavailable'}</small>}
          {last ? (
            <button className="inspect-request" onClick={() => inspect(last)}>
              <span>{zh ? '最近请求' : 'Latest request'}</span>
              <time dateTime={last.timestamp}>{new Date(last.timestamp).toLocaleTimeString(zh ? 'zh-CN' : 'en-US')}</time>
              <em className={last.statusCode >= 200 && last.statusCode < 300 ? 'success' : ''}>HTTP {last.statusCode}</em>
              <ChevronRight size={15} />
            </button>
          ) : primary?.enabled && (
            <small>{zh ? '暂无该模型的请求记录' : 'No requests for this model'}</small>
          )}
        </div>

        <div className="route-actions">
          <button
            className="secondary-button test-route"
            disabled={saving || testing || !primary?.enabled}
            onClick={() => ask('test')}
          >
            <Activity size={16} />
            {zh ? '测试路由…' : 'Test route…'}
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
      </section>
      {question && (
        <Prompt
          title={(question === 'remove' ? (zh ? '删除槽位' : 'Delete slot') : testTitle) + ' · ' + name}
          close={() => ask(null)}
        >
          <p>
            {question === 'group'
              ? zh
                ? '将分别测试主模型和各辅助模型。每次调用都可能产生费用。'
                : 'Each model in the group will be tested separately. Each call may incur charges.'
              : question === 'test'
                ? zh
                  ? '将向当前路由发送带图片和工具的测试请求，可能产生调用费用。'
                  : 'A live request with an image and tools will be sent through this route. Charges may apply.'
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
              {question === 'test' && isGroup(s) && roles.length > 0 && (
                <small>{zh ? '路由规则可能将请求分配给辅助模型。' : 'Routing rules may direct this request to an auxiliary model.'}</small>
              )}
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
              else if (question === 'group') probeGroup(s);
              else run(s);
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
