import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { atomicWrite } from "../src/config/atomic.js";
import { privateFile, readImage, writeImage } from "../src/config/agent-files.js";
import { checkProtectedFile, hasPendingRecovery, protectedRemove, protectedWrite } from "../src/config/protected-file.js";

type Hook = (op: "rename" | "link" | "unlink", path: string, dest?: string) => void;
const trap = vi.hoisted(() => ({ before: (() => {}) as Hook }));
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync(a: string, b: string) { trap.before("rename",a,b); fs.renameSync(a,b); },
    linkSync(a: string, b: string) { trap.before("link",a,b); fs.linkSync(a,b); },
    unlinkSync(a: string) { trap.before("unlink",a); fs.unlinkSync(a); },
  };
});

const dirs: string[] = [];
afterEach(() => {
  trap.before = () => {};
  for (const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true});
});
const start = '{"owned":true}\r\n';
const late = '{"external":true}';
const replacement = '{"restore":true}';
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"dispatch-guard-"));
  dirs.push(dir);
  const name = "client.json";
  const path = join(dir,name);
  const holding = join(dir,"." + name + ".dispatch-recovery");
  const old = join(holding,"original");
  const read = (file = path) => readFileSync(file,"utf8");
  writeFileSync(path,start,{mode:0o600});
  return {dir,name,path,holding,old,read};
}

it.each(["edit","replace","remove"] as const)("protects a last-instant %s before displacing the live file", action => {
  const {dir,name,path,old,read} = fixture();
  const image = readImage(dir,name);
  const liveDeletes: string[] = [];
  let injected = false;
  trap.before = (op,source,target) => {
    if (op === "unlink" && source === path) liveDeletes.push(source);
    if (op !== "rename" || source !== path || target !== old || injected) return;
    injected = true;
    if (action === "replace") {
      const other = join(dir,"client.save");
      writeFileSync(other,late);
      renameSync(other,path);
    } else writeFileSync(path,late);
  };
  expect(() => writeImage(dir,name,image, action === "remove" ? null : privateFile(replacement))).toThrow("changed");
  expect(injected).toBe(true);
  expect(liveDeletes).toEqual([]);
  expect(read()).toBe(late);
  expect(readdirSync(dir)).toEqual([name]);
});

it("preserves both files when another editor fills the vacant live name", () => {
  const {path,old,read,dir,name} = fixture();
  trap.before = (op,source,target) => {
    if (op === "link" && target === path && source !== old) writeFileSync(path,late);
  };
  expect(() => protectedWrite(path,start,replacement)).toThrow("interrupted");
  expect(read()).toBe(late);
  expect(read(old)).toBe(start);
  expect(hasPendingRecovery(path)).toBe(true);
  expect(() => readImage(dir,name)).toThrow("interrupted");
  expect(() => protectedRemove(path,late)).toThrow("interrupted");
});

it("keeps a displaced file modified through a still-open inode", () => {
  const {path,old,read} = fixture();
  trap.before = (op,source,target) => {
    if (op === "link" && target === path && source !== old) writeFileSync(old,late);
  };
  expect(() => protectedWrite(path,start,replacement)).toThrow("interrupted");
  expect(read()).toBe(replacement);
  expect(read(old)).toBe(late);
});

it.each(["remove","write"])("recovers an editor's final write during %s cleanup", action => {
  const {path,old,read} = fixture();
  const fd = openSync(path,"r+");
  let saved = false;
  trap.before = (op,source) => {
    if (!saved && op === "unlink" && source === old) {
      saved = true;
      writeFileSync(fd,late);
    }
  };
  try {
    if (action === "remove") {
      expect(() => protectedRemove(path,start)).toThrow("changed");
      expect(read()).toBe(late);
    } else {
      expect(() => protectedWrite(path,start,replacement)).toThrow("interrupted");
      expect(read(old)).toBe(late);
      expect(read()).toBe(replacement);
    }
  } finally { closeSync(fd); }
  expect(saved).toBe(true);
});

it("never cleans a pre-existing recovery directory, including on first creation", () => {
  const {path,old,holding,read} = fixture();
  mkdirSync(holding);
  writeFileSync(old,late);
  rmSync(path);
  expect(() => protectedWrite(path,undefined,replacement)).toThrow("interrupted");
  expect(existsSync(path)).toBe(false);
  expect(read(old)).toBe(late);
});

