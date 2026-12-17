#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  BridgeStore, localAccessKey, ConfigTakeoverManager, DEFAULT_DATA_DIR, createDispatchServer,
} from "@dispatch/core";

const usage = `Usage: dispatch <start|status|takeover|restore|doctor|probe> [options]

  --port PORT               Loopback port (default 18765)
  --data-dir PATH           Local routes, upstreams and backups
  --config-path PATH        Explicit isolated Antigravity config
  --cc-switch-state PATH    CC Switch live-state.json path
  --watch                   Reload routes and upstreams from disk
  --slot ID                 Slot to probe
  --upstream ID             Upstream to probe
  --model ID                Model for a direct upstream probe

Restore accepts baseline, official, or a backup filename.
DISPATCH_ADMIN_TOKEN optionally supplies the local admin token.`;

function print(data: unknown): void {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

function localToken(dataDir: string, create = false): string | undefined {
  const env = process.env.DISPATCH_ADMIN_TOKEN;
  if (env) return env;
  const path = join(dataDir, "admin.token");
  try { return readFileSync(path, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!create) return undefined;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, token + "\n", { mode: 0o600, flag: "wx" });
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readFileSync(path, "utf8").trim();
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      port: { type: "string" },
      "data-dir": { type: "string" },
      "config-path": { type: "string" },
      "cc-switch-state": { type: "string" },
      watch: { type: "boolean" },
      slot: { type: "string" },
      upstream: { type: "string" },
      model: { type: "string" },
    },
  });
  const [command, source, ...extra] = positionals;
  if (values.help || !command) {
    process.stdout.write(usage + "\n");
    return;
  }
  if (extra.length || (source && command !== "restore")) throw new Error("Unexpected positional argument");
  const port = Number(values.port ?? process.env.DISPATCH_PORT ?? 18765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be between 1 and 65535");
  const dataDir = values["data-dir"] ?? process.env.DISPATCH_DATA_DIR ?? DEFAULT_DATA_DIR;
  const configPath = values["config-path"] ?? process.env.DISPATCH_CONFIG_PATH;
  const ccSwitchLiveStatePath = values["cc-switch-state"];
  const bridgeUrl = "http://127.0.0.1:" + port;
  const takeover = new ConfigTakeoverManager({ dataDir, configPath, ccSwitchLiveStatePath, bridgeUrl });

  switch (command) {
    case "start": {
      const dispatch = createDispatchServer({
        port, dataDir, configPath, ccSwitchLiveStatePath, watch: values.watch ?? true,
        adminToken: localToken(dataDir, true),
      });
      await dispatch.start();
      print({ status: "running", host: dispatch.host, port: dispatch.port });
      const stop = () => { void dispatch.stop().catch(() => { process.exitCode = 1; }); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return;
    }
    case "status":
    case "doctor": {
      const reachable = await fetch(bridgeUrl + "/health", { signal: AbortSignal.timeout(2000) })
        .then(response => response.ok).catch(() => false);
      const status = takeover.status();
      if (command === "status") print({ reachable, port, takeover: status });
      else {
        const store = new BridgeStore({ dataDir });
        print({
          node: process.versions.node, reachable, port, dataDir,
          slotCount: store.getRoutes().slots.length,
          enabledUpstreams: store.getMaskedUpstreams().upstreams.filter(profile => profile.enabled).length,
          takeover: status,
        });
      }
      return;
    }
    case "takeover": {
      const store = new BridgeStore({ dataDir });
      print(takeover.takeover(store.getRoutes(), localAccessKey(dataDir, "bridge", takeover.previousBridgeKey())));
      return;
    }
    case "restore":
      print(takeover.restore(source ?? "baseline"));
      return;
    case "probe": {
      const token = localToken(dataDir);
      if (!token) throw new Error("Start Dispatch or set DISPATCH_ADMIN_TOKEN before probing");
      const response = await fetch(bridgeUrl + "/admin/probe", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ slotId: values.slot, upstreamId: values.upstream, model: values.model }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error("Probe failed with HTTP " + response.status);
      print(await response.json());
      return;
    }
    default: throw new Error("Unknown command. Run dispatch --help.");
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Command failed";
  // Filesystem and parser errors may include sensitive input.
  process.stderr.write((/^(Unexpected positional|Port must|Start Dispatch|Probe failed|Unknown command|Set an explicit|The real Antigravity)/.test(message)
    ? message : "Command failed. Check the options and local configuration.") + "\n");
  process.exitCode = 1;
});
