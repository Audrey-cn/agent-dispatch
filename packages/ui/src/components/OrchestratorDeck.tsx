import { editedSlotName, slotNameForModel } from '../../../core/src/router/slot-name';
import { thinkingDefaults } from '../model-defaults';
import { SlotThinking } from './SlotThinking';
import { sameDestination } from './SlotFallbackMode';
import { SlotBackups } from './SlotBackups';
import { RoleMatchPreview } from './RoleMatchPreview';
import { parseAuxiliaryKeywords } from '../../../core/src/router/role-keywords';
import { SlotGlyph } from './SlotTypePicker';
import {CircleCheck as Positive, CircleX as Negative} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Brain, ChevronLeft, Plus, Workflow, X } from 'lucide-react';
import type {
  AuxiliaryRole,
  AuxiliaryRoleKind,
  ModelCapabilityRecord,
  ProbeResult,
  Routes,
  Slot,
  SynergyProbeResult,
  Target,
  Upstream,
} from '../api/client';
import { useI18n } from '../i18n';
import { describeVisionProbe, nativeVisionRecord, visionEvidenceLabel, visionProviderAvailable, visionTargetIssue } from '../vision';
import { VisionFallbackEditor } from './VisionFallbackEditor';
import { nativeDefault, shouldCheckAfterSave } from '../vision-policy';
import { automaticOutput, contextMembers, UNKNOWN_CONTEXT, LEGACY_CONTEXT, LEGACY_OUTPUT } from '../../../core/src/router/group-context';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import { applyContextWindow, auxiliaryRoles, CONTEXT_WINDOW_PRESETS, groupContext, saveGroupDraft, usesAutoContext } from '../orchestration';
import ModelSelect, { inferDefaultModelForUpstream } from './ModelSelect';
import { Prompt } from './Workspace';
import './group-editor.css';

const kinds = ['custom', 'vision', 'frontend'] as const;
export type GroupInput = { slot: Slot; keywords: Record<string, string> };

// Only the row identity and destination survive a change of responsibility.
export function changeRoleKind(role: AuxiliaryRole, kind: AuxiliaryRoleKind): AuxiliaryRole {
  if (role.kind === kind) return role;
  const { id, target } = role;
  return kind === 'vision' ? { id, kind, target, visionMode: 'relay', visionScope: 'latest' } : { id, kind, target };
}

export function roleForSave(role: AuxiliaryRole, keywords: Record<string, string>): AuxiliaryRole {
  if (role.kind !== 'custom' && role.kind !== 'frontend') return role;
  let next = role;
  if (role.kind === 'custom' && role.label !== undefined) {
    next = { ...role, label: role.label.trim() || undefined };
  }
  if (!Object.hasOwn(keywords, role.id)) return next;
  const values = parseAuxiliaryKeywords(keywords[role.id]!);
  return { ...next, matchKeywords: values.length ? values : undefined };
}

interface Props {
  initial: Slot | null;
  initialSection?: 'image' | 'backup' | 'thinking' | 'context';
  routes: Routes;
  upstreams: Upstream[];
  capabilities?: ModelCapabilityRecord[];
  onProbeVision?: (target: Target) => Promise<ProbeResult>;
  save: (routes: Routes, autoSlotId?: string) => Promise<boolean>;
  close: () => void;
  selected: (id: string) => void;
  resume?: GroupInput;
  backToTypes?: (input: GroupInput) => void;
  upgrade?: { source: Slot; autoCheck: boolean; visionTouched: boolean; back: () => void };
}

