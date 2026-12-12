import type { StatsPeriod } from "../inspector/usage-stats.js";

/** Desktop contract. No API key, endpoint, database path or command comes from the webview. */
export interface DispatchRoute {
  id: string;
  slot: string;
  provider: string;
  model: string;
}
export type DispatchKind = "count" | "json" | "summarize" | "prompt" | "review";
export type DispatchFilter = "all" | "active" | "review" | "accepted" | "problems";
export interface DispatchTask {
  id: string;
  kind: DispatchKind;
  state: string;
  createdAt: number; // Unix milliseconds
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
export interface DispatchAPI {
  overview(): Promise<{today: DispatchStats; waiting: number; tasks: DispatchTask[]; routeCount: number}>;
  stats(period: StatsPeriod): Promise<DispatchStats>;
  status(): Promise<{available: boolean; version?: string; routes: DispatchRoute[]}>;
  list(): Promise<DispatchTask[]>;
  get(id: string): Promise<DispatchTask>;
  run(input: { kind: DispatchKind; text: string; requestId: string; routeId?: string }): Promise<DispatchTask>;
  review(id: string, accept: boolean, artifactSha256: string): Promise<DispatchTask>;
  page(filter: DispatchFilter, offset: number): Promise<{items: DispatchTask[]; total: number}>;
  cancel(id: string): Promise<DispatchTask>;
  onChange(listener: () => void): () => void;
}
