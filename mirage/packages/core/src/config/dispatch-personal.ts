import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readImage } from "./agent-files.js";

export interface PersonalBinding {
  token: string;
  pin: string;
  routeKey: string;
  endpoint: string;
  model: string;
}

export interface PoolBindingRoute {
  id: string;
  kind: "api" | "cli";
  upstreamId: string;
  provider: string;
  model: string;
  token: string;
  routeKey: string;
  keyEnv: string;
  client?: "claude" | "codex";
  capabilities?: string[];
  executable?: string;
}

export interface PoolBinding {
  version: 2;
  pin: string;
  endpoint: string;
  routes: PoolBindingRoute[];
}

const validHex64 = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const validToken = (s: unknown): s is string => typeof s === "string" && /^mdp_[a-f0-9]{64}$/.test(s);

function readVerifiedManifestPin(directory: string): string {
  if ([".config-lock", ".pool-pending"].some(name => existsSync(join(directory, "dispatch-project", name)))) {
    throw Error("Pool update pending");
  }
  const manifest = readImage(directory, "dispatch-project/agent.json", 65536);
  if (!manifest) throw Error("Missing personal project");
  const root = realpathSync.native(join(directory, "dispatch-project"));
  // The manifest is canonical UTF-8 JSON written by initialize_project or sync_pool.
  return createHash("sha256").update("[" + JSON.stringify(root) + "," + manifest.text.trim() + "]").digest("hex");
}

// This file is written by the bundled worker, outside the project. Never return it over IPC.
export function readPersonalBinding(directory: string, token?: string): PersonalBinding | null {
  const image = readImage(directory, "dispatch-personal-key.json", 65536);
  if (!image) return null;
  if (process.platform !== "win32" && (image.mode & 0o077)) throw Error("Invalid project binding");
  const raw = JSON.parse(image.text) as Record<string, unknown>;
  if (raw.version === 2) return null;
  const data = raw as unknown as PersonalBinding;
  if (!validToken(data.token) ||
      !validHex64(data.routeKey) || !validHex64(data.pin) ||
      (token !== undefined && (!validToken(token) ||
        !timingSafeEqual(Buffer.from(data.token), Buffer.from(token))))) throw Error("Invalid project binding");
  if (readVerifiedManifestPin(directory) !== data.pin) throw Error("Changed personal project");
  return data;
}

export function readPoolBinding(directory: string): PoolBinding | null {
  const image = readImage(directory, "dispatch-personal-key.json", 65536);
  if (!image) return null;
  if (process.platform !== "win32" && (image.mode & 0o077)) throw Error("Invalid project binding");
  const data = JSON.parse(image.text) as Partial<PoolBinding>;
  if (data.version !== 2) return null;
  if (!validHex64(data.pin) || typeof data.endpoint !== "string" || !Array.isArray(data.routes)) {
    throw Error("Invalid project binding");
  }
  for (const route of data.routes) {
    if (!route || (route.kind !== "api" && route.kind !== "cli") ||
        typeof route.id !== "string" || typeof route.upstreamId !== "string" ||
        typeof route.provider !== "string" || typeof route.model !== "string" ||
        typeof route.keyEnv !== "string" || !validToken(route.token) || !validHex64(route.routeKey) ||
        (route.capabilities !== undefined && (!Array.isArray(route.capabilities) ||
          !route.capabilities.every(c => typeof c === "string"))) ||
        (route.executable !== undefined && (route.kind !== "cli" || typeof route.executable !== "string" ||
          !isAbsolute(route.executable)))) {
      throw Error("Invalid project binding");
    }
  }
  if (readVerifiedManifestPin(directory) !== data.pin) throw Error("Changed personal project");
  return data as PoolBinding;
}

export function findPoolRouteByToken(directory: string, token: string): { binding: PoolBinding; route: PoolBindingRoute } | null {
  if (!validToken(token)) return null;
  const binding = readPoolBinding(directory);
  if (!binding) return null;
  const buf = Buffer.from(token);
  for (const route of binding.routes) {
    if (timingSafeEqual(Buffer.from(route.token), buf)) return { binding, route };
  }
  return null;
}
