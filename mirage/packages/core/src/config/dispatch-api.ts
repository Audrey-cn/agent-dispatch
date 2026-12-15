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
export interface DispatchRecovery {
  category: string;
  action: string;
  hint: string;
}
export interface DispatchTask {
  id: string;
  kind: string;
  state: string;
  createdAt: number; // Unix milliseconds
  executor?: "claude" | "codex" | "cli";
  slot?: string;
  provider?: string;
  route?: string;
  pool?: string;
  elapsedMs?: number;
  // The task list carries no input or output. Review the exact artifact shown in detail.
  input?: string;
  artifact?: string;
  artifactSha256?: string;
  events?: { at: number; state: string }[];
  model?: string;
  reason?: string;
  inputTokens?: number;
  outputTokens?: number;
  recovery?: DispatchRecovery;
}
export type SpecialtyRoleId = "docs" | "frontend" | "code" | "review" | "vision";
/** "api:<upstreamId>::<model>" or "cli:claude" | "cli:codex". */
export type PoolResourceRef = string;
export interface RoleAssignmentRule {
  mode: "auto" | "manual";
  primary?: PoolResourceRef;
  backup?: PoolResourceRef;
}
export interface ResolvedRoleAssignment {
  role: SpecialtyRoleId;
  mode: "auto" | "manual";
  candidates: PoolResourceRef[];
  source: "auto" | "manual" | "none";
}
export interface PoolModelOption {
  id: string;
  upstreamId: string;
  provider: string;
  protocol: string;
  model: string;
  supportsImages?: boolean;
  blocked?: "budget" | "exhausted" | "unavailable";
}
export interface PoolAgentOption {
  id: "claude" | "codex";
  name: string;
  installed: boolean;
  customPath?: string;
  note?: string;
}
export interface DispatchPoolConfig {
  enabledModels: Array<{ upstreamId: string; model: string }>;
  enabledAgents: Array<"claude" | "codex">;
  capabilities: string[];
  limit: number;
  adaptive: boolean;
  customAgentPaths?: Partial<Record<"claude" | "codex", string>>;
  roleAssignments?: Partial<Record<SpecialtyRoleId, RoleAssignmentRule>>;
}
export interface DispatchPoolState {
  catalog: PoolModelOption[];
  agents: PoolAgentOption[];
  config: DispatchPoolConfig;
  resolvedRoles?: ResolvedRoleAssignment[];
  cliPath?: string;
  projectDir?: string;
  synced: boolean;
  effectiveLimit?: number;
  pin?: string;
  routeCount: number;
  error?: string;
}
export interface DispatchPoolReport {
  hasQueue: boolean;
  days: number;
  savings: {
    tasks: number;
    firstPass: number;
    verified: number;
    manualApproved: number;
    failed: number;
    cancelled: number;
    unsettled: number;
    jsonRepairs: number;
    reworkRecovered: number;
    rateLimited: number;
    totalTokens: number | null;
    knownTokens?: number | null;
    meteredAttempts?: number;
    externalAttempts?: number;
    attempts: number;
  };
  profiles: Array<{
    capability: string;
    route: string;
    pool: string | null;
    kind: string;
    attempts: number;
    accepted: number;
    failed: number;
    review: number;
    uncertain: number;
    firstPassRate: number | null;
    medianMs: number | null;
    totalTokens: number | null;
    knownTokens?: number | null;
    meteredAttempts?: number;
    externalAttempts?: number;
    priorityDelta: number;
    adviceCode: string;
    explanation: string;
    diagnostics: Array<{ code: string; count: number; action: string }>;
  }>;
  errors: Array<{
    id: string;
    kind: string;
    state: string;
    route?: string | null;
    model?: string | null;
    reason: string;
    category: string;
    action: string;
    hint: string;
    createdAt: number;
  }>;
  remedies: {
    active: Array<Record<string, unknown>>;
    rules: Array<{ code: string; kind: string; seconds_from_failure: number; recovery: string }>;
  };
}
export interface ConnectPromptReceipt {
  code: string;
  expiresAt: number;
  cliPath: string;
  prompt: string;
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
  poolState?(): Promise<DispatchPoolState>;
  syncPool?(): Promise<DispatchPoolState>;
  savePool?(config: DispatchPoolConfig): Promise<DispatchPoolState>;
  savePoolLimit?(limit: number): Promise<DispatchPoolState>;
  pickAgentBinary?(agent: "claude" | "codex"): Promise<DispatchPoolState | null>;
  poolReport?(days: number): Promise<DispatchPoolReport>;
  poolPage?(filter: DispatchFilter, offset: number, id?: string): Promise<{items: DispatchTask[]; total: number; offset?: number | null}>;
  poolGet?(id: string): Promise<DispatchTask>;
  poolReview?(id: string, accept: boolean, artifactSha256: string): Promise<DispatchTask>;
  poolCancel?(id: string): Promise<DispatchTask>;
  connectPrompt?(lang: "zh" | "en"): Promise<ConnectPromptReceipt>;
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
