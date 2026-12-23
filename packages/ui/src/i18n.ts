import {createContext,useContext} from 'react';
import type {Protocol} from './api/client';

export type Lang='zh'|'en';

const zh={
 shell:{
  subtitle:'本机模型网关',
  nav:{routing:'模型槽位',orchestrator:'协同编排组',upstreams:'供应商',inspector:'请求记录',takeover:'配置接管'},
  pageDesc:{
   routing:'编排模型槽位与上游路径。',
   orchestrator:'把多个模型合为单条协同入口。',
   upstreams:'管理供应商与密钥。',
   inspector:'查看每一次请求的细节。',
   takeover:'预览并安全应用配置变更。'
  },
  gatewayOnline:'网关在线',gatewayOffline:'网关未连接',waiting:'等待连接',
  systemOk:'系统正常',systemOffline:'未连接',
  themeLight:'浅色模式',themeDark:'深色模式',
  settings:'连接设置',
  connectTitle:'连接 Dispatch 网关',connectHint:'输入管理接口地址与令牌以打开控制台。',
  apiUrl:'管理接口地址',token:'管理令牌',tokenPlaceholder:'输入管理令牌',connect:'连接',
  toast:{
   saveFailed:'保存失败：{e}',restoreFailed:'还原失败：{e}',
   takeoverFailed:'接管失败：{e}',recordsCleared:'记录已清空'
  },
  probeOk:'请求成功 · {ms} 毫秒 · {n} 次故障转移'
 },
 tray:{
  running:'运行中',subtitle:'本机模型网关',
  slots:'模型槽位',instant:'即时生效',
  primaryUpstream:'主上游',selectUpstream:'选择上游',noSlots:'暂无模型槽位',
  last5min:'近 5 分钟',requests:'次请求',sanitizations:'次清洗',
  restoreOfficial:'恢复官方直连',openDeck:'打开控制台',
  bridged:'已接管 Antigravity',unbridged:'未接管 Antigravity'
 },
 routing:{
  slots:'模型槽位',addSlot:'添加槽位',deleteSlot:'删除槽位',newSlot:'新建槽位',
  emptySlot:'点击配置槽位 {n}',addExtraSlot:'添加额外槽位',
  empty:'添加槽位以开始配置路由。',
  detailDesc:'定义模型能力，编排请求到上游的路径。',
  pipeline:'信号链路',live:'实时配置',
  clientSub:'GenAI · 入站请求',sanitizer:'清洗器',sanitizerHook:'/ 拓扑钩子',sanitizerSub:'协议转换与兼容性清洗',
  chain:'上游链路',chainSub:'按顺序尝试主目标与故障转移',
  addTarget:'+ 添加目标',noTargets:'尚未配置目标，请先添加供应商。',
  targetUpstream:'目标上游',targetModel:'目标模型',modelPlaceholder:'模型 ID（可留空）',
  chooseUpstream:'选择上游',disabled:'（已停用）',noUpstream:'未配置上游',failoverCount:'{n} 个故障转移',
  vision:'图像',textOnly:'文本',thinking:'思考',
  advanced:'高级参数',failoverChain:'故障转移备援链',moveUp:'上移',moveDown:'下移',removeTarget:'移除目标',visionOn:'视觉已开',visionOff:'视觉已关',thinkingOn:'思考已开',
  effort:{low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高'},
  settings:'槽位配置',displayName:'显示名称',slotId:'槽位 ID',contextTokens:'上下文长度',maxOutput:'最大输出长度',
  warning:'上下文长度必须 ≥ 2 × 最大输出长度',fixNow:'立即修复',
  supportsImages:'支持图像',supportsThinking:'支持思考',efforts:'推理强度档位',
  probeTitle:'验证整条链路',probeDesc:'发送 1×1 PNG 与工具声明，执行真实请求。',
  probing:'探测中…',probeButton:'一键多模态探针',
  effortHint:'开关和档位控制客户端的模型选项。实际思考强度取决于接口，部分档位可能合并。',
  synergy:'多模型协同',synergyDesc:'主模型负责规划与推理，执行模型完成工具调用，视觉辅助处理图像。',
  synergyOrchestrator:'主模型',synergyExecutor:'执行辅助模型 (Executor，工具循环自动分流)',synergyVision:'视觉辅助模型 (Vision，含截图轮次自动分流)',synergyNone:'不启用',
  models:'模型列表',addModel:'添加模型',configure:'配置',
  tabs:{route:'路由与协同',limits:'思考档位与备援'},
  effortCount:'思考 · {n} 档',imagesOn:'支持图像',failoverTitle:'故障备援'
 },
 orchestrator:{
  title:'协同编排',
  banner:'用一个槽位组合多个模型。客户端选择该槽位后，Dispatch 按分工处理请求。',
  newTitle:'新协同编排入口',createFirst:'创建首个协同编排入口',addMore:'添加更多编排',delete:'删除编排',
  roles:{orchestrator:'主模型',executor:'执行',vision:'视觉'},
  steps:{orchestrator:'规划',executor:'工具',vision:'视觉'},
  probeButton:'三轮协同实测',probeTitle:'主模型 / 执行 / 视觉三轮真实请求',
  primary:'主模型',
  visionScope:'视觉触发范围',scopeLatest:'仅当前含图轮次',scopeAny:'历史含图即触发',
  namePrefix:'Orchestrator · '
 },
 upstreams:{
  addProvider:'添加供应商',addProviderDesc:'从预设开始，或连接任何兼容的接口。',
  presets:{deepseek:'DeepSeek',mimo:'MiMo',ark:'火山方舟',minimax:'MiniMax M4',anthropic:'Anthropic Claude',google:'Google AI Studio',custom:'自定义接口'},
  list:'供应商列表',deleteUpstream:'删除供应商',keySaved:'密钥已保存',noKey:'未设置密钥',
  empty:'选择预设以添加供应商。',
  name:'供应商名称',protocol:'协议',protocolOpenai:'OpenAI 兼容',protocolResponses:'OpenAI Responses',protocolAnthropic:'Anthropic 兼容',protocolGoogle:'Google 原生',
  baseUrl:'接口地址',endpointPreview:'端点预览',defaultModel:'默认模型 ID',defaultModelPlaceholder:'例如 model-name',
  apiKey:'密钥',apiKeyPlaceholder:'输入密钥',apiKeyHint:'留空则保留已保存的密钥',
  enable:'启用供应商',enableDesc:'允许路由使用此供应商',
  sanitizer:'脏接口清洗器',sanitizerDesc:'按供应商调整协议兼容性。',
  flags:{
   sanitizeSchema:['JSON Schema 清洗','修复不兼容的 JSON Schema 与整数位宽'],
   extractInlineThinkTags:['提取内联思考标签','将思考内容分离为独立块'],
   adaptiveStreamOptions:['自适应流式参数','上游拒绝时自动降级'],
   downgradeImagesToText:['用文字占位符省略图片','不发送原图，也不识别图片内容'],
   salvageMalformedToolJson:['修复工具 JSON','尽可能恢复格式异常的工具参数'],
   normalizeRoleSequence:['角色序列规范化','合并连续的同角色消息，移除空的助手消息'],
   autoPromptCaching:['自动 Prompt Caching','为 Anthropic/MiniMax 注入系统词、工具与历史缓存断点（400 自动降级）']
  },
  rulesTitle:'协议清洗与兼容规则（默认已自动优化）',rulesActive:'{n} 项规则已启用',
  reasoning:'推理内容保留',reasoningAuto:'自动',reasoningAlways:'始终',reasoningStrip:'移除',
  maxOutputCap:'最大输出上限',unlimited:'不限制',
  tabs:{config:'基本配置与模型',compat:'高级兼容'},
  presetLabel:'供应商预设',boundModels:'已绑定 {n} 个模型',edit:'编辑',quickTest:'健康测速',abnormal:'异常',
  testAndFetch:'测试并拉取模型',modelDisplayName:'显示名称（可选）',manualModelHint:'接口不支持 /models 时可手动添加',
  compatNote:'默认配置已针对兼容性最大化，通常无需调整。',
  presetTitle:'选择供应商',presetDesc:'从预设开始，或连接任何兼容的接口。',presetSearch:'搜索供应商',presetEmpty:'没有匹配的预设',
  fetchModels:'获取模型列表',fetching:'获取中…',fetchFailed:'获取失败：{e}',fetchHint:'从接口拉取可用模型，自动过滤非对话模型',
  modelSearch:'搜索模型',noModels:'没有匹配的模型',selectedModels:'已选 {n} 个模型',customModel:'自定义模型 ID',
  noiseHidden:'已隐藏 {n} 个非对话噪音模型',showAll:'显示全部',hideNoise:'仅显示对话模型',selectAll:'全选',clearSelection:'清空',
  unsupportedListing:'该端点不支持自动拉取列表，可直接使用预设或手动输入模型 ID'
 },
 inspector:{
  title:'请求记录',desc:'查看经过网关的请求、清洗与故障转移。',
  live:'实时流',reconnecting:'重连中',clear:'清空记录',
  col:{time:'时间',model:'模型',upstream:'供应商',status:'状态',tokens:'Token & 耗时',marks:'标记'},
  fixesCount:'{n} 项修复',ms:'毫秒',close:'关闭',
  rules:{
   schema_cleanup:'JSON Schema 清理',schema_int64_coerced:'整数位宽修正',thinking_effort_mapped:'思考强度映射',
   google_unsigned_tool:'工具历史缺少思考签名，已启用兼容模式',google_tool_attachment_text:'工具附件文字已移入结果',role_normalized:'角色序列规范化',tool_id_mapped:'工具调用 ID 映射',max_tokens_clamped:'输出长度截断',
   stream_options_downgraded:'流式参数降级',think_tag_extracted:'内联思考标签提取',tool_json_salvaged:'工具参数修复',
   image_downgraded:'图像降级为文本',google_bearer_stripped:'Google 凭据剥离',synergy_routed:'双模型协同路由',global_failover:'主模型拒绝请求，尝试全局备援',global_vision:'使用全局识图代读',backup_unavailable:'没有可用备援',web_search_unavailable:'当前模型未执行联网搜索',web_search_routed:'指定模型搜索',web_search_synthesized:'搜索服务返回结果',failover_triggered:'尝试切换线路',
   rate_limited:'上游限流',rate_limit_skipped:'跳过冷却中的密钥',transient_retry:'瞬时故障重试',circuit_breaker_skipped:'熔断跳过异常节点',
   prompt_cache_injected:'注入 Prompt 缓存断点',prompt_cache_downgraded:'缓存断点 400 自动降级',
   vision_relayed:'已将图片转为文字交给主模型',key_rotated:'多 Key 池自动轮转',
   history_images_pruned:'历史旧图自动瘦身',context_overflow_failover:'爆窗自动切换大窗口备援'
  },
  stats:{requests:'今日请求',tokens:'Token 消耗',ttft:'平均首字延迟',fixes:'协议自动修复'},
  successRate:'成功率 {n}%',failovers:'{n} 条尝试记录',inOut:'入 {i} · 出 {o}',none:'—',
  marks:{image:'含图像',tool:'含工具',synergy:'双模型协同',fixes:'{n} 项修复'},
  waiting:'等待请求',waitingDesc:'请求经过网关后将在这里实时显示。',
  detail:'请求详情',sanitizerReport:'修复详情',noSanitizations:'本次没有清洗事件。',
  inbound:'入站摘要',images:'{n} 张图像',tools:'{n} 个工具',
  failover:'尝试记录',noFailover:'无其他尝试记录',error:'错误信息'
 },
 takeover:{
  title:'接管与自检',desc:'在切换配置前，先了解即将发生的变化。',
  refresh:'刷新状态',
  status:{bridged:'已接管',unmanaged:'未接管',external_drift:'外部漂移',missing:'未找到配置'},
  noPath:'未配置路径',apply:'安全接管',loading:'正在读取接管状态…',
  preview:'配置变更预览',redacted:'已脱敏',previewDesc:'以下是服务端提供的接管预览。',
  before:'变更前',after:'变更后',
  checklist:'自检清单',adminApi:'管理接口',connected:'已连接',configFile:'配置文件',found:'已找到',notFound:'未找到',
  ccSwitch:'CC Switch',detected:'已检测 {mode}',notDetected:'未检测到',currentProtocol:'当前协议',
  checklistNote:'端口可用性、客户端版本和路径权限未由此接口提供。',
  recovery:'备份时间轴',restoreBaseline:'恢复首次快照',restoreOfficial:'恢复官方直连',backups:'历史备份快照',backupCount:'{n} 个备份',
  baseline:'基线',snapshot:'配置快照',restore:'还原',noBackups:'暂无备份快照。',
  takeoverOn:'Dispatch 网关接管',takeoverOff:'恢复官方直连',viewDiff:'查看配置差异',
  officialTag:'官方账号订阅',officialDesc:'直连 Antigravity 官方登录与订阅额度，不经过本地网关',
  officialActive:'当前已启用',officialEnable:'启用官方直连',
  slotsTitle:'Dispatch 模型槽位',unmanagedHint:'未接管',enableTakeover:'启用接管',
  driftPill:'检测到外部修改 · 重新接管',driftAlert:'检测到外部配置变更（如 CC Switch），Dispatch 接管已被覆盖。',reapply:'一键重新接管',
  backupsTip:'历史备份快照 ({n})'
 },
 v23:{
  takeoverTitle:'接管 Antigravity',takeoverOn:'已接管 · 热切换中',takeoverOff:'未接管 · 已还原原配置',
  externalDrift:'外部已修改',reapply:'重新接管',
  settingsTitle:'设置与诊断',
  tabs:{gateway:'网关状态与连接',diff:'配置差异预览',backups:'历史备份快照'},
  gatewayAddress:'网关地址',overrideTitle:'独立浏览器连接',overrideDesc:'覆盖管理接口地址与令牌（桌面端会自动填入）。',
  capsTitle:'能力与备援',
  slotBadge:'槽位 {n}',
  roleKinds:{executor:'执行辅助',vision:'视觉辅助',frontend:'前端设计辅助',custom:'自定义规则'},
  test:{title:'测试结果',passed:'测试通过',failed:'测试失败',latency:'耗时',reply:'回复预览',attempts:'故障转移尝试',sanitizations:'清洗事件',usage:'Token 用量',none:'无',
   caps:{vision:'图像',tools:'工具调用',thinking:'思考'}},
  feed:{empty:'暂无请求记录'},
  sparklineLabel:'最近请求耗时'
 },
 modal:{cancel:'取消',save:'保存',apply:'应用',done:'完成',close:'关闭',delete:'删除',add:'添加'}
};

export type Dict=typeof zh;

const en:Dict={
 shell:{
  subtitle:'Local model gateway',
  nav:{routing:'Model Slots',orchestrator:'Orchestrator Groups',upstreams:'Providers',inspector:'Requests',takeover:'Takeover'},
  pageDesc:{
   routing:'Compose model slots and upstream paths.',
   orchestrator:'Fuse several models into one synergy entry.',
   upstreams:'Manage providers and keys.',
   inspector:'See every request in detail.',
   takeover:'Preview and apply config changes safely.'
  },
  gatewayOnline:'Gateway online',gatewayOffline:'Gateway offline',waiting:'Waiting for connection',
  systemOk:'All systems normal',systemOffline:'Disconnected',
  themeLight:'Light',themeDark:'Dark',
  settings:'Connection settings',
  connectTitle:'Connect to Dispatch',connectHint:'Enter the admin endpoint and token to open the console.',
  apiUrl:'Admin endpoint',token:'Admin token',tokenPlaceholder:'Enter admin token',connect:'Connect',
  toast:{
   saveFailed:'Save failed: {e}',restoreFailed:'Restore failed: {e}',
   takeoverFailed:'Takeover failed: {e}',recordsCleared:'Records cleared'
  },
  probeOk:'OK · {ms} ms · {n} failover attempts'
 },
 tray:{
  running:'Running',subtitle:'Local model gateway',
  slots:'Model slots',instant:'Applies instantly',
  primaryUpstream:'Primary upstream',selectUpstream:'Select upstream',noSlots:'No model slots yet',
  last5min:'Last 5 min',requests:'req',sanitizations:'sanitized',
  restoreOfficial:'Restore direct connection',openDeck:'Open console',
  bridged:'Antigravity taken over',unbridged:'Antigravity not taken over'
 },
 routing:{
  slots:'Model slots',addSlot:'Add slot',deleteSlot:'Delete slot',newSlot:'New slot',
  emptySlot:'+ Click to configure slot {n}',addExtraSlot:'+ Add extra slot',
  empty:'Add a slot to start configuring routing.',
  detailDesc:'Define model capabilities and compose the path from client to upstream.',
  pipeline:'Signal pipeline',live:'Live config',
  clientSub:'GenAI · Incoming request',sanitizer:'Sanitizer',sanitizerHook:'/ Topology hook',sanitizerSub:'Protocol translation and compatibility cleanup',
  chain:'Upstream chain',chainSub:'Tries primary, then failover, in order',
  addTarget:'+ Add target',noTargets:'No targets yet, add a provider first.',
  targetUpstream:'Target upstream',targetModel:'Target model',modelPlaceholder:'Model ID (optional)',
  chooseUpstream:'Select upstream',disabled:' (disabled)',noUpstream:'No upstream',failoverCount:'{n} failover',
  vision:'Vision',textOnly:'Text',thinking:'Thinking',
  advanced:'Advanced',failoverChain:'Failover chain',moveUp:'Move up',moveDown:'Move down',removeTarget:'Remove target',visionOn:'Vision on',visionOff:'Vision off',thinkingOn:'Thinking on',
  effort:{low:'Low',medium:'Medium',high:'High',xhigh:'Extra high',max:'Max'},
  settings:'Slot settings',displayName:'Display name',slotId:'Slot ID',contextTokens:'Context tokens',maxOutput:'Max output tokens',
  warning:'Context tokens must be ≥ 2 × max output tokens',fixNow:'Fix now',
  supportsImages:'Supports images',supportsThinking:'Supports thinking',efforts:'Effort variants',
  probeTitle:'Verify the whole chain',probeDesc:'Sends a 1×1 PNG and a tool declaration as a real request.',
  probing:'Probing…',probeButton:'One-click multimodal probe',
  effortHint:'The switch and levels control client model options. The API may map several levels to the same effort.',
  synergy:'Multi-model orchestration',synergyDesc:'The orchestrator plans and reasons, the executor runs tool calls, and the vision helper handles images.',
  synergyOrchestrator:'Orchestrator',synergyExecutor:'Executor model (auto-routes tool loops)',synergyVision:'Vision helper (auto-routes screenshot turns)',synergyNone:'Disabled',
  models:'Models',addModel:'Add model',configure:'Configure',
  tabs:{route:'Routing & synergy',limits:'Effort & failover'},
  effortCount:'Thinking · {n} levels',imagesOn:'Supports images',failoverTitle:'Failover backups'
 },
 orchestrator:{
  title:'Orchestrator',
  banner:"Combine models in one slot. When a client selects the slot, Dispatch routes requests by role.",
  newTitle:'New orchestrator entry',createFirst:'+ Create your first orchestrator entry',addMore:'+ Add more orchestrators',delete:'Delete orchestrator',
  roles:{orchestrator:'Primary',executor:'Executor',vision:'Vision'},
  steps:{orchestrator:'Plan',executor:'Tools',vision:'Vision'},
  probeButton:'3-round live test',probeTitle:'Three real requests: orchestrator / executor / vision',
  primary:'Primary model',
  visionScope:'Vision trigger scope',scopeLatest:'Current image turn only',scopeAny:'Any image in history',
  namePrefix:'Orchestrator · '
 },
 upstreams:{
  addProvider:'Add provider',addProviderDesc:'Start from a preset, or connect any compatible API.',
  presets:{deepseek:'DeepSeek',mimo:'MiMo',ark:'Volcano Ark',minimax:'MiniMax M4',anthropic:'Anthropic Claude',google:'Google AI Studio',custom:'Custom API'},
  list:'Providers',deleteUpstream:'Delete provider',keySaved:'Key saved',noKey:'No key set',
  empty:'Pick a preset to add a provider.',
  name:'Provider name',protocol:'Protocol',protocolOpenai:'OpenAI compatible',protocolResponses:'OpenAI Responses',protocolAnthropic:'Anthropic compatible',protocolGoogle:'Google native',
  baseUrl:'Base URL',endpointPreview:'Endpoint preview',defaultModel:'Default model ID',defaultModelPlaceholder:'e.g. model-name',
  apiKey:'API key',apiKeyPlaceholder:'Enter API key',apiKeyHint:'Leave empty to keep the saved key',
  enable:'Enable provider',enableDesc:'Allow routing to use this provider',
  sanitizer:'Dirty-API sanitizer',sanitizerDesc:'Tune protocol compatibility per provider.',
  flags:{
   sanitizeSchema:['JSON Schema cleanup + int64','Fix incompatible JSON Schema'],
   extractInlineThinkTags:['Extract inline think tags','Split reasoning into its own block'],
   adaptiveStreamOptions:['Adaptive stream options','Downgrade automatically when rejected'],
   downgradeImagesToText:['Replace images with placeholders','Images are neither sent nor interpreted'],
   salvageMalformedToolJson:['Repair tool JSON','Recover malformed tool arguments when possible'],
   normalizeRoleSequence:['Role sequence normalization','Merge consecutive same-role turns, drop empty assistant turns'],
   autoPromptCaching:['Auto Prompt Caching','Inject ephemeral cache breakpoints on Anthropic/MiniMax (auto-downgrades on 400)']
  },
  rulesTitle:'Sanitizing & compatibility rules (auto-optimized by default)',rulesActive:'{n} rules active',
  reasoning:'Reasoning content',reasoningAuto:'Auto',reasoningAlways:'Always',reasoningStrip:'Strip',
  maxOutputCap:'Max output tokens cap',unlimited:'Unlimited',
  tabs:{config:'Basics & models',compat:'Compatibility'},
  presetLabel:'Provider preset',boundModels:'{n} models bound',edit:'Edit',quickTest:'Health check',abnormal:'Error',
  testAndFetch:'Test & fetch models',modelDisplayName:'Display name (optional)',manualModelHint:'Add manually when the API has no /models',
  compatNote:'Defaults are already maximized for compatibility; usually no changes needed.',
  presetTitle:'Choose a provider',presetDesc:'Start from a preset, or connect any compatible API.',presetSearch:'Search providers',presetEmpty:'No matching preset',
  fetchModels:'Fetch model list',fetching:'Fetching…',fetchFailed:'Fetch failed: {e}',fetchHint:'Pulls available models from the API and hides non-chat models',
  modelSearch:'Search models',noModels:'No matching model',selectedModels:'{n} models selected',customModel:'Custom model ID',
  noiseHidden:'{n} non-chat noise models hidden',showAll:'Show all',hideNoise:'Chat models only',selectAll:'Select all',clearSelection:'Clear',
  unsupportedListing:'This endpoint does not support listing; use a preset or type a model ID manually'
 },
 inspector:{
  title:'Requests',desc:'Inspect requests, sanitization and failover through the gateway.',
  live:'Live stream',reconnecting:'Reconnecting',clear:'Clear records',
  col:{time:'Time',model:'Model',upstream:'Provider',status:'Status',tokens:'Tokens & duration',marks:'Marks'},
  fixesCount:'{n} fixes',ms:'ms',close:'Close',
  rules:{
   schema_cleanup:'JSON Schema cleanup',schema_int64_coerced:'Integer width coerced',thinking_effort_mapped:'Thinking effort mapped',
   google_unsigned_tool:'Unsigned tool history compatibility',google_tool_attachment_text:'Moved tool text into result',role_normalized:'Role sequence normalized',tool_id_mapped:'Tool call ID mapped',max_tokens_clamped:'Output tokens clamped',
   stream_options_downgraded:'Stream options downgraded',think_tag_extracted:'Inline think tags extracted',tool_json_salvaged:'Tool JSON salvaged',
   image_downgraded:'Images downgraded to text',google_bearer_stripped:'Google credential stripped',synergy_routed:'Synergy routed',global_failover:'Primary rejected the request, trying the global backup',global_vision:'Using the global image reader',backup_unavailable:'No eligible backup',web_search_unavailable:'Web search unavailable',web_search_routed:'Configured search model',web_search_synthesized:'Search results added',failover_triggered:'Route change attempted',
   rate_limited:'Upstream rate limit',rate_limit_skipped:'Skipped cooling key',transient_retry:'Transient error retried',circuit_breaker_skipped:'Circuit breaker skipped',
   prompt_cache_injected:'Prompt cache breakpoints injected',prompt_cache_downgraded:'Prompt cache downgraded on 400',
   vision_relayed:'Vision sidecar relayed images to primary',key_rotated:'Rotated API key in pool',
   history_images_pruned:'Pruned earlier history images',context_overflow_failover:'Escalated on context overflow'
  },
  stats:{requests:'Requests today',tokens:'Token usage',ttft:'Avg first-token latency',fixes:'Protocol auto-fixes'},
  successRate:'{n}% success',failovers:'{n} attempts logged',inOut:'in {i} · out {o}',none:'—',
  marks:{image:'Has images',tool:'Has tools',synergy:'Synergy routed',fixes:'{n} fixes'},
  waiting:'Waiting for requests',waitingDesc:'Requests appear here in real time as they pass the gateway.',
  detail:'Request detail',sanitizerReport:'Fix details',noSanitizations:'No sanitization events.',
  inbound:'Inbound summary',images:'{n} images',tools:'{n} tools',
  failover:'Attempt history',noFailover:'No other attempts recorded',error:'Error'
 },
 takeover:{
  title:'Takeover & Doctor',desc:'See exactly what changes before you switch configuration.',
  refresh:'Refresh status',
  status:{bridged:'Taken over',unmanaged:'Not taken over',external_drift:'External drift',missing:'Config not found'},
  noPath:'No path configured',apply:'Safe takeover',loading:'Loading takeover status…',
  preview:'Change preview',redacted:'Redacted',previewDesc:'Preview provided by the server.',
  before:'Before',after:'After',
  checklist:'Doctor checklist',adminApi:'Admin API',connected:'Connected',configFile:'Config file',found:'Found',notFound:'Not found',
  ccSwitch:'CC Switch',detected:'Detected {mode}',notDetected:'Not detected',currentProtocol:'Current protocol',
  checklistNote:'Port availability, client version and path permissions are not provided by this API.',
  recovery:'Backup timeline',restoreBaseline:'Restore baseline',restoreOfficial:'Restore official connection',backups:'Backup snapshots',backupCount:'{n} backups',
  baseline:'Baseline',snapshot:'Config snapshot',restore:'Restore',noBackups:'No backup snapshots yet.',
  takeoverOn:'Dispatch gateway takeover',takeoverOff:'Restore direct connection',viewDiff:'View config diff',
  officialTag:'Official account subscription',officialDesc:'Direct Antigravity official login and subscription quota, bypassing the local gateway',
  officialActive:'Active',officialEnable:'Enable official direct',
  slotsTitle:'Dispatch model slots',unmanagedHint:'Not taken over',enableTakeover:'Enable takeover',
  driftPill:'External change detected · Re-take over',driftAlert:'An external tool (e.g. CC Switch) changed the config and overwrote the Dispatch takeover.',reapply:'Re-take over',
  backupsTip:'Backup snapshots ({n})'
 },
 v23:{
  takeoverTitle:'Take over Antigravity',takeoverOn:'Taken over · hot-swapping',takeoverOff:'Not taken over · original config restored',
  externalDrift:'Changed externally',reapply:'Re-take over',
  settingsTitle:'Settings & diagnostics',
  tabs:{gateway:'Gateway status & connection',diff:'Config diff preview',backups:'Backup snapshots'},
  gatewayAddress:'Gateway address',overrideTitle:'Standalone browser connection',overrideDesc:'Override the admin endpoint and token (the desktop app fills these in automatically).',
  capsTitle:'Capabilities & failover',
  slotBadge:'Slot {n}',
  roleKinds:{executor:'Executor',vision:'Vision',frontend:'Frontend design',custom:'Custom rules'},
  test:{title:'Test result',passed:'Test passed',failed:'Test failed',latency:'Latency',reply:'Reply preview',attempts:'Failover attempts',sanitizations:'Sanitization events',usage:'Token usage',none:'None',
   caps:{vision:'Images',tools:'Tool calls',thinking:'Thinking'}},
  feed:{empty:'No requests yet'},
  sparklineLabel:'Recent request latency'
 },
 modal:{cancel:'Cancel',save:'Save',apply:'Apply',done:'Done',close:'Close',delete:'Delete',add:'Add'}
};

const dicts:Record<Lang,Dict>={zh,en};

export const getDict=(lang:Lang):Dict=>dicts[lang];

export const protocolLabel=(t:Dict,p:Protocol):string=>p==='openai'?t.upstreams.protocolOpenai:p==='openai-responses'?t.upstreams.protocolResponses:p==='anthropic'?t.upstreams.protocolAnthropic:t.upstreams.protocolGoogle;

export const fill=(tpl:string,vars:Record<string,string|number>):string=>tpl.replace(/\{(\w+)\}/g,(_,k:string)=>String(vars[k]??''));

export const I18nContext=createContext<Lang>('zh');

export const useLang=():Lang=>useContext(I18nContext);

export const useI18n=():{lang:Lang;t:Dict}=>{const lang=useLang();return {lang,t:getDict(lang)}};

export const detectLang=(saved:string|null|undefined,desktopLang?:string|null,browserLangs?:readonly string[]):Lang=>{
  if(saved==='en'||saved==='zh')return saved;
  if(desktopLang==='en'||desktopLang==='zh')return desktopLang;
  const primary=browserLangs?.find(Boolean);
  if(primary&&/^zh(?:[-_.]|$)/i.test(primary.trim()))return 'zh';
  return 'en';
};

export const loadLang=():Lang=>{
  const saved=typeof localStorage!=='undefined'?localStorage.getItem('dispatch-lang'):null;
  const desktopLang=typeof window!=='undefined'?window.dispatchDesktop?.initialLanguage:undefined;
  const browserLangs=typeof navigator!=='undefined'?(navigator.languages?.length?navigator.languages:[navigator.language]):[];
  return detectLang(saved,desktopLang,browserLangs);
};

export const saveLang=(lang:Lang):void=>localStorage.setItem('dispatch-lang',lang);
