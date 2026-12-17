import { lstatSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute } from "node:path";

const win = process.platform === "win32";

// Inspect the resolved native target and its parent directory before trusting a
// local Agent binary. Group/world-writable parents or setuid/setgid targets must
// never be used to launch a terminal client.
export function trustedExecutable(candidate: string): { file: string; entry: Stats } | undefined {
  if (!isAbsolute(candidate) || candidate.endsWith(".app") || (win && !candidate.endsWith(".exe"))) {
    return undefined;
  }
  try {
    const file = realpathSync(candidate);
    const entry = lstatSync(file);
    if (!entry.isFile()) return undefined;
    if (!win) {
      const parent = lstatSync(dirname(file));
      const owned = (uid: number) => uid === 0 || uid === process.getuid?.();
      if (!(entry.mode & 0o111) || (entry.mode & 0o6022) || !owned(entry.uid) ||
          !owned(parent.uid) || (parent.mode & 0o022)) {
        return undefined;
      }
    }
    return { file, entry };
  } catch {
    return undefined;
  }
}
