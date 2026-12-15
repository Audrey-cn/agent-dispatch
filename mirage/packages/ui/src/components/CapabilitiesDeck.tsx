import { resolveBuiltInGuardProfile } from '../../../core/src/sanitizer/thought-guard';
import { useEffect, useState } from 'react';
import type {
  CapabilitySidecarsState,
  FetchModelsResult,
  ModelCapabilityRecord,
  NetworkMode,
  ProbeResult,
  Routes,
  Upstream,
  WebSearchTestResult,
} from '../api/client';
import { useI18n } from '../i18n';
import { AttachmentsSection } from './capabilities/AttachmentsSection';
import { GuardSection } from './capabilities/GuardSection';
import { ImageSection } from './capabilities/ImageSection';
import { NetworkSection } from './capabilities/NetworkSection';
import { RoutingSection } from './capabilities/RoutingSection';
import { SearchReportModal } from './capabilities/SearchReportModal';
import { SearchSection } from './capabilities/SearchSection';
import type { GuardDraft, GuardOverride, NetResult, SearchModalState, SectionKey } from './capabilities/shared';

interface Props {
  onError:(message:string)=>void;onRetry:()=>void;
  imageRequest?:number;onImageOpened?:()=>void;
  state: CapabilitySidecarsState | null;
  routes: Routes;
  upstreams: Upstream[];
  capabilities: ModelCapabilityRecord[];
  onSaveSidecars: (payload: Record<string, unknown>) => Promise<void>;
  onSaveUpstreams: (upstreams: Upstream[]) => Promise<boolean>;
  onTestSearch: (query?: string) => Promise<WebSearchTestResult>;
  onProbeSlot: (slotId: string) => Promise<ProbeResult>;
  onFetchModels: (payload: { upstreamId: string; networkMode?: NetworkMode }) => Promise<FetchModelsResult>;
  onGoUpstreams: () => void;
}

