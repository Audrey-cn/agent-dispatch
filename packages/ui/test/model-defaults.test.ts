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
