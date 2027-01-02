import type { RestartableDesktopClient } from '../../../core/src/config/restart';
import type { ClientKey, ClientVerification } from '../../../core/src/config/client-keys';
import type { StreamMetrics } from '../../../core/src/types';
import type { UsageOutcomes } from '../../../core/src/inspector/usage-stats';
import type { BudgetPolicy, UsageBudgetReport } from '../../../core/src/inspector/usage-budget-types';
import {adminFailure} from '../feedback';
export type Protocol = 'openai' | 'openai-responses' | 'anthropic' | 'google-native';
export type NetworkMode = 'auto' | 'direct' | 'system-proxy';
export interface NetworkChange {id:string;revision:string;networkMode:NetworkMode}
export type SaveNetwork = (changes:NetworkChange[]) => Promise<Upstream[] | null>;
export interface NetworkAdvice { recommended?:'direct'|'system-proxy'; directOk:boolean; directMs?:number; proxyOk:boolean; proxyMs?:number; reason:'direct_unreachable'|'proxy_unreachable'|'direct_faster'|'proxy_faster'|'comparable'|'both_unreachable' }
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface Sanitizer { sanitizeSchema:boolean; extractInlineThinkTags:boolean; normalizeRoleSequence:boolean; maxOutputTokensCap?:number; adaptiveStreamOptions:boolean; downgradeImagesToText:boolean; salvageMalformedToolJson:boolean; autoPromptCaching?:boolean; maxHistoryImages?:number; maxHistoryToolChars?:number; preserveReasoningContent:'auto'|'always'|'strip'; omitParams?:('temperature'|'top_p'|'stop')[] }
export interface Upstream { id:string; removeRevision?:string; name:string; protocol:Protocol; baseUrl:string; apiKeyMasked:string; hasApiKey:boolean; apiKeyCount?:number; defaultModel?:string; enabledModels?:string[]; customHeaders?:Record<string,string>; anthropicVersion?:string; ttfbTimeoutMs?:number; streamIdleTimeoutMs?:number; maxThoughtChars?:number; thoughtPolicy?:'responsive'; continuationMode?:'conservative'|'quick'|'adaptive'|'off'; networkMode?:NetworkMode; sanitizer:Sanitizer; enabled:boolean; apiKey?:string; apiKeys?:string[] }
export interface Target { upstreamId:string; model:string; maxOutputTokensCap?:number }
export type AuxiliaryRoleKind = 'executor' | 'vision' | 'frontend' | 'custom';
export interface AuxiliaryRole { id:string; kind:AuxiliaryRoleKind; label?:string; target:Target; matchKeywords?:string[]; visionScope?:'latest'|'any'; visionMode?:'route'|'relay' }
export interface Slot { defaultEffort?:Effort; nameMode?:'custom'; inheritVision?:boolean; inheritFailure?:boolean; slotId:string; displayName:string; kind?:'slot'|'orchestrator'; autoContext?:boolean; maxTokens:number; maxOutputTokens:number; supportsImages:boolean; visionFallback?:Target; supportsThinking?:boolean; thinkingBudget?:number; thinkingLevel?:string; effortVariants?:{effort:Effort; label?:string; thinkingLevel?:string; thinkingBudget?:number}[]; targets:Target[]; synergy?:{enabled:boolean; executorTarget?:Target; visionTarget?:Target; visionScope?:'latest'|'any'; auxiliaryRoles?:AuxiliaryRole[]}; topologyId?:string }
export interface Routes {fallbacks?:{vision?:Target;failure?:Target};revision?:string; probeKeys?:Record<string,string>; version:1; defaultSlotId:string; slots:Slot[]}
export type VisionProbeStatus = 'not_tested' | 'native_verified' | 'relayed_verified' | 'inconclusive' | 'omitted';
export interface ProbeResult {ok:boolean; visionDirect?:boolean; visionIssue?:'truncated'|'incomplete'|'empty'|'format'|'scope'|'mismatch'; autoVision?:'enabled'|'skipped'|'unchanged'; totalMs:number; attempts:RecordEntry['failoverAttempts']; capabilities?:{visionAccepted:boolean; visionStatus?:VisionProbeStatus; toolCallSupported:boolean; thinkingDetected:boolean; respectsThinkingBudget?:boolean; supportsPromptCache?:boolean}; persistedCapability?:ModelCapabilityRecord; replyPreview?:string; usage?:RecordEntry['usage']; sanitizations?:SanitizerAuditEvent[]}
export interface ModelCapabilityRecord {key:string; upstreamId:string; model:string; supportsImages:boolean; imageEvidence?:'manual'|'verified'|'rejected'; imageOnly?:boolean; supportsTools:boolean; supportsThinking:boolean; respectsThinkingBudget?:boolean; supportsPromptCache?:boolean; latencyMs?:number; source:'probe'|'manual'; verifiedAt:string}
export interface RedactedErrorLogEntry extends StreamMetrics {continuity?:TaskContinuity; id:string; timestamp:string; slotId:string; upstreamId:string; upstreamName:string; protocol:Protocol; targetModel:string; isStream:boolean; statusCode:number; ttfbMs?:number; totalMs:number; hasImages:boolean; imageCount:number; toolCount:number; turnCount?:number; estimatedInputTokens?:number; errorMessage?:string; failoverAttempts:RecordEntry['failoverAttempts']; sanitizations:SanitizerAuditEvent[]}
export interface DiagnosticAction {kind:'reapply_takeover'|'reset_circuit'|'apply_network_mode'|'navigate'; labelZh:string; labelEn:string; page?:'upstreams'|'routing'|'orchestrator'|'capabilities'|'inspector'|'settings'; upstreamId?:string; networkMode?:'direct'|'system-proxy'}
export interface DiagnosticItem {id:string; category:'environment'|'network'|'credentials'|'topology'|'deep_probe'; severity:'error'|'warn'|'ok'; titleZh:string; titleEn:string; detailZh:string; detailEn:string; latencyMs?:number; action?:DiagnosticAction;network?:NetworkChange & {name:string}}
export interface GlobalDiagnosticsReport {checkedAt:string; durationMs:number; deepProbe:boolean; summary:{errors:number;warnings:number;ok:number}; items:DiagnosticItem[]}
export interface CapabilitySidecarsState {version:1; search:{mode:string; geminiUpstreamId?:string; geminiModel?:string; hasTavilyApiKey:boolean; tavilyApiKeyMasked:string; hasBochaApiKey:boolean; bochaApiKeyMasked:string; hasBraveApiKey:boolean; braveApiKeyMasked:string; hasSearchapiApiKey:boolean; searchapiApiKeyMasked:string; searxngUrl?:string; maxResults:number}; image:{mode:string; upstreamId?:string; model?:string}; fast?:{mode:string; upstreamId?:string; model?:string}; subagents?:{browser?:{mode:string; upstreamId?:string; model?:string}; research?:{mode:string; upstreamId?:string; model?:string}}; effective:{search:{mode:string; activeTier:string; activeLabel:string; geminiAvailable:boolean; tavilySource?:'config'|'env'; bochaSource?:'config'|'env'; braveSource?:'config'|'env'; searchapiSource?:'config'|'env'; tavilyAvailable:boolean; bochaAvailable:boolean; braveAvailable:boolean; searchapiAvailable:boolean; searxngConfigured:boolean}; image:{mode:string; ready:boolean; activeLabel:string; resolvedUpstreamName?:string; resolvedModel?:string}; fast?:{mode:string; ready:boolean; activeLabel:string; resolvedUpstreamName?:string; resolvedModel?:string}; subagents?:{browser?:{mode:string; ready:boolean; activeLabel:string; resolvedUpstreamName?:string; resolvedModel?:string}; research?:{mode:string; ready:boolean; activeLabel:string; resolvedUpstreamName?:string; resolvedModel?:string}}; attachments:{anthropicPdfNative:true; openaiNonImageSafeDowngrade:true}}}
export interface WebSearchTestResult {ok:boolean; provider:string; query:string; elapsedMs:number; results:{title:string; url:string; snippet:string}[]; fallbackNotes:string[]}
export interface SynergyProbeResult {ok:boolean; slotId:string; visionEndToEnd?:{ok:boolean;visionStatus:VisionProbeStatus;error?:string}; results:{visionStatus?:VisionProbeStatus;roleId?:string; role?:string; kind?:string; label?:string; ok:boolean; upstreamId?:string; upstreamName?:string; model?:string; latencyMs?:number; error?:string}[]}
export type ContinuationTrace = {
  trigger: 'thought_time' | 'thought_limit' | 'repetition_loop' | 'max_tokens';
  action: 'quick' | 'limited' | 'stop' | 'handoff';
  outcome: 'answer' | 'tool' | 'incomplete' | 'cancelled' | 'failed';
  elapsedMs: number; extra: number; usageComplete: boolean; chars: number; tools: number;
};
export type SanitizerAuditEvent = {continuation?:ContinuationTrace; delivery?:{upstreamId:string;model:string;role:string;sent:number;omitted:number}; cached?:boolean; rule:'image_delivery'|'image_rejected'|'vision_relay_failed'|'image_blocked'|'image_route_skipped'|'history_images_omitted'|'desktop_handoff'|'continuation_stopped'|'schema_cleanup'|'schema_int64_coerced'|'thinking_effort_mapped'|'role_normalized'|'tool_id_mapped'|'max_tokens_clamped'|'stream_options_downgraded'|'think_tag_extracted'|'tool_json_salvaged'|'tool_arg_coerced'|'image_downgraded'|'google_bearer_stripped'|'google_unsigned_tool'|'google_tool_attachment_text'|'synergy_routed'|'global_failover'|'global_vision'|'failover_triggered'|'rate_limit_skipped'|'rate_limited'|'transient_retry'|'wait_extended'|'replay_blocked'|'circuit_breaker_skipped'|'prompt_cache_injected'|'prompt_cache_downgraded'|'vision_relayed'|'key_rotated'|'history_images_pruned'|'context_overflow_failover'|'context_overflow_compacted'|'response_control_filtered'|'tool_arguments_missing'|'tool_arguments_retry'|'thinking_runaway_rescued'|'backup_unavailable'|'web_search_unavailable'|'web_search_routed'|'web_search_synthesized'|'image_sidecar_routed'|'image_sidecar_unconfigured'|'attachment_downgraded'|'pdf_document_mapped'|'tool_config_mapped'|'structured_output_mapped'|'url_context_fetched'|'history_tool_output_folded'|'fast_tier_routed'|'subagent_routed'; detail:string; count?:number}
export interface DiscoveredModel {hint?: import('../../../core/src/types').ModelHint; id:string; displayName:string; category:string; isNoise:boolean}
export interface FetchModelsResult {ok:boolean; latencyMs:number; models:DiscoveredModel[]; totalCount:number; filteredNoiseCount:number; error?:string; unsupportedListing?:boolean; networkAdvice?:NetworkAdvice}
export interface CcSwitchCandidate extends ImportMatch {sourceId:string; appType:string; name:string; protocol:Protocol; baseUrl:string; defaultModel?:string; hasApiKey:boolean; apiKeyMasked:string; alreadyExists:boolean}
export interface CcSwitchPreview {dbExists:boolean; dbPath:string; candidates:CcSwitchCandidate[]}
export interface LocalImportCandidate extends ImportMatch {sourceId:string; source:'cc-switch'|'claude-code'|'codex'|'gemini-cli'|'opencode'|'smart-paste'; sourceLabel:string; appType:string; name:string; protocol:Protocol; baseUrl:string; defaultModel?:string; enabledModels?:string[]; hasApiKey:boolean; apiKeyMasked:string; alreadyExists:boolean; planHint?:string}
export interface LocalAppsPreview {sources:{id:string;label:string;count:number}[]; candidates:LocalImportCandidate[]}
export interface ParsedPasteCandidate extends LocalImportCandidate {apiKey:string; confidence:'high'|'medium'}
export interface ConfigBundle {version:1; exportedAt:string; upstreams:Upstream[]; routes:Routes}
export interface Upstream { modelHints?: Record<string, import('../../../core/src/types').ModelHint>; repair?: string[]; allowUnauthenticated?: boolean; importSources?: string[] }
export interface ImportMatch { fingerprint: string; duplicateOf?: string; poolTargets: Array<{id: string; name: string}> }
export interface ImportChoice { sourceId: string; action?: 'separate'|'skip'|'pool'; poolId?: string; fingerprint?: string }
export interface ParsedImport extends Partial<ImportChoice> {
 name: string; protocol: Protocol; baseUrl: string; apiKey: string; defaultModel?: string; enabledModels?: string[];
}
export interface ImportResult {
 imported: number; skipped: number; upstreams: Upstream[];
 outcomes: Array<{sourceId: string; action: 'added'|'pooled'|'skipped'; providerId?: string; reason?: 'duplicate'|'excluded'|'missing'|'incompatible'|'invalid'}>;
}
export interface ProviderCheck { ok: boolean; error?: string; unsupportedListing?: boolean; latencyMs: number; upstreams?: Upstream[] }
export interface ImportChanges { added: ImportRow[]; replaced: ImportRow[]; deleted: ImportRow[] }
export interface ImportRow { id: string; name: string }
export interface ImportPreview {
 revision: string; upstreams: ImportChanges; slots: ImportChanges;
 defaultSlotId: string; previousDefaultSlotId: string; changedFallbacks?:Routes['fallbacks'];
 pending: Array<ImportRow & {missing: string[]}>;
}
export interface OpenCircuit {upstreamId:string; state:'open'|'half-open'; remainingCooldownMs:number; consecutiveFailures:number}
export interface StickyKeyAlert {upstreamId:string; keyIndex:number; keyMasked:string; status:'invalid'|'exhausted'; statusCode:number; markedAt:string}
export interface TaskContinuity {
  id: string;
  state: "handoff" | "tool" | "answer" | "stalled" | "blocked" | "unconfirmed" | "incomplete";
  interruptions: number;
  resumed: number;
  receipts: number;
  newReceipts?: number;
  blocked: number;
  tokens: number;
  usageComplete: boolean;
}

