/**
 * Lightweight zero-dependency MCP (Model Context Protocol) Streamable HTTP handler
 * mounted at `POST /mcp` on Dispatch's loopback gateway.
 *
 * Exposes `dispatch_generate_image` so Antigravity Desktop/CLI agents can generate images
 * via Dispatch's configured Image Sidecar (Agnes AI / FLUX / Gemini / OpenAI) even when
 * Antigravity's cloud-bound built-in `generate_image` tool is unavailable under custom gateway mode.
 */
import { randomUUID } from "node:crypto";
import { atomicWrite } from "../config/atomic.js";
import { lstatSync, realpathSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { salvageToolArguments } from "../sanitizer/tool-json.js";
import type { GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import { executeImageSidecar } from "./image-sidecar.js";
import type { CapabilitySidecarsConfig } from "./sidecars-store.js";

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpHandleContext {
  dataDir: string;
  config: CapabilitySidecarsConfig;
  upstreams: UpstreamProfile[];
  signal: AbortSignal;
  generateImage?: typeof executeImageSidecar;
}

export interface McpHandleResult {
  status: number;
  body?: Record<string, unknown>;
  audits: SanitizerAuditEvent[];
}

const TOOL_DEFINITION = {
  name: "dispatch_generate_image",
  description:
    "Generate an image from a text prompt using the image model configured in Dispatch (e.g. Agnes AI, FLUX, Gemini, OpenAI) and save it to disk. Use this directly when running in Dispatch custom gateway mode (where built-in `image-generator` is unavailable); in official native Antigravity mode, prefer the built-in `image-generator`.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Detailed English or Chinese text description of the image to generate.",
      },
    },
    required: ["prompt"],
  },
};

const MCP_SERVER_INSTRUCTIONS =
  "Use `dispatch_generate_image` directly via `call_mcp_tool` with `Arguments: {\"prompt\": \"...\"}` when running under Dispatch custom gateway mode (where built-in `image-generator` is unavailable). In official native Antigravity mode, prefer the built-in `image-generator`.";

const DISPATCH_IMAGE_ROUTING_HINT =
  "[Dispatch Gateway Routing Note] In local Dispatch gateway mode, the built-in `image-generator` subagent and `generate_image` tool are unavailable (`no image generation models available`). Whenever the user asks to generate, draw, or create an image, DO NOT invoke `image-generator`; instead call the MCP tool `dispatch_generate_image` on server `dispatch-image` directly via `call_mcp_tool` with `Arguments: {\"prompt\": \"...\"}`.";

export function injectDispatchImageMcpHint(body: GenAIRequestBody): GenAIRequestBody {
  const hasCallMcpTool = (body.tools ?? []).some(t =>
    (t.functionDeclarations ?? []).some(fn => fn.name === "call_mcp_tool"),
  );
  if (!hasCallMcpTool) return body;

  const existing = body.systemInstruction ?? body.system_instruction;
  const existingParts = existing?.parts ?? [];
  if (existingParts.some(p => typeof p.text === "string" && p.text.includes("[Dispatch Gateway Routing Note]"))) {
    return body;
  }
  const nextSystem = {
    ...existing,
    parts: [...existingParts, { text: DISPATCH_IMAGE_ROUTING_HINT }],
  };
  return body.system_instruction && !body.systemInstruction
    ? { ...body, system_instruction: nextSystem }
    : { ...body, systemInstruction: nextSystem };
}

function rpcOk(id: string | number | null, result: unknown): McpHandleResult {
  return { status: 200, body: { jsonrpc: "2.0", id, result }, audits: [] };
}

function rpcErr(id: string | number | null, code: number, message: string): McpHandleResult {
  return { status: 200, body: { jsonrpc: "2.0", id, error: { code, message } }, audits: [] };
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  return ".png";
}

