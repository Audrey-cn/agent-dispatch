import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { atomicWrite, isMissing, jsonText, object } from "./atomic.js";
import type { HeadlessAccess } from "./dispatch-api.js";

const controls = ["enabled", "api", "agents"] as const;
const invalid = () => new Error("Invalid Dispatch access settings");

// Shared with agent_dispatch.access. There are no project grants or credentials here.
export function readHeadlessAccess(directory: string): HeadlessAccess {
  if (!isAbsolute(directory)) throw invalid();
  const path = join(directory, "dispatch-access.json");
  let info;
  try { info = lstatSync(path); }
  catch (error) {
    if (!isMissing(error)) throw error;
    return {version:1, enabled:true, api:true, agents:true, configured:false};
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || info.dev !== opened.dev || info.ino !== opened.ino || opened.size > 4096)
      throw invalid();
    const raw = readFileSync(fd, "utf8");
    const data = object(JSON.parse(raw));
    // Exactly four scalar fields. Never normalize duplicate keys into a different policy.
    if (raw.split(":").length !== 5 || Object.keys(data).length !== 4 || data.version !== 1 ||
        !/:\s*1\s*[,}]/.test(raw) || !controls.every(key => typeof data[key] === "boolean")) throw invalid();
    return {version:1, enabled:data.enabled === true, api:data.api === true, agents:data.agents === true, configured:true};
  } finally { closeSync(fd); }
}

export function changeHeadlessAccess(directory: string, key: unknown, value: unknown, expected: unknown): HeadlessAccess {
  if (!controls.some(name => name === key) || typeof key !== "string" || typeof value !== "boolean") throw invalid();
  const check = () => {
    const current = readHeadlessAccess(directory);
    const previous = object(expected);
    if (current.version !== previous.version || current.configured !== previous.configured ||
        controls.some(name => previous[name] !== current[name])) throw new Error("Dispatch access changed");
    return current;
  };
  const {configured, ...settings} = check();
  atomicWrite(join(directory, "dispatch-access.json"), jsonText({...settings, [key]:value}), !configured, check);
  return readHeadlessAccess(directory);
}
