import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// Check the leaf before resolving: a platform alias in an ancestor (macOS
// /var -> /private/var) is normal, a symlink at the selected root is not.
export function privateDispatchDirectory(path: string): string {
  if (!isAbsolute(path) || /^(?:\/\/|\\\\)/.test(path) || path.split(/[\\/]/).includes("..")) {
    throw Error("Invalid Dispatch directory");
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || info.mode & 0o077))) {
    throw Error("Unsafe Dispatch directory");
  }
  return realpathSync.native(path);
}

export function managedProjectDirectory(dataDir: string): string {
  const path = join(privateDispatchDirectory(dataDir), "dispatch-project");
  try { return privateDispatchDirectory(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path;
  }
}
