import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing } from "./atomic.js";

export function matchesToken(value: string | undefined, expected: string): boolean {
  if (!value || !expected) return false;
  const a = Buffer.from(value), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Shared by the desktop host and CLI. Never accept client-selected secrets on first use.
export function localAccessKey(dir: string, scope: "bridge" | "mcp" | "client" | "vault", previous?: string): string {
  const path = join(dir, scope + ".token");
  const read = () => {
    const key = readFileSync(path, "utf8").trim();
    if (!/^[a-f0-9]{48,64}$/.test(key)) throw new Error("Invalid local access key");
    return key;
  };
  try { return read(); } catch (e) { if (!isMissing(e)) throw e; }
  const key = previous && /^[a-f0-9]{48}$/.test(previous) ? previous : randomBytes(32).toString("hex");
  try { atomicWrite(path, key + "\n", true); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return read();
}
