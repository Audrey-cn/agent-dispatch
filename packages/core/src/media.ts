import type { GenAIContent, GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProtocol } from "./types.js";

// Walk only protocol-defined attachment positions. Tool JSON is opaque data.
export function imagePart(part: GenAIPart): GenAIPart | undefined {
  if (part.inlineData?.mimeType?.toLowerCase().startsWith("image/")) return { inlineData: part.inlineData };
  if (part.fileData?.mimeType?.toLowerCase().startsWith("image/")) return { fileData: part.fileData };
  return undefined;
}

export function turnImages(turn?: { parts?: GenAIPart[] }): GenAIPart[] {
  const images: GenAIPart[] = [];
  function visit(part: GenAIPart): void {
    const image = imagePart(part);
    if (image) images.push(image);
    part.functionResponse?.parts?.forEach(visit);
  }
  turn?.parts?.forEach(visit);
  return images;
}

export function requestImages(body: GenAIRequestBody): GenAIPart[] {
  return [...turnImages(body.systemInstruction ?? body.system_instruction), ...(body.contents ?? []).flatMap(turnImages)];
}

// A client can emit parallel tool results and its question as adjacent inputs.
// Never extend this group across an assistant answer or an earlier user prompt.
export function imageTurnStart(turns: GenAIContent[], end = turns.length): number {
  let start = Math.max(0, end - 1);
  const last = turns[start];
  const input = (t: GenAIContent) => !t.role || t.role === "user" || t.role === "function" || t.role === "tool";
  if (!last || !input(last)) return start;
  const trailingQuestion = last.parts.some(p => p.text) && !turnImages(last).length;
  while (start > 0) {
    const prev = turns[start - 1]!;
    if (!input(prev)) break;
    if (prev.parts.some(p => p.functionResponse)) {
      --start;
      continue;
    }
    if (trailingQuestion && prev.parts.length && prev.parts.every(p => imagePart(p) && !p.text)) {
      --start;
      continue;
    }
    break;
  }
  return start;
}

// Input-only media must not be replayed as assistant output. Emit the labeled
// input after all calls in this turn so adapters can order pending results first.
export function replayAssistantMedia(turns: GenAIContent[], audits: SanitizerAuditEvent[]): GenAIContent[] {
  let count = 0;
  const replay = turns.flatMap(turn => {
    if (turn.role !== "model" || !turn.parts.some(p => p.inlineData || p.fileData)) return [turn];
    const parts: GenAIPart[] = [];
    const media: GenAIPart[] = [];
    for (const part of turn.parts) {
      if (!part.inlineData && !part.fileData) {
        parts.push(part);
        continue;
      }
      const { inlineData, fileData, ...rest } = part;
      if (rest.text !== undefined || rest.functionCall || rest.functionResponse) parts.push(rest);
      if (inlineData) media.push({ inlineData });
      if (fileData) media.push({ fileData });
    }
    count += media.length;
    return [
      ...(parts.length ? [{ ...turn, parts }] : []),
      { role: "user", parts: [{ text: "[Dispatch: Attachment from an earlier assistant message]" }, ...media] },
    ];
  });
  if (count) audits.push({ rule: "role_normalized", detail: "Replayed historical assistant attachments as labeled input", count });
  return replay;
}

function displayName(part: GenAIPart): string | undefined {
  return part.inlineData?.displayName ?? part.fileData?.displayName;
}

// Google media references have exactly one key. Keep unrelated JSON references,
// including those on other calls, opaque and leave the original history untouched.
function replaceReferences(value: unknown, detached: Map<string, string>): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(child => replaceReferences(child, detached));
  const fields = Object.entries(value);
  if (fields.length === 1 && fields[0]![0] === "$ref" && typeof fields[0]![1] === "string") {
    return detached.get(fields[0]![1]) ?? value;
  }
  return Object.fromEntries(fields.map(([k, v]) => [k, replaceReferences(v, detached)]));
}

export function mapImages(turn: GenAIContent, replace: (image: GenAIPart) => GenAIPart): GenAIContent {
  function map(part: GenAIPart): GenAIPart {
    if (imagePart(part)) {
      const result = replace(part);
      return result !== part && part.text ? { ...result, text: part.text + "\n" + result.text } : result;
    }
    const result = part.functionResponse;
    if (!result?.parts?.length) return part;
    const detached = new Map<string, string>();
    const parts = result.parts.map(attachment => {
      const mapped = map(attachment);
      const name = displayName(attachment);
      if (name && imagePart(attachment) && !imagePart(mapped)) {
        detached.set(name, mapped.text ?? "[Image omitted]");
      }
      return mapped;
    });
    if (detached.size) for (const item of parts) detached.delete(displayName(item) ?? "");
    const response = detached.size ? replaceReferences(result.response, detached) : result.response;
    return { ...part, functionResponse: { ...result, response, parts } };
  }
  return { ...turn, parts: turn.parts.map(map) };
}

/** Count media in the final POST, including provider-native nested tool outputs. */
export function wireImageCount(protocol: UpstreamProtocol, body: unknown): number {
  if (protocol === "google-native") return requestImages(body as GenAIRequestBody).length;
  type Block = { type?: string; content?: unknown; output?: unknown };
  const { messages, input } = body as { messages?: Block[]; input?: Block[] };
  function count(parts: unknown): number {
    if (!Array.isArray(parts)) return 0;
    let total = 0;
    for (const part of parts as Block[]) {
      if (part.type === "image_url" || part.type === "image" || part.type === "input_image") total++;
      if (part.type === "tool_result") total += count(part.content);
    }
    return total;
  }
  return (messages ?? input ?? []).reduce((sum, item) =>
    sum + count(item.type === "function_call_output" ? item.output : item.content), 0);
}
