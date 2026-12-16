import { ExternalLink, Zap } from 'lucide-react';
import type { CapabilitySidecarsState } from '../../api/client';
import { IconWebSearch } from '../MirageIcons';
import { CapabilityHeader } from './CapabilityHeader';
import type { SectionKey } from './shared';

export function SearchSection({
  zh,
  openKey,
  toggle,
  eff,
  searchLabels,
  unavailable,
  testingSearch,
  saving,
  searchMode,
  setSearchMode,
  tavilyKey,
  setTavilyKey,
  bochaKey,
  setBochaKey,
  braveKey,
  setBraveKey,
  searxngUrl,
  setSearxngUrl,
  handleTestSearch,
  handleSaveSidecars,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  eff: CapabilitySidecarsState['effective'] | undefined;
  searchLabels: Record<string, string>;
  unavailable: string;
  testingSearch: boolean;
  saving: boolean;
  searchMode: string;
  setSearchMode: (value: string) => void;
  tavilyKey: string;
  setTavilyKey: (value: string) => void;
  bochaKey: string;
  setBochaKey: (value: string) => void;
  braveKey: string;
  setBraveKey: (value: string) => void;
  searxngUrl: string;
  setSearxngUrl: (value: string) => void;
  handleTestSearch: () => Promise<void>;
  handleSaveSidecars: () => Promise<void>;
}) {
  return (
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
  );
}
