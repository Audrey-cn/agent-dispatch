import { fstatSync, lstatSync, type Stats } from "node:fs";

// Electron 35 on Windows can report a zero volume ID for a path but a
// nonzero one for its open handle. Only this case needs a second path check.
export function sameOpenedFile(
  path: string, fd: number, before: Stats, opened: Stats, platform: NodeJS.Platform = process.platform,
): boolean {
  if (!before.isFile() || !opened.isFile() || before.nlink !== 1 || opened.nlink !== 1 ||
      before.ino !== opened.ino) return false;
  if (before.dev === opened.dev) return true;
  if (platform !== "win32" || before.dev !== 0 || opened.ino === 0) return false;
  const handle = fstatSync(fd, { bigint: true });
  const current = lstatSync(path, { bigint: true });
  return handle.isFile() && current.isFile() && current.nlink === 1n && handle.nlink === 1n &&
    handle.ino !== 0n && current.ino === handle.ino && Number(handle.ino) === opened.ino &&
    Number(handle.dev) === opened.dev && (current.dev === 0n || current.dev === handle.dev) &&
    current.size === handle.size && before.size === opened.size && BigInt(opened.size) === handle.size;
}
