/**
 * Built-in Provider-Aware Model Quirk Auto-Profiles.
 * Automatically smooths out known third-party model API quirks (max_completion_tokens,
 * disallowed sampling parameters on reasoning models, disableThinking payload dialect)
 * without requiring manual per-model tuning. User-explicit sanitizer flags always take precedence.
 */
export type DisableThinkingDialect = "none" | "thinking_disabled" | "enable_thinking_false";

export interface ModelQuirkProfile {
  /** Human-readable matched family id (or "generic") */
  family: string;
  /** Prefer OpenAI `max_completion_tokens` over legacy `max_tokens` (o1/o3/o4-mini/gpt-5) */
  useMaxCompletionTokens: boolean;
  /** Sampling params rejected or ignored with 400 on this model family */
  omitParams: readonly ("temperature" | "top_p" | "stop")[];
  /** Outbound payload field to disable thinking during Thought-Guard rescue */
  disableThinkingDialect: DisableThinkingDialect;
  /** Whether inline <think> tag extraction should be considered strongly recommended */
  inlineThinkLikely: boolean;
}

const GENERIC_PROFILE: ModelQuirkProfile = {
  family: "generic",
  useMaxCompletionTokens: false,
  omitParams: [],
  disableThinkingDialect: "none",
  inlineThinkLikely: false,
};

export function resolveModelQuirkProfile(model: string, baseUrl = ""): ModelQuirkProfile {
  const m = model.toLowerCase().trim();
  const host = baseUrl.toLowerCase();

  // OpenAI o-series (o1, o3, o4-mini) & GPT-5/6 reasoning families
  if (/(^|\/)(o1|o3|o4)([-_.]|$)|(^|\/)gpt-[56](\b|[-_.])/.test(m)) {
    return {
      family: "openai-reasoning",
      useMaxCompletionTokens: true,
      omitParams: ["temperature", "top_p"],
      disableThinkingDialect: "none",
      inlineThinkLikely: false,
    };
  }

  // DeepSeek Reasoner / R1
  if (/deepseek[-_.]?(reasoner|r1)\b/.test(m)) {
    return {
      family: "deepseek-reasoner",
      useMaxCompletionTokens: false,
      omitParams: ["temperature", "top_p"],
      disableThinkingDialect: host.includes("volces.com") ? "thinking_disabled" : "none",
      inlineThinkLikely: true,
    };
  }

  // Qwen3 / QwQ (DashScope / OpenAI-compatible)
  if (/\b(qwen3|qwq)\b|qwen[-_.]?3/i.test(m)) {
    return {
      family: "qwen-thinking",
      useMaxCompletionTokens: false,
      omitParams: [],
      disableThinkingDialect: "enable_thinking_false",
      inlineThinkLikely: true,
    };
  }

  // This OpenAI-compatible endpoint accepts thinking.type, including for short text turns.
  // Restrict the dialect to the service host so a similarly named custom route is unaffected.
  if (/^https:\/\/token-plan-cn\.xiaomimimo\.com(?::443)?(?:\/|$)/.test(host)) {
    return { ...GENERIC_PROFILE, family: "mimo-token-plan", disableThinkingDialect: "thinking_disabled" };
  }

  // Volcano Ark Doubao / Seed & Zhipu GLM thinking models
  if (host.includes("volces.com") || host.includes("bigmodel.cn") || /(doubao|seed[-_.]?1|glm[-_.]?(z1|4\.5|5))/i.test(m)) {
    return {
      family: "ark-glm-thinking",
      useMaxCompletionTokens: false,
      omitParams: [],
      disableThinkingDialect: "thinking_disabled",
      inlineThinkLikely: true,
    };
  }

  // DashScope host fallback
  if (host.includes("dashscope.aliyuncs.com")) {
    return {
      family: "dashscope",
      useMaxCompletionTokens: false,
      omitParams: [],
      disableThinkingDialect: "enable_thinking_false",
      inlineThinkLikely: false,
    };
  }

  // MiniMax M-series
  if (/minimax|abab/i.test(m) || host.includes("minimax")) {
    return {
      family: "minimax",
      useMaxCompletionTokens: false,
      omitParams: [],
      disableThinkingDialect: "none",
      inlineThinkLikely: true,
    };
  }

  return GENERIC_PROFILE;
}
