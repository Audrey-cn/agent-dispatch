import { Zap } from 'lucide-react';
import type {
  CapabilitySidecarsState,
  ModelCapabilityRecord,
  Routes,
  Upstream,
} from '../../api/client';
import { missingRoute } from './sidecarDraft';
import { nativeVisionRecord } from '../../vision';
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
  changed,
  onCancel,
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
  changed?: boolean;
  onCancel?: () => void;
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
  const L = (cn: string, en: string) => zh ? cn : en;
  const helpers = [
    { id: 'browser', title: L('浏览器子代理', 'Browser subagent'), hint: 'vision',
      mode: browserMode, setMode: setBrowserMode, upstreamId: browserUpstreamId, setProvider: setBrowserUpstreamId,
      model: browserModel, setModel: setBrowserModel, effective: eff?.subagents?.browser },
    { id: 'research', title: L('代码调研子代理', 'Research subagent'), hint: 'research',
      mode: researchMode, setMode: setResearchMode, upstreamId: researchUpstreamId, setProvider: setResearchUpstreamId,
      model: researchModel, setModel: setResearchModel, effective: eff?.subagents?.research },
    { id: 'fast', title: L('后台轻量任务', 'Titles and compaction'), hint: 'fast',
      mode: fastMode, setMode: setFastMode, upstreamId: fastUpstreamId, setProvider: setFastUpstreamId,
      model: fastModel, setModel: setFastModel, effective: eff?.fast },
  ] as const;
  const missing = helpers.some(item => missingRoute(item, enabledUpstreams));
  const unavailableTarget = helpers.some(item => item.effective?.mode === 'custom' && !item.effective.ready);
  const browserProvider = enabledUpstreams.find(u => u.id === browserUpstreamId);
  const browserEffectiveModel = browserModel || browserProvider?.defaultModel || browserProvider?.enabledModels?.[0] || '';
  const browserCap = nativeVisionRecord({ upstreamId: browserUpstreamId, model: browserEffectiveModel }, capabilities);
  const browserLikelyTextOnly = browserMode === 'custom' && Boolean(browserUpstreamId) && (
    browserCap?.supportsImages !== true ||
    upstreams.find(u => u.id === browserUpstreamId)?.sanitizer.downgradeImagesToText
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
        status={!eff ? unavailable : unavailableTarget ? L('需检查', 'Check setup') : activeSubCount
          ? (zh ? `已分流 ${activeSubCount} / 3` : `${activeSubCount} / 3 routed`)
          : (zh ? '跟随主模型' : 'Using primary')}
        changed={changed} active={activeSubCount > 0 && !unavailableTarget}
      />
      {openKey === 'fast' && (
        <div className="cap-accordion-body" id="cap-fast">
          {helpers.map(item => {
            const custom = item.mode === 'custom';
            const provider = enabledUpstreams.find(u => u.id === item.upstreamId);
            const incomplete = missingRoute(item, enabledUpstreams);
            return <div className="cap-subpanel" key={item.id}>
              <div className="switch-line" style={{ borderBottom: 0, padding: 0, marginBottom: 12 }}>
                <span>
                  <strong>{item.title}</strong>
                  <small>{!custom ? L('跟随主模型', 'Use primary model')
                    : incomplete ? L('请先选择可用的供应商和模型', 'Select a working provider and model')
                    : L('使用指定模型，可能额外计费', 'Use a separate model. Charges may apply.')}</small>
                </span>
                <button type="button" className="pill-switch" role="switch" data-route={item.id}
                  disabled={saving || !eff} aria-checked={custom} aria-label={L('单独指定', 'Assign a separate model for ') + item.title}
                  onClick={() => item.setMode(custom ? 'off' : 'custom')} />
              </div>
              {!custom && item.upstreamId && <div className="cap-footer-bar">
                <span className="muted">{L('未使用的供应商 · ', 'Inactive provider · ') +
                  (upstreams.find(u => u.id === item.upstreamId)?.name || item.upstreamId)}</span>
                <button type="button" className="secondary-button" disabled={saving || !eff}
                  onClick={() => { item.setProvider(''); item.setModel(''); }}>{L('解除关联', 'Unlink')}</button>
              </div>}
              {custom && <div className="form-grid" style={{ marginBottom: 12 }}>
                <label>
                  {L('供应商', 'Provider')}
                  <select value={item.upstreamId} data-provider={item.id} disabled={saving || !eff} onChange={e => {
                    const id = e.target.value;
                    item.setProvider(id);
                    item.setModel(inferDefaultModelForUpstream(id, upstreams, routes, item.hint, capabilities));
                  }}>
                    <option value="">{L('请选择供应商', 'Choose provider')}</option>
                    {item.upstreamId && !provider && <option value={item.upstreamId} disabled>
                      {L('不可用 · ', 'Unavailable · ') + (upstreams.find(u => u.id === item.upstreamId)?.name || item.upstreamId)}
                    </option>}
                    {enabledUpstreams.map(u => <option key={u.id} value={u.id}>{u.name} ({u.protocol})</option>)}
                  </select>
                </label>
                <label>
                  {L('目标模型', 'Target model')}
                  <ModelSelect key={item.upstreamId} {...{ upstreams, routes, zh }} upstreamId={item.upstreamId}
                    value={item.model} onChange={item.setModel} disabled={saving || !provider} allowEmptyDefault />
                </label>
              </div>}
              {item.id === 'browser' && browserLikelyTextOnly && <div className="drift-alert">
                <span>{L('接收截图前请关闭图片占位，并通过识图测试或手动确认原生识图能力。',
                  'To send screenshots, disable image placeholders and verify or declare native vision.')}</span>
              </div>}
            </div>;
          })}
          <div className="cap-footer-bar">
            <span className="muted">{missing
              ? L('补齐所选目标或关闭对应分流。', 'Complete the selected targets or switch them off.')
              : L('关闭时跟随主模型。保存后生效。', 'Off uses the primary model. Save to apply changes.')}</span>
            {changed && <button type="button" className="secondary-button" disabled={saving} onClick={onCancel}>{L('取消','Cancel')}</button>}
            <button type="button" className="primary-button" disabled={!eff || saving || missing || !changed} onClick={() => void handleSaveSidecars()}>
              {saving ? L('保存中…','Saving…') : L('保存分流设置','Save routing')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
