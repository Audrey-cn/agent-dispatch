import { describe, expect, it } from "vitest";
import { parseSmartImportText } from "../src/router/smart-import.js";

describe("smart-import text parser", () => {
  it("extracts multiple providers from freeform notes with URLs, keys, plans, and models", () => {
    const sample = `
小米 MiMo Token Plan
https://token-plan-cn.xiaomimimo.com/v1
tp-demo1234567890abcdef1234
模型: mimo-v2.6-pro, mimo-v2.6-flash

火山方舟 Coding Plan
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
    expect(list[1]!.planHint).toBe("Coding Plan");
    expect(list[1]!.apiKey).toBe("sk-volc1234567890abcdef1234");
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
