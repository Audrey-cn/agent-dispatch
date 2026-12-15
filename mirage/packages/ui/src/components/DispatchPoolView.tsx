import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  Code2,
  Cpu,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import {
  ROLE_CAPABILITIES,
  poolPlan,
  normalizePool,
} from '../../../core/src/router/dispatch-specialty';
import type {
  DispatchAPI,
  DispatchPoolConfig,
  DispatchPoolState,
  HeadlessAccess,
  HeadlessControl,
  PoolResourceRef,
  RoleAssignmentRule,
  SpecialtyRoleId,
} from '../api/client';
import { toggleHeadlessAccess } from '../dispatch';
import { useLang } from '../i18n';
import { AgentLogo } from './AgentPoster';
import './dispatch-hub.css';

const SPECIALTY_ROLES: ReadonlyArray<{
  id: SpecialtyRoleId;
  caps: readonly string[];
  icon: typeof FileText;
  zh: string;
  en: string;
  zhDesc: string;
  enDesc: string;
}> = [
  {
    id: 'docs',
    caps: ROLE_CAPABILITIES.docs,
    icon: FileText,
    zh: '文档与文本',
    en: 'Docs & text',
    zhDesc: '文档、摘要、翻译、结构化提取与文案起草',
    enDesc: 'Docs, summaries, translation, extraction, and drafting',
  },
  {
    id: 'frontend',
    caps: ROLE_CAPABILITIES.frontend,
    icon: Palette,
    zh: '前端与视觉 UI',
    en: 'Frontend & UI',
    zhDesc: '页面设计、CSS 样式、组件审美与交互动效',
    enDesc: 'UI design, CSS craftsmanship, components, and motion',
  },
  {
    id: 'code',
    caps: ROLE_CAPABILITIES.code,
    icon: Code2,
    zh: '工程与修复',
    en: 'Engineering & fixes',
    zhDesc: '后端逻辑、前后端联调、Bug 修复、补丁与单测',
    enDesc: 'Backend logic, integration, bug fixes, patches, and tests',
  },
  {
    id: 'review',
    caps: ROLE_CAPABILITIES.review,
    icon: ShieldCheck,
    zh: '架构与审阅',
    en: 'Architecture & review',
    zhDesc: '代码审查、方案比选、安全边界核查与独立验收',
    enDesc: 'Code review, architecture trade-offs, security audits, and sign-off',
  },
  {
    id: 'vision',
    caps: ROLE_CAPABILITIES.vision,
    icon: ImageIcon,
    zh: '视觉读图',
    en: 'Vision & screenshots',
    zhDesc: '截图、界面与图片识别分析（仅限多模态 API）',
    enDesc: 'Screenshot and image analysis (multimodal API routes only)',
  },
];

export type DispatchPoolInitial = {
  policy?: HeadlessAccess;
  poolState?: DispatchPoolState;
};

