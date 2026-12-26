import { expect, it } from "vitest";
import { lookupModelDefaults } from "../src/model-defaults.js";

it("matches specific families before broader ones and falls back when unknown", () => {
  expect(lookupModelDefaults("DeepSeek-R1")).toMatchObject({ maxOutputTokens: 32768, supportsImages: false, matched: true });
  expect(lookupModelDefaults("deepseek-chat")).toMatchObject({ maxOutputTokens: 8192, matched: true });
  expect(lookupModelDefaults("claude-sonnet-4-5")).toMatchObject({ maxTokens: 200000, supportsImages: true, matched: true });
  expect(lookupModelDefaults("unknown-model")).toEqual({
    maxTokens: 262144,
    maxOutputTokens: 32768,
    supportsImages: false,
    supportsThinking: false,
    thinkingMode: "none",
    recommendedEfforts: [],
    matched: false,
  });
});

it("tracks the December 2026 model defaults", () => {
  expect(lookupModelDefaults("kimi-for-coding")).toMatchObject({ maxTokens: 1000000, maxOutputTokens: 65536, matched: true });
  for (const id of ["k3.1-pro", "k3-1-pro"]) {
    expect(lookupModelDefaults(id)).toMatchObject({
      maxTokens: 262144, maxOutputTokens: 65536,
      supportsThinking: true, thinkingMode: "toggle", recommendedEfforts: ["low", "high"],
    });
  }
  expect(lookupModelDefaults("kimi-k3.2-flash")).toMatchObject({ maxTokens: 262144, maxOutputTokens: 65536, matched: true });
  for (const id of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]) {
    expect(lookupModelDefaults(id)).toMatchObject({ maxTokens: 1050000, maxOutputTokens: 128000, matched: true });
  }
  for (const id of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5.6", "claude-sonnet-5.6", "claude-fable-5-1", "claude-fable-5-2"]) {
    expect(lookupModelDefaults(id)).toMatchObject({ maxTokens: 1000000, maxOutputTokens: 128000, matched: true });
  }
  expect(lookupModelDefaults("gemini-4-helium")).toMatchObject({
    maxTokens: 1048576, maxOutputTokens: 65536,
    supportsImages: true, thinkingMode: "levels", recommendedEfforts: ["low", "medium", "high", "xhigh"],
  });
  expect(lookupModelDefaults("qwen4-max")).toMatchObject({
    maxTokens: 1000000, maxOutputTokens: 65536,
    supportsImages: true, supportsThinking: true, thinkingMode: "toggle", recommendedEfforts: ["low", "high"],
  });
  expect(lookupModelDefaults("doubao-seed-2.2")).toMatchObject({ maxTokens: 262144, maxOutputTokens: 65536, matched: true });
  expect(lookupModelDefaults("step-5")).toMatchObject({
    maxTokens: 262144, maxOutputTokens: 65536,
    supportsThinking: true, thinkingMode: "toggle", recommendedEfforts: ["low", "high"],
  });
  for (const id of ["hy4flash", "hy4"]) {
    expect(lookupModelDefaults(id)).toMatchObject({
      maxTokens: 262144, maxOutputTokens: 32768,
      supportsImages: true, supportsThinking: true, matched: true,
    });
  }
});
