import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DesktopTasks } from "./router/continuity.js";
import { localAccessKey } from "./config/access.js";
import { ClientKeyStore } from "./config/client-keys.js";
import { CapabilitySidecarStore } from "./capabilities/sidecars-store.js";
import { ConfigVersions } from "./config/versions.js";
import { Balances } from "./inspector/balances.js";
import { RequestHistory } from "./inspector/request-history.js";
import { InspectorRingBuffer } from "./inspector/ring-buffer.js";
import { UsageStatsStore } from "./inspector/usage-stats.js";
import { UsageBudgetStore } from "./inspector/usage-budget.js";
import { CapabilityStore } from "./inspector/capabilities.js";
import { ErrorLogStore } from "./inspector/error-log.js";
import { ConfigTakeoverManager } from "./config/takeover.js";
import { BridgeStore } from "./router/store.js";
import { DirectSlotPipeline } from "./router/topology.js";
import { UpstreamCircuitBreaker, type CircuitBreakerOptions } from "./router/circuit-breaker.js";
import { UpstreamKeyPool } from "./router/key-pool.js";
import { createDispatchGateway } from "./router/dispatch-gateway.js";
import type { InspectorRecord } from "./types.js";
import type { ServerContext } from "./routes/context.js";
import { createRequestHandler } from "./routes/handler.js";
import { adminWrite, HOST } from "./routes/http.js";

const DEFAULT_PORT = 18765;

export interface MirageServerOptions {
  port?: number;
  host?: "127.0.0.1";
  dataDir?: string;
  configPath?: string;
  ccSwitchLiveStatePath?: string;
  ccSwitchDbPath?: string;
  watch?: boolean;
  adminToken?: string;
  bridgeToken?: string;
  sandbox?: boolean;
  retryBaseMs?: number;
  maxTransientRetries?: number;
  circuitBreaker?: CircuitBreakerOptions;
  onWorkChange?: (active: number) => void;
  beforeBridgeOff?: () => void;
  // Capture permission before reading the body. The desktop receives only one bit,
  // never an inspector record or a reference to the request.
  beginStreamSample?: () => ((hit: boolean) => void) | undefined;
}

