import type { UpstreamProtocol as Protocol } from '../types.js';

export type PresetPlanType = 'plan' | 'api' | 'aggregator' | 'local' | 'custom';

// Group choices for the picker only. Each variant keeps its own billing path.
const familyNames = {
  mimo: { zh: '小米 MiMo', en: 'Xiaomi MiMo' },
  ark: { zh: '火山方舟', en: 'Volcano Ark' },
  minimax: { zh: 'MiniMax', en: 'MiniMax' },
  kimi: { zh: 'Kimi / Moonshot', en: 'Kimi / Moonshot' },
  zhipu: { zh: '智谱 GLM / Z.AI', en: 'Zhipu GLM / Z.AI' },
  opencode: { zh: 'OpenCode', en: 'OpenCode' },
  deepseek: { zh: 'DeepSeek', en: 'DeepSeek' },
  openai: { zh: 'OpenAI', en: 'OpenAI' },
  stepfun: { zh: '阶跃星辰 StepFun', en: 'StepFun' },
};

export interface ProviderPreset {
  id: string;
  family?: keyof typeof familyNames;
  nameZh: string;
  nameEn: string;
  tagZh: string;
  tagEn?: string;
  planType: PresetPlanType;
  protocol: Protocol;
  baseUrl: string;
  suggestedModels: string[];
  /** Fixed, same-origin OpenAI-style model list for endpoints with a separate catalog. */
  catalogPath?: string;
  /** Several protocols may point at the same plan on one origin. */
  credentialGroup?: 'ark-coding' | 'ark-agent';
  hintZh?: string;
  hintEn?: string;
}

export function presetFamilyName(p: ProviderPreset, lang: 'zh' | 'en') {
  if (p.family) return familyNames[p.family][lang];
  return lang === 'zh' ? p.nameZh : p.nameEn;
}

export function findProviderPreset({ baseUrl, protocol }: Pick<ProviderPreset, 'baseUrl' | 'protocol'>) {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  if (!base) return undefined;
  return PROVIDER_PRESETS.find(p => p.protocol === protocol && p.baseUrl === base);
}

