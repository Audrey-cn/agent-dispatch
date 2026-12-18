import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import type { ModelCapabilityRecord, Routes, Target, Upstream } from '../../api/client';
import { inheritedFallbacks } from '../../fallbacks';
import { providerReady } from '../../onboarding';
import { canProbeVisionModel, visionProviderAvailable } from '../../vision';
import { CapabilityHeader } from './CapabilityHeader';
import type { SectionKey } from './shared';

const keyOf = (t?: Target) => t ? JSON.stringify([t.upstreamId, t.model]) : '';
type Role = 'vision' | 'failure';

export function FallbackSection({zh,openKey,toggle,routes,upstreams,capabilities,onSaveRoutes}:{
  zh:boolean; openKey:SectionKey|null; toggle:(key:SectionKey)=>void; routes:Routes; upstreams:Upstream[];
  capabilities:ModelCapabilityRecord[]; onSaveRoutes:(next:Routes)=>Promise<boolean>;
}) {
  const L = (cn:string,en:string) => zh ? cn : en;
  const [draft,setDraft] = useState(routes.fallbacks ?? {});
  const [busy,setBusy] = useState(false);
  const roles:Role[] = ['vision','failure'];
  const choices = {vision:new Map<string,Target>(), failure:new Map<string,Target>()};
  const providers = upstreams.filter(providerReady);
  const label = (t: Target) => (upstreams.find(p=>p.id===t.upstreamId)?.name || t.upstreamId) + ' · ' + t.model;
  for (const provider of providers) {
    const id = provider.id;
    const linked = routes.slots.flatMap(slot => slot.targets.filter(t=>t.upstreamId===id).map(t=>t.model));
    for (const model of [provider.defaultModel,...linked,...(provider.enabledModels ?? [])]) {
      if (!model || !canProbeVisionModel(model) || /@(?:effort-)?(low|medium|high|xhigh|max)$/i.test(model)) continue;
      const target = {upstreamId:id,model};
      choices.failure.set(keyOf(target),target);
    }
    if (!visionProviderAvailable(provider)) continue;
    for (const row of capabilities) {
      if (row.upstreamId !== id || row.imageEvidence !== 'verified' || !row.supportsImages) continue;
      const target = {upstreamId:id,model:row.model};
      choices.vision.set(keyOf(target),target);
    }
  }
  const changed = roles.some(r=>keyOf(draft[r]) !== keyOf(routes.fallbacks?.[r]));
  const configured = roles.filter(r=>routes.fallbacks?.[r]);
  const unavailable = configured.some(r=>!choices[r].has(keyOf(routes.fallbacks?.[r])));
  const status = unavailable ? L('需检查','Check setup') :
    configured.map(r=>r==='vision'?L('代读','Reader'):L('备援','Backup')).join(' · ') || L('未开启','Off');
  const coverage = routes.slots.map(s=>inheritedFallbacks(s,{...routes,fallbacks:draft},upstreams,capabilities));
  const save = async () => {
    if (!changed || busy) return;
    setBusy(true);
    try { await onSaveRoutes({...routes, fallbacks: draft.vision || draft.failure ? draft : undefined}); }
    finally { setBusy(false); }
  };
  return <section className="cap-accordion">
    <CapabilityHeader section="fallbacks" expanded={openKey==='fallbacks'} onToggle={toggle}
      icon={<ShieldCheck size={18}/>} title={L('识图代读与故障备援','Image reader & backup')}
      description={L('仅用于单模型。槽位单独设置优先。','Single models only. Slot settings take priority.')}
      changed={changed} active={!!configured.length && !unavailable} status={status} />
    {openKey==='fallbacks' && <div className="cap-accordion-body" id="cap-fallbacks">
      <div className="form-grid">{roles.map(role=>{
        const selected = draft[role];
        const missing = selected && !choices[role].has(keyOf(selected));
        const count = coverage.filter(c=>c[role]).length;
        const vision = role==='vision';
        return <label key={role}>
          {vision ? L('识图代读','Image reader') : L('故障备援','Failure backup')}
          <select data-global={role} value={keyOf(selected)} disabled={busy} onChange={e=>{
            const next = choices[role].get(e.target.value);
            setDraft({...draft,[role]:next});
          }}>
            <option value="">{L('关闭','Off')}</option>
            {missing && <option disabled value={keyOf(selected)}>{label(selected)} · {L('不可用','Unavailable')}</option>}
            {[...choices[role]].map(([key,t])=><option key={key} value={key}>{label(t)}</option>)}
          </select>
          <small className="muted">{missing ? L('请检查供应商和能力记录。','Check the provider and capability record.') :
            vision && !choices.vision.size ? L('先在模型编排中测试一个支持识图的模型。','Test a vision model in Models first.') :
            vision ? L('优先原生识图。已知不支持或首次明确拒收图片时，代读本轮图片，主模型继续回答。','Native vision first. For text models or an explicit image rejection, the reader describes current images and the primary answers.') :
              L('主模型明确限流或服务暂不可用时尝试一次。超时、断流或处理结果不明时停止重发。','Try once after explicit rate limiting or service unavailability. Stop replay on timeout, interruption or uncertain delivery.')}
            {selected && !missing && L(' 适用 '+count+' 个槽位。',' Applies to '+count+' slots.')}
          </small>
        </label>;
      })}</div>
      <div className="cap-footer-bar">
        <span className="muted">{L('图片或对话会发给所选供应商，可能额外计费。','Selected providers may receive images or conversation history and charge separately.')}</span>
        {changed && <button type="button" className="secondary-button" disabled={busy}
          onClick={()=>setDraft(routes.fallbacks ?? {})}>{L('取消','Cancel')}</button>}
        <button type="button" className="primary-button" disabled={busy || !changed} onClick={()=>void save()}>
          {busy ? L('保存中…','Saving…') : L('保存兜底设置','Save defaults')}
        </button>
      </div>
    </div>}
  </section>;
}