export function createMirageServer(options: MirageServerOptions = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const adminToken = options.adminToken || randomBytes(32).toString("hex");
  const store: BridgeStore = new BridgeStore({
    dataDir: options.dataDir,
    beforeChange: kind => { versions.capture(kind); },
    afterChange: (before,after) => { keyPool.reconcile(before.upstreams,after.upstreams); balances.sync(after.upstreams); },
    syncRoutes: routes => { takeover.syncBridgedModels(routes, bridgeToken); },
  });
  const inspector = new InspectorRingBuffer();
  const history = new RequestHistory(store.dataDir);
  inspector.subscribe(record => history.record(record));
  const usageStats = new UsageStatsStore(store.dataDir);
  const usageBudget = new UsageBudgetStore(store.dataDir);
  const capabilities = new CapabilityStore(store.dataDir);
  const errorLogs = new ErrorLogStore(store.dataDir);
  const tasks = new DesktopTasks(id => {
    const record = inspector.unconfirmed(id);
    if (record) usageStats.markUnconfirmed(record);
  });
  const sidecars = new CapabilitySidecarStore(store.dataDir);
  // Track only authenticated, pending model traffic, independently of the
  // admin call requesting a configuration change. Never retain client tokens.
  const clientRequests = new Map<AbortController, string>();
  const clientBusy = (id: string) => {
    for (const activeId of clientRequests.values()) if (activeId === id) return true;
    return false;
  };
  const takeover = new ConfigTakeoverManager({
    beforeBridgeOff: options.beforeBridgeOff,
    onConfigChanged: () => {
      const write = adminWrite.getStore();
      if (write) write.changed = true;
    },
    dataDir: store.dataDir, configPath: options.configPath,
    ccSwitchLiveStatePath: options.ccSwitchLiveStatePath, bridgeUrl: "http://" + HOST + ":" + port,
  });
  const bridgeToken = options.bridgeToken || localAccessKey(store.dataDir, "bridge", takeover.previousBridgeKey());
  const mcpToken = localAccessKey(store.dataDir, "mcp");
  const clientToken = localAccessKey(store.dataDir, "client");
  const clientKeys = new ClientKeyStore(store.dataDir);
  const pipeline = new DirectSlotPipeline();
  const circuitBreaker = new UpstreamCircuitBreaker(options.circuitBreaker);
  const vaultKey=localAccessKey(store.dataDir,"vault");
  const versions=new ConfigVersions(store,sidecars,vaultKey);
  const balances = new Balances(store.dataDir,vaultKey);
  balances.sync(store.getUpstreams().upstreams);
  usageBudget.setBalanceReader((id,index)=>balances.read(id,index));
  const keyPool = new UpstreamKeyPool({ dataDir: store.dataDir });
  function recordInference(record: InspectorRecord) {
    inspector.push(record);
    usageStats.record(record);
    errorLogs.recordIfNotable(record);
  }
  const dispatchGateway = createDispatchGateway({ store, usageBudget, keyPool, circuitBreaker, record: recordInference });
  const active = new Set<AbortController>();
  // The desktop keeps a read-only inspector stream open for its entire lifetime.
  // Only model calls, probes and mutations should block an update.
  const state = { pendingWork: 0, restarting: false };

  function listeningPort(): number {
    const address = server.address();
    return address && typeof address === "object" ? address.port : port;
  }

  const ctx: ServerContext = {
    options, store, inspector, history, usageStats, usageBudget, capabilities, errorLogs, tasks, sidecars,
    clientRequests, clientBusy, takeover, versions, balances, keyPool, circuitBreaker, pipeline, dispatchGateway,
    clientKeys, adminToken, bridgeToken, mcpToken, clientToken, active, state, listeningPort, recordInference,
  };
  const handle = createRequestHandler(ctx);
  const server = createServer((req, res) => { void handle(req, res); });
  return {
    server, store, inspector, takeover, versions, usageBudget, adminToken, bridgeToken, mcpToken, clientToken, host: HOST,
    recordSystemError(source: string, message: string) { errorLogs.recordSystemError(source, message); },
    dispatchRoutes: dispatchGateway.routes,
    dispatchRouteKey: dispatchGateway.routeKey,
    dispatchPersonalKey: dispatchGateway.personalKey,
    dispatchPoolCatalog: dispatchGateway.poolCatalog,
    dispatchPoolRouteKey: dispatchGateway.poolRouteKey,
    openDispatch(routeId: string, executor?: "claude") {
      if (!server.listening || state.restarting) throw new Error("Mirage is unavailable");
      return dispatchGateway.open(routeId, listeningPort(), executor);
    },
    clientBusy,
    get activeRequests() { return state.pendingWork; },
    // Close admission atomically with the final idle check, before launching the installer.
    beginRestart() {
      if (state.restarting || state.pendingWork) return false;
      state.restarting = true;
      return true;
    },
    cancelRestart() { state.restarting = false; },
    get port() { return listeningPort(); },
    async start(): Promise<void> {
      if (server.listening) return;
      const ready = once(server, "listening");
      server.listen(port, HOST);
      await ready;
      takeover.setBridgeUrl("http://" + HOST + ":" + listeningPort());
      if (options.watch) store.watch();
      versions.start();
      if (!options.sandbox) balances.start();
    },
    async stop(): Promise<void> {
      dispatchGateway.clear();
      versions.stop();
      balances.stop();
      tasks.clear();
      store.close();
      for (const controller of active) controller.abort();
      if (!server.listening) return;
      const stopped = new Promise<void>((resolve, reject) => {
        server.close(error => { if (error) reject(error); else resolve(); });
      });
      server.closeAllConnections();
      await stopped;
    },
  };
}
