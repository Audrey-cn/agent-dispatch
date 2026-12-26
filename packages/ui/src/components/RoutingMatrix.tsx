import { TokenInput } from './TokenInput';
import type { ChangePrimary } from './PrimaryProvider';
import {editedSlotName,slotNameForModel} from '../../../core/src/router/slot-name';
import {inheritedFallbacks,prefersNative} from '../fallbacks';
import {changeFallbackMode, fallbackMode, sameDestination, SlotFallbackMode, type FallbackRole} from './SlotFallbackMode';
import {Prompt} from './Workspace';
import {SlotThinking} from './SlotThinking';
import { providerReady } from '../onboarding';
import {SlotGlyph, SlotTypePicker} from './SlotTypePicker';
import { ModalBackdrop } from './ModalBackdrop';
import OrchestratorDeck,{GroupResults,type GroupInput} from './OrchestratorDeck';
import {applyContextWindow, asGroupDraft, CONTEXT_WINDOW_PRESETS, isGroup, reorderCatalog, resolveEditedSlotId} from '../orchestration';
import {parseModelEffort} from '../../../core/src/sanitizer/effort';
import {nativeDefault,shouldCheckAfterSave} from '../vision-policy';
import {usePendingRequest} from '../usePendingRequest';
import {useSlotProbe} from '../useSlotProbe';
import type {Target, SynergyProbeResult} from '../api/client';
import {RouteWorkbench} from './RouteWorkbench';
import {useEffect,useRef,useState} from 'react';
import {ChevronLeft, Layers, X} from 'lucide-react';
import {getKnownModelsForUpstream,inferDefaultModelForUpstream} from './ModelSelect';
import type {RecordEntry, ModelCapabilityRecord, ProbeResult, Routes, Slot, Takeover, Upstream} from '../api/client';
import {useI18n} from '../i18n.js';
import {primarySettings} from '../model-defaults';
import {VisionFallbackEditor} from './VisionFallbackEditor';
import {nativeVisionRecord, visionTargetIssue} from '../vision';
import {SlotBackups} from './SlotBackups';
import {modelHint} from '../../../core/src/router/model-defaults';