export interface RecordEntry extends StreamMetrics {clientKeyId?:string; clientName?:string; continuity?:TaskContinuity; id:string; timestamp:string; slotId:string; upstreamId:string; upstreamName:string; protocol:Protocol; targetModel:string; isStream:boolean; statusCode:number; ttfbMs?:number; totalMs:number; hasImages:boolean; imageCount:number; toolCount:number; usage?:{promptTokenCount:number;candidatesTokenCount:number;totalTokenCount:number;cachedContentTokenCount?:number;thoughtsTokenCount?:number}; sanitizations:SanitizerAuditEvent[]; failoverAttempts:{upstreamId:string;model:string;statusCode?:number;error:string}[]; errorMessage?:string; inboundSummary?:Record<string,unknown>; outboundSummary?:Record<string,unknown>}
export type StatsPeriod = 'day' | 'week' | 'month' | 'year';
export interface UsageStats {firstOutputSamples?:number; avgFirstOutputMs?:number; outcomes?:UsageOutcomes; period:StatsPeriod; requests:number; success:number; errors:number; failovers:number; promptTokens:number; cachedTokens:number; cacheHitRate:number; completionTokens:number; totalTokens:number; partialUsageRequests?:number; avgLatencyMs:number; totalFixes:number; fixes:Record<string,number>; models:{model:string; outcomes?:UsageOutcomes; firstOutputSamples?:number; avgFirstOutputMs?:number; requests:number; tokens:number; errors:number; avgLatencyMs:number}[]; daily:{date:string; requests:number; tokens:number; fixes:number}[]}
export interface Takeover {canRestorePreservingEdits?:boolean; unownedBridge?:boolean; preserveOnRestore?:boolean;currentSha256?:string; modelsOutOfSync?:boolean;gatewayEnabled?:boolean;configInvalid?:boolean;status:'unmanaged'|'bridged'|'external_drift'|'missing';configPath:string;configExists:boolean;currentGatewayUrl?:string;currentWireProtocol?:string;bridgeUrl:string;ccSwitchDetected:boolean;ccSwitchAgyMode?:string;backups:{filename:string;path:string;createdAt:string;sha256:string;isBaseline:boolean;summary?:{mode:'official'|'bridged'|'external';modelCount:number;gatewayUrl?:string}}[]}
export interface Connection {baseUrl:string;adminToken:string;port?:number;mode?:'deck'|'tray'}
import type {DesktopPrefs, UpdateState} from '../../../../apps/desktop/src/update-types';
export type {DesktopPrefs,UpdateState};
import type { AgentAPI } from '../../../core/src/config/agent-api';
export type * from '../../../core/src/config/agent-api';
declare global { interface Window { dispatchDesktop?: {version?():Promise<string>;getUpdateState?():Promise<UpdateState|null>;checkUpdate?():Promise<UpdateState|{error:string}>;downloadUpdate?(v:string):Promise<UpdateState|undefined>;
  agents?: AgentAPI;
  openCcSwitch?(app:string, model?:string):Promise<boolean>;
  remindLater?(version:string):Promise<void>;
  installUpdate?(version:string):Promise<UpdateState|undefined>;cancelUpdate?():Promise<void>;highlights?(legacy:boolean,ack:boolean):Promise<string|null>;manageBridge?():Promise<void>;showTray?():Promise<void>;routesChanged?(restart?:boolean):Promise<void>;setLanguage?(lang:'zh'|'en'):Promise<void>;initialLanguage?:'zh'|'en';platform?:string;getConnection():Promise<Connection>;openDeck():Promise<void>;getPrefs?():Promise<DesktopPrefs>;setPrefs?(patch:Partial<DesktopPrefs>):Promise<DesktopPrefs>;onNavigate?(cb:(page:string)=>void):()=>void;onOpenDiagnostics?(cb:()=>void):()=>void;onRefreshState?(cb:()=>void):()=>void;onUpdateAvailable?(cb:(info:UpdateState)=>void):()=>void} } }
