import { SlotTypePicker } from './SlotTypePicker';
import {CircleCheck as Positive, CircleX as Negative} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Brain, Layers, Plus, Shield, Trash2, X } from 'lucide-react';
import type {
  AuxiliaryRole,
  AuxiliaryRoleKind,
  Effort,
  Routes,
  Slot,
  SynergyProbeResult,
  Target,
  Upstream,
} from '../api/client';
import { useI18n } from '../i18n';
import { resolveAutoThinkingTiers } from '../model-defaults';
import { contextMembers, UNKNOWN_CONTEXT, LEGACY_CONTEXT, LEGACY_OUTPUT } from '../../../core/src/router/group-context';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import { auxiliaryRoles, groupContext, saveGroupDraft, usesAutoContext } from '../orchestration';
import ModelSelect, { inferDefaultModelForUpstream } from './ModelSelect';
import { Prompt } from './Workspace';

const kinds = ['executor', 'vision', 'frontend', 'custom'] as const;
const efforts: Effort[] = ['low', 'medium', 'high', 'max'];
const effortOrder: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export type GroupInput = { slot: Slot; keywords: Record<string, string> };
interface Props {
  initial: Slot | null;
  routes: Routes;
  upstreams: Upstream[];
  save: (routes: Routes) => Promise<boolean>;
  close: () => void;
  selected: (id: string) => void;
  resume?: GroupInput;
  switchToSingle?: (input: GroupInput) => void;
}

