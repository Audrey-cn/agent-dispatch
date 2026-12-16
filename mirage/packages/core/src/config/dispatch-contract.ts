import dispatchLimits from "./dispatch-limits.json" with { type: "json" };

/** Shared with Python pool sync; keep in sync with /schemas/dispatch-limits.json. */
export const DISPATCH_LIMITS = dispatchLimits;

export interface PoolSyncRoute {
  id?: string;
  kind: "api" | "cli";
  client?: "claude" | "codex";
  executable?: string;
  upstreamId: string;
  provider: string;
  model: string;
  token: string;
  routeKey: string;
  capabilities?: string[];
  priority?: number;
}

export interface PoolSyncPayload {
  endpoint: string;
  capabilities: string[];
  limit: number;
  adaptive: boolean;
  routes: PoolSyncRoute[];
}