export interface LocalHistory {
 days:number; entries:{ id:string; timestamp:string; slotId:string; upstreamId:string; targetModel:string; statusCode:number;totalMs:number;tokens?:number;failovers:number }[];
}
export interface BalanceRule {id:string; keyIndex:number; path:string; field:string; resetField:string; unit:string; threshold:number; auto:boolean; value?:number; resetAt?:string}
export interface BalanceRow {id:string; name:string; keyIndex:number; rule?:BalanceRule; remaining?:number; unit?:string; resetAt?:string; checkedAt?:string; low?:boolean; error?:boolean; stale?:boolean}
export interface Versions {keep:number;interval:number;items:{id:string;createdAt:string;kind:string}[]}
interface Diff {added:string[];replaced:string[];deleted:string[]}
export interface RestorePlan {fallbacksChanged?:boolean;revision:string;upstreams:Diff; slots:Diff;extensions:boolean;preferences:string[];defaultChanged:boolean}
export class DispatchAdminClient {
 versions(){return this.request<Versions>('/admin/versions')}
 snapshot(){return this.request<Versions>('/admin/versions','POST',{})}
 retention(keep:number,interval:number){return this.request<Versions>('/admin/versions','PUT',{keep,interval})}
 undoPlan(id:string){return this.request<RestorePlan>('/admin/versions/preview','POST',{id})}
 undo(id:string,revision:string){return this.request<Versions>('/admin/versions/restore','POST',{id,revision})}
 sync(data:Record<string,unknown>){return this.request<{etag?:string;revision?:string;bundle?:unknown;content?:string;changed?:boolean}>('/admin/sync','POST',data)}
 balances(){return this.request<BalanceRow[]>('/admin/balances')}
 saveBalance(rule:BalanceRule){return this.request<BalanceRow[]>('/admin/balances','PUT',rule)}
 checkBalance(id:string,keyIndex:number){return this.request<BalanceRow[]>('/admin/balances/check','POST',{id,keyIndex})}
 history(){return this.request<LocalHistory>('/admin/history')}
 setHistoryDays(days:number){return this.request<LocalHistory>('/admin/history','PUT',{days})}
 clearHistory(){return this.request<LocalHistory>('/admin/history','DELETE')}
 constructor(public connection:Connection) {}
 // Response metadata stays out of route objects and config exports.
 private readonly changedFiles = new WeakSet<object>();
 changedAntigravity(result:object) { return this.changedFiles.has(result) }
 private async request<T>(path:string, method='GET', body?:unknown):Promise<T> {
  const res=await fetch(this.connection.baseUrl.replace(/\/$/,'')+path,{
   method, headers:{'x-dispatch-admin-token':this.connection.adminToken,...(body===undefined?{}:{'Content-Type':'application/json'})},
   body:body===undefined?undefined:JSON.stringify(body)
  });
  if(path==='/admin/probe' && !res.ok && res.headers?.get('x-dispatch-vision-issue')==='rejected'){
   throw new Error(document.documentElement.lang.startsWith("zh")?'模型明确拒收图片，请在「图片处理」选择代读。':'The model rejected images. Choose a relay in Image handling.');
  }
  if(res.status===409 || res.status===423 || (path==="/admin/sync" && res.status===502))throw new Error(String(res.status));
  if(!res.ok) throw new Error(adminFailure(res.status,document.documentElement.lang.startsWith("zh")?"zh":"en"));
  if(res.status===204)return undefined as T;
  const result=await res.json();
  if(result && typeof result==='object' && res.headers?.get('x-dispatch-antigravity-changed')==='1') this.changedFiles.add(result);
  return result as T;
 }
 status(){return this.request<{status:string;host:string;port:number;defaultSlotId:string;openCircuits?:OpenCircuit[];keyAlerts?:StickyKeyAlert[]}>('/admin/status')}
 resetCircuit(upstreamId?:string){return this.request<{openCircuits:OpenCircuit[];keyAlerts?:StickyKeyAlert[]}>('/admin/circuits/reset','POST',upstreamId?{upstreamId}:{})}
 clientKeys(){return this.request<{clients:ClientKey[]}>('/admin/client-keys')}
 createCatalogKey(name:string){return this.request<{client:ClientKey;key:string}>('/admin/client-keys/catalog','POST',{name,scope:'current-and-future'})}
 createClientKey(name:string, slotIds:string[]){return this.request<{client:ClientKey;key:string}>('/admin/client-keys','POST',{name,slotIds})}
 verifyClientKey(key:string){return this.request<ClientVerification>('/admin/client-keys/verify','POST',{key})}
 revokeClientKey(id:string){return this.request<{revoked:true}>('/admin/client-keys','DELETE',{id})}
 clientKey(){return this.request<{key:string}>('/admin/client-key')}
 switchPrimary(slotId:string,upstreamId:string,previous:Target[],expectedModel:string){return this.request<Routes>('/admin/routes/primary','POST',{slotId,upstreamId,previous,expectedModel})}
 routes(){return this.request<Routes>('/admin/routes?versioned=1')} saveRoutes(v:Routes){return this.request<Routes>('/admin/routes','PUT',v)}
 upstreams(){return this.request<{version:1;upstreams:Upstream[]}>('/admin/upstreams')} saveUpstreams(upstreams:Upstream[]){return this.request<{version:1;upstreams:Upstream[]}>('/admin/upstreams','PUT',{version:1,upstreams:upstreams.map(({removeRevision:_removeRevision,apiKeyMasked:_apiKeyMasked,hasApiKey,apiKeyCount:_apiKeyCount,apiKey,apiKeys,...rest})=>({...rest,...(apiKeys?.length?{apiKeys,apiKey:apiKeys[0]}:apiKey!==undefined?{apiKey}:hasApiKey?{}:{apiKey:''})}))})}
 removeUpstream(u:Upstream){return this.request<{version:1;upstreams:Upstream[]}>('/admin/upstreams/remove','POST',{id:u.id,revision:u.removeRevision})}
 async saveNetworkModes(changes: NetworkChange[]){
  const result=await this.request<{version:1;upstreams:Upstream[]}>('/admin/upstreams/network-mode','POST',{
   changes:changes.map(({id,revision,networkMode})=>({id,revision,networkMode})),
  });
  for(const change of changes){
   const saved=result.upstreams.find(u=>u.id===change.id);
   if(!saved?.removeRevision || saved.networkMode!==change.networkMode)throw new Error('409');
  }
  return result;
 }
 fetchModels(payload:{upstreamId?:string; protocol?:Protocol; baseUrl?:string; apiKey?:string; customHeaders?:Record<string,string>; anthropicVersion?:string; networkMode?:NetworkMode}){return this.request<FetchModelsResult>('/admin/upstreams/fetch-models','POST',payload)}
 previewCcSwitch(){return this.request<CcSwitchPreview>('/admin/import/cc-switch/preview')}
 applyCcSwitch(items:Array<ImportChoice & {appType:string}>){return this.request<ImportResult>('/admin/import/cc-switch/apply','POST',{items})}
 previewLocalApps(){return this.request<LocalAppsPreview>('/admin/import/local-apps/preview')}
 applyLocalApps(sourceIds:Array<string | ImportChoice>){return this.request<ImportResult>('/admin/import/local-apps/apply','POST',{sourceIds})}
 parseImportText(text:string){return this.request<{candidates:ParsedPasteCandidate[]}>('/admin/import/parse-text','POST',{text})}
 applyParsedImport(items:ParsedImport[]){return this.request<ImportResult>('/admin/import/apply-parsed','POST',{items})}
 verifyProvider(u:Upstream, live:boolean, activate:boolean){
  return this.request<ProviderCheck>('/admin/import/verify','POST',{
   id:u.id,live,activate,expectedModel:u.defaultModel||u.enabledModels?.[0],
   expectedCalls:Math.max(1,u.apiKeyCount??1),expectedBaseUrl:u.baseUrl,
  });
 }
 previewConfigImport(bundle:unknown){return this.request<ImportPreview>('/admin/config/import/preview','POST',bundle)}
 exportConfig(){return this.request<ConfigBundle>('/admin/config/export')}
 importConfig(bundle:unknown){return this.request<{upstreams:Upstream[];routes:Routes}>('/admin/config/import','POST',bundle)}
 stats(period:StatsPeriod='day'){return this.request<UsageStats>(`/admin/stats?period=${period}`)}
 usageBudget(period: StatsPeriod) {
   return this.request<UsageBudgetReport>('/admin/usage-budget?period=' + period);
 }
 saveUsageBudget(period: StatsPeriod, revision: string, policy: BudgetPolicy) {
   return this.request<UsageBudgetReport>('/admin/usage-budget?period=' + period, 'PUT', { revision, policy });
 }
 inspectorWindow(){return this.request<{requests:number;fixes:number;samples:number;firstOutputMs:number|null}>('/admin/inspector/window')}
 inspector(){return this.request<RecordEntry[]>('/admin/inspector')} clearInspector(resetStats=false){return this.request<void>(resetStats?'/admin/inspector?resetStats=1':'/admin/inspector','DELETE')}
 capabilities(){return this.request<{records:ModelCapabilityRecord[]}>('/admin/capabilities')}
 setCapabilityOverride(payload:{upstreamId:string;model:string;supportsImages?:boolean;supportsTools?:boolean;supportsThinking?:boolean}){return this.request<ModelCapabilityRecord>('/admin/capabilities','PUT',payload)}
 errorLogs(){return this.request<{entries:RedactedErrorLogEntry[]}>('/admin/error-logs')}
 clearErrorLogs(){return this.request<void>('/admin/error-logs','DELETE')}
 runDiagnostics(deepProbe=false){return this.request<GlobalDiagnosticsReport>('/admin/diagnostics/run','POST',{deepProbe})}
 capabilitySidecars(){return this.request<CapabilitySidecarsState>('/admin/capability-sidecars')}
 saveCapabilitySidecars(payload:Record<string,unknown>){return this.request<CapabilitySidecarsState>('/admin/capability-sidecars','PUT',payload)}
 testWebSearch(query?:string){return this.request<WebSearchTestResult>('/admin/capability-sidecars/test-search','POST',query?{query}:{})}
 clientRuntime(client: RestartableDesktopClient) {
  return this.request<{running:boolean|null;busy:boolean}>('/admin/client-runtime?client='+encodeURIComponent(client));
 }
 restartClient(client: RestartableDesktopClient, launchOnly=false) {
  return this.request<{restarted:boolean;opened?:boolean;simulated?:boolean;busy?:boolean;message:string}>(
   '/admin/client-restart','POST',{client,launchOnly});
 }
 antigravityRuntime(){return this.request<{running:boolean|null;busy:boolean}>('/admin/antigravity/runtime')}
 restartAntigravity(launchOnly=false){
  return this.request<{restarted:boolean;opened?:boolean;simulated?:boolean;busy?:boolean;message:string}>(
   '/admin/antigravity/restart'+(launchOnly?'?launchOnly=1':''),'POST')
 }
 stream(onRecord:(r:RecordEntry)=>void,onError?:()=>void){
  const controller=new AbortController();
  let retry: ReturnType<typeof setTimeout>|undefined;
  const stream: {onopen?:()=>void;close:()=>void}={close:()=>{controller.abort();if(retry)clearTimeout(retry)}};
  const url=new URL('/admin/inspector/stream',this.connection.baseUrl).toString();
  const connect=async()=>{
   try{
    const res=await fetch(url,{headers:{'x-dispatch-admin-token':this.connection.adminToken},signal:controller.signal});
    if(!res.ok||!res.body)throw Error(String(res.status));
    stream.onopen?.();
    const reader=res.body.getReader();const decoder=new TextDecoder();let buffer='';
    while(true){
     const {done,value}=await reader.read();
     if(done)break;
     buffer+=decoder.decode(value,{stream:true});
     let match:RegExpExecArray|null;
     while((match=/\r?\n\r?\n/.exec(buffer))){
      const block=buffer.slice(0,match.index);buffer=buffer.slice(match.index+match[0].length);
      for(const line of block.split(/\r?\n/)){
       if(!line.startsWith('data: '))continue;
       try{onRecord(JSON.parse(line.slice(6)) as RecordEntry)}catch{}
      }
     }
    }
   }catch{}
   if(controller.signal.aborted)return;
   onError?.();
   retry=setTimeout(()=>void connect(),2000);
  };
  void connect();
  return stream;
 }
 takeover(){return this.request<Takeover>('/admin/takeover/status')} preview(source?:string){return this.request<{before:unknown;after:unknown}>(source?`/admin/takeover/preview?source=${encodeURIComponent(source)}`:'/admin/takeover/preview')} apply(expected?:string){return this.request<Takeover>('/admin/takeover/apply'+(expected?'?expected='+encodeURIComponent(expected):''),'POST')} restore(source:string, expected?:string){return this.request<Takeover>('/admin/takeover/restore','POST',{source,expected})}
 private readonly pendingVision = new Map<string,Promise<ProbeResult>>();
 probeVision(target:Target,slotId?:string,autoVisionRevision?:string){
  const key=JSON.stringify([slotId,target.upstreamId,target.model.trim()]);
  const pending=this.pendingVision.get(key);
  if(pending)return pending;
  const job=this.request<ProbeResult>('/admin/probe','POST',{
   upstreamId:target.upstreamId,model:target.model.trim(),...(slotId&&{slotId}),multimodal:true,visionOnly:true,...(autoVisionRevision && {autoVisionRevision}),
  }).finally(()=>this.pendingVision.delete(key));
  this.pendingVision.set(key,job);
  return job;
 }
 probe(slotId:string,multimodal=false){return this.request<ProbeResult>('/admin/probe','POST',{slotId,multimodal})}
 probeSynergy(slotId:string,live=true){return this.request<SynergyProbeResult>('/admin/synergy/probe','POST',{slotId,live})}
}
