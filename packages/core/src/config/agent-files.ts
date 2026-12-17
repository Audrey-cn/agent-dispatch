import { sameOpenedFile } from "./file-identity.js";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMissing } from "./atomic.js";
import { checkProtectedFile, protectedRemove, protectedWrite } from "./protected-file.js";

export interface Snapshot { text: string; mode: number }
export type FileImage = Snapshot | null;
export type Images = Record<string, FileImage>;
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const privateFile = (text: string): Snapshot => ({ text, mode: process.platform === "win32" ? 0o666 : 0o600 });
const limit = 2 * 1024 * 1024;

// Roots and relative names are supplied by the installed desktop and adapter registry only.
export function readImage(root: string, name: string, max = limit): FileImage {
  const parts = name.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[\\:\0]/.test(p))) throw Error("unsafe");
  try {
    let path = root;
    if (!lstatSync(path).isDirectory()) throw Error("unsafe");
    for (const parent of parts.slice(0, -1)) {
      path = join(path, parent);
      if (!lstatSync(path).isDirectory()) throw Error("unsafe");
    }
    path = join(root, name);
    // The larger read-only management journal is not a client publication
    // target. It must remain locatable even if client writes are blocked.
    if (max === limit) checkProtectedFile(path);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max ||
        (process.getuid && stat.uid !== process.getuid())) throw Error("unsafe");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd);
      if (!sameOpenedFile(path, fd, stat, opened) || opened.size > max) throw Error("changed");
      const data = readFileSync(fd);
      const text = data.toString("utf8");
      if (text.includes("\0") || !Buffer.from(text).equals(data)) throw Error("invalid");
      return { text, mode: stat.mode & 0o777 };
    } finally { closeSync(fd); }
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

export function writeImage(root: string, name: string, expected: FileImage, desired: FileImage) {
  const check = () => {
    if (digest(readImage(root, name)) !== digest(expected)) throw Error("changed");
  };
  check();
  if (digest(expected) === digest(desired)) return;
  const path = join(root, name);
  if (!desired && expected) protectedRemove(path, expected.text, check);
  else if (desired) {
    if (Buffer.byteLength(desired.text) > limit || desired.text.includes("\0")) throw Error("invalid");
    protectedWrite(path, expected?.text, desired.text, check, desired.mode);
  }
  if (digest(readImage(root, name)) !== digest(desired)) throw Error("changed");
}