const sessions = new WeakMap<DispatchAPI, {pending?: Promise<boolean>; dirty?: DispatchPoolConfig; failedFull?: boolean}>();
function sessionFor(api: DispatchAPI) {
  let session = sessions.get(api);
  if (!session) { session = {}; sessions.set(api, session); }
  return session;
}
function fingerprint(c: DispatchPoolConfig) {
  return JSON.stringify(normalizePool(c), (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
}

export default function DispatchPoolView({
  api,
  openProviders,
  initial,
}: {
  api: DispatchAPI;
  openProviders: () => void;
  initial?: DispatchPoolInitial;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);

  const [policy, setPolicy] = useState<HeadlessAccess | undefined>(initial?.policy);
  const [busyAccess, setBusyAccess] = useState(false);
  const [accessError, setAccessError] = useState(false);
  const [loading, setLoading] = useState(!initial?.poolState);
  const [loadError, setLoadError] = useState(false);
  const [poolState, setPoolState] = useState<DispatchPoolState | undefined>(initial?.poolState);
  const [draft, setDraft] = useState<DispatchPoolConfig | undefined>(initial?.poolState?.config);
  const [limitText, setLimitText] = useState(String(initial?.poolState?.config.limit ?? 500));
  const [syncStatus, setSyncStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>(
    initial?.poolState?.synced ? 'saved' : 'idle',
  );
  const [policyOpen, setPolicyOpen] = useState(false);
  const [expandedRole, setExpandedRole] = useState<SpecialtyRoleId | null>(null);
  const [pickingAgent, setPickingAgent] = useState<'claude' | 'codex' | null>(null);
  const [pickError, setPickError] = useState('');

  const session = sessionFor(api);
  const local = useRef(draft);
  const revision = useRef(0);
  // Typing edits a draft, not the live safety limit.
  const editing = useRef<string | null>(null);
  const commitPool = useCallback((next: DispatchPoolConfig, limitOnly = false) => {
    const rev = ++revision.current;
    session.dirty = next;
    setSyncStatus('saving');
    const write = async () => {
      // A quota-only commit must never replay old paths or permissions, even
      // when a preceding full save failed. Retry that edit only on explicit Retry.
      try {
        const saved = limitOnly ? await api.savePoolLimit?.(next.limit) : await api.savePool?.(next);

        const actual = await api.poolState?.();
        if (!saved?.synced || !actual?.synced || saved.pin !== actual.pin || actual.config.limit !== next.limit ||
            fingerprint(actual.config) !== fingerprint(limitOnly ? saved.config : next)) throw Error();
        if (!limitOnly) session.failedFull = false;
        if (session.dirty === next && !session.failedFull) session.dirty = undefined;
        if (rev !== revision.current) return false;
        const shown = session.failedFull ? next : actual.config;
        local.current = shown;
        setDraft(shown);
        if (editing.current === null) setLimitText(String(shown.limit));
        setPoolState(actual);
        setSyncStatus(session.failedFull ? 'error' : 'saved');
        return !session.failedFull;
      } catch {
        if (!limitOnly) session.failedFull = true;
        if (rev === revision.current) setSyncStatus('error');
        return false;
      }
    };
    const pending = (session.pending ?? Promise.resolve()).then(write);
    session.pending = pending;
    return pending;
  }, [api, session]);

  const flushLimit = useCallback(() => {
    const raw = editing.current;
    const prev = local.current;
    if (raw === null || !prev) return false;
    editing.current = null; // blur, click and cleanup may run in the same turn
    const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
    const limit = Number.isSafeInteger(n) && n >= 1 && n <= 10000 ? n : prev.limit;
    setLimitText(String(limit));
    if (limit === prev.limit) return false;
    const next = { ...prev, limit };
    local.current = next;
    setDraft(next);
    void commitPool(next, true);
    return true;
  }, [commitPool]);

  const refreshEpoch = useRef(0);
  const applyState = useCallback((acc: HeadlessAccess | undefined, state: DispatchPoolState) => {
    setPolicy(acc);
    setPoolState(state);
    const next = session.dirty && !session.failedFull
      ? { ...state.config, limit: session.dirty.limit } : session.dirty ?? state.config;
    local.current = next;
    setDraft(next);
    if (editing.current === null) setLimitText(String(next.limit));
    setSyncStatus(session.dirty ? 'error' : state.synced ? 'saved' : 'idle');
  }, [session]);
  const refresh = useCallback(async () => {
    const n = ++refreshEpoch.current;
    const rev = revision.current;
    try {
      await session.pending;
      const [acc, state] = await Promise.all([api.headlessAccess?.(), api.poolState?.()]);
      if (n !== refreshEpoch.current || rev !== revision.current) return;
      if (!state) throw Error();
      applyState(acc, state);
      setLoadError(false);
      setLoading(false);
    } catch {
      if (n === refreshEpoch.current && rev === revision.current) {
        setLoadError(true);
        setLoading(false);
        setSyncStatus('error');
      }
    }
  }, [api, session, applyState]);
  useEffect(() => {
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { ++refreshEpoch.current; window.removeEventListener('focus', refresh); flushLimit(); };
  }, [refresh, flushLimit]);

  useEffect(() => {
    if (!policyOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { flushLimit(); setPolicyOpen(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [policyOpen, flushLimit]);

  const updateDraft = (fn: (prev: DispatchPoolConfig) => DispatchPoolConfig) => {
    flushLimit();
    const prev = local.current;
    if (!prev) return;
    const next = normalizePool(fn(prev));
    if (fingerprint(next) === fingerprint(prev)) return;
    local.current = next;
    setDraft(next);
    void commitPool(next);
  };
  const finish = async () => {
    const sent = flushLimit();
    if (!sent && session.dirty && syncStatus === 'error') {
      if (await commitPool(local.current ?? session.dirty, !session.failedFull) && editing.current === null) setPolicyOpen(false);
      return;
    }
    const rev = revision.current;
    await session.pending;
    if (rev === revision.current && !session.dirty && editing.current === null) setPolicyOpen(false);
  };

  const toggleChannel = async (key: HeadlessControl) => {
    if (!policy || !api.setHeadlessAccess || busyAccess) return;
    setBusyAccess(true);
    setAccessError(false);
    try {
      const result = await toggleHeadlessAccess(api, key, policy);
      if (result.saved) setPolicy(result.saved);
      setAccessError(result.error);
    } finally {
      setBusyAccess(false);
    }
  };

  const retryPool = async () => {
    if (!poolState) setLoading(true);
    setLoadError(false);
    try {
      const state = api.syncPool ? await api.syncPool() : await api.poolState?.();
      if (!state) throw Error();
      let acc: HeadlessAccess | undefined = policy;
      try {
        const latest = await api.headlessAccess?.();
        if (latest) acc = latest;
      } catch { /* Keep the current policy display. */ }
      applyState(acc, state);
      setLoading(false);
      setLoadError(false);
    } catch {
      await refresh();
    }
  };

  const toggleModel = (upstreamId: string, model: string) => {
    updateDraft((prev) => {
      const exists = prev.enabledModels.some((m) => m.upstreamId === upstreamId && m.model === model);
      if (!exists && prev.enabledModels.length >= 30) return prev;
      return {
        ...prev,
        enabledModels: exists
          ? prev.enabledModels.filter((m) => !(m.upstreamId === upstreamId && m.model === model))
          : [...prev.enabledModels, { upstreamId, model }],
      };
    });
  };

  const toggleAgent = (agentId: 'claude' | 'codex') => {
    updateDraft((prev) => {
      const exists = prev.enabledAgents.includes(agentId);
      return {
        ...prev,
        enabledAgents: exists
          ? prev.enabledAgents.filter((a) => a !== agentId)
          : [...prev.enabledAgents, agentId],
      };
    });
  };

  const toggleRoleCapability = (caps: readonly string[]) => {
    updateDraft((prev) => {
      const active = caps.some((c) => prev.capabilities.includes(c));
      if (active) {
        const next = prev.capabilities.filter((c) => !caps.includes(c));
        return { ...prev, capabilities: next };
      }
      return { ...prev, capabilities: [...new Set([...prev.capabilities, ...caps])] };
    });
  };

  const setRoleRule = (role: SpecialtyRoleId, rule: RoleAssignmentRule | undefined) => {
    updateDraft((prev) => {
      const nextMap = { ...(prev.roleAssignments ?? {}) };
      if (!rule || rule.mode === 'auto') {
        delete nextMap[role];
      } else {
        nextMap[role] = rule;
      }
      return {
        ...prev,
        roleAssignments: Object.keys(nextMap).length ? nextMap : undefined,
      };
    });
  };

  const resetAllRoles = () => {
    updateDraft((prev) => ({ ...prev, roleAssignments: undefined }));
  };

  const handlePickBinary = async (agentId: 'claude' | 'codex') => {
    if (!api.pickAgentBinary || pickingAgent) return;
    setPickingAgent(agentId);
    setPickError('');
    try {
      await session.pending;
      if (session.dirty) return;
      const updated = await api.pickAgentBinary(agentId);
      if (updated) {
        setPoolState(updated);
        local.current = updated.config;
        setLimitText(String(updated.config.limit));
        setDraft(updated.config);
        setSyncStatus(updated.synced ? 'saved' : 'idle');
      }
    } catch {
      setPickError(
        t(
          '所选文件不是受信任的可执行程序，请选择有效的 CLI 二进制文件。',
          'Selected file is not a trusted executable. Choose a valid CLI binary.',
        ),
      );
    } finally {
      setPickingAgent(null);
    }
  };

  const groupedCatalog = useMemo(() => {
    const groups = new Map<string, { provider: string; items: DispatchPoolState['catalog'] }>();
    for (const item of poolState?.catalog ?? []) {
      const entry = groups.get(item.upstreamId) ?? { provider: item.provider, items: [] };
      entry.items.push(item);
      groups.set(item.upstreamId, entry);
    }
    return [...groups.entries()];
  }, [poolState?.catalog]);

  const agents = poolState?.agents ?? [];
  const installedCount = agents.filter((a) => a.installed).length;
  const win = typeof window !== 'undefined' && window.mirageDesktop?.platform === 'win32';
  const plan = draft ? poolPlan(poolState?.catalog ?? [], agents, draft, win) : undefined;
  const activeCandidates = plan?.candidates ?? [];
  const needsModelBacking = !!draft && !!plan &&
    (!activeCandidates.length || plan.selectedModels.length < draft.enabledModels.length);

  const candidateLabelMap = useMemo(() => {
    const map = new Map<PoolResourceRef, { short: string; full: string; kind: 'api' | 'cli' }>();
    for (const c of activeCandidates) {
      map.set(c.ref, {
        short: c.kind === 'cli' ? c.label : c.model ?? c.label,
        full: c.label,
        kind: c.kind,
      });
    }
    return map;
  }, [activeCandidates]);

  const resolvedRoles = plan?.resolvedRoles ?? [];

  const resolvedByRole = useMemo(
    () => new Map(resolvedRoles.map((r) => [r.role, r])),
    [resolvedRoles],
  );

  const hasManualRoleOverride = Boolean(
    draft?.roleAssignments &&
      Object.values(draft.roleAssignments).some((rule) => rule?.mode === 'manual'),
  );
  const editingLimit = draft && limitText !== String(draft.limit);
  const validLimit = /^[0-9]+$/.test(limitText) && Number.isSafeInteger(Number(limitText)) &&
    Number(limitText) >= 1 && Number(limitText) <= 10000;
  const unsyncedReason = poolState?.error === 'binding_stale'
    ? t('调度绑定已变化，需要重新同步。', 'The dispatch binding changed and must be re-synced.')
    : poolState?.error === 'verify_failed'
      ? t('同步校验未通过，请重试。', 'Sync verification failed. Retry to re-sync.')
      : t('资源池尚未生成或同步绑定。', 'The dispatch pool binding has not been synced yet.');

  if (loading && !poolState) {
    return (
      <div className="dispatch-hub" data-dispatch-pool="loading">
        <p role="status" data-pool-loading>{t('正在读取资源池…', 'Loading dispatch pool…')}</p>
      </div>
    );
  }
  if (loadError && !poolState) {
    return (
      <div className="dispatch-hub" data-dispatch-pool="error">
        <div className="dh-panel-notice" data-tone="danger" role="alert" data-pool-load-error>
          <span>{t('无法读取资源池状态。', 'Could not load the dispatch pool state.')}</span>
          <button type="button" className="secondary-button dh-tool-btn" data-pool-retry onClick={() => void retryPool()}>
            <RefreshCw size={13} />
            {t('重试', 'Retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="dispatch-hub" data-dispatch-pool={loadError ? 'error' : 'ready'}>
      {loadError && (
        <div className="dh-panel-notice" data-tone="danger" role="alert" data-pool-load-error>
          <span>{t('无法刷新资源池状态，当前显示上一次读取结果。', 'Could not refresh the dispatch pool state; showing the last known state.')}</span>
          <button type="button" className="secondary-button dh-tool-btn" data-pool-retry onClick={() => void retryPool()}>
            <RefreshCw size={13} />
            {t('重试', 'Retry')}
          </button>
        </div>
      )}
      {accessError && (
        <div className="dh-panel-notice" data-tone="danger" role="alert" data-access-error>
          {t('未能保存权限开关，已重新读取当前状态。', 'Could not save the access switch; current state was reloaded.')}
        </div>
      )}
      {poolState && !poolState.synced && syncStatus !== 'saving' && (
        <div className="dh-panel-notice" data-tone="warn" role="alert" data-pool-unsynced>
          <span>{unsyncedReason}</span>
          <button type="button" className="secondary-button dh-tool-btn" data-pool-retry onClick={() => void retryPool()}>
            <RefreshCw size={13} />
            {t('重试同步', 'Retry sync')}
          </button>
        </div>
      )}
      <div className="dh-toolbar">
        <p className="dh-sub" style={{ margin: 0 }}>
          {t(
            '共用「供应商」库，与「模型编排」相互独立，勾选后自动按专长岗位同步生效。',
            'Shares your Providers library independently from Model Orchestration. Selections sync automatically by specialty role.',
          )}
        </p>
        <div className="dh-toolbar-actions">
          <span
            className="dh-badge"
            data-pool-sync={editingLimit ? 'editing' : syncStatus}
            data-tone={syncStatus === 'saved' ? 'accent' : syncStatus === 'error' ? 'danger' : undefined}
          >
            {editingLimit ? t('待确认', 'Pending edit') : syncStatus === 'saving'
              ? t('正在同步…', 'Syncing…')
              : syncStatus === 'saved'
                ? t('已自动同步', 'Auto-synced')
                : syncStatus === 'error'
                  ? t('同步失败', 'Sync failed')
                  : t('待配置', 'Ready')}
          </span>
          {syncStatus === 'error' && draft && (
            <button type="button" className="secondary-button dh-tool-btn" onClick={() => session.dirty
              ? void commitPool(local.current ?? session.dirty, !session.failedFull)
              : window.dispatchEvent(new Event('focus'))}>
              <RefreshCw size={13} />
              {t('重试', 'Retry')}
            </button>
          )}
          <button
            type="button"
            className="secondary-button dh-tool-btn"
            data-open-policy
            onClick={() => setPolicyOpen(true)}
          >
            <Settings2 size={14} />
            {t('调度策略', 'Policy')}
          </button>
          <button
            type="button"
            className="secondary-button dh-tool-btn"
            data-open-providers
            onClick={openProviders}
          >
            <Plus size={14} />
            {t('管理供应商', 'Providers')}
          </button>
        </div>
      </div>

      {/* Top Row: Equal-width & equal-height Pool Resource Selection */}
      <div className="dh-pool-grid">
        {/* Left Panel: Installed Local CLI Agents */}
        <section className="dh-pool-panel" data-pool-section="agents">
          <header className="dh-panel-head">
            <div className="dh-panel-heading">
              <h2 className="dh-card-title">
                <Bot size={16} />
                {t('本机 Agent', 'Local Agents')}
              </h2>
              <p className="dh-sub">
                {t(
                  '进入页面自动检测已安装的受管 CLI 执行器。',
                  'Automatically detects installed managed CLI executors.',
                )}
              </p>
            </div>
            <div className="dh-channel-switch">
              <span className="dh-channel-label">
                {policy?.agents === false ? t('已关闭', 'Off') : t('允许调用', 'Enabled')}
              </span>
              <button
                type="button"
                role="switch"
                className="dh-switch"
                data-headless="agents"
                aria-label={t('允许调用本机 Agent', 'Allow local CLI agents')}
                aria-checked={policy ? policy.agents : true}
                disabled={!policy || busyAccess}
                onClick={() => void toggleChannel('agents')}
              />
            </div>
          </header>

          {pickError && (
            <div className="dh-panel-notice" data-tone="danger" role="alert">
              {pickError}
            </div>
          )}

          {installedCount === 0 && (
            <div className="dh-panel-notice" role="status">
              {t(
                '本机暂无检测到的受管 CLI Agent（Claude Code / Codex CLI），可安装后自动识别或手动定位路径。',
                'No local CLI agents detected yet (Claude Code / Codex CLI). Install one or locate its binary.',
              )}
            </div>
          )}

          <div className="dh-panel-body" data-dimmed={policy?.agents === false}>
            {agents.map((agent) => {
              const checked = !!draft?.enabledAgents.includes(agent.id);
              const disabled = !checked && (win || !agent.installed || policy?.agents === false);
              const checkId = `dh-pool-agent-${agent.id}`;
              return (
                <div
                  key={agent.id}
                  className="dh-flat-row"
                  data-checked={checked && agent.installed}
                  data-disabled={!agent.installed}
                  data-pool-agent={agent.id}
                >
                  <label className="dh-flat-main" htmlFor={checkId}>
                    <AgentLogo id={agent.id} />
                    <span className="dh-flat-text">
                      <strong>{agent.name}</strong>
                      <small className="dh-status-inline" data-tone={agent.installed ? 'active' : 'muted'}>
                        {agent.installed ? t('已安装', 'Installed') : t('未检测到', 'Not found')}
                      </small>
                    </span>
                  </label>
                  <div className="dh-flat-end">
                    {api.pickAgentBinary && (
                      <button
                        type="button"
                        className="dh-ghost-btn"
                        data-pick-agent={agent.id}
                        disabled={pickingAgent !== null}
                        title={agent.customPath ?? t('指定本机可执行文件路径', 'Select local binary path')}
                        onClick={() => void handlePickBinary(agent.id)}
                      >
                        <FolderOpen size={13} />
                        {agent.installed ? t('路径', 'Path') : t('定位', 'Locate')}
                      </button>
                    )}
                    <input
                      id={checkId}
                      type="checkbox"
                      className="dh-checkbox"
                      checked={checked && agent.installed}
                      disabled={disabled}
                      aria-label={agent.name}
                      onChange={() => toggleAgent(agent.id)}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {needsModelBacking && (
            <div className="dh-panel-notice dh-panel-notice-foot" data-tone="warn" role="status">
              <AlertTriangle size={14} style={{ flex: 'none', marginTop: 1 }} />
              <span>
                {t(
                  '请重新选择可用的模型。CLI 不会使用勾选范围之外的模型。',
                  'Reselect available models. CLI only uses selected models.',
                )}
              </span>
              {draft && plan && plan.selectedModels.length < draft.enabledModels.length &&
                <button type="button" onClick={() => updateDraft(c => ({...c,
                  enabledModels: plan.selectedModels.map(({upstreamId,model}) => ({upstreamId,model})),
                }))}>{t('移除已失效选择','Remove stale selections')}</button>}
            </div>
          )}
        </section>

        {/* Right Panel: Shared Providers Model Pool */}
        <section className="dh-pool-panel" data-pool-section="models">
          <header className="dh-panel-head">
            <div className="dh-panel-heading">
              <h2 className="dh-card-title">
                <Cpu size={16} />
                {t('模型库', 'Model Pool')}
              </h2>
              <p className="dh-sub">
                {t(
                  '从共用供应商中选择允许调度器编排与自动备援的模型。',
                  'Choose models from shared providers for automatic dispatch routing & failover.',
                )}
              </p>
            </div>
            <div className="dh-channel-switch">
              <span className="dh-channel-label">
                {policy?.api === false ? t('已关闭', 'Off') : t('允许调用', 'Enabled')}
              </span>
              <button
                type="button"
                role="switch"
                className="dh-switch"
                data-headless="api"
                aria-label={t('允许调用模型 API', 'Allow model APIs')}
                aria-checked={policy ? policy.api : true}
                disabled={!policy || busyAccess}
                onClick={() => void toggleChannel('api')}
              />
            </div>
          </header>

          {!groupedCatalog.length ? (
            <div className="dh-panel-empty">
              <p className="dh-sub" style={{ margin: 0 }}>
                {t(
                  '供应商库暂无启用模型。先添加一个供应商，模型就会自动出现在这里。',
                  'No enabled models in Providers yet. Add a provider to see its models here.',
                )}
              </p>
              <button type="button" className="secondary-button dh-tool-btn" onClick={openProviders}>
                <Plus size={14} />
                {t('添加供应商', 'Add provider')}
              </button>
            </div>
          ) : (
            <div className="dh-panel-body dh-panel-scroll" data-dimmed={policy?.api === false}>
              {groupedCatalog.map(([upstreamId, group]) => (
                <div key={upstreamId} className="dh-group-section">
                  <div className="dh-group-bar">
                    <span>{group.provider}</span>
                    <span>{group.items.length}</span>
                  </div>
                  {group.items.map((item) => {
                    const checked = !!draft?.enabledModels.some(
                      (m) => m.upstreamId === item.upstreamId && m.model === item.model,
                    );
                    return (
                      <label
                        key={item.id}
                        className="dh-flat-row dh-flat-row-clickable"
                        data-checked={checked}
                        data-pool-model={item.id}
                      >
                        <span className="dh-flat-main">
                          <span className="dh-flat-text">
                            <strong title={item.model}>{item.model}</strong>
                          </span>
                        </span>
                        <span className="dh-flat-end">
                          <span className="mini-tag" data-tone={item.blocked ? 'warn' : undefined}>
                            {item.blocked ? t('冷却中', 'Cooling') : item.protocol}
                          </span>
                          <input
                            type="checkbox"
                            className="dh-checkbox"
                            checked={checked}
                            disabled={!checked && (policy?.api === false || (draft?.enabledModels.length ?? 0) >= 30)}
                            onChange={() => toggleModel(item.upstreamId, item.model)}
                          />
                        </span>
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Bottom Panel: 5-Lane Fixed Specialty Role Assignments (Zero Free Text) */}
      <section className="dh-pool-panel dh-roles-panel" data-pool-section="roles">
        <header className="dh-panel-head">
          <div className="dh-panel-heading">
            <h2 className="dh-card-title">
              <Workflow size={16} />
              {t('岗位分工', 'Specialty Roles')}
            </h2>
            <p className="dh-sub">
              {t(
                '按 5 个固定工程岗位自动匹配专长路线并隔离不适配模型；点击任意岗位可微调主力与备援，无需填写规则文本。',
                'Automatically matches pool resources across 5 fixed engineering roles with hard exclusions. Click any role to pin primary or backup.',
              )}
            </p>
          </div>
          {hasManualRoleOverride ? (
            <button
              type="button"
              className="secondary-button dh-tool-btn"
              data-reset-roles
              onClick={resetAllRoles}
            >
              <RotateCcw size={13} />
              {t('恢复全部自动', 'Reset all')}
            </button>
          ) : (
            <span className="dh-badge" data-tone="accent">
              <Sparkles size={12} />
              {t('智能推荐中', 'Auto-matched')}
            </span>
          )}
        </header>

        <div className="dh-panel-body">
          {SPECIALTY_ROLES.map((roleDef) => {
            const Icon = roleDef.icon;
            const laneEnabled = !draft || roleDef.caps.some((c) => draft.capabilities.includes(c));
            const resolved = resolvedByRole.get(roleDef.id);
            const rule = draft?.roleAssignments?.[roleDef.id];
            const isManual = rule?.mode === 'manual';
            const open = expandedRole === roleDef.id;
            const eligibleOptions = plan?.eligible(roleDef.id, true) ?? [];

            const primaryRef = resolved?.candidates[0];
            const backupRef = resolved?.candidates[1];
            const primaryInfo = primaryRef ? candidateLabelMap.get(primaryRef) : undefined;
            const backupInfo = backupRef ? candidateLabelMap.get(backupRef) : undefined;

            return (
              <div
                key={roleDef.id}
                className="dh-role-entry"
                data-role-row={roleDef.id}
                data-mode={isManual ? 'manual' : 'auto'}
                data-disabled={!laneEnabled}
              >
                <button
                  type="button"
                  className="dh-role-trigger"
                  aria-expanded={open}
                  onClick={() => setExpandedRole(open ? null : roleDef.id)}
                >
                  <span className="dh-cap-icon">
                    <Icon size={15} />
                  </span>
                  <span className="dh-flat-text dh-role-meta">
                    <strong>{zh ? roleDef.zh : roleDef.en}</strong>
                    <small>{zh ? roleDef.zhDesc : roleDef.enDesc}</small>
                  </span>
                  <span className="dh-role-summary">
                    {!laneEnabled ? (
                      <span className="dh-badge">{t('策略已关闭', 'Disabled in policy')}</span>
                    ) : primaryInfo ? (
                      <>
                        <span className="dh-route-chip" title={primaryInfo.full}>
                          {primaryInfo.short}
                        </span>
                        {backupInfo && (
                          <span className="dh-route-chip dh-route-chip-sub" title={backupInfo.full}>
                            {t('备援', 'Backup')} · {backupInfo.short}
                          </span>
                        )}
                        <span className="dh-badge" data-tone={isManual ? 'accent' : undefined}>
                          {isManual ? t('已指定', 'Pinned') : t('智能推荐', 'Auto')}
                        </span>
                      </>
                    ) : (
                      <span className="dh-badge" data-tone="warn">
                        {t('暂无适配路线', 'No fit in pool')}
                      </span>
                    )}
                    <ChevronDown
                      size={15}
                      className="dh-role-chevron"
                      data-open={open}
                    />
                  </span>
                </button>

                {open && (
                  <div className="dh-role-editor" data-role-editor={roleDef.id}>
                    <div className="dh-role-editor-bar">
                      <div className="dh-seg" role="group" aria-label={t('分工模式', 'Assignment mode')}>
                        <button
                          type="button"
                          aria-pressed={!isManual}
                          data-role-mode="auto"
                          onClick={() => setRoleRule(roleDef.id, undefined)}
                        >
                          {t('智能推荐', 'Auto')}
                        </button>
                        <button
                          type="button"
                          aria-pressed={isManual}
                          data-role-mode="manual"
                          disabled={eligibleOptions.length === 0}
                          onClick={() =>
                            setRoleRule(roleDef.id, {
                              mode: 'manual',
                              primary: primaryRef ?? eligibleOptions[0]?.ref,
                              backup: backupRef,
                            })
                          }
                        >
                          {t('手动指定', 'Pin routes')}
                        </button>
                      </div>

                      {!isManual ? (
                        <p className="dh-sub dh-role-hint">
                          {primaryInfo
                            ? t(
                                `已按专长先验自动匹配：主力「${primaryInfo.full}」${backupInfo ? `，备援「${backupInfo.full}」` : ''}。`,
                                `Auto-matched by specialty: primary "${primaryInfo.full}"${backupInfo ? `, backup "${backupInfo.full}"` : ''}.`,
                              )
                            : roleDef.id === 'vision'
                              ? t(
                                  '当前模型库中未匹配到支持图像的 API 路线（纯文本模型与本机 CLI 已自动排除）。',
                                  'No multimodal API route matched (text-only models and local CLIs are excluded).',
                                )
                              : roleDef.id === 'frontend'
                                ? t(
                                    '当前资源池未检测到高审美模型（已自动隔离纯文本性价比模型），可添加合适模型或切换为「手动指定」。',
                                    'No high-aesthetic UI model detected in pool (economy text models excluded). Add one or pin manually.',
                                  )
                                : t(
                                    '请在上方勾选至少一个本机 Agent 或模型以启用此岗位。',
                                    'Enable at least one local agent or model above to activate this role.',
                                  )}
                        </p>
                      ) : (
                        <div className="dh-role-selects">
                          <label className="dh-role-select-field">
                            <span>{t('主力路线', 'Primary')}</span>
                            <select
                              data-role-primary={roleDef.id}
                              value={rule?.primary ?? ''}
                              onChange={(e) => {
                                const nextPrimary = e.target.value || undefined;
                                setRoleRule(roleDef.id, {
                                  mode: 'manual',
                                  primary: nextPrimary,
                                  backup: rule?.backup === nextPrimary ? undefined : rule?.backup,
                                });
                              }}
                            >
                              <option value="">{t('不指派（暂停此岗位）', 'None (skip role)')}</option>
                              {eligibleOptions.map((opt) => (
                                <option key={opt.ref} value={opt.ref}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="dh-role-select-field">
                            <span>{t('备援路线', 'Backup')}</span>
                            <select
                              data-role-backup={roleDef.id}
                              value={rule?.backup ?? ''}
                              disabled={!rule?.primary}
                              onChange={(e) =>
                                setRoleRule(roleDef.id, {
                                  mode: 'manual',
                                  primary: rule?.primary,
                                  backup: e.target.value || undefined,
                                })
                              }
                            >
                              <option value="">{t('无备援', 'No backup')}</option>
                              {eligibleOptions
                                .filter((opt) => opt.ref !== rule?.primary)
                                .map((opt) => (
                                  <option key={opt.ref} value={opt.ref}>
                                    {opt.label}
                                  </option>
                                ))}
                            </select>
                          </label>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Native Mirage Modal for 调度策略 */}
      {policyOpen && draft && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) { flushLimit(); setPolicyOpen(false); }
          }}
        >
          <div
            className="modal-card dh-policy-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('调度策略', 'Dispatch Policy')}
            data-policy-modal
          >
            <div className="modal-header">
              <Settings2 size={16} style={{ color: 'var(--accent)', flex: 'none' }} />
              <h3>{t('调度策略', 'Dispatch Policy')}</h3>
              <button
                type="button"
                className="icon-button"
                aria-label={t('关闭', 'Close')}
                onClick={() => { flushLimit(); setPolicyOpen(false); }}
              >
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <section className="dh-modal-section">
                <div className="dh-modal-row">
                  <div className="dh-modal-row-copy">
                    <strong>
                      <Sparkles size={14} />
                      {t('按交付实绩自动优化选路', 'Adaptive route optimization')}
                    </strong>
                    <small>
                      {t(
                        '默认开启。同岗位内依据首过率、响应耗时与错误率，自动优先分配更稳定的路线。',
                        'On by default. Within each role, automatically favors routes with higher first-pass rate and lower latency.',
                      )}
                    </small>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className="dh-switch"
                    data-pool-adaptive
                    aria-label={t('按交付实绩自动优化选路', 'Adaptive route optimization')}
                    aria-checked={draft.adaptive}
                    onClick={() => updateDraft((prev) => ({ ...prev, adaptive: !prev.adaptive }))}
                  />
                </div>
              </section>

              <section className="dh-modal-section">
                <header className="dh-modal-section-head">
                  <strong>{t('启用的工程岗位', 'Enabled specialty roles')}</strong>
                  <small>{t('暂停后清空主备', 'Pausing clears pins')}</small>
                </header>
                <div className="dh-cap-list">
                  {SPECIALTY_ROLES.map((group) => {
                    const Icon = group.icon;
                    const active = group.caps.some((c) => draft.capabilities.includes(c));
                    return (
                      <div key={group.id} className="dh-cap-item" data-active={active}>
                        <span className="dh-cap-icon">
                          <Icon size={15} />
                        </span>
                        <div className="dh-modal-row-copy">
                          <strong>{zh ? group.zh : group.en}</strong>
                          <small>{zh ? group.zhDesc : group.enDesc}</small>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          className="dh-switch"
                          data-cap-group={group.id}
                          aria-label={zh ? group.zh : group.en}
                          aria-checked={active}
                          onClick={() => toggleRoleCapability(group.caps)}
                        />
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="dh-modal-section">
                <div className="dh-modal-row">
                  <div className="dh-modal-row-copy">
                    <strong>{t('累计调用安全上限', 'Cumulative attempt limit')}</strong>
                    <small>
                      {t(
                        '达到上限后停止自动外派，防止异常循环消耗额度（默认 500）。',
                        'Stops automatic dispatch once reached to guard against loops (default 500).',
                      )}
                    </small>
                     {poolState?.effectiveLimit != null && poolState.effectiveLimit > poolState.config.limit &&
                       <small>{t('追加后上限', 'Extended limit')}: {poolState.effectiveLimit}</small>}
                  </div>
                  <input
                    type="number"
                    className="dh-limit-input"
                    data-pool-limit
                     aria-label={t('累计调用安全上限', 'Cumulative attempt limit')}
                    min={1}
                    max={10000}
                    value={limitText}
                    aria-invalid={!validLimit}
                    onChange={(e) => {
                      editing.current = e.target.value;
                      setLimitText(e.target.value);
                    }}
                    onBlur={flushLimit}
                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  />
                </div>
              </section>
            </div>

            <div className="modal-footer">
              <span className="dh-modal-hint">
                {!validLimit ? t('请输入 1–10000 的整数，否则保留原值', 'Enter 1–10000 or keep the previous limit')
                  : editingLimit ? t('离开输入框时保存', 'Saves on leaving the field') : syncStatus === 'saving'
                  ? t('正在同步设置…', 'Syncing changes…')
                  : t('修改将自动保存并同步生效', 'Changes save and sync automatically')}
              </span>
              <button type="button" className="primary-button" onClick={() => void finish()}>
                {syncStatus === 'error' ? t('重试', 'Retry') : t('完成', 'Done')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