// Cross-checked against CC Switch 5f62d5ee, src/config/{presetFamilies,opencodeProviderPresets,
// claudeProviderPresets}.ts. Prefer the vendor's current endpoints and model IDs.
const arkCodingModels = ['deepseek-v4.1-flash-economy', 'doubao-seed-2.1-pro', 'doubao-seed-2.2-turbo', 'glm-5.4', 'kimi-k3.1-pro'];
const arkAgentModels = ['doubao-seed-2.1-pro', 'doubao-seed-2.2-turbo', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy'];
// k3 / k3-256k retired from Kimi For Coding on Dec 18.
const kimiCodingModels = ['kimi-for-coding', 'k3.1-pro', 'k3.1-pro-highspeed'];
const deepseekModels = ['deepseek-flash', 'deepseek-v4-pro'];
const glmCodingModels = ['glm-5.3-flash', 'glm-5.4', 'glm-5.3'];

export const PROVIDER_PRESETS: ProviderPreset[] = [
  // ── 订阅 / Token Plan / Coding Plan ──
  {
    id: 'mimo-plan',
    family: 'mimo',
    nameZh: '小米 MiMo · Token Plan',
    nameEn: 'Xiaomi MiMo · Token Plan',
    tagZh: 'Token Plan',
    tagEn: 'Token Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    suggestedModels: ['mimo-v2.6-pro', 'mimo-v2.6-flash'],
    hintZh: '使用 tp- 专属 Token Plan Key',
    hintEn: 'Uses tp- Token Plan key',
  },
  // https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools
  {
    id: 'ark-coding',
    credentialGroup: 'ark-coding',
    family: 'ark',
    nameZh: '火山方舟 · Coding Plan · Anthropic',
    nameEn: 'Volcano Ark · Coding Plan · Anthropic',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'anthropic',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
    suggestedModels: [...arkCodingModels],
    hintZh: '使用方舟 Coding Plan 专属密钥，模型以套餐控制台为准。',
    hintEn: 'Use an Ark Coding Plan key and a model available on your plan.',
  },
  {
    id: 'ark-coding-openai',
    credentialGroup: 'ark-coding',
    family: 'ark',
    nameZh: '火山方舟 · Coding Plan · OpenAI',
    nameEn: 'Volcano Ark · Coding Plan · OpenAI',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    suggestedModels: [...arkCodingModels],
    hintZh: '使用方舟 Coding Plan 专属密钥，模型以套餐控制台为准。',
    hintEn: 'Use an Ark Coding Plan key and a model available on your plan.',
  },
  // https://docs.volcengine.com/docs/ark/agent-plan-personal-other-tools
  {
    id: 'ark-agent',
    credentialGroup: 'ark-agent',
    family: 'ark',
    nameZh: '火山方舟 · Agent Plan · OpenAI',
    nameEn: 'Volcano Ark · Agent Plan · OpenAI',
    tagZh: 'Agent Plan',
    tagEn: 'Agent Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    suggestedModels: [...arkAgentModels],
  },
  {
    id: 'ark-agent-anthropic',
    credentialGroup: 'ark-agent',
    family: 'ark',
    nameZh: '火山方舟 · Agent Plan · Anthropic',
    nameEn: 'Volcano Ark · Agent Plan · Anthropic',
    tagZh: 'Agent Plan',
    tagEn: 'Agent Plan',
    planType: 'plan',
    protocol: 'anthropic',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan',
    suggestedModels: [...arkAgentModels],
  },
  {
    id: 'minimax-cn',
    family: 'minimax',
    nameZh: 'MiniMax · 国内 M Plan',
    nameEn: 'MiniMax · China M Plan',
    tagZh: 'M Plan',
    tagEn: 'M Plan',
    planType: 'plan',
    protocol: 'anthropic',
    baseUrl: 'https://api.minimax.cn/anthropic',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  },
  {
    id: 'minimax-intl',
    family: 'minimax',
    nameZh: 'MiniMax · 国际版 M Plan',
    nameEn: 'MiniMax · Global M Plan',
    tagZh: 'M Plan',
    tagEn: 'M Plan',
    planType: 'plan',
    protocol: 'anthropic',
    baseUrl: 'https://api.minimax.io/anthropic',
    suggestedModels: ['MiniMax-M4'],
  },
  // https://www.kimi.com/en/help/kimi-code/membership-guide
  {
    id: 'kimi-coding',
    family: 'kimi',
    nameZh: 'Kimi For Coding · 国内',
    nameEn: 'Kimi For Coding · CN',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://api.kimi.com/coding/v1',
    suggestedModels: [...kimiCodingModels],
    hintZh: '使用国内 Kimi Code 会员密钥。kimi-for-coding 支持 1M 上下文；Plus/Moderato 等级的 k3.1-pro 上限 256K（262144）。',
    hintEn: 'Use a China Kimi Code key. kimi-for-coding supports 1M context; k3.1-pro on Plus/Moderato tiers is capped at 256K (262144).',
  },
  {
    id: 'kimi-coding-global',
    family: 'kimi',
    nameZh: 'Kimi For Coding · 国际',
    nameEn: 'Kimi For Coding · Global',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    suggestedModels: [...kimiCodingModels],
    hintZh: '使用国际版 Kimi Code 会员密钥。kimi-for-coding 支持 1M 上下文；Plus/Moderato 等级的 k3.1-pro 上限 256K（262144）。',
    hintEn: 'Use a global Kimi Code key. kimi-for-coding supports 1M context; k3.1-pro on Plus/Moderato tiers is capped at 256K (262144).',
  },
  {
    id: 'glm-coding',
    family: 'zhipu',
    nameZh: '智谱 GLM · Coding Plan',
    nameEn: 'Zhipu GLM · Coding Plan',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    suggestedModels: [...glmCodingModels],
  },
  // https://docs.z.ai/devpack/tool/others
  {
    id: 'z-ai-coding',
    family: 'zhipu',
    nameZh: 'Z.AI · 国际版 Coding Plan',
    nameEn: 'Z.AI · Global Coding Plan',
    tagZh: 'Coding Plan',
    tagEn: 'Coding Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    suggestedModels: [...glmCodingModels],
    hintZh: '选用国际版 Coding Plan 专用地址，按量 API 另行计费。',
    hintEn: 'This endpoint uses the global Coding Plan. Standard API usage is billed separately.',
  },
  // https://opencode.ai/docs/console/harnesses/
  {
    id: 'opencode-go',
    family: 'opencode',
    nameZh: 'OpenCode Go · Anthropic',
    nameEn: 'OpenCode Go · Anthropic',
    tagZh: 'Go 订阅',
    tagEn: 'Go Plan',
    planType: 'plan',
    protocol: 'anthropic',
    baseUrl: 'https://opencode.ai/inference/go/anthropic',
    catalogPath: '/inference/go/v1/models',
    suggestedModels: ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'mimo-v2.6-pro'],
  },
  {
    id: 'opencode-go-openai',
    family: 'opencode',
    nameZh: 'OpenCode Go · OpenAI',
    nameEn: 'OpenCode Go · OpenAI',
    tagZh: 'Go 订阅',
    tagEn: 'Go Plan',
    planType: 'plan',
    protocol: 'openai',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    catalogPath: '/inference/go/v1/models',
    suggestedModels: ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'mimo-v2.6-pro'],
  },

  // ── 官方按量 API ──
  // https://api-docs.deepseek.com/quick_start/pricing
  {
    id: 'deepseek',
    family: 'deepseek',
    nameZh: 'DeepSeek 官方 · OpenAI',
    nameEn: 'DeepSeek · OpenAI',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com',
    catalogPath: '/models',
    suggestedModels: [...deepseekModels],
  },
  {
    id: 'deepseek-anthropic',
    family: 'deepseek',
    nameZh: 'DeepSeek 官方 · Anthropic',
    nameEn: 'DeepSeek · Anthropic',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    catalogPath: '/models',
    suggestedModels: [...deepseekModels],
  },
  {
    id: 'mimo',
    family: 'mimo',
    nameZh: '小米 MiMo · 按量 API',
    nameEn: 'Xiaomi MiMo · Pay-as-you-go',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    suggestedModels: ['mimo-v2.6-pro', 'mimo-v2.6-flash'],
  },
  {
    id: 'ark',
    family: 'ark',
    nameZh: '火山方舟 · 标准 API · OpenAI',
    nameEn: 'Volcano Ark · Standard API · OpenAI',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    suggestedModels: [],
    hintZh: '按量计费，请填写控制台中的模型或推理接入点 ID。',
    hintEn: 'Billed per use. Enter a model or endpoint ID from the Ark console.',
  },
  {
    id: 'ark-anthropic',
    family: 'ark',
    nameZh: '火山方舟 · 标准 API · Anthropic',
    nameEn: 'Volcano Ark · Standard API · Anthropic',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'anthropic',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/compatible',
    suggestedModels: [],
    hintZh: '按量计费，请填写控制台中的模型或推理接入点 ID。',
    hintEn: 'Billed per use. Enter a model or endpoint ID from the Ark console.',
  },
  // https://platform.minimax.cn/docs/api-reference/text-openai-api
  // https://platform.minimax.io/docs/api-reference/text-openai-api
  {
    id: 'minimax-api-cn',
    family: 'minimax',
    nameZh: 'MiniMax · 国内按量 API',
    nameEn: 'MiniMax · China API',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.cn/v1',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  },
  {
    id: 'minimax-api-intl',
    family: 'minimax',
    nameZh: 'MiniMax · 国际版按量 API',
    nameEn: 'MiniMax · Global API',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
  },
  {
    id: 'glm',
    family: 'zhipu',
    nameZh: '智谱 GLM · 标准 API',
    nameEn: 'Zhipu GLM · Standard API',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    suggestedModels: ['glm-5.3-flash', 'glm-4.6', 'glm-4.5-air'],
  },
  {
    id: 'z-ai',
    family: 'zhipu',
    nameZh: 'Z.AI (智谱国际)',
    nameEn: 'Z.AI (Zhipu Global)',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    suggestedModels: ['glm-5.3-flash', 'glm-4.6'],
  },
  {
    id: 'moonshot',
    family: 'kimi',
    nameZh: 'Kimi / Moonshot · 国内按量 API',
    nameEn: 'Kimi / Moonshot · China API',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    suggestedModels: ['kimi-k3.1-pro', 'kimi-k3.2-flash', 'kimi-k3'],
  },
  {
    id: 'moonshot-global',
    family: 'kimi',
    nameZh: 'Kimi / Moonshot · 国际版按量 API',
    nameEn: 'Kimi / Moonshot · Global API',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.ai/v1',
    suggestedModels: ['kimi-k3.1-pro', 'kimi-k3.2-flash', 'kimi-k3'],
  },
  {
    id: 'qwen',
    nameZh: '阿里百炼 DashScope (Qwen)',
    nameEn: 'Alibaba DashScope (Qwen)',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    suggestedModels: ['qwen4-max', 'qwen3-max', 'qwen3-coder-plus', 'qwen3.8-flash'],
  },
  {
    id: 'openai',
    family: 'openai',
    nameZh: 'OpenAI · Chat 兼容',
    nameEn: 'OpenAI · Chat',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    suggestedModels: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    hintZh: '使用工具时请核对模型的 Chat 接口支持情况。Codex 可选择 Responses。',
    hintEn: 'Check tool support on Chat for this model. For Codex, choose Responses.',
  },
  {
    id: 'openai-responses',
    family: 'openai',
    nameZh: 'OpenAI · Responses (Codex)',
    nameEn: 'OpenAI · Responses',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    suggestedModels: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'],
  },
  {
    id: 'anthropic',
    nameZh: 'Anthropic 官方',
    nameEn: 'Anthropic Official',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    suggestedModels: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  },
  {
    id: 'google',
    nameZh: 'Google AI Studio 原生',
    nameEn: 'Google AI Studio',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'google-native',
    baseUrl: 'https://generativelanguage.googleapis.com',
    // https://ai.google.dev/gemini-api/docs/deprecations
    suggestedModels: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  },
  {
    id: 'stepfun',
    family: 'stepfun',
    nameZh: '阶跃星辰 StepFun',
    nameEn: 'StepFun',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'api',
    protocol: 'openai',
    baseUrl: 'https://api.stepfun.com/v1',
    suggestedModels: ['step-5'],
  },

  // ── 聚合中转 / 自建 / 本地 ──
  {
    id: 'opencode-api',
    family: 'opencode',
    nameZh: 'OpenCode · 按量 API',
    nameEn: 'OpenCode · Pay-as-you-go',
    tagZh: '按量 API',
    tagEn: 'Pay-as-you-go',
    planType: 'aggregator',
    protocol: 'openai',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    catalogPath: '/inference/v1/models',
    suggestedModels: ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'mimo-v2.6-pro'],
    hintZh: '使用 OpenCode 按量余额，Go 订阅请选 Go 专属地址。',
    hintEn: 'Uses the OpenCode pay-as-you-go balance. Select Go for a subscription.',
  },
  {
    id: 'siliconflow',
    nameZh: '硅基流动 SiliconFlow',
    nameEn: 'SiliconFlow',
    tagZh: '聚合中转',
    tagEn: 'Aggregator',
    planType: 'aggregator',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    suggestedModels: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-8B'],
  },
  {
    id: 'openrouter',
    nameZh: 'OpenRouter',
    nameEn: 'OpenRouter',
    tagZh: '聚合中转',
    tagEn: 'Aggregator',
    planType: 'aggregator',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    suggestedModels: ['anthropic/claude-sonnet-5', 'openai/gpt-6.2-sol', 'deepseek/deepseek-chat'],
  },
  {
    id: 'newapi',
    nameZh: 'NewAPI / OneAPI 通用中转',
    nameEn: 'NewAPI / OneAPI Gateway',
    tagZh: '聚合中转',
    tagEn: 'Aggregator',
    planType: 'aggregator',
    protocol: 'openai',
    baseUrl: '',
    suggestedModels: [],
    hintZh: '填入你的自建或第三方中转 Base URL',
    hintEn: 'Enter your NewAPI/OneAPI base URL',
  },
  {
    id: 'ollama-local',
    nameZh: 'Ollama 本地模型',
    nameEn: 'Ollama Local',
    tagZh: '本地服务',
    tagEn: 'Local',
    planType: 'local',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    suggestedModels: ['qwen3:32b', 'deepseek-r1:32b'],
    hintZh: '本地 Ollama 如未启用鉴权，请勾选允许免密。',
    hintEn: 'For a local Ollama without authentication, allow access without a key.',
  },
  {
    id: 'custom',
    nameZh: '自定义兼容端点',
    nameEn: 'Custom endpoint',
    tagZh: '自定义',
    tagEn: 'Custom',
    planType: 'custom',
    protocol: 'openai',
    baseUrl: '',
    suggestedModels: [],
  },
];

// A single origin can serve several unrelated subscriptions and pay-as-you-go
// APIs. A change between known billing plans must not reuse a stored key.
export function differentPlans(
  previous: Pick<ProviderPreset, 'baseUrl' | 'protocol'>,
  next: Pick<ProviderPreset, 'baseUrl' | 'protocol'>,
) {
  const a = findProviderPreset(previous);
  const b = findProviderPreset(next);
  if (!a || !b) return false;
  return a.planType !== b.planType || a.credentialGroup !== b.credentialGroup;
}
