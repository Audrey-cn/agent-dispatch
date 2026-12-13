import { SlotGlyph } from './SlotTypePicker';
import {CircleCheck as Positive, CircleX as Negative} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Brain, ChevronLeft, Plus, Shield, Workflow, X } from 'lucide-react';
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
import './group-editor.css';

const kinds = ['executor', 'vision', 'frontend', 'custom'] as const;
const efforts: Effort[] = ['low', 'medium', 'high', 'max'];
const effortOrder: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export type GroupInput = { slot: Slot; keywords: Record<string, string> };

// Only the row identity and destination survive a change of responsibility.
export function changeRoleKind(role: AuxiliaryRole, kind: AuxiliaryRoleKind): AuxiliaryRole {
  if (role.kind === kind) return role;
  const { id, target } = role;
  return kind === 'vision' ? { id, kind, target, visionScope: 'latest' } : { id, kind, target };
}

export function roleForSave(role: AuxiliaryRole, keywords: Record<string, string>): AuxiliaryRole {
  if (role.kind !== 'custom' && role.kind !== 'frontend') return role;
  let next = role;
  if (role.kind === 'custom' && role.label !== undefined) {
    next = { ...role, label: role.label.trim() || undefined };
  }
  if (!Object.hasOwn(keywords, role.id)) return next;
  const values = keywords[role.id]!.split(/[,，]/).map(k => k.trim()).filter(Boolean);
  return { ...next, matchKeywords: values.length ? values : undefined };
}

interface Props {
  initial: Slot | null;
  routes: Routes;
  upstreams: Upstream[];
  save: (routes: Routes) => Promise<boolean>;
  close: () => void;
  selected: (id: string) => void;
  resume?: GroupInput;
  backToTypes?: (input: GroupInput) => void;
}

