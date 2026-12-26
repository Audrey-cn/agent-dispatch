import type { ModelHint, ThinkingEffort as Effort } from '../types.js';

export type ThinkingMode = 'none' | 'toggle' | 'levels';

export interface ModelDefaults {
  maxTokens: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  supportsThinking: boolean;
  thinkingMode: ThinkingMode;
  recommendedEfforts: Effort[];
  matched: boolean;
}

const GEMINI_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh'];
const LEVELS_4: Effort[] = ['low', 'medium', 'high', 'max'];
const LEVELS_3: Effort[] = ['low', 'medium', 'high'];
const TOGGLE_2: Effort[] = ['low', 'high'];
const NONE_0: Effort[] = [];

// Client defaults, not capability evidence. See docs/model-presets.md for provenance.
// First match wins, so more specific families precede broader ones.
const FAMILIES: [string[], Omit<ModelDefaults, 'matched'>][] = [
  // Multi-tier Gemini 2.5 / 3 / 4
  [['gemini-4-hydrogen', 'gemini-4-neon'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: GEMINI_LEVELS }],
  [['gemini-4-carbon', 'gemini-4-argon'], { maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  [['gemini-4'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: GEMINI_LEVELS }],
  [['gemini-3', 'gemini-2.5'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  // Non-thinking Claude 3.5 / Haiku 3.5 (must precede general claude-3)
  [['claude-3-5', 'claude-3.5'], { maxTokens: 200000, maxOutputTokens: 8192, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  // Multi-tier Claude 3.7 / 4 / 5
  [['claude-haiku-5.5', 'claude-haiku-5-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-opus-4.6', 'claude-opus-4.7', 'claude-opus-4.8', 'claude-opus-5', 'claude-sonnet-4.6', 'claude-sonnet-5', 'claude-fable-5'], { maxTokens: 1000000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['claude-haiku-4.5', 'claude-haiku-4-5'], { maxTokens: 200000, maxOutputTokens: 64000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  [['claude-opus', 'claude-sonnet', 'claude-3-7', 'claude-3.7', 'claude-4', 'claude-5'], { maxTokens: 200000, maxOutputTokens: 64000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  // OpenAI non-thinking GPT-4o / GPT-4.1 (must precede general gpt)
  [['gpt-4.1'], { maxTokens: 1047576, maxOutputTokens: 32768, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  [['gpt-4o', 'gpt-4-turbo'], { maxTokens: 128000, maxOutputTokens: 16384, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  // OpenAI multi-tier reasoning o1 / o3 / o4 / gpt-5 / gpt-6
  [['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'], { maxTokens: 1050000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  [['gpt-6'], { maxTokens: 272000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['gpt-5', 'o1', 'o3', 'o4'], { maxTokens: 400000, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  // Toggle / 2-tier thinking families (DeepSeek / MiMo / MiniMax / Doubao / Qwen3 / GLM / Kimi)
  [['deepseek-v4.1', 'deepseek-v4-1'], { maxTokens: 1048576, maxOutputTokens: 131072, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-v4-flash-vision'], { maxTokens: 1000000, maxOutputTokens: 384000, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-v4-flash', 'deepseek-v4-pro'], { maxTokens: 1000000, maxOutputTokens: 384000, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-flash'], { maxTokens: 1000000, maxOutputTokens: 384000, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-v4'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-r1', 'deepseek-reasoner'], { maxTokens: 131072, maxOutputTokens: 32768, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-v3.2'], { maxTokens: 131072, maxOutputTokens: 32768, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-chat', 'deepseek-v3'], { maxTokens: 131072, maxOutputTokens: 8192, supportsImages: false, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  [['deepseek'], { maxTokens: 131072, maxOutputTokens: 8192, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['mimo-v2.6', 'mimo-v2-6'], { maxTokens: 1048576, maxOutputTokens: 131072, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['mimo'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['minimax-m4', 'minimax-m3.1-flash'], { maxTokens: 1000000, maxOutputTokens: 131072, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['minimax-m3', 'minimax'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['doubao-seed', 'seed-1'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['kimi-for-coding'], { maxTokens: 1000000, maxOutputTokens: 65536, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['k3.1-pro', 'k3-1-pro'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['kimi-k3.2-flash'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['kimi-k3', 'glm-5.3-flash'], { maxTokens: 1048576, maxOutputTokens: 131072, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['glm-5.3'], { maxTokens: 1048576, maxOutputTokens: 131072, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['glm-5.4'], { maxTokens: 1000000, maxOutputTokens: 128000, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['qwen3-coder-plus'], { maxTokens: 1000000, maxOutputTokens: 65536, supportsImages: false, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  [['qwen4-max'], { maxTokens: 1000000, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['step-5'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['hy4flash', 'hy4'], { maxTokens: 262144, maxOutputTokens: 32768, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['glm-5', 'glm-4.5', 'glm-z1', 'kimi-k2', 'qwen3', 'qwq'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['agnes-'], { maxTokens: 131072, maxOutputTokens: 8192, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  [['qwen', 'glm', 'kimi', 'moonshot'], { maxTokens: 131072, maxOutputTokens: 16384, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
];

const FALLBACK: Omit<ModelDefaults, 'matched'> = {
  maxTokens: 262144,
  maxOutputTokens: 32768,
  supportsImages: false,
  supportsThinking: false,
  thinkingMode: 'none',
  recommendedEfforts: NONE_0,
};

export function lookupModelDefaults(modelId: string, provider?: Catalog): ModelDefaults {
  // Ignore namespace labels, context suffixes and words like "notgemini".
  const id = modelId.trim().toLowerCase().split('/').pop()!.replace(/\[\d+[km]\]$/, '');
  const hit = FAMILIES.find(([keys]) => keys.some(key => {
    if (key === 'o1' || key === 'o3' || key === 'o4') {
      return id.split(/[^a-z0-9]+/).includes(key);
    }
    return id.startsWith(key);
  }));
  const base = hit?.[1] ?? FALLBACK;
  const hint = modelHint(provider, modelId);
  const maxTokens = hint?.maxTokens ?? base.maxTokens;
  // Respect the advertised context. The client requires at least twice the
  // output budget, so reduce the suggested output instead of inflating context.
  const maxOutputTokens = Math.min(hint?.maxOutputTokens ?? base.maxOutputTokens, Math.floor(maxTokens / 2));
  const supportsThinking = hint?.supportsThinking ?? (!!hint?.efforts?.length || !!hint?.defaultEffort || base.supportsThinking);
  const recommendedEfforts = supportsThinking
    ? hint?.efforts ?? (hint?.defaultEffort && !base.recommendedEfforts.includes(hint.defaultEffort)
      ? [hint.defaultEffort] : base.recommendedEfforts)
    : [];
  const thinkingMode = !supportsThinking ? 'none' : hint?.efforts?.length || base.thinkingMode === 'levels'
    ? 'levels' : 'toggle';
  return {
    maxTokens, maxOutputTokens, supportsThinking, thinkingMode, recommendedEfforts: [...recommendedEfforts],
    supportsImages: hint?.supportsImages ?? base.supportsImages, matched: !!hit || !!hint?.maxTokens,
  };
}

const validEffort = (value: unknown): value is Effort =>
  typeof value === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(value);

export function cleanModelHint(input: unknown): ModelHint | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const row = input as Record<string, unknown>;
  const hint: ModelHint = {};
  const { maxTokens, maxOutputTokens, supportsImages, supportsThinking, defaultEffort } = row;
  if (typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens >= 1024 && maxTokens <= 10_000_000)
    hint.maxTokens = maxTokens;
  if (typeof maxOutputTokens === 'number' && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 &&
      maxOutputTokens <= Math.min(1_000_000, hint.maxTokens ?? Infinity)) hint.maxOutputTokens = maxOutputTokens;
  if (typeof supportsImages === 'boolean') hint.supportsImages = supportsImages;
  if (typeof supportsThinking === 'boolean') hint.supportsThinking = supportsThinking;
  if (supportsThinking !== false) {
    const efforts = Array.isArray(row.efforts) ? [...new Set(row.efforts.filter(validEffort))] : [];
    if (efforts.length) hint.efforts = efforts;
    if (validEffort(defaultEffort) && (!efforts.length || efforts.includes(defaultEffort))) hint.defaultEffort = defaultEffort;
  }
  return Object.keys(hint).length ? hint : undefined;
}

type Catalog = { modelHints?: Record<string, ModelHint> };
export function modelHint(provider: Catalog | undefined, model: string) {
  const hints = provider?.modelHints;
  return hints && Object.hasOwn(hints, model) ? hints[model] : undefined;
}

// Use only explicitly enrolled models. Never persist arbitrary upstream metadata.
export function enrolledHints(ids: string[], raw: unknown): Record<string, ModelHint> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const pairs = ids.flatMap(id => {
    if (!Object.hasOwn(raw, id)) return [];
    const hint = cleanModelHint((raw as Record<string, unknown>)[id]);
    return hint ? [[id, hint] as const] : [];
  });
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}
