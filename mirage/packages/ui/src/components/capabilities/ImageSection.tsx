import { ArrowRight, ExternalLink, ShieldAlert } from 'lucide-react';
import type {
  CapabilitySidecarsState,
  ModelCapabilityRecord,
  Routes,
  Upstream,
} from '../../api/client';
import { IconImageGen } from '../MirageIcons';
import ModelSelect, { inferDefaultModelForUpstream } from '../ModelSelect';
import { CapabilityHeader } from './CapabilityHeader';
import type { SectionKey } from './shared';

export function ImageSection({
  zh,
  openKey,
  toggle,
  eff,
  unavailable,
  off,
  imageMode,
  setImageMode,
  imageUpstreamId,
  setImageUpstreamId,
  imageModel,
  setImageModel,
  enabledUpstreams,
  upstreams,
  routes,
  capabilities,
  saving,
  onGoUpstreams,
  handleSaveSidecars,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  eff: CapabilitySidecarsState['effective'] | undefined;
  unavailable: string;
  off: string;
  imageMode: string;
  setImageMode: (value: string) => void;
  imageUpstreamId: string;
  setImageUpstreamId: (value: string) => void;
  imageModel: string;
  setImageModel: (value: string) => void;
  enabledUpstreams: Upstream[];
  upstreams: Upstream[];
  routes: Routes;
  capabilities: ModelCapabilityRecord[];
  saving: boolean;
  onGoUpstreams: () => void;
  handleSaveSidecars: () => Promise<void>;
}) {
  return (
    <section className="cap-accordion">
      <CapabilityHeader
        section="image"
        expanded={openKey === 'image'}
        onToggle={toggle}
        icon={<IconImageGen size={18} />}
        title={zh ? '图片生成' : 'Image generation'}
        description={zh ? '为生图请求指定模型，保留现有客户端设置' : 'Select an image model without changing client settings'}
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
              <button type="button" className="primary-button" disabled={saving} onClick={() => void handleSaveSidecars()}>
                {saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存生图设置' : 'Save Image Settings')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
