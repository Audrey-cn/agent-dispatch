import { RestartPrompt } from './components/RestartPrompt';
import { UpdateDialogs } from './components/UpdateDialogs';
import {
  DispatchAdminClient,
  type Connection,
  type DiagnosticAction,
  type NetworkChange,
  type SaveNetwork,
  type Routes,
  type Target,
  type Takeover,
  type Upstream,
} from './api/client';
import { useSoftwareUpdate } from './useSoftwareUpdate';
import { addRestartReason } from './feedback';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { WifiOff, X } from 'lucide-react';
import { Workspace, RouteHeader, type Page } from './components/Workspace';
import { inheritedFallbacks, prefersNative } from './fallbacks';
import RoutingMatrix from './components/RoutingMatrix';
const CapabilitiesDeck = lazy(() => import('./components/CapabilitiesDeck'));
const UpstreamsVault = lazy(() => import('./components/UpstreamsVault'));
import { ConfigImportDialog, type ImportOptions, type PendingImport } from './components/ConfigImportDialog';
const LiveInspector = lazy(() => import('./components/LiveInspector'));
const EcosystemDeck = lazy(() => import('./components/EcosystemDeck'));
const ConfigLibrary=lazy(()=>import('./components/ConfigLibrary').then(module=>({default:module.ConfigLibrary})));
const SettingsDeck = lazy(() => import('./components/SettingsDeck'));
import DiagnosticsModal from './components/DiagnosticsModal';
import GlobalTooltip from './components/GlobalTooltip';
import WelcomeModal from './components/WelcomeModal';
import TrayPopover from './components/TrayPopover';
import { I18nContext, fill, type Lang } from './i18n';
import { AppNotices } from './components/AppNotices';
import { detectRepeatedFirstChunkTimeout, detectSuspectedContextCeiling } from './components/inspector/analyze';
import { BridgePrompt } from './components/BridgePrompt';
import { useBridgeActions } from './useBridgeActions';
import { useDesktopSync } from './useDesktopSync';
import { useLowBalance } from './useLowBalance';
import { useDispatchData } from './useDispatchData';
import { usePendingRequest } from './usePendingRequest';
import { useNavigation } from './useNavigation';
import { useOnboarding } from './useOnboarding';
import { useRestartState } from './useRestartState';
import { recordOutputTokPerSec } from './components/inspector/analyze';
import { ACCENT_OPTIONS, type MastheadMode, useThemeLang } from './useThemeLang';
import { useToast } from './useToast';
import { auxiliaryRoles } from './orchestration';
import { describeVisionIssue } from './vision';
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
  const {
    page, setPage,
    selectedSlot, setSelectedSlot, inspectId, setInspectId,
    inspectRequest,
  } = useNavigation();
  const [addingProvider, setAddingProvider] = useState<boolean | 'import' | {id:string}>(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [manage, setManage] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [imageRequest, openImage] = useState(0);
  const [extensionFocus, setExtensionFocus] = useState<'vision'|'failure'|'search'|'guard'>();
  const [guardUpstreamFocus, setGuardUpstreamFocus] = useState<string>();
  const [fallbackRequest, setFallbackRequest] = useState<{slotId:string;role:'vision'|'failure'|'context'}>();
  const configureExtension = (role:'vision'|'failure'|'search'|'image'|'guard'|'context', slotId?:string, upstreamId?:string) => {
    if (role === 'image') {
      setExtensionFocus(undefined);
      setGuardUpstreamFocus(undefined);
      openImage(n=>n+1);
      setPage('capabilities');
      return;
    }
    if (role === 'guard') {
      openImage(0);
      setGuardUpstreamFocus(upstreamId);
      setExtensionFocus('guard');
      setPage('capabilities');
      return;
    }
    if (role === 'context') {
      const targetSlot = routes.slots.find(s => s.slotId === slotId);
      if (targetSlot) {
        setSelectedSlot(targetSlot.slotId);
        setFallbackRequest({ slotId: targetSlot.slotId, role: 'context' });
      }
      setPage('routing');
      return;
    }
    const slot = routes.slots.find(s => s.slotId === slotId);
    const local = slot && (role === 'vision' ? slot.visionFallback || slot.inheritVision === false :
      slot.targets.length > 1 || slot.inheritFailure === false);
    if (slot && role !== 'search' && (local || slot.synergy?.enabled || slot.kind === 'orchestrator')) {
      setSelectedSlot(slot.slotId);
      setFallbackRequest({slotId:slot.slotId, role});
      setPage('routing');
    } else {
      openImage(0);
      setGuardUpstreamFocus(undefined);
      setExtensionFocus(role);
      setPage('capabilities');
    }
  };
  const client = useMemo(() => (connection ? new DispatchAdminClient(connection) : null), [connection]);
  const tray = query.get('mode') === 'tray' || connection?.mode === 'tray';
  const { theme, setTheme, accent, setAccent, masthead, setMasthead, lang, setLang, t } = useThemeLang(tray);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
  const { toast, toastPage, failure, setFailure, setToast, notify, warn } = useToast(page, lang);
  const {
    routes, setRoutes, upstreams, setUpstreams, records, setRecords,
    capabilities, refreshCapabilities, sidecars, setSidecars,
    takeover, setTakeover, preview, setPreview, status, setStatus,
    streaming, offline, requestFailure, setRequestFailure,
    thoughtAlert, setThoughtAlert, imageAlert, setImageAlert, refresh,
  } = useDispatchData(client, tray, connection);
  const { lowBalance, showBalances, muteBalance } = useLowBalance({
    client, tray, setPage, setRoutes, setTakeover, setPreview,
  });
  const [dismissedFirstChunk, setDismissedFirstChunk] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem('dispatch.dismissedFirstChunkTimeout');
      return raw ? JSON.parse(raw) as Record<string, number> : {};
    } catch { return {}; }
  });
  const dismissFirstChunkAlert = (upstreamId: string) => {
    const until = Date.now() + 24 * 60 * 60 * 1000;
    setDismissedFirstChunk(prev => {
      const next = { ...prev, [upstreamId]: until };
      try { localStorage.setItem('dispatch.dismissedFirstChunkTimeout', JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const { recentTps, recentMedianMs } = useMemo(() => {
    const recent = records.filter(record => {
      const age = now - Date.parse(record.timestamp);
      return age >= 0 && age <= 600000 && record.statusCode >= 200 && record.statusCode < 300;
    }).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    const recentTps = recent.map(recordOutputTokPerSec).find(speed => speed && speed > 0);
    const times = recent.map(record => record.ttfbMs)
      .filter((ms): ms is number => ms != null && Number.isFinite(ms) && ms >= 0)
      .sort((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    const recentMedianMs = times.length
      ? Math.round((times[middle]! + times[Math.floor((times.length - 1) / 2)]!) / 2) : null;
    return { recentTps, recentMedianMs };
  }, [records, now]);
  const slowFirstChunkAlert = useMemo(() => {
    const candidate = detectRepeatedFirstChunkTimeout(records, upstreams);
    if (!candidate) return null;
    if ((dismissedFirstChunk[candidate.upstreamId] ?? 0) > Date.now()) return null;
    return candidate;
  }, [dismissedFirstChunk, records, upstreams]);
  const [dismissedContextCeiling, setDismissedContextCeiling] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem('dispatch.dismissedContextCeiling');
      return raw ? JSON.parse(raw) as Record<string, number> : {};
    } catch { return {}; }
  });
  const dismissContextCeilingAlert = (slotId: string) => {
    const until = Date.now() + 24 * 60 * 60 * 1000;
    setDismissedContextCeiling(prev => {
      const next = { ...prev, [slotId]: until };
      try { localStorage.setItem('dispatch.dismissedContextCeiling', JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const contextCeilingAlert = useMemo(() => {
    const candidate = detectSuspectedContextCeiling(records, routes.slots);
    if (!candidate) return null;
    if ((dismissedContextCeiling[candidate.slotId] ?? 0) > Date.now()) return null;
    return candidate;
  }, [dismissedContextCeiling, records, routes.slots]);
  const {
    guide, goGuide, pauseGuide, initialHighlight, resolveStartup,
    progress, guideFormClosed, guideAction,
  } = useOnboarding({
    tray, upstreams, routes, selectedSlot,
    setPage, setSelectedSlot, setEditor, setAddingProvider,
  });
  const {
    restartReasons, setRestartReasons, setSortingSlots, restartRequested,
    showRestartPrompt, restartWarning, setRestartWarning, restartPrompt, markRestartNeeded,
  } = useRestartState(setToast, setFailure);
  const {
    availableUpdate, seenUpdate, setSeenUpdate,
    hasPendingUpdate, skipUpdate,
  } = useDesktopSync({ warn, L });
  const software = useSoftwareUpdate(availableUpdate);
  const {
    review, decision, setDecision, openBackups, switching, prior, drift,
    restore, requestBridge, confirmMode,
  } = useBridgeActions({
    client, takeover, setTakeover, setPreview, warn, notify,
    markRestartNeeded, refresh, L, t, requestSettings, setPage,
  });
  const initialConnection = useRef<Promise<Connection> | null>(null);
  const connectionFailure = L('操作失败，请检查本机服务后重试', 'Operation failed. Check the local service and retry.');
  useEffect(() => {
    if (connection || !window.dispatchDesktop) return;
    let active = true;
    initialConnection.current ??= window.dispatchDesktop.getConnection();
    void initialConnection.current.then(
      value => { if (active) setConnection(value); },
      () => { if (active) warn(connectionFailure); },
    );
    return () => { active = false; };
  }, [connection, connectionFailure, warn]);
  useEffect(() => {
    const d = window.dispatchDesktop;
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
          'routing',
          'orchestrator',
          'capabilities',
          'upstreams',
          'inspector',
          'ecosystem',
          'settings',
        ].includes(p)
      )
        setPage(p as Page);
    });
    const u2 = d.onOpenDiagnostics?.(() => {
      pauseGuide();
      setDiagOpen(true);
    });
    return () => {
      u1?.();
      u2?.();
    };
  }, [
    markRestartNeeded, pauseGuide, setImageAlert, setInspectId, setPage, setRequestFailure,
    setRestartReasons, setThoughtAlert, showRestartPrompt,
  ]);
  usePendingRequest(manage && takeover && client ? 'manage' : null, () => {
    setManage(false);
    void requestBridge();
  });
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
  const localSave = L('已保存到 Dispatch，未同步至 Antigravity。请查看外部变更。','Saved in Dispatch only. Review external changes before syncing to Antigravity.');
  const syncMessage = (latest: Takeover | null | undefined, fallback: string) =>
    !latest ? L('已保存。暂时无法确认 Antigravity 的同步状态。','Saved. Could not confirm Antigravity sync.')
    : latest.status === 'external_drift' ? localSave : fallback;
  const selectPrimary = async (slot: Routes['slots'][number], upstreamId: string, expectedModel: string) => {
    if (!client) return;
    try {
      const saved = await client.switchPrimary(slot.slotId, upstreamId, slot.targets, expectedModel);
      setRoutes(saved);
      const restart = client.changedAntigravity(saved);
      void window.dispatchDesktop?.routesChanged?.(restart);
      const latest = await syncState();
      if (restart) {
        if (!tray) markRestartNeeded('routes');
      } else notify(syncMessage(latest, L('主供应商已切换，下次请求生效', 'Provider changed for the next request')));
    } catch (e) {
      await saveError(e);
    }
  };
  const saveRoutes = async (r: Routes, autoSlotId?: string) => {
    if (!client) return false;
    setSaving(true);
    try {
      const saved = await client.saveRoutes(r);
      setRoutes(saved);
      void window.dispatchDesktop?.routesChanged?.();
      const latest=await syncState();
      if (client.changedAntigravity(saved)) markRestartNeeded('routes');
      else notify(syncMessage(latest, L('槽位已保存，下次请求生效', 'Slots saved for the next request')));
      if (autoSlotId && saved.revision) void checkSavedVision(saved, autoSlotId);
    } catch (e) {
      await saveError(e);
      return false;
    } finally {
      setSaving(false);
    }
    setFailure('');
    return true;
  };
  const saveUpstreams = async (u: Upstream[], removing?: Upstream) => {
    if (!client) return false;
    setSaving(true);
    try {
      const saved = removing ? await client.removeUpstream(removing) : await client.saveUpstreams(u);
      setUpstreams(saved.upstreams);
      const [updated] = await Promise.all([client.routes().catch(() => null), refreshCapabilities(true)]);
      const latest=await syncState();
      if (updated) setRoutes(updated);
      if (client.changedAntigravity(saved)) markRestartNeeded('routes');
      else if (!updated) warn(L('供应商已保存，请刷新槽位', 'Providers saved. Refresh slots.'));
      else notify(syncMessage(latest, L('供应商已保存', 'Providers saved')));
      void window.dispatchDesktop?.routesChanged?.();
    } catch (e) {
      await saveError(e);
      return false;
    } finally {
      setSaving(false);
    }
    return true;
  };
  const applyFirstChunkTimeout = async (upstreamId: string, seconds: number) => {
    const target = upstreams.find(u => u.id === upstreamId);
    if (!target) return;
    const ok = await saveUpstreams(
      upstreams.map(u => u.id === upstreamId ? { ...u, ttfbTimeoutMs: seconds * 1000 } : u),
    );
    if (ok) {
      notify(L(
        `已将 ${target.name} 首包等待放宽至 ${seconds} 秒`,
        `Set ${target.name} first-chunk timeout to ${seconds}s`,
      ));
    }
  };
  const applyContextCeiling = async (slotId: string, maxTokens: number, maxOutputTokens: number) => {
    const target = routes.slots.find(s => s.slotId === slotId);
    if (!target) return;
    const ok = await saveRoutes({
      ...routes,
      slots: routes.slots.map(s =>
        s.slotId === slotId ? { ...s, autoContext: false, maxTokens, maxOutputTokens } : s,
      ),
    });
    if (ok) {
      notify(L(
        `已将 ${target.displayName || target.slotId} 上下文上限收紧至 ${maxTokens.toLocaleString()} / 最大输出 ${maxOutputTokens.toLocaleString()}`,
        `Capped ${target.displayName || target.slotId} context to ${maxTokens.toLocaleString()} / max output ${maxOutputTokens.toLocaleString()}`,
      ));
    }
  };
  const applyNetwork = async (changes: NetworkChange[]) => {
    if (!client) throw Error('Unavailable');
    try {
      const saved = await client.saveNetworkModes(changes);
      setUpstreams(saved.upstreams);
      void window.dispatchDesktop?.routesChanged?.();
      return saved.upstreams;
    } catch (e) {
      if (e instanceof Error && e.message === '409') void refresh();
      throw e;
    }
  };
  const saveNetwork: SaveNetwork = async changes => {
    try {
      const saved = await applyNetwork(changes);
      notify(L('网络模式已保存，下次请求生效', 'Network mode saved for the next request'));
      return saved;
    } catch (e) {
      warn(e instanceof Error && e.message === '409'
        ? L('供应商已变更，请刷新后再切换。', 'Provider changed. Refresh before switching.')
        : L('网络模式保存失败，请核对供应商。', 'Could not save network mode. Check the provider.'));
      return null;
    }
  };
  const handleDiagnosticAction = async (action: DiagnosticAction, itemId?:string) => {
    if (!client) return;
    if (action.kind === 'navigate' && action.page) {
      if (itemId === 'cap-web-search') return configureExtension('search');
      if (itemId === 'cap-image-sidecar') return configureExtension('image');
      if (itemId === 'global-vision') return configureExtension('vision');
      if (itemId === 'global-failure') return configureExtension('failure');
      if (action.page === 'upstreams' && action.upstreamId &&
          upstreams.some(u=>u.id===action.upstreamId)) setAddingProvider({id:action.upstreamId});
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
      a.download = `dispatch-config-${new Date().toISOString().slice(0, 10)}.json`;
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
    void refreshCapabilities(true);
    setRoutes(res.routes);
    setPendingImport(null);
    setFailure('');
    void window.dispatchDesktop?.routesChanged?.();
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
    void refreshCapabilities(true);
    void window.dispatchDesktop?.routesChanged?.();
    if (client?.changedAntigravity(result)) {
      markRestartNeeded('routes');
      void refresh();
    }
  };
  // Rejections also update scoped evidence. Read it back even when the request failed.
  const withProbeRefresh = async <T,>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } finally {
      await refreshCapabilities();
      void window.dispatchDesktop?.routesChanged?.();
    }
  };
  const probeVision = (target: Target, slotId?: string, revision?: string) =>
    withProbeRefresh(() => client!.probeVision(target, slotId, revision));
  const effectivePrimary = (slot: Routes['slots'][number]) => {
    const target = slot.targets[0];
    return target && { ...target, model: target.model ||
      upstreams.find(u => u.id === target.upstreamId)?.defaultModel || slot.slotId };
  };
  const probeSlot = (id: string, multimodal: boolean) => {
    const slot = routes.slots.find(item => item.slotId === id);
    const primary = slot && effectivePrimary(slot);
    if (multimodal && slot && primary && (prefersNative(slot,upstreams,capabilities) ||
        (!slot.visionFallback && !inheritedFallbacks(slot, routes, upstreams, capabilities).vision)) &&
        !(slot.synergy?.enabled && auxiliaryRoles(slot).some(role => role.kind === 'vision'))) {
      return probeVision(primary, id);
    }
    return withProbeRefresh(() => client!.probe(id, multimodal));
  };
  async function checkSavedVision(saved: Routes, slotId: string) {
    const slot = saved.slots.find(item => item.slotId === slotId);
    const primary = slot && effectivePrimary(slot);
    if (!slot || !primary || !client || !saved.revision) return;
    const prefix = slot.displayName + ' · ';
    notify(prefix + L('已保存，正在检测识图能力…', 'Saved. Checking vision…'));
    try {
      const result = await probeVision(primary, slotId, saved.revision);
      if (result.autoVision === 'skipped') return;
      if (result.autoVision === 'enabled') {
        await refresh();
        if (client.changedAntigravity(result)) markRestartNeeded('routes');
        else notify(prefix + L('原生识图已验证并启用', 'Native vision verified and enabled'));
      } else {
        notify(prefix + (describeVisionIssue(result, zh) ||
          L('可在「图片处理」确认收图方式。', 'Review image handling in the editor.')));
      }
    } catch {
      notify(prefix + L('配置已保存。识图未确认，可在「图片处理」复测或选择代读。',
        'Saved. Vision unconfirmed. Retest or choose a relay in Image handling.'));
    }
  }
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
          onToggleTakeover={window.dispatchDesktop?.manageBridge}
          switching={switching || offline || !status}
        />
        {toastEl}
      </I18nContext.Provider>
    );
  const isMacElectron =
    typeof window !== 'undefined' &&
    Boolean(window.dispatchDesktop) &&
    (window.dispatchDesktop?.platform === 'darwin' ||
      (!window.dispatchDesktop?.platform && /mac/i.test(navigator.platform)));
  const routePage = page === 'routing' || page === 'orchestrator';
  const showGuide = (guide.mode === 'ready' || (guide.mode === 'modal' && (!guide.fresh || initialHighlight === null))) &&
    !!status && !takeover?.configInvalid;
  const guideEditing = ['slot','provider','import','advance'].includes(guide.mode);
  const manualRestart = window.dispatchDesktop?.platform !== 'darwin';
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
        masthead={masthead}
        telemetry={{
          slotCount: routes.slots.length,
          bridgedClients: takeover?.status === 'bridged' ? 1 : 0,
          recentTps, recentMedianMs,
          onOpenInspector: () => setPage('inspector'),
        }}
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
              offline={offline}
              setDecision={setDecision}
              lowBalance={lowBalance}
              showBalances={showBalances}
              muteBalance={muteBalance}
              requestFailure={requestFailure}
              inspectRequest={inspectRequest}
              configure={configureExtension}
              setRequestFailure={setRequestFailure}
              setPage={setPage}
              thoughtAlert={thoughtAlert}
              setThoughtAlert={setThoughtAlert}
              slowFirstChunkAlert={slowFirstChunkAlert}
              applyFirstChunkTimeout={applyFirstChunkTimeout}
              dismissFirstChunkAlert={dismissFirstChunkAlert}
              contextCeilingAlert={contextCeilingAlert}
              applyContextCeiling={applyContextCeiling}
              dismissContextCeilingAlert={dismissContextCeilingAlert}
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
                  <RoutingMatrix sidecars={sidecars}
                    fallbackRequest={fallbackRequest}
                    onFallbackOpened={()=>setFallbackRequest(undefined)}
                    onConfigureFallback={configureExtension}
                    create={newItem}
                    guided={guide.mode === 'slot' ? {providerId:progress.provider?.id, closed:guideFormClosed} : undefined}
                    inspect={inspectRequest}
                    selectedSlot={selectedSlot}
                    selectSlot={setSelectedSlot}
                    records={records}
                    choose={selectPrimary}
                    editor={editor}
                    clearEditor={() => setEditor(null)}
                    probeSynergy={id => withProbeRefresh(() => client.probeSynergy(id))}
                    onProbeVision={probeVision}
                    routes={routes}
                    upstreams={upstreams}
                    capabilities={capabilities}
                    onSaveCapabilityOverride={async (payload) => {
                      try {
                        await client.setCapabilityOverride(payload);
                        await refreshCapabilities();
                        void window.dispatchDesktop?.routesChanged?.();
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
                    onProbe={probeSlot}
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
                      initialFocus={extensionFocus}
                      focusUpstreamId={guardUpstreamFocus}
                      onFocused={()=>{setExtensionFocus(undefined);setGuardUpstreamFocus(undefined);}}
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
                      onSaveRoutes={saveRoutes}
                      onSaveUpstreams={saveUpstreams}
                      saveNetwork={saveNetwork}
                      onTestSearch={(q) => client.testWebSearch(q)}
                      onProbeSlot={probeSlot}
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
                    saveNetwork={saveNetwork}
                    routes={routes}
                    sidecars={sidecars}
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
                    configure={configureExtension}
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
                    agents={window.dispatchDesktop?.agents}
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
                        <div className="accent-options" role="group" aria-label={L('主题强调色', 'Accent color')}>
                          <span>{L('主题强调色', 'Accent color')}</span>
                          <span className="accent-swatches">
                            {ACCENT_OPTIONS.map(id => {
                              const label = {
                                blue: L('海蓝', 'Slate Blue'), teal: L('松石青', 'Signal Teal'),
                                amber: L('暖琥珀', 'Oxide Amber'), violet: L('静谧紫', 'Violet Iris'),
                                mono: L('极简黑白', 'Monochrome'),
                              }[id];
                              return <button key={id} type="button" data-accent-choice={id} data-accent={id}
                                title={label} aria-label={label} aria-pressed={accent === id}
                                onClick={() => setAccent(id)} />;
                            })}
                          </span>
                        </div>
                        <label>
                          {L('顶栏样式', 'Topbar display')}
                          <select data-masthead-select value={masthead}
                            onChange={e => setMasthead(e.target.value as MastheadMode)}>
                            <option value="telemetry">{L('实时遥测胶囊', 'Live signal capsule')}</option>
                            <option value="classic">{L('经典插画横幅', 'Classic banner')}</option>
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
      </Workspace>
      {client && status && !takeover?.configInvalid && (guide.mode === 'minimized' || showGuide) && (
        <WelcomeModal setLang={setLang} guide={{...guide, fresh:guide.fresh && !upstreams.length && !routes.slots.length}}
          progress={progress} action={guideAction} />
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
      {client && connection && (
        <DiagnosticsModal
          key={connection.baseUrl}
          gateway={connection.baseUrl}
          open={diagOpen}
          providers={upstreams}
          records={records}
          onClose={() => setDiagOpen(false)}
          onRun={() => client.runDiagnostics(true)}
          onAction={handleDiagnosticAction}
          onNetwork={applyNetwork}
        />
      )}
      <GlobalTooltip />
      {!failure && !restartPrompt && !decision && !diagOpen && toastEl}
    </I18nContext.Provider>
  );
}
