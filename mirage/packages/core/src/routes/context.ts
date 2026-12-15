import type { IncomingMessage, ServerResponse } from "node:http";
import type { CapabilitySidecarStore } from "../capabilities/sidecars-store.js";
import type { ClientKey, ClientKeyStore } from "../config/client-keys.js";
import type { ConfigTakeoverManager } from "../config/takeover.js";
import type { ConfigVersions } from "../config/versions.js";
import type { DesktopTasks } from "../router/continuity.js";
import type { createDispatchGateway } from "../router/dispatch-gateway.js";
import type { UpstreamCircuitBreaker } from "../router/circuit-breaker.js";
import type { UpstreamKeyPool } from "../router/key-pool.js";
import type { BridgeStore } from "../router/store.js";
import type { DirectSlotPipeline } from "../router/topology.js";
import type { Balances } from "../inspector/balances.js";
import type { CapabilityStore } from "../inspector/capabilities.js";
import type { ErrorLogStore } from "../inspector/error-log.js";
import type { RequestHistory } from "../inspector/request-history.js";
import type { InspectorRingBuffer } from "../inspector/ring-buffer.js";
import type { UsageBudgetStore } from "../inspector/usage-budget.js";
import type { UsageStatsStore } from "../inspector/usage-stats.js";
import type { InspectorRecord } from "../types.js";
import type { MirageServerOptions } from "../server.js";

export type InboundFormat = "genai" | "openai" | "openai-responses" | "anthropic";

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  controller: AbortController;
  signal: AbortSignal;
  grant?: ClientKey;
  inference: boolean;
  activeFormat?: InboundFormat;
  activeModel: string;
}

export interface ServerContext {
  options: MirageServerOptions;
  store: BridgeStore;
  inspector: InspectorRingBuffer;
  history: RequestHistory;
  usageStats: UsageStatsStore;
  usageBudget: UsageBudgetStore;
  capabilities: CapabilityStore;
  errorLogs: ErrorLogStore;
  tasks: DesktopTasks;
  sidecars: CapabilitySidecarStore;
  clientRequests: Map<AbortController, string>;
  clientBusy(id: string): boolean;
  takeover: ConfigTakeoverManager;
  versions: ConfigVersions;
  balances: Balances;
  keyPool: UpstreamKeyPool;
  circuitBreaker: UpstreamCircuitBreaker;
  pipeline: DirectSlotPipeline;
  dispatchGateway: ReturnType<typeof createDispatchGateway>;
  clientKeys: ClientKeyStore;
  adminToken: string;
  bridgeToken: string;
  mcpToken: string;
  clientToken: string;
  active: Set<AbortController>;
  state: { pendingWork: number; restarting: boolean };
  listeningPort(): number;
  recordInference(record: InspectorRecord): void;
}
