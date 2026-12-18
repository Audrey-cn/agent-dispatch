// On disposable Windows CI runners, exercise the actual artifact, including
// the first per-user installation (the path that used to crash System.dll).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const setup = resolve(process.argv[2]);
assert(existsSync(setup));
const candidates = ["Dispatch", "@dispatchdesktop"].map(name => join(process.env.LOCALAPPDATA, "Programs", name));
assert(candidates.every(path => !existsSync(path)), "CI runner must start without Dispatch");
let target;
const version = JSON.parse(readFileSync(new URL("../apps/desktop/package.json", import.meta.url), "utf8")).version;
const run = (file, args) => execFileSync(file, args, { timeout: 120000, windowsHide: true, stdio: "inherit" });

try {
  for (const phase of ["first installation", "silent overlay"]) {
    run(setup, ["/S"]);
    target = candidates.find(path => existsSync(join(path, "Dispatch.exe")));
    assert(target, phase);
    assert(existsSync(join(target, "Uninstall Dispatch.exe")), phase);
    console.log("Windows installer:", phase, version, "passed");
  }
  for (const flag of ["--update-trial", "--update-missing-ui"]) run(process.execPath, [resolve("scripts/smoke-installed.mjs"), join(target, "Dispatch.exe"), flag]);
} finally {
  if (target && existsSync(join(target, "Uninstall Dispatch.exe"))) run(join(target, "Uninstall Dispatch.exe"), ["/S"]);
}
