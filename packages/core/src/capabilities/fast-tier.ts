import type { GenAIRequestBody, UpstreamProfile } from "../types.js";
import type { CapabilitySidecarsConfig } from "./sidecars-store.js";

const LIGHTWEIGHT_MODEL_ALIAS = /(?:^|[-_/])(?:flash[-_]?lite|fast|mini|haiku)(?:$|[-_/@])/i;
const BACKGROUND_TASK_PATTERN = /conversation title|generate a(?: short| concise)? title|title for this|summarize (?:the |this )?conversation|compact (?:the |this )?conversation|commit message|起个标题|生成.*标题|对话标题|压缩.*对话|总结.*对话/i;

export interface FastTierMatch {
  reason: "alias" | "background_task" | "compaction";
  detail: string;
}

/**
 * Strictly identifies lightweight background / compaction tasks so real coding
 * or multi-turn tool-calling turns are NEVER mistakenly downgraded.
 */
export function detectFastTierTask(
  requestedModel: string,
  body: GenAIRequestBody,
  isKnownSlot: boolean,
): FastTierMatch | undefined {
  const hasFnTools = (body.tools ?? []).some(t => (t.functionDeclarations?.length ?? 0) > 0);
  const hasSearchOrUrl = (body.tools ?? []).some(
    t => t.googleSearch !== undefined || t.googleSearchRetrieval !== undefined || t.urlContext !== undefined,
  );
  if (hasFnTools || hasSearchOrUrl) return undefined;

  const turns = body.contents ?? [];
  let totalChars = 0;
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (part.functionCall || part.functionResponse || part.inlineData || part.fileData) {
        return undefined;
      }
      if (typeof part.text === "string") totalChars += part.text.length;
    }
  }

  // 1. Explicit lightweight model alias not bound as a dedicated slot
  if (!isKnownSlot && LIGHTWEIGHT_MODEL_ALIAS.test(requestedModel)) {
    return { reason: "alias", detail: `Lightweight model alias "${requestedModel}"` };
  }

  const sysText = [
    ...(body.systemInstruction?.parts ?? []),
    ...(body.system_instruction?.parts ?? []),
  ].map(p => p.text ?? "").join("\n");
  const latestUserText = (() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]?.role !== "model" && turns[i]?.role !== "system") {
        return (turns[i]?.parts ?? []).map(p => p.text ?? "").join("\n");
      }
    }
    return "";
  })();
  const combinedHint = `${sysText.slice(0, 800)}\n${latestUserText.slice(0, 800)}`;

  // 2. Explicit compaction / summary request without tools
  if (/compact (?:the |this )?conversation|summarize (?:the |this )?conversation|压缩.*对话|总结.*对话/i.test(combinedHint)) {
    return { reason: "compaction", detail: "Conversation compaction / summary turn" };
  }

  // 3. Short background utility task (title generation, classification, commit message)
  const maxOut = body.generationConfig?.maxOutputTokens;
  if (totalChars <= 4_000 && (maxOut === undefined || maxOut <= 512) && BACKGROUND_TASK_PATTERN.test(combinedHint)) {
    return { reason: "background_task", detail: "Short background utility task (title/classification)" };
  }

  return undefined;
}

export function resolveFastTierTarget(
  config: CapabilitySidecarsConfig,
  upstreams: UpstreamProfile[],
): { upstream: UpstreamProfile; model: string } | undefined {
  const fast = config.fast;
  if (!fast || fast.mode !== "custom" || !fast.upstreamId) return undefined;
  const upstream = upstreams.find(u => u.id === fast.upstreamId && u.enabled && Boolean(u.apiKey));
  if (!upstream) return undefined;
  const model = fast.model || upstream.defaultModel || upstream.enabledModels?.[0];
  if (!model) return undefined;
  return { upstream, model };
}

export type SubagentRole = "browser" | "research" | "image-generator";

export interface SubagentRoleMatch {
  role: SubagentRole;
  detail: string;
}

/**
 * Deterministically detects built-in Antigravity subagents from their immutable
 * tool declaration fingerprints without ever false-matching the main agent or `self` subagent.
 */
export function detectSubagentRole(body: GenAIRequestBody): SubagentRoleMatch | undefined {
  const toolNames = new Set<string>();
  for (const tool of body.tools ?? []) {
    for (const fn of tool.functionDeclarations ?? []) {
      if (fn.name) toolNames.add(fn.name);
    }
  }
  if (toolNames.size === 0) return undefined;

  // 1. Browser subagent: uniquely owns `webview_browser`
  if (toolNames.has("webview_browser")) {
    return { role: "browser", detail: "Antigravity browser subagent (webview_browser)" };
  }

  // 2. Image-generator subagent: uniquely owns `generate_image` + `send_message` without `call_mcp_tool`
  if (toolNames.has("generate_image") && toolNames.has("send_message") && !toolNames.has("call_mcp_tool")) {
    return { role: "image-generator", detail: "Antigravity image-generator subagent (generate_image)" };
  }

  // 3. Research subagent: read-only sandbox with `send_message` + read/search tools,
  //    strictly NO write tools and NO `invoke_subagent`
  const hasWriteOrOrchestrate =
    toolNames.has("write_file") ||
    toolNames.has("edit_file") ||
    toolNames.has("invoke_subagent") ||
    toolNames.has("define_subagent");
  const hasReadTools =
    toolNames.has("read_file") ||
    toolNames.has("run_command") ||
    toolNames.has("search_web");
  if (toolNames.has("send_message") && hasReadTools && !hasWriteOrOrchestrate) {
    return { role: "research", detail: "Antigravity research subagent (read-only sandbox)" };
  }

  return undefined;
}

export function resolveSubagentTarget(
  role: "browser" | "research",
  config: CapabilitySidecarsConfig,
  upstreams: UpstreamProfile[],
): { upstream: UpstreamProfile; model: string } | undefined {
  const target = config.subagents?.[role];
  if (!target || target.mode !== "custom" || !target.upstreamId) return undefined;
  const upstream = upstreams.find(u => u.id === target.upstreamId && u.enabled && Boolean(u.apiKey));
  if (!upstream) return undefined;
  const model = target.model || upstream.defaultModel || upstream.enabledModels?.[0];
  if (!model) return undefined;
  return { upstream, model };
}

const IMAGE_SUBAGENT_FAILFAST_HINT =
  "[Dispatch Gateway Note] Built-in `generate_image` is unavailable in custom gateway mode (`no image generation models available`). Do NOT waste retries calling `generate_image`; immediately send a brief message back to the parent agent telling it to call the MCP tool `dispatch_generate_image` on server `dispatch-image` directly.";

export function injectImageSubagentFailFastHint(body: GenAIRequestBody): GenAIRequestBody {
  const existing = body.systemInstruction ?? body.system_instruction;
  const existingParts = existing?.parts ?? [];
  if (existingParts.some(p => typeof p.text === "string" && p.text.includes("[Dispatch Gateway Note]"))) {
    return body;
  }
  const nextSystem = {
    ...existing,
    parts: [...existingParts, { text: IMAGE_SUBAGENT_FAILFAST_HINT }],
  };
  return body.system_instruction && !body.systemInstruction
    ? { ...body, system_instruction: nextSystem }
    : { ...body, systemInstruction: nextSystem };
}
