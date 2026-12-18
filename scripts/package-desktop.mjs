import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeNsisUserPath } from "./nsis-path-fix.mjs";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(root, "apps", "desktop");
const coreSrc = join(root, "packages", "core");
const stagedCore = join(desktopDir, "node_modules", "@dispatch", "core");

const args = process.argv.slice(2);
const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";
const require = createRequire(import.meta.url);
const builderManifest = require.resolve("electron-builder/package.json");
const builder = require(builderManifest);
if (builder.version !== "26.0.12") throw Error("Run npm ci with the locked electron-builder version.");
const builderCli = resolve(dirname(builderManifest), builder.bin["electron-builder"]);

const platform = {darwin: "--mac", win32: "--win", linux: "--linux"}[process.platform];
const arch = "--" + process.arch;
const builderFlags = args.length ? args : [platform, arch];
if (!platform || !["--arm64", "--x64"].includes(arch) ||
    builderFlags.some(arg => (/^--(mac|linux|win)$/.test(arg) && arg !== platform) ||
                             (/^--(arm64|x64|ia32|armv7l|universal)$/.test(arg) && arg !== arch))) {
  throw Error("Build on the target platform and architecture.");
}
const hasMacFlag = builderFlags.includes("--mac");
if (hasMacFlag && !builderFlags.some(a => a.startsWith("-c.mac.identity="))) {
  builderFlags.push("-c.mac.identity=null");
}

console.log("[dispatch-pack] Building monorepo...");
execFileSync(npmCmd, ["run", "build"], { cwd: root, stdio: "inherit", shell: isWin });

const smoke = join(root, "scripts/smoke-desktop.cjs");
const smokeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("DISPATCH_SMOKE_")));
const smokeOptions = { cwd: root, stdio: "inherit", env: {...smokeEnv, CI: "true"} };
if (process.platform === "linux" && !process.env.DISPLAY) {
  execFileSync("xvfb-run", ["-a", process.execPath, smoke], smokeOptions);
} else {
  execFileSync(process.execPath, [smoke], smokeOptions);
}

console.log("[dispatch-pack] Staging @dispatch/core into apps/desktop/node_modules...");
rmSync(stagedCore, { recursive: true, force: true });
mkdirSync(stagedCore, { recursive: true });
cpSync(join(coreSrc, "package.json"), join(stagedCore, "package.json"));
cpSync(join(coreSrc, "dist"), join(stagedCore, "dist"), { recursive: true });

const nsisTemplate = join(dirname(require.resolve("app-builder-lib/package.json")), "templates", "nsis", "multiUser.nsh");
const originalNsis = isWin ? readFileSync(nsisTemplate, "utf8") : undefined;
try {
  if (originalNsis !== undefined) writeFileSync(nsisTemplate, safeNsisUserPath(originalNsis));
  console.log(`[dispatch-pack] Running electron-builder (${builderFlags.join(" ")})...`);
  execFileSync(
    process.execPath,
    [builderCli, ...builderFlags, "--publish", "never", "--projectDir", "apps/desktop"],
    { cwd: root, stdio: "inherit", shell: false },
  );
} finally {
  if (originalNsis !== undefined) writeFileSync(nsisTemplate, originalNsis);
  rmSync(stagedCore, { recursive: true, force: true });
}
