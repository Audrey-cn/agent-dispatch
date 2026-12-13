import type { StatsPeriod } from "../inspector/usage-stats.js";

/** Desktop contract. No API key, endpoint, database path or command comes from the webview. */
export interface DispatchRoute {
  id: string;
  slot: string;
  displayName?: string;
  provider: string;
  model: string;
  /** Runtime-only provider group. Never a reusable authorization or an account balance. */
  poolId?: string;
  inputPrice?: number;
  outputPrice?: number;
  blocked?: "budget" | "exhausted" | "unavailable";
}
export interface DispatchQuality {
  routeId: string;
  executor: "api" | "claude";
  kind: "prompt" | "summarize" | "review";
  accepted: number;
  rejected: number;
  failed: number;
  review: number;
  uncertain: number;
}
export type DispatchKind = "count" | "json" | "summarize" | "prompt" | "review";
export type DispatchFilter = "all" | "active" | "review" | "accepted" | "problems";
export interface DispatchTask {
  id: string;
  kind: DispatchKind;
  state: string;
  createdAt: number; // Unix milliseconds
  executor?: "claude";
  slot?: string;
  provider?: string;
  // The task list carries no input or output. Review the exact artifact shown in detail.
  input?: string;
  artifact?: string;
  artifactSha256?: string;
  events?: { at: number; state: string }[];
  model?: string;
  reason?: string;
  inputTokens?: number;
  outputTokens?: number;
}
export type DispatchStats = Record<
  "total" | "count" | "json" | "summarize" | "prompt" | "reviewText" | "accepted" | "review" | "pending" | "running" | "uncertain" | "other", number
>;
export type HeadlessControl = "enabled" | "api" | "agents";
export type HeadlessAccess = { version: 1; configured: boolean } & Record<HeadlessControl, boolean>;
export interface DispatchChallenge { code: string; expiresAt: number; project?: string }
export interface DispatchVerification {
  pending?: DispatchChallenge;
  /** Transport is observed. A nonempty client label is self-reported, never an authorization. */
  last?: { source: "cli" | "mcp"; agent: string; verifiedAt: number; stale: boolean; project?: string };
}
/** Read-only setup snippets from the installed desktop, never a shell execution API. */
export interface DispatchSetup {
  terminal: "shell" | "powershell";
  temporary: boolean;
  mcp?: { claude: string; codex: string; json: string };
  cli?: string;
  /** Pinned executable for agents that can run commands but cannot register tools. */
  call?: string;
  wizard?: string;
  project?: { name: string; pin: string; capabilities: string[]; external: string[] };
  personal?: boolean;
  attemptLimit?: number;
  preferredHost?: "claude" | "codex";
  reuse?: {provider:string; model:string; slot:string} | "changed";
}
export interface PersonalSetup {
  routeId: string;
  capabilities: ("summarize" | "review" | "extract")[];
  limit: number;
}
export type RegistrationState = "missing" | "absent" | "connected" | "conflict" | "failed" | "canceled";
export interface DispatchAPI {
  createPersonal?(input: PersonalSetup): Promise<DispatchSetup | null>;
  registration?(host: "claude" | "codex", action: "status" | "add" | "remove", pin?: string): Promise<RegistrationState>;
  connectionSetup?(): Promise<DispatchSetup>;
  projectSetup?(choice: "personal" | "choose"): Promise<DispatchSetup | null>;
  beginVerification?(project?: string): Promise<DispatchChallenge>;
  verification?(): Promise<DispatchVerification>;
  cancelVerification?(code: string): Promise<void>;
  headlessAccess?(): Promise<HeadlessAccess>;
  setHeadlessAccess?(key: HeadlessControl, value: boolean, expected: HeadlessAccess): Promise<HeadlessAccess>;
  demo?(scenario: 'ok'|'recover'|'exhausted'): Promise<{outcome:'accepted'|'failed'; attempts:string[]}>;
  overview(): Promise<{today: DispatchStats; waiting: number; tasks: DispatchTask[]; routeCount: number}>;
  quality(period: StatsPeriod): Promise<DispatchQuality[]>;
  stats(period: StatsPeriod): Promise<DispatchStats>;
  status(): Promise<{available: boolean; incompatible?: boolean; claudeAvailable?: boolean; dispatchAPI?: boolean; dispatchClaude?: boolean; version?: string; routes: DispatchRoute[]}>;
  list(): Promise<DispatchTask[]>;
  get(id: string): Promise<DispatchTask>;
  run(input: { kind: DispatchKind; text: string; requestId: string; executor?: "claude"; routeId?: string }): Promise<DispatchTask>;
  review(id: string, accept: boolean, artifactSha256: string): Promise<DispatchTask>;
  /** An explicit ID resolves its page in one snapshot. Null offset means no matching row. */
  page(filter: DispatchFilter, offset: number, id?: string): Promise<{items: DispatchTask[]; total: number; offset?: number | null}>;
  cancel(id: string): Promise<DispatchTask>;
  onChange(listener: () => void): () => void;
}