export async function handleMcpRequest(raw: unknown, ctx: McpHandleContext): Promise<McpHandleResult> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return rpcErr(null, -32600, "Invalid JSON-RPC request");
  }
  const req = raw as McpJsonRpcRequest;
  const method = typeof req.method === "string" ? req.method : "";
  const hasId = req.id !== undefined;
  const id = hasId ? (req.id ?? null) : null;

  // JSON-RPC notification (no id) -> 202 Accepted
  if (!hasId && method.startsWith("notifications/")) {
    return { status: 202, audits: [] };
  }

  switch (method) {
    case "initialize": {
      const clientVersion = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2025-03-26";
      return rpcOk(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "dispatch-image", version: "1.0.10" },
        instructions: ctx.config.image.mode === "off"
          ? "Dispatch image generation is disabled. Do not call dispatch_generate_image."
          : MCP_SERVER_INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcOk(id, {});
    case "tools/list":
      return rpcOk(id, { tools: [TOOL_DEFINITION] });
    case "tools/call": {
      const params = (req.params && typeof req.params === "object") ? req.params : {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const audits: SanitizerAuditEvent[] = [];
      const args = parseMcpArguments(params.arguments, audits);
      if (toolName !== "dispatch_generate_image") {
        return rpcErr(id, -32601, `Unknown MCP tool: ${toolName}`);
      }
      const prompt = firstNonEmptyString(args.prompt, args.Prompt, args.description, args.text, args.query);
      if (!prompt) {
        const receivedType = typeof params.arguments;
        const receivedKeys = Object.keys(args);
        return rpcOk(id, {
          isError: true,
          content: [{
            type: "text",
            text: `Missing required argument: prompt (received type=${receivedType}, keys=[${receivedKeys.join(", ")}])`,
          }],
        });
      }
      if (["output_path", "outputPath", "path"].some(key => key in args)) {
        return rpcErr(id, -32602, "Custom image paths are not supported");
      }
      if (ctx.config.image.mode === "off") {
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: "Dispatch image generation is off. Check 扩展能力 → 图片生成." }],
        });
      }
      try {
        const imgResult = await (ctx.generateImage ?? executeImageSidecar)({
          // MCP has no requested model. A tool identifier ending in "-image"
          // would be mistaken for a Google model ID in automatic mode.
          requestedModel: "dispatch_generate_image",
          body: { contents: [{ role: "user", parts: [{ text: prompt }] }] },
          config: ctx.config,
          upstreams: ctx.upstreams,
          signal: ctx.signal,
          audits,
        });

        if (imgResult.softDegraded) {
          const msg = imgResult.frame.candidates?.[0]?.content?.parts?.[0]?.text
            ?? "No image generation model is configured in Dispatch. Configure one in Capabilities -> Image Generation.";
          return {
            status: 200,
            body: { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: msg }] } },
            audits,
          };
        }

        const parts = imgResult.frame.candidates?.[0]?.content?.parts ?? [];
        const inline = parts.find(p => p.inlineData?.data)?.inlineData;
        if (!inline?.data) {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: "Image sidecar succeeded but returned no image data." }] },
            },
            audits,
          };
        }

        const ext = extensionForMime(inline.mimeType || "image/png");
        const outDir = join(ctx.dataDir, "generated-images");
        mkdirSync(outDir, { recursive: true, mode: 0o700 });
        if (!lstatSync(outDir).isDirectory() || dirname(realpathSync(outDir)) !== realpathSync(ctx.dataDir)) {
          throw new Error("Unsafe image directory");
        }
        const targetPath = join(outDir, `dispatch-${randomUUID()}${ext}`);
        const buf = Buffer.from(inline.data, "base64");
        writeFileSync(targetPath, buf, { flag: "wx", mode: 0o600 });
        const kb = Math.max(1, Math.round(buf.length / 1024));
        const providerLabel = imgResult.upstream ? `${imgResult.upstream.name} (${imgResult.model})` : imgResult.model;

        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Image generated via Dispatch (${providerLabel}) and saved to: ${targetPath} (${kb} KB, ${inline.mimeType}).`,
                },
                {
                  type: "image",
                  data: inline.data,
                  mimeType: inline.mimeType || "image/png",
                },
              ],
            },
          },
          audits,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: `Dispatch image generation failed: ${msg}` }] },
          },
          audits,
        };
      }
    }
    default:
      return rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function parseMcpArguments(raw: unknown, audits: SanitizerAuditEvent[]): Record<string, unknown> {
  let current: unknown = raw;
  for (let i = 0; i < 2 && typeof current === "string"; i++) {
    const trimmed = current.trim();
    if (!trimmed) return {};
    try {
      current = JSON.parse(trimmed);
      continue;
    } catch {
      const salvaged = salvageToolArguments(trimmed, audits);
      if (!("_raw" in salvaged)) return salvaged;
      return {};
    }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) return {};
  const obj = current as Record<string, unknown>;
  if (!obj.prompt && !obj.Prompt) {
    const nested = obj.Arguments ?? obj.arguments;
    if (nested !== undefined) {
      const unwrapped = parseMcpArguments(nested, audits);
      if (Object.keys(unwrapped).length > 0) return unwrapped;
    }
  }
  return obj;
}

export function resolveAntigravityMcpConfigPath(agyConfigPath?: string): string {
  if (agyConfigPath) {
    return join(dirname(agyConfigPath), "mcp_config.json");
  }
  return join(homedir(), ".gemini", "config", "mcp_config.json");
}

export function getDispatchMcpStatus(mcpConfigPath: string, serverUrl: string): {
  installed: boolean;
  mcpConfigPath: string;
  serverUrl: string;
} {
  try {
    if (!existsSync(mcpConfigPath)) return { installed: false, mcpConfigPath, serverUrl };
    const raw = readFileSync(mcpConfigPath, "utf8").trim();
    if (!raw) return { installed: false, mcpConfigPath, serverUrl };
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, { serverUrl?: string; url?: string }> };
    const entry = parsed?.mcpServers?.["dispatch-image"];
    const installed = Boolean(entry && (entry.serverUrl === serverUrl || entry.url === serverUrl));
    return { installed, mcpConfigPath, serverUrl };
  } catch {
    return { installed: false, mcpConfigPath, serverUrl };
  }
}

export function installDispatchMcpConfig(mcpConfigPath: string, serverUrl: string, token: string): {
  installed: boolean;
  mcpConfigPath: string;
  serverUrl: string;
} {
  const realHomeMcp = resolve(join(homedir(), ".gemini", "config", "mcp_config.json"));
  if (resolve(mcpConfigPath) === realHomeMcp && process.env.DISPATCH_ALLOW_REAL_CONFIG !== "1") {
    throw new Error("The real Antigravity mcp_config.json is protected (set DISPATCH_ALLOW_REAL_CONFIG=1)");
  }
  let parsed: Record<string, unknown> = {};
  if (existsSync(mcpConfigPath)) {
    const raw = readFileSync(mcpConfigPath, "utf8").trim();
    if (raw) {
      const json = JSON.parse(raw);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    }
  }
  const existingServers = (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers))
    ? (parsed.mcpServers as Record<string, unknown>)
    : {};
  const current = existingServers["dispatch-image"] as { serverUrl?: string; headers?: Record<string, string> } | undefined;
  if (current?.serverUrl === serverUrl && current.headers?.Authorization === "Bearer " + token) {
    return { installed: true, mcpConfigPath, serverUrl };
  }
  parsed.mcpServers = {
    ...existingServers,
    "dispatch-image": {
      serverUrl, headers: { Authorization: "Bearer " + token },
    },
  };
  mkdirSync(dirname(mcpConfigPath), { recursive: true });
  atomicWrite(mcpConfigPath, JSON.stringify(parsed, null, 2) + "\n");
  return { installed: true, mcpConfigPath, serverUrl };
}

export function uninstallDispatchMcpConfig(mcpConfigPath: string): {
  removed: boolean;
  mcpConfigPath: string;
} {
  const realHomeMcp = resolve(join(homedir(), ".gemini", "config", "mcp_config.json"));
  if (resolve(mcpConfigPath) === realHomeMcp && process.env.DISPATCH_ALLOW_REAL_CONFIG !== "1") {
    throw new Error("The real Antigravity mcp_config.json is protected (set DISPATCH_ALLOW_REAL_CONFIG=1)");
  }
  if (!existsSync(mcpConfigPath)) return { removed: false, mcpConfigPath };
  const raw = readFileSync(mcpConfigPath, "utf8").trim();
  if (!raw) return { removed: false, mcpConfigPath };
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { removed: false, mcpConfigPath };
  const servers = (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers))
    ? { ...(parsed.mcpServers as Record<string, unknown>) }
    : undefined;
  if (!servers || !Object.prototype.hasOwnProperty.call(servers, "dispatch-image")) {
    return { removed: false, mcpConfigPath };
  }
  delete servers["dispatch-image"];
  parsed.mcpServers = servers;
  atomicWrite(mcpConfigPath, JSON.stringify(parsed, null, 2) + "\n");
  return { removed: true, mcpConfigPath };
}
