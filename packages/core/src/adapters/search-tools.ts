import type { GenAIRequestBody, GenAITool, UpstreamProtocol } from "../types.js";

// Preserve native options only for a like-for-like round trip. Keeping them out
// of the GenAI JSON avoids leaking a client's tool schema into another API.
type Source = {
  protocol: UpstreamProtocol;
  tool: Record<string, unknown>;
  forced: boolean;
  inactive: boolean;
  mixed: boolean;
};
const originals = new WeakMap<GenAITool, Source>();

export function searchTool(protocol: UpstreamProtocol, tool: Record<string, unknown>, choice?: unknown, declarations?: unknown) {
  const normalized: GenAITool = { googleSearch: {} };
  const selection = choice && typeof choice === "object" ? choice as Record<string, unknown> : {};
  const forced = protocol === "anthropic"
    ? selection.type === "tool" && !!tool.name && selection.name === tool.name
    : protocol === "openai-responses" && selection.type === tool.type;
  const selected = selection.type ?? choice;
  const inactive = !forced && !!choice && selected !== "auto" && selected !== "any" && selected !== "required";
  // Unknown hosted tools can disappear during conversion. Count declarations
  // at the entry point, before filtering for the common protocol.
  const mixed = selected === "auto" || (Array.isArray(declarations) && declarations.length > (protocol === "openai" ? 0 : 1));
  originals.set(normalized, { protocol, tool, forced, inactive, mixed });
  return normalized;
}

export function originalSearch(body: GenAIRequestBody, protocol: UpstreamProtocol) {
  for (const tool of body.tools ?? []) {
    const source = originals.get(tool);
    if (source?.protocol === protocol) return source;
  }
}

export function searchIntent(body: GenAIRequestBody): "disabled" | "available" | "requested" {
  const cfg = body.toolConfig?.functionCallingConfig;
  const mode = cfg?.mode?.toUpperCase();
  const tools = body.tools ?? [];
  const invalid = tools.some(t => [t.googleSearch,t.googleSearchRetrieval].some(value =>
    value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))));
  if (invalid || mode === "NONE" || tools.some(t => originals.get(t)?.inactive)) return "disabled";
  const forced = tools.some(t => originals.get(t)?.forced);
  if (cfg?.allowedFunctionNames?.length && !forced) return "disabled";
  if (forced) return "requested";
  // Many clients attach a standing toolkit (including search) to every
  // message. A declaration alone is not consent to reroute a whole turn.
  const mixed = tools.some(t => originals.get(t)?.mixed ||
    Object.keys(t).some(k => k !== "googleSearch" && k !== "googleSearchRetrieval"));
  return mixed || (mode && mode !== "ANY") ? "available" : "requested";
}

// Restrictions such as domain filters, offline-only access and max_uses must
// never turn into an unrestricted query when a tool crosses protocols.
export function preservesSearchOptions(body: GenAIRequestBody, target: UpstreamProtocol | "external") {
  return (body.tools ?? []).every(t => {
    const source = originals.get(t);
    if (source) {
      if (source.protocol === target) return true;
      return Object.keys(source.tool).every(k =>
        (k === "type" && source.protocol !== "openai") ||
        (k === "name" && source.protocol === "anthropic" && source.tool.name === "web_search"));
    }
    return target === "google-native" ||
      (!t.googleSearchRetrieval && !Object.keys(t.googleSearch ?? {}).length);
  });
}
