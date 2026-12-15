import { RestartPrompt } from './components/RestartPrompt';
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
const DispatchHub = lazy(() => import('./components/DispatchHub'));
const DispatchPoolView = lazy(() => import('./components/DispatchPoolView'));
const DispatchLogsView = lazy(() => import('./components/DispatchLogsView'));
const DispatchDeck = lazy(() => import('./components/DispatchDeck'));
const ConfigLibrary=lazy(()=>import('./components/ConfigLibrary').then(module=>({default:module.ConfigLibrary})));
const SettingsDeck = lazy(() => import('./components/SettingsDeck'));
import DiagnosticsModal from './components/DiagnosticsModal';
import GlobalTooltip from './components/GlobalTooltip';
import WelcomeModal from './components/WelcomeModal';
import { afterGuideForm, initialGuide, saveGuide, modelProgress, type GuideAction, type GuideMode, type GuidePath } from './onboarding';
import TrayPopover from './components/TrayPopover';
import { I18nContext, fill, getDict, loadLang, saveLang, type Lang } from './i18n';
const initialRoutes: Routes = { version: 1, defaultSlotId: '', slots: [] };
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
  const [page, setPage] = useState<Page>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('mirage-start-page') : null;
    if (saved === 'home' && desk) return 'home';
    if (saved === 'ecosystem' && window.mirageDesktop?.agents) return 'ecosystem';
    return window.mirageDesktop?.agents ? 'ecosystem' : desk ? 'home' : 'routing';
  });
  const [dispatchOpen, showDispatch] = useState(false);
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
  const [sortingSlots, setSortingSlots] = useState(false);
  const [restartRequested, showRestartPrompt] = useState(false);
  const restartPrompt = restartRequested && !(sortingSlots && restartReasons.at(-1) === 'routes');
  const [restartWarning, setRestartWarning] = useState('');
  const [diagOpen, setDiagOpen] = useState(false);
  const [guide, setGuide] = useState(() => initialGuide(localStorage));
  const goGuide = useCallback((path: GuidePath, mode: GuideMode) => {
    saveGuide(localStorage, mode === 'hidden' ? null : path);
    setGuide({path, mode, fresh:false});
  }, []);
  const pauseGuide = useCallback(() => {
    setGuide(previous => previous.mode === 'hidden' ? previous : {...previous, mode:'minimized', fresh:false});
  }, []);
  const [initialHighlight, setInitialHighlight] = useState<string | null>();
  const resolveStartup = useCallback((version: string | null) => {
    setInitialHighlight(version);
    if (version) {
      // The desktop has an earlier version on disk, even if Web Storage was cleared.
      localStorage.setItem('mirage-welcome-seen', '1');
      setGuide(current => current.fresh ? {...current, mode:'hidden', fresh:false} : current);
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
  useEffect(() => {
    if (!tray && guide.mode === 'minimized') saveGuide(localStorage, guide.path);
  }, [guide.mode, guide.path, tray]);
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
        if (p?.startPage === 'home' && desk) {
          localStorage.setItem('mirage-start-page', 'home');
          setPage((cur) => (cur === 'ecosystem' || cur === 'home' ? 'home' : cur));
        } else if (p?.startPage === 'ecosystem' && desktop.agents) {
          localStorage.setItem('mirage-start-page', 'ecosystem');
          setPage((cur) => (cur === 'ecosystem' || cur === 'home' ? 'ecosystem' : cur));
        }
      })
      .catch(() => {});
    return desktop.onUpdateAvailable?.((info) => setAvailableUpdate(info));
  }, []);
  const markRestartNeeded = useCallback((reason: RestartReason, warning = '') => {
    setToast('');
    setFailure('');
    setRestartWarning(warning);
    setRestartReasons(prev => addRestartReason(prev, reason));
    showRestartPrompt(true);
  }, []);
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
  const [addingProvider, setAddingProvider] = useState<boolean | 'import' | {id:string}>(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [manage, setManage] = useState(false);
  const [prior, setPrior] = useState('');
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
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
  const reconnecting = useRef(false);
  const refreshEpoch = useRef(0);
  const refresh = useCallback(async () => {
    const epoch = ++refreshEpoch.current;
    if (!client) return;
    try {
      // A retained tray needs only the gateway and active routing data. Do not
      // let a slower diagnostics request prevent refreshing its controls.
      if (tray) {
        const [status, routes, upstreams, takeover] = await Promise.all([
          client.status(), client.routes(), client.upstreams(), client.takeover(),
        ]);
        if (epoch !== refreshEpoch.current) return;
        setOffline(false);
        setStatus(status);
        setRoutes(routes);
        setUpstreams(upstreams.upstreams);
        setTakeover(takeover);
        return;
      }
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
      if (epoch !== refreshEpoch.current) return;
      setOffline(false);
      setStatus(s);
      setRoutes(r);
      setUpstreams(u.upstreams);
      setRecords([...h].reverse());
      setTakeover(t);
      setPreview(p);
      setCapabilities(c.records);
      setSidecars(sc);
    } catch {
      if (epoch === refreshEpoch.current) setOffline(true);
    }
  }, [client, tray]);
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
      ++refreshEpoch.current;
      stream.close();
      unsubRefresh?.();
    };
  }, [client, refresh, connection]);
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
  const restore = async (source: string, disableAuto = false) => {
    try {
      if (!client) return;
      const original = review?.snapshot ?? takeover;
      if (!original) return;
      const result = await client.restore(source, original.currentSha256 ?? 'missing');
      let prefsFailed = false;
      if (source === 'official' ? disableAuto : !['previous', 'preserve'].includes(source) && result.status !== 'bridged') {
        try {
          const prefs = await window.mirageDesktop?.setPrefs?.({autoTakeoverOnLaunch:false});
          prefsFailed = prefs?.autoTakeoverOnLaunch !== false;
        } catch { prefsFailed = true; }
      }
      setTakeover(result);
      setPreview(await client.preview().catch(() => null));

      void window.mirageDesktop?.routesChanged?.();
      const warning = prefsFailed ? L('启动时自动接管未关闭，请在「设置 → 通用」关闭。','Turn off automatic bridging in Settings → General.') : '';
      if (client.changedAntigravity(result)) markRestartNeeded(source === 'official' ? 'direct' : 'restore', warning);
      else if (warning) warn(warning);
      else notify(L('配置已是最新', 'Settings are already up to date'));
    } catch (e) {
      if (e instanceof Error && e.message === '423') {
        warn(L('Antigravity 正在请求模型，请等当前请求结束后再试。','Wait for the active Antigravity request to finish, then try again.'));
        return;
      }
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
      const result = await client.apply((review?.snapshot ?? takeover)?.currentSha256 ?? 'missing');
      setTakeover(result);
      setPreview(await client.preview().catch(() => null));
      void window.mirageDesktop?.routesChanged?.();
      if (client.changedAntigravity(result)) markRestartNeeded('apply');
      else notify(L('配置已是最新', 'Settings are already up to date'));
    } catch (e) {
      if (e instanceof Error && e.message === '423') {
        warn(L('Antigravity 正在请求模型，请等当前请求结束后再试。','Wait for the active Antigravity request to finish, then try again.'));
        return;
      }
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
  // Re-evaluate against the current gateway snapshot, including after a reload.
  const progress = useMemo(() => modelProgress(upstreams, routes, guide.path === 'dispatch-models', selectedSlot),
    [upstreams, routes, guide.path, selectedSlot]);
  const startModels = useCallback((path: 'models' | 'dispatch-models', addAnother = false) => {
    const next = modelProgress(upstreams, routes, path === 'dispatch-models', selectedSlot);
    if (next.step === 'ready' && !addAnother) {
      goGuide(path, 'ready');
    } else if (next.step === 'slot' || next.step === 'ready') {
      goGuide(path, 'slot');
      setPage('routing');
      setEditor('');
    } else {
      const repair = next.provider;
      setPage('upstreams');
      // A complete but inactive import needs explicit verification on its row.
      goGuide(path, repair?.repair?.length === 0 ? 'minimized' : 'provider');
      setAddingProvider(repair ? {id:repair.id} : true);
    }
  }, [upstreams, routes, selectedSlot, goGuide]);
  const guideFormClosed = (saved: boolean) => {
    setGuide(previous => afterGuideForm(previous,saved));
  };
  useEffect(() => {
    if (guide.mode !== 'advance') return;
    const path = guide.path === 'dispatch-models' ? 'dispatch-models' : 'models';
    if (progress.step === 'slot' || progress.step === 'ready' || progress.provider?.repair?.length === 0) startModels(path);
    else goGuide(path,'minimized');
  }, [guide, progress, startModels, goGuide]);
  useEffect(() => {
    if (!desk || tray) return;
    const setup = () => startModels('dispatch-models',true);
    const connected = () => {
      if (guide.path === 'dispatch' || guide.path === 'dispatch-models' ||
          (guide.path === 'welcome' && guide.mode === 'minimized')) goGuide('welcome','hidden');
    };
    window.addEventListener('mirage-setup-model', setup);
    window.addEventListener('mirage-agent-connected', connected);
    return () => {
      window.removeEventListener('mirage-setup-model', setup);
      window.removeEventListener('mirage-agent-connected', connected);
    };
  }, [desk, tray, guide.path, guide.mode, startModels, goGuide]);
  const guideAction = (action: GuideAction) => {
    if (action === 'resume') {
      if (guide.path === 'dispatch-models') return startModels('dispatch-models');
      action = guide.path === 'welcome' ? 'back' : guide.path;
    }
    if (action === 'back') return goGuide('welcome','modal');
    if (action === 'later') return goGuide(guide.path, 'minimized');
    if (action === 'dispatch' || action === 'return-dispatch') {
      localStorage.setItem('mirage-start-page', 'home');
      void window.mirageDesktop?.setPrefs?.({ startPage: 'home' }).catch(() => {});
      goGuide('welcome', 'hidden');
      setPage('home');
      return;
    }
    if (action === 'import') {
      goGuide('import','import');
      setPage('upstreams');
      setAddingProvider('import');
      return;
    }
    if (action === 'models') {
      localStorage.setItem('mirage-start-page', 'ecosystem');
      void window.mirageDesktop?.setPrefs?.({ startPage: 'ecosystem' }).catch(() => {});
      return startModels('models');
    }
    if (action === 'test' && progress.slot) {
      // Only open the route's normal confirmation, never issue a probe here.
      goGuide(guide.path, 'minimized');
      setPage('routing');
      setSelectedSlot(progress.slot.slotId);
      setEditor(progress.slot.slotId);
      return;
    }
    if (action === 'clients') setPage('ecosystem');
    if (action === 'api') setPage('client-manual');
    if (action === 'finish') setPage('routing');
    goGuide('welcome','hidden');
  };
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
      {review?.choice === 'official' ? (
        <RestoreDirect snapshot={review.snapshot} cancel={() => setDecision(null)} backups={openBackups}
          confirm={disable => void confirmMode('official', disable)}/>
      ) : decision && (
        <Prompt
          title={
            decision === 'restore'
              ? L('关闭 Antigravity 接管？', 'Turn off the Antigravity bridge?')
              : drift ? L('核对 Antigravity 配置', 'Review Antigravity changes') : L('接管 Antigravity', 'Enable the Antigravity bridge')
          }
          close={() => setDecision(null)}
        >
          {decision === 'restore' ? (
            <>
              <p>{review?.snapshot.preserveOnRestore
                ? L('恢复接管前的连接和模型，保留其他设置。', 'Restore the original connection and models, keeping other changes.')
                : L('先备份当前设置，再恢复接管前的配置。', 'Back up the current settings and restore the original configuration.')}
                {L('关闭后不再自动接管，重启 Antigravity 后生效。', ' Automatic bridging will turn off. Restart Antigravity to apply.')}</p>
              <button
                className="primary-button previous"
                disabled={!prior}
                onClick={() => void confirmMode('previous')}
              >
                {L('关闭并还原', 'Turn off and restore')} · {prior || L('暂不可用', 'Unavailable')}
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
              {review?.snapshot.unownedBridge && <p>{L('未找到可靠的接管记录。请从备份恢复或改用官方直连。','No verified restore point. Choose a backup or switch to a direct connection.')}</p>}
              {!review?.snapshot.unownedBridge && routes.slots.length > 0 && <p>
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
              {review?.snapshot.canRestorePreservingEdits && <button type="button" className="secondary-button" data-bridge="preserve"
                onClick={() => void confirmMode('preserve')}>{L('还原原连接与模型，保留其他设置','Restore original connection and models, keep other edits')}</button>}
              {drift && !takeover.configInvalid && <RestoreDirectEntry open={() => setDecision('official')}/>}
              <div className="bridge-choices">
              {(drift || takeover?.modelsOutOfSync) && <button className="secondary-button" data-bridge="keep"
                onClick={()=>setDecision(null)}>{L('保留现状','Keep current')}</button>}
              {review?.snapshot.unownedBridge ? (
                <button className="primary-button" onClick={openBackups}>{L('查看备份','View backups')}</button>
              ) : routes.slots.length ? (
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
                  {L('配置槽位', 'Configure slots')}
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
