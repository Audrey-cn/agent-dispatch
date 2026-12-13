import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export interface CreatedDirectory { name: string; identity: string }

function identity(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory()) throw Error("unsafe");
  if (!info.ino || !info.birthtimeNs) return "";
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

// Called after readImage validated the adapter's path. Only record successful,
// non-recursive mkdir calls. Existing empty directories can be install markers.
export function ensureParents(home: string, file: string, created: CreatedDirectory[]) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  identity(home);
  let name = "";
  for (const part of file.split("/").slice(0, -1)) {
    name = name ? name + "/" + part : part;
    const path = join(home, name);
    let made = false;
    try {
      mkdirSync(path, { mode: 0o700 });
      made = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const id = identity(path);
    if (made && id) created.push({ name, identity: id });
  }
}

export function removeCreatedParents(home: string, files: string[], created: CreatedDirectory[]) {
  for (const dir of [...created].reverse()) {
    if (!files.some(file => file.startsWith(dir.name + "/"))) continue;
    try {
      let path = home;
      let id = identity(home);
      for (const part of dir.name.split("/")) {
        path = join(path, part);
        id = identity(path);
      }
      // rmdir fails if a client has started using this directory.
      if (id && id === dir.identity) rmdirSync(path);
    } catch { /* Cleanup is optional. Leave changed or inaccessible paths intact. */ }
  }
}