export default function OrchestratorDeck({
  initial, initialSection,
  routes,
  upstreams,
  capabilities = [],
  onProbeVision,
  save,
  close,
  selected,
  backToTypes,
  upgrade,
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
        supportsImages: false,
        targets: [],
        synergy: { enabled: true, auxiliaryRoles: [] },
      },
  );
  const [keywords, setKeywords] = useState<Record<string, string>>(resume?.keywords ?? {});
  const [saving, setSaving] = useState(false);
  const [pendingBackup, setPendingBackup] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const creating = !initial;
  const [added, setAdded] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    if (initialSection === 'image') {
      const section = body.current?.querySelector<HTMLElement>('[data-kind="vision"], [data-vision-fallback]');
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: 'nearest' });
    }
    if (initialSection === 'backup' || initialSection === 'thinking') {
      const summary = body.current?.querySelector<HTMLElement>(
        initialSection === 'backup' ? '[data-slot-backups] summary' : '[data-slot-thinking] summary');
      summary?.focus({ preventScroll: true });
      summary?.closest('details')?.scrollIntoView({ block: 'nearest' });
    }
    if (creating) el.querySelector<HTMLInputElement>('.group-fields input')?.focus();
    return () => el.close();
  }, [creating, initialSection]);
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
  const primaryProvider = upstreams.find(u => u.id === primary?.upstreamId);
  const primaryModel = primary?.model.trim() || primaryProvider?.defaultModel || '';
  function selectPrimary(target: Target, backups: Target[]) {
    // Capture the preference on selection, not on every capability refresh.
    // A successful test alone must not toggle the form or the saved slot.
    const original = initial?.targets[0];
    const model = target.model.trim() || upstreams.find(u => u.id === target.upstreamId)?.defaultModel || '';
    const supportsImages = initial && original?.upstreamId === target.upstreamId && original.model === target.model
      ? initial.supportsImages : nativeDefault({ ...target, model }, upstreams, capabilities);
    const provider = upstreams.find(u=>u.id===target.upstreamId);
    const profile = capabilities.find(c=>!c.imageOnly && c.upstreamId===target.upstreamId && c.model===model);
    const same = initial && original?.upstreamId===target.upstreamId && original.model===target.model;
    const thinking = same ? {
      supportsThinking: initial.supportsThinking, effortVariants: initial.effortVariants, defaultEffort: initial.defaultEffort,
      thinkingLevel: initial.thinkingLevel, thinkingBudget: initial.thinkingBudget,
    } : thinkingDefaults(model, profile, provider);
    setDraft({ ...draft, ...slotNameForModel(draft, primaryModel, model), ...thinking, targets: [target, ...backups], supportsImages });
  }
  const id = upgrade?.source.slotId ?? draft.slotId.trim();
  const reserved = id !== initial?.slotId && !!parseModelEffort(id).effort;
  const duplicate = routes.slots.some((s) => s.slotId !== initial?.slotId && s.slotId === id);
  const original = upgrade?.source ?? initial;
  const stale = original && JSON.stringify(routes.slots.find(s => s.slotId === original.slotId)) !== JSON.stringify(original);
  const context = groupContext(draft, upstreams);
  const autoContext = usesAutoContext(draft);
  const roleNames: Record<string, string> = {
    ...t.v23.roleKinds, primary: t.orchestrator.primary, backup: L('备援', 'Backup'),
  };
  const limits = autoContext ? contextMembers(draft, upstreams).filter(m => m.maxTokens === context) : [];
  const fallback = UNKNOWN_CONTEXT.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const outputLimit = autoContext ? automaticOutput(draft, upstreams, context) : draft.maxOutputTokens;
  const invalidContext = !Number.isSafeInteger(context) || !Number.isSafeInteger(outputLimit) || outputLimit < 1 || context < 2 * outputLimit;
  const prepared = roles.map(r => roleForSave(r, keywords));
  // An untouched imported rule with no keywords remains dormant. Require a
  // usable trigger when the user creates or edits a custom rule.
  const missingKeywords = prepared.map((r, index) =>
    r.kind === 'custom' && !r.matchKeywords?.length &&
    (Object.hasOwn(keywords, r.id) || !initial?.synergy?.auxiliaryRoles?.includes(roles[index]!)));
  const visionIssues = prepared.map(r => r.kind === 'vision'
    ? visionTargetIssue(r.target, upstreams, capabilities, zh, true) : undefined);
  const originalRoles = initial ? auxiliaryRoles(initial) : [];
  const keepsVision = (role: AuxiliaryRole) => originalRoles.some(old =>
    old.id === role.id && old.kind === 'vision' && old.target.upstreamId === role.target.upstreamId &&
    old.target.model === role.target.model && old.visionMode === role.visionMode &&
    old.visionScope === role.visionScope);
  const duplicateBackup = JSON.stringify(initial?.targets) !== JSON.stringify(draft.targets) &&
    draft.targets.some((target, index, targets) =>
      targets.slice(0, index).some(other => sameDestination(target, other, upstreams, id)));
  const invalid =
    pendingBackup ||
    duplicateBackup ||
    reserved ||
    invalidContext ||
    !id ||
    duplicate ||
    stale ||
    !primary?.upstreamId ||
    prepared.some((r, i) => !r.target.upstreamId || missingKeywords[i] || (visionIssues[i] && !keepsVision(r)));
  const suggested = primaryModel ? t.orchestrator.namePrefix + primaryModel : L('新编排组', 'New group');
  function add() {
    const roleId = 'aux-' + crypto.randomUUID();
    setRoles([...roles, { id: roleId, kind: 'custom', target: { upstreamId: '', model: '' } }]);
    setAdded(roleId);
  }
  function addVision(target?: Target) {
    if (!target || roles.some(role => role.kind === 'vision')) return;
    const roleId = 'aux-' + crypto.randomUUID();
    setRoles([...roles, {id: roleId, kind: 'vision', target, visionMode: 'relay', visionScope: 'latest'}]);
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
                  capabilities,
                ),
              };
              if (r) patch(r.id, { target: next });
              else selectPrimary(next, draft.targets.slice(1).filter((x) => x !== existing));
            }}
          >
            {!upstreams.some((u) => u.id === uid) && (
              <option value={uid} disabled>
                {uid || L('选择供应商', 'Choose provider')}
              </option>
            )}
            {upstreams.map((u) => (
              <option key={u.id} value={u.id} disabled={r?.kind === 'vision' && !visionProviderAvailable(u)}>
                {u.name}
                {r?.kind === 'vision' && u.sanitizer.downgradeImagesToText
                  ? L('（图片占位）', ' (image placeholders)') : u.enabled ? '' : t.routing.disabled}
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
            allowEmptyDefault={r?.kind === 'vision'}
            placeholder={t.routing.modelPlaceholder}
            onChange={(model) => {
              if (!target) return;
              if (r) patch(r.id, { target: { ...target, model } });
              else selectPrimary({ ...target, model }, draft.targets.slice(1));
            }}
          />
        </div>
      </>
    );
  }
  const [autoCheck, setAutoCheck] = useState(upgrade?.autoCheck ?? true);
  const manualVision = upgrade?.visionTouched && primary?.upstreamId === initial?.targets[0]?.upstreamId &&
    primary?.model === initial?.targets[0]?.model;
  const offerAutoCheck = !!onProbeVision && !manualVision && shouldCheckAfterSave(draft, original ?? undefined, upstreams, capabilities);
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
      if (await save(saveGroupDraft(routes, initial?.slotId ?? '', slot, upstreams), offerAutoCheck && autoCheck ? id : undefined)) {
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
        {upgrade && (
          <button type="button" className="icon-button group-back" data-back-single
            aria-label={L('返回单模型草稿', 'Back to single model draft')} disabled={saving} onClick={upgrade.back}>
            <ChevronLeft size={18} />
          </button>
        )}
        {!initial && backToTypes && (
          <button type="button" className="icon-button group-back" data-back-type
            aria-label={L('返回选择槽位类型', 'Back to slot types')} disabled={saving}
            onClick={() => backToTypes({ slot: draft, keywords })}>
            <ChevronLeft size={18} />
          </button>
        )}
        <SlotGlyph group size={22}/>
        <h3 id="group-title">
          {upgrade ? L('升级为编排组', 'Convert to model group')
            : initial ? L('编辑模型编排组', 'Edit model group') : L('添加模型编排组', 'Add model group')}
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
              title={L('留空时跟随主模型', 'Clear to follow the primary model')}
              onChange={(e) => setDraft({ ...draft, ...editedSlotName(e.target.value) })}
            />
          </label>
          <label>
            {L('槽位 ID', 'Slot ID')}
            <input
              value={draft.slotId}
              readOnly={!!upgrade}
              aria-invalid={reserved || duplicate || !id}
              onChange={(e) => setDraft({ ...draft, slotId: e.target.value })}
            />
          </label>
        </div>
        {upgrade && <small className="muted">{L(
          '原有客户端继续使用此槽位。保存后，符合分工的请求将发给对应的辅助模型。',
          'Existing clients keep this slot. After saving, matching requests go to the assigned helpers.',
        )}</small>}
        {(!id || reserved || duplicate || stale) && (
          <p role="alert" className="error">
            {reserved
              ? L('槽位 ID 不能以 @high、@effort-high 等思考档位结尾。', 'Slot IDs cannot end in an effort suffix such as @high or @effort-high.')
              : stale
              ? L('原槽位已更改或移除，请关闭后重新选择。', 'The original slot changed or was removed. Close and reselect.')
              : L('请填写唯一的槽位 ID。', 'Enter a unique slot ID.')}
          </p>
        )}
        <section className="group-primary">
          <h4>
            <Brain size={15} />
            {L('主模型', 'Primary model')}
          </h4>
          <div className="group-fields">{targetFields(primary)}</div>
          {primary && !roles.some(r => r.kind === 'vision') && !draft.visionFallback && (
            <VisionFallbackEditor primary={{ ...primary, model: primaryModel }}
              automatic={offerAutoCheck ? { enabled: autoCheck, set: setAutoCheck } : undefined} nativeEnabled={draft.supportsImages}
              upstreams={upstreams} routes={routes} capabilities={capabilities} zh={zh}
              onProbeVision={onProbeVision} onChange={addVision}
              onUseNative={() => setDraft({ ...draft, supportsImages: true })} />
          )}
        </section>
        <SlotBackups slot={draft} routes={routes} upstreams={upstreams}
          onPendingChange={setPendingBackup} initialFocus={initialSection === 'backup'} onChange={targets => setDraft({ ...draft, targets })} />
        <section className="group-auxiliaries">
          <h4>
            <Workflow size={15} />
            {L('辅助模型', 'Auxiliary models')}
            {roles.length > 0 && <span className="count">{roles.length}</span>}
          </h4>
          <p className="group-match-help">{L(
            '含图请求优先匹配可用的视觉分工。相同类型的规则按从上到下排序，其余请求按配置匹配，默认由主模型处理。',
            'Requests with images match available vision roles first. Rules of the same type follow their listed order. Other requests follow the configured rules and default to the primary model.',
          )}</p>
          {roles.map((r, i) => {
            const roleName = (r.label?.trim() || t.v23.roleKinds[r.kind]) + ' ' + (i + 1);
            const needsMatch = missingKeywords[i];
            const relay = r.visionMode === 'relay';
            const visualProvider = r.kind === 'vision' ? upstreams.find(u => u.id === r.target.upstreamId) : undefined;
            const visualModel = r.target.model.trim() || visualProvider?.defaultModel || '';
            return (
              <div key={r.id} className="group-role" data-role-id={r.id} data-kind={r.kind} tabIndex={-1}>
                <div className="group-aux-target">
                  {targetFields(r.target, r)}
                  <label>
                    {L('分工', 'Role')}
                    <select data-role-kind={r.kind} value={r.kind}
                      onChange={e => replaceRole(r, e.target.value as AuxiliaryRoleKind)}>
                      {kinds.map(kind => <option value={kind} key={kind}>{t.v23.roleKinds[kind]}</option>)}
                      <optgroup label={L('高级', 'Advanced')}>
                        <option value="executor">{t.v23.roleKinds.executor}</option>
                      </optgroup>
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
                  {L('工具返回后由该模型接手下一轮。切换模型可能需要重新发送上下文，增加 Token 用量。', 'Handles the next turn after a tool result. Switching models can resend context and increase token usage.')}
                </small>}
                {r.kind === 'vision' && <>
                  <div className="group-role-note">
                    <strong data-vision-group-summary>
                      {relay ? L('识图后交给主模型', 'Describe images for the primary model')
                        : L('由视觉模型直接回答', 'Answer with the vision model')}
                      {' · '}{r.visionScope === 'any' ? t.orchestrator.scopeAny : t.orchestrator.scopeLatest}
                    </strong>
                    {visualProvider && visualModel && <small>
                      {L('收图', 'Receives images')} · {visualProvider.name} / {visualModel} · {visionEvidenceLabel(
                        visualModel, nativeVisionRecord({ ...r.target, model: visualModel }, capabilities), zh)}
                    </small>}
                    <small>{relay
                      ? L('视觉模型接收选中的图片和识图问题。主模型根据描述作答，通常共两次调用。代读失败时停止请求。',
                          'The vision model receives selected images and the image question. The primary model answers from the description, usually in two calls. A relay failure stops the request.')
                      : L('视觉模型接手整轮，可收到会话历史和工具定义。',
                          'The vision model handles the whole turn and can receive conversation history and tool definitions.')}
                    </small>
                  </div>
                  <details className="disclosure group-role-note" data-vision-group-advanced>
                    <summary>{L('视觉高级设置', 'Advanced vision settings')}</summary>
                    <div className="disclosure-body group-fields group-role-details">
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
                  </details>
                  {visionIssues[i] && <small className="group-role-note error" role="status">{visionIssues[i]}</small>}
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
                    : L('名称只用于展示。最近一条用户消息包含任一关键词就会触发，不区分大小写，不推断同义词。', 'Labels are for display. Matches any keyword in the latest user message, ignoring case. No synonym expansion.')}
                </small>}
              </div>
            );
          })}
          <button type="button" className="group-add-auxiliary" data-add="auxiliary"
            disabled={!upstreams.length} onClick={add}>
            <Plus size={15} />
            {L('添加辅助模型', 'Add auxiliary model')}
          </button>
          {prepared.some(r => r.kind === 'custom' || r.kind === 'frontend') &&
            <RoleMatchPreview roles={prepared} upstreams={upstreams} primary={primary} slotId={id} zh={zh} />}
        </section>
        <SlotThinking slot={draft} model={primaryModel} provider={primaryProvider} initialFocus={initialSection === 'thinking'}
          profile={capabilities.find(c => !c.imageOnly && c.upstreamId === primary?.upstreamId && c.model === primaryModel)}
          onChange={setDraft} />
        {initial && autoContext && initial.maxTokens !== context && (
          <small role="status" className="tabular-nums">
            {L('保存后上下文窗口将调整', 'Window after save')} · {initial.maxTokens.toLocaleString()} → {context.toLocaleString()}
          </small>
        )}
        {outputLimit < draft.maxOutputTokens && <small role="status">
          {L('按当前模型限制，最大输出将调整为 ', 'Maximum output will be limited to ')}{outputLimit.toLocaleString()}
        </small>}
        <details className="disclosure group-context tabular-nums" open={initialSection === 'context' || undefined}>
          <summary>
            {t.routing.contextTokens} · {context.toLocaleString(zh ? 'zh-CN' : 'en-US')}
            {' / '}{t.routing.maxOutput} · {outputLimit.toLocaleString(zh ? 'zh-CN' : 'en-US')}
            {autoContext ? L('（自动）', ' (Auto)') : L('（手动）', ' (Manual)')}
          </summary>
          <div className="disclosure-body">
            <div className="group-fields">
              <label>
                {t.routing.contextTokens}
                <input
                  data-context-tokens
                  type="number"
                  min={2048}
                  step={1}
                  value={context || ''}
                  aria-invalid={invalidContext}
                  onChange={(e) =>
                    setDraft({ ...draft, autoContext: false, maxTokens: Number(e.target.value), maxOutputTokens: outputLimit })
                  }
                />
              </label>
              <label>
                {t.routing.maxOutput}
                <input
                  data-max-output-tokens
                  type="number"
                  min={1}
                  step={1}
                  value={outputLimit || ''}
                  aria-invalid={invalidContext}
                  onChange={(e) =>
                    setDraft({ ...draft, autoContext: false, maxTokens: context, maxOutputTokens: Number(e.target.value) })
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
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', marginTop: '6px' }}>
              <small className="muted">{L('非标中转快捷上限：', 'Quick relay caps:')}</small>
              {CONTEXT_WINDOW_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="text-button"
                  data-context-preset={preset}
                  onClick={() => setDraft(applyContextWindow({ ...draft, autoContext: false, maxTokens: context, maxOutputTokens: outputLimit }, preset))}
                >
                  {preset === 65_536 ? '64K' : `${Math.round(preset / 1000)}K`}
                </button>
              ))}
              {invalidContext && Number.isSafeInteger(context) && context >= 2048 && context < 2 * outputLimit && (
                <button
                  type="button"
                  className="text-button"
                  data-sync-max-output
                  onClick={() => setDraft(applyContextWindow({ ...draft, autoContext: false, maxTokens: context, maxOutputTokens: outputLimit }, context))}
                >
                  {L(`同步最大输出为 ${Math.floor(context / 2).toLocaleString()}`, `Sync max output to ${Math.floor(context / 2).toLocaleString()}`)}
                </button>
              )}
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
                `取主模型、辅助模型和备援模型中最小的上下文窗口。未识别的模型按 ${fallback} 计算。`,
                `Uses the smallest window across primary, helpers and backups. Unknown models use ${fallback}.`,
              )}
            </small>
          </div>
        </details>
        {(pendingBackup || duplicateBackup) && <p className="error" role="status">
          {pendingBackup ? L('请先确认或取消备援编辑。', 'Confirm or cancel the backup edit first.')
            : L('备援与其他目标重复，请更换模型。', 'Choose a distinct backup model.')}
        </p>}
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
  const zh = lang === 'zh';
  return (
    <Prompt title={t.v23.test.title + ' · ' + slot.displayName} close={close}>
      {error ? (
        <p className="error">{error}</p>
      ) : !result ? (
        <p>{t.routing.probing}</p>
      ) : (
        <>
        <small>{zh ? '成员连通不代表关键词会命中。可在编辑器中试匹配关键词。'
          : 'Member connectivity does not check keyword matches. Try keyword matching in the editor.'}</small>
        {result.visionEndToEnd && <div className="row-card">
          <div>
            <strong>{zh ? '槽位识图通路' : 'Slot vision test'}</strong>
            <small>{describeVisionProbe(result.visionEndToEnd.visionStatus, zh)}</small>
            {result.visionEndToEnd.error && <p className="error">{result.visionEndToEnd.error}</p>}
          </div>
        </div>}
        {result.results.map((r, i) => (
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
              {r.visionStatus && <small>{describeVisionProbe(r.visionStatus, zh)}</small>}
              {r.error && <p className="error">{r.error}</p>}
            </div>
            <span className={'mini-tag ' + (r.ok ? 'green' : 'error')}>
              {r.ok ? <Positive size={14} aria-label={lang === 'zh' ? '通过' : 'Passed'} /> : <Negative size={14} aria-label={lang === 'zh' ? '失败' : 'Failed'} />} {Math.round(r.latencyMs ?? 0)}ms
            </span>
          </div>
        ))}
        </>
      )}
      <button className="secondary-button" onClick={close}>
        {t.modal.close}
      </button>
    </Prompt>
  );
}
