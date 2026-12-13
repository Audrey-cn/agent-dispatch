import { providerReady } from '../onboarding';
import {SlotGlyph, SlotTypePicker} from './SlotTypePicker';
import {CircleCheck as Positive, CircleX as Negative} from 'lucide-react';
import { ModalBackdrop } from './ModalBackdrop';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import OrchestratorDeck,{GroupResults,type GroupInput} from './OrchestratorDeck';
import {isGroup} from '../orchestration';
import type {SynergyProbeResult} from '../api/client';
import {RouteWorkbench} from './RouteWorkbench';
import {useEffect,useState} from 'react';
import {ChevronLeft, ArrowDown, ArrowUp, Brain, GripVertical, Image, Layers, Plus, Shield, SlidersHorizontal, Trash2, X, Zap} from 'lucide-react';
import {IconSparkTip} from './MirageIcons';
import ModelSelect, {inferDefaultModelForUpstream} from './ModelSelect';
import type {RecordEntry,Effort, ModelCapabilityRecord, ProbeResult, Routes, Slot, Takeover, Upstream} from '../api/client';
import {fill, useI18n} from '../i18n.js';
import {lookupModelDefaults, resolveAutoThinkingTiers} from '../model-defaults';
import {PROVIDER_PRESETS} from '../presets';
const efforts:Effort[]=['low','medium','high','max'];

