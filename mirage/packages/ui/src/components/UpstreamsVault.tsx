import { AgnesTrial } from './AgnesTrial';
import { AGNES_MODEL, isTrialEndpoint, newProviderDraft, trialMode } from '../agnes-trial';
import { Prompt } from './Workspace';
import { ModalBackdrop } from './ModalBackdrop';
import {Fragment, useEffect, useRef, useState} from 'react';
import {Copy, CircleAlert, ChevronDown, ChevronRight, ClipboardPaste, Download, Pencil, Plus, Search, Sparkles, Trash2, X, Activity, RefreshCw, Radio} from 'lucide-react';
import type {DiscoveredModel, FetchModelsResult, LocalAppsPreview, NetworkAdvice, NetworkMode, OpenCircuit, ParsedPasteCandidate, Protocol, Routes, Sanitizer, StickyKeyAlert, Upstream} from '../api/client';
import {PROVIDER_PRESETS} from '../presets';
import {fill, protocolLabel, useI18n} from '../i18n.js';
const defaults:Sanitizer={sanitizeSchema:true,extractInlineThinkTags:true,normalizeRoleSequence:true,adaptiveStreamOptions:true,downgradeImagesToText:false,salvageMalformedToolJson:true,autoPromptCaching:true,preserveReasoningContent:'auto'};
const protocols:Protocol[]=['openai','openai-responses','anthropic','google-native'];
const flagKeys=['sanitizeSchema','extractInlineThinkTags','normalizeRoleSequence','adaptiveStreamOptions','downgradeImagesToText','salvageMalformedToolJson','autoPromptCaching'] as const;
import { accountChoices, ImportAccounts } from './ImportAccounts';
import { repairLabel } from './ConfigImportDialog';
import { checkBatch, copyProvider, loopbackUrl } from '../provider-maintenance';
import type { ImportChoice, ImportResult, ParsedImport, ProviderCheck } from '../api/client';
type FetchPayload={upstreamId?:string;protocol?:Protocol;baseUrl?:string;apiKey?:string;networkMode?:NetworkMode;customHeaders?:Record<string,string>};

