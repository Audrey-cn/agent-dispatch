#!/usr/bin/env node
/**
 * 100% Isolated Local Sandbox for Dispatch (dispatch) Preview & Development.
 * NEVER touches ~/.gemini/config/config.json, ~/.dispatch, or ~/.cc-switch.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createDispatchServer } from "../packages/core/dist/index.js";

const SANDBOX_ROOT = mkdtempSync(join(tmpdir(), "dispatch-sandbox-"));
const DATA_DIR = join(SANDBOX_ROOT, "data");
const FAKE_CONFIG_PATH = join(SANDBOX_ROOT, "config.json");
const FAKE_CC_STATE = join(SANDBOX_ROOT, "live-state.json");
const GATEWAY_PORT = Number(process.env.DISPATCH_PORT || 19765);
const MOCK_UPSTREAM_PORT = Number(process.env.DISPATCH_MOCK_PORT || 19767);
const UI_PORT = Number(process.env.DISPATCH_UI_PORT || 18766);
const ADMIN_TOKEN = randomBytes(32).toString("hex");

mkdirSync(DATA_DIR, { recursive: true });

// 1. Seed isolated fake Antigravity config.json (zero impact on real ~/.gemini)
writeFileSync(
  FAKE_CONFIG_PATH,
  JSON.stringify(
    {
      plugins: { swarm: { enabled: true } },
      userSettings: { enableTerminalSandbox: false },
    },
    null,
    2,
  ) + "\n",
  { mode: 0o600 },
);
chmodSync(FAKE_CONFIG_PATH, 0o600);

writeFileSync(
  FAKE_CC_STATE,
  JSON.stringify({ version: 1, apps: { agy: { mode: "direct" } } }, null, 2) + "\n",
);

// 2. Start a lightweight local mock OpenAI/Anthropic upstream so Probes, Model Discovery & Live Inspector work offline
const mockUpstream = createServer((req, res) => {
  if (req.method === "GET" && req.url?.includes("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [
          { id: "mimo-v2.6-pro", object: "model" },
          { id: "deepseek-flash", object: "model" },
          { id: "deepseek-v4-pro", object: "model" },
          { id: "MiniMax-M4", object: "model" },
          { id: "text-embedding-3-large", object: "model" },
          { id: "whisper-1", object: "model" },
          { id: "tts-1-hd", object: "model" },
          { id: "dall-e-3", object: "model" },
          { id: "omni-moderation-latest", object: "model" },
        ],
      }),
    );
    return;
  }
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const isStream = body.stream === true;
    if (req.url?.includes("/messages")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_sandbox",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Dispatch Sandbox Anthropic OK (vision + tools verified)" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 42, output_tokens: 18 },
        }),
      );
      return;
    }
    if (isStream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Analyzing multimodal input in sandbox..." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Dispatch Sandbox OpenAI Stream OK!" }, finish_reason: "stop" }], usage: { prompt_tokens: 58, completion_tokens: 24, total_tokens: 82 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              reasoning_content: "Verified 1x1 PNG image and tool schema in Dispatch sandbox.",
              content: "OK — Dispatch Sandbox Probe Passed!",
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 64, completion_tokens: 22, total_tokens: 86 },
      }),
    );
  });
});

await new Promise(resolve => mockUpstream.listen(MOCK_UPSTREAM_PORT, "127.0.0.1", resolve));

// 3. Start isolated Dispatch gateway on port 19765
const dispatch = createDispatchServer({
  port: GATEWAY_PORT,
  dataDir: DATA_DIR,
  configPath: FAKE_CONFIG_PATH,
  ccSwitchLiveStatePath: FAKE_CC_STATE,
  adminToken: ADMIN_TOKEN, sandbox: true,
  watch: true,
});

dispatch.store.setUpstreams({
  version: 1,
  upstreams: [
    {
      id: "sandbox-mimo",
      name: "MiMo Vision (Sandbox Mock)",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}/v1`,
      apiKey: "sandbox-dummy-key-mimo",
      defaultModel: "mimo-v2.6-pro",
      enabledModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
      enabled: true,
      sanitizer: {
        sanitizeSchema: true,
        extractInlineThinkTags: true,
        normalizeRoleSequence: true,
        adaptiveStreamOptions: true,
        downgradeImagesToText: false,
        salvageMalformedToolJson: true,
        preserveReasoningContent: "auto",
        maxOutputTokensCap: 16384,
      },
    },
    {
      id: "sandbox-deepseek",
      name: "DeepSeek Flash (Sandbox Mock)",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}/v1`,
      apiKey: "sandbox-dummy-key-ds",
      defaultModel: "deepseek-flash",
      enabledModels: ["deepseek-flash", "deepseek-v4-pro"],
      enabled: true,
      sanitizer: {
        sanitizeSchema: true,
        extractInlineThinkTags: true,
        normalizeRoleSequence: true,
        adaptiveStreamOptions: true,
        downgradeImagesToText: false,
        salvageMalformedToolJson: true,
        preserveReasoningContent: "auto",
        maxOutputTokensCap: 8192,
      },
    },
    {
      id: "sandbox-minimax",
      name: "MiniMax M4 Anthropic (Sandbox Mock)",
      protocol: "anthropic",
      baseUrl: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}`,
      apiKey: "sandbox-dummy-key-mm4",
      defaultModel: "MiniMax-M4",
      enabledModels: ["MiniMax-M4"],
      enabled: true,
      sanitizer: {
        sanitizeSchema: true,
        extractInlineThinkTags: true,
        normalizeRoleSequence: true,
        adaptiveStreamOptions: true,
        downgradeImagesToText: false,
        salvageMalformedToolJson: true,
        preserveReasoningContent: "auto",
        maxOutputTokensCap: 32768,
      },
    },
  ],
});

dispatch.store.setRoutes({
  version: 1,
  defaultSlotId: "mimo-v2.6-pro",
  slots: [
    {
      slotId: "mimo-v2.6-pro",
      displayName: "MiMo v2.6 Pro",
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      supportsImages: true,
      supportsThinking: true,
      effortVariants: [
        { effort: "low", label: "Low", thinkingLevel: "low" },
        { effort: "high", label: "High", thinkingLevel: "high" },
        { effort: "max", label: "Max", thinkingLevel: "xhigh" },
      ],
      targets: [
        { upstreamId: "sandbox-mimo", model: "mimo-v2.6-pro" },
        { upstreamId: "sandbox-deepseek", model: "deepseek-flash" },
      ],
    },
    {
      slotId: "deepseek-flash",
      displayName: "DeepSeek Flash · 视觉协同",
      maxTokens: 1048576,
      maxOutputTokens: 32768,
      supportsImages: true,
      supportsThinking: true,
      synergy: {
        enabled: true,
        executorTarget: { upstreamId: "sandbox-deepseek", model: "deepseek-flash" },
        visionTarget: { upstreamId: "sandbox-mimo", model: "mimo-v2.6-pro" },
      },
      targets: [
        { upstreamId: "sandbox-deepseek", model: "deepseek-flash" },
        { upstreamId: "sandbox-minimax", model: "MiniMax-M4" },
      ],
    },
    {
      slotId: "MiniMax-M4",
      displayName: "MiniMax M4",
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      supportsImages: true,
      supportsThinking: true,
      targets: [{ upstreamId: "sandbox-minimax", model: "MiniMax-M4" }],
    },
  ],
});

await dispatch.start();

// Fire one synthetic multimodal + int64 schema request so Live Inspector is immediately populated
await fetch(`http://127.0.0.1:${GATEWAY_PORT}/v1beta/models/deepseek-flash@high:streamGenerateContent?alt=sse`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-agy-bridge-token": dispatch.bridgeToken },
  body: JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: "Verify Dispatch sandbox multimodal + int64 sanitizer" },
          {
            inlineData: {
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=",
            },
          },
        ],
      },
    ],
    tools: [
      {
        functionDeclarations: [
          {
            name: "update_steps",
            parameters: {
              type: "OBJECT",
              properties: { steps: { type: "ARRAY", maxItems: "12", nullable: true } },
            },
          },
        ],
      },
    ],
    generationConfig: { maxOutputTokens: 65536 },
  }),
}).then(r => r.text());

// 4. Launch Vite UI dev server
const uiRequire = createRequire(new URL("../packages/ui/package.json", import.meta.url));
const viteBin = join(dirname(uiRequire.resolve("vite/package.json")), "bin", "vite.js");
const vite = spawn(process.execPath, [viteBin, "--port", String(UI_PORT), "--strictPort"], {
  cwd: new URL("../packages/ui/", import.meta.url),
  stdio: "inherit",
});

console.log(`\n[Dispatch Sandbox] Isolated Gateway: http://127.0.0.1:${GATEWAY_PORT}`);
console.log(`[Dispatch Sandbox] Control Deck UI:  http://127.0.0.1:${UI_PORT}/?api=http://127.0.0.1:${GATEWAY_PORT}&token=${ADMIN_TOKEN}`);
console.log(`[Dispatch Sandbox] Tray Popover UI:  http://127.0.0.1:${UI_PORT}/?mode=tray&api=http://127.0.0.1:${GATEWAY_PORT}&token=${ADMIN_TOKEN}`);
console.log(`[Dispatch Sandbox] Isolated Config:  ${FAKE_CONFIG_PATH} (real ~/.gemini untouched)\n`);

const shutdown = async () => {
  vite.kill("SIGTERM");
  await dispatch.stop();
  mockUpstream.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
