import { cpSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(root, "apps", "desktop");
const coreSrc = join(root, "packages", "core");
const stagedCore = join(desktopDir, "node_modules", "@agy-mirage", "core");

const args = process.argv.slice(2);
const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";
const npxCmd = isWin ? "npx.cmd" : "npx";

const defaultFlags =
  process.platform === "darwin"
    ? ["--mac", "--arm64", "--x64", "-c.mac.identity=null"]
    : process.platform === "win32"
      ? ["--win", "--x64"]
      : ["--linux", "--x64"];

const builderFlags = args.length ? args : defaultFlags;
const hasMacFlag = builderFlags.includes("--mac");
if (hasMacFlag && !builderFlags.some(a => a.startsWith("-c.mac.identity="))) {
  builderFlags.push("-c.mac.identity=null");
}

console.log("[mirage-pack] Building monorepo...");
execFileSync(npmCmd, ["run", "build"], { cwd: root, stdio: "inherit", shell: isWin });

console.log("[mirage-pack] Staging @agy-mirage/core into apps/desktop/node_modules...");
rmSync(stagedCore, { recursive: true, force: true });
mkdirSync(stagedCore, { recursive: true });
cpSync(join(coreSrc, "package.json"), join(stagedCore, "package.json"));
cpSync(join(coreSrc, "dist"), join(stagedCore, "dist"), { recursive: true });

try {
  console.log(`[mirage-pack] Running electron-builder (${builderFlags.join(" ")})...`);
  execFileSync(
    npxCmd,
    ["--yes", "electron-builder", ...builderFlags, "--publish", "never", "--projectDir", "apps/desktop"],
    { cwd: root, stdio: "inherit", shell: isWin },
  );
} finally {
  rmSync(join(desktopDir, "node_modules"), { recursive: true, force: true });
}