const MANUAL='__manual__';
// Not in the shared dict yet, so kept local until i18n.ts grows these keys.
const LABELS={
 zh:{provider:'服务提供商',manual:'手动输入'},
 en:{provider:'Provider',manual:'Manual input'}
};
// takeover* props are unused here (App.tsx owns that UI now) but stay optional so the current App call still type-checks.
export interface Props {
 create:()=>void;
 onConfigureFallback?:(role:FallbackRole)=>void;
 fallbackRequest?:{slotId:string;role:FallbackRole|'context'};
 onFallbackOpened?:()=>void;
 guided?:{providerId?:string;closed:(saved:boolean)=>void};
 onSortingChange?:(active:boolean)=>void;
 inspect:(r:RecordEntry)=>void;selectedSlot:string;selectSlot:(id:string)=>void;
 records:RecordEntry[];choose:ChangePrimary;editor:string|null;clearEditor:()=>void;probeSynergy:(id:string)=>Promise<SynergyProbeResult>;
 routes:Routes;upstreams:Upstream[];save:(r:Routes,autoSlotId?:string)=>Promise<boolean>;
 sidecars?:import('../api/client').CapabilitySidecarsState | null;
 capabilities?:ModelCapabilityRecord[];
 onSaveCapabilityOverride?:(payload:{upstreamId:string;model:string;supportsImages?:boolean;supportsThinking?:boolean})=>Promise<void>;
 probe?:(id:string)=>Promise<string>;
 onProbeVision?:(target:Target,slotId?:string)=>Promise<ProbeResult>;
 onProbe?:(slotId:string,multimodal:boolean)=>Promise<ProbeResult>;
 takeover?:Takeover|null;takeoverPreview?:{before:unknown;after:unknown}|null;
 onApplyTakeover?:()=>void;onRestoreTakeover?:(source:string)=>void;onLoadTakeoverPreview?:()=>void;
}
export default function RoutingMatrix({sidecars,create,onConfigureFallback,fallbackRequest,onFallbackOpened,guided,onSortingChange,inspect,selectedSlot,selectSlot,records,choose,editor,clearEditor,probeSynergy,routes,upstreams,capabilities=[],onSaveCapabilityOverride,save,probe,onProbe,onProbeVision}:Props) {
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
 const [initialSingle,setInitialSingle]=useState<Slot>();
 const origin=initialSingle?.slotId??'';
 const [anchor,setAnchor]=useState<'image'|'backup'|'thinking'|'context'>();
 const [confirmLeave,setConfirmLeave]=useState<FallbackRole>();
 const [localBackup,setLocalBackup]=useState(false);
 const [pendingBackup,setPendingBackup]=useState(false);
 const editorBody=useRef<HTMLDivElement>(null);
 useEffect(()=>{
   if(!anchor)return;
   const section=editorBody.current?.querySelector<HTMLElement>(
     anchor==='thinking'?'[data-slot-thinking] summary':anchor==='context'?'[data-context-tokens]':anchor==='image'?'[data-fallback-mode=vision]':'[data-fallback-mode=failure]');
   section?.focus({preventScroll:true});
   (section?.closest('.slot-policy')??section?.closest('details')??section)?.scrollIntoView({block:'nearest'});
 },[anchor]);
 const [manual,setManual]=useState(false);
 const [autoCheck,setAutoCheck]=useState(true);
 const [visionTouched,setVisionTouched]=useState(false);
 const [thinkingTouched,setThinkingTouched]=useState(false);
 const [slotIdTouched,setSlotIdTouched]=useState(false);
 const resetCaps=()=>{setVisionTouched(false);setThinkingTouched(false)};
 const {test, testing, run:runTest}=useSlotProbe({routes,upstreams,capabilities,probe:onProbe,legacyProbe:probe});
 const findCap=(upstreamId:string,modelId:string)=>{const clean=modelId.replace(/\[\d+[kKmM]\]$/,'').trim();return capabilities.find(c=>!c.imageOnly&&c.upstreamId===upstreamId&&c.model===clean)};
 const open=(s?:Slot)=>{setLocalBackup(false);setPendingBackup(false);setAnchor(undefined);setAutoCheck(true);setPendingGroup(undefined);setInitialSingle(s);setManual(false);setSlotIdTouched(false);resetCaps();setDraft(s?{...s}:{slotId:'',displayName:'',maxTokens:65536,maxOutputTokens:8192,supportsImages:false,targets:[]})};
 const reorderSlots=(fromId:string,toId:string)=>{
   const slots=reorderCatalog(routes.slots,fromId,toId);
   if(slots!==routes.slots)void save({...routes,slots});
 };
 const offerAutoCheck=!!draft&&!visionTouched&&!!onProbeVision&&
   shouldCheckAfterSave(draft,initialSingle,upstreams,capabilities);
 const staleSingle=!!initialSingle&&JSON.stringify(initialSingle)!==JSON.stringify(routes.slots.find(s=>s.slotId===origin));
 // Imported targets may intentionally follow the provider default. Resolve it for
 // controls without pinning the model ID when an unrelated field is saved.
 const effectiveModel=(slot:Slot|null)=>{
   const target=slot?.targets[0];
   if(!target)return '';
   const original=initialSingle?.targets[0];
   if(target.model||manual||!original||original.model||original.upstreamId!==target.upstreamId)return target.model;
   return upstreams.find(u=>u.id===target.upstreamId)?.defaultModel||origin;
 };
 const initialModel=initialSingle?.targets[0]?.model||upstreams.find(u=>u.id===initialSingle?.targets[0]?.upstreamId)?.defaultModel||origin;
 const saveWithOverrides=async(next:Routes,checkId?:string,savedSlotId?:string)=>{
   if(staleSingle||!await save(next,checkId))return false;
   const target=draft?.targets[0];
   const lookupId=savedSlotId||origin;
   const final=lookupId?next.slots.find(s=>s.slotId===lookupId)?.targets[0]:target;
   const resolved=effectiveModel(draft);
   if((visionTouched||thinkingTouched)&&draft&&target?.upstreamId&&resolved&&onSaveCapabilityOverride&&
     final?.upstreamId===target.upstreamId&&final.model===target.model){
     await onSaveCapabilityOverride({upstreamId:target.upstreamId,model:resolved,
       ...(visionTouched?{supportsImages:draft.supportsImages}:{}),
       ...(thinkingTouched?{supportsThinking:Boolean(draft.supportsThinking)}:{})});
   }
   return true;
 };
 const commit=async(s:Slot)=>{
   const model=effectiveModel(s);
   const slotId=resolveEditedSlotId({
     origin,
     draftSlotId:s.slotId,
     slotIdTouched,
     initialModel,
     nextModel:model,
     slots:routes.slots,
   });
   const slot={...s,slotId,displayName:s.displayName.trim()||model};
   const slots=origin?routes.slots.map(x=>x.slotId===origin?slot:x):[...routes.slots,slot];
   const defaultSlotId=!routes.defaultSlotId||routes.defaultSlotId===origin?slotId:routes.defaultSlotId;
   if(!await saveWithOverrides({...routes,defaultSlotId,slots},
     offerAutoCheck&&autoCheck?slotId:undefined,slotId))return false;
   selectSlot(slotId);
   return true;
 };
 const remove=(s:Slot)=>{const slots=routes.slots.filter(x=>x.slotId!==s.slotId);void save({...routes,slots,defaultSlotId:routes.defaultSlotId===s.slotId?(slots[0]?.slotId||''):routes.defaultSlotId});setDraft(null)};
 const withModel=(slot:Slot,target:Target,backups:Target[])=>{
   const previous=slot.targets[0];
   const priorModel=previous?.model||upstreams.find(u=>u.id===previous?.upstreamId)?.defaultModel||slot.slotId;
   const {model,upstreamId}=target;
   const provider=upstreams.find(u=>u.id===upstreamId);
   const saved=initialSingle?.targets[0];
   const original=saved?.upstreamId===upstreamId && (saved.model||provider?.defaultModel)===model ? initialSingle : undefined;
   return {...slot,...slotNameForModel(slot,priorModel,model),
     ...primarySettings(model,provider,findCap(upstreamId,model),original),
     supportsImages:original?.supportsImages??nativeDefault(target,upstreams,capabilities),
     targets:[target,...backups]};
 };
 const setPrimary=(slot:Slot,upstreamId:string)=>{
   if(!upstreamId)return slot;
   const existing=slot.targets.find(x=>x.upstreamId===upstreamId);
   const model=existing?.model||inferDefaultModelForUpstream(upstreamId,upstreams,routes,'general',capabilities);
   const next=withModel(slot,{...existing,upstreamId,model},slot.targets.slice(1).filter(x=>x!==existing));
   // Promoting the only explicit backup must not switch on global spending.
   if(slot.targets.length>1 && next.targets.length===1)next.inheritFailure=false;
   return next;
 };
 const setModel=(model:string)=>{
   if(!draft?.targets[0])return;
   resetCaps();
   setDraft(withModel(draft,{...draft.targets[0],model},draft.targets.slice(1)));
 };
 const selectable=(u:Upstream)=>!guided || providerReady(u);
 const upstreamOptions=(current:string)=><>{!upstreams.some(u=>u.id===current)&&<option value={current}>{current||t.routing.chooseUpstream}</option>}{upstreams.map(u=><option key={u.id} value={u.id} disabled={!selectable(u)}>{u.name}{u.enabled?'':t.routing.disabled}</option>)}</>;
 // Enrolled models under this provider come first, followed by defaultModel, routed models, and preset suggestions.
 const knownModels=(upstreamId:string)=>getKnownModelsForUpstream(upstreamId,upstreams,routes);
 // Keep the full catalog for edits and saves. Only the workbench list is filtered.

 const model=effectiveModel(draft);
 const provider=upstreams.find(u=>u.id===draft?.targets[0]?.upstreamId);
 const hint=modelHint(provider,model);
 const known=knownModels(draft?.targets[0]?.upstreamId||'');
 const isManual=!!draft?.targets[0]?.upstreamId&&(manual||!known.includes(model));
 const inherited=draft?inheritedFallbacks(draft,routes,upstreams,capabilities):{};
 const zh=lang==='zh';
 const primary=draft?.targets[0]&&{...draft.targets[0],model};
 const visionMode=draft?fallbackMode(draft,'vision'):'global';
 const failureMode=localBackup?'local':draft?fallbackMode(draft,'failure'):'global';
 const emptyBackup=failureMode==='local'&&(draft?.targets.length??0)<2;
 const duplicateBackup=draft?.targets.some((target,index,targets)=>
   targets.slice(0,index).some(other=>sameDestination(target,other,upstreams,draft.slotId)));
 const sameReader=!!(draft?.visionFallback?.model && primary &&
   sameDestination(primary,draft.visionFallback,upstreams,draft.slotId));
 const fallbackIssue=sameReader ? (zh?'请选择与主模型不同的代读模型。':'Choose a reader different from the primary.')
   : draft?.visionFallback ? visionTargetIssue(draft.visionFallback,upstreams,capabilities,zh) : undefined;
 const savedFallback=routes.slots.find(s=>s.slotId===origin)?.visionFallback;
 const unchangedFallback=savedFallback?.upstreamId===draft?.visionFallback?.upstreamId &&
   savedFallback?.model===draft?.visionFallback?.model;
 const sameTargets=!!initialSingle&&JSON.stringify(initialSingle.targets)===JSON.stringify(draft?.targets);
 const resolvedSlotId=draft?resolveEditedSlotId({
   origin,
   draftSlotId:draft.slotId,
   slotIdTouched,
   initialModel,
   nextModel:model,
   slots:routes.slots,
 }):'';
 const duplicateSlotId=!!resolvedSlotId&&routes.slots.some(s=>s.slotId!==origin&&s.slotId===resolvedSlotId);
 const reservedSlotId=!!resolvedSlotId&&resolvedSlotId!==origin&&!!parseModelEffort(resolvedSlotId).effort;
 const invalidSlotId=slotIdTouched&&(!resolvedSlotId||duplicateSlotId||reservedSlotId);
 const invalidLimits=!!draft&&(!Number.isSafeInteger(draft.maxTokens)||!Number.isSafeInteger(draft.maxOutputTokens)||draft.maxOutputTokens<1||draft.maxTokens<2*draft.maxOutputTokens);
 const invalidFallback=emptyBackup||pendingBackup||invalidLimits||invalidSlotId||(!sameTargets&&duplicateBackup)||
   !!(fallbackIssue&&(!unchangedFallback||(!sameTargets&&sameReader)));
 const closeEditor = () => {
   setConfirmLeave(undefined);
   setAnchor(undefined);
   guided?.closed(false);
   setChoosing(false);
   setGroupDraft(undefined);
   setPendingGroup(undefined);
   setDraft(null);
   setInitialSingle(undefined);
 };
 const goToFallback=(role:FallbackRole)=>{
   if(committing)return;
   closeEditor();
   onConfigureFallback?.(role);
 };
 const configure=onConfigureFallback?(role:FallbackRole)=>{
   if(committing)return;
   if(!initialSingle||pendingGroup||pendingBackup||JSON.stringify(initialSingle)!==JSON.stringify(draft))setConfirmLeave(role);
   else goToFallback(role);
 }:undefined;
 usePendingRequest(fallbackRequest??null,request=>{
   const slot=routes.slots.find(item=>item.slotId===request.slotId);
   if(slot){
     selectSlot(slot.slotId);
     if(isGroup(slot))setGroupDraft(slot);
     else open(slot);
     setAnchor(request.role==='vision'?'image':request.role==='context'?'context':'backup');
   }
   onFallbackOpened?.();
 });
 usePendingRequest(editor===''?'create':null,()=>{
   open();
   const provider=guided?.providerId;
   if(provider)setDraft(current=>current?setPrimary(current,provider):current);
   setChoosing(!guided);
   clearEditor();
 });
 return <div><RouteWorkbench sidecars={sidecars} create={create} onSortingChange={onSortingChange} inspect={inspect} selectedSlot={selectedSlot} selectSlot={selectSlot} routes={routes} records={records} upstreams={upstreams} capabilities={capabilities} choose={choose} probeGroup={runGroup} test={test}
   edit={(s,section)=>{
     if(isGroup(s))setGroupDraft(s);
     else open(s);
     setAnchor(section);
   }} run={onProbe||probe?s=>void runTest(s.slotId):undefined} multimodal={!!onProbe} remove={remove} testing={testing} reorder={reorderSlots} setDefault={s=>void save({...routes,defaultSlotId:s.slotId})}/>
   {choosing && <SlotTypePicker close={closeEditor} choose={kind=>{
     setChoosing(false);
     if(kind==='group') setGroupDraft(null);
   }}/>}
   {groupDraft!==undefined&&<OrchestratorDeck initialSection={anchor} initial={groupDraft} routes={routes} upstreams={upstreams} capabilities={capabilities}
     save={initialSingle?saveWithOverrides:save} selected={selectSlot}
     upgrade={initialSingle&&draft?{source:initialSingle,autoCheck,visionTouched,back:()=>setGroupDraft(undefined)}:undefined}
     onProbeVision={onProbeVision?target=>onProbeVision(target,groupDraft?.slotId):undefined}
     resume={draft?pendingGroup:undefined}
     backToTypes={draft&&!origin?input=>{setPendingGroup(input);setGroupDraft(undefined);setChoosing(true)}:undefined}
     close={closeEditor}/>}
   {groupTest&&<GroupResults {...groupTest} close={()=>setGroupTest(null)}/>}
   {!choosing&&draft&&groupDraft===undefined&&<ModalBackdrop close={()=>{if(!committing)closeEditor()}}><div className="modal-card slot-editor" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}>
   <div className="modal-header">
    {!origin && !guided && <button type="button" data-back-type className="icon-button" aria-label={lang==='zh'?'返回选择类型':'Back to slot types'} disabled={committing} onClick={()=>setChoosing(true)}><ChevronLeft size={18}/></button>}
    <SlotGlyph size={22}/><h3>{guided&&<small className="setup-progress" data-guide="slot">{lang==='zh'?'2 / 2　选择模型':'2 / 2　Choose a model'}</small>}{origin ? (lang==='zh'?'编辑模型槽位':'Edit model slot') : (lang==='zh'?'添加单个模型':'Add a single model')}</h3>
    <button className="icon-button" title={t.modal.close} aria-label={t.modal.close} disabled={committing} onClick={closeEditor}><X size={16}/></button>
   </div>
   <div ref={editorBody} className="modal-body">
   {staleSingle&&<p role="alert" className="error">{zh?'槽位已在其他位置变更，请关闭后重新编辑。':'The slot changed elsewhere. Close and reopen it.'}</p>}
   <div className="form-grid">
     <label className="full slot-display-name">{t.routing.displayName}
       <input value={draft.displayName} placeholder={model||(zh?'跟随所选模型':'Use the selected model name')}
         onChange={e=>setDraft({...draft,...editedSlotName(e.target.value)})}/>
       <small>{zh?'默认跟随主模型，清空名称可恢复。':'Follows the primary model. Clear a custom name to reset.'}</small>
     </label>
     <label>{L.provider}<select value={draft.targets[0]?.upstreamId||''} onChange={e=>{setManual(false);resetCaps();setDraft(setPrimary(draft,e.target.value))}}>{upstreamOptions(draft.targets[0]?.upstreamId||'')}</select></label>
     <label>{t.routing.targetModel}<select disabled={!draft.targets[0]?.upstreamId} value={isManual?MANUAL:model} onChange={e=>{if(e.target.value===MANUAL)setManual(true);else{setManual(false);setModel(e.target.value)}}}>{!draft.targets[0]?.upstreamId&&<option value="">{lang==='zh'?'请先选择供应商':'Choose a provider first'}</option>}{known.map(m=><option key={m} value={m}>{m}</option>)}<option value={MANUAL}>{L.manual}</option></select>{isManual&&<input autoFocus disabled={!draft.targets[0]?.upstreamId} placeholder={lang==='zh'?'输入模型 ID':'Enter a model ID'} value={model} onChange={e=>{setManual(true);setModel(e.target.value)}}/>}</label>
     {offerAutoCheck && <label className="full slot-auto-check">
      <input type="checkbox" data-vision-auto checked={autoCheck} onChange={e=>setAutoCheck(e.target.checked)}/>
      <small data-vision-auto-note>{zh?'保存后发送一张合成图检测主模型，可能计费。通过后启用原生识图。':
        'Test the primary with one synthetic image after saving. Charges may apply. A pass enables native vision.'}</small>
     </label>}
    </div>
    <SlotThinking slot={draft} model={model} provider={provider} initialFocus={anchor==='thinking'}
      profile={findCap(draft.targets[0]?.upstreamId||'',model)} manual={thinkingTouched}
      onChange={(next,manual)=>{if(manual!==undefined)setThinkingTouched(manual);setDraft(next)}}/>
    <details className="disclosure" data-slot-advanced open={anchor==='image'||anchor==='backup'||anchor==='context'}>
     <summary>{zh?'高级设置':'Advanced settings'}<small className={invalidFallback?'error':undefined}>{invalidFallback
       ? (zh?'请完善兜底设置':'Finish fallback setup') : (zh?'模型兜底与上下文':'Fallbacks and context')}</small></summary>
     <div className="disclosure-body">
      {primary&&<>
       <SlotFallbackMode role="vision" mode={visionMode} slot={draft} upstreams={upstreams}
         configured={routes.fallbacks?.vision} active={inherited.vision} zh={zh}
         onConfigure={configure} onChange={mode=>setDraft(changeFallbackMode(draft,'vision',mode))}/>
       <VisionFallbackEditor primary={primary} nativeEnabled={draft.supportsImages}
         single={{mode:visionMode,active:inherited.vision,prefersNative:visionTouched||prefersNative(draft,upstreams,capabilities)}}
         automatic={offerAutoCheck?{enabled:autoCheck,set:setAutoCheck}:undefined}
         nativeOverride={visionTouched?draft.supportsImages:undefined} capabilities={capabilities}
         onProbeVision={onProbeVision?target=>onProbeVision(target,origin||undefined):undefined}
         onUseNative={()=>{
           setVisionTouched(nativeVisionRecord(primary,capabilities)?.supportsImages===false);
           setDraft({...draft,supportsImages:true});
         }}
         value={draft.visionFallback} issue={fallbackIssue} upstreams={upstreams} routes={routes} zh={zh}
         onChange={target=>setDraft({...draft,visionFallback:target,inheritVision:false})}/>
       <SlotFallbackMode role="failure" mode={failureMode} slot={draft} upstreams={upstreams}
         configured={routes.fallbacks?.failure} active={inherited.failure} zh={zh}
         onConfigure={configure} onChange={mode=>{
           setLocalBackup(mode==='local');
           setDraft(changeFallbackMode(draft,'failure',mode));
         }}/>
       {failureMode==='local'&&<>
        {emptyBackup&&<small className="muted">{zh?'请添加备援模型，或将故障备援设为关闭。':'Add a backup or turn failure backup off.'}</small>}
        <SlotBackups slot={draft} routes={routes} upstreams={upstreams} embedded onPendingChange={setPendingBackup}
          onChange={targets=>{setLocalBackup(true);setDraft({...draft,targets,inheritFailure:false})}}/>
       </>}
      </>}
      <div className="form-grid">
       <label className="full">{zh?'槽位 ID（客户端可见）':'Slot ID (visible to clients)'}
        <input data-slot-id type="text" value={slotIdTouched?draft.slotId:resolvedSlotId}
         onChange={e=>{setSlotIdTouched(true);setDraft({...draft,slotId:e.target.value})}}/>
       </label>
       {origin&&resolvedSlotId&&resolvedSlotId!==origin&&(
        <div className="full" style={{display:'flex',flexWrap:'wrap',gap:'8px',alignItems:'center'}}>
         <small className="muted">
          {zh?`更换目标模型后将同步更新槽位 ID：${origin} → ${resolvedSlotId}`:`Slot ID will update with the new model: ${origin} → ${resolvedSlotId}`}
         </small>
         <button type="button" className="text-button" data-keep-origin-id
          onClick={()=>{setSlotIdTouched(true);setDraft({...draft,slotId:origin})}}>
          {zh?'保留原 ID':'Keep original ID'}
         </button>
        </div>
       )}
       {invalidSlotId&&(
        <div className="full">
         <small role="alert" className="error">
          {!resolvedSlotId?(zh?'槽位 ID 不能为空。':'Slot ID is required.')
           :duplicateSlotId?(zh?'槽位 ID 与其他槽位重复。':'Slot ID already exists.')
           :(zh?'槽位 ID 不能以思考档位后缀结尾。':'Slot ID cannot end with an effort suffix.')}
         </small>
        </div>
       )}
       <label>{t.routing.contextTokens}<TokenInput value={draft.maxTokens}
                  change={value => setDraft({...draft,maxTokens: value})}/></label>
       <label>{t.routing.maxOutput}<TokenInput output value={draft.maxOutputTokens}
                  change={value => setDraft({...draft,maxOutputTokens: value})}/></label>
       <div className="full" style={{display:'flex',flexWrap:'wrap',gap:'6px',alignItems:'center'}}>
        <small className="muted">{zh?'非标中转快捷上限：':'Quick relay caps:'}</small>
        {CONTEXT_WINDOW_PRESETS.map(preset=>(
         <button key={preset} type="button" className="text-button" data-context-preset={preset}
          onClick={()=>setDraft(applyContextWindow(draft,preset))}>
          {preset===65_536?'64K':`${Math.round(preset/1000)}K`}
         </button>
        ))}
        {model&&<button type="button" data-model-limits className="text-button" onClick={()=>{
         const {maxTokens,maxOutputTokens}=primarySettings(model,provider);
         setDraft({...draft,maxTokens,maxOutputTokens});
        }}>{hint?.maxTokens||hint?.maxOutputTokens
          ? (zh?'恢复模型配置中的上限':'Restore model limits')
          : (zh?'恢复推荐上限':'Restore suggested limits')}</button>}
       </div>
       {invalidLimits&&<div className="full">
        <small role="alert" className="error">
         {zh?'上下文长度须为整数，且至少为最大输出长度的两倍。':'Context window must be a whole number at least twice the max output.'}
        </small>
        {Number.isSafeInteger(draft.maxTokens)&&draft.maxTokens>=2048&&draft.maxTokens<2*draft.maxOutputTokens&&(
         <button type="button" className="text-button" data-sync-max-output style={{marginLeft:'8px'}}
          onClick={()=>setDraft(applyContextWindow(draft,draft.maxTokens))}>
          {zh?`同步最大输出为 ${Math.floor(draft.maxTokens/2).toLocaleString()}`:`Sync max output to ${Math.floor(draft.maxTokens/2).toLocaleString()}`}
         </button>
        )}
       </div>}
      </div>
     {initialSingle&&<div className="full">
       <button type="button" className="text-button" data-upgrade-slot
         disabled={committing||staleSingle||invalidFallback}
         onClick={()=>{setAnchor(undefined);setGroupDraft(asGroupDraft(draft))}}>
         <Layers size={15}/>{zh?'升级为编排组':'Convert to model group'}
       </button>
       <small>{zh?'保留槽位 ID、独立备援和图片设置，不再使用全局兜底。在编排组编辑器中保存后生效。':'Keep the slot ID and local backups and image settings. Global fallbacks no longer apply. Save the group to apply.'}</small>
     </div>}
     </div>
    </details>
   </div>
   <div className="modal-footer"><button className="secondary-button" disabled={committing} onClick={closeEditor}>{t.modal.cancel}</button><button className="primary-button" disabled={committing||staleSingle||invalidFallback||!model.trim()||!draft.targets[0]?.upstreamId||
    (!!guided&&!upstreams.some(u=>u.id===draft.targets[0]?.upstreamId&&selectable(u)))} onClick={async()=>{if(committing)return;setCommitting(true);try{if(await commit(draft.visionFallback?{...draft,visionFallback:{...draft.visionFallback,model:draft.visionFallback.model.trim()}}:draft)){if(guided){setDraft(null);guided.closed(true)}else closeEditor()}}finally{setCommitting(false)}}}>{guided?(lang==='zh'?'保存并完成':'Save and finish'):origin?t.modal.save:lang==='zh'?'添加':'Add'}</button></div>
  </div></ModalBackdrop>}
  {confirmLeave&&<Prompt title={zh?'有未保存的修改':'Unsaved changes'} close={()=>setConfirmLeave(undefined)}>
    <p>{zh?'前往扩展能力会放弃本次编辑。':'Opening Capabilities discards the current edits.'}</p>
    <button className="secondary-button" onClick={()=>setConfirmLeave(undefined)}>{zh?'继续编辑':'Keep editing'}</button>
    <button className="primary-button discard" onClick={()=>goToFallback(confirmLeave)}>{zh?'放弃并前往':'Discard and continue'}</button>
  </Prompt>}

 </div>;
}
