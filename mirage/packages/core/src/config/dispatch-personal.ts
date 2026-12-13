import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { readImage } from "./agent-files.js";

export interface PersonalBinding {
  token: string;
  pin: string;
  routeKey: string;
  endpoint: string;
  model: string;
}

// This file is written by the bundled worker, outside the project. Never return it over IPC.
export function readPersonalBinding(directory: string, token?: string): PersonalBinding | null {
  const image = readImage(directory, "dispatch-personal-key.json", 4096);
  if (!image) return null;
  const data: PersonalBinding = JSON.parse(image.text);
  const valid = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  if ((process.platform !== "win32" && (image.mode & 0o077)) ||
      typeof data.token !== "string" || !/^mdp_[a-f0-9]{64}$/.test(data.token) ||
      !valid(data.routeKey) || !valid(data.pin) ||
      (token !== undefined && (!/^mdp_[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(data.token), Buffer.from(token))))) throw Error("Invalid project binding");
  const manifest = readImage(directory, "dispatch-project/agent.json", 65536);
  if (!manifest) throw Error("Missing personal project");
  const root = realpathSync.native(join(directory, "dispatch-project"));
  // The manifest is canonical UTF-8 JSON written by initialize_project.
  const pin = createHash("sha256").update("[" + JSON.stringify(root) + "," + manifest.text.trim() + "]").digest("hex");
  if (pin !== data.pin) throw Error("Changed personal project");
  return data;
}
