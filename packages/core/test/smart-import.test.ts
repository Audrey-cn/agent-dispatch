import { describe, expect, it } from "vitest";
import { inferProtocolAndHint, parseSmartImportText } from "../src/router/smart-import.js";
import { PROVIDER_PRESETS } from "../src/router/provider-presets.js";

describe("smart-import text parser", () => {
  it("extracts multiple providers from freeform notes with URLs, keys, plans, and models", () => {
    const sample = `
小米 MiMo Token Plan
https://token-plan-cn.xiaomimimo.com/v1
tp-demo1234567890abcdef1234
模型: mimo-v2.6-pro, mimo-v2.6-flash

火山方舟 标准 API
https://ark.cn-beijing.volces.com/api/compatible
sk-volc1234567890abcdef1234
deepseek-v4-1-flash-economy-261017
`;
    const list = parseSmartImportText(sample, []);
    expect(list).toHaveLength(2);
    expect(list[0]!.protocol).toBe("openai");
    expect(list[0]!.planHint).toBe("Token Plan");
    expect(list[0]!.apiKey).toBe("tp-demo1234567890abcdef1234");
    expect(list[0]!.enabledModels).toContain("mimo-v2.6-pro");

    expect(list[1]!.protocol).toBe("anthropic");
    expect(list[1]!.planHint).toBe("按量 API");
    expect(list[1]!.apiKey).toBe("sk-volc1234567890abcdef1234");
  });

  it("round-trips each exact preset and its billing tag for explicit protocols", () => {
    for (const { baseUrl, protocol, tagZh, nameZh } of PROVIDER_PRESETS) {
      if (!baseUrl) continue;
      const [item] = parseSmartImportText(JSON.stringify({ baseUrl: baseUrl + "///", protocol }), []);
      expect(item).toMatchObject({ baseUrl, name: nameZh, protocol, planHint: tagZh });
    }
  });

  it.each([
    ["ark.cn-beijing.volces.com/api/compatible", "anthropic", "按量 API"],
    ["ark.cn-beijing.volces.com/api/coding", "anthropic", "Coding Plan"],
    ["ark.cn-beijing.volces.com/api/coding/v3", "openai", "Coding Plan"],
    ["ark.cn-beijing.volces.com/api/plan", "anthropic", "Agent Plan"],
    ["ark.cn-beijing.volces.com/api/plan/v3", "openai", "Agent Plan"],
    ["api.minimax.cn/v1", "openai", "按量 API"],
    ["api.minimax.io/v1", "openai", "按量 API"],
    ["api.minimax.cn/anthropic", "anthropic", "M Plan"],
    ["api.minimax.io/anthropic", "anthropic", "M Plan"],
    ["api.moonshot.ai/v1", "openai", "按量 API"],
    ["api.z.ai/api/coding/paas/v4", "openai", "Coding Plan"],
    ["api.z.ai/api/paas/v4", "openai", "按量 API"],
    ["opencode.ai/inference/go/openai/v1", "openai", "Go 订阅"],
    ["opencode.ai/inference/openai/v1", "openai", "按量 API"],
  ])("identifies the exact protocol and billing path for %s", (path, protocol, planHint) => {
    const [row] = parseSmartImportText("https://" + path + "/\nsk-1234567890abcdef1234", []);
    expect(row).toMatchObject({ baseUrl: "https://" + path, protocol, planHint });
    expect(row?.defaultModel).toBeUndefined();
  });

  it("keeps credentials and models with the declared protocol when JSON contains several environments", () => {
    const [result] = parseSmartImportText(JSON.stringify({ env: {
      OPENAI_BASE_URL: "https://api.minimax.cn/v1", OPENAI_API_KEY: "selected", OPENAI_MODEL: "text-model",
      ANTHROPIC_AUTH_TOKEN: "unrelated", ANTHROPIC_MODEL: "unrelated-model",
    } }), []);
    expect(result).toMatchObject({ protocol: "openai", planHint: "按量 API", apiKey: "selected", defaultModel: "text-model" });
    const [conflicting] = parseSmartImportText(JSON.stringify({ baseUrl: "https://api.minimax.io/v1",
      env: { OPENAI_BASE_URL: "https://api.minimax.cn/v1", OPENAI_API_KEY: "other", OPENAI_MODEL: "other-model" } }), []);
    expect(conflicting?.apiKey).toBe("");
    expect(conflicting?.defaultModel).toBeUndefined();
  });

  it("does not reuse a single pasted key across Chat and Responses on the same base", () => {
    const base = "https://api.openai.com/v1";
    const key = "sk-first1234567890abcdef";
    const second = "sk-second1234567890abcdef";
    const rows = parseSmartImportText([base + "/chat/completions", base + "/responses", key].join("\n"), []);
    expect(rows.map(item => [item.protocol, item.apiKey])).toEqual([["openai", ""], ["openai-responses", ""]]);
    const paired = parseSmartImportText([base + "/chat/completions", key, base + "/responses", second].join("\n"), []);
    expect(paired.map(item => [item.protocol, item.apiKey])).toEqual([["openai", key], ["openai-responses", second]]);
  });

  it("keeps explicit protocol and concrete API methods when several presets share a URL", () => {
    const baseUrl = "https://api.openai.com/v1";
    for (const [suffix, protocol] of [["", "openai"], ["/chat/completions", "openai"], ["/responses", "openai-responses"]]) {
      const [row] = parseSmartImportText(baseUrl + suffix, []);
      expect(row).toMatchObject({ baseUrl, protocol });
    }
    const [claude] = parseSmartImportText("curl https://ark.cn-beijing.volces.com/api/coding/v1/messages", []);
    expect(claude).toMatchObject({ baseUrl: "https://ark.cn-beijing.volces.com/api/coding", protocol: "anthropic", planHint: "Coding Plan" });
    const [unknown] = parseSmartImportText(JSON.stringify({ baseUrl, protocol: "anthropic" }), []);
    expect(unknown?.protocol).toBe("anthropic");
    expect(unknown?.planHint).toBeUndefined();
    expect(unknown?.name).not.toContain("Chat");
  });

  it("does not assign a known provider or billing tag to lookalikes, other paths, or query values", () => {
    for (const url of [
      "https://api.minimax.cn.example.org/v1", "https://api.minimax.cn/v10", "https://api.minimax.cn/v1/custom",
      "https://other.test/api.z.ai/api/coding/paas/v4", "https://other.test/?next=https://api.minimax.io/v1",
      "https://api.z.ai/api/coding/paas/v4?tenant=other", "https://api.moonshot.ai:9999/v1",
    ]) {
      const info = inferProtocolAndHint(url);
      expect(info.planHint).toBeUndefined();
      expect(info.suggestedName).toBeUndefined();
    }
  });

  it("extracts provider from JSON snippet and skips non-Ollama loopback URLs", () => {
    const sample = JSON.stringify([
      { name: "Local Proxy", baseUrl: "http://127.0.0.1:18765/v1", apiKey: "sk-loopback1234567890" },
      { name: "DeepSeek Direct", baseUrl: "https://api.deepseek.com/anthropic", apiKey: "sk-ds1234567890abcdef", model: "deepseek-reasoner" },
      { name: "Ollama Local", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" },
    ]);
    const list = parseSmartImportText(sample, []);
    expect(list).toHaveLength(2);
    expect(list[0]!.protocol).toBe("anthropic");
    expect(list[0]!.defaultModel).toBe("deepseek-reasoner");
    expect(list[1]!.baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  it("infers official endpoint when only a bare prefixed key is pasted", () => {
    const list = parseSmartImportText("AIzaSyDemoKey123456789012345678901234", []);
    expect(list).toHaveLength(1);
    expect(list[0]!.protocol).toBe("google-native");
    expect(list[0]!.baseUrl).toBe("https://generativelanguage.googleapis.com");
  });
});
