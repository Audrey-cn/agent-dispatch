import ModelSelect from '../ModelSelect';
import type { CapabilitySidecarsState, Routes, Upstream } from '../../api/client';
import { IconWebSearch } from '../DispatchIcons';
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
  changed,
  onCancel,
  searchMode,
  setSearchMode,
  geminiUpstreamId,
  setGeminiUpstreamId,
  geminiModel,
  setGeminiModel,
  routes,
  saved,
  upstreams,
  tavilyKey,
  setTavilyKey,
  bochaKey,
  setBochaKey,
  braveKey,
  setBraveKey,
  searchapiKey,
  setSearchapiKey,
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
  changed?: boolean;
  onCancel?: () => void;
  searchMode: string;
  geminiUpstreamId: string;
  geminiModel: string;
  setGeminiModel: (value: string) => void;
  saved?: CapabilitySidecarsState['search'];
  routes?: Routes;
  setGeminiUpstreamId: (value: string) => void;
  upstreams: Upstream[];
  setSearchMode: (value: string) => void;
  tavilyKey: string;
  setTavilyKey: (value: string) => void;
  bochaKey: string;
  setBochaKey: (value: string) => void;
  braveKey: string;
  setBraveKey: (value: string) => void;
  searchapiKey: string;
  setSearchapiKey: (value: string) => void;
  searxngUrl: string;
  setSearxngUrl: (value: string) => void;
  handleTestSearch: () => Promise<void>;
  handleSaveSidecars: () => Promise<void>;
}) {
  const google = upstreams.filter(p => p.protocol === 'google-native' && p.enabled && p.hasApiKey && !p.repair);
  const selected = google.find(p => p.id === geminiUpstreamId);
  const keyFields = {
    tavily: [tavilyKey, setTavilyKey, eff?.search.tavilySource, saved?.tavilyApiKeyMasked],
    bocha: [bochaKey, setBochaKey, eff?.search.bochaSource, saved?.bochaApiKeyMasked],
    brave: [braveKey, setBraveKey, eff?.search.braveSource, saved?.braveApiKeyMasked],
    searchapi: [searchapiKey, setSearchapiKey, eff?.search.searchapiSource, saved?.searchapiApiKeyMasked],
  } as const;
  const key = searchMode === 'tavily' || searchMode === 'bocha' || searchMode === 'brave' || searchMode === 'searchapi' ? keyFields[searchMode] : null;
  const gemini = searchMode === 'gemini';
  const monidAvailable = eff && 'monidAvailable' in eff.search && eff.search.monidAvailable === true;
  const external = searchMode === 'monid' || searchMode === 'keenable' || !!key || searchMode === 'bing-rss' || searchMode === 'searxng';
  const missing = searchMode === 'monid' ? !monidAvailable : gemini ? !selected || (!geminiModel.trim() && !selected.defaultModel)
    : key ? !key[0].trim() && key[2] !== 'env'
    : searchMode === 'searxng' && !searxngUrl.trim();
  const testable = external && !missing && eff?.search.activeTier === searchMode &&
    (!key || key[0] === key[3]) && (searchMode !== 'searxng' || searxngUrl === saved?.searxngUrl);
  const hint = searchMode === 'monid'
    ? (zh ? '仅发送当前查询和结果数上限。搜索和测试均使用服务商的独立额度，不计入 Dispatch 模型预算。'
      : 'Only the query and result limit are sent. Searches and tests use a separate provider quota outside the Dispatch model budget.')
    : searchMode === 'keenable'
    ? (zh ? '仅将本轮查询和结果数上限发给 Keenable，由主模型回答。无需 Key，按 IP 限流；Keenable 会记录查询。'
      : 'Only the query and result limit are sent to Keenable. The main model answers. No key needed; limited per IP address. Keenable logs queries.')
    : searchMode === 'searchapi'
    ? (zh ? '仅将本轮查询发给 SearchApi 获取 Google 结果，由主模型回答。SearchApi 会记录查询并保存响应。服务可能收费。'
      : 'Only the current query is sent to SearchApi for Google results. The main model answers. SearchApi logs queries and stores responses. Charges may apply.')
    : searchMode === 'auto'
    ? (zh ? '只用当前模型的原生搜索。无法搜索时会在请求日志中提示。' : 'Use the main model’s native search only. Check the request log if unavailable.')
    : searchMode === 'off'
      ? (zh ? '网关搜索已关闭，客户端自带的搜索工具不受影响。' : 'Gateway search is off. Tools run by the client are unaffected.')
      : gemini
        ? (zh ? '专用搜索请求可能会将对话发送给指定的 Gemini 模型，消耗该模型额度。' : 'A dedicated search can send the conversation to the selected Gemini model and use its quota.')
        : (zh ? '仅将本轮查询发给指定服务，由主模型回答。服务可能收费。' : 'Send the current query to the selected service. The main model answers. Charges may apply.');
  return (
    <section className="cap-accordion">
      <CapabilityHeader
        section="search"
        expanded={openKey === 'search'}
        onToggle={toggle}
        icon={<IconWebSearch size={18} />}
        title={zh ? '联网搜索' : 'Web search'}
        description={zh ? '默认跟随主模型，可指定搜索服务' : 'Use the main model or choose a search service'}
        status={eff ? searchLabels[eff.search.activeTier] ?? eff.search.activeTier : unavailable}
        changed={changed} active={!!eff && !['off','unconfigured'].includes(eff.search.activeTier)}
        action={testable && (
          <button type="button" className="secondary-button" disabled={testingSearch || saving} onClick={() => void handleTestSearch()}>
            {testingSearch ? (zh ? '测试中…' : 'Testing…') : (zh ? '测试连通性' : 'Test search')}
          </button>
        )}
      />
      {openKey === 'search' && (
        <div className="cap-accordion-body" id="cap-search">
          <div className="form-grid">
            <label className="full">
              {zh ? '搜索方式' : 'Search method'}
              <select value={searchMode} disabled={saving || !eff} onChange={e => setSearchMode(e.target.value)}>
                <option value="auto">{zh ? '跟随主模型（默认）' : 'Follow main model (default)'}</option>
                <option value="gemini">{zh ? '指定 Gemini 搜索模型' : 'Choose a Gemini search model'}</option>
                <option value="tavily">Tavily Search API</option>
                <option value="bocha">{zh ? '博查 Bocha AI Search' : 'Bocha AI Search'}</option>
                <option value="brave">Brave Search API</option>
                <option value="searchapi">SearchApi (Google)</option>
                <option value="searxng">SearXNG</option>
                <option value="bing-rss">{zh ? 'Bing 中文 RSS（免 Key）' : 'Bing CN RSS (no key)'}</option>
                <option value="keenable">{zh ? 'Keenable（免 Key）' : 'Keenable (no key)'}</option>
                {(monidAvailable || searchMode === 'monid') && <option value="monid">Monid (EveryInfra)</option>}
                <option value="off">{zh ? '关闭' : 'Off'}</option>
              </select>
            </label>
            {gemini && <>
              <label>
                {zh ? 'Gemini 搜索供应商' : 'Gemini search provider'}
                <select value={geminiUpstreamId} disabled={saving || !eff} onChange={e => {
                  const provider = google.find(p => p.id === e.target.value);
                  setGeminiUpstreamId(e.target.value);
                  setGeminiModel(provider?.defaultModel ?? '');
                }}>
                  <option value="">{zh ? '请选择供应商' : 'Choose provider'}</option>
                  {geminiUpstreamId && !selected &&
                    <option value={geminiUpstreamId} disabled>{(zh ? '不可用 · ' : 'Unavailable · ') +
                      (upstreams.find(p => p.id === geminiUpstreamId)?.name || geminiUpstreamId)}</option>}
                  {google.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>
                {zh ? '搜索模型' : 'Search model'}
                <ModelSelect key={geminiUpstreamId} {...{ upstreams, routes, zh }} upstreamId={geminiUpstreamId}
                  value={geminiModel} onChange={setGeminiModel} disabled={saving || !eff || !selected} allowEmptyDefault
                  emptyDefaultLabel={selected?.defaultModel || (zh ? '请选择模型' : 'Choose model')} />
              </label>
            </>}
            {!gemini && geminiUpstreamId && (
              <div className="full cap-footer-bar">
                <span className="muted">{zh ? '未使用的 Gemini 搜索供应商 · ' : 'Inactive Gemini search provider · '}
                  {upstreams.find(p => p.id === geminiUpstreamId)?.name || geminiUpstreamId}</span>
                <button type="button" className="secondary-button" disabled={saving || !eff}
                  onClick={() => { setGeminiUpstreamId(''); setGeminiModel(''); }}>{zh ? '解除关联' : 'Unlink'}</button>
              </div>
            )}
            {key && <label className="full">
              {searchLabels[searchMode]} API Key
              <input type="password" disabled={saving || !eff} value={key[0]} onChange={e => key[1](e.target.value)} />
              {!key[0].trim() && key[2] === 'env' && <small>{zh ? '使用环境变量中的密钥' : 'Using the environment key'}</small>}
            </label>}
            {searchMode === 'searxng' && <label className="full">
              {zh ? '自建 SearXNG 地址' : 'SearXNG URL'}
              <input disabled={saving || !eff} placeholder="https://searx.example.com" value={searxngUrl} onChange={e => setSearxngUrl(e.target.value)} />
            </label>}
          </div>
          <div className="cap-footer-bar">
            <span className="muted">{missing
              ? (zh ? '未配置，请先补全所选服务。' : 'Complete the selected service before saving.')
              : hint}</span>
            {changed && <button type="button" className="secondary-button" disabled={saving} onClick={onCancel}>{zh ? '取消' : 'Cancel'}</button>}
            <button type="button" className="primary-button" disabled={!eff || saving || missing || !changed || testingSearch} onClick={() => void handleSaveSidecars()}>
              {saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存配置' : 'Save')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
