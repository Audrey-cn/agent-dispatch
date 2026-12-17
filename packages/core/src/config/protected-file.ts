// These operations are for external configuration, not ordinary Dispatch state.
// Node has no portable conditional replace or unlink. Capture the actual entry
// in a private sibling directory, then publish only to a still-vacant path.
import { execFileSync } from "node:child_process";
import {
  closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWrite, isMissing, retryFileOperation } from "./atomic.js";
import { sameOpenedFile } from "./file-identity.js";
import { oldRecoverySuffix } from "./legacy.js";

const recoveryDir = (path: string, suffix = ".dispatch-recovery") => join(dirname(path), "." + basename(path) + suffix);
function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (!isMissing(error)) throw error; }
}
function regular(s: Stats) {
  if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o7000) || (s.mode & 0o600) !== 0o600 ||
      (process.getuid && s.uid !== process.getuid())) throw Error("unsafe");
}

// Snapshots represent ordinary mode bits, not ACLs or extended attributes.
// Use only system tools with fixed arguments, no shell or inherited tool options.
function checkAttributes(path: string) {
  const run = (tool: string, args: string[]) => {
    try {
      return execFileSync(tool, args, {
        encoding: "utf8", timeout: 2000, maxBuffer: 65536, env: { LC_ALL: "C" }, stdio: ["ignore","pipe","pipe"],
      });
    } catch { throw Error("unsafe"); }
  };
  const file = resolve(path);
  if (process.platform === "darwin") {
    const [header, ...attributes] = run("/bin/ls", ["-ldnO@e", file]).trimEnd().split("\n");
    // macOS itself adds com.apple.provenance to fresh files on some systems.
    if (header?.split(/\s+/)[4] !== "-" || header[10] === "+" ||
        attributes.some(line => !/^\s+com\.apple\.provenance\s+\d+\s*$/.test(line))) throw Error("unsafe");
  } else if (process.platform === "linux") {
    if (run("/bin/ls", ["-ldn", "--", file])[10] === "+") throw Error("unsafe");
    const tool = "/usr/bin/getfattr";
    if (existsSync(tool)) {
      if (run(tool, ["-m", "^(user\\.|system\\.posix_acl_)", "--", file]).trim()) throw Error("unsafe");
    } else {
      // Minimal distributions may omit getfattr. Do not load site or user code.
      run("/usr/bin/python3", ["-I", "-S", "-c",
        "import os,sys;sys.exit(any(n.startswith(('user.','system.posix_acl_')) for n in os.listxattr(sys.argv[1],follow_symlinks=False)))", file]);
    }
  }
}

// Avoid shelling out for every refresh of an unchanged managed client.
// Only cache successful metadata probes, never contents or credentials.
const checked = new Map<string,string>();
let validating: string | undefined;
/** Test for pending recovery before settling a journal from the live name alone. */
export function hasPendingRecovery(path: string): boolean {
  // Earlier versions may have displaced the live file. Only the current
  // writer's own staging directory can be ignored during revalidation.
  return !!stat(recoveryDir(path, oldRecoverySuffix)) || (validating !== path && !!stat(recoveryDir(path)));
}

export function checkProtectedFile(path: string): void {
  if (hasPendingRecovery(path)) throw Error("interrupted");
  const s = stat(path);
  if (s) {
    regular(s);
    const signature = [s.dev,s.ino,s.ctimeMs,s.mtimeMs,s.mode,s.size].join("/");
    if (checked.get(path) !== signature) {
      checkAttributes(path);
      if (checked.size >= 128) checked.clear();
      checked.set(path, signature);
    }
  }
}

// Verify the file actually moved, including changes made through an open
// handle. Do not run subprocesses while the live name is vacant.
function verify(path: string, expected: string, prior: Stats) {
  const s = stat(path);
  if (!s || s.dev !== prior.dev || s.ino !== prior.ino || s.mode !== prior.mode ||
      s.uid !== prior.uid || s.gid !== prior.gid || s.mtimeMs !== prior.mtimeMs ||
      s.size !== Buffer.byteLength(expected)) throw Error("changed");
  regular(s);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameOpenedFile(path, fd, s, fstatSync(fd)) || !readFileSync(fd).equals(Buffer.from(expected))) throw Error("changed");
  } finally { closeSync(fd); }
}

