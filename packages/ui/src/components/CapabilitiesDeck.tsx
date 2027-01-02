import { useEffect, useState } from 'react';
import type {
  CapabilitySidecarsState,
  FetchModelsResult,
  ModelCapabilityRecord,
  NetworkMode,
  NetworkChange,
  SaveNetwork,
  ProbeResult,
  Routes,
  Upstream,
  WebSearchTestResult,
} from '../api/client';
import { useI18n } from '../i18n';
import { useSlotProbe } from '../useSlotProbe';
import { AttachmentsSection } from './capabilities/AttachmentsSection';
import { FallbackSection } from './capabilities/FallbackSection';
import { GuardSection } from './capabilities/GuardSection';
import { ImageSection } from './capabilities/ImageSection';
import { NetworkSection } from './capabilities/NetworkSection';
import { RoutingSection } from './capabilities/RoutingSection';
import { SearchReportModal } from './capabilities/SearchReportModal';
import { imagePatch, readyProvider, routingPatch, useSectionDraft } from './capabilities/sidecarDraft';
import { SearchSection } from './capabilities/SearchSection';
import { guardDraft, withGuardDraft, type GuardDraft, type NetResult, type SearchModalState, type SectionKey } from './capabilities/shared';

interface Props {
  onError:(message:string)=>void;onRetry:()=>void;
  imageRequest?:number;onImageOpened?:()=>void;
  initialFocus?:'vision'|'failure'|'search'|'guard';focusUpstreamId?:string;onFocused?:()=>void;
  state: CapabilitySidecarsState | null;
  routes: Routes;
  upstreams: Upstream[];
  capabilities: ModelCapabilityRecord[];
  onSaveSidecars: (payload: Record<string, unknown>) => Promise<void>;
  onSaveRoutes: (routes: Routes) => Promise<boolean>;
  saveNetwork: SaveNetwork;
  onSaveUpstreams: (upstreams: Upstream[]) => Promise<boolean>;
  onTestSearch: (query?: string) => Promise<WebSearchTestResult>;
  onProbeSlot: (slotId: string, multimodal: boolean) => Promise<ProbeResult>;
  onFetchModels: (payload: { upstreamId: string; networkMode?: NetworkMode }) => Promise<FetchModelsResult>;
  onGoUpstreams: () => void;
}

