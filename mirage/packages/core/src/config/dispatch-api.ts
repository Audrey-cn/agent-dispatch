import type { StatsPeriod } from "../inspector/usage-stats.js";

/** Desktop contract. No API key, endpoint, database path or command comes from the webview. */
export interface DispatchRoute {
  id: string;
  slot: string;
  provider: string;
  model: string;
}
export type DispatchKind = "count" | "json" | "summarize";
export interface DispatchTask {
  id: string;
  kind: DispatchKind;
  state: string;
  createdAt: number; // Unix milliseconds
  artifact?: string;
  model?: string;
  reason?: string;
  inputTokens?: number;
  outputTokens?: number;
}
export type DispatchStats = Record<
  "total" | DispatchKind | "accepted" | "review" | "pending" | "running" | "uncertain" | "other", number
>;
export interface DispatchAPI {
  stats(period: StatsPeriod): Promise<DispatchStats>;
  status(): Promise<{available: boolean; version?: string; routes: DispatchRoute[]}>;
  list(): Promise<DispatchTask[]>;
  get(id: string): Promise<DispatchTask>;
  run(input: { kind: DispatchKind; text: string; requestId: string; routeId?: string }): Promise<DispatchTask>;
  review(id: string, accept: boolean): Promise<DispatchTask>;
}