export default function CapabilitiesDeck({onError,onRetry,imageRequest,onImageOpened,
  state,
  routes,
  upstreams,
  capabilities,
  onSaveSidecars,
  onSaveUpstreams,
  onTestSearch,
  onProbeSlot,
  onFetchModels,
  onGoUpstreams,
}: Props) {
  const { lang } = useI18n();
  const zh = lang === 'zh';

  const [openKey, setOpenKey] = useState<SectionKey | null>(null);
  const showSaveError=()=>onError(zh?'保存失败，请检查配置和写入权限后重试。':'Could not save. Check configuration and write permissions, then retry.');
  useEffect(() => {
    if (!imageRequest) return;
    setOpenKey('image');
    onImageOpened?.();
    requestAnimationFrame(() => {
      const trigger = document.getElementById('image-tools');
      trigger?.focus({ preventScroll: true });
      trigger?.scrollIntoView({ block: 'start' });
    });
  }, [imageRequest, onImageOpened]);
  const toggle = (k: SectionKey) => setOpenKey(prev => (prev === k ? null : k));

  const [searchMode, setSearchMode] = useState(state?.search.mode ?? 'auto');
  const [tavilyKey, setTavilyKey] = useState(state?.search.tavilyApiKeyMasked ?? '');
  const [bochaKey, setBochaKey] = useState(state?.search.bochaApiKeyMasked ?? '');
  const [braveKey, setBraveKey] = useState(state?.search.braveApiKeyMasked ?? '');
  const [searxngUrl, setSearxngUrl] = useState(state?.search.searxngUrl ?? '');

  const [imageMode, setImageMode] = useState(state?.image.mode ?? 'auto');
  const [imageUpstreamId, setImageUpstreamId] = useState(state?.image.upstreamId ?? '');
  const [imageModel, setImageModel] = useState(state?.image.model ?? '');
  const [fastMode, setFastMode] = useState(state?.fast?.mode ?? 'off');
  const [fastUpstreamId, setFastUpstreamId] = useState(state?.fast?.upstreamId ?? '');
  const [fastModel, setFastModel] = useState(state?.fast?.model ?? '');
  const [browserMode, setBrowserMode] = useState(state?.subagents?.browser?.mode ?? 'off');
  const [browserUpstreamId, setBrowserUpstreamId] = useState(state?.subagents?.browser?.upstreamId ?? '');
  const [browserModel, setBrowserModel] = useState(state?.subagents?.browser?.model ?? '');
  const [researchMode, setResearchMode] = useState(state?.subagents?.research?.mode ?? 'off');
  const [researchUpstreamId, setResearchUpstreamId] = useState(state?.subagents?.research?.upstreamId ?? '');
  const [researchModel, setResearchModel] = useState(state?.subagents?.research?.model ?? '');

  const [saving, setSaving] = useState(false);
  // Web Search Test Modal state
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchModal, setSearchModal] = useState<SearchModalState | null>(null);

  // Guard thresholds per upstream
  const [guardDrafts, setGuardDrafts] = useState<Record<string, GuardDraft>>({});

  // Network Direct vs System Proxy benchmark state
  const [netBenchmarking, setNetBenchmarking] = useState(false);
  const [netRowBusy, setNetRowBusy] = useState<Record<string, boolean>>({});
  const [netResults, setNetResults] = useState<Record<string, NetResult>>({});

  const probeableSlots = routes.slots.filter(s => s.targets.length > 0);
  const [probeSelection, setProbeSelection] = useState('');
  const probeSlotId = probeableSlots.find(s => s.slotId === probeSelection)?.slotId
    ?? probeableSlots.find(s => s.slotId === routes.defaultSlotId)?.slotId
    ?? probeableSlots[0]?.slotId ?? '';
  const [probingSlot, setProbingSlot] = useState(false);
  const [probeMsg, setProbeMsg] = useState<{ok: boolean; message: string} | null>(null);

  useEffect(() => {
    if (!state) return;
    setSearchMode(state.search.mode);
    setTavilyKey(state.search.tavilyApiKeyMasked);
    setBochaKey(state.search.bochaApiKeyMasked);
    setBraveKey(state.search.braveApiKeyMasked);
    setSearxngUrl(state.search.searxngUrl ?? '');
    setImageMode(state.image.mode);
    setImageUpstreamId(state.image.upstreamId ?? '');
    setImageModel(state.image.model ?? '');
    setFastMode(state.fast?.mode ?? 'off');
    setFastUpstreamId(state.fast?.upstreamId ?? '');
    setFastModel(state.fast?.model ?? '');
    setBrowserMode(state.subagents?.browser?.mode ?? 'off');
    setBrowserUpstreamId(state.subagents?.browser?.upstreamId ?? '');
    setBrowserModel(state.subagents?.browser?.model ?? '');
    setResearchMode(state.subagents?.research?.mode ?? 'off');
    setResearchUpstreamId(state.subagents?.research?.upstreamId ?? '');
    setResearchModel(state.subagents?.research?.model ?? '');
  }, [state]);

  useEffect(() => {
    const next: Record<string, GuardDraft> = {};
    for (const u of upstreams) {
      const profile = resolveBuiltInGuardProfile(u.defaultModel ?? '', u.baseUrl);
      next[u.id] = {
        maxThoughtChars: u.maxThoughtChars ?? profile.maxThoughtChars,
        streamIdleTimeoutSec: Math.round((u.streamIdleTimeoutMs ?? profile.streamIdleTimeoutMs) / 1000),
      };
    }
    setGuardDrafts(next);
  }, [upstreams]);

  const eff = state?.effective;
  const enabledUpstreams = upstreams.filter(u => u.enabled);
  const guardedCount = enabledUpstreams.filter(u => u.maxThoughtChars !== 0 || u.streamIdleTimeoutMs !== 0).length;
  const directCount = enabledUpstreams.filter(u => u.networkMode === 'direct').length;
  const proxyCount = enabledUpstreams.filter(u => u.networkMode === 'system-proxy').length;
  const autoCount = enabledUpstreams.length - directCount - proxyCount;
  const networkStatus = [
    autoCount && (zh ? `自动 ${autoCount}` : `Auto ${autoCount}`),
    directCount && (zh ? `直连 ${directCount}` : `Direct ${directCount}`),
    proxyCount && (zh ? `代理 ${proxyCount}` : `Proxy ${proxyCount}`),
  ].filter(Boolean).join(' · ');
  const unavailable = zh ? '状态未知' : 'Status unavailable';
  const off = zh ? '已关闭' : 'Off';
  const noProviders = zh ? '无启用的供应商' : 'No enabled providers';
  const searchLabels: Record<string, string> = {
    off, 'bing-rss': zh ? 'Bing 中文 RSS' : 'Bing CN RSS',
    'gemini-reuse': 'Gemini', tavily: 'Tavily', bocha: zh ? '博查' : 'Bocha',
    brave: 'Brave', searxng: 'SearXNG', 'native-auto': zh ? '自动' : 'Automatic',
  };

  const handleSaveSidecars = async () => {
    onRetry();setSaving(true);
    try {
      await onSaveSidecars({
        version: 1,
        search: {
          mode: searchMode,
          tavilyApiKey: tavilyKey,
          bochaApiKey: bochaKey,
          braveApiKey: braveKey,
          searxngUrl,
        },
        image: {
          mode: imageMode,
          upstreamId: imageMode === 'custom' ? imageUpstreamId : undefined,
          model: imageModel || undefined,
        },
        fast: {
          mode: fastMode,
          upstreamId: fastMode === 'custom' ? fastUpstreamId : undefined,
          model: fastModel || undefined,
        },
        subagents: {
          browser: {
            mode: browserMode,
            upstreamId: browserMode === 'custom' ? browserUpstreamId : undefined,
            model: browserModel || undefined,
          },
          research: {
            mode: researchMode,
            upstreamId: researchMode === 'custom' ? researchUpstreamId : undefined,
            model: researchModel || undefined,
          },
        },
      });
    } catch{showSaveError()} finally {
      setSaving(false);
    }
  };

  const handleSaveGuards = async (upstreamId: string, override?: GuardOverride, responsive = false) => {
    const d = override ?? guardDrafts[upstreamId];
    if (!d) return;
    const next = upstreams.map(u => {
      if (u.id !== upstreamId) return u;
      if (d.maxThoughtChars === undefined && d.streamIdleTimeoutSec === undefined) {
        const { maxThoughtChars: _m, streamIdleTimeoutMs: _s, thoughtPolicy: _p, ...rest } = u;
        return responsive ? { ...rest, thoughtPolicy: 'responsive' as const } : rest;
      }
      return {
        ...u, thoughtPolicy: undefined,
        ...(d.maxThoughtChars !== undefined ? { maxThoughtChars: Math.max(0, Math.round(d.maxThoughtChars)) } : {}),
        ...(d.streamIdleTimeoutSec !== undefined ? { streamIdleTimeoutMs: Math.max(0, Math.round(d.streamIdleTimeoutSec * 1000)) } : {}),
      };
    });
    await onSaveUpstreams(next);
  };

  const handleTestSearch = async () => {
    if(!window.confirm(zh ? '将向搜索服务发送“TypeScript 官网”，可能消耗搜索额度。继续吗？' : 'Send “TypeScript official site” to the search service? This may use your search quota.')) return;
    setTestingSearch(true);
    try {
      const res = await onTestSearch(zh ? 'TypeScript 官网' : 'TypeScript official site');
      setSearchModal({ result: res });
    } catch (e) {
      setSearchModal({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTestingSearch(false);
    }
  };

  const probeOneNetwork = async (u: Upstream, overrideMode?: NetworkMode) => {
    try {
      const r = await onFetchModels({ upstreamId: u.id, networkMode: overrideMode ?? u.networkMode ?? 'auto' });
      const netReachable = Boolean(r.ok || r.unsupportedListing || r.networkAdvice?.directOk || r.networkAdvice?.proxyOk);
      const note = !r.ok && netReachable
        ? (zh ? '网络已连通（该端点不支持 /models 列表接口，不影响正常对话）' : 'Network reachable (/models listing not supported by host)')
        : r.unsupportedListing
          ? (zh ? '网络已连通（使用内置官方模型目录）' : 'Network reachable (curated catalog)')
          : undefined;
      return { ok: netReachable, latencyMs: Math.round(r.latencyMs), advice: r.networkAdvice, error: netReachable ? undefined : r.error, note };
    } catch (e) {
      return { ok: false, latencyMs: 0, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const handleNetBenchmarkAll = async () => {
    setNetBenchmarking(true);
    try {
      const entries = await Promise.all(
        enabledUpstreams.map(async u => [u.id, await probeOneNetwork(u)] as const),
      );
      setNetResults(Object.fromEntries(entries));
    } finally {
      setNetBenchmarking(false);
    }
  };

  const handleSetNetworkMode = async (upstreamId: string, mode: NetworkMode) => {
    if(!await onSaveUpstreams(upstreams.map(u => (u.id === upstreamId ? { ...u, networkMode: mode } : u))))return;
    const target = upstreams.find(u => u.id === upstreamId);
    if (!target) return;
    setNetRowBusy(prev => ({ ...prev, [upstreamId]: true }));
    try {
      const updated = await probeOneNetwork(target, mode);
      setNetResults(prev => ({ ...prev, [upstreamId]: updated }));
    } finally {
      setNetRowBusy(prev => ({ ...prev, [upstreamId]: false }));
    }
  };

  const handleApplyAllRecommendedNet = async () => {
    const next = upstreams.map(u => {
      const rec = netResults[u.id]?.advice?.recommended;
      return rec && rec !== (u.networkMode ?? 'auto') ? { ...u, networkMode: rec } : u;
    });
    await onSaveUpstreams(next);
  };

  const handleProbeSlot = async () => {
    if (!probeSlotId || !window.confirm(zh ? '将发起真实模型请求，可能产生费用。继续吗？' : 'Send live model requests? Charges may apply.')) return;
    setProbingSlot(true);
    setProbeMsg(null);
    try {
      const res = await onProbeSlot(probeSlotId);
      const message = res.ok
        ? (zh ? `实测完成，用时 ${Math.round(res.totalMs)} ms` : `Probe completed in ${Math.round(res.totalMs)} ms`)
        : (zh ? '测试未通过，请查看请求记录。' : 'Probe failed. Check Requests for details.');
      setProbeMsg({ ok: res.ok, message });
    } catch (e) {
      setProbeMsg({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setProbingSlot(false);
    }
  };

  return (
    <div className="capabilities-deck">
      <div className="cap-group">
        <h2>{zh ? '工具服务' : 'Tools'}</h2>
        <div className="cap-group-surface">
          <SearchSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            eff={eff}
            searchLabels={searchLabels}
            unavailable={unavailable}
            testingSearch={testingSearch}
            saving={saving}
            searchMode={searchMode}
            setSearchMode={setSearchMode}
            tavilyKey={tavilyKey}
            setTavilyKey={setTavilyKey}
            bochaKey={bochaKey}
            setBochaKey={setBochaKey}
            braveKey={braveKey}
            setBraveKey={setBraveKey}
            searxngUrl={searxngUrl}
            setSearxngUrl={setSearxngUrl}
            handleTestSearch={handleTestSearch}
            handleSaveSidecars={handleSaveSidecars}
          />
          <ImageSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            eff={eff}
            unavailable={unavailable}
            off={off}
            imageMode={imageMode}
            setImageMode={setImageMode}
            imageUpstreamId={imageUpstreamId}
            setImageUpstreamId={setImageUpstreamId}
            imageModel={imageModel}
            setImageModel={setImageModel}
            enabledUpstreams={enabledUpstreams}
            upstreams={upstreams}
            routes={routes}
            capabilities={capabilities}
            saving={saving}
            onGoUpstreams={onGoUpstreams}
            handleSaveSidecars={handleSaveSidecars}
          />
        </div>
      </div>

      <div className="cap-group">
        <h2>{zh ? '连接与稳定性' : 'Connectivity & reliability'}</h2>
        <div className="cap-group-surface">
          <GuardSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            enabledUpstreams={enabledUpstreams}
            upstreams={upstreams}
            noProviders={noProviders}
            guardedCount={guardedCount}
            guardDrafts={guardDrafts}
            setGuardDrafts={setGuardDrafts}
            handleSaveGuards={handleSaveGuards}
            saving={saving}
            setSaving={setSaving}
            onSaveUpstreams={onSaveUpstreams}
            onGoUpstreams={onGoUpstreams}
          />
          <NetworkSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            networkStatus={networkStatus}
            noProviders={noProviders}
            enabledUpstreams={enabledUpstreams}
            netBenchmarking={netBenchmarking}
            handleNetBenchmarkAll={handleNetBenchmarkAll}
            netResults={netResults}
            netRowBusy={netRowBusy}
            handleSetNetworkMode={handleSetNetworkMode}
            handleApplyAllRecommendedNet={handleApplyAllRecommendedNet}
            upstreams={upstreams}
            onGoUpstreams={onGoUpstreams}
            setOpenKey={setOpenKey}
          />
        </div>
      </div>

      <div className="cap-group">
        <h2>{zh ? '模型分流与实测' : 'Routing & model tests'}</h2>
        <div className="cap-group-surface">
          <RoutingSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            eff={eff}
            unavailable={unavailable}
            enabledUpstreams={enabledUpstreams}
            upstreams={upstreams}
            routes={routes}
            capabilities={capabilities}
            saving={saving}
            handleSaveSidecars={handleSaveSidecars}
            browserMode={browserMode}
            setBrowserMode={setBrowserMode}
            browserUpstreamId={browserUpstreamId}
            setBrowserUpstreamId={setBrowserUpstreamId}
            browserModel={browserModel}
            setBrowserModel={setBrowserModel}
            researchMode={researchMode}
            setResearchMode={setResearchMode}
            researchUpstreamId={researchUpstreamId}
            setResearchUpstreamId={setResearchUpstreamId}
            researchModel={researchModel}
            setResearchModel={setResearchModel}
            fastMode={fastMode}
            setFastMode={setFastMode}
            fastUpstreamId={fastUpstreamId}
            setFastUpstreamId={setFastUpstreamId}
            fastModel={fastModel}
            setFastModel={setFastModel}
          />
          <AttachmentsSection
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            capabilities={capabilities}
            probeableSlots={probeableSlots}
            probeSlotId={probeSlotId}
            probingSlot={probingSlot}
            setProbeSelection={setProbeSelection}
            setProbeMsg={setProbeMsg}
            handleProbeSlot={handleProbeSlot}
            probeMsg={probeMsg}
          />
        </div>
      </div>

      {searchModal && (
        <SearchReportModal
          zh={zh}
          searchModal={searchModal}
          onClose={() => setSearchModal(null)}
          testingSearch={testingSearch}
          handleTestSearch={handleTestSearch}
        />
      )}
    </div>
  );
}