const MANUAL='__manual__';
// Not in the shared dict yet, so kept local until i18n.ts grows these keys.
const LABELS={
 zh:{basic:'基础配置',provider:'服务提供商',test:'测试',manual:'手动输入',caps:{vision:'视觉支持',tools:'工具调用',thinking:'思考链'}},
 en:{basic:'Basic config',provider:'Provider',test:'Test',manual:'Manual input',caps:{vision:'Vision',tools:'Tool calls',thinking:'Thinking chain'}}
};
// takeover* props are unused here (App.tsx owns that UI now) but stay optional so the current App call still type-checks.
export interface Props {
 create:()=>void;
 guided?:{providerId?:string;dispatch:boolean;closed:(saved:boolean)=>void};
 onSortingChange?:(active:boolean)=>void;
 inspect:(r:RecordEntry)=>void;selectedSlot:string;selectSlot:(id:string)=>void;
 records:RecordEntry[];choose:(s:Slot,id:string)=>Promise<void>;editor:string|null;clearEditor:()=>void;probeSynergy:(id:string)=>Promise<SynergyProbeResult>;
 routes:Routes;upstreams:Upstream[];save:(r:Routes)=>Promise<boolean>;
 capabilities?:ModelCapabilityRecord[];
 onSaveCapabilityOverride?:(payload:{upstreamId:string;model:string;supportsImages?:boolean;supportsThinking?:boolean})=>Promise<void>;
 probe?:(id:string)=>Promise<string>;
 onProbe?:(slotId:string,live:boolean)=>Promise<ProbeResult>;
 takeover?:Takeover|null;takeoverPreview?:{before:unknown;after:unknown}|null;
 onApplyTakeover?:()=>void;onRestoreTakeover?:(source:string)=>void;onLoadTakeoverPreview?:()=>void;
}
export default function RoutingMatrix({create,guided,onSortingChange,inspect,selectedSlot,selectSlot,records,choose,editor,clearEditor,probeSynergy,routes,upstreams,capabilities=[],onSaveCapabilityOverride,save,probe,onProbe}:Props) {
 const {t,lang}=useI18n();
 const L=LABELS[lang];
 const [committing,setCommitting]=useState(false);
 const [draft,setDraft]=useState<Slot|null>(null);
 // Keep both unfinished forms only while choosing the type of this new slot.
 const [choosing,setChoosing]=useState(false);
 const [pendingGroup,setPendingGroup]=useState<GroupInput>();
 const [groupDraft,setGroupDraft]=useState<Slot|null|undefined>();
 const [groupTest,setGroupTest]=useState<{slot:Slot;result?:SynergyProbeResult;error?:string}|null>(null);
 const runGroup=async(slot:Slot)=>{
   const pending={slot};setGroupTest(pending);
   try{const result=await probeSynergy(slot.slotId);setGroupTest(prev=>prev===pending?{slot,result}:prev)}
   catch(error){setGroupTest(prev=>prev===pending?{slot,error:String(error)}:prev)}
 };
 const [nameEdited,setNameEdited]=useState(false);
 const [origin,setOrigin]=useState('');
 const [originModel,setOriginModel]=useState('');
 const [tab,setTab]=useState<'basic'|'caps'>('basic');
 const [manual,setManual]=useState(false);
 const [capsTouched,setCapsTouched]=useState(false);
 const [test,setTest]=useState<{slotId:string;loading?:boolean;result?:ProbeResult;error?:string}|null>(null);
 const findCap=(upstreamId:string,modelId:string)=>{const clean=modelId.replace(/\[\d+[kKmM]\]$/,'').trim();return capabilities.find(c=>c.upstreamId===upstreamId&&c.model===clean)};
 const open=(s?:Slot)=>{setPendingGroup(undefined);setNameEdited(!!s);setOrigin(s?.slotId||'');setOriginModel(s?.targets[0]?.model||'');setManual(false);setCapsTouched(false);setDraft(s?{...s}:{slotId:'',displayName:'',maxTokens:65536,maxOutputTokens:8192,supportsImages:false,targets:[]});setTab('basic')};
 const reorderSlots=(fromId:string,toId:string)=>{if(!fromId||!toId||fromId===toId)return;const list=[...routes.slots];const fromIdx=list.findIndex(x=>x.slotId===fromId);const toIdx=list.findIndex(x=>x.slotId===toId);if(fromIdx<0||toIdx<0)return;const [moved]=list.splice(fromIdx,1);list.splice(toIdx,0,moved!);void save({...routes,slots:list})};
 const uniqueId=(model:string)=>{const base=model.trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||`model-${Date.now()}`;const taken=new Set(routes.slots.filter(s=>s.slotId!==origin).map(s=>s.slotId));let id=base,n=2;while(taken.has(id))id=`${base}-${n++}`;return id};
 const commit=async(s:Slot)=>{const model=s.targets[0]?.model||'';const upstreamId=s.targets[0]?.upstreamId||'';const slotId=origin&&!parseModelEffort(origin).effort&&originModel===model?origin:uniqueId(model);const slot={...s,slotId,displayName:s.displayName.trim()||model};if(!await save({...routes,defaultSlotId:routes.defaultSlotId===origin?slotId:(routes.defaultSlotId||slotId),slots:origin?routes.slots.map(x=>x.slotId===origin?slot:x):[...routes.slots,slot]}))return false;selectSlot(slotId);if(capsTouched&&upstreamId&&model&&onSaveCapabilityOverride){await onSaveCapabilityOverride({upstreamId,model,supportsImages:s.supportsImages,supportsThinking:Boolean(s.supportsThinking)})}return true};
 const remove=(s:Slot)=>{const slots=routes.slots.filter(x=>x.slotId!==s.slotId);void save({...routes,slots,defaultSlotId:routes.defaultSlotId===s.slotId?(slots[0]?.slotId||''):routes.defaultSlotId});setDraft(null)};
 const runTest=async(s:Slot)=>{setTest({slotId:s.slotId,loading:true});try{setTest({slotId:s.slotId,result:onProbe?await onProbe(s.slotId,true):{ok:true,totalMs:0,attempts:[],replyPreview:probe?await probe(s.slotId):''}})}catch(e){setTest({slotId:s.slotId,error:String(e)})}};
 const setPrimary=(s:Slot,upstreamId:string)=>{if(!upstreamId)return s;const existing=s.targets.find(x=>x.upstreamId===upstreamId);const inferred=existing?.model||inferDefaultModelForUpstream(upstreamId,upstreams,routes,'general',capabilities);const target={upstreamId,model:inferred};const rest=s.targets.slice(1).filter(x=>x.upstreamId!==upstreamId);if(!inferred)return {...s,targets:[target,...rest]};const d=lookupModelDefaults(inferred);const cap=findCap(upstreamId,inferred);const autoTiers=resolveAutoThinkingTiers(inferred,cap);return {...s,displayName:nameEdited?s.displayName:inferred,maxTokens:d.maxTokens,maxOutputTokens:d.maxOutputTokens,supportsImages:cap?cap.supportsImages:d.supportsImages,supportsThinking:autoTiers.supportsThinking,effortVariants:autoTiers.efforts.map(effort=>({effort})),targets:[target,...rest]}};
 const setModel=(model:string)=>{const d=lookupModelDefaults(model);const upstreamId=draft!.targets[0]?.upstreamId||'';const cap=findCap(upstreamId,model);const autoTiers=resolveAutoThinkingTiers(model,cap);setDraft({...draft!,displayName:nameEdited?draft!.displayName:model,maxTokens:d.maxTokens,maxOutputTokens:d.maxOutputTokens,supportsImages:cap?cap.supportsImages:d.supportsImages,supportsThinking:autoTiers.supportsThinking,effortVariants:autoTiers.efforts.map(effort=>({effort})),targets:[{upstreamId,model},...draft!.targets.slice(1)]})};
 const move=(s:Slot,i:number,d:number)=>{const a=[...s.targets];[a[i],a[i+d]]=[a[i+d]!,a[i]!];return {...s,targets:a}};
 const selectable=(u:Upstream)=>!guided || (providerReady(u) && (!guided.dispatch || (u.apiKeyCount??1)<=1));
 const upstreamOptions=(current:string)=><>{!upstreams.some(u=>u.id===current)&&<option value={current}>{current||t.routing.chooseUpstream}</option>}{upstreams.map(u=><option key={u.id} value={u.id} disabled={!selectable(u)}>{u.name}{u.enabled?'':t.routing.disabled}</option>)}</>;
 // Enrolled models under this provider come first, followed by defaultModel, routed models, and preset suggestions.
 const knownModels=(upstreamId:string)=>{const u=upstreams.find(x=>x.id===upstreamId);const preset=PROVIDER_PRESETS.find(p=>p.baseUrl&&u?.baseUrl.startsWith(p.baseUrl));return [...new Set([...(u?.enabledModels||[]),u?.defaultModel,...routes.slots.flatMap(s=>s.targets.filter(x=>x.upstreamId===upstreamId).map(x=>x.model)),...(preset?.suggestedModels||[])].filter((m):m is string=>!!m))]};
 // All clients share one ordered list of single-model slots and groups.

 const model=draft?.targets[0]?.model||'';
 const known=knownModels(draft?.targets[0]?.upstreamId||'');
 const isManual=!!draft?.targets[0]?.upstreamId&&(manual||!known.includes(model));
 const matched=lookupModelDefaults(model).matched;
 const r=test?.result;
 const closeEditor = () => {
   guided?.closed(false);
   setChoosing(false);
   setGroupDraft(undefined);
   setPendingGroup(undefined);
   setDraft(null);
 };
 useEffect(()=>{
   if(editor!=='')return;
   open();
   const provider=guided?.providerId;
   if(provider)setDraft(current=>current?setPrimary(current,provider):current);
   setChoosing(!guided);
   clearEditor();
 },[editor]);
 return <div><RouteWorkbench create={create} requestedTest={editor || undefined} onTestHandled={clearEditor} onSortingChange={onSortingChange} inspect={inspect} selectedSlot={selectedSlot} selectSlot={selectSlot} routes={routes} records={records} upstreams={upstreams} choose={choose} probeGroup={runGroup} edit={s=>isGroup(s)?setGroupDraft(s):open(s)} run={runTest} remove={remove} testing={!!test?.loading} reorder={reorderSlots} setDefault={s=>void save({...routes,defaultSlotId:s.slotId})}/>
   {choosing && <SlotTypePicker close={closeEditor} choose={kind=>{
     setChoosing(false);
     if(kind==='group') setGroupDraft(null);
   }}/>}
   {groupDraft!==undefined&&<OrchestratorDeck initial={groupDraft} routes={routes} upstreams={upstreams} save={save} selected={selectSlot}
     resume={draft?pendingGroup:undefined}
     backToTypes={draft?input=>{setPendingGroup(input);setGroupDraft(undefined);setChoosing(true)}:undefined}
     close={closeEditor}/>}
   {groupTest&&<GroupResults {...groupTest} close={()=>setGroupTest(null)}/>}
   {!choosing&&draft&&groupDraft===undefined&&<ModalBackdrop close={()=>{if(!committing)closeEditor()}}><div className="modal-card" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}>
   <div className="modal-header">
    {!origin && !guided && <button type="button" data-back-type className="icon-button" aria-label={lang==='zh'?'返回选择类型':'Back to slot types'} disabled={committing} onClick={()=>setChoosing(true)}><ChevronLeft size={18}/></button>}
    <SlotGlyph size={22}/><h3>{guided&&<small className="setup-progress" data-guide="slot">{lang==='zh'?'2 / 2　选择模型':'2 / 2　Choose a model'}</small>}{origin ? (lang==='zh'?'编辑模型槽位':'Edit model slot') : (lang==='zh'?'添加单个模型':'Add a single model')}</h3>
    <button className="icon-button" title={t.modal.close} aria-label={t.modal.close} disabled={committing} onClick={closeEditor}><X size={16}/></button>
   </div>
   <div className="modal-tabs" role="tablist"><button role="tab" aria-selected={tab==='basic'} className={tab==='basic'?'on':''} onClick={()=>setTab('basic')}>{L.basic}</button><button role="tab" aria-selected={tab==='caps'} className={tab==='caps'?'on':''} onClick={()=>setTab('caps')}>{t.v23.capsTitle}</button></div>
   <div className="modal-body">{tab==='basic'?<div className="form-grid">
     <label className="full slot-display-name">{t.routing.displayName}
       <input value={draft.displayName} placeholder={lang==='zh'?'自定义名称，例如「北极星」':'Choose a name, e.g. Polaris'} onChange={e=>{setNameEdited(true);setDraft({...draft,displayName:e.target.value})}}/>
       <small>{lang==='zh'?'可以随时改名。留空时使用所选模型的名称。':'Rename it any time. Leave blank to use the model name.'}</small>
     </label>
     <label>{L.provider}<select value={draft.targets[0]?.upstreamId||''} onChange={e=>{setManual(false);setDraft(setPrimary(draft,e.target.value))}}>{upstreamOptions(draft.targets[0]?.upstreamId||'')}</select></label>
     <label>{t.routing.targetModel}<select disabled={!draft.targets[0]?.upstreamId} value={isManual?MANUAL:model} onChange={e=>{if(e.target.value===MANUAL)setManual(true);else{setManual(false);setModel(e.target.value)}}}>{!draft.targets[0]?.upstreamId&&<option value="">{lang==='zh'?'请先选择供应商':'Choose a provider first'}</option>}{known.map(m=><option key={m} value={m}>{m}</option>)}<option value={MANUAL}>{L.manual}</option></select>{isManual&&<input autoFocus disabled={!draft.targets[0]?.upstreamId} placeholder={lang==='zh'?'输入模型 ID':'Enter a model ID'} value={model} onChange={e=>setModel(e.target.value)}/>}</label>
    </div>:<>
    <div className="cap-row">
     {(()=>{const cap=findCap(draft.targets[0]?.upstreamId||'',model);const badge=(val:boolean)=>{if(capsTouched||cap?.source==='manual')return <span className="mini-tag">{lang==='zh'?'手动覆盖':'Manual'}</span>;if(cap)return <span className={'mini-tag '+(val?'green':'')}>{val?(lang==='zh'?'实测支持':'Verified'):(lang==='zh'?'实测不支持':'Not detected')}</span>;return <span className="mini-tag">{lang==='zh'?'预设推测':'Preset'}</span>};return <>
     <label className="switch-line"><span><strong>{t.routing.supportsImages}</strong> {badge(draft.supportsImages)}</span><button type="button" role="switch" aria-checked={draft.supportsImages} aria-label={t.routing.supportsImages} className={'pill-switch '+(draft.supportsImages?'on':'')} onClick={()=>{setCapsTouched(true);setDraft({...draft,supportsImages:!draft.supportsImages})}}/></label>
     <label className="switch-line"><span><strong>{t.routing.supportsThinking}</strong> {badge(!!draft.supportsThinking)}{cap?.respectsThinkingBudget===false&&<span className="mini-tag amber" style={{marginLeft:4}}>{lang==='zh'?'忽略预算':'Ignores budget'}</span>}</span><button type="button" role="switch" aria-checked={!!draft.supportsThinking} aria-label={t.routing.supportsThinking} className={'pill-switch '+(draft.supportsThinking?'on':'')} onClick={()=>{setCapsTouched(true);setDraft({...draft,supportsThinking:!draft.supportsThinking})}}/></label>
     </>})()}
    </div>
    <details className="disclosure" open={!matched}><summary>{t.routing.advanced}</summary><div className="form-grid"><label>{t.routing.contextTokens}<input type="number" value={draft.maxTokens} onChange={e=>setDraft({...draft,maxTokens:Math.max(+e.target.value,2*draft.maxOutputTokens)})}/></label><label>{t.routing.maxOutput}<input type="number" value={draft.maxOutputTokens} onChange={e=>setDraft({...draft,maxOutputTokens:+e.target.value,maxTokens:Math.max(draft.maxTokens,2*+e.target.value)})}/></label></div></details>
    {(()=>{const autoTiers=resolveAutoThinkingTiers(model,findCap(draft.targets[0]?.upstreamId||'',model));const modeLabel=autoTiers.mode==='levels'?(lang==='zh'?'多档预算':'Multi-tier'):autoTiers.mode==='toggle'?(lang==='zh'?'轻/深两档':'2-tier toggle'):(lang==='zh'?'无思考链':'No thinking');return <div style={{display:'grid',gap:6}}>
     <div className="efforts">
      <span>{t.routing.efforts}</span>
      {efforts.map(e=><button key={e} type="button" className={'chip '+(draft.effortVariants?.some(v=>v.effort===e)?'active':'')} onClick={()=>{const exists=draft.effortVariants?.some(v=>v.effort===e);const next=exists?draft.effortVariants!.filter(v=>v.effort!==e):[...(draft.effortVariants||[]),{effort:e}];setDraft({...draft,supportsThinking:next.length>0?true:draft.supportsThinking,effortVariants:next})}}>@{t.routing.effort[e]}</button>)}
      <button type="button" className="text-button" style={{fontSize:11,marginLeft:'auto'}} onClick={()=>{setDraft({...draft,supportsThinking:autoTiers.supportsThinking,effortVariants:autoTiers.efforts.map(effort=>({effort}))})}}>{lang==='zh'?`自动适配 (${modeLabel})`:`Auto (${modeLabel})`}</button>
     </div>
     <small className="muted" style={{margin:0,fontSize:11}}>{t.routing.effortHint}</small>
    </div>})()}
    <div><h4>{t.routing.failoverTitle}</h4><div className="target-list">{draft.targets.length<2&&<div className="empty compact">{t.routing.noTargets}</div>}{draft.targets.slice(1).map((x,i)=>{const at=i+1;return <div className="target" key={at}><span className="target-number">{at}</span><select aria-label={t.routing.targetUpstream} value={x.upstreamId} onChange={e=>{const nextUid=e.target.value;const nextModel=inferDefaultModelForUpstream(nextUid,upstreams,routes,'general',capabilities);setDraft({...draft,targets:draft.targets.map((y,j)=>j===at?{...y,upstreamId:nextUid,model:nextModel}:y)})}}>{upstreamOptions(x.upstreamId)}</select><ModelSelect ariaLabel={t.routing.targetModel} upstreamId={x.upstreamId} upstreams={upstreams} routes={routes} value={x.model} onChange={m=>setDraft({...draft,targets:draft.targets.map((y,j)=>j===at?{...y,model:m}:y)})} placeholder={t.routing.modelPlaceholder} zh={lang==='zh'}/><button className="bare" aria-label={t.routing.moveUp} disabled={at===1} onClick={()=>setDraft(move(draft,at,-1))}><ArrowUp size={14}/></button><button className="bare" aria-label={t.routing.moveDown} disabled={at===draft.targets.length-1} onClick={()=>setDraft(move(draft,at,1))}><ArrowDown size={14}/></button><button className="bare" aria-label={t.routing.removeTarget} onClick={()=>setDraft({...draft,targets:draft.targets.filter((_,j)=>j!==at)})}><Trash2 size={14}/></button></div>})}</div><button className="text-button" disabled={!upstreams.length} onClick={()=>{const uid=upstreams[0]?.id||'';const defM=inferDefaultModelForUpstream(uid,upstreams,routes,'general',capabilities);setDraft({...draft,targets:[...draft.targets,{upstreamId:uid,model:defM}]})}}>{t.routing.addTarget}</button></div>
   </>}</div>
   <div className="modal-footer"><button className="secondary-button" disabled={committing} onClick={closeEditor}>{t.modal.cancel}</button><button className="primary-button" disabled={committing||!model.trim()||!draft.targets[0]?.upstreamId||
    (!!guided&&!upstreams.some(u=>u.id===draft.targets[0]?.upstreamId&&selectable(u)))} onClick={async()=>{if(committing)return;setCommitting(true);try{if(await commit(draft)){if(guided){setDraft(null);guided.closed(true)}else closeEditor()}}finally{setCommitting(false)}}}>{guided?(lang==='zh'?'保存并完成':'Save and finish'):origin?t.modal.save:lang==='zh'?'添加':'Add'}</button></div>
  </div></ModalBackdrop>}

  {test&&<ModalBackdrop close={()=>setTest(null)}><div className="modal-card" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}>
   <div className="modal-header"><h3>{t.v23.test.title}</h3><button className="icon-button" title={t.modal.close} aria-label={t.modal.close} onClick={()=>setTest(null)}><X size={16}/></button></div>
   <div className="modal-body">{test.loading?<p className="muted">{t.routing.probing}</p>:test.error?<p className="error">{test.error}</p>:r&&<>
    <div className="picker-toolbar"><span className={'mini-tag '+(r.ok?'green':'error')}>{r.ok?t.v23.test.passed:t.v23.test.failed}</span><span className="tabular-nums">{t.v23.test.latency} · {Math.round(r.totalMs)} {t.inspector.ms}</span></div>
    {!r.ok&&<p className="error">{r.attempts.map(a=>a.error).filter(Boolean).join(' / ')||t.v23.test.failed}</p>}
    <div className="test-modal-caps">{([['vision',r.capabilities?.visionAccepted],['tools',r.capabilities?.toolCallSupported],['thinking',r.capabilities?.thinkingDetected]] as const).map(([k,ok])=><span key={k} className={ok?'on':''}>{L.caps[k]} {ok?<Positive size={14} aria-label={lang==='zh'?'支持':'Supported'}/>:<Negative size={14} aria-label={lang==='zh'?'未检测到':'Not detected'}/>}</span>)}</div>
    <div><h4>{t.v23.test.reply}</h4><pre>{r.replyPreview||t.v23.test.none}</pre></div>
   </>}</div>
   <div className="modal-footer"><button className="secondary-button" onClick={()=>setTest(null)}>{t.modal.close}</button></div>
  </div></ModalBackdrop>}
 </div>;
}