export default function OrchestratorDeck({
  initial,
  routes,
  upstreams,
  save,
  close,
  selected,
  switchToSingle,
  resume,
}: Props) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const L = (cn: string, en: string) => (zh ? cn : en);
  const [draft, setDraft] = useState<Slot>(
    () =>
      initial ?? resume?.slot ?? {
        slotId: 'orchestrator-' + Date.now().toString(36),
        displayName: '',
        kind: 'orchestrator',
        autoContext: true,
        maxTokens: LEGACY_CONTEXT,
        maxOutputTokens: LEGACY_OUTPUT,
        supportsImages: true,
        targets: [],
        synergy: { enabled: true, auxiliaryRoles: [] },
      },
  );
  const [keywords, setKeywords] = useState<Record<string, string>>(resume?.keywords ?? {});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [added, setAdded] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (added)
      body.current?.querySelector('[data-role-id="' + added + '"]')?.scrollIntoView({ block: 'nearest' });
  }, [added]);
  const roles = auxiliaryRoles(draft);
  const setRoles = (next: AuxiliaryRole[]) =>
    setDraft({ ...draft, synergy: { enabled: true, auxiliaryRoles: next } });
  const patch = (id: string, values: Partial<AuxiliaryRole>) =>
    setRoles(roles.map((r) => (r.id === id ? { ...r, ...values } : r)));
  const primary = draft.targets[0];
  const tiers = resolveAutoThinkingTiers(primary?.model ?? '');
  const mode =
    tiers.mode === 'levels'
      ? L('多档预算', 'Multi-tier')
      : tiers.mode === 'toggle'
        ? L('轻/深两档', '2-tier')
        : L('无思考链', 'None');
  const id = draft.slotId.trim();
  const reserved = !!parseModelEffort(id).effort;
  const duplicate = routes.slots.some((s) => s.slotId !== initial?.slotId && s.slotId === id);
  const missing = initial && !routes.slots.some((s) => s.slotId === initial.slotId);
  const context = groupContext(draft, upstreams);
  const autoContext = usesAutoContext(draft);
  const roleNames: Record<string, string> = {
    ...t.v23.roleKinds, primary: t.orchestrator.primary, backup: L('备援', 'Backup'),
  };
  const limits = autoContext ? contextMembers(draft, upstreams).filter(m => m.maxTokens === context) : [];
  const fallback = UNKNOWN_CONTEXT.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const invalidContext = !Number.isSafeInteger(context) || context < 2 * draft.maxOutputTokens;
  const invalid =
    reserved ||
    invalidContext ||
    !id ||
    duplicate ||
    missing ||
    !primary?.upstreamId ||
    roles.some((r) => !r.target.upstreamId);
  const suggested = primary?.model ? t.orchestrator.namePrefix + primary.model : L('新编排组', 'New group');
  function add(kind: AuxiliaryRoleKind) {
    const upstreamId = upstreams.find((u) => u.enabled)?.id ?? upstreams[0]?.id ?? '';
    const model = inferDefaultModelForUpstream(
      upstreamId,
      upstreams,
      routes,
      kind === 'vision' ? 'vision' : 'general',
    );
    const roleId = kind + '-' + crypto.randomUUID();
    setRoles([...roles, { id: roleId, kind, target: { upstreamId, model } }]);
    setAdded(roleId);
  }
  function targetFields(target: Target | undefined, r?: AuxiliaryRole) {
    const uid = target?.upstreamId || '';
    const name = r ? t.v23.roleKinds[r.kind] : t.orchestrator.primary;
    return (
      <div className="group-fields">
        <select
          aria-label={name}
          value={uid}
          onChange={(e) => {
            const upstreamId = e.target.value;
            const existing = !r ? draft.targets.find((x) => x.upstreamId === upstreamId) : undefined;
            const next = existing ?? {
              upstreamId,
              model: inferDefaultModelForUpstream(
                upstreamId,
                upstreams,
                routes,
                r?.kind === 'vision' ? 'vision' : 'general',
              ),
            };
            if (r) patch(r.id, { target: next });
            else
              setDraft({
                ...draft,
                targets: [next, ...draft.targets.filter((x) => x.upstreamId !== upstreamId)],
              });
          }}
        >
          {!upstreams.some((u) => u.id === uid) && (
            <option value={uid} disabled>
              {uid || t.routing.chooseUpstream}
            </option>
          )}
          {upstreams.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
              {u.enabled ? '' : t.routing.disabled}
            </option>
          ))}
        </select>
        <ModelSelect
          key={uid}
          ariaLabel={name + ' · ' + t.routing.targetModel}
          upstreamId={uid}
          upstreams={upstreams}
          routes={routes}
          value={target?.model ?? ''}
          zh={zh}
          placeholder={t.routing.modelPlaceholder}
          onChange={(model) => {
            if (!target) return;
            if (r) patch(r.id, { target: { ...target, model } });
            else setDraft({ ...draft, targets: [{ ...target, model }, ...draft.targets.slice(1)] });
          }}
        />
      </div>
    );
  }
  async function commit() {
    if (saving || invalid) return;
    setSaving(true);
    setFailed(false);
    try {
      const next = roles.map((r) => {
        if (!Object.hasOwn(keywords, r.id)) return r;
        const list = keywords[r.id]!.split(/[,，]/)
          .map((v) => v.trim())
          .filter(Boolean);
        return { ...r, matchKeywords: list.length ? list : undefined };
      });
      const slot = {
        ...draft,
        slotId: id,
        displayName: draft.displayName.trim() || suggested,
        synergy: { enabled: true, auxiliaryRoles: next },
      };
      if (await save(saveGroupDraft(routes, initial?.slotId ?? '', slot, upstreams))) {
        selected(id);
        close();
      } else setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <dialog
      className="group-editor"
      ref={dialog}
      aria-labelledby="group-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!saving) close();
      }}
    >
      <div className="modal-header">
        <Layers size={18} />
        <h3 id="group-title">
          {initial ? L('编辑模型编排组', 'Edit model group') : L('新建槽位', 'New slot')}
        </h3>
        <button className="icon-button" aria-label={t.modal.close} disabled={saving} onClick={close}>
          <X size={16} />
        </button>
      </div>
      {switchToSingle && <SlotTypePicker group disabled={saving}
        switchType={() => switchToSingle({ slot: draft, keywords })}/>}
      <div className="modal-body" ref={body}>
        <div className="group-fields">
          <label>
            {t.routing.displayNameHint}
            <input
              value={draft.displayName}
              placeholder={suggested}
              onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
            />
          </label>
          <label>
            {L('客户端使用的槽位 ID', 'Slot ID for API clients')}
            <input
              value={draft.slotId}
              aria-invalid={reserved || duplicate || !id}
              onChange={(e) => setDraft({ ...draft, slotId: e.target.value })}
            />
          </label>
        </div>
        {(!id || reserved || duplicate || missing) && (
          <p role="alert" className="error">
            {reserved
              ? L('槽位 ID 不能以 @high、@effort-high 等思考档位结尾。', 'Slot IDs cannot end in an effort suffix such as @high or @effort-high.')
              : missing
              ? L('原槽位已移除，请关闭后重新选择。', 'The original slot was removed. Close and reselect.')
              : L('请填写唯一的槽位 ID。', 'Enter a unique slot ID.')}
          </p>
        )}
        <section>
          <h4>
            <Brain size={15} />
            {L('主模型', 'Primary model')}
          </h4>
          {targetFields(primary)}
        </section>
        {draft.targets.length > 1 && <section className="group-roles">
          <h4>
            <Shield size={15} />
            {L('备援模型', 'Backup models')}{' '}
            <span className="count">{draft.targets.length - 1}</span>
          </h4>
          {draft.targets.slice(1).map((t, i) => {
            const upstream = upstreams.find((u) => u.id === t.upstreamId);
            return (
              <div key={i} className="group-role">
                <div className="backup-line">
                  <strong>{t.model || upstream?.defaultModel || id}</strong>
                  <small>{upstream?.name ?? t.upstreamId}</small>
                  {!upstream?.enabled && (
                    <span className="mini-tag error">{L('不可用', 'Unavailable')}</span>
                  )}
                  <button
                    className="icon-button danger"
                    aria-label={L('删除备援', 'Delete backup') + ' ' + (t.model || i + 1)}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        targets: draft.targets.filter((_, j) => j !== i + 1),
                      })
                    }
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </section>}
        <section className="group-roles">
          <h4>
            {L('模型分工', 'Model roles')} <span className="count">{roles.length}</span>
          </h4>
          <p className="role-help">{L(
            '按顺序匹配，命中第一个角色后停止。未匹配的请求交给主模型。',
            'The first matching role handles the turn. Other requests go to the primary model.',
          )}</p>
          {roles.map((r) => (
            <div key={r.id} className="group-role" data-role-id={r.id} data-kind={r.kind}>
              <div className="role-line">
                <strong>{t.v23.roleKinds[r.kind]}</strong>
                {targetFields(r.target, r)}
                <button
                  className="icon-button danger"
                  aria-label={t.modal.delete + ' ' + t.v23.roleKinds[r.kind]}
                  onClick={() => setRoles(roles.filter((x) => x.id !== r.id))}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {r.kind === 'executor' && <small className="executor-help">
                {L('收到工具执行结果后，接手下一轮。', 'Takes the next turn when a tool returns a result.')}
              </small>}
              {r.kind === 'vision' && (
                <div className="group-fields role-options">
                  <label>
                    {t.orchestrator.visionScope}
                    <select
                      value={r.visionScope || 'any'}
                      onChange={(e) => patch(r.id, { visionScope: e.target.value as 'latest' | 'any' })}
                    >
                      <option value="latest">{t.orchestrator.scopeLatest}</option>
                      <option value="any">{t.orchestrator.scopeAny}</option>
                    </select>
                  </label>
                  <label>
                    {L('视觉模式', 'Vision mode')}
                    <select
                      value={r.visionMode || 'route'}
                      onChange={(e) => patch(r.id, { visionMode: e.target.value as 'route' | 'relay' })}
                    >
                      <option value="route">{L('直接分流', 'Direct route')}</option>
                      <option value="relay">
                        {L('视觉接力（将图片转为文字交给主模型）', 'Vision relay (to primary)')}
                      </option>
                    </select>
                  </label>
                </div>
              )}
              {(r.kind === 'frontend' || r.kind === 'custom') && (
                <label className="role-options">
                  {L('触发关键词', 'Match keywords')}
                  <input
                    placeholder={
                      r.kind === 'frontend'
                        ? L('逗号分隔，留空时使用默认规则', 'Comma-separated, optional')
                        : L('输入关键词，用逗号分隔', 'Comma-separated keywords')
                    }
                    value={keywords[r.id] ?? r.matchKeywords?.join(', ') ?? ''}
                    onChange={(e) => setKeywords({ ...keywords, [r.id]: e.target.value })}
                  />
                </label>
              )}
            </div>
          ))}
          <div className="add-roles">
            {kinds.map((k) => (
              <button
                key={k}
                className="chip"
                data-add={k}
                disabled={!upstreams.length}
                onClick={() => add(k)}
              >
                <Plus size={13} />
                {t.v23.roleKinds[k]}
              </button>
            ))}
          </div>
        </section>
        <section>
          <div className="efforts">
            <h4>{t.routing.efforts}</h4>
            {efforts.map((e) => {
              const active = !!draft.effortVariants?.some((v) => v.effort === e);
              return (
                <button
                  key={e}
                  data-effort={e}
                  aria-pressed={active}
                  className={'chip ' + (active ? 'active' : '')}
                  onClick={() => {
                    const next = active
                      ? draft.effortVariants!.filter((v) => v.effort !== e)
                      : [...(draft.effortVariants ?? []), { effort: e }];
                    setDraft({
                      ...draft,
                      supportsThinking: next.length > 0 || draft.supportsThinking,
                      effortVariants: next.sort(
                        (a, b) => effortOrder.indexOf(a.effort) - effortOrder.indexOf(b.effort),
                      ),
                    });
                  }}
                >
                  {t.routing.effort[e]}
                </button>
              );
            })}
            <button
              className="text-button auto-effort"
              onClick={() =>
                setDraft({
                  ...draft,
                  supportsThinking: tiers.supportsThinking,
                  effortVariants: tiers.efforts.map((effort) => ({ effort })),
                })
              }
            >
              {L('自动适配', 'Auto') + ' · ' + mode}
            </button>
          </div>
          <small className="muted">
            {L(
              '所选档位会合并到 Antigravity 同一模型的思考等级菜单。',
              'Selected tiers appear under one model in Antigravity’s thinking menu.',
            )}
          </small>
        </section>
        {initial && autoContext && initial.maxTokens !== context && (
          <small role="status" className="tabular-nums">
            {L('保存后上下文窗口将调整', 'Window after save')} · {initial.maxTokens.toLocaleString()} → {context.toLocaleString()}
          </small>
        )}
        <details className="disclosure group-context tabular-nums">
          <summary>
            {t.routing.contextTokens} · {context.toLocaleString(zh ? 'zh-CN' : 'en-US')}
            {autoContext ? L('（自动）', ' (Auto)') : L('（手动）', ' (Manual)')}
          </summary>
          <div className="disclosure-body">
            <div className="group-fields">
              <label>
                {t.routing.contextTokens}
                <input
                  type="number"
                  min={2 * draft.maxOutputTokens}
                  step={1}
                  value={context || ''}
                  aria-invalid={invalidContext}
                  onChange={(e) =>
                    setDraft({ ...draft, autoContext: false, maxTokens: Number(e.target.value) })
                  }
                />
              </label>
              <button
                className="text-button"
                disabled={autoContext}
                onClick={() => setDraft({ ...draft, autoContext: true })}
              >
                {L('恢复自动适配', 'Use automatic window')}
              </button>
            </div>
            {limits.length > 0 && (
              <small className="context-source">
                {L('窗口受以下模型限制', 'Window limited by')}
                {limits.map((member, i) => (
                  <span key={i}>{roleNames[member.role]} · {member.model}
                    {!member.matched && L('（未识别）', ' (unknown)')}
                  </span>
                ))}
              </small>
            )}
            <small className="muted">
              {L(
                `取主模型、辅助模型和备援模型中最小的预设上下文。未识别的模型按 ${fallback} 计算。`,
                `Uses the smallest preset across primary, helpers and backups. Unknown models use ${fallback}.`,
              )}
            </small>
          </div>
        </details>
        {invalidContext && (
          <small role="alert" className="error">
            {L(
              '上下文长度须为整数，且至少为最大输出长度的两倍。',
              'Use a whole number at least twice the maximum output length.',
            )}
          </small>
        )}
      </div>
      <div className="modal-footer">
        {failed && (
          <small role="alert" className="error">
            {L(
              '保存失败，草稿已保留。请检查配置后重试。',
              'Save failed. Your draft is still here. Check the configuration and retry.',
            )}
          </small>
        )}
        <button className="secondary-button" disabled={saving} onClick={close}>
          {t.modal.cancel}
        </button>
        <button className="primary-button" disabled={saving || !!invalid} onClick={() => void commit()}>
          {saving ? L('保存中…', 'Saving…') : t.modal.save}
        </button>
      </div>
    </dialog>
  );
}