export default function UpstreamsVault({
 startAdding, onAddingStarted, guidedClose, importBundle, upstreams, save, routes, onSaveRoutes, fetchModels, openCircuits,
 keyAlerts, onResetCircuit, previewLocalApps, applyLocalApps, parseImportText, applyParsedImport, verifyProvider,
}: {
 guidedClose?: (saved:boolean) => void;
 importBundle?: (file:File) => Promise<boolean>;
 startAdding: boolean | 'import' | {id:string}; onAddingStarted: () => void; upstreams: Upstream[]; save: (u: Upstream[]) => Promise<boolean>;
 routes: Routes; onSaveRoutes: (r: Routes) => Promise<boolean>; fetchModels: (p: FetchPayload) => Promise<FetchModelsResult>;
 openCircuits?: OpenCircuit[]; keyAlerts?: StickyKeyAlert[]; onResetCircuit?: (upstreamId: string) => Promise<void>;
 previewLocalApps?: () => Promise<LocalAppsPreview>;
 applyLocalApps?: (choices: ImportChoice[]) => Promise<ImportResult>;
 parseImportText?: (text: string) => Promise<{candidates: ParsedPasteCandidate[]}>;
 applyParsedImport?: (items: ParsedImport[]) => Promise<ImportResult>;
 verifyProvider?: (u: Upstream, live: boolean, activate: boolean) => Promise<ProviderCheck>;
}) {
 const {t,lang}=useI18n();
 const [committing,setCommitting]=useState(false);
 const [draft,setDraft]=useState<Upstream|null>(null);
 const [initialDraft,setInitialDraft]=useState<Upstream|null>(null);
 const [trialKeyEntered,setTrialKeyEntered]=useState(false);
 const keyInput = useRef<HTMLInputElement>(null);
 const [tab,setTab]=useState<'config'|'models'|'compat'>('config');
 const [preset,setPreset]=useState('');
 const [models,setModels]=useState<DiscoveredModel[]>([]);
 const [manual,setManual]=useState<string[]>([]);
 const [picked,setPicked]=useState<Record<string,string>>({});
 const [query,setQuery]=useState('');const [showAll,setShowAll]=useState(false);const [manualId,setManualId]=useState('');
 const [busy,setBusy]=useState(false);const [latency,setLatency]=useState<number|null>(null);const [error,setError]=useState('');const [unsupported,setUnsupported]=useState(false);const [advice,setAdvice]=useState<NetworkAdvice|null>(null);const [multiKey,setMultiKey]=useState(false);const [poolText,setPoolText]=useState('');
 const [health,setHealth]=useState<Record<string,{ok:boolean;amber?:boolean;text:string;tip:string}>>({});const [testing,setTesting]=useState('');
 const [filter,setFilter]=useState('');
 const term=filter.trim().toLowerCase();
 const providers=term?upstreams.filter(u=>[u.name,protocolLabel(t,u.protocol),u.defaultModel,...(u.enabledModels || [])].some(v=>v?.toLowerCase().includes(term))):upstreams;
 const [expanded,setExpanded]=useState<Record<string,boolean>>({});
 const [confirmDelete,setConfirmDelete]=useState<Upstream|null>(null);
 const [importModal,setImportModal]=useState<{tab:'paste'|'apps';loadingApps:boolean;appsData?:LocalAppsPreview;appsSelected:Set<string>;pasteText:string;parsing:boolean;parsed:ParsedPasteCandidate[];pasteSelected:Set<string>;error?:string;importing?:boolean;result?:ImportResult;pastePools?:Record<string,string>;appPools?:Record<string,string>}|null>(null);
 const L=(zh:string,en:string)=>lang==='zh'?zh:en;
 const openImport=async()=>{
  setImportModal({tab:'paste',loadingApps:false,appsSelected:new Set(),pasteText:'',parsing:false,parsed:[],pasteSelected:new Set()});
 };
 const bundleInput = useRef<HTMLInputElement>(null);
 const closeImport=()=>{
  if(importModal?.importing)return;
  setImportModal(null);
  guidedClose?.(!!importModal?.result?.imported);
 };
 const closeProvider=()=>{
  if(committing)return;
  setDraft(null);
  guidedClose?.(false);
 };
 const scanApps=async()=>{
  if(previewLocalApps){
   setImportModal(m=>m?{...m,loadingApps:true,error:undefined}:null);
   try{
    const appsData=await previewLocalApps();
    const preselect=new Set(appsData.candidates.filter(c=>!c.alreadyExists&&!c.duplicateOf).map(c=>c.sourceId));
    setImportModal(m=>m?{...m,loadingApps:false,appsData,appsSelected:preselect,appPools:{}}:null);
   }catch(e){setImportModal(m=>m?{...m,loadingApps:false,error:e instanceof Error?e.message:String(e)}:null)}
  }
 };
 const runSmartParse=async(text:string)=>{
  if(!parseImportText||!text.trim())return;
  setImportModal(m=>m?{...m,parsing:true,error:undefined}:null);
  try{
   const res=await parseImportText(text);
   const preselect=new Set(res.candidates.filter(c=>!c.alreadyExists&&!c.duplicateOf).map(c=>c.sourceId));
   setImportModal(m=>m?.pasteText===text?{...m,parsing:false,parsed:res.candidates,pasteSelected:preselect,pastePools:{}}:m);
  }catch(e){setImportModal(m=>m?{...m,parsing:false,error:e instanceof Error?e.message:String(e)}:null)}
 };
 const readClipboard=async()=>{
  try{
   const text=await navigator.clipboard.readText();
   if(!text.trim())return;
   setImportModal(m=>m?{...m,pasteText:text}:null);
   await runSmartParse(text);
  }catch(e){setImportModal(m=>m?{...m,error:L('无法自动读取剪贴板，请直接在下方 Cmd+V 粘贴','Clipboard access blocked — paste directly below')}:null)}
 };
 const runUnifiedImport=async()=>{
  if(!importModal || importModal.importing)return;
  setImportModal({...importModal,importing:true,error:undefined});
  try {
   let result: ImportResult | undefined;
   if(importModal.tab==='paste' && applyParsedImport){
    const choices=accountChoices(importModal.parsed,importModal.pasteSelected,importModal.pastePools ?? {});
    result=await applyParsedImport(importModal.parsed.map((c,i)=>({
     ...choices[i],name:c.name,protocol:c.protocol,baseUrl:c.baseUrl,apiKey:c.apiKey,
     defaultModel:c.defaultModel,enabledModels:c.enabledModels,
    })));
   }else if(importModal.tab==='apps' && applyLocalApps && importModal.appsData){
    result=await applyLocalApps(accountChoices(importModal.appsData.candidates,importModal.appsSelected,importModal.appPools ?? {}));
   }
   setImportModal(result ? {...importModal,importing:false,result,pasteText:'',parsed:importModal.parsed.map(c=>({...c,apiKey:''}))} : null);
  }catch(e){
   const message=e instanceof Error && e.message==='409'
    ? L('来源或本机配置已变更，请重新扫描或识别。','Source or local settings changed. Scan or parse again.')
    : L('导入失败，请核对所选账号。','Import failed. Check the selected accounts.');
   setImportModal(m=>m?{...m,importing:false,error:message}:null);
  }
 };

 const enrolledModels=(u:Upstream):string[]=>u.enabledModels?.length?u.enabledModels:(u.defaultModel?[u.defaultModel]:[]);
 const isInSlot=(upstreamId:string,modelId:string)=>routes.slots.some(s=>s.targets.some(x=>x.upstreamId===upstreamId&&(x.model||s.slotId)===modelId));
 const bound=(id:string)=>routes.slots.filter(s=>s.targets.some(x=>x.upstreamId===id)).length;
 const short=(e:string)=>{const m=e.match(/\b[1-5]\d{2}\b/);return m?`${m[0]} / ${t.upstreams.abnormal}`:t.upstreams.abnormal};
 const cycleNetworkMode=(u:Upstream)=>{const order:NetworkMode[]=['auto','direct','system-proxy'];const cur:NetworkMode=u.networkMode??'auto';const next=order[(order.indexOf(cur)+1)%order.length]!;void save(upstreams.map(x=>x.id===u.id?{...x,networkMode:next}:x))};
 const [batch, setBatch] = useState<{busy:boolean;live:boolean;failed:string[];total:number}>();
 const checkProvider = async (u: Upstream, live = false, activate = false) => {
  try {
   const result = verifyProvider
    ? await verifyProvider(u, live, activate)
    : await fetchModels({upstreamId:u.id});
   const ok = result.ok && !result.unsupportedListing;
   const message = result.error || '';
   const text = ok ? (live ? L('推理通过','Inference OK') : Math.round(result.latencyMs)+' ms')
    : result.unsupportedListing ? L('未验证','Unverified') : short(message);
   const tip = result.unsupportedListing ? t.upstreams.unsupportedListing : message || Math.round(result.latencyMs)+' ms';
   setHealth(h=>({...h,[u.id]:{ok,amber:result.unsupportedListing,text,tip}}));
   return ok;
  }catch(e){
   const msg=e instanceof Error?e.message:String(e);
   const tip=msg==='409'?L('设置已变更，请刷新并重新确认。','Settings changed. Refresh and confirm again.'):msg;
   setHealth(h=>({...h,[u.id]:{ok:false,text:short(msg),tip}}));
   return false;
  }
 };
 const [livePlan,setLivePlan]=useState<{items:Upstream[];batch:boolean}>();
 const plannedCalls=livePlan?.items.reduce((sum,u)=>sum+Math.max(1,u.apiKeyCount??1),0)??0;
 const quickTest = async (u: Upstream, live = false, confirmed=false) => {
  if(testing || batch?.busy)return;
  if(live&&!confirmed){setLivePlan({items:[u],batch:false});return}
  setTesting(u.id);
  try { await checkProvider(u,live,!!u.repair); }
  finally { setTesting(''); }
 };
 const eligible = providers.filter(u=>u.enabled && !u.repair);
 const liveEligible = eligible.filter(u=>u.defaultModel||u.enabledModels?.length);
 const retryList = (batch?.live ? liveEligible : eligible).filter(u=>batch?.failed.includes(u.id));
 const runBatch = async (list: Upstream[], live: boolean, confirmed=false) => {
  if(!list.length || testing || batch?.busy)return;
  if(live&&!confirmed){setLivePlan({items:list,batch:true});return}
  setBatch({busy:true,live,total:list.length,failed:[]});
  const failed=await checkBatch(list, item=>checkProvider(item,live));
  setBatch({busy:false,live,total:list.length,failed});
 };
 const open=(u?:Upstream,trial=false)=>{
  const next = u ? {...u} : newProviderDraft(upstreams, defaults, trial);
  const initial:Record<string,string>={};
  for(const mid of enrolledModels(next))initial[mid]='';
  setInitialDraft(u ? null : next);
  setTrialKeyEntered(false);
  setDraft(next);
  setPicked(initial);setModels([]);setManual(Object.keys(initial));setPreset('');setQuery('');setShowAll(false);setManualId('');setLatency(null);setError('');setUnsupported(false);setAdvice(null);setMultiKey((u?.apiKeyCount??0)>1);setPoolText('');setTab('config');
 };
 const trial = trialMode(draft, initialDraft, picked,
  !!(busy || committing || preset || manual.length || manualId || models.length || multiKey || error || unsupported));
 const fillTrial = () => {
  if (!draft || trial === 'ready') open(undefined, true);
 };
 const trialDraft = !!initialDraft?.enabledModels?.includes(AGNES_MODEL);
 const trialEndpoint = trialDraft && draft && isTrialEndpoint(draft);
 const locked = trialDraft && trialKeyEntered;
 const changeEndpoint = (next: Upstream) => {
  if (locked) return;
  if (trialEndpoint && !isTrialEndpoint(next)) {
   // Don't carry the suggested model to another provider. Leave manual choices alone.
   removeManual(AGNES_MODEL);
   setDraft({...next, enabledModels:undefined});
  } else setDraft(next);
 };
 useEffect(()=>{
  if (initialDraft?.enabledModels?.includes(AGNES_MODEL)) {
   keyInput.current?.focus({preventScroll:true});
   keyInput.current?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
 },[initialDraft]);
 const applyPreset=(id:string)=>{
  if(locked)return;
  const p=PROVIDER_PRESETS.find(x=>x.id===id);
  setPreset(id);
  if(p&&draft){
   changeEndpoint({...draft,name:lang==='zh'?p.nameZh:p.nameEn,protocol:p.protocol,baseUrl:p.baseUrl});
   if(p.suggestedModels.length)setManual(prev=>[...new Set([...prev,...p.suggestedModels])]);
  }
 };
 const run=async(overrideMode?:NetworkMode)=>{if(!draft)return;setBusy(true);setError('');setUnsupported(false);try{
  const mode=overrideMode??draft.networkMode;
  const isStored=upstreams.some(u=>u.id===draft.id);
  const r=await fetchModels(isStored
   ?{upstreamId:draft.id,customHeaders:draft.customHeaders,protocol:draft.protocol,baseUrl:draft.baseUrl,...(draft.apiKey?{apiKey:draft.apiKey}:{}),...(mode?{networkMode:mode}:{})}
   :{customHeaders:draft.customHeaders,protocol:draft.protocol,baseUrl:draft.baseUrl,apiKey:draft.apiKey||'',networkMode:mode});
  setAdvice(r.networkAdvice??null);
  if(r.ok){setModels(r.models);setLatency(r.latencyMs);if(r.models.length)setTab('models')}else if(r.unsupportedListing)setUnsupported(true);else setError(fill(t.upstreams.fetchFailed,{e:r.error||''}));
 }catch(e){setError(fill(t.upstreams.fetchFailed,{e:e instanceof Error?e.message:String(e)}))}finally{setBusy(false)}};
 // Save enrolled models purely on this provider (so Model Slots & Orchestrator dropdowns pick from them cleanly).
 const commit=async()=>{if(!draft||committing)return;setCommitting(true);try{
  const enrolled=Object.keys(picked);
  const nextDraft:Upstream={...draft,enabledModels:enrolled.length?enrolled:undefined,defaultModel:enrolled[0]??draft.defaultModel};
  if(await save(upstreams.some(u=>u.id===nextDraft.id)?upstreams.map(u=>u.id===nextDraft.id?nextDraft:u):[...upstreams,nextDraft])){setDraft(null);guidedClose?.(true)}
  }finally{setCommitting(false)}
 };
 const removeUpstream=async(u:Upstream)=>{
  const slots=routes.slots.flatMap(s=>{
   const isOrch=s.kind==='orchestrator'||!!s.synergy?.enabled;
   const nextTargets=s.targets.filter(x=>x.upstreamId!==u.id);
   if(!isOrch&&!nextTargets.length&&s.targets.some(x=>x.upstreamId===u.id))return [];
   const nextSynergy=s.synergy?{...s.synergy,
    executorTarget:s.synergy.executorTarget?.upstreamId===u.id?undefined:s.synergy.executorTarget,
    visionTarget:s.synergy.visionTarget?.upstreamId===u.id?undefined:s.synergy.visionTarget,
    auxiliaryRoles:s.synergy.auxiliaryRoles?.filter(r=>r.target.upstreamId!==u.id)}:undefined;
   return [{...s,targets:nextTargets,...(nextSynergy?{synergy:nextSynergy}:{})}];
  });
  const nextDefault=slots.some(s=>s.slotId===routes.defaultSlotId)?routes.defaultSlotId:(slots[0]?.slotId||'');
  if(JSON.stringify(slots)!==JSON.stringify(routes.slots)||nextDefault!==routes.defaultSlotId){
   if(!await onSaveRoutes({...routes,defaultSlotId:nextDefault,slots})) return;
  }
  if(await save(upstreams.filter(x=>x.id!==u.id)))setConfirmDelete(null);
 };
 const toggle=(id:string)=>setPicked(p=>{const next={...p};if(id in next)delete next[id];else next[id]='';return next});
 const addManual=()=>{const id=manualId.trim();if(!id)return;if(!manual.includes(id))setManual([...manual,id]);setPicked({...picked,[id]:''});setManualId('')};
 const removeManual=(id:string)=>{setManual(prev=>prev.filter(x=>x!==id));setPicked(prev=>{const next={...prev};delete next[id];return next})};
 const all=[...models,...manual.filter(id=>!models.some(m=>m.id===id)).map(id=>({id,displayName:id,category:'manual',isNoise:false}))];
 const noise=all.filter(m=>m.isNoise).length;
 const visible=all.filter(m=>(showAll||!m.isNoise)&&(!query.trim()||m.id.toLowerCase().includes(query.trim().toLowerCase())));

 useEffect(()=>{
  if(!startAdding)return;
  if(startAdding==='import')void openImport();
  else if(!draft){
   const existing=typeof startAdding==='object'?upstreams.find(p=>p.id===startAdding.id):undefined;
   if(existing?.repair?.length===0){
    setFilter('');
    setExpanded(rows=>({...rows,[existing.id]:true}));
   }else open(existing);
  }
  onAddingStarted();
 },[startAdding,onAddingStarted]);
 return <div className="providers-page">
  <div className="view-heading"><span className="muted">{L(`已配置 ${upstreams.length} 个供应商`,`${upstreams.length} configured providers`)}</span><div className="actions">{(previewLocalApps||parseImportText)&&<button className="secondary-button" data-tooltip={L('支持剪贴板/文本智能识别，或从 CC Switch、Claude Code、Codex 等应用导入','Smart-paste text/clipboard, or import from CC Switch, Claude Code, Codex, etc.')} onClick={()=>void openImport()}><Download size={14}/> {L('导入','Import')}</button>}<button className="primary-button" onClick={()=>open()}><Plus size={14}/> {t.upstreams.addProvider}</button></div></div>
  {upstreams.length>0&&<label className="provider-search">
   <Search size={15}/><input type="search" aria-label={L('筛选供应商','Filter providers')} placeholder={L('搜索供应商、协议或模型','Search providers, protocols or models')} value={filter} onChange={e=>setFilter(e.target.value)}/>
   <small>{providers.length} / {upstreams.length}</small>
  </label>}
  {!!providers.length&&<div className="batch-actions">
   {batch&&<span role="status" className="muted">{batch.busy?L('检测中…','Checking…'):L('已检测 '+batch.total+' 项，失败 '+batch.failed.length,batch.total+' checked, '+batch.failed.length+' failed')}</span>}
   {!!retryList.length&&<button className="secondary-button retry-failed" disabled={!!testing||batch?.busy} onClick={()=>void runBatch(retryList,!!batch?.live)}><RefreshCw size={14} aria-hidden="true"/>{L('只重试失败项','Retry failed')} ({retryList.length}){batch?.live?'…':''}</button>}
   <button className="secondary-button batch-check" disabled={!eligible.length||!!testing||batch?.busy} onClick={()=>void runBatch(eligible,false)}><Activity size={14} aria-hidden="true"/>{L('批量检查连接','Check connections')} ({eligible.length})</button>
   {verifyProvider&&<button className="secondary-button batch-inference" disabled={!liveEligible.length||!!testing||batch?.busy} onClick={()=>void runBatch(liveEligible,true)}><Radio size={14} aria-hidden="true"/>{L('批量真实推理','Live inference')} ({liveEligible.length})…</button>}
  </div>}
  {upstreams.length>0&&!providers.length&&<div className="empty panel" role="status">{L('没有匹配的供应商','No matching providers')} <button className="text-button" onClick={()=>setFilter('')}>{L('清除筛选','Clear filter')}</button></div>}
  <div className="slot-list">{providers.map(u=><Fragment key={u.id}>
   <div className="row-card provider-row" tabIndex={0} aria-expanded={!!expanded[u.id]} onClick={()=>setExpanded(e=>({...e,[u.id]:!e[u.id]}))} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==='Enter'||e.key===' ')){e.preventDefault();setExpanded(x=>({...x,[u.id]:!x[u.id]}))}}}>
    <span className="provider-initial" aria-hidden="true">{Array.from(u.name.trim())[0]?.toUpperCase()}</span>
    <div className="provider-main-col">
     <div className="provider-title-line">
      <strong>{u.name}</strong>{u.repair?<span className="mini-tag amber" title={repairLabel(u.repair,lang==='zh')}>{u.repair.length?L('待补齐','Incomplete'):L('待验证','Unverified')}</span>:!u.enabled&&<span className="mini-tag">{L('已停用','Disabled')}</span>}
      <span className={'protocol '+u.protocol}>{protocolLabel(t,u.protocol)}</span>
      {(u.apiKeyCount??0)>1&&<span className="mini-tag tabular-nums">{u.apiKeyCount} Keys</span>}
     </div>
     <div className="provider-meta-line">
      <small>{u.baseUrl||'—'}</small>
      <span onClick={e=>e.stopPropagation()}>
       {(()=>{const mode=u.networkMode??'auto';const cls=mode==='direct'?'direct':mode==='system-proxy'?'proxy':'';const lbl=mode==='direct'?L('直连','Direct'):mode==='system-proxy'?L('系统代理','Proxy'):L('网络: 自动','Net: Auto');return <button type="button" className={'net-pill-btn '+cls} data-tooltip={L('出站网络模式（点击切换：自动 → 直连 → 本机系统代理，无需开 TUN）','Outbound network mode (click to cycle: Auto → Direct → System Proxy)')} onClick={()=>cycleNetworkMode(u)}>{lbl}</button>})()}
      </span>
     </div>
    </div>
    <div className="provider-bound-col">
     <span className="count tabular-nums">{L(`已入库 ${enrolledModels(u).length} 个模型`,`${enrolledModels(u).length} models`)}</span>
     {expanded[u.id]?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
    </div>
    <div className="provider-health-col" onClick={e=>e.stopPropagation()}>
     {health[u.id]
      ?<span className={'mini-tag tabular-nums '+(health[u.id]!.amber?'amber':health[u.id]!.ok?'green':'error')} data-tooltip={health[u.id]!.tip||undefined}>{health[u.id]!.text}</span>
      :<span className="muted tabular-nums" style={{fontSize:11}}>{L('未测试','Untested')}</span>}
    </div>
    <span className="icon-actions" onClick={e=>e.stopPropagation()}>
     {(()=>{const alerts=keyAlerts?.filter(a=>a.upstreamId===u.id)??[];if(!alerts.length)return null;const first=alerts[0]!;const msg=first.status==='exhausted'?L(`Key #${first.keyIndex+1} 额度耗尽 (${first.statusCode})`,`Key #${first.keyIndex+1} exhausted (${first.statusCode})`):L(`Key #${first.keyIndex+1} 失效 (${first.statusCode})`,`Key #${first.keyIndex+1} invalid (${first.statusCode})`);return <button type="button" className="mini-tag error tabular-nums" style={{border:0,cursor:'pointer'}} data-tooltip={L('持久化告警：请编辑替换失效密钥，或点击清除标记','Persistent alert: edit to replace key, or click to clear')} onClick={()=>open(u)}>{msg}{alerts.length>1?` +${alerts.length-1}`:''}</button>})()}
     {(()=>{const cb=openCircuits?.find(c=>c.upstreamId===u.id);if(!cb)return null;const sec=Math.max(1,Math.ceil(cb.remainingCooldownMs/1000));return <button type="button" className="mini-tag amber tabular-nums" style={{border:0,cursor:'pointer'}} data-tooltip={L('点击立即复位熔断冷却','Click to reset circuit breaker immediately')} onClick={()=>void onResetCircuit?.(u.id)}>{cb.state==='open'?L(`熔断 ${sec}s · 复位`,`Open ${sec}s · Reset`):L('半开试探 · 复位','Half-open · Reset')}</button>})()}
     <button className="inline-test" disabled={!!testing||batch?.busy||(!verifyProvider&&!!u.repair&&!u.repair.length)} onClick={()=>u.repair?.length?open(u):void quickTest(u)}>
      <Activity size={15}/>{u.repair?(u.repair.length?L('补齐','Repair'):L('验证并启用','Verify & enable')):L('测试连接','Test')}
     </button>
     <button className="icon-button" data-tooltip={L('编辑供应商与模型','Edit provider & models')} aria-label={L('编辑供应商与模型','Edit provider & models')} onClick={()=>open(u)}><Pencil size={14}/></button>

    </span>
   </div>
   {expanded[u.id]&&<div className="provider-expanded-list">
    <div className="repair-actions">
     <button className="text-button provider-copy" onClick={()=>open(copyProvider(u,u.name+L(' 副本',' copy')))}><Copy size={14}/>{L('复制为新账号','Duplicate as new account')}</button>
     {verifyProvider&&!u.repair?.length&&enrolledModels(u).length>0&&<button className="text-button" disabled={!!testing||batch?.busy} onClick={()=>void quickTest(u,true)}>{u.repair?L('推理验证并启用…','Test inference & enable…'):L('真实推理…','Live inference…')}</button>}
     {u.repair&&<small>{u.repair.length?repairLabel(u.repair,lang==='zh'):L('不支持列出模型时请选好模型后用真实推理验证。','If listing is unsupported, choose a model and verify via live inference.')}</small>}
    </div>
    <button className="text-button danger provider-delete" onClick={()=>setConfirmDelete(u)}><Trash2 size={14}/>{t.upstreams.deleteUpstream}</button>{enrolledModels(u).length?enrolledModels(u).map(mid=><div className="provider-expanded-item" key={mid}><code style={{fontSize:12,fontWeight:600}}>{mid}</code>{isInSlot(u.id,mid)&&<span className="mini-tag green">{L('已上槽位','In slot')}</span>}</div>):<div className="provider-expanded-item"><small className="muted">{L('暂未入库模型，点击编辑勾选入库','No models enrolled yet — click Edit to select')}</small></div>}</div>}
  </Fragment>)}</div>
  {!upstreams.length&&!draft&&<AgnesTrial mode="ready" fill={fillTrial} standalone/>}
  {draft&&<ModalBackdrop close={closeProvider}><div className="modal-card" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}>
   <div className="modal-header"><h3>{guidedClose&&<small className="setup-progress" data-guide="provider">{L('1 / 2　连接供应商','1 / 2　Connect a provider')}</small>}{draft.name||t.upstreams.addProvider}</h3><button className="icon-button" title={t.modal.close} aria-label={t.modal.close} onClick={closeProvider} disabled={committing}><X size={16}/></button></div>
   <div className="modal-tabs" role="tablist">
    <button role="tab" aria-selected={tab==='config'} className={tab==='config'?'on':''} onClick={()=>setTab('config')}>{t.upstreams.tabs.config}</button>
    <button role="tab" aria-selected={tab==='models'} className={tab==='models'?'on':''} onClick={()=>setTab('models')}>
     <span>{L('模型列表','Models')}</span>
     {(Object.keys(picked).length>0||all.length>0)&&<em className="tab-badge tabular-nums">{Object.keys(picked).length}/{all.length}</em>}
    </button>
    <button role="tab" aria-selected={tab==='compat'} className={tab==='compat'?'on':''} onClick={()=>setTab('compat')}>{t.upstreams.tabs.compat}</button>
   </div>
   <div className={'modal-body'+(trial&&tab==='config'?' agnes-editor':'')}>{tab==='config'?<>
    {trial&&<AgnesTrial mode={trial} fill={fillTrial}/>}
    <div className="form-grid">
     <label className="full">{t.upstreams.presetLabel}<select disabled={locked} value={preset} onChange={e=>applyPreset(e.target.value)}><option value="">{trial==='filled'?L('Agnes AI · 试用配置','Agnes AI · Trial'):t.upstreams.presetDesc}</option>
      <optgroup label={L('订阅 · Token Plan / Coding Plan','Subscription · Token / Coding Plan')}>{PROVIDER_PRESETS.filter(p=>p.planType==='plan').map(p=><option key={p.id} value={p.id}>{lang==='zh'?p.nameZh:p.nameEn} · {lang==='zh'?p.tagZh:p.tagEn}</option>)}</optgroup>
      <optgroup label={L('官方按量 API','Official Pay-as-you-go API')}>{PROVIDER_PRESETS.filter(p=>p.planType==='api').map(p=><option key={p.id} value={p.id}>{lang==='zh'?p.nameZh:p.nameEn} · {lang==='zh'?p.tagZh:p.tagEn}</option>)}</optgroup>
      <optgroup label={L('聚合中转 / 自建网关','Aggregators & Gateways')}>{PROVIDER_PRESETS.filter(p=>p.planType==='aggregator').map(p=><option key={p.id} value={p.id}>{lang==='zh'?p.nameZh:p.nameEn} · {lang==='zh'?p.tagZh:p.tagEn}</option>)}</optgroup>
      <optgroup label={L('本地服务与自定义','Local & Custom')}>{PROVIDER_PRESETS.filter(p=>p.planType==='local'||p.planType==='custom').map(p=><option key={p.id} value={p.id}>{lang==='zh'?p.nameZh:p.nameEn} · {lang==='zh'?p.tagZh:p.tagEn}</option>)}</optgroup>
     </select></label>
     <label>{t.upstreams.name}<input value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
     <label>{t.upstreams.protocol}<select disabled={locked} value={draft.protocol} onChange={e=>changeEndpoint({...draft,protocol:e.target.value as Protocol})}>{protocols.map(p=><option key={p} value={p}>{trialEndpoint&&p==='openai'?'OpenAI Chat Completions':protocolLabel(t,p)}</option>)}</select></label>
     <label className="full">{t.upstreams.baseUrl}<input disabled={locked} value={draft.baseUrl} onChange={e=>changeEndpoint({...draft,baseUrl:e.target.value})}/></label>
     <label className="full">
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
       <span>{t.upstreams.apiKey}{(draft.apiKeyCount??0)>1?` (${draft.apiKeyCount} Keys)`:''}</span>
       <button type="button" className="text-button" disabled={locked} onClick={()=>setMultiKey(m=>!m)}>{multiKey?L('切回单 Key 输入','Single key mode'):L('+ 多 Key 池（429 自动轮转）','+ Multi-Key Pool (429 rotation)')}</button>
      </div>
      {multiKey?<textarea rows={3} placeholder={L('每行粘贴一把同供应商 API Key（留空保留现有密钥池）','One API key per line (leave blank to keep existing pool)')} value={poolText} onChange={e=>{
       const val=e.target.value;
       setPoolText(val);
       const list=val.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
       if(trialDraft)setTrialKeyEntered(!!list.length);
       setDraft({...draft,apiKeys:list.length?list:undefined,apiKey:list[0]});
      }} style={{color:'var(--text)',background:'var(--input)',border:'1px solid transparent',borderRadius:7,padding:'8px 10px',fontFamily:'ui-monospace,monospace',fontSize:11,resize:'vertical'}}/>:
      <input ref={keyInput} type="password" autoComplete="new-password" value={draft.apiKey||''} placeholder={draft.hasApiKey?draft.apiKeyMasked:t.upstreams.apiKeyPlaceholder} onChange={e=>{
       const key=e.target.value;
       if(trialDraft)setTrialKeyEntered(!!key);
       setDraft({...draft,apiKey:key||undefined,apiKeys:undefined});
      }}/>}
      <small>{locked?L('清空密钥后可更换供应商、协议、地址或密钥模式。','Clear the key field to change providers, protocols, URLs or key mode.'):trial==='filled'?L('请使用 Agnes AI 控制台中适用的密钥。','Use an eligible key from the Agnes AI console.'):t.upstreams.apiKeyHint}</small>
     </label>
    </div>
    <div className="provider-repair">
     {draft.repair&&<span role="status">{repairLabel(draft.repair,lang==='zh')} · {L('补齐后请保存，再从列表验证并启用。','Save changes, then verify and enable from the list.')}</span>}
     {draft.repair?.includes('query')&&<small>{L('请在地址末尾补齐 ? 后的查询参数。','Restore query parameters after ? in the base URL.')}</small>}
     {[...new Set([...Object.keys(draft.customHeaders??{}),...(draft.repair??[]).filter(k=>k.startsWith('header:')).map(k=>k.slice(7))])].map(name=>{
      const value=draft.customHeaders?.[name]??'';
      const masked=/^\*{3,}$/.test(value);
      return <label key={name}>{L('请求头','Header')} · {name}
       <input type="password" autoComplete="new-password" value={masked?'':value} placeholder={masked?value:''} onChange={e=>setDraft({...draft,customHeaders:{...draft.customHeaders,[name]:e.target.value}})}/>
      </label>;
     })}
     {loopbackUrl(draft.baseUrl)&&<label className="local-exception"><input type="checkbox" checked={!!draft.allowUnauthenticated} onChange={e=>setDraft({...draft,allowUnauthenticated:e.target.checked})}/>{L('此本地服务明确允许免密','Allow this local service to run without a key')}</label>}
    </div>
    <label className="switch-line"><span><strong>{t.upstreams.enable}</strong><small>{t.upstreams.enableDesc}</small></span><button type="button" role="switch" disabled={!!draft.repair} aria-checked={draft.enabled} aria-label={t.upstreams.enable} className={'pill-switch '+(draft.enabled?'on':'')} onClick={()=>setDraft({...draft,enabled:!draft.enabled})}/></label>
    <div className="picker-toolbar" style={{flexWrap:'wrap'}}>
     <button className="secondary-button" disabled={busy||!!draft.repair?.length} onClick={()=>void run()}><Activity size={15}/> {busy?t.upstreams.fetching:t.upstreams.testAndFetch}</button>
     {latency!==null&&<span className="mini-tag green tabular-nums">{Math.round(latency)} {t.inspector.ms}</span>}
     {all.length>0&&<button type="button" className="text-button" style={{marginLeft:'auto'}} onClick={()=>setTab('models')}>{L(`查看模型列表（已选 ${Object.keys(picked).length}/${all.length}）→`,`View models (${Object.keys(picked).length}/${all.length}) →`)}</button>}
     {error&&<span className="error">{error}</span>}
    </div>
    {unsupported&&<div className="provider-notice" role="status"><CircleAlert size={15}/>{t.upstreams.unsupportedListing}</div>}
    {advice?.recommended&&advice.recommended!==(draft.networkMode||'auto')&&<div className="drift-alert" style={{margin:'4px 0 0'}}><span>{advice.reason==='direct_faster'?L(`检测到直连更快（直连 ${advice.directMs}ms vs 代理 ${advice.proxyMs}ms），建议切换为直连模式`,`Direct is faster (${advice.directMs}ms vs proxy ${advice.proxyMs}ms). Switch to Direct?`):advice.reason==='proxy_unreachable'?L(`检测到系统代理不可达但直连通畅（${advice.directMs}ms），建议切换直连`,`System proxy failed while Direct succeeded (${advice.directMs}ms). Switch to Direct?`):advice.reason==='direct_unreachable'?L(`检测到直连不可达，本机系统代理可用（${advice.proxyMs}ms），建议走系统代理`,`Direct unreachable; local system proxy works (${advice.proxyMs}ms). Use System Proxy?`):L(`检测到本机系统代理更快（${advice.proxyMs}ms vs 直连 ${advice.directMs}ms）`,`System proxy is faster (${advice.proxyMs}ms vs direct ${advice.directMs}ms).`)}</span><button type="button" className="secondary-button" style={{padding:'5px 10px'}} onClick={()=>{const rec=advice.recommended!;setDraft({...draft,networkMode:rec});setAdvice(null);void run(rec)}}>{advice.recommended==='direct'?L('一键切换直连','Use Direct'):L('一键走系统代理','Use System Proxy')}</button></div>}
   </>:tab==='models'?<>
    <div className="picker-toolbar" style={{flexWrap:'wrap'}}>
     <button className="secondary-button" disabled={busy} onClick={()=>void run()}><Activity size={15}/> {busy?t.upstreams.fetching:t.upstreams.testAndFetch}</button>
     {latency!==null&&<span className="mini-tag green tabular-nums">{Math.round(latency)} {t.inspector.ms}</span>}
     <span className="count tabular-nums" style={{marginLeft:'auto'}}>{fill(t.upstreams.selectedModels,{n:Object.keys(picked).length})}</span>
     {error&&<span className="error" style={{flexBasis:'100%'}}>{error}</span>}
    </div>
    {unsupported&&<div className="provider-notice" role="status"><CircleAlert size={15}/>{t.upstreams.unsupportedListing}</div>}
    {advice?.recommended&&advice.recommended!==(draft.networkMode||'auto')&&<div className="drift-alert" style={{margin:'0'}}><span>{advice.reason==='direct_faster'?L(`检测到直连更快（直连 ${advice.directMs}ms vs 代理 ${advice.proxyMs}ms），建议切换为直连模式`,`Direct is faster (${advice.directMs}ms vs proxy ${advice.proxyMs}ms). Switch to Direct?`):advice.reason==='proxy_unreachable'?L(`检测到系统代理不可达但直连通畅（${advice.directMs}ms），建议切换直连`,`System proxy failed while Direct succeeded (${advice.directMs}ms). Switch to Direct?`):advice.reason==='direct_unreachable'?L(`检测到直连不可达，本机系统代理可用（${advice.proxyMs}ms），建议走系统代理`,`Direct unreachable; local system proxy works (${advice.proxyMs}ms). Use System Proxy?`):L(`检测到本机系统代理更快（${advice.proxyMs}ms vs 直连 ${advice.directMs}ms）`,`System proxy is faster (${advice.proxyMs}ms vs direct ${advice.directMs}ms).`)}</span><button type="button" className="secondary-button" style={{padding:'5px 10px'}} onClick={()=>{const rec=advice.recommended!;setDraft({...draft,networkMode:rec});setAdvice(null);void run(rec)}}>{advice.recommended==='direct'?L('一键切换直连','Use Direct'):L('一键走系统代理','Use System Proxy')}</button></div>}
    {all.length>0?<>
     <div className="picker-toolbar"><Search size={14}/><input placeholder={t.upstreams.modelSearch} value={query} onChange={e=>setQuery(e.target.value)}/>{noise>0&&<button type="button" className="text-button" onClick={()=>setShowAll(!showAll)}>{fill(t.upstreams.noiseHidden,{n:noise})} · {showAll?t.upstreams.hideNoise:t.upstreams.showAll}</button>}</div>
     <div className="model-picker-list">{visible.map(m=><label key={m.id}><input type="checkbox" checked={m.id in picked} onChange={()=>toggle(m.id)}/><span title={m.id}>{m.id}</span>{m.category==='manual'&&<span className="mini-tag" style={{flex:'none',fontSize:10,padding:'1px 5px'}}>{L('手动','Manual')}</span>}{m.id in picked&&<input type="text" placeholder={t.upstreams.modelDisplayName} value={picked[m.id]||''} onChange={e=>setPicked({...picked,[m.id]:e.target.value})}/>}{m.category==='manual'&&<button type="button" className="icon-button danger" style={{width:24,height:24,flex:'none'}} title={L('移除此手动模型','Remove manual model')} aria-label={L('移除此手动模型','Remove manual model')} onClick={e=>{e.preventDefault();e.stopPropagation();removeManual(m.id)}}><X size={13}/></button>}</label>)}{!visible.length&&<div className="empty compact">{t.upstreams.noModels}</div>}</div>
    </>:<div className="empty compact">{L('点击上方「测试并拉取模型」自动获取，或在下方手动添加模型 ID。','Click "Test & fetch models" above or add a model ID manually below.')}</div>}
    <div className="picker-toolbar"><input placeholder={t.upstreams.customModel} value={manualId} onChange={e=>setManualId(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();addManual()}}}/><button className="secondary-button" disabled={!manualId.trim()} onClick={addManual}>{t.modal.add}</button></div>
    <small className="muted">{t.upstreams.manualModelHint}</small>
   </>:<>
    <p className="muted">{t.upstreams.compatNote}</p>
    {flagKeys.map(key=>{const [title,desc]=t.upstreams.flags[key];const checked=draft.sanitizer[key]??(key==='autoPromptCaching');return <label className="switch-line" key={key}><span><strong>{title}</strong><small>{desc}</small></span><button type="button" role="switch" aria-checked={checked} aria-label={title} className={'pill-switch '+(checked?'on':'')} onClick={()=>setDraft({...draft,sanitizer:{...draft.sanitizer,[key]:!checked}})}/></label>})}
    <div className="form-grid"><label>{t.upstreams.reasoning}<select value={draft.sanitizer.preserveReasoningContent} onChange={e=>setDraft({...draft,sanitizer:{...draft.sanitizer,preserveReasoningContent:e.target.value as Sanitizer['preserveReasoningContent']}})}><option value="auto">{t.upstreams.reasoningAuto}</option><option value="always">{t.upstreams.reasoningAlways}</option><option value="strip">{t.upstreams.reasoningStrip}</option></select></label>
     <label>{t.upstreams.maxOutputCap}<input type="number" min="1" placeholder={t.upstreams.unlimited} value={draft.sanitizer.maxOutputTokensCap||''} onChange={e=>setDraft({...draft,sanitizer:{...draft.sanitizer,maxOutputTokensCap:e.target.value?+e.target.value:undefined}})}/></label>
     <label>{L('保留近期图片数（0 不限）','Max recent images (0 = all)')}<input type="number" min="0" placeholder="4" value={draft.sanitizer.maxHistoryImages??4} onChange={e=>setDraft({...draft,sanitizer:{...draft.sanitizer,maxHistoryImages:e.target.value===''?undefined:Math.max(0,+e.target.value)}})}/></label>
     <label>{L('出站网络模式','Outbound network mode')}<select value={draft.networkMode||'auto'} onChange={e=>setDraft({...draft,networkMode:e.target.value as NetworkMode})}><option value="auto">{L('自动（默认）','Auto (default)')}</option><option value="direct">{L('直连（绕过代理）','Direct (bypass proxy)')}</option><option value="system-proxy">{L('本机系统代理','OS system proxy')}</option></select></label></div>
   </>}</div>
   <div className="modal-footer"><button className="secondary-button" onClick={closeProvider} disabled={committing}>{t.modal.cancel}</button><button className="primary-button" disabled={committing} onClick={commit}>{guidedClose?L('保存并继续','Save and continue'):t.modal.save}</button></div>
  </div></ModalBackdrop>}
  {livePlan&&<Prompt close={()=>setLivePlan(undefined)} title={L('确认推理测试','Confirm inference test')}>
    <p>{L('每把密钥各发送一次真实请求，最多 '+plannedCalls+' 次。供应商可能收费，此测试不计入槽位预算。','One live request per key, up to '+plannedCalls+' calls. Provider charges may apply outside slot budgets.')}</p>
    <div className="vl-diff">{livePlan.items.map(u=><div key={u.id}><strong>{u.name}</strong> · {u.defaultModel||u.enabledModels?.[0]} × {Math.max(1,u.apiKeyCount??1)}</div>)}</div>
    <footer className="vl-actions"><button className="secondary-button" autoFocus onClick={()=>setLivePlan(undefined)}>{t.modal.cancel}</button>
    <button className="primary-button" onClick={()=>{
      setLivePlan(undefined);
      if(livePlan.batch)void runBatch(livePlan.items,true,true);
      else if(livePlan.items[0])void quickTest(livePlan.items[0],true,true);
    }}>{L('开始测试','Start test')}</button></footer>
  </Prompt>}
  {confirmDelete&&<ModalBackdrop close={()=>setConfirmDelete(null)}><div className="modal-card" role="dialog" aria-modal="true" style={{maxWidth:420}} onClick={e=>e.stopPropagation()}>
   <div className="modal-header"><h3>{t.upstreams.deleteUpstream}</h3><button className="icon-button" title={t.modal.close} aria-label={t.modal.close} onClick={()=>setConfirmDelete(null)}><X size={16}/></button></div>
   <div className="modal-body">
    <p style={{margin:0,color:'var(--text)'}}>{L(`确认删除供应商「${confirmDelete.name}」？`,`Delete provider "${confirmDelete.name}"?`)}</p>
    <p className="muted" style={{margin:0}}>{bound(confirmDelete.id)>0
     ?L(`该供应商当前绑定了 ${bound(confirmDelete.id)} 个模型槽位，删除后将自动解绑并清理无可用目标的空槽位。`,`This provider is bound to ${bound(confirmDelete.id)} model slot(s). Deleting it will unbind them and clean up empty slots.`)
     :L('该供应商尚未绑定模型槽位，删除后不会影响现有路由。','No model slots are bound to this provider.')}</p>
   </div>
   <div className="modal-footer"><button className="secondary-button" onClick={()=>setConfirmDelete(null)}>{t.modal.cancel}</button><button className="primary-button" style={{background:'#dc2626',borderColor:'#dc2626'}} onClick={()=>removeUpstream(confirmDelete)}>{t.modal.delete}</button></div>
  </div></ModalBackdrop>}
  {importModal&&<ModalBackdrop close={closeImport}><div className="modal-card import-modal-card" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}>
   <div className="modal-header"><h3>{L('智能导入供应商','Smart Import Providers')}</h3><button className="icon-button" disabled={importModal.importing} title={t.modal.close} aria-label={t.modal.close} onClick={closeImport}><X size={16}/></button></div>
   <div className="modal-tabs import-modal-tabs" role="tablist">
    <button role="tab" disabled={importModal.importing||!!importModal.result} aria-selected={importModal.tab==='paste'} className={importModal.tab==='paste'?'on':''} onClick={()=>setImportModal({...importModal,tab:'paste',error:undefined})}><Sparkles size={14}/><span>{L('智能粘贴 / 记事本识别','Smart Paste / Text')}</span></button>
    <button role="tab" disabled={importModal.importing||!!importModal.result} aria-selected={importModal.tab==='apps'} className={importModal.tab==='apps'?'on':''} onClick={()=>setImportModal({...importModal,tab:'apps',error:undefined})}><Download size={14}/><span>{L('本机应用自动发现','Local Apps Scan')}</span>{importModal.appsData?.candidates.length?<em className="tab-badge tabular-nums">{importModal.appsData.candidates.length}</em>:null}</button>
   </div>
   <div className="modal-body import-modal-body" inert={importModal.importing}>
    {importBundle&&!importModal.result&&<div className="setup-file-import">
     <input ref={bundleInput} type="file" hidden accept=".json,application/json" onChange={async e=>{
       const file=e.target.files?.[0];
       e.target.value='';
       if(!file)return;
       setImportModal({...importModal,importing:true,error:undefined});
       if(await importBundle(file))setImportModal(null);
       else setImportModal(current=>current?{...current,importing:false,error:L('无法预览，请检查 Mirage 配置文件。','Could not preview the Mirage configuration.')}:null);
     }}/>
     <button type="button" data-guide="import-file" className="secondary-button" onClick={()=>bundleInput.current?.click()}>
       <Download size={14}/>{L('选择 Mirage 配置文件','Choose Mirage settings file')}
     </button>
     <small className="muted">{L('先预览差异，再确认导入。','Preview changes before importing.')}</small>
    </div>}
    {importModal.error&&<p className="error" style={{margin:0}}>{importModal.error}</p>}
    {importModal.tab==='paste'?<>
     {!importModal.result&&<><div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,flexWrap:'wrap'}}>
      <small className="muted">{L('支持直接粘贴记事本片段、.env、JSON 或 curl，100% 本地解析绝不外传密钥。','Paste notes, .env, JSON, or curl snippets. Parsed 100% locally.')}</small>
      <div className="actions">
       <button type="button" className="secondary-button" style={{padding:'5px 10px'}} onClick={()=>void readClipboard()}><ClipboardPaste size={13}/> {L('读取剪贴板','Read Clipboard')}</button>
       <button type="button" className="secondary-button" style={{padding:'5px 10px'}} disabled={importModal.parsing||!importModal.pasteText.trim()} onClick={()=>void runSmartParse(importModal.pasteText)}><Sparkles size={13}/> {importModal.parsing?L('识别中…','Parsing…'):L('立即识别','Parse')}</button>
      </div>
     </div>
     <textarea rows={5} placeholder={L('直接 Cmd+V 粘贴任意 API 信息，例如：\n小米 MiMo Token Plan\nhttps://token-plan-cn.xiaomimimo.com/v1\ntp-xxxx...\nmimo-v2.6-pro','Paste any API notes, .env, JSON, or curl here…')} value={importModal.pasteText} onChange={e=>{
      const text=e.target.value;
      setImportModal({...importModal,pasteText:text,parsed:[],pasteSelected:new Set(),parsing:false});
      if((e.nativeEvent as InputEvent).inputType==='insertFromPaste')void runSmartParse(text);
     }} style={{width:'100%',color:'var(--text)',background:'var(--input)',border:'1px solid var(--border)',borderRadius:8,padding:'9px 11px',fontFamily:'ui-monospace,monospace',fontSize:11.5,resize:'vertical'}}/></>}
     {importModal.parsed.length>0?<ImportAccounts candidates={importModal.parsed} selected={importModal.pasteSelected} pools={importModal.pastePools??{}} result={importModal.result}
      update={(pasteSelected,pastePools)=>setImportModal({...importModal,pasteSelected,pastePools})}/>:<small className="muted">{L('粘贴后将自动识别 Base URL、协议、API Key 与模型 ID。','URLs, protocols, API keys, and model IDs are detected automatically on paste.')}</small>}
    </>:<>
     {importModal.loadingApps?<p className="muted">{L('正在只读扫描本机 CC Switch / Claude Code / Codex / Gemini / OpenCode…','Scanning CC Switch, Claude Code, Codex, Gemini, OpenCode read-only…')}</p>
      :!importModal.appsData?<div className="panel">
        <p>{L('仅在点击扫描后读取 CC Switch、Claude Code、Codex、Gemini 和 OpenCode 的本机配置。密钥以掩码显示，确认导入前不会写入。','Scan local CC Switch, Claude Code, Codex, Gemini and OpenCode settings only when requested. Keys are masked. Nothing is saved until you confirm the import.')}</p>
        <button type="button" className="secondary-button scan-local" disabled={!previewLocalApps} onClick={()=>void scanApps()}>{L('扫描本机应用','Scan local apps')}</button>
      </div>
      :!importModal.appsData.candidates.length?<p className="muted">{L('未在本机检测到可导入的外部供应商（已自动跳过本地回环代理）。','No importable providers detected in local apps.')}</p>
      :<>
       <div style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
        <small className="muted">{L('严格只读，绝不改写原软件配置：','Strictly read-only:')}</small>
        {importModal.appsData.sources.map(s=><span className="mini-tag" key={s.id}>{s.label} ({s.count})</span>)}
       </div>
       <ImportAccounts candidates={importModal.appsData.candidates} selected={importModal.appsSelected} pools={importModal.appPools??{}} result={importModal.result}
        update={(appsSelected,appPools)=>setImportModal({...importModal,appsSelected,appPools})}/>
       {!importModal.result&&<button className="text-button" onClick={()=>void scanApps()}>{L('重新扫描','Rescan')}</button>}
      </>}
    </>}
   </div>
   <div className="modal-footer">
    <button className="secondary-button" disabled={importModal.importing} onClick={closeImport}>{importModal.result?L('完成','Done'):t.modal.cancel}</button>
    {!importModal.result&&<button className="primary-button" disabled={importModal.importing||(importModal.tab==='paste'?!importModal.pasteSelected.size:!importModal.appsSelected.size)} onClick={()=>void runUnifiedImport()}>
     {importModal.importing?L('导入中…','Importing…'):L(`导入已选 (${importModal.tab==='paste'?importModal.pasteSelected.size:importModal.appsSelected.size})`,`Import Selected (${importModal.tab==='paste'?importModal.pasteSelected.size:importModal.appsSelected.size})`)}
    </button>}
   </div>
  </div></ModalBackdrop>}
 </div>;
}
