import { RestoreDirect, RestoreDirectEntry } from './components/RestoreDirect';
import { UpdateDialogs } from './components/UpdateDialogs';
import type { DispatchFilter, DispatchKind, UpdateState } from './api/client';
import { useSoftwareUpdate } from './useSoftwareUpdate';
import { NoticeBar } from './components/NoticeBar';
import { addRestartReason, continuationReason, requestNotice, type RestartReason } from './feedback';
import { failureHint, nextFailure } from './feedback';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { gatewayLabel, gatewayHost } from './gateway-state';
import { WifiOff, X } from 'lucide-react';
import { Workspace, RouteHeader, Prompt, type Page } from './components/Workspace';
import {
  MirageAdminClient,
  type CapabilitySidecarsState,
  type Connection,
  type DiagnosticAction,
  type ModelCapabilityRecord,
  type OpenCircuit,
  type StickyKeyAlert,
  type Routes,
  type Upstream,
  type RecordEntry,
  type Takeover,
} from './api/client';
import RoutingMatrix from './components/RoutingMatrix';
const CapabilitiesDeck = lazy(() => import('./components/CapabilitiesDeck'));
const UpstreamsVault = lazy(() => import('./components/UpstreamsVault'));
import { ConfigImportDialog, type ImportOptions, type PendingImport } from './components/ConfigImportDialog';
const LiveInspector = lazy(() => import('./components/LiveInspector'));
const EcosystemDeck = lazy(() => import('./components/EcosystemDeck'));
const DispatchHome = lazy(() => import('./components/DispatchHome'));
const TaskCenter = lazy(() => import('./components/TaskCenter'));
const DispatchTools = lazy(() => import('./components/DispatchTools'));
const DispatchDeck = lazy(() => import('./components/DispatchDeck'));
const ConfigLibrary=lazy(()=>import('./components/ConfigLibrary').then(module=>({default:module.ConfigLibrary})));
const SettingsDeck = lazy(() => import('./components/SettingsDeck'));
import DiagnosticsModal from './components/DiagnosticsModal';
import GlobalTooltip from './components/GlobalTooltip';
import WelcomeModal, { type OnboardingMode } from './components/WelcomeModal';
import TrayPopover from './components/TrayPopover';
import { I18nContext, fill, getDict, loadLang, saveLang, type Lang } from './i18n';
const initialRoutes: Routes = { version: 1, defaultSlotId: '', slots: [] };
const antigravityModelSignature = (r: Routes) =>
  JSON.stringify({
    d: r.defaultSlotId,
    s: r.slots.map((x) => ({
      id: x.slotId,
      n: x.displayName,
      img: Boolean(x.supportsImages),
      th: Boolean(x.supportsThinking),
      tl: x.thinkingLevel || '',
      mt: x.maxTokens || 0,
      mo: x.maxOutputTokens || 0,
      ev: (x.effortVariants || []).map((v) => v.effort).sort(),
    })),
  });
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
  const [page, setPage] = useState<Page>(window.mirageDesktop?.agents ? 'ecosystem' : 'routing');
  const draftMemory = useRef<Partial<Record<DispatchKind, string>>>({});
  const [editorDraft, setEditorDraft] = useState<{ kind: DispatchKind; text?: string }>();
  const [queueTarget, setQueueTarget] = useState<{ id?: string; filter: DispatchFilter }>();
  const compose = (kind: DispatchKind = 'prompt', text?: string) => {
    setEditorDraft({kind, text:text ?? ''});
    setPage('dispatch');
  };
  const showQueue = (id?: string, filter: DispatchFilter = 'all') => {
    setQueueTarget({id, filter});
    setPage('queue');
  };
  useEffect(() => {
    // Never retain a copied task's text outside the editor after leaving it.
    if (page !== 'dispatch') setEditorDraft(undefined);
    if (page !== 'queue') setQueueTarget(undefined);
  }, [page]);
  const [routes, setRoutes] = useState<Routes>(initialRoutes);
  const [upstreams, setUpstreams] = useState<Upstream[]>([]);
  const [records, setRecords] = useState<RecordEntry[]>([]);
  const [capabilities, setCapabilities] = useState<ModelCapabilityRecord[]>([]);
  const [sidecars, setSidecars] = useState<CapabilitySidecarsState | null>(null);
  const [takeover, setTakeover] = useState<Takeover | null>(null);
  const [preview, setPreview] = useState<{
    before: unknown;
    after: unknown;
  } | null>(null);
  const [status, setStatus] = useState<{
    host: string;
    port: number;
    openCircuits?: OpenCircuit[];
    keyAlerts?: StickyKeyAlert[];
  } | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [toast, setToast] = useState('');
  const toastPage = useRef<Page>(page);
  const [offline, setOffline] = useState(false);
  const [failure, setFailure] = useState('');
  const [availableUpdate, setAvailableUpdate] = useState<UpdateState | null>(null);
  const software = useSoftwareUpdate(availableUpdate);
  const [seenUpdate, setSeenUpdate] = useState('');
  const [skippedUpdate, setSkippedUpdate] = useState<string>('');
  const [requestFailure, setRequestFailure] = useState<RecordEntry | null>(null);
  const [imageRequest, openImage] = useState(0);
  const toastTimer = useRef<number | undefined>(undefined);
  const [inspectId, setInspectId] = useState('');
  const [selectedSlot, setSelectedSlot] = useState('');
  const inspectRequest = (r: RecordEntry) => {
    setSelectedSlot(r.slotId);
    setInspectId(r.id);
    setPage('inspector');
  };
  const [thoughtAlert, setThoughtAlert] = useState<{
    detail: string;
    taskId?: string;
    id: string;
    model: string;
  } | null>(null);
  const [lowBalance,setLowBalance]=useState('');
  const mutedBalance=useRef('');
  const showBalances=()=>{
    setPage('inspector');
    requestAnimationFrame(()=>{
      const usage=document.querySelector<HTMLDetailsElement>('.usage-budget');
      if(!usage)return;
      usage.open=true;
      window.dispatchEvent(new Event('mirage-open-balances'));
    });
  };
  const [imageAlert, setImageAlert] = useState<string | null>(null);
  const [restartReasons, setRestartReasons] = useState<RestartReason[]>([]);
  const [restartFailed, setRestartFailed] = useState(false);
  const [restartDismissed, setRestartDismissed] = useState(false);
  const [restartPrompt, showRestartPrompt] = useState(false);
  const [restartingAgy, setRestartingAgy] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [onboardMode, setOnboardMode] = useState<OnboardingMode>(() =>
    localStorage.getItem('mirage-welcome-seen') === '1' ? 'hidden' : 'modal',
  );
  const [hasClient, setHasClient] = useState(false);
  const [initialHighlight, setInitialHighlight] = useState<string | null>();
  const resolveStartup = useCallback((version: string | null) => {
    setInitialHighlight(version);
    if (version) {
      // The desktop has an earlier version on disk, even if Web Storage was cleared.
      localStorage.setItem('mirage-welcome-seen', '1');
      setOnboardMode(current => current === 'modal' ? 'hidden' : current);
    }
  }, []);
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem('mirage-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  const [lang, setLang] = useState<Lang>(loadLang);
  const t = getDict(lang);
  const client = useMemo(() => (connection ? new MirageAdminClient(connection) : null), [connection]);
  const tray = query.get('mode') === 'tray' || connection?.mode === 'tray';
  const notify = useCallback(
    (s: string) => {
      window.clearTimeout(toastTimer.current);
      setFailure('');
      toastPage.current = page;
      setToast(s);
      toastTimer.current = window.setTimeout(() => setToast(''), 4000);
    },
    [page],
  );
  const warn = useCallback((message: string) => {
    setToast('');
    setFailure(message);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  useEffect(() => {
    const desktop = window.mirageDesktop;
    if (!desktop) return;
    void desktop
      .getUpdateState?.()
      .then((info) => {
        if (info) setAvailableUpdate(info);
      })
      .catch(() => {});
    void desktop
      .getPrefs?.()
      .then((p) => {
        if (p?.skippedUpdateVersion) setSkippedUpdate(p.skippedUpdateVersion);
      })
      .catch(() => {});
    return desktop.onUpdateAvailable?.((info) => setAvailableUpdate(info));
  }, []);
  const markRestartNeeded = useCallback((reason: RestartReason) => {
    setToast('');
    setFailure('');
    setRestartFailed(false);
    setRestartReasons((prev) => addRestartReason(prev, reason));
    setRestartDismissed(false);
  }, []);
  const restartAntigravity = useCallback(async () => {
    if (!client || restartingAgy) return;
    setFailure('');
    setRestartingAgy(true);
    setRestartFailed(false);
    setRestartDismissed(false);
    setToast('');
    try {
      const res = await client.restartAntigravity();
      if (res.restarted || res.simulated) {
        setFailure('');
        setRestartReasons([]);
        setRestartDismissed(false);
      }
      if (res.restarted || res.simulated)
        notify(
          res.simulated
            ? L('已模拟重启', 'Restart simulated')
            : L('Antigravity 已重启', 'Antigravity restarted'),
        );
      else setRestartFailed(true);
    } catch {
      setRestartFailed(true);
    } finally {
      setRestartingAgy(false);
    }
  }, [client, lang, notify, restartingAgy]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('mirage-theme', theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    saveLang(lang);
  }, [lang]);
  type BridgeChoice = 'apply' | 'restore' | 'official';
  const [review, setReview] = useState<{choice: BridgeChoice; snapshot: Takeover}>();
  const decision = review?.choice;
  // A refresh while a dialog is open must not silently approve a different file.
  const setDecision = (choice: BridgeChoice | null) => {
    const snapshot = choice === 'official' ? review?.snapshot ?? takeover : takeover;
    setReview(choice && snapshot ? {choice, snapshot} : undefined);
  };
  const openBackups = () => {
    setDecision(null);
    requestSettings('backups');
    setPage('settings');
  };
  const [addingProvider, setAddingProvider] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [manage, setManage] = useState(false);
  const [prior, setPrior] = useState('');
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
  const dismissGuide = () => {
    setOnboardMode('hidden');
    localStorage.setItem('mirage-welcome-seen', '1');
  };
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'mirage-lang') setLang(loadLang());
      if (event.key === 'mirage-theme' && event.newValue) setTheme(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    if (!tray) void window.mirageDesktop?.setLanguage?.(lang);
  }, [lang, tray]);
  useEffect(() => {
    setToast('');
  }, [lang]);
  useEffect(() => {
    if (!client||tray)return;
    let active=true;
    const low=()=>void client.balances().then(rows=>{
      if(!active)return;
      const low=rows.filter(r=>r.low);
      const info=low.slice(0,2).map(r=>r.name+' K'+(r.keyIndex+1)+' · '+r.remaining+' '+(r.unit??'')).join(' / ')+(low.length>2?' +'+(low.length-2):'');
      if(!info)mutedBalance.current='';
      setLowBalance(info!==mutedBalance.current?info:'');
    }).catch(()=>{});
    low();
    const timer=window.setInterval(low,60000);
    const onFocus = () => {
      low();
      void Promise.all([client.routes(),client.takeover(),client.preview().catch(()=>null)]).then(([routes,state,preview])=>{
        if(!active)return;
        setRoutes(routes);
        setTakeover(state);
        setPreview(preview);
      }).catch(()=>{});
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('mirage-balances',low);
    return () => {active=false;window.clearInterval(timer);window.removeEventListener('focus',onFocus);window.removeEventListener('mirage-balances',low)};
  }, [client,tray]);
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
      if (p === 'updates') {
        requestSettings('about');
        setPage('settings');
      }
      if (p === 'image') {
        openImage((n) => n + 1);
        setPage('capabilities');
        setImageAlert(null);
      }
      if (p === 'routes-updated') markRestartNeeded('routes');
      if (p === 'restart') showRestartPrompt(true);
      if (p === 'manage') {
        setPage('routing');
        setManage(true);
      }
      setOnboardMode('hidden');
      if (
        [
          'routing',
          'orchestrator',
          'capabilities',
          'upstreams',
          'inspector',
          'dispatch',
          'home',
          'queue',
          'dispatch-tools',
          'ecosystem',
          'settings',
        ].includes(p)
      )
        setPage(p as Page);
    });
    const u2 = d.onOpenDiagnostics?.(() => {
      setOnboardMode('hidden');
      setDiagOpen(true);
    });
    return () => {
      u1?.();
      u2?.();
    };
  }, []);
  const reconnecting = useRef(false);
  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const [s, r, u, h, t, p, c, sc] = await Promise.all([
        client.status(),
        client.routes(),
        client.upstreams(),
        client.inspector(),
        client.takeover(),
        client.preview().catch(() => null),
        client.capabilities().catch(() => ({ records: [] })),
        client.capabilitySidecars().catch(() => null),
      ]);
      setOffline(false);
      setStatus(s);
      setRoutes(r);
      setUpstreams(u.upstreams);
      setRecords([...h].reverse());
      setTakeover(t);
      setPreview(p);
      setCapabilities(c.records);
      setSidecars(sc);
    } catch (e) {
      setOffline(true);
    }
  }, [client]);
  useEffect(() => {
    void refresh();
    if (!client) return;
    if (!connection || !URL.canParse(connection.baseUrl)) {
      setOffline(true);
      return;
    }
    const stream = client.stream(
      (r) => {
        setStreaming(true);
        setRequestFailure((prev) => nextFailure(prev, r));
        setRecords((old) => [r, ...old.filter((x) => x.id !== r.id)].slice(0, 100));
        const kind = requestNotice(r);
        if (r.continuity) setThoughtAlert((prev) => (prev?.taskId === r.continuity?.id ? null : prev));
        if (kind === 'thought')
          setThoughtAlert({
            taskId: r.continuity?.id,
            id: r.id,
            model: r.targetModel || r.slotId,
            detail:
              r.continuity?.state ??
              r.sanitizations.find(
                (a) => a.rule === 'thinking_runaway_rescued' || a.rule === 'continuation_stopped',
              )?.detail ??
              '',
          });
        if (kind === 'image') setImageAlert(r.targetModel || r.slotId);
      },
      () => {
        reconnecting.current = true;
        setStreaming(false);
        setOffline(true);
      },
    );
    stream.onopen = () => {
      setStreaming(true);
      if (reconnecting.current) {
        reconnecting.current = false;
        void refresh();
      }
    };
    const unsubRefresh = window.mirageDesktop?.onRefreshState?.(() => {
      void refresh();
    });
    return () => {
      stream.close();
      unsubRefresh?.();
    };
  }, [client, refresh, connection]);
  const routesRef = useRef(routes);
  routesRef.current = routes;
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
  const selectPrimary = async (slot: Routes['slots'][number], upstreamId: string) => {
    if (!client) return;
    try {
      const saved = await client.switchPrimary(slot.slotId, upstreamId, slot.targets);
      const latest=await syncState();
      const restart = latest?.status === 'bridged' && antigravityModelSignature(routesRef.current) !== antigravityModelSignature(saved);
      setRoutes(saved);
      setFailure('');
      notify(latest?.status==='external_drift'?localSave:restart
        ? L('窗口已变更，请重启 Antigravity', 'Window changed. Restart Antigravity.')
        : L('主供应商已切换，下次请求生效', 'Provider changed for the next request'));
      void window.mirageDesktop?.routesChanged?.(restart);
    } catch (e) {
      await saveError(e);
    }
  };
  const saveRoutes = async (r: Routes) => {
    if (!client) return false;
    setSaving(true);
    try {
      const saved = await client.saveRoutes(r);
      const changed = antigravityModelSignature(routesRef.current) !== antigravityModelSignature(saved);
      setRoutes(saved);
      void window.mirageDesktop?.routesChanged?.();
      const latest=await syncState();
      if(latest?.status==='external_drift')notify(localSave);
      else if (changed && latest?.status === 'bridged') {
        markRestartNeeded('routes');
      } else notify(L('路由已保存，下次请求生效', 'Routes saved for the next request'));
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
      if (!updated) warn(L('供应商已保存，请刷新路由', 'Providers saved. Refresh routes.'));
      else if(latest?.status==='external_drift')notify(localSave);
      else if (latest?.status === 'bridged' && antigravityModelSignature(routesRef.current) !== antigravityModelSignature(updated)) {
        markRestartNeeded('routes');
      } else notify(L('供应商已保存', 'Providers saved'));
      void window.mirageDesktop?.routesChanged?.();
    } catch (e) {
      await saveError(e);
      return false;
    } finally {
      setSaving(false);
    }
    setFailure('');
    return true;
  };
  const restore = async (source: string, disableAuto = false) => {
    try {
      if (!client) return;
      const original = review?.snapshot ?? takeover;
      if (!original) return;
      const result = await client.restore(source, original.currentSha256 ?? 'missing');
      let prefsFailed = false;
      if (source === 'official' && disableAuto) {
        try {
          const prefs = await window.mirageDesktop?.setPrefs?.({autoTakeoverOnLaunch:false});
          prefsFailed = prefs?.autoTakeoverOnLaunch !== false;
        } catch { prefsFailed = true; }
      }
      setTakeover(result);
      setPreview(await client.preview().catch(() => null));

      void window.mirageDesktop?.routesChanged?.();
      markRestartNeeded('restore');
      if (prefsFailed) warn(L('已恢复直连，但启动时自动接管未关闭。请在「设置 → 通用」关闭。','Restored direct access. Turn off automatic bridging in Settings → General.'));
    } catch (e) {
      if (e instanceof Error && e.message === '409') {
        await refresh();
        warn(L('配置又有变化，未恢复。请重新核对。','The file changed again. Review it before restoring.'));
        return;
      }
      warn(
        fill(t.shell.toast.restoreFailed, {
          e: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  };
  const apply = async () => {
    try {
      if (!client) return;
      setTakeover(await client.apply((review?.snapshot ?? takeover)?.currentSha256 ?? 'missing'));
      setPreview(await client.preview().catch(() => null));
      void window.mirageDesktop?.routesChanged?.();
      markRestartNeeded('apply');
    } catch (e) {
      if(e instanceof Error&&e.message==='409'){
        await refresh();
        warn(L('外部配置再次变化，请核对后重试。','Configuration changed again. Review it and retry.'));
        return;
      }
      warn(
        fill(t.shell.toast.takeoverFailed, {
          e: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  };
  const bridged = takeover?.status === 'bridged';
  const drift = takeover?.status === 'external_drift';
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
  const importBundle = async (file: File) => {
    try {
      await previewImportBundle(JSON.parse(await file.text()));
    } catch (e) {
      warn(e instanceof SyntaxError
        ? L('文件不是有效的 JSON，请检查后重试', 'Invalid JSON. Check the file and retry.')
        : L('请检查配置版本、供应商和槽位引用。', 'Check the file version, providers and slot references.'));
    }
  };
  const confirmImport = async () => {
    if (!pendingImport || !client) return;
    const res = await client.importConfig(pendingImport.bundle);
    const latest=await syncState();
    const needsRestart = latest?.status === 'bridged' &&
      antigravityModelSignature(routesRef.current) !== antigravityModelSignature(res.routes);
    setUpstreams(res.upstreams);
    setRoutes(res.routes);
    setPendingImport(null);
    setFailure('');
    void window.mirageDesktop?.routesChanged?.();
    if (needsRestart) markRestartNeeded('routes');
    const pending = res.upstreams.filter(u => u.repair).length;
    if (pending) {
      setPage('upstreams');
      notify(L(`配置已导入，${pending} 个供应商待补齐或验证`, `Imported. ${pending} providers need credentials or verification.`));
    } else notify(latest?.status==='external_drift'?localSave:L('配置已导入', 'Configuration imported'));
    pendingImport.onApplied?.();
  };
  const requestBridge = async () => {
    if (!client || !takeover || switching || takeover.configInvalid) return;
    if (!bridged) {
      setDecision('apply');
      return;
    }
    setPrior('');
    setDecision('restore');
    try {
      const preview = await client.preview('previous');
      if ((preview.after as {configExists?:boolean}).configExists === false) {
        setPrior(L('原先没有文件，仅移除 Mirage 新建且未被改动的配置', 'No prior file. Remove only the unchanged file created by Mirage.'));
        return;
      }
      const g = (preview.after as { gateway?: { enabled?: boolean; url?: string } }).gateway;
      setPrior(
        g?.enabled
          ? g.url
            ? new URL(g.url).host
            : L('外部网关', 'External gateway')
          : L('官方直连', 'Official direct'),
      );
    } catch {
      setPrior('');
    }
  };
  const confirmMode = async (source?: string, disableAuto = false) => {
    setSwitching(true);
    setDecision(null);
    try {
      if (source) await restore(source, disableAuto);
      else await apply();
    } finally {
      setSwitching(false);
    }
  };
  const restartLabels: Record<RestartReason, string> = {
    routes: L('模型列表', 'Model list'),
    apply: L('接管配置', 'Bridge configuration'),
    restore: L('已恢复的配置', 'Restored configuration'),
    mcp: L('生图服务', 'Image MCP'),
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
  useEffect(() => {
    if (manage && takeover && client) {
      setManage(false);
      void requestBridge();
    }
  }, [manage, takeover, client]);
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
          records={records}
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
  const showGuide = onboardMode === 'modal' && initialHighlight === null && !!status && !takeover?.configInvalid;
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
  const hasPendingUpdate = Boolean(
    availableUpdate?.available &&
    availableUpdate.latest &&
    availableUpdate.latest !== skippedUpdate &&
    !availableUpdate.skipped && (availableUpdate.queued || (availableUpdate.remind !== false &&
      (!availableUpdate.transfer || availableUpdate.transfer === 'failed'))),
  );
  async function skipUpdate() {
    if (!availableUpdate?.latest || !window.mirageDesktop?.setPrefs) return;
    const ver = availableUpdate.latest;
    try {
      await window.mirageDesktop.setPrefs({ skippedUpdateVersion: ver });
      setSkippedUpdate(ver);
    } catch {
      warn(L('无法保存更新偏好，请重试。', 'Could not save update preferences. Please retry.'));
    }
  }
  return (
    <I18nContext.Provider value={lang}>
      <Workspace
        desktop={!!desk}
        bridge={routePage && takeover && client && status ? { state: takeover, toggle: requestBridge, busy: switching || saving || offline, routes } : undefined}
        page={page}
        setPage={(p) => {
          setEditor(null);
          setToast('');
          setPage(p);
          if (onboardMode === 'modal') setOnboardMode('minimized');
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
            <NoticeBar>
              {failure && toastEl}
              {takeover?.configInvalid && (
                <div key="config" className="notice-content" role="alert">
                  <span>
                    {lang === 'zh'
                      ? '无法解析配置文件。请检查 JSON 或恢复已知可用的备份。'
                      : 'Invalid JSON. Repair the file or restore a backup.'}
                  </span>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      requestSettings('backups');
                      setPage('settings');
                    }}
                  >
                    {lang === 'zh' ? '查看备份' : 'View backups'}
                  </button>{' '}
                  <button type="button" className="secondary-button" onClick={() => void refresh()}>
                    {lang === 'zh' ? '重新检查' : 'Check again'}
                  </button>
                </div>
              )}
              {offline && (
                <div key="offline" className="notice-content offline" role="alert">
                  <span>
                    {L(
                      '网关连接异常，当前数据可能已过期。请检查服务或管理凭据。',
                      'Gateway connection interrupted. Data may be stale. Check the service and admin credentials.',
                    )}
                  </span>
                  <button className="secondary-button" onClick={() => void refresh()}>
                    {L('重新连接', 'Reconnect')}
                  </button>
                </div>
              )}
              {takeover?.modelsOutOfSync && <div key="unsynced" className="notice-content">
                <span>{L('Antigravity 中的槽位与 Mirage 不一致。','The Antigravity slot list differs from Mirage.')}</span>
                <button className="secondary-button" onClick={()=>setDecision('apply')}>{L('核对并同步…','Review & sync…')}</button>
              </div>}
              {lowBalance && <div key="balance" className="notice-content">
                <span>{L('额度偏低 · ','Low balance · ')}{lowBalance}</span>
                <button className="secondary-button" onClick={showBalances}>{L('查看余额','View balance')}</button>
                <button className="icon-button" aria-label={t.modal.close} onClick={()=>{mutedBalance.current=lowBalance;setLowBalance('')}}><X size={14}/></button>
              </div>}
              {requestFailure && (
                <div key="request" className="notice-content request-problem" role="alert">
                  <span>
                    <strong>
                      {requestFailure.upstreamName || requestFailure.slotId} · HTTP{' '}
                      {requestFailure.statusCode}
                    </strong>{' '}
                    · {failureHint(requestFailure.statusCode, lang)}
                  </span>
                  <button
                    className="secondary-button inspect-failure"
                    onClick={() => {
                      inspectRequest(requestFailure);
                      setRequestFailure(null);
                    }}
                  >
                    {L('查看请求', 'Inspect request')}
                  </button>
                  <button className="secondary-button" onClick={() => setPage('upstreams')}>
                    {L('供应商', 'Providers')}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={t.modal.close}
                    onClick={() => setRequestFailure(null)}
                  >
                    <X size={15} />
                  </button>
                </div>
              )}
              {thoughtAlert && (
                <div key="thought" className="notice-content" role="status">
                  <span>
                    <strong>
                      {lang === 'zh'
                        ? `思考守护介入 · ${thoughtAlert.model}`
                        : `Thought Guard · ${thoughtAlert.model}`}
                    </strong>{' '}
                    — {continuationReason(thoughtAlert.detail, lang)}
                    {lang === 'zh'
                      ? '，请查看请求记录并核对未完成项。'
                      : '. Check Requests for unfinished work.'}
                  </span>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => {
                      setInspectId(thoughtAlert.id);
                      setPage('inspector');
                      setThoughtAlert(null);
                    }}
                  >
                    {lang === 'zh' ? '查看诊断' : 'Inspect'}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t.modal.close}
                    onClick={() => setThoughtAlert(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
              {imageAlert && (
                <div key="image" className="notice-content" role="status">
                  <span>
                    <strong>
                      {lang === 'zh'
                        ? `生图未启用 · ${imageAlert}`
                        : `Image generation unavailable · ${imageAlert}`}
                    </strong>{' '}
                    —{' '}
                    {lang === 'zh'
                      ? '请在扩展能力中选择生图模型。'
                      : 'Choose an image model in Capabilities.'}
                  </span>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => {
                      openImage((n) => n + 1);
                      setPage('capabilities');
                      setImageAlert(null);
                    }}
                  >
                    {lang === 'zh' ? '去配置生图' : 'Configure'}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t.modal.close}
                    onClick={() => setImageAlert(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
              {client &&
                status &&
                !restartDismissed &&
                (restartReasons.length > 0 || restartFailed || restartingAgy) && (
                  <div
                    key="restart"
                    data-kind="restart"
                    className="notice-content"
                    role={restartFailed ? 'alert' : 'status'}
                  >
                    <span>
                      <strong>
                        {restartFailed
                          ? L(
                              '重启未完成，请重试或手动重启 Antigravity',
                              'Restart failed. Retry or restart Antigravity manually',
                            )
                          : restartingAgy
                            ? L('正在重启 Antigravity…', 'Restarting Antigravity…')
                            : manualRestart
                              ? L(
                                  '请手动重启 Antigravity 以应用更改',
                                  'Restart Antigravity manually to apply changes',
                                )
                              : L('重启 Antigravity 以应用更改', 'Restart Antigravity to apply changes')}
                      </strong>
                      {restartReasons.length > 0 && (
                        <small>{restartReasons.map((r) => restartLabels[r]).join(' · ')}</small>
                      )}
                    </span>
                    {!manualRestart && !restartingAgy && (
                      <button
                        className="secondary-button restart-now"
                        onClick={() => showRestartPrompt(true)}
                      >
                        {restartFailed ? L('重试', 'Retry') : L('立即重启', 'Restart now')}
                      </button>
                    )}
                    {!restartingAgy && (
                      <button
                        className="text-button restart-later"
                        onClick={() => {
                          setRestartDismissed(true);
                          setRestartFailed(false);
                        }}
                      >
                        {restartReasons.length ? L('稍后', 'Later') : t.modal.close}
                      </button>
                    )}
                  </div>
                )}
              {hasPendingUpdate &&
                availableUpdate &&
                (availableUpdate.queued || (!availableUpdate.ready && availableUpdate.latest !== seenUpdate)) &&
                page !== 'settings' &&
                !software.busyUpdate && (
                  <div key="app-update" data-kind="update" className="notice-content" role="status">
                    <span>
                      {availableUpdate.queued ? L('已预约在请求结束后更新', 'Update queued until idle') : lang === 'zh'
                        ? `发现 Mirage 新版本 v${availableUpdate.latest}`
                        : `Mirage v${availableUpdate.latest} is available`}
                    </span>
                    <button
                      type="button"
                      className="primary-button"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => {
                        setSeenUpdate(availableUpdate.latest);
                        requestSettings('about');
                        setPage('settings');
                      }}
                    >
                      {availableUpdate.queued ? L('管理', 'Manage') : L('前往更新', 'Update')}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => availableUpdate.queued ? void software.cancelUpdate() : void skipUpdate()}
                    >
                      {availableUpdate.queued ? L('取消等待','Cancel') : L('忽略此版本','Skip')}
                    </button>
                    {!availableUpdate.queued && <button
                      className="icon-button"
                      aria-label={L('本次关闭', 'Dismiss for this session')}
                      onClick={() => setSeenUpdate(availableUpdate.latest)}
                    >
                      <X size={14} />
                    </button>}
                  </div>
                )}
            </NoticeBar>
          )
        }
        notice={
          <>
            {saving && <small>{L('保存中…', 'Saving…')}</small>}
            {!restartPrompt && !decision && !diagOpen && restartDismissed && restartReasons.length > 0 && (
              <button className="pending" onClick={() => setRestartDismissed(false)}>
                {L('待重启', 'Restart pending')}
              </button>
            )}
          </>
        }
      >
        {(page === 'dispatch' || page === 'home' || page === 'queue' || page === 'dispatch-tools') && (
          <Suspense key={page} fallback={<p role="status">{L('正在载入…', 'Loading…')}</p>}>
            <div className="main-view-stage">
              {desk && page === 'home' ? (
                <DispatchHome api={desk} client={client} online={!!status && !offline} lastRequest={records[0]?.id}
                  compose={compose} navigate={setPage} showQueue={showQueue} />
              ) : desk && page === 'dispatch-tools' ? (
                <DispatchTools api={desk} navigate={setPage} />
              ) : desk && page === 'queue' ? (
                <TaskCenter api={desk} filter={queueTarget?.filter ?? 'all'} taskId={queueTarget?.id}
                  compose={compose} showStats={() => setPage('inspector')} />
              ) : (
                <DispatchDeck api={desk} configure={configureModels} hasProviders={upstreams.length > 0} showStats={() => setPage('inspector')} showQueue={showQueue}
                  initialKind={editorDraft?.kind} initialText={editorDraft?.text} draftMemory={draftMemory} />
              )}
            </div>
          </Suspense>
        )}
        {page !== 'dispatch' && page !== 'home' && page !== 'queue' && page !== 'dispatch-tools' && (
          <>
            {(!client || (!status && offline)) && connectionBar(t.shell.connectTitle, t.shell.connectHint)}
            {client && status && (
              <Suspense key={page} fallback={<p role="status">{L('正在载入…','Loading…')}</p>}>
              <div className="main-view-stage" key={page}>
                {routePage && (
                  <RouteHeader
                    state={takeover}
                    hasProviders={upstreams.length > 0}
                    routes={routes}
                    openBackups={() => { requestSettings('backups'); setPage('settings'); }}
                    groups={page === 'orchestrator'}
                    change={(g) => {
                      setEditor(null);
                      setPage(g ? 'orchestrator' : 'routing');
                    }}
                    create={newItem}
                  />
                )}
                {routePage ? (
                  <RoutingMatrix
                    inspect={inspectRequest}
                    selectedSlot={selectedSlot}
                    selectSlot={setSelectedSlot}
                    records={records}
                    choose={selectPrimary}
                    editor={editor}
                    clearEditor={() => setEditor(null)}
                    groups={page === 'orchestrator'}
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
                            '路由已保存，能力档案更新失败，请重新测试。',
                            'Route saved, but capability profile update failed. Retest the model.',
                          ),
                        );
                      }
                    }}
                    save={saveRoutes}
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
                      if (result.upstreams) setUpstreams(result.upstreams);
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
                    agents={window.mirageDesktop?.agents} onConnected={setHasClient}
                    bridge={takeover ? {
                      state: takeover, toggle: requestBridge, busy: switching || saving || offline, refresh,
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
                    onImportBundle={importBundle}
                    onOpenWelcome={() => setOnboardMode('floating')}
                    connectionBar={connectionBar(t.v23.overrideTitle, t.v23.overrideDesc)}
                  />
                ) : null}
              </div>
              </Suspense>
            )}
          </>
        )}
      </Workspace>
      {client && status && !takeover?.configInvalid && (onboardMode !== 'modal' || showGuide) && (
          <WelcomeModal
            setLang={setLang}
            mode={onboardMode}
            newSetup={initialHighlight === null}
            onModeChange={mode => {
              if (mode === 'minimized') localStorage.setItem('mirage-welcome-seen', '1');
              setOnboardMode(mode);
            }}
            onDismissForever={dismissGuide}
            onNavigate={setPage}
            progress={{
              hasUpstreams: upstreams.length > 0,
              hasSlots: routes.slots.length > 0,
              hasClient: hasClient || bridged,
            }}
          />
        )}
      {pendingImport && (
        <ConfigImportDialog preview={pendingImport.preview} close={() => setPendingImport(null)} apply={confirmImport} />
      )}
      <UpdateDialogs software={software} onInitialHighlight={resolveStartup} blocked={!!(showGuide || restartPrompt || decision || diagOpen || editor !== null || addingProvider)}
        details={()=>{ requestSettings('about');setPage('settings'); }} skip={()=>void skipUpdate()} />
      {restartPrompt && (
        <Prompt
          title={L('重启 Antigravity？', 'Restart Antigravity?')}
          close={() => showRestartPrompt(false)}
        >
          <p>
            {L(
              '请先保存工作。重启可能中断正在运行的任务。',
              'Save your work first. Restarting may interrupt active tasks.',
            )}
          </p>
          <button className="secondary-button" onClick={() => showRestartPrompt(false)}>
            {t.modal.cancel}
          </button>
          <button
            className="primary-button confirm-restart"
            disabled={!client || restartingAgy}
            onClick={() => {
              showRestartPrompt(false);
              void restartAntigravity();
            }}
          >
            {L('确认重启', 'Restart')}
          </button>
        </Prompt>
      )}
      {review?.choice === 'official' ? (
        <RestoreDirect snapshot={review.snapshot} cancel={() => setDecision(null)} backups={openBackups}
          confirm={disable => void confirmMode('official', disable)}/>
      ) : decision && (
        <Prompt
          title={
            decision === 'restore'
              ? L('恢复哪份配置？', 'Choose a configuration')
              : drift ? L('核对 Antigravity 配置', 'Review Antigravity changes') : L('接管 Antigravity', 'Enable the Antigravity bridge')
          }
          close={() => setDecision(null)}
        >
          {decision === 'restore' ? (
            <>
              <p>
                {L(
                  '写入前会自动备份。请确认恢复后请求发往哪里，重启客户端后生效。',
                  'A backup will be made before saving. Verify the destination, then restart the client.',
                )}
              </p>
              <button
                className="secondary-button previous"
                disabled={!prior}
                onClick={() => void confirmMode('previous')}
              >
                {L('接管前配置', 'Previous configuration')} · {prior || L('暂不可用', 'Unavailable')}
              </button>
              <RestoreDirectEntry open={() => setDecision('official')}/>
              <button
                className="text-button"
                onClick={openBackups}
              >
                {L('查看设置与历史备份', 'Settings and backups')}
              </button>
            </>
          ) : (
            <>
              {drift ? <div className="bridge-comparison" data-bridge="comparison">
                {takeover.gatewayEnabled && takeover.currentGatewayUrl === takeover.bridgeUrl && takeover.currentWireProtocol === 'genai' ? <>
                  <p>{L('当前仍指向 Mirage，配置与上次接管时不同。','Antigravity still points to Mirage. Its configuration has changed since setup.')}</p>
                  <div><span>{L('当前网关','Current gateway')}</span><code>{gatewayHost(takeover)}</code></div>
                </> : <>
                  <p>{L('配置与上次接管时不同，请核对请求去向。','The configuration has changed. Check where requests will go.')}</p>
                  <div><span>{L('当前网关','Current gateway')}</span><code>{gatewayHost(takeover) || (takeover.gatewayEnabled ? L('地址未知','Unknown address') : L('官方直连','Direct'))}</code></div>
                  <div><span>{L('接管后','After connecting')}</span><code>{takeover.bridgeUrl}</code></div>
                </>}
              </div> : <p>{gatewayLabel(takeover, lang)} {gatewayHost(takeover)} → {takeover?.bridgeUrl}</p>}
              {routes.slots.length > 0 && <p>
                {L(
                  drift ? '重新接管会先备份，再写入 Mirage 的网关和模型。重启 Antigravity 后生效。' : '先备份当前配置，再写入本机网关和模型列表。重启 Antigravity 后生效。',
                  'Back up the current configuration and write the local gateway and model list. Restart Antigravity to apply.',
                )}
              </p>}
              {(drift || takeover?.modelsOutOfSync) && !!routes.slots.length &&
                <details className="bridge-models">
                  <summary>{L('核对模型列表','Compare model lists')}</summary>
                  <p>{L('当前模型','Current models')} · {((preview?.before as {models?:{modelIds?:string[]}})?.models?.modelIds||[]).join(' · ')||'—'}<br/>{L('将写入','Proposed')} · {routes.slots.map(s=>s.displayName).join(' · ')||'—'}</p>
                </details>}
              {drift && !takeover.configInvalid && <RestoreDirectEntry open={() => setDecision('official')}/>}
              <div className="bridge-choices">
              {(drift || takeover?.modelsOutOfSync) && <button className="secondary-button" data-bridge="keep"
                onClick={()=>setDecision(null)}>{L('保留现状','Keep current')}</button>}
              {routes.slots.length ? (
                <button className="primary-button apply-bridge" onClick={() => void confirmMode()}>
                  {drift ? L('重新接管','Reconnect') : L('备份并写入', 'Back up and apply')}
                </button>
              ) : (
                <button
                  className="primary-button"
                  onClick={() => {
                    setDecision(null);
                    setPage('routing');
                  }}
                >
                  {L('配置路由', 'Set up routes')}
                </button>
              )}
              </div>
            </>
          )}
        </Prompt>
      )}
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