// A client can still be saving via an open descriptor after the file moved.
// Keep our own handle across unlink so a final in-place write remains readable.
function retire(original: string, expected: string) {
  const before = lstatSync(original);
  const fd = openSync(original, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let captured: Buffer;
  try {
    if (!sameOpenedFile(original, fd, before, fstatSync(fd))) throw Error("changed");
    unlinkSync(original);
    captured = readFileSync(fd);
  } finally { closeSync(fd); }
  if (!captured.equals(Buffer.from(expected))) {
    writeFileSync(original, captured, { flag:"wx", mode:0o600, flush:true });
    throw Error("changed");
  }
}

function publish(path: string, expected: string, desired: string | undefined, beforePublish?: () => void, mode?: number) {
  checkProtectedFile(path);
  const prior = stat(path);
  if (!prior) throw Error("changed");
  const dir = recoveryDir(path);
  const original = join(dir, "original");
  const next = join(dir, "next");
  try { mkdirSync(dir, {mode: 0o700}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("interrupted");
    throw error;
  }
  let staged: Stats | undefined;
  let moved = false;
  let published = false;
  try {
    if (desired !== undefined) {
      atomicWrite(next, desired, true, undefined, mode);
      staged = lstatSync(next);
      regular(staged);
      if (staged.gid !== prior.gid) throw Error("unsafe");
      checkAttributes(next);
    }
    retryFileOperation(() => renameSync(path, original), () => {
      // The caller may read the live file again as part of its precondition.
      validating = path;
      try {
        beforePublish?.();
        if (hasPendingRecovery(path)) throw Error("interrupted");
      } finally { validating = undefined; }
      verify(path, expected, prior);
    });
    moved = true;
    verify(original, expected, prior);
    if (desired !== undefined && staged) {
      linkSync(next, path);
      published = true;
      unlinkSync(next);
      verify(path, desired, staged);
    } else if (stat(path)) throw Error("changed");
    // A writer may still hold the old inode. Never clean up an observed edit.
    checkAttributes(original);
    verify(original, expected, prior);
    if (desired === undefined && stat(path)) throw Error("changed");
    retire(original, expected);
    moved = false;
    if (desired === undefined && stat(path)) throw Error("changed");
    if (desired !== undefined && staged) verify(path, desired, staged);
  } catch (error) {
    if (moved) {
      // Put back the actual displaced image only when its name is free.
      // If someone else saved there, leave both versions for local recovery.
      if (published || stat(path)) throw Error("interrupted");
      try {
        linkSync(original, path);
        unlinkSync(original);
        moved = false;
      } catch { throw Error("interrupted"); }
    }
    if ((error as NodeJS.ErrnoException).code === "EEXIST" || isMissing(error)) throw Error("changed");
    throw error;
  } finally {
    // Never recursively erase a recovery directory. On interruption the
    // deterministic path also blocks a later attempt from overwriting evidence.
    try {
      if (!published && staged && desired !== undefined) {
        verify(next, desired, staged);
        unlinkSync(next);
      }
      if (!moved) retryFileOperation(() => rmdirSync(dir));
    } catch { throw Error("interrupted"); }
  }
}

export function protectedWrite(path: string, expected: string | undefined, desired: string, beforePublish?: () => void, mode?: number): void {
  if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0o777 || (mode & 0o600) !== 0o600)) throw Error("unsafe");
  if (expected === undefined) {
    checkProtectedFile(path);
    try {
      atomicWrite(path, desired, true, () => {
        beforePublish?.();
        if (hasPendingRecovery(path)) throw Error("interrupted");
      }, mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("changed");
      throw error;
    }
  } else publish(path, expected, desired, beforePublish, mode);
}

export function protectedRemove(path: string, expected: string, beforePublish?: () => void): void {
  publish(path, expected, undefined, beforePublish);
}