export default function CapabilitiesDeck({onError,onRetry,imageRequest,onImageOpened,
  initialFocus,focusUpstreamId,onFocused,
  state,
  routes,
  upstreams,
  capabilities,
  onSaveSidecars,
  onSaveRoutes,
  onSaveUpstreams,
  saveNetwork,
  onTestSearch,
  onProbeSlot,
  onFetchModels,
  onGoUpstreams,
}: Props) {
  const { lang } = useI18n();
  const zh = lang === 'zh';

  const [openKey, setOpenKey] = useState<SectionKey | null>(null);
  useEffect(() => {
    if (!initialFocus || (initialFocus !== 'guard' && !state)) return;
    const section: SectionKey = initialFocus === 'search' ? 'search' : initialFocus === 'guard' ? 'guard' : 'fallbacks';
    if (openKey !== section) { setOpenKey(section); return; }
    const field = initialFocus === 'search'
      ? '#cap-search select'
      : initialFocus === 'guard'
        ? (focusUpstreamId ? `[data-guard-ttfb="${CSS.escape(focusUpstreamId)}"]` : '#cap-guard select')
        : '[data-global="' + initialFocus + '"]';
    const control = document.querySelector<HTMLElement>(field) ?? document.getElementById('cap-' + section + '-toggle');
    control?.focus({preventScroll:true});
    control?.scrollIntoView({block:'center'});
    onFocused?.();
  }, [focusUpstreamId,initialFocus,openKey,onFocused,state]);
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

  const searchDraft = useSectionDraft({
    geminiUpstreamId: state?.search.geminiUpstreamId ?? '',
    geminiModel: state?.search.geminiModel ?? '',
    searchMode: state?.search.mode ?? 'auto',
    tavilyKey: state?.search.tavilyApiKeyMasked ?? '',
    bochaKey: state?.search.bochaApiKeyMasked ?? '',
    braveKey: state?.search.braveApiKeyMasked ?? '',
    searchapiKey: state?.search.searchapiApiKeyMasked ?? '',
    searxngUrl: state?.search.searxngUrl ?? '',
  });
  const { geminiUpstreamId, geminiModel, searchMode, tavilyKey, bochaKey, braveKey, searchapiKey, searxngUrl } = searchDraft.value;
  const setGeminiUpstreamId = searchDraft.field('geminiUpstreamId');
  const setGeminiModel = searchDraft.field('geminiModel');
  const setSearchMode = searchDraft.field('searchMode');
  const setTavilyKey = searchDraft.field('tavilyKey');
  const setBochaKey = searchDraft.field('bochaKey');
  const setBraveKey = searchDraft.field('braveKey');
  const setSearchapiKey = searchDraft.field('searchapiKey');
  const setSearxngUrl = searchDraft.field('searxngUrl');

  const imageDraft = useSectionDraft({
    imageMode: state?.image.mode ?? 'off',
    imageUpstreamId: state?.image.upstreamId ?? '',
    imageModel: state?.image.model ?? '',
  });
  const { imageMode, imageUpstreamId, imageModel } = imageDraft.value;
  const setImageMode = imageDraft.field('imageMode');
  const setImageUpstreamId = imageDraft.field('imageUpstreamId');
  const setImageModel = imageDraft.field('imageModel');

  const routingDraft = useSectionDraft({
    fastMode: state?.fast?.mode ?? 'off',
    fastUpstreamId: state?.fast?.upstreamId ?? '',
    fastModel: state?.fast?.model ?? '',
    browserMode: state?.subagents?.browser?.mode ?? 'off',
    browserUpstreamId: state?.subagents?.browser?.upstreamId ?? '',
    browserModel: state?.subagents?.browser?.model ?? '',
    researchMode: state?.subagents?.research?.mode ?? 'off',
    researchUpstreamId: state?.subagents?.research?.upstreamId ?? '',
    researchModel: state?.subagents?.research?.model ?? '',
  });
  const { fastMode, fastUpstreamId, fastModel, browserMode, browserUpstreamId, browserModel, researchMode, researchUpstreamId, researchModel } = routingDraft.value;
  const setFastMode = routingDraft.field('fastMode');
  const setFastUpstreamId = routingDraft.field('fastUpstreamId');
  const setFastModel = routingDraft.field('fastModel');
  const setBrowserMode = routingDraft.field('browserMode');
  const setBrowserUpstreamId = routingDraft.field('browserUpstreamId');
  const setBrowserModel = routingDraft.field('browserModel');
  const setResearchMode = routingDraft.field('researchMode');
  const setResearchUpstreamId = routingDraft.field('researchUpstreamId');
  const setResearchModel = routingDraft.field('researchModel');

  const [saving, setSaving] = useState(false);
  // Web Search Test Modal state
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchModal, setSearchModal] = useState<SearchModalState | null>(null);

  // Guard thresholds per upstream
  const [guardDrafts, setGuardDrafts] = useState<Record<string, GuardDraft>>({});

  // Network Direct vs System Proxy benchmark state
  const [netBenchmarking, setNetBenchmarking] = useState(false);
  const [netRowBusy, setNetRowBusy] = useState<Record<string, boolean>>({});
  const [measurements, setNetResults] = useState<Record<string, NetResult & {revision?: string}>>({});
  const netResults = Object.fromEntries(Object.entries(measurements).filter(([id, result]) =>
    result.revision && upstreams.some(u=>u.id===id && u.removeRevision===result.revision)));

  const probeableSlots = routes.slots.filter(s => s.targets.length > 0);
  const [probeSelection, setProbeSelection] = useState('');
  const probeSlotId = probeableSlots.find(s => s.slotId === probeSelection)?.slotId
    ?? probeableSlots.find(s => s.slotId === routes.defaultSlotId)?.slotId
    ?? probeableSlots[0]?.slotId ?? '';
  const slotProbe = useSlotProbe({ routes, upstreams, capabilities, probe: onProbeSlot });

  useEffect(() => {
    const next: Record<string, GuardDraft> = {};
    for (const u of upstreams) next[u.id] = guardDraft(u);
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
    monid: 'Monid (EveryInfra)', off, 'bing-rss': zh ? 'Bing 中文 RSS' : 'Bing CN RSS',
    'gemini-reuse': 'Gemini', tavily: 'Tavily', bocha: zh ? '博查' : 'Bocha',
    brave: 'Brave', searxng: 'SearXNG', keenable: 'Keenable', searchapi: 'SearchApi', 'native-auto': zh ? '跟随主模型' : 'Follow main model',
    unconfigured: zh ? '未配置' : 'Not configured',
  };

  const handleSaveSidecars = async () => {
    if (!state || saving) return;
    onRetry();
    setSaving(true);
    try {
      // Never submit a draft from another accordion or a hidden search credential.
      if (openKey === 'search') {
        await onSaveSidecars({
          version: 1,
          search: {
            mode: searchMode,
            ...(searchMode === 'gemini' || !geminiUpstreamId ? {
              geminiUpstreamId, geminiModel: geminiUpstreamId ? geminiModel : '',
            } : {}),
            ...(searchMode === 'tavily' ? { tavilyApiKey: tavilyKey } : {}),
            ...(searchMode === 'bocha' ? { bochaApiKey: bochaKey } : {}),
            ...(searchMode === 'brave' ? { braveApiKey: braveKey } : {}),
            ...(searchMode === 'searchapi' ? { searchapiApiKey: searchapiKey } : {}),
            ...(searchMode === 'searxng' ? { searxngUrl } : {}),
          },
        });
        searchDraft.reset();
      } else if (openKey === 'image') {
        await onSaveSidecars(imagePatch({ mode: imageMode, upstreamId: imageUpstreamId, model: imageModel }));
        imageDraft.reset();
      } else if (openKey === 'fast') {
        await onSaveSidecars(routingPatch(
          { mode: fastMode, upstreamId: fastUpstreamId, model: fastModel },
          { mode: browserMode, upstreamId: browserUpstreamId, model: browserModel },
          { mode: researchMode, upstreamId: researchUpstreamId, model: researchModel },
        ));
        routingDraft.reset();
      }
    } catch{showSaveError()} finally {
      setSaving(false);
    }
  };

  const handleSaveGuards = async (upstreamId: string, override?: GuardDraft, responsive = false) => {
    const d = override ?? guardDrafts[upstreamId];
    if (!d) return;
    const next = upstreams.map(u => u.id === upstreamId ? withGuardDraft(u, d, responsive) : u);
    await onSaveUpstreams(next);
  };

  const handleTestSearch = async () => {
    const label = eff && searchLabels[eff.search.activeTier];
    if (!label || eff.search.mode !== searchMode) return;
    const notice = searchMode === 'monid'
      ? (zh ? ' 搜索和测试均使用服务商的独立额度，不计入 Dispatch 模型预算。停止等待不会取消已受理的任务。'
        : ' Searches and tests use a separate provider quota outside the Dispatch model budget. Stopping polling does not cancel an accepted run.')
      : '';
    if (!window.confirm((zh ? `将向 ${label} 发送“TypeScript 官网”，可能消耗搜索额度。继续吗？` : `Send “TypeScript official site” to ${label}? This may use your search quota.`) + notice)) return;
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

  const probeOneNetwork = async (u: Upstream) => {
    try {
      const r = await onFetchModels({ upstreamId: u.id, networkMode: u.networkMode ?? 'auto' });
      const netReachable = Boolean(r.ok || r.unsupportedListing);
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
        enabledUpstreams.map(async u => [u.id, {revision:u.removeRevision, ...await probeOneNetwork(u)}] as const),
      );
      setNetResults(Object.fromEntries(entries));
    } finally {
      setNetBenchmarking(false);
    }
  };

  const saveModes = async (changes: NetworkChange[]) => {
    if (!changes.length || netBenchmarking || Object.keys(netRowBusy).length) return;
    setNetRowBusy(Object.fromEntries(changes.map(c=>[c.id,true])));
    try {
      await saveNetwork(changes);
    } finally {
      setNetRowBusy({});
    }
  };

  const handleSetNetworkMode = async (id: string, networkMode: NetworkMode) => {
    const revision = enabledUpstreams.find(u=>u.id===id)?.removeRevision;
    if (revision) await saveModes([{id,revision,networkMode}]);
  };

  const handleApplyAllRecommendedNet = async () => {
    await saveModes(enabledUpstreams.flatMap(u => {
      const networkMode = netResults[u.id]?.advice?.recommended;
      return networkMode && u.removeRevision && networkMode !== (u.networkMode ?? 'auto')
        ? [{id:u.id,revision:u.removeRevision,networkMode}] : [];
    }));
  };

  return (
    <div className="capabilities-deck">
      <div className="cap-group">
        <h2>{zh ? '模型兜底' : 'Model defaults'}</h2>
        <div className="cap-group-surface">
          <FallbackSection key={routes.revision ?? JSON.stringify(routes.fallbacks)} {...{ zh, openKey, toggle, routes, upstreams, capabilities, onSaveRoutes }} />
        </div>
      </div>
      <div className="cap-group">
        <h2>{zh ? '工具服务' : 'Tools'}</h2>
        <div className="cap-group-surface">
          <SearchSection
            {...{geminiUpstreamId,setGeminiUpstreamId,geminiModel,setGeminiModel,upstreams,routes}}
            saved={state?.search}
            zh={zh}
            openKey={openKey}
            toggle={toggle}
            eff={eff}
            searchLabels={searchLabels}
            unavailable={unavailable}
            testingSearch={testingSearch}
            saving={saving}
            changed={searchDraft.changed}
            onCancel={searchDraft.reset}
            searchMode={searchMode}
            setSearchMode={setSearchMode}
            tavilyKey={tavilyKey}
            setTavilyKey={setTavilyKey}
            bochaKey={bochaKey}
            setBochaKey={setBochaKey}
            braveKey={braveKey}
            setBraveKey={setBraveKey}
            searchapiKey={searchapiKey}
            setSearchapiKey={setSearchapiKey}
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
            enabledUpstreams={enabledUpstreams.filter(readyProvider)}
            upstreams={upstreams}
            routes={routes}
            capabilities={capabilities}
            saving={saving}
            changed={imageDraft.changed}
            onCancel={imageDraft.reset}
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
            enabledUpstreams={enabledUpstreams.filter(readyProvider)}
            upstreams={upstreams}
            routes={routes}
            capabilities={capabilities}
            saving={saving}
            changed={routingDraft.changed}
            onCancel={routingDraft.reset}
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
            probingSlot={slotProbe.testing}
            setProbeSelection={slotId => { slotProbe.close(); setProbeSelection(slotId); }}
            handleProbeSlot={() => slotProbe.run(probeSlotId)}
            report={slotProbe.test?.slotId === probeSlotId && slotProbe.test.key === routes.probeKeys?.[probeSlotId] ? slotProbe.test.report : undefined}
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
