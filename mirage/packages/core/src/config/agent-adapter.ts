import type { AgentId, AgentInfo } from "./agent-api.js";
export type AgentFiles = Record<string, string | undefined>;
export interface AgentEdit {
  files: AgentFiles;
  action: "takeover" | "add";
  /** localhost origin with no trailing slash or /v1 */
  root: string;
  key: string;
  model: string;
  maxTokens?: number;
  maxOutputTokens?: number;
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
  /** Simple executable basename for detection. */
  command?: string;
  hint?: AgentInfo["hint"];
  restart?: boolean;
  canAdd?: boolean;
  addOnly?: boolean;
  /** No edit = assisted. Throw for unsafe input. Omit unchanged files. */
  edit?(ctx: AgentEdit): Record<string,string>;
}
