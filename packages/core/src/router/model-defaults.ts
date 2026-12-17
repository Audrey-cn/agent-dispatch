import type { ThinkingEffort as Effort } from '../types.js';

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

const LEVELS_4: Effort[] = ['low', 'medium', 'high', 'max'];
const LEVELS_3: Effort[] = ['low', 'medium', 'high'];
const TOGGLE_2: Effort[] = ['low', 'high'];
const NONE_0: Effort[] = [];

// Aligned with CC Switch agyPresetModels.ts & piModelCatalog.ts (2026-12 verified catalog).
// First match wins, so more specific families precede broader ones.
const FAMILIES: [string[], Omit<ModelDefaults, 'matched'>][] = [
  // Multi-tier Gemini 2.5 / 3 / 4
  [['gemini-4-hydrogen', 'gemini-4-neon'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['gemini-4-carbon', 'gemini-4-argon'], { maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['gemini-4', 'gemini-3', 'gemini-2.5'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  // Non-thinking Claude 3.5 / Haiku 3.5 (must precede general claude-3)
  [['claude-3-5', 'claude-3.5'], { maxTokens: 200000, maxOutputTokens: 8192, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  // Multi-tier Claude 3.7 / 4 / 5
  [['claude-opus-4.6', 'claude-opus-4.7', 'claude-opus-4.8', 'claude-opus-5', 'claude-sonnet-4.6', 'claude-sonnet-5', 'claude-fable-5'], { maxTokens: 1000000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['claude-haiku-4.5', 'claude-haiku-4-5'], { maxTokens: 200000, maxOutputTokens: 64000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  [['claude-opus', 'claude-sonnet', 'claude-3-7', 'claude-3.7', 'claude-4', 'claude-5'], { maxTokens: 200000, maxOutputTokens: 64000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  // OpenAI non-thinking GPT-4o / GPT-4.1 (must precede general gpt)
  [['gpt-4o', 'gpt-4.1', 'gpt-4-turbo'], { maxTokens: 128000, maxOutputTokens: 16384, supportsImages: true, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  // OpenAI multi-tier reasoning o1 / o3 / o4 / gpt-5 / gpt-6
  [['gpt-6.2', 'gpt-6.1', 'gpt-6'], { maxTokens: 400000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_4 }],
  [['gpt-5', 'o1', 'o3', 'o4'], { maxTokens: 400000, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'levels', recommendedEfforts: LEVELS_3 }],
  // Toggle / 2-tier thinking families (DeepSeek / MiMo / MiniMax / Doubao / Qwen3 / GLM / Kimi)
  [['deepseek-v4.1', 'deepseek-v4-1'], { maxTokens: 1048576, maxOutputTokens: 131072, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-v4', 'deepseek-flash'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-r1', 'deepseek-reasoner'], { maxTokens: 131072, maxOutputTokens: 32768, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['deepseek-chat', 'deepseek-v3'], { maxTokens: 131072, maxOutputTokens: 8192, supportsImages: false, supportsThinking: false, thinkingMode: 'none', recommendedEfforts: NONE_0 }],
  [['deepseek'], { maxTokens: 131072, maxOutputTokens: 8192, supportsImages: false, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['mimo-v2.6', 'mimo-v2-6'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['mimo'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['minimax-m4', 'minimax-m3', 'minimax'], { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['doubao-seed', 'seed-1'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
  [['glm-5', 'glm-4.5', 'glm-z1', 'kimi-k3', 'kimi-k2', 'qwen3', 'qwq'], { maxTokens: 262144, maxOutputTokens: 65536, supportsImages: true, supportsThinking: true, thinkingMode: 'toggle', recommendedEfforts: TOGGLE_2 }],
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

export function lookupModelDefaults(modelId: string): ModelDefaults {
  const id = modelId.toLowerCase();
  const hit = FAMILIES.find(([keys]) => keys.some(key => {
    if (key === 'o1' || key === 'o3' || key === 'o4') {
      return id.split(/[^a-z0-9]+/).includes(key);
    }
    return id.includes(key);
  }));
  return { ...(hit ? hit[1] : FALLBACK), matched: !!hit };
}
