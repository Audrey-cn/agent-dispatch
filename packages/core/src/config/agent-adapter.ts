import type { AgentId, AgentInfo, ClaudeModelTiers } from "./agent-api.js";
export type AgentFiles = Record<string, string | undefined>;
export interface AgentModel {
  model: string;
  displayName?: string;
  maxTokens?: number;
  maxOutputTokens?: number;
}
// Display fields may still be processed by a client's configuration loader
// (e.g. OpenCode's file/environment references). IDs remain the wire values.
export function agentModelLabel({model, displayName}: AgentModel): string {
  const label = displayName?.trim();
  return label && !/[$\x00-\x1f\x7f{}]|%[A-Za-z_]\w*%|mrg_/i.test(label) ? label : model;
}
export interface AgentEdit extends AgentModel {
  tierModels?: ClaudeModelTiers;
  /** Only used to reconstruct an existing journal. Never set from a client request. */
  historical?: boolean;
  files: AgentFiles;
  action: "takeover" | "add";
  /** localhost origin with no trailing slash or /v1 */
  root: string;
  key: string;
  /** Snapshot of the models shown at confirmation. Absent for legacy single-model connections. */
  catalog?: readonly AgentModel[];
}
export function agentModels(ctx: AgentEdit): readonly AgentModel[] {
  if (ctx.catalog) {
    const seen = new Set<string>();
    if (!Array.isArray(ctx.catalog)) throw Error("invalid");
    for (const entry of ctx.catalog) {
      const id = entry?.model;
      if (typeof id !== "string" || !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_@.+:/-]{0,255}$/u.test(id) ||
          id.split("/").some(part => !part || part === "." || part === "..") ||
          /^(?:__proto__|prototype|constructor)$/i.test(id) || seen.has(id)) throw Error("invalid");
      if (entry.displayName !== undefined && (typeof entry.displayName !== "string" ||
          /[\x00-\x1f\x7f]/.test(entry.displayName))) throw Error("invalid");
      seen.add(id);
      for (const limit of [entry.maxTokens, entry.maxOutputTokens]) {
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error("invalid");
      }
    }
    if (!seen.has(ctx.model) || Object.values(ctx.tierModels ?? {}).some(id => !seen.has(id))) throw Error("invalid");
    return ctx.catalog;
  }
  const {model, maxTokens, maxOutputTokens} = ctx;
  return [{model, maxTokens, maxOutputTokens}];
}
export type AgentLaunchContext = Omit<AgentEdit, "files" | "action">;
export interface AgentLaunch {
  /** No secrets in args. Only use environment variables for the temporary client key. */
  args: string[];
  env: Record<string, string>;
}
export interface AgentAdapter {
  id: Exclude<AgentId,"antigravity">;
  name: string;
  kind: AgentInfo["kind"];
  /** Paths relative to user home with / separators. Only these files may be returned by edit. */
  files: string[];
  /** Optional extra home-relative installation detection markers (only checked for existence). */
  markers?: string[];
  /** When a client is already writing these files, leave its transaction alone. */
  locks?: string[];
  /** Simple executable basename for detection and optional temporary launch. */
  command?: string;
  hint?: AgentInfo["hint"];
  restart?: boolean;
  canAdd?: boolean;
  addOnly?: boolean;
  /** No edit = assisted. Throw for unsafe input. Omit unchanged files. */
  edit?(ctx: AgentEdit): Record<string,string>;
  /** Temporary environment-only launch. Never edits client configuration. */
  launch?(ctx: AgentLaunchContext): AgentLaunch;
}