export function GroupResults({
  slot,
  result,
  error,
  close,
}: {
  slot: Slot;
  result?: SynergyProbeResult;
  error?: string;
  close: () => void;
}) {
  const { t, lang } = useI18n();
  return (
    <Prompt title={t.v23.test.title + ' · ' + slot.displayName} close={close}>
      {error ? (
        <p className="error">{error}</p>
      ) : !result ? (
        <p>{t.routing.probing}</p>
      ) : (
        result.results.map((r, i) => (
          <div className="row-card" key={r.roleId ?? i}>
            <div>
              <strong>
                {r.kind === 'orchestrator' || !r.kind
                  ? t.orchestrator.roles.orchestrator
                  : (t.v23.roleKinds[r.kind as AuxiliaryRoleKind] ?? r.label ?? r.roleId)}
              </strong>
              <small>
                {r.upstreamName || '—'} · {r.model || '—'}
              </small>
              {r.error && <p className="error">{r.error}</p>}
            </div>
            <span className={'mini-tag ' + (r.ok ? 'green' : 'error')}>
              {r.ok ? <Positive size={14} aria-label={lang === 'zh' ? '通过' : 'Passed'} /> : <Negative size={14} aria-label={lang === 'zh' ? '失败' : 'Failed'} />} {Math.round(r.latencyMs ?? 0)}ms
            </span>
          </div>
        ))
      )}
      <button className="secondary-button" onClick={close}>
        {t.modal.close}
      </button>
    </Prompt>
  );
}
