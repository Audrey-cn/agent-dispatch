import { Zap } from 'lucide-react';
import type {
  CapabilitySidecarsState,
  ModelCapabilityRecord,
  Routes,
  Upstream,
} from '../../api/client';
import ModelSelect, { inferDefaultModelForUpstream } from '../ModelSelect';
import { CapabilityHeader } from './CapabilityHeader';
import type { SectionKey } from './shared';

export function RoutingSection({
  zh,
  openKey,
  toggle,
  eff,
  unavailable,
  enabledUpstreams,
  upstreams,
  routes,
  capabilities,
  saving,
  handleSaveSidecars,
  browserMode,
  setBrowserMode,
  browserUpstreamId,
  setBrowserUpstreamId,
  browserModel,
  setBrowserModel,
  researchMode,
  setResearchMode,
  researchUpstreamId,
  setResearchUpstreamId,
  researchModel,
  setResearchModel,
  fastMode,
  setFastMode,
  fastUpstreamId,
  setFastUpstreamId,
  fastModel,
  setFastModel,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  eff: CapabilitySidecarsState['effective'] | undefined;
  unavailable: string;
  enabledUpstreams: Upstream[];
  upstreams: Upstream[];
  routes: Routes;
  capabilities: ModelCapabilityRecord[];
  saving: boolean;
  handleSaveSidecars: () => Promise<void>;
  browserMode: string;
  setBrowserMode: (value: string) => void;
  browserUpstreamId: string;
  setBrowserUpstreamId: (value: string) => void;
  browserModel: string;
  setBrowserModel: (value: string) => void;
  researchMode: string;
  setResearchMode: (value: string) => void;
  researchUpstreamId: string;
  setResearchUpstreamId: (value: string) => void;
  researchModel: string;
  setResearchModel: (value: string) => void;
  fastMode: string;
  setFastMode: (value: string) => void;
  fastUpstreamId: string;
  setFastUpstreamId: (value: string) => void;
  fastModel: string;
  setFastModel: (value: string) => void;
}) {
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
}