export default function OrchestratorDeck({
  initial,
  routes,
  upstreams,
  save,
  close,
  selected,
  backToTypes,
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
    if (!initial) el.querySelector<HTMLInputElement>('.group-fields input')?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!added) return;
    const row = body.current?.querySelector<HTMLElement>('[data-role-id="' + added + '"]');
    row?.querySelector<HTMLSelectElement>('[data-provider]')?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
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
  const prepared = roles.map(r => roleForSave(r, keywords));
  // An untouched imported rule with no keywords remains dormant. Require a
  // usable trigger when the user creates or edits a custom rule.
  const missingKeywords = prepared.map((r, index) =>
    r.kind === 'custom' && !r.matchKeywords?.length &&
    (Object.hasOwn(keywords, r.id) || !initial?.synergy?.auxiliaryRoles?.includes(roles[index]!)));
  const invalid =
    reserved ||
    invalidContext ||
    !id ||
    duplicate ||
    missing ||
    !primary?.upstreamId ||
    prepared.some((r, i) => !r.target.upstreamId || missingKeywords[i]);
  const suggested = primary?.model ? t.orchestrator.namePrefix + primary.model : L('新编排组', 'New group');
  function add() {
    const roleId = 'aux-' + crypto.randomUUID();
    setRoles([...roles, { id: roleId, kind: 'executor', target: { upstreamId: '', model: '' } }]);
    setAdded(roleId);
  }
  function replaceRole(role: AuxiliaryRole, kind?: AuxiliaryRoleKind) {
    if (kind === role.kind) return;
    const remaining = { ...keywords };
    delete remaining[role.id];
    setKeywords(remaining);
    setRoles(kind ? roles.map(r => r.id === role.id ? changeRoleKind(r, kind) : r)
      : roles.filter(r => r.id !== role.id));
  }
  function move(index: number, offset: number) {
    const next = [...roles];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    setRoles(next);
  }
  function targetFields(target: Target | undefined, r?: AuxiliaryRole) {
    const uid = target?.upstreamId || '';
    const name = r ? t.v23.roleKinds[r.kind] + ' ' + (roles.indexOf(r) + 1) : t.orchestrator.primary;
    const provider = L('供应商', 'Provider');
    const modelId = L('模型 ID', 'Model ID');
    return (
      <>
        <label>
          {provider}
          <select
            aria-label={name + ' · ' + provider}
            data-provider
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
                  targets: [next, ...draft.targets.slice(1).filter((x) => x !== existing)],
                });
            }}
          >
            {!upstreams.some((u) => u.id === uid) && (
              <option value={uid} disabled>
                {uid || L('选择供应商', 'Choose provider')}
              </option>
            )}
            {upstreams.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {u.enabled ? '' : t.routing.disabled}
              </option>
            ))}
          </select>
        </label>
        <div className="group-model-field" data-model>
          <span>{modelId}</span>
          <ModelSelect
            key={uid}
            ariaLabel={name + ' · ' + modelId}
            upstreamId={uid}
            disabled={!uid}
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
      </>
    );
  }
  async function commit() {
    if (saving || invalid) return;
    setSaving(true);
    setFailed(false);
    try {
      const slot = {
        ...draft,
        slotId: id,
        displayName: draft.displayName.trim() || suggested,
        synergy: { enabled: true, auxiliaryRoles: prepared },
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
        {!initial && backToTypes && (
          <button type="button" className="icon-button group-back" data-back-type
            aria-label={L('返回选择槽位类型', 'Back to slot types')} disabled={saving}
            onClick={() => backToTypes({ slot: draft, keywords })}>
            <ChevronLeft size={18} />
          </button>
        )}
        <SlotGlyph group size={22}/>
        <h3 id="group-title">
          {initial ? L('编辑模型编排组', 'Edit model group') : L('添加模型编排组', 'Add model group')}
        </h3>
        <button className="icon-button" aria-label={t.modal.close} disabled={saving} onClick={close}>
          <X size={16} />
        </button>
      </div>
      <div className="modal-body" ref={body}>
        <div className="group-fields">
          <label>
            {L('显示名称', 'Display name')}
            <input
              value={draft.displayName}
              placeholder={suggested}
              onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
            />
          </label>
          <label>
            {L('槽位 ID', 'Slot ID')}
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
        <section className="group-primary">
          <h4>
            <Brain size={15} />
            {L('主模型', 'Primary model')}
          </h4>
          <div className="group-fields">{targetFields(primary)}</div>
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
                    <X size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </section>}
        <section className="group-auxiliaries">
          <h4>
            <Workflow size={15} />
            {L('辅助模型', 'Auxiliary models')}
            {roles.length > 0 && <span className="count">{roles.length}</span>}
          </h4>
          <p className="group-match-help">{L(
            '按从上到下的顺序匹配，优先使用首个符合条件的可用模型。未匹配时使用主模型。',
            'The first available match wins, from top to bottom. Other requests use the primary model.',
          )}</p>
          {roles.map((r, i) => {
            const roleName = (r.label?.trim() || t.v23.roleKinds[r.kind]) + ' ' + (i + 1);
            const needsMatch = missingKeywords[i];
            return (
              <div key={r.id} className="group-role" data-role-id={r.id} data-kind={r.kind}>
                <div className="group-aux-target">
                  {targetFields(r.target, r)}
                  <label>
                    {L('分工', 'Role')}
                    <select data-role-kind={r.kind} value={r.kind}
                      onChange={e => replaceRole(r, e.target.value as AuxiliaryRoleKind)}>
                      {kinds.map(kind => <option value={kind} key={kind}>{t.v23.roleKinds[kind]}</option>)}
                    </select>
                  </label>
                  <div className="group-role-actions">
                    {roles.length > 1 && <>
                      <button type="button" className="icon-button" data-role-move="up"
                        aria-label={L('上移', 'Move up') + ' ' + roleName}
                        title={L('优先匹配', 'Match earlier')} disabled={!i} onClick={() => move(i, -1)}>
                        <ArrowUp size={14} />
                      </button>
                      <button type="button" className="icon-button" data-role-move="down"
                        aria-label={L('下移', 'Move down') + ' ' + roleName}
                        title={L('稍后匹配', 'Match later')} disabled={i === roles.length - 1} onClick={() => move(i, 1)}>
                        <ArrowDown size={14} />
                      </button>
                    </>}
                    <button type="button" data-role-delete className="icon-button danger"
                      aria-label={t.modal.delete + ' ' + roleName}
                      title={L('移除辅助模型', 'Remove auxiliary model')} onClick={() => replaceRole(r)}>
                      <X size={15} />
                    </button>
                  </div>
                </div>
                {r.kind === 'executor' && <small className="group-role-note">
                  {L('收到工具执行结果后，接手下一轮。', 'Takes the next turn when a tool returns a result.')}
                </small>}
                {r.kind === 'vision' && <>
                  <div className="group-fields group-role-details">
                    <label>
                      {L('触发范围', 'Trigger scope')}
                      <select data-vision-scope value={r.visionScope ?? 'latest'}
                        onChange={e => patch(r.id, { visionScope: e.target.value as 'latest' | 'any' })}>
                        <option value="latest">{t.orchestrator.scopeLatest}</option>
                        <option value="any">{t.orchestrator.scopeAny}</option>
                      </select>
                    </label>
                    <label>
                      {L('处理方式', 'Vision mode')}
                      <select data-vision-mode value={r.visionMode ?? 'route'}
                        onChange={e => patch(r.id, { visionMode: e.target.value as 'route' | 'relay' })}>
                        <option value="route">{L('由视觉模型直接回答', 'Answer with the vision model')}</option>
                        <option value="relay">{L('识图后交给主模型', 'Describe images for the primary model')}</option>
                      </select>
                    </label>
                  </div>
                  {r.visionMode === 'relay' && <small className="group-role-note">
                    {L('视觉模型先把图片转成文字，再交给主模型回答，可能产生两次调用。',
                      'The vision model describes the images for the primary model. This can use two calls.')}
                  </small>}
                </>}
                {(r.kind === 'frontend' || r.kind === 'custom') && (
                  <div className="group-fields group-role-details">
                    {r.kind === 'custom' && <label>
                      {L('分工名称', 'Role name')}
                      <input data-role-label placeholder={L('文档校对', 'e.g. Proofreading')}
                        value={r.label ?? ''} onChange={e => patch(r.id, { label: e.target.value })} />
                    </label>}
                    <label>
                      {L('触发关键词', 'Match keywords')}
                      <input data-role-keywords
                        placeholder={r.kind === 'frontend'
                          ? L('留空使用默认规则，多个词用逗号分隔', 'Use commas. Leave blank for built-in rules.')
                          : L('校对，错别字', 'e.g. proofread, typo')}
                        value={Object.hasOwn(keywords, r.id) ? keywords[r.id] : r.matchKeywords?.join(', ') ?? ''}
                        aria-invalid={needsMatch && Object.hasOwn(keywords, r.id)}
                        onChange={e => setKeywords({ ...keywords, [r.id]: e.target.value })} />
                    </label>
                  </div>
                )}
                {r.kind === 'custom' && <small className="group-role-note">
                  {needsMatch ? L('请至少填写一个关键词，多个词用逗号分隔。', 'Enter at least one keyword. Separate keywords with commas.')
                    : !prepared[i]?.matchKeywords?.length ? L('未设置关键词，此分工暂不匹配请求。', 'No keywords set. This role is inactive.')
                    : L('最近一条用户消息包含任一关键词时触发。', 'Matches any keyword in the latest user message.')}
                </small>}
              </div>
            );
          })}
          <button type="button" className="group-add-auxiliary" data-add="auxiliary"
            disabled={!upstreams.length} onClick={add}>
            <Plus size={15} />
            {L('添加辅助模型', 'Add auxiliary model')}
          </button>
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
            {t.routing.effortHint}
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
          {saving ? L('保存中…', 'Saving…') : initial ? t.modal.save : L('添加', 'Add')}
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
                  : (r.label?.trim() || t.v23.roleKinds[r.kind as AuxiliaryRoleKind] || r.roleId)}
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
