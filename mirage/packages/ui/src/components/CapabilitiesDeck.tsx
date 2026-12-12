import {CircleCheck as Positive} from 'lucide-react';
import { resolveBuiltInGuardProfile } from '../../../core/src/sanitizer/thought-guard';
import { useEffect, useState, type ReactNode } from 'react';
import { Prompt } from './Workspace';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Globe,
  ShieldAlert,
  Sparkles,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  IconAttachments,
  IconImageGen,
  IconNetworkRoute,
  IconThoughtGuard,
  IconWebSearch,
} from './MirageIcons';
import ModelSelect, { inferDefaultModelForUpstream } from './ModelSelect';
import type {
  CapabilitySidecarsState,
  FetchModelsResult,
  ModelCapabilityRecord,
  NetworkAdvice,
  NetworkMode,
  ProbeResult,
  Routes,
  Upstream,
  WebSearchTestResult,
} from '../api/client';
import { useI18n } from '../i18n';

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
  onGetMcpStatus?: () => Promise<{ installed: boolean; mcpConfigPath: string; serverUrl: string }>;
  onInstallMcp?: () => Promise<{ installed: boolean; mcpConfigPath: string; serverUrl: string }>;
  onGoUpstreams: () => void;
}

type SectionKey = 'search' | 'image' | 'guard' | 'network' | 'fast' | 'attachments';

function CapabilityHeader({
  section, icon, title, description, status, active, action, expanded, onToggle,
}: {
  section: SectionKey;
  icon: ReactNode;
  title: string;
  description: string;
  status: string;
  active?: boolean;
  action?: ReactNode;
  expanded: boolean;
  onToggle: (key: SectionKey) => void;
}) {
  const id = 'cap-' + section;
  return (
    <div className="cap-accordion-head">
      <button
        id={section === 'image' ? 'image-tools' : id + '-toggle'}
        type="button"
        className="cap-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-describedby={id + '-status'}
        onClick={() => onToggle(section)}
      >
        <span className="cap-icon-box" aria-hidden="true">{icon}</span>
        <span className="cap-head-text">
          <strong>{title}</strong>
          <small>{description}</small>
        </span>
      </button>
      <span id={id + '-status'} className={'cap-status' + (active ? ' active' : '')}>{status}</span>
      {action}
      <ChevronDown size={16} aria-hidden="true" className={'cap-chevron' + (expanded ? ' open' : '')} />
    </div>
  );
}

function searchQualityInfo(provider: string, zh: boolean): {
  label: string;
  tone: 'green' | 'amber' | 'blue';
  hint: string;
} {
  if (provider === 'gemini' || provider === 'tavily' || provider === 'bocha' || provider === 'brave') {
    return {
      label: zh ? '高质量（专业检索）' : 'High Quality (Dedicated API)',
      tone: 'green',
      hint: zh ? '支持结构化摘要与高精度来源引用。' : 'Structured snippets with high-precision citations.',
    };
  }
  if (provider === 'searxng') {
    return {
      label: zh ? '中高质量（自建聚合）' : 'Medium-High (Self-hosted)',
      tone: 'blue',
      hint: zh ? '来自你的 SearXNG 聚合实例。' : 'Results from your SearXNG instance.',
    };
  }
  return {
    label: zh ? '基础质量（免 Key 兜底）' : 'Basic Quality (Zero-Key Fallback)',
    tone: 'amber',
    hint: zh
      ? '当前使用 Bing 中文 RSS 免 Key 兜底，已可正常联网；填入免费的 Tavily 或博查 Key 可升级为高精度检索。'
      : 'Using zero-key Bing CN RSS fallback. Add a free Tavily or Bocha key to upgrade retrieval quality.',
  };
}

