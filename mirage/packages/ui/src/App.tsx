import { RestartPrompt } from './components/RestartPrompt';
import { UpdateDialogs } from './components/UpdateDialogs';
import {
  MirageAdminClient,
  type Connection,
  type DiagnosticAction,
  type DispatchKind,
  type Routes,
  type Takeover,
  type Upstream,
} from './api/client';
import { useSoftwareUpdate } from './useSoftwareUpdate';
import { addRestartReason } from './feedback';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { WifiOff, X } from 'lucide-react';
import { Workspace, RouteHeader, type Page } from './components/Workspace';
import RoutingMatrix from './components/RoutingMatrix';
const CapabilitiesDeck = lazy(() => import('./components/CapabilitiesDeck'));
const UpstreamsVault = lazy(() => import('./components/UpstreamsVault'));
import { ConfigImportDialog, type ImportOptions, type PendingImport } from './components/ConfigImportDialog';
const LiveInspector = lazy(() => import('./components/LiveInspector'));
const EcosystemDeck = lazy(() => import('./components/EcosystemDeck'));
const DispatchHub = lazy(() => import('./components/DispatchHub'));
const DispatchPoolView = lazy(() => import('./components/DispatchPoolView'));
const DispatchLogsView = lazy(() => import('./components/DispatchLogsView'));
const DispatchDeck = lazy(() => import('./components/DispatchDeck'));
const ConfigLibrary=lazy(()=>import('./components/ConfigLibrary').then(module=>({default:module.ConfigLibrary})));
const SettingsDeck = lazy(() => import('./components/SettingsDeck'));
import DiagnosticsModal from './components/DiagnosticsModal';
import GlobalTooltip from './components/GlobalTooltip';
import WelcomeModal from './components/WelcomeModal';
import TrayPopover from './components/TrayPopover';
import { I18nContext, fill, type Lang } from './i18n';
import { AppNotices } from './components/AppNotices';
import { BridgePrompt } from './components/BridgePrompt';
import { useBridgeActions } from './useBridgeActions';
import { useDesktopSync } from './useDesktopSync';
import { useLowBalance } from './useLowBalance';
import { useMirageData } from './useMirageData';
import { useNavigation } from './useNavigation';
import { useOnboarding } from './useOnboarding';
import { useRestartState } from './useRestartState';
import { useThemeLang } from './useThemeLang';
import { useToast } from './useToast';
export default function App() {
  const query = new URLSearchParams(location.search);
  const [connection, setConnection] = useState<Connection | null>(
    query.get('api') && query.get('token')
      ? { baseUrl: query.get('api')!, adminToken: query.get('token')! }
      : null,
  );
  const [url, setUrl] = useState(query.get('api') || 'http://127.0.0.1:18765');
  const [token, setToken] = useState(query.get('token') || '');
  const [settingsRequest, requestSettings] = useState<'backups' | 'about'>();
  const desk = window.mirageDesktop?.dispatch;
  const {
    page, setPage, dispatchOpen, showDispatch, editorDraft, queueTarget,
    selectedSlot, setSelectedSlot, inspectId, setInspectId,
    compose, showQueue, inspectRequest,
  } = useNavigation(!!desk);
  const draftMemory = useRef<Partial<Record<DispatchKind, string>>>({});
  const [addingProvider, setAddingProvider] = useState<boolean | 'import' | {id:string}>(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [manage, setManage] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [imageRequest, openImage] = useState(0);
  const client = useMemo(() => (connection ? new MirageAdminClient(connection) : null), [connection]);
  const tray = query.get('mode') === 'tray' || connection?.mode === 'tray';
  const { theme, setTheme, lang, setLang, t } = useThemeLang(tray);
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
  const { toast, toastPage, failure, setFailure, setToast, notify, warn } = useToast(page, lang);
  const {
    routes, setRoutes, upstreams, setUpstreams, records, setRecords,
    capabilities, setCapabilities, sidecars, setSidecars,
    takeover, setTakeover, preview, setPreview, status, setStatus,
    streaming, offline, requestFailure, setRequestFailure,
    thoughtAlert, setThoughtAlert, imageAlert, setImageAlert, refresh,
  } = useMirageData(client, tray, connection);
  const { lowBalance, showBalances, muteBalance } = useLowBalance({
    client, tray, setPage, setRoutes, setTakeover, setPreview,
  });
  const {
    guide, goGuide, pauseGuide, initialHighlight, resolveStartup,
    progress, guideFormClosed, guideAction,
  } = useOnboarding({
    desk: !!desk, tray, upstreams, routes, selectedSlot,
    setPage, setSelectedSlot, setEditor, setAddingProvider,
  });
  const {
    restartReasons, setRestartReasons, setSortingSlots, restartRequested,
    showRestartPrompt, restartWarning, setRestartWarning, restartPrompt, markRestartNeeded,
  } = useRestartState(setToast, setFailure);
  const {
    poolSyncError, setPoolSyncError, availableUpdate, seenUpdate, setSeenUpdate,
    hasPendingUpdate, skipUpdate,
  } = useDesktopSync({ desk: !!desk, setPage, warn, L });
  const software = useSoftwareUpdate(availableUpdate);
  const {
    review, decision, setDecision, openBackups, switching, prior, drift,
    restore, requestBridge, confirmMode,
  } = useBridgeActions({
    client, takeover, setTakeover, setPreview, warn, notify,
    markRestartNeeded, refresh, L, t, requestSettings, setPage,
  });
  useEffect(() => {
    if (!connection && window.mirageDesktop)
      window.mirageDesktop
        .getConnection()
        .then(setConnection)
        .catch(() =>
          warn(L('操作失败，请检查本机服务后重试', 'Operation failed. Check the local service and retry.')),
        );
  }, [connection, notify]);
  useEffect(() => {
    const d = window.mirageDesktop;
    if (!d) return;
    const u1 = d.onNavigate?.((p) => {
      if (p.startsWith('request:')) {
        setInspectId(p.slice(8));
        setPage('inspector');
        setThoughtAlert((prev) => (prev?.id === p.slice(8) ? null : prev));
        setRequestFailure((prev) => (prev?.id === p.slice(8) ? null : prev));
      }
      showDispatch(p === 'home');
      if (p === 'updates') {
        requestSettings('about');
        setPage('settings');
      }
      if (p === 'image') {
        openImage((n) => n + 1);
        setPage('capabilities');
        setImageAlert(null);
      }
      if (p === 'bridge-auto') {
        setRestartReasons(prev => addRestartReason(prev, 'apply'));
        return;
      }
      if (p === 'routes-updated') markRestartNeeded('routes');
      if (p === 'restart') showRestartPrompt(true);
      if (p === 'manage') {
        setPage('ecosystem');
        setManage(true);
      }
      pauseGuide();
      if (
        [
          'home',
          'dispatch-pool',
          'routing',
          'orchestrator',
          'capabilities',
          'upstreams',
          'inspector',
          'dispatch',
          'queue',
          'ecosystem',
          'settings',
        ].includes(p)
      )
        setPage(p === 'orchestrator' ? 'routing' : p as Page);
    });
    const u2 = d.onOpenDiagnostics?.(() => {
      pauseGuide();
      setDiagOpen(true);
    });
    return () => {
      u1?.();
      u2?.();
    };
  }, []);
  useEffect(() => {
    if (manage && takeover && client) {
      setManage(false);
      void requestBridge();
    }
  }, [manage, takeover, client]);
  const saveError = async (e: unknown) => {
    if (e instanceof Error && e.message === '409') await refresh();
    warn(
      e instanceof Error && e.message === '409'
        ? lang === 'zh'
          ? '其他窗口已修改配置，已刷新，请重新操作'
          : 'Configuration changed elsewhere. Refreshed, please retry.'
        : fill(t.shell.toast.saveFailed, {
            e: e instanceof Error ? e.message : String(e),
          }),
    );
  };
  const syncState=async()=>{
    const state=await client?.takeover().catch(()=>null);
    if(state)setTakeover(state);
    return state;
  };
  const localSave = L('已保存到 Mirage，未同步至 Antigravity。请查看外部变更。','Saved in Mirage only. Review external changes before syncing to Antigravity.');
  const syncMessage = (latest: Takeover | null | undefined, fallback: string) =>
    !latest ? L('已保存。暂时无法确认 Antigravity 的同步状态。','Saved. Could not confirm Antigravity sync.')
    : latest.status === 'external_drift' ? localSave : fallback;
  const selectPrimary = async (slot: Routes['slots'][number], upstreamId: string) => {
    if (!client) return;
    try {
      const saved = await client.switchPrimary(slot.slotId, upstreamId, slot.targets);
      setRoutes(saved);
      const restart = client.changedAntigravity(saved);
      void window.mirageDesktop?.routesChanged?.(restart);
      const latest = await syncState();
      if (restart) {
        if (!tray) markRestartNeeded('routes');
      } else notify(syncMessage(latest, L('主供应商已切换，下次请求生效', 'Provider changed for the next request')));
    } catch (e) {
      await saveError(e);
    }
  };
  const saveRoutes = async (r: Routes) => {
    if (!client) return false;
    setSaving(true);
    try {
      const saved = await client.saveRoutes(r);
      setRoutes(saved);
      void window.mirageDesktop?.routesChanged?.();
      const latest=await syncState();
      if (client.changedAntigravity(saved)) markRestartNeeded('routes');
      else notify(syncMessage(latest, L('槽位已保存，下次请求生效', 'Slots saved for the next request')));
    } catch (e) {
      await saveError(e);
      return false;
    } finally {
      setSaving(false);
    }
    setFailure('');
    return true;
  };
  const saveUpstreams = async (u: Upstream[]) => {
    if (!client) return false;
    setSaving(true);
    try {
      const saved = await client.saveUpstreams(u);
      setUpstreams(saved.upstreams);
      const updated = await client.routes().catch(() => null);
      const latest=await syncState();
      if (updated) setRoutes(updated);
      if (client.changedAntigravity(saved)) markRestartNeeded('routes');
      else if (!updated) warn(L('供应商已保存，请刷新槽位', 'Providers saved. Refresh slots.'));
      else notify(syncMessage(latest, L('供应商已保存', 'Providers saved')));
      void window.mirageDesktop?.routesChanged?.();
    } catch (e) {
      await saveError(e);
      return false;
    } finally {
      setSaving(false);
    }
    return true;
  };
  const handleDiagnosticAction = async (action: DiagnosticAction) => {
    if (!client) return;
    if (action.kind === 'navigate' && action.page) {
      setPage(action.page);
      return;
    }
    if (action.kind === 'reapply_takeover') {
      setDecision('apply');
      return;
    }
    if (action.kind === 'reset_circuit') {
      const res = await client.resetCircuit(action.upstreamId);
      setStatus((s) => (s ? { ...s, openCircuits: res.openCircuits, keyAlerts: res.keyAlerts } : s));
      notify(lang === 'zh' ? '已复位熔断状态' : 'Circuit reset');
      return;
    }
    if (action.kind === 'apply_network_mode' && action.upstreamId && action.networkMode) {
      const next = upstreams.map((u) =>
        u.id === action.upstreamId ? { ...u, networkMode: action.networkMode } : u,
      );
      const saved = await client.saveUpstreams(next);
      setUpstreams(saved.upstreams);
      notify(lang === 'zh' ? '已切换出站网络模式' : 'Outbound network mode updated');
      afterProviderChange(saved);
    }
  };
  const hasHealthIssue = Boolean(
    (status?.keyAlerts?.length ?? 0) > 0 || (status?.openCircuits?.length ?? 0) > 0 || drift,
  );
  const exportBundle = async () => {
    if (!client) return;
    try {
      const bundle = await client.exportConfig();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json',
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `mirage-config-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      notify(lang === 'zh' ? '已导出脱敏配置 JSON（不含明文密钥）' : 'Exported redacted config JSON');
    } catch (e) {
      warn(
        e instanceof SyntaxError
          ? L('文件不是有效的 JSON，请检查后重试', 'Invalid JSON. Check the file and retry.')
          : String(e),
      );
    }
  };
  const previewImportBundle = async (value: unknown, options: ImportOptions = {}) => {
    if (!client) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('Invalid bundle');
    const bundle = { ...value, preserveLocal: options.preserveLocal, expectedRevision: options.expectedRevision };
    const preview = await client.previewConfigImport(bundle);
    if (options.expectedRevision !== undefined && options.expectedRevision !== preview.revision) throw new Error('409');
    setPendingImport({ preview, bundle: { ...bundle, expectedRevision: preview.revision }, onApplied: options.onApplied });
  };
  const importBundle = async (file: File, onApplied?: () => void) => {
    try {
      await previewImportBundle(JSON.parse(await file.text()), {onApplied});
      return true;
    } catch (e) {
      warn(e instanceof SyntaxError
        ? L('文件不是有效的 JSON，请检查后重试', 'Invalid JSON. Check the file and retry.')
        : L('请检查配置版本、供应商和槽位引用。', 'Check the file version, providers and slot references.'));
      return false;
    }
  };
  const confirmImport = async () => {
    if (!pendingImport || !client) return;
    const res = await client.importConfig(pendingImport.bundle);
    const latest=await syncState();
    const needsRestart = client.changedAntigravity(res);
    setUpstreams(res.upstreams);
    setRoutes(res.routes);
    setPendingImport(null);
    setFailure('');
    void window.mirageDesktop?.routesChanged?.();
    const pending = res.upstreams.filter(u => u.repair).length;
    if (pending) {
      setPage('upstreams');
      notify(L(`配置已导入，${pending} 个供应商待补齐或验证`, `Imported. ${pending} providers need credentials or verification.`));
    } else if (!needsRestart) notify(syncMessage(latest, L('配置已导入', 'Configuration imported')));
    const incomplete = res.upstreams.find(p => p.repair?.length);
    if (guide.mode === 'import' && incomplete) {
      goGuide('models','provider');
      setAddingProvider({id:incomplete.id});
    } else pendingImport.onApplied?.();
    if (needsRestart) markRestartNeeded('routes', pending ? L(`还有 ${pending} 个供应商待补齐或验证。`, `${pending} providers still need credentials or verification.`) : '');
  };
  const afterProviderChange = (result: object) => {
    void window.mirageDesktop?.routesChanged?.();
    if (client?.changedAntigravity(result)) {
      markRestartNeeded('routes');
      void refresh();
    }
  };
  const connectionBar = (title: string, hint: string) => (
    <div className="connection">
      <WifiOff size={18} />
      <div>
        <strong>{title}</strong>
        <small>{hint}</small>
      </div>
      <input aria-label={t.shell.apiUrl} value={url} onChange={(e) => setUrl(e.target.value)} />
      <input
        aria-label={t.shell.token}
        type="password"
        placeholder={t.shell.tokenPlaceholder}
        value={token}
        onChange={(e) => setToken(e.target.value)}
      />
      <button
        className="primary-button"
        onClick={() => {
          try {
            const endpoint = new URL(url);
            if (
              !['https:', 'http:'].includes(endpoint.protocol) ||
              !token.trim() ||
              endpoint.username ||
              endpoint.password
            )
              throw Error();
            setFailure('');
            setConnection({ baseUrl: endpoint.origin, adminToken: token.trim() });
          } catch {
            warn(L('请输入有效的网关地址和管理令牌。', 'Enter a valid gateway URL and admin token.'));
          }
        }}
      >
        {t.shell.connect}
      </button>
    </div>
  );
  const retryPoolSync = () => {
    void window.mirageDesktop?.dispatch?.syncPool?.()
      .then(() => {
        setPoolSyncError(null);
        void refresh();
      })
      .catch(() => {});
  };
  const toastEl = failure ? (
    <div
      key="save-error"
      className={tray ? 'toast failure-toast' : 'notice-content failure-toast'}
      role="alert"
    >
      <span>{failure}</span>
      <button className="icon-button" aria-label={t.modal.close} onClick={() => setFailure('')}>
        <X size={15} />
      </button>
    </div>
  ) : (
    toast &&
    toastPage.current === page && (
      <div role="status" className="toast">
        {toast}
      </div>
    )
  );
  if (tray)
    return (
      <I18nContext.Provider value={lang}>
        <TrayPopover
          lang={lang}
          routes={routes}
          upstreams={upstreams}
          client={client}
          takeover={takeover}
          port={offline ? undefined : status?.port}
          selectPrimary={selectPrimary}
          onToggleTakeover={window.mirageDesktop?.manageBridge}
          switching={switching || offline || !status}
        />
        {toastEl}
      </I18nContext.Provider>
    );
  const isMacElectron =
    typeof window !== 'undefined' &&
    Boolean(window.mirageDesktop) &&
    (window.mirageDesktop?.platform === 'darwin' ||
      (!window.mirageDesktop?.platform && /mac/i.test(navigator.platform)));
  const routePage = page === 'routing' || page === 'orchestrator';
  const showGuide = (guide.mode === 'ready' || (guide.mode === 'modal' && (!guide.fresh || initialHighlight === null))) &&
    !!status && !takeover?.configInvalid;
  const guideEditing = ['slot','provider','import','advance'].includes(guide.mode);
  const manualRestart = window.mirageDesktop?.platform !== 'darwin';
  const configureModels = () => {
    if (!upstreams.length) {
      setPage('upstreams');
      setAddingProvider(true);
    } else setPage('routing');
  };
  const newItem = () => {
    if (!upstreams.length) {
      setPage('upstreams');
      setAddingProvider(true);
      return;
    }
    setEditor('');
  };
  return (
    <I18nContext.Provider value={lang}>
      <Workspace
        desktop={!!desk}
        dispatch={desk && {api:desk,open:dispatchOpen,show:showDispatch,select(target) {
          if(target==='example') compose('json', JSON.stringify({status:'ready',items:[3,2,1]},null,2));
          else if(target==='create') setPage('dispatch');
          else if(target==='tools') setPage('dispatch-tools');
          else showQueue(undefined,target==='review'||target==='problems'?target:'all');
        }}}
        slotCount={client && status ? routes.slots.length : undefined}
        page={page}
        setPage={(p) => {
          setEditor(null);
          setToast('');
          setPage(p);
          if (guide.mode !== 'hidden') pauseGuide();
        }}
        shortcuts={client && status && !showGuide ? {
          routes,
          jump: (id) => {
            setSelectedSlot(id);
            setPage('routing');
            requestAnimationFrame(() => {
              document.querySelector<HTMLButtonElement>('.work-row[aria-pressed=true]')?.focus();
            });
          },
          create: () => { setPage('routing'); newItem(); },
          addProvider: () => { setPage('upstreams'); setAddingProvider(true); },
          settings: (tab) => { requestSettings(tab); setPage('settings'); },
        } : undefined}
        mac={!!isMacElectron}
        port={offline ? undefined : status?.port}
        issue={!!(hasHealthIssue || takeover?.configInvalid)}
        hasUpdate={hasPendingUpdate}
        diagnose={() => setDiagOpen(true)}
        lang={lang}
        feedback={
          !showGuide &&
          !restartPrompt &&
          !decision &&
          !diagOpen && (
            <AppNotices
              page={page}
              failure={failure}
              toastEl={toastEl}
              takeover={takeover}
              refresh={refresh}
              poolSyncError={poolSyncError}
              onRetryPoolSync={retryPoolSync}
              offline={offline}
              setDecision={setDecision}
              lowBalance={lowBalance}
              showBalances={showBalances}
              muteBalance={muteBalance}
              requestFailure={requestFailure}
              inspectRequest={inspectRequest}
              setRequestFailure={setRequestFailure}
              setPage={setPage}
              thoughtAlert={thoughtAlert}
              setThoughtAlert={setThoughtAlert}
              setInspectId={setInspectId}
              imageAlert={imageAlert}
              setImageAlert={setImageAlert}
              openImage={openImage}
              hasPendingUpdate={hasPendingUpdate}
              availableUpdate={availableUpdate}
              seenUpdate={seenUpdate}
              setSeenUpdate={setSeenUpdate}
              software={software}
              skipUpdate={skipUpdate}
              requestSettings={requestSettings}
            />
          )
        }
        notice={
          <>
            {saving && <small>{L('保存中…', 'Saving…')}</small>}
            {!restartPrompt && !decision && !diagOpen && !restartRequested && restartReasons.length > 0 && (
              <button className="pending" aria-haspopup="dialog" aria-label={L('查看 Antigravity 重启提示', 'Review Antigravity restart')} onClick={() => showRestartPrompt(true)}>
                {L('待重启', 'Restart pending')}
              </button>
            )}
          </>
        }
      >
        {(page === 'home' || page === 'dispatch-pool' || page === 'queue' || page === 'dispatch' || page === 'dispatch-tools') && (
          <Suspense key={page} fallback={<p role="status">{L('正在载入…', 'Loading…')}</p>}>
            <div className="main-view-stage">
              {desk && (page === 'home' || page === 'dispatch-tools') ? (
                <DispatchHub api={desk} />
              ) : desk && page === 'dispatch-pool' ? (
                <DispatchPoolView
                  api={desk}
                  openProviders={() => setPage('upstreams')}
                />
              ) : desk && page === 'queue' ? (
                <DispatchLogsView
                  key={(queueTarget?.filter ?? 'all') + (queueTarget?.id ?? '')}
                  api={desk}
                  initialFilter={queueTarget?.filter ?? 'all'}
                  initialTaskId={queueTarget?.id}
                />
              ) : (
                <DispatchDeck key={editorDraft?.kind} api={desk} configure={configureModels} hasProviders={upstreams.length > 0} showStats={() => setPage('inspector')} showQueue={showQueue}
                  initialKind={editorDraft?.kind} initialText={editorDraft?.text} draftMemory={draftMemory} />
              )}
            </div>
          </Suspense>
        )}
        {page !== 'home' && page !== 'dispatch-pool' && page !== 'queue' && page !== 'dispatch' && page !== 'dispatch-tools' && (
          <>
            {(!client || (!status && offline)) && connectionBar(t.shell.connectTitle, t.shell.connectHint)}
            {client && status && (
              <Suspense key={page} fallback={<p role="status">{L('正在载入…','Loading…')}</p>}>
              <div className="main-view-stage" key={page}>
                {page === 'ecosystem' && (
                  <RouteHeader
                    state={takeover}
                    openBackups={() => { requestSettings('backups'); setPage('settings'); }}
                  />
                )}
                {routePage ? (
                  <RoutingMatrix
                    create={newItem}
                    guided={guide.mode === 'slot' ? {providerId:progress.provider?.id, dispatch:guide.path === 'dispatch-models', closed:guideFormClosed} : undefined}
                    inspect={inspectRequest}
                    selectedSlot={selectedSlot}
                    selectSlot={setSelectedSlot}
                    records={records}
                    choose={selectPrimary}
                    editor={editor}
                    clearEditor={() => setEditor(null)}
                    probeSynergy={(id) => client.probeSynergy(id)}
                    routes={routes}
                    upstreams={upstreams}
                    capabilities={capabilities}
                    onSaveCapabilityOverride={async (payload) => {
                      try {
                        const saved = await client.setCapabilityOverride(payload);
                        setCapabilities((prev) => [saved, ...prev.filter((x) => x.key !== saved.key)]);
                      } catch {
                        warn(
                          L(
                            '槽位已保存，能力档案更新失败，请重新测试。',
                            'Route saved, but capability profile update failed. Retest the model.',
                          ),
                        );
                      }
                    }}
                    save={saveRoutes}
                    onSortingChange={setSortingSlots}
                    onProbe={async (id) => {
                      const res = await client.probe(id);
                      if (res.persistedCapability) {
                        const cap = res.persistedCapability;
                        setCapabilities((prev) => [cap, ...prev.filter((x) => x.key !== cap.key)]);
                      }
                      return res;
                    }}
                    probe={async (id) => {
                      const p = await client.probe(id);
                      return fill(t.shell.probeOk, {
                        ms: Math.round(p.totalMs),
                        n: p.attempts.length,
                      });
                    }}
                  />
                ) : page === 'capabilities' ? (
                  <Suspense fallback={<p role="status">{L('正在加载扩展能力…', 'Loading capabilities…')}</p>}>
                    <CapabilitiesDeck
                      onError={warn}
                      onRetry={() => setFailure('')}
                      imageRequest={imageRequest}
                      onImageOpened={() => openImage(0)}
                      state={sidecars}
                      routes={routes}
                      upstreams={upstreams}
                      capabilities={capabilities}
                      onSaveSidecars={async (payload) => {
                        const saved = await client.saveCapabilitySidecars(payload);
                        setSidecars(saved);
                        if (saved.effective.image.ready) setImageAlert(null);
                        notify(
                          lang === 'zh'
                            ? '扩展能力配置已生效'
                            : 'Capability settings saved & live immediately',
                        );
                      }}
                      onSaveUpstreams={saveUpstreams}
                      onTestSearch={(q) => client.testWebSearch(q)}
                      onProbeSlot={async (id) => {
                        const res = await client.probe(id);
                        if (res.persistedCapability) {
                          const cap = res.persistedCapability;
                          setCapabilities((prev) => [cap, ...prev.filter((x) => x.key !== cap.key)]);
                        }
                        return res;
                      }}
                      onFetchModels={(p) => client.fetchModels(p)}
                      onGoUpstreams={() => setPage('upstreams')}
                    />
                  </Suspense>
                ) : page === 'upstreams' ? (
                  <UpstreamsVault
                    startAdding={addingProvider}
                    guidedClose={guide.mode === 'provider' || guide.mode === 'import' ? guideFormClosed : undefined}
                    importBundle={file => importBundle(file, guide.mode === 'import' ? () => guideFormClosed(true) : undefined)}
                    onAddingStarted={() => setAddingProvider(false)}
                    upstreams={upstreams}
                    save={saveUpstreams}
                    routes={routes}
                    onSaveRoutes={saveRoutes}
                    fetchModels={(p) => client.fetchModels(p)}
                    openCircuits={status.openCircuits}
                    keyAlerts={status.keyAlerts}
                    onResetCircuit={async (id) => {
                      try {
                        const res = await client.resetCircuit(id);
                        setStatus((s) =>
                          s
                            ? {
                                ...s,
                                openCircuits: res.openCircuits,
                                keyAlerts: res.keyAlerts,
                              }
                            : s,
                        );
                        setFailure('');
                        notify(lang === 'zh' ? '已复位状态' : 'Status reset');
                      } catch {
                        warn(L('复位失败，请检查网关后重试。', 'Reset failed. Check the gateway and retry.'));
                      }
                    }}
                    previewLocalApps={() => client.previewLocalApps()}
                    verifyProvider={async (provider, live, activate) => {
                      const result = await client.verifyProvider(provider, live, activate);
                      if (result.upstreams) {
                        setUpstreams(result.upstreams);
                        afterProviderChange(result);
                      }
                      return result;
                    }}
                    applyLocalApps={async (ids) => {
                      const res = await client.applyLocalApps(ids);
                      setUpstreams(res.upstreams);
                      notify(
                        lang === 'zh'
                          ? `已导入 ${res.imported} 个供应商`
                          : `Imported ${res.imported} provider(s)`,
                      );
                      afterProviderChange(res);
                      return res;
                    }}
                    parseImportText={(text) => client.parseImportText(text)}
                    applyParsedImport={async (items) => {
                      const res = await client.applyParsedImport(items);
                      setUpstreams(res.upstreams);
                      notify(
                        lang === 'zh'
                          ? `已智能导入 ${res.imported} 个供应商`
                          : `Imported ${res.imported} provider(s)`,
                      );
                      afterProviderChange(res);
                      return res;
                    }}
                  />
                ) : page === 'inspector' ? (
                  <LiveInspector
                    client={client}
                    inspectId={inspectId}
                    onInspected={() => setInspectId('')}
                    records={records}
                    streaming={streaming}
                    fetchStats={(period) => client.stats(period)}
                    fetchErrorLogs={() => client.errorLogs().then((x) => x.entries)}
                    clearErrorLogs={() => client.clearErrorLogs()}
                    clear={(resetStats) =>
                      void client
                        .clearInspector(!!resetStats)
                        .then(() => {
                          setRecords([]);
                          setRequestFailure(null);
                          setThoughtAlert(null);
                          notify(
                            resetStats
                              ? lang === 'zh'
                                ? '已清空请求流并重置累计统计'
                                : 'Cleared feed & reset cumulative stats'
                              : t.shell.toast.recordsCleared,
                          );
                        })
                        .catch(() =>
                          warn(
                            L(
                              '操作失败，请检查本机服务后重试',
                              'Operation failed. Check the local service and retry.',
                            ),
                          ),
                        )
                    }
                  />
                ) : page === 'ecosystem' || page === 'cc-switch' || page === 'client-manual' ? (
                  <EcosystemDeck
                    configure={configureModels} openRoutes={() => setPage('routing')} hasProviders={upstreams.length > 0}
                    agents={window.mirageDesktop?.agents}
                    bridge={takeover ? {
                      state: takeover, toggle: requestBridge, busy: switching || saving || offline, refresh,
                      restart: restartReasons.length ? () => showRestartPrompt(true) : undefined,
                    } : undefined}
                    importing={page === 'cc-switch'}
                    manual={page === 'client-manual'}
                    openManual={() => setPage('client-manual')}
                    setImporting={(enabled) => setPage(enabled ? 'cc-switch' : 'ecosystem')}
                    client={client}
                    getKey={() => client.clientKey()}
                    status={status}
                    routes={routes}
                    ccSwitchDetected={takeover?.ccSwitchDetected}
                  />
                ) : page === 'settings' ? (
                  <SettingsDeck
                    library={<ConfigLibrary client={client} refresh={refresh} preview={previewImportBundle} />}
                    appearance={
                      <div className="setting-block setting-appearance">
                        <label>
                          {L('界面语言', 'Language')}
                          <select value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
                            <option value="zh">简体中文</option>
                            <option value="en">English</option>
                          </select>
                        </label>
                        <label>
                          {L('外观', 'Appearance')}
                          <select value={theme} onChange={(e) => setTheme(e.target.value)}>
                            <option value="dark">{L('深色', 'Dark')}</option>
                            <option value="light">{L('浅色', 'Light')}</option>
                          </select>
                        </label>
                      </div>
                    }
                    request={settingsRequest}
                    onHandled={() => requestSettings(undefined)}
                    onUpdateViewed={setSeenUpdate}
                    software={software}
                    hasUpdate={hasPendingUpdate}
                    onSkip={() => void skipUpdate()}
                    status={status}
                    takeover={takeover}
                    preview={preview}
                    onPreviewSource={(source) => client.preview(source)}
                    onRestore={async source => {
                      if (source === 'official') setDecision('official');
                      else await restore(source);
                    }}
                    onExportBundle={exportBundle}
                    onImportBundle={async file => { await importBundle(file); }}
                    onOpenWelcome={() => goGuide('welcome','modal')}
                    connectionBar={connectionBar(t.v23.overrideTitle, t.v23.overrideDesc)}
                  />
                ) : null}
              </div>
              </Suspense>
            )}
          </>
        )}
      </Workspace>
      {client && status && !takeover?.configInvalid && (guide.mode === 'minimized' || showGuide) && (
        <WelcomeModal setLang={setLang} guide={{...guide, fresh:guide.fresh && !upstreams.length && !routes.slots.length}}
          dispatch={!!desk} progress={progress} action={guideAction} />
      )}
      {pendingImport && (
        <ConfigImportDialog preview={pendingImport.preview} close={() => {
          setPendingImport(null);
          if (guide.mode === 'import') guideFormClosed(false);
        }} apply={confirmImport} />
      )}
      <UpdateDialogs software={software} onInitialHighlight={resolveStartup} blocked={!!(showGuide || guideEditing || restartPrompt || decision || diagOpen || editor !== null || addingProvider)}
        details={()=>{ requestSettings('about');setPage('settings'); }} skip={()=>void skipUpdate()} />
      {restartPrompt && client && !decision && !showGuide && !guideEditing && (
        <RestartPrompt client={client} manual={manualRestart} reasons={restartReasons} warning={restartWarning}
          later={() => showRestartPrompt(false)} complete={message => {
            showRestartPrompt(false);
            setRestartReasons([]);
            setRestartWarning('');
            if (message) notify(message);
          }} />
      )}
      <BridgePrompt
        review={review}
        decision={decision}
        setDecision={setDecision}
        takeover={takeover}
        drift={drift}
        routes={routes}
        preview={preview}
        prior={prior}
        confirmMode={confirmMode}
        openBackups={openBackups}
        setPage={setPage}
      />
      {diagOpen && client && (
        <DiagnosticsModal
          records={records}
          onClose={() => setDiagOpen(false)}
          onRun={(deep) => client.runDiagnostics(deep)}
          onAction={handleDiagnosticAction}
        />
      )}
      <GlobalTooltip />
      {!failure && !restartPrompt && !decision && !diagOpen && toastEl}
    </I18nContext.Provider>
  );
}
