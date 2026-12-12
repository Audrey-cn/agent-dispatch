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
  rmSync(stagedCore, { recursive: true, force: true });
}