const GUARD_PRESETS = [
  { id: 'short', chars: 16000, sec: 60 },
  { id: 'standard', chars: 28000, sec: 60 },
  { id: 'strict', chars: 12000, sec: 35 },
  { id: 'relaxed', chars: 60000, sec: 120 },
  { id: 'off', chars: 0, sec: 0 },
] as const;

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
  onGetMcpStatus,
  onInstallMcp,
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
  const [mcpInstalled, setMcpInstalled] = useState(false);
  const [mcpInstalling, setMcpInstalling] = useState(false);

  useEffect(() => {
    if (!onGetMcpStatus) return;
    void onGetMcpStatus().then(r => setMcpInstalled(Boolean(r.installed))).catch(() => {});
  }, [onGetMcpStatus]);

  const handleInstallMcp = async () => {
    if (!onInstallMcp) return;
    onRetry();setMcpInstalling(true);
    try {
      const res = await onInstallMcp();
      setMcpInstalled(Boolean(res.installed));
    } catch{showSaveError()} finally {
      setMcpInstalling(false);
    }
  };

  // Web Search Test Modal state
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchModal, setSearchModal] = useState<{ result?: WebSearchTestResult; error?: string } | null>(null);

  // Guard thresholds per upstream
  const [guardDrafts, setGuardDrafts] = useState<Record<string, { maxThoughtChars: number; streamIdleTimeoutSec: number }>>({});

  // Network Direct vs System Proxy benchmark state
  const [netBenchmarking, setNetBenchmarking] = useState(false);
  const [netRowBusy, setNetRowBusy] = useState<Record<string, boolean>>({});
  const [netResults, setNetResults] = useState<Record<string, { ok: boolean; latencyMs: number; advice?: NetworkAdvice; error?: string; note?: string }>>({});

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
    const next: Record<string, { maxThoughtChars: number; streamIdleTimeoutSec: number }> = {};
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

  const handleSaveGuards = async (upstreamId: string, override?: { maxThoughtChars?: number; streamIdleTimeoutSec?: number }, responsive = false) => {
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
      <section className="cap-accordion">
        <CapabilityHeader
          section="search"
          expanded={openKey === 'search'}
          onToggle={toggle}
          icon={<IconWebSearch size={18} />}
          title={zh ? '联网搜索' : 'Web search'}
          description={zh ? '选择搜索引擎，配置密钥与自建服务' : 'Choose a search service and configure access keys'}
          status={eff ? searchLabels[eff.search.activeTier] ?? eff.search.activeTier : unavailable}
          active={!!eff && eff.search.activeTier !== 'off'}
          action={
            <button type="button" className="secondary-button" disabled={testingSearch} onClick={() => void handleTestSearch()}>
              {testingSearch ? (zh ? '测试中…' : 'Testing…') : (zh ? '测试连通性' : 'Test search')}
            </button>
          }
        />
        {openKey === 'search' && (
          <div className="cap-accordion-body" id="cap-search">
            {eff && (
              <p className="muted">
                {zh ? `当前使用「${eff.search.activeLabel}」。连通性测试使用已保存的配置。`
                  : `Testing uses the saved configuration (${searchLabels[eff.search.activeTier] ?? eff.search.activeTier}).`}
              </p>
            )}
            <div className="form-grid">
              <label className="full">
                {zh ? '搜索策略' : 'Search Strategy'}
                <select value={searchMode} onChange={e => setSearchMode(e.target.value)}>
                  <option value="auto">{zh ? '自动选择可用的搜索服务（推荐）' : 'Auto Cascade (Recommended)'}</option>
                  <option value="gemini">{zh ? '优先复用 Gemini 原生搜索' : 'Prefer Gemini Native'}</option>
                  <option value="tavily">Tavily Search API</option>
                  <option value="bocha">{zh ? '博查 Bocha AI Search（国内直连）' : 'Bocha AI Search (CN Direct)'}</option>
                  <option value="brave">Brave Search API</option>
                  <option value="searxng">SearXNG</option>
                  <option value="bing-rss">{zh ? 'Bing 中文 RSS（免 Key 大陆直连）' : 'Bing CN RSS (Zero-Key)'}</option>
                  <option value="off">{zh ? '关闭' : 'Off'}</option>
                </select>
              </label>
              <label>
                {zh ? 'Tavily API Key（可选）' : 'Tavily API Key (Optional)'}
                <input type="password" placeholder="tvly-..." value={tavilyKey} onChange={e => setTavilyKey(e.target.value)} />
              </label>
              <label>
                {zh ? '博查 Bocha API Key（可选）' : 'Bocha API Key (Optional)'}
                <input type="password" placeholder="sk-..." value={bochaKey} onChange={e => setBochaKey(e.target.value)} />
              </label>
              <label>
                {zh ? 'Brave API Key（可选）' : 'Brave API Key (Optional)'}
                <input type="password" placeholder="BSA..." value={braveKey} onChange={e => setBraveKey(e.target.value)} />
              </label>
              <label>
                {zh ? '自建 SearXNG 地址（可选）' : 'SearXNG URL (Optional)'}
                <input placeholder="https://searx.example.com" value={searxngUrl} onChange={e => setSearxngUrl(e.target.value)} />
              </label>
            </div>

            <div className="cap-footer-bar">
              <div className="cap-links-row">
                <span className="muted" style={{ fontSize: 12 }}>{zh ? '获取免费额度：' : 'Get free quota:'}</span>
                <a className="ext-pill" href="https://app.tavily.com" target="_blank" rel="noreferrer">
                  <span>Tavily Search API</span>
                  <ExternalLink size={11} />
                </a>
                <a className="ext-pill" href="https://open.bochaai.com" target="_blank" rel="noreferrer">
                  <span>{zh ? '博查 Bocha · 国内直连' : 'Bocha · CN Direct'}</span>
                  <ExternalLink size={11} />
                </a>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="secondary-button" disabled={testingSearch} onClick={() => void handleTestSearch()}>
                  <Zap size={13} />
                  <span>{testingSearch ? (zh ? '检测中…' : 'Testing…') : (zh ? '测试 Web Search 连通性' : 'Test Web Search')}</span>
                </button>
                <button type="button" className="primary-button" disabled={saving} onClick={() => void handleSaveSidecars()}>
                  {saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存配置' : 'Save')}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      <section className="cap-accordion">
        <CapabilityHeader
          section="image"
          expanded={openKey === 'image'}
          onToggle={toggle}
          icon={<IconImageGen size={18} />}
          title={zh ? '图片生成' : 'Image generation'}
          description={zh ? '指定生图模型，接入 Antigravity MCP' : 'Choose an image model and connect Antigravity MCP'}
          status={!eff ? unavailable : eff.image.mode === 'off' ? off
            : eff.image.ready ? eff.image.resolvedUpstreamName || (zh ? '已就绪' : 'Ready')
            : (zh ? '未配置' : 'Not configured')}
          active={eff?.image.ready}
        />
        {openKey === 'image' && (
          <div className="cap-accordion-body" id="cap-image">
            {!eff?.image.ready && imageMode !== 'off' && (
              <div className="cap-guide-box">
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <ShieldAlert size={15} style={{ color: 'var(--warn)', flex: 'none', marginTop: 2 }} />
                  <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                    {zh ? '添加支持生图的供应商，或在下方手动指定现有供应商和模型。'
                      : 'Add an image provider or choose an existing provider and model below.'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button type="button" className="secondary-button" style={{ padding: '5px 10px', fontSize: 11.5 }} onClick={onGoUpstreams}>
                    <span>{zh ? '去「供应商」添加生图渠道' : 'Add Provider'}</span>
                    <ArrowRight size={12} />
                  </button>
                  <a className="ext-pill" href="https://platform.agnes-ai.com" target="_blank" rel="noreferrer">
                    <span>{zh ? 'Agnes AI · 免费免绑卡生图' : 'Agnes AI · Free Image API'}</span>
                    <ExternalLink size={11} />
                  </a>
                  <a className="ext-pill" href="https://cloud.siliconflow.cn" target="_blank" rel="noreferrer">
                    <span>{zh ? '硅基流动 · 免费 FLUX' : 'SiliconFlow · Free FLUX'}</span>
                    <ExternalLink size={11} />
                  </a>
                  <a className="ext-pill" href="https://www.modelscope.cn" target="_blank" rel="noreferrer">
                    <span>{zh ? '魔搭 ModelScope · 免费额度' : 'ModelScope · Free Tier'}</span>
                    <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            )}

            <div className="form-grid">
              <label className={imageMode === 'custom' ? '' : 'full'}>
                {zh ? '生图分流策略' : 'Image Routing Mode'}
                <select value={imageMode} onChange={e => setImageMode(e.target.value)}>
                  <option value="auto">{zh ? '自动识别可用的生图供应商（推荐）' : 'Auto Reuse (Recommended)'}</option>
                  <option value="custom">{zh ? '手动指定供应商与生图模型' : 'Custom Provider & Model'}</option>
                  <option value="off">{zh ? '关闭拦截（直接透传给主模型）' : 'Off'}</option>
                </select>
              </label>
              {imageMode === 'custom' && (
                <>
                  <label>
                    {zh ? '选择已添加的供应商' : 'Select Provider'}
                    <select value={imageUpstreamId} onChange={e => {
                      const uid = e.target.value;
                      setImageUpstreamId(uid);
                      setImageModel(inferDefaultModelForUpstream(uid, upstreams, routes, 'image', capabilities));
                    }}>
                      <option value="">{zh ? '请选择供应商' : 'Select provider'}</option>
                      {enabledUpstreams.map(u => <option key={u.id} value={u.id}>{u.name} ({u.protocol})</option>)}
                    </select>
                  </label>
                  <label className="full">
                    {zh ? '生图模型' : 'Image Model'}
                    <ModelSelect
                      upstreamId={imageUpstreamId}
                      upstreams={upstreams}
                      routes={routes}
                      value={imageModel}
                      onChange={setImageModel}
                      allowEmptyDefault
                      emptyDefaultLabel={zh ? '自动匹配该供应商默认生图模型' : 'Auto default image model'}
                      placeholder="agnes-image-2.1-flash / black-forest-labs/FLUX.1-schnell / gpt-image-1"
                      zh={zh}
                    />
                  </label>
                </>
              )}
            </div>

            <div className="cap-footer-bar">
              <span className="muted" style={{ fontSize: 12 }}>
                {eff?.image.mode === 'off'
                  ? (zh ? '生图请求将交给主模型。' : 'Image requests go to the primary model.')
                  : eff?.image.ready
                  ? (zh ? `当前生效：${eff.image.resolvedUpstreamName} · ${eff.image.resolvedModel}` : `Active: ${eff.image.resolvedUpstreamName} · ${eff.image.resolvedModel}`)
                  : (zh ? '未配置生图服务时，调用 generate_image 会返回配置指引。' : 'Gracefully returns guidance when unconfigured.')}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {onInstallMcp && (
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={mcpInstalling}
                    onClick={() => void handleInstallMcp()}
                  >
                    {mcpInstalling
                      ? (zh ? '接入中…' : 'Installing…')
                      : mcpInstalled
                        ? (zh ? '已接入 Antigravity MCP' : 'Antigravity MCP Ready')
                        : (zh ? '接入 Antigravity MCP' : 'Install Antigravity MCP Tool')}
                  </button>
                )}
                <button type="button" className="primary-button" disabled={saving} onClick={() => void handleSaveSidecars()}>
                  {saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存生图设置' : 'Save Image Settings')}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
        </div>
      </div>

      <div className="cap-group">
        <h2>{zh ? '连接与稳定性' : 'Connectivity & reliability'}</h2>
        <div className="cap-group-surface">
      <section className="cap-accordion">
        <CapabilityHeader
          section="guard"
          expanded={openKey === 'guard'}
          onToggle={toggle}
          icon={<IconThoughtGuard size={18} />}
          title={zh ? '思考与断流守护' : 'Thinking & stream guard'}
          description={zh ? '限制重复推理，设置超时和中断后的处理方式' : 'Set thinking limits, timeouts and recovery behavior'}
          status={!enabledUpstreams.length ? noProviders
            : zh ? `已守护 ${guardedCount} / ${enabledUpstreams.length}` : `Guarding ${guardedCount} / ${enabledUpstreams.length}`}
          active={guardedCount > 0}
        />
        {openKey === 'guard' && (
          <div className="cap-accordion-body" id="cap-guard">
            <p className="muted">
              {zh ? '选择策略立即生效。手动修改上限后，请在该行保存。接续和工具纠错最多追加一次请求，可能产生费用。'
                : 'Presets apply immediately. Save manual limits per row. Continuation or tool correction may incur one extra request.'}
            </p>
            <details className="cap-help">
              <summary>{zh ? '高级说明 · 自动档、动态响应与接续上限' : 'Advanced · presets and continuation limits'}</summary>
              <div className="cap-compat-grid">
                <div className="cap-compat-item">
                  <Sparkles size={14} style={{ color: 'var(--warn)', flex: 'none', marginTop: 1 }} />
                  <div>
                    <strong>{zh ? '高风险长思考模型（自动严格档）' : 'Unbounded-Thinking Models (Auto Strict)'}</strong>
                    <small className="muted">
                      {zh
                        ? 'MiniMax、豆包、DeepSeek R1 等默认 12,000 字，断流超时 35 秒。重复推理会提前触发接续。'
                        : 'MiniMax, Doubao and R1 default to 12K characters and 35 s idle. Repetition can trigger earlier continuation.'}
                    </small>
                  </div>
                </div>
                <div className="cap-compat-item">
                  <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none', marginTop: 1 }} />
                  <div>
                    <strong>{zh ? '通用模型（自动标准档）' : 'General Models (Auto Standard)'}</strong>
                    <small className="muted">
                      {zh
                        ? '默认 28,000 字，断流超时 60 秒。高强度工具任务在输出额度允许时可用 56,000 字。手动上限优先，接续可能额外计费。'
                        : '28K characters and 60 s idle. High-effort tool tasks allow 56K if the output budget permits. Manual limits take priority. Continuations may cost extra.'}
                    </small>
                  </div>
                </div>
              </div>

              <p className="muted">
                {zh ? '接续与工具纠错合计最多追加一次，可能额外计费。接续最长 60 秒，普通任务最多 2,048 个输出 token，高强度任务最多 4,096 个，原有较低上限优先。'
                  : 'One extra generation at most for continuation or tool correction. Charges may apply. Continuations allow 60 s and up to 2,048 output tokens, or 4,096 for high effort. Lower limits take priority.'}
              </p>
              <p className="muted">{zh
                ? '动态响应按任务选择上限。低强度、常规工具或短输出任务为 16K 字 / 60 秒，常规推理为 28K / 120 秒，高强度工具任务在输出额度至少为 16,384 token 时为 56K / 180 秒。严格档最多 12K / 60 秒。时间从首个思考片段起算，收到后续片段时检查。断流单独计时。'
                : 'Responsive limits are 16K chars / 60s for low effort, short outputs or routine tool use, 28K / 120s for standard reasoning, and 56K / 180s for high-effort tools with at least 16,384 output tokens. Strict models stay at 12K / 60s. Time is checked on frames after thinking starts. Idle timeout is separate.'}</p>
            </details>
            {enabledUpstreams.length === 0 ? (
              <div className="cap-empty">
                <span className="muted">{noProviders}</span>
                <button className="secondary-button" onClick={onGoUpstreams}>{zh ? '管理供应商' : 'Manage providers'}</button>
              </div>
            ) : (
              <div className="guard-table">
                <div className="guard-table-head">
                  <span>{zh ? '供应商' : 'Provider'}</span>
                  <span>{zh ? '守护策略' : 'Strategy'}</span>
                  <span>{zh ? '思考上限' : 'Max Thought'}</span>
                  <span>{zh ? '断流超时' : 'Idle Timeout'}</span>
                  <span style={{ textAlign: 'right' }}>{zh ? '状态' : 'Status'}</span>
                </div>
                {enabledUpstreams.map(u => {
                  const isCustom = u.maxThoughtChars !== undefined || u.streamIdleTimeoutMs !== undefined;
                  const profile = resolveBuiltInGuardProfile(u.defaultModel ?? '', u.baseUrl);
                  const autoStrict = profile.tier === 'strict';
                  const defChars = profile.maxThoughtChars;
                  const defSec = profile.streamIdleTimeoutMs / 1000;
                  const responsive = u.thoughtPolicy === 'responsive' && u.maxThoughtChars === undefined;
                  const savedChars = u.maxThoughtChars ?? defChars;
                  const savedSec = Math.round((u.streamIdleTimeoutMs ?? defSec * 1000) / 1000);
                  const d = guardDrafts[u.id] ?? { maxThoughtChars: savedChars, streamIdleTimeoutSec: savedSec };
                  const dirty = d.maxThoughtChars !== savedChars || d.streamIdleTimeoutSec !== savedSec;

                  const matchedPreset = responsive ? 'responsive' : !isCustom
                    ? 'auto'
                    : GUARD_PRESETS.find(p => p.chars === d.maxThoughtChars && p.sec === d.streamIdleTimeoutSec)?.id ?? 'custom';

                  const onPresetChange = (val: string) => {
                    if (val === 'auto' || val === 'responsive') {
                      setGuardDrafts(prev => ({ ...prev, [u.id]: { maxThoughtChars: defChars, streamIdleTimeoutSec: defSec } }));
                      void handleSaveGuards(u.id, { maxThoughtChars: undefined, streamIdleTimeoutSec: undefined }, val === 'responsive');
                      return;
                    }
                    const p = GUARD_PRESETS.find(x => x.id === val);
                    if (!p) return;
                    const nextVal = { maxThoughtChars: p.chars, streamIdleTimeoutSec: p.sec };
                    setGuardDrafts(prev => ({ ...prev, [u.id]: nextVal }));
                    void handleSaveGuards(u.id, nextVal);
                  };

                  return (
                    <div key={u.id} className="guard-table-row">
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {u.name}
                        </strong>
                        <span className="muted" style={{ fontSize: 10.5 }}>
                          {responsive ? (zh ? '按任务调整字符与时间' : 'Task-based length and time') : isCustom
                            ? (zh ? '手动覆写' : 'Custom override')
                            : autoStrict
                              ? (zh ? '自动匹配：严格档' : 'Auto: Strict')
                              : (zh ? '自动匹配：按任务调整' : 'Auto: Adaptive')}
                        </span>
                      </div>

                      <select
                        aria-label={zh ? `${u.name} 守护策略` : `${u.name} guard preset`}
                        value={matchedPreset}
                        onChange={e => onPresetChange(e.target.value)}
                        style={{ padding: '5px 26px 5px 8px', fontSize: 11.5 }}
                      >
                        <option value="auto">{zh ? `自动推荐 (${autoStrict ? '12K/35s' : '28–56K/60s'})` : 'Auto (Recommended)'}</option>
                        <option value="responsive">{zh ? '动态响应（按任务）' : 'Responsive by task'}</option>
                        <option value="short">{zh ? '快速收敛 (16K / 60s)' : 'Short thinking (16K / 60s)'}</option>
                        <option value="standard">{zh ? '标准守护 (28K / 60s)' : 'Standard (28K / 60s)'}</option>
                        <option value="strict">{zh ? '严格防空转 (12K / 35s)' : 'Strict (12K / 35s)'}</option>
                        <option value="relaxed">{zh ? '宽松长思考 (60K / 120s)' : 'Relaxed (60K / 120s)'}</option>
                        <option value="off">{zh ? '关闭拦截 (0)' : 'Off (0)'}</option>
                        {matchedPreset === 'custom' && <option value="custom">{zh ? '自定义数值' : 'Custom'}</option>}
                      </select>

                      {responsive ? <span className="tabular-nums">{autoStrict ? '12K' : '16–56K'}</span> : <div className="guard-num-field">
                        <input
                          type="number"
                          min={0}
                          step={2000}
                          aria-label={zh ? `${u.name} 思考上限字符` : `${u.name} max thought chars`}
                          value={d.maxThoughtChars}
                          onChange={e => setGuardDrafts(prev => ({ ...prev, [u.id]: { ...d, maxThoughtChars: Number(e.target.value) } }))}
                        />
                        <span>{zh ? '字' : 'ch'}</span>
                      </div>}

                      <div className="guard-num-field">
                        <input
                          type="number"
                          min={0}
                          step={5}
                          disabled={responsive}
                          aria-label={zh ? `${u.name} 断流超时秒` : `${u.name} idle timeout seconds`}
                          value={d.streamIdleTimeoutSec}
                          onChange={e => setGuardDrafts(prev => ({ ...prev, [u.id]: { ...d, streamIdleTimeoutSec: Number(e.target.value) } }))}
                        />
                        <span>{zh ? '秒' : 's'}</span>
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        {dirty ? (
                          <button
                            type="button"
                            className="primary-button"
                            style={{ padding: '4px 10px', fontSize: 11 }}
                            onClick={() => void handleSaveGuards(u.id)}
                          >
                            {zh ? '保存' : 'Save'}
                          </button>
                        ) : (
                          <span className={'mini-tag ' + (d.maxThoughtChars === 0 && d.streamIdleTimeoutSec === 0 ? '' : autoStrict && !isCustom ? 'amber' : 'green')}>
                            {d.maxThoughtChars === 0 && d.streamIdleTimeoutSec === 0 ? (zh ? '已关闭' : 'Off') : (zh ? '已生效' : 'Active')}
                          </span>
                        )}
                      </div>
                      <div className="guard-continuation">
                        <label>
                          {zh ? '触发后' : 'On interruption'}
                          <select
                            aria-label={zh ? `${u.name} 触发后` : `${u.name} on interruption`}
                            value={u.continuationMode ?? 'conservative'}
                            disabled={saving || dirty}
                            onChange={async e => {
                              const continuationMode = e.target.value as Upstream['continuationMode'];
                              setSaving(true);
                              try {
                                await onSaveUpstreams(upstreams.map(item => item.id === u.id ? { ...item, continuationMode } : item));
                              } finally { setSaving(false); }
                            }}
                          >
                            <option value="conservative">{zh ? '稳妥处理（默认）' : 'Conservative (default)'}</option>
                            <option value="quick">{zh ? '尽快收尾' : 'Finish quickly'}</option>
                            <option value="adaptive">{zh ? '自动判断（试用）' : 'Adaptive (preview)'}</option>
                            <option value="off">{zh ? '不追加请求' : 'No extra request'}</option>
                          </select>
                        </label>
                        <small className="muted">
                          {dirty ? (zh ? '请先保存上限。' : 'Save limits first.')
                            : u.continuationMode === 'off'
                              ? (zh ? '不自动接续或纠正工具参数。' : 'No continuation or argument correction.')
                              : !u.continuationMode || u.continuationMode === 'conservative'
                                ? (zh ? '输出额度耗尽时停止。重复推理、达到字符上限或思考时限时最多收尾一次。' : 'Stop on output exhaustion. Retry once for repetition or a thinking limit.')
                                : u.continuationMode === 'adaptive'
                                  ? (zh ? '额度允许时保留有限推理，仍可能无法完成。' : 'Allow limited reasoning when possible. Completion is not guaranteed.')
                                  : (zh ? '请求模型直接作答。复杂计算可能出错。' : 'Request a direct answer. Complex calculations may be unreliable.')}
                          {u.continuationMode !== 'off' && !dirty && (zh
                            ? ' 可识别的 Desktop 工具任务优先交还客户端接续。连续三次中断且没有新回执时暂停。'
                            : ' Recognized Desktop tool tasks resume in the client. Three interruptions without new results pause the task.')}
                        </small>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="cap-accordion">
        <CapabilityHeader
          section="network"
          expanded={openKey === 'network'}
          onToggle={toggle}
          icon={<IconNetworkRoute size={18} />}
          title={zh ? '网络与代理' : 'Network & proxy'}
          description={zh ? '按供应商选择直连或系统代理' : 'Choose a direct connection or system proxy per provider'}
          status={networkStatus || noProviders}
          action={
            <button
              type="button"
              className="secondary-button"
              disabled={netBenchmarking || !enabledUpstreams.length}
              onClick={() => { setOpenKey('network'); void handleNetBenchmarkAll(); }}
            >
              {netBenchmarking ? (zh ? '测速中…' : 'Testing…') : (zh ? '对比测速' : 'Benchmark')}
            </button>
          }
        />
        {openKey === 'network' && (
          <div className="cap-accordion-body" id="cap-network">
            <details className="cap-help">
              <summary>{zh ? '如何选择直连或系统代理？' : 'When should I use a proxy?'}</summary>
              <div className="cap-compat-grid">
                <div className="cap-compat-item">
                  <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none', marginTop: 1 }} />
                  <div>
                    <strong>{zh ? '什么时候选「强制直连」？' : 'When to use Direct?'}</strong>
                    <small className="muted">
                      {zh
                        ? 'DeepSeek、火山方舟、智谱、MiniMax、硅基流动等国内接口——绕开本机代理，避免被节点阻断或平白多绕一圈超高延迟。'
                        : 'Domestic endpoints (DeepSeek, Volcengine, Zhipu, MiniMax) — bypasses proxy to avoid blocks & extra latency.'}
                    </small>
                  </div>
                </div>
                <div className="cap-compat-item">
                  <Globe size={14} style={{ color: 'var(--accent)', flex: 'none', marginTop: 1 }} />
                  <div>
                    <strong>{zh ? '什么时候选「本机系统代理」？' : 'When to use System Proxy?'}</strong>
                    <small className="muted">
                      {zh
                        ? 'Google Gemini、OpenAI、Anthropic、Agnes 等海外接口——自动读取 macOS / Windows 系统代理，无需开启全局 TUN。'
                        : 'Overseas APIs (Gemini, OpenAI, Anthropic) — automatically uses OS HTTP/HTTPS proxy without TUN.'}
                    </small>
                  </div>
                </div>
              </div>
            </details>
            {enabledUpstreams.length === 0 ? (
              <div className="cap-empty">
                <span className="muted">{noProviders}</span>
                <button className="secondary-button" onClick={onGoUpstreams}>{zh ? '管理供应商' : 'Manage providers'}</button>
              </div>
            ) : (
              <>
                <div className="guard-table">
                  <div className="guard-table-head">
                    <span>{zh ? '供应商' : 'Provider'}</span>
                    <span>{zh ? '出站网络模式' : 'Outbound Mode'}</span>
                    <span>{zh ? '直连延迟' : 'Direct RTT'}</span>
                    <span>{zh ? '代理延迟' : 'Proxy RTT'}</span>
                    <span style={{ textAlign: 'right' }}>{zh ? '建议' : 'Advice'}</span>
                  </div>
                  {enabledUpstreams.map(u => {
                    const mode: NetworkMode = u.networkMode ?? 'auto';
                    const res = netResults[u.id];
                    const adv = res?.advice;
                    const needsSwitch = Boolean(adv?.recommended && adv.recommended !== mode);
                    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u.baseUrl);
                    return (
                      <div key={u.id} className="guard-table-row">
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ display: 'block', fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {u.name}
                          </strong>
                          <span className="muted" style={{ fontSize: 10.5, display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {u.baseUrl}
                          </span>
                        </div>

                        <select
                          aria-label={zh ? `${u.name} 出站网络模式` : `${u.name} network mode`}
                          value={mode}
                          onChange={e => void handleSetNetworkMode(u.id, e.target.value as NetworkMode)}
                          style={{ padding: '5px 26px 5px 8px', fontSize: 11.5 }}
                        >
                          <option value="auto">{zh ? '自动（默认）' : 'Auto (Default)'}</option>
                          <option value="direct">{zh ? '强制直连（绕过代理）' : 'Direct (Bypass Proxy)'}</option>
                          <option value="system-proxy">{zh ? '本机系统代理（免 TUN）' : 'System Proxy (No TUN)'}</option>
                        </select>

                        <span className="tabular-nums" style={{ fontSize: 11.5, color: adv ? (adv.directOk ? 'var(--ok)' : 'var(--danger)') : (res?.ok ? 'var(--ok)' : 'var(--muted)') }}>
                          {adv ? (adv.directOk ? `${adv.directMs ?? '—'}ms` : (zh ? '不可达' : 'Fail')) : (res ? `${res.latencyMs}ms` : '—')}
                        </span>

                        <span className="tabular-nums" style={{ fontSize: 11.5, color: adv ? (adv.proxyOk ? 'var(--accent)' : 'var(--danger)') : 'var(--muted)' }}>
                          {adv
                            ? (adv.proxyOk ? `${adv.proxyMs ?? '—'}ms` : (zh ? '不可达' : 'Fail'))
                            : isLocal
                              ? (zh ? '本地免代理' : 'Localhost')
                              : res
                                ? (zh ? '未检出系统代理' : 'No OS proxy')
                                : '—'}
                        </span>

                        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                          {netRowBusy[u.id] ? (
                            <span className="mini-tag">{zh ? '重测中…' : 'Testing…'}</span>
                          ) : needsSwitch && adv?.recommended ? (
                            <button
                              type="button"
                              className="primary-button"
                              style={{ padding: '4px 8px', fontSize: 11 }}
                              onClick={() => void handleSetNetworkMode(u.id, adv.recommended!)}
                            >
                              {adv.recommended === 'direct' ? (zh ? '切直连' : 'Direct') : (zh ? '切代理' : 'Proxy')}
                            </button>
                          ) : res ? (() => {
                            const authCode = !res.ok && res.error ? /\b(401|403)\b/.exec(res.error)?.[1] : undefined;
                            const label = res.ok
                              ? (zh ? '正常' : 'OK')
                              : authCode
                                ? (zh ? `密钥失效 (${authCode})` : `Auth ${authCode}`)
                                : (zh ? '不可达' : 'Unreachable');
                            const tip = res.note || res.error || (res.ok
                              ? (zh ? '当前链路连通正常' : 'Network reachable')
                              : authCode
                                ? (zh ? `网络已连通（${res.latencyMs}ms），但上游返回 HTTP ${authCode}，请检查或更换 API 密钥` : `Network reachable (${res.latencyMs}ms), but upstream returned HTTP ${authCode} — check or renew API key`)
                                : (zh ? '当前网络不可达，请尝试切换直连或系统代理并核对地址/密钥' : 'Unreachable — try switching direct/proxy or check URL/key'));
                            return (
                              <span
                                className={'mini-tag ' + (res.ok ? 'green' : authCode ? 'amber' : 'error')}
                                data-tooltip={tip}
                              >
                                {label}
                              </span>
                            );
                          })() : (
                            <span className="muted" style={{ fontSize: 12 }}>—</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {Object.entries(netResults).some(([id, r]) => r.advice && r.advice.recommended !== (upstreams.find(u => u.id === id)?.networkMode ?? 'auto')) && (
                  <div className="cap-footer-bar">
                    <span className="muted" style={{ fontSize: 12 }}>
                      {zh ? '检测到更优出站链路，可一键应用全部推荐模式。' : 'Faster routes detected; apply all recommendations in one click.'}
                    </span>
                    <button type="button" className="primary-button" onClick={() => void handleApplyAllRecommendedNet()}>
                      {zh ? '一键全部应用推荐' : 'Apply All Recommended'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </section>
        </div>
      </div>

      <div className="cap-group">
        <h2>{zh ? '模型分流与实测' : 'Routing & model tests'}</h2>
        <div className="cap-group-surface">
      {(() => {
        const activeSubCount = [eff?.subagents?.browser?.ready, eff?.subagents?.research?.ready, eff?.fast?.ready].filter(Boolean).length;
        const browserEffectiveModel = browserModel || enabledUpstreams.find(u => u.id === browserUpstreamId)?.defaultModel || '';
        const browserCap = capabilities.find(c => c.upstreamId === browserUpstreamId && (!browserEffectiveModel || c.model === browserEffectiveModel));
        const browserLikelyTextOnly = browserMode === 'custom' && Boolean(browserUpstreamId) && (
          browserCap?.supportsImages === false ||
          (!browserCap && /deepseek-(chat|reasoner|v3|v4|r1)|qwen.*coder/i.test(browserEffectiveModel))
        );
        return (
      <section className="cap-accordion">
        <CapabilityHeader
          section="fast"
          expanded={openKey === 'fast'}
          onToggle={toggle}
          icon={<Zap size={18} />}
          title={zh ? '子代理与后台任务' : 'Subagents & background tasks'}
          description={zh ? '为浏览器、代码调研和轻量任务分配模型' : 'Assign models to browsing, research and utility tasks'}
          status={!eff ? unavailable : activeSubCount
            ? (zh ? `已分流 ${activeSubCount} / 3` : `${activeSubCount} / 3 routed`)
            : (zh ? '跟随主模型' : 'Using primary')}
          active={activeSubCount > 0}
        />
        {openKey === 'fast' && (
          <div className="cap-accordion-body" id="cap-fast">
            {/* Sub-panel A: Browser Subagent */}
            <div className="cap-subpanel" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
                <div>
                  <strong style={{ fontSize: 12.5 }}>{zh ? '浏览器子代理（browser）' : 'Browser Subagent (browser)'}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{zh ? '优先选择支持截图的视觉模型，保留原生浏览器和人工接管。' : 'Use a vision model for screenshots in the native browser.'}</div>
                </div>
                <span className={'mini-tag ' + (eff?.subagents?.browser?.ready ? 'green' : '')}>
                  {eff?.subagents?.browser?.ready ? (zh ? eff.subagents.browser.activeLabel : eff.subagents.browser.activeLabel.replace(/^已启用/, 'Enabled')) : (zh ? '视觉推荐' : 'Vision')}
                </span>
              </div>
              <div className="form-grid">
                <label className={browserMode === 'custom' ? '' : 'full'}>
                  {zh ? '分流策略' : 'Routing Mode'}
                  <select value={browserMode} onChange={e => setBrowserMode(e.target.value)}>
                    <option value="off">{zh ? '跟随当前主模型（默认）' : 'Follow Primary Model (Default)'}</option>
                    <option value="custom">{zh ? '指定视觉模型（失败时使用主模型）' : 'Vision model with fallback to primary'}</option>
                  </select>
                </label>
                {browserMode === 'custom' && (
                  <>
                    <label>
                      {zh ? '供应商' : 'Provider'}
                      <select value={browserUpstreamId} onChange={e => {
                        const uid = e.target.value;
                        setBrowserUpstreamId(uid);
                        setBrowserModel(inferDefaultModelForUpstream(uid, upstreams, routes, 'vision', capabilities));
                      }}>
                        <option value="">{zh ? '请选择已启用的供应商' : 'Select provider'}</option>
                        {enabledUpstreams.map(u => <option key={u.id} value={u.id}>{u.name} ({u.protocol})</option>)}
                      </select>
                    </label>
                    <label className="full">
                      {zh ? '视觉模型' : 'Vision Model'}
                      <ModelSelect
                        upstreamId={browserUpstreamId}
                        upstreams={upstreams}
                        routes={routes}
                        value={browserModel}
                        onChange={setBrowserModel}
                        allowEmptyDefault
                        placeholder="mimo-v2.6-pro / gemini-2.5-flash / gpt-4o"
                        zh={zh}
                      />
                    </label>
                  </>
                )}
              </div>
              {browserLikelyTextOnly && (
                <div className="drift-alert" style={{ marginTop: 8, marginBottom: 0 }}>
                  <span>{zh ? '提示：浏览器子代理每轮都会传入高分辨率网页截图，当前所选模型可能不支持原生视觉，建议更换为支持看图的模型（如 MiMo / Gemini Flash / GPT-4o）。' : 'Heads up: browser subagent sends screenshots every turn, and the selected model may be text-only. Prefer a vision-capable model.'}</span>
                </div>
              )}
            </div>

            {/* Sub-panel B: Research Subagent */}
            <div className="cap-subpanel" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
                <div>
                  <strong style={{ fontSize: 12.5 }}>{zh ? '代码调研子代理（research）' : 'Research Subagent (research)'}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{zh ? '只读代码检索适合使用长上下文模型。' : 'Use a long-context model for read-only code research.'}</div>
                </div>
                <span className={'mini-tag ' + (eff?.subagents?.research?.ready ? 'green' : '')}>
                  {eff?.subagents?.research?.ready ? (zh ? eff.subagents.research.activeLabel : eff.subagents.research.activeLabel.replace(/^已启用/, 'Enabled')) : (zh ? '长上下文省额度' : 'Long Context')}
                </span>
              </div>
              <div className="form-grid">
                <label className={researchMode === 'custom' ? '' : 'full'}>
                  {zh ? '分流策略' : 'Routing Mode'}
                  <select value={researchMode} onChange={e => setResearchMode(e.target.value)}>
                    <option value="off">{zh ? '跟随当前主模型（默认）' : 'Follow Primary Model (Default)'}</option>
                    <option value="custom">{zh ? '指定调研模型（失败时使用主模型）' : 'Research model with fallback to primary'}</option>
                  </select>
                </label>
                {researchMode === 'custom' && (
                  <>
                    <label>
                      {zh ? '供应商' : 'Provider'}
                      <select value={researchUpstreamId} onChange={e => {
                        const uid = e.target.value;
                        setResearchUpstreamId(uid);
                        setResearchModel(inferDefaultModelForUpstream(uid, upstreams, routes, 'research', capabilities));
                      }}>
                        <option value="">{zh ? '请选择已启用的供应商' : 'Select provider'}</option>
                        {enabledUpstreams.map(u => <option key={u.id} value={u.id}>{u.name} ({u.protocol})</option>)}
                      </select>
                    </label>
                    <label className="full">
                      {zh ? '调研模型' : 'Research Model'}
                      <ModelSelect
                        upstreamId={researchUpstreamId}
                        upstreams={upstreams}
                        routes={routes}
                        value={researchModel}
                        onChange={setResearchModel}
                        allowEmptyDefault
                        placeholder="deepseek-v4-1-flash-economy-261017 / mimo-v2.6-pro"
                        zh={zh}
                      />
                    </label>
                  </>
                )}
              </div>
            </div>

            {/* Sub-panel C: Fast-Tier Background Tasks */}
            <div className="cap-subpanel">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
                <div>
                  <strong style={{ fontSize: 12.5 }}>{zh ? '后台轻量任务（Fast Tier）' : 'Background Utility Tasks (Fast Tier)'}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{zh ? '用轻量模型生成标题或压缩对话。' : 'Use a lightweight model for titles and compaction.'}</div>
                </div>
                <span className={'mini-tag ' + (eff?.fast?.ready ? 'green' : '')}>
                  {eff?.fast?.ready ? (zh ? eff.fast.activeLabel : eff.fast.activeLabel.replace(/^已启用/, 'Enabled')) : (zh ? '标题 / 压缩' : 'Utility')}
                </span>
              </div>
              <div className="form-grid">
                <label className={fastMode === 'custom' ? '' : 'full'}>
                  {zh ? '分流策略' : 'Fast Tier Mode'}
                  <select value={fastMode} onChange={e => setFastMode(e.target.value)}>
                    <option value="off">{zh ? '跟随当前主模型（默认）' : 'Follow Primary Model (Default)'}</option>
                    <option value="custom">{zh ? '指定快速模型（失败时使用主模型）' : 'Fast model with fallback to primary'}</option>
                  </select>
                </label>
                {fastMode === 'custom' && (
                  <>
                    <label>
                      {zh ? '供应商' : 'Provider'}
                      <select value={fastUpstreamId} onChange={e => {
                        const uid = e.target.value;
                        setFastUpstreamId(uid);
                        setFastModel(inferDefaultModelForUpstream(uid, upstreams, routes, 'fast', capabilities));
                      }}>
                        <option value="">{zh ? '请选择已启用的供应商' : 'Select provider'}</option>
                        {enabledUpstreams.map(u => <option key={u.id} value={u.id}>{u.name} ({u.protocol})</option>)}
                      </select>
                    </label>
                    <label className="full">
                      {zh ? '快速模型' : 'Fast Model'}
                      <ModelSelect
                        upstreamId={fastUpstreamId}
                        upstreams={upstreams}
                        routes={routes}
                        value={fastModel}
                        onChange={setFastModel}
                        allowEmptyDefault
                        placeholder="mimo-v2.6-pro / deepseek-chat / gemini-2.5-flash"
                        zh={zh}
                      />
                    </label>
                  </>
                )}
              </div>
            </div>

            <div className="cap-footer-bar">
              <span className="muted" style={{ fontSize: 12 }}>
                {zh ? '分流配置保存后立即生效，出错时自动回退主模型。' : 'Changes apply on save. The primary model handles fallback.'}
              </span>
              <button type="button" className="primary-button" disabled={saving} onClick={() => void handleSaveSidecars()}>
                {saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存分流设置' : 'Save routing')}
              </button>
            </div>
          </div>
        )}
      </section>
        );
      })()}

      <section className="cap-accordion">
        <CapabilityHeader
          section="attachments"
          expanded={openKey === 'attachments'}
          onToggle={toggle}
          icon={<IconAttachments size={18} />}
          title={zh ? '附件与模型能力' : 'Attachments & model profiles'}
          description={zh ? '查看附件处理方式，实测视觉、工具和思考能力' : 'Review attachment handling and probe model capabilities'}
          status={zh ? `${capabilities.length} 份档案` : `${capabilities.length} profile${capabilities.length === 1 ? '' : 's'}`}
        />
        {openKey === 'attachments' && (
          <div className="cap-accordion-body" id="cap-attachments">
            <details className="cap-help">
              <summary>{zh ? 'PDF、音频和视频的处理方式' : 'How PDF, audio and video are handled'}</summary>
              <div className="cap-compat-grid">
                <div className="cap-compat-item">
                  <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none' }} />
                  <div>
                    <strong>{zh ? 'Anthropic PDF 原生文档块' : 'Anthropic Native PDF Document'}</strong>
                    <small className="muted">{zh ? '自动将 PDF inlineData 转为原生 document 块，不再误当图片报 400' : 'Maps PDF inlineData to native Anthropic document blocks'}</small>
                  </div>
                </div>
                <div className="cap-compat-item">
                  <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none' }} />
                  <div>
                    <strong>{zh ? 'OpenAI 非图片附件安全降级' : 'OpenAI Non-Image Safe Downgrade'}</strong>
                    <small className="muted">{zh ? '自动将 PDF/音视频转为安全文本说明，防止整轮对话 400 中断' : 'Safely downgrades unsupported PDF/audio/video attachments'}</small>
                  </div>
                </div>
              </div>
            </details>
            <div className="cap-probe-toolbar">
              <span style={{ fontSize: 12, fontWeight: 600 }}>{zh ? '模型实测能力档案' : 'Verified Model Profiles'}</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
                {probeableSlots.length > 0 && (
                  <>
                    <select
                      aria-label={zh ? '选择要实测的槽位' : 'Select slot to probe'}
                      value={probeSlotId}
                      disabled={probingSlot}
                      onChange={e => { setProbeSelection(e.target.value); setProbeMsg(null); }}
                      style={{ padding: '5px 26px 5px 10px', fontSize: 11.5 }}
                    >
                      {probeableSlots.map(s => (
                        <option key={s.slotId} value={s.slotId}>{s.displayName}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ padding: '5px 10px', fontSize: 11.5 }}
                      disabled={probingSlot || !probeSlotId}
                      onClick={() => void handleProbeSlot()}
                    >
                      <Zap size={12} />
                      <span>{probingSlot ? (zh ? '实测中…' : 'Probing…') : (zh ? '一键实测能力' : 'Probe Now')}</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {probeMsg && (
              <div className="cap-probe-result" role="status">
                {probeMsg.ok ? <CheckCircle2 size={15} color="var(--ok)" /> : <XCircle size={15} color="var(--danger)" />}
                <span>{probeMsg.message}</span>
              </div>
            )}

            {capabilities.length === 0 ? (
              <div className="empty compact">
                {probeableSlots.length
                  ? (zh ? '实测后会在这里显示模型支持的视觉、工具、思考和缓存能力。' : 'Run a probe to record vision, tools, thinking and cache support.')
                  : (zh ? '请先在「模型路由」配置可用的槽位。' : 'Configure a slot in Model routing to run a probe.')}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {capabilities.map(c => (
                  <div key={c.key} className="sub-row">
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <strong style={{ fontSize: 12.5 }}>{c.model}</strong>
                      {c.latencyMs !== undefined && <span className="muted tabular-nums" style={{ fontSize: 12 }}>{c.latencyMs}ms</span>}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {c.supportsImages && <span className="mini-tag green">{zh ? '视觉' : 'Vision'}</span>}
                      {c.supportsTools && <span className="mini-tag green">{zh ? '工具' : 'Tools'}</span>}
                      {c.supportsThinking && <span className="mini-tag green">{zh ? '思考链' : 'Thinking'}</span>}
                      {c.respectsThinkingBudget === false && <span className="mini-tag amber">{zh ? '忽略思考预算' : 'Ignores budget'}</span>}
                      {c.supportsPromptCache && <span className="mini-tag green">{zh ? '缓存' : 'Cache'}</span>}
                      <span className="mini-tag">{c.source === 'manual' ? (zh ? '手动覆盖' : 'Manual') : (zh ? '实测' : 'Probed')}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
        </div>
      </div>

      {searchModal && (
        <Prompt title={zh ? '搜索测试结果' : 'Search test results'} close={() => setSearchModal(null)}>
          <div className="cap-search-report">
              {searchModal.error || !searchModal.result?.ok ? (
                <div className="drift-alert" style={{ fontSize: 12.5 }}>
                  <strong>{zh ? '测试未通过：' : 'Test failed: '}</strong>
                  <span>{searchModal.error || searchModal.result?.fallbackNotes.join('; ') || (zh ? '未返回有效检索结果，请检查网络或配置 Tavily / 博查 Key。' : 'No results returned.')}</span>
                </div>
              ) : (() => {
                const res = searchModal.result!;
                const q = searchQualityInfo(res.provider, zh);
                return (
                  <>
                    <div className="cap-report-summary">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--ok)', fontSize: 13 }}>
                          <Positive size={15} aria-hidden="true"/> {zh ? `连通通过 · 命中 ${res.results.length} 条实时结果` : `Connected · ${res.results.length} live results`}
                        </strong>
                        <span className={'mini-tag ' + (q.tone === 'green' ? 'green' : q.tone === 'amber' ? 'amber' : '')}>
                          {q.label}
                        </span>
                      </div>
                      <div className="muted tabular-nums" style={{ fontSize: 11.5, marginTop: 6 }}>
                        {zh ? `当前引擎：${res.provider} · 耗时 ${res.elapsedMs}ms · 查询词「${res.query}」` : `Engine: ${res.provider} · ${res.elapsedMs}ms`}
                      </div>
                      <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>{q.hint}</div>
                    </div>

                    <div style={{ display: 'grid', alignContent: 'start', gap: 8, minHeight: 140, maxHeight: 'min(300px, 42vh)', overflowY: 'auto' }}>
                      {res.results.slice(0, 5).map((item, idx) => (
                        <div key={idx} className="cap-result-item">
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <strong style={{ fontSize: 12 }}>[{idx + 1}] {item.title}</strong>
                            <a href={item.url} target="_blank" rel="noreferrer" className="ext-pill" style={{ flex: 'none' }}>
                              <span>{zh ? '打开' : 'Open'}</span>
                              <ExternalLink size={10} />
                            </a>
                          </div>
                          <div className="muted" style={{ fontSize: 11, marginTop: 2, wordBreak: 'break-all' }}>{item.url}</div>
                          {item.snippet && <div style={{ fontSize: 11.5, marginTop: 4, lineHeight: 1.5, opacity: 0.9 }}>{item.snippet}</div>}
                        </div>
                      ))}
                    </div>
                  </>
                );
              })()}
          </div>
          <div className="cap-report-actions">
              <button type="button" className="secondary-button" disabled={testingSearch} onClick={() => void handleTestSearch()}>
                <Zap size={13} />
                <span>{zh ? '再测一次' : 'Re-test'}</span>
              </button>
              <button type="button" className="primary-button" onClick={() => setSearchModal(null)}>
                {zh ? '完成' : 'Done'}
              </button>
          </div>
        </Prompt>
      )}
    </div>
  );
}