it("keeps the earlier file when staging or publication fails", () => {
  const {path,dir,name,old,read} = fixture();
  trap.before = (op,source,target) => {
    if (op === "link" && target === path && source !== old) throw Error("fixture failure");
  };
  expect(() => protectedWrite(path,start,replacement)).toThrow("fixture failure");
  expect(read()).toBe(start);
  expect(readdirSync(dir)).toEqual([name]);
});

it.each(["atomic","write","remove"] as const)("rechecks %s after simulated Windows EBUSY", method => {
  const {path,dir,name,read} = fixture();
  let calls = 0, checks = 0;
  trap.before = (op,source,target) => {
    if (op !== "rename" || (method === "atomic" ? target !== path : source !== path)) return;
    if (++calls === 1) {
      writeFileSync(path,late);
      throw Object.assign(Error("busy"),{code:"EBUSY"});
    }
  };
  const check = () => { ++checks; if (read() !== start) throw Error("changed"); };
  const platform = Object.getOwnPropertyDescriptor(process,"platform")!;
  try {
    Object.defineProperty(process,"platform",{value:"win32",configurable:true});
    expect(() => {
      if (method === "atomic") atomicWrite(path,replacement,false,check);
      else if (method === "write") protectedWrite(path,start,replacement,check);
      else protectedRemove(path,start,check);
    }).toThrow("changed");
  } finally { Object.defineProperty(process,"platform",platform); }
  expect(calls).toBe(1);
  expect(checks).toBe(2);
  expect(read()).toBe(late);
  expect(readdirSync(dir)).toEqual([name]);
});

it("supports creation, mode restoration and removal without leaving data behind", () => {
  const {dir,path,read} = fixture();
  protectedRemove(path,start,() => expect(hasPendingRecovery(path)).toBe(false));
  expect(readdirSync(dir)).toEqual([]);
  expect(hasPendingRecovery(path)).toBe(false);
  protectedWrite(path,undefined,start);
  expect(() => protectedWrite(path,undefined,late)).toThrow("changed");
  protectedWrite(path,start,replacement,undefined,0o640);
  expect(read()).toBe(replacement);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o640);
  protectedRemove(path,replacement);
  expect(readdirSync(dir)).toEqual([]);
});

it("does not overwrite a concurrent first save after the last precondition", () => {
  const {path,read,dir,name} = fixture();
  rmSync(path);
  trap.before = (op,_source,target) => {
    if (op === "link" && target === path) writeFileSync(path,late);
  };
  expect(() => protectedWrite(path,undefined,replacement)).toThrow("changed");
  expect(read()).toBe(late);
  expect(readdirSync(dir)).toEqual([name]);
});

it("ordinary atomic writes still replace and enforce exclusive creation", () => {
  const {path,dir,name,read} = fixture();
  atomicWrite(path, replacement);
  expect(() => atomicWrite(path, late, true)).toThrow();
  expect(read()).toBe(replacement);
  expect(readdirSync(dir)).toEqual([name]);
});

it("refuses non-regular aliases and read-only files before replacement", () => {
  const {dir,path,read} = fixture();
  const alias = join(dir,"alias");
  linkSync(path,alias);
  expect(() => protectedWrite(path,start,replacement)).toThrow("unsafe");
  rmSync(alias);
  chmodSync(path,0o400);
  expect(() => protectedRemove(path,start)).toThrow("unsafe");
  chmodSync(path,0o600);
  expect(read()).toBe(start);
});

it.skipIf(process.platform !== "darwin")("does not silently discard custom macOS extended attributes", () => {
  const {path,dir,name,read} = fixture();
  const attribute = "org.example.dispatch-test";
  execFileSync("/usr/bin/xattr",["-w",attribute,"keep",path]);
  expect(() => checkProtectedFile(path)).toThrow("unsafe");
  expect(() => readImage(dir,name)).toThrow("unsafe");
  expect(() => protectedWrite(path,start,replacement)).toThrow("unsafe");
  expect(read()).toBe(start);
  expect(execFileSync("/usr/bin/xattr",["-p",attribute,path],{encoding:"utf8"}).trim()).toBe("keep");
});

it.skipIf(process.platform === "win32")("rejects special permissions instead of stripping them", () => {
  const {path,read} = fixture();
  chmodSync(path,0o1600);
  expect(() => protectedWrite(path,start,replacement)).toThrow("unsafe");
  expect(read()).toBe(start);
  expect(statSync(path).mode & 0o7777).toBe(0o1600);
});
