import { cpSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(root, "apps", "desktop");
const coreSrc = join(root, "packages", "core");
const stagedCore = join(desktopDir, "node_modules", "@agy-mirage", "core");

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
  throw Error("Build on the target platform and architecture. The bundled Dispatch worker is native.");
}
const hasMacFlag = builderFlags.includes("--mac");
if (hasMacFlag && !builderFlags.some(a => a.startsWith("-c.mac.identity="))) {
  builderFlags.push("-c.mac.identity=null");
}

console.log("[mirage-pack] Building monorepo...");
execFileSync(npmCmd, ["run", "build"], { cwd: root, stdio: "inherit", shell: isWin });

execFileSync(process.execPath, [join(root, "scripts/build-dispatch.mjs")], {cwd: root, stdio: "inherit"});

// The release path exercises the same native candidate before creating any installer.
execFileSync(process.execPath, [join(root, "scripts/smoke-dispatch.mjs")], { cwd: root, stdio: "inherit" });
const smoke = join(root, "scripts/smoke-desktop.cjs");
const smokeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("MIRAGE_SMOKE_")));
const smokeOptions = { cwd: root, stdio: "inherit", env: {...smokeEnv, CI: "true"} };
if (process.platform === "linux" && !process.env.DISPLAY) {
  execFileSync("xvfb-run", ["-a", process.execPath, smoke], smokeOptions);
} else {
  execFileSync(process.execPath, [smoke], smokeOptions);
}

console.log("[mirage-pack] Staging @agy-mirage/core into apps/desktop/node_modules...");
rmSync(stagedCore, { recursive: true, force: true });
mkdirSync(stagedCore, { recursive: true });
cpSync(join(coreSrc, "package.json"), join(stagedCore, "package.json"));
cpSync(join(coreSrc, "dist"), join(stagedCore, "dist"), { recursive: true });

try {
  console.log(`[mirage-pack] Running electron-builder (${builderFlags.join(" ")})...`);
  execFileSync(
    process.execPath,
    [builderCli, ...builderFlags, "--publish", "never", "--projectDir", "apps/desktop"],
    { cwd: root, stdio: "inherit", shell: false },
  );
} finally {
  rmSync(stagedCore, { recursive: true, force: true });
}
