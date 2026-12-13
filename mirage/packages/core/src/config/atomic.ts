import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Windows editors and scanners can hold a file briefly. A retry is a new
// publication attempt, so a caller's precondition must run again each time.
export function retryFileOperation(operation: () => void, beforeAttempt?: () => void): void {
  for (let i = 0; ; i++) {
    beforeAttempt?.();
    try { operation(); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform !== "win32" || i >= 3 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
}

export function atomicWrite(path: string, content: string, exclusive = false, beforePublish?: () => void, mode = 0o600): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, "." + basename(path) + "." + randomUUID() + ".tmp");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      if (process.platform !== "win32") fchmodSync(fd, mode);
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) {
      beforePublish?.();
      linkSync(tmp, path);
    } else {
      retryFileOperation(() => renameSync(tmp, path), beforePublish);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
