/** No credential, raw configuration or executable path ever crosses the desktop bridge. */
export const agentIds = [
  "antigravity", "claude", "codex", "gemini", "opencode", "pi", "hermes", "grokbuild", "claude-desktop",
  "openclaw", "mcode", "kimi", "dsh", "omp", "copilot", "copilot-vscode", "workbuddy",
  "codebuddy", "zcode", "qoder", "qoder-cn", "qoder-desktop", "qoder-desktop-cn", "workbuddy-global",
] as const;
export type AgentId = typeof agentIds[number];
export type AgentAction = "takeover" | "add" | "restore" | "launch" | "forget";
export type AgentIssue = "conflict" | "unsupported" | "unsafe" | "changed" | "invalid" | "missing" | "permission" | "revoked" | "failed" | "interrupted" | "busy" | "expired" | "unavailable";
export type ClaudeModelTiers = Partial<Record<"opus" | "sonnet" | "haiku" | "fable", string>>;
export interface AgentInfo {
  id: AgentId;
  name: string;
  kind: "desktop" | "cli" | "shared";
  detected: boolean;
  defaultCapable?: boolean;
  /** A normal restore will undo the switch, keeping the previously added provider. */
  restoreToAdded?: boolean;
  preserveEdits?: boolean;
  state: "off" | "added" | "managed" | "conflict" | "assisted";
  actions: AgentAction[];
  issue?: AgentIssue;
  model?: string;
  tierModels?: ClaudeModelTiers;
  /** The credential follows the live catalog. Absent on unmanaged clients. */
  allSlots?: boolean;
  /** A static client may need a fresh export. Live API discovery has already changed. */
  catalogChanged?: boolean;
  verified?: boolean;
  keyId?: string;
  restart?: boolean;
  // Only static home-relative labels and bilingual hints, never file contents.
  files: string[];
  hint?: { zh: string; en: string };
}
export interface AgentRequest {
  ids: AgentId[];
  action: AgentAction;
  model?: string;
  tierModels?: ClaudeModelTiers;
  /** Explicit opt-in for a single upgraded client, bypassing its previous add-only stage. */
  fullRestore?: boolean;
}
export interface AgentResult {
  id: AgentId;
  ok: boolean;
  issue?: AgentIssue;
  files: string[];
  restoreToAdded?: boolean;
  preserveEdits?: boolean;
}
export interface AgentPlan {
  id: string;
  request: AgentRequest;
  items: AgentResult[];
}
export interface AgentAPI {
  readonly sandbox: boolean;
  list(): Promise<AgentInfo[]>;
  sync?(id: AgentId): Promise<AgentResult[]>;
  revealBackup?(id: AgentId): Promise<boolean>;
  preview(request: AgentRequest): Promise<AgentPlan>;
  apply(id: string): Promise<AgentResult[]>;
}
/** Main-process only. The renderer never receives these fields or the temporary key. */
export interface AgentLaunchRequest {
  command: string;
  args: string[];
  env: Record<string, string>;
}
export interface AgentLaunchHandle {
  exited: Promise<void>;
}
