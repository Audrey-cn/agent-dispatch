import { cpSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(root, "apps", "desktop");
const coreSrc = join(root, "packages", "core");
const stagedCore = join(desktopDir, "node_modules", "@agy-mirage", "core");

const archArgs = process.argv.slice(2);
const builderArchFlags = archArgs.length ? archArgs : ["--arm64", "--x64"];

console.log("[mirage-pack] Building monorepo...");
execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });

console.log("[mirage-pack] Staging @agy-mirage/core into apps/desktop/node_modules...");
rmSync(stagedCore, { recursive: true, force: true });
mkdirSync(stagedCore, { recursive: true });
cpSync(join(coreSrc, "package.json"), join(stagedCore, "package.json"));
cpSync(join(coreSrc, "dist"), join(stagedCore, "dist"), { recursive: true });

try {
  console.log(`[mirage-pack] Running electron-builder (${builderArchFlags.join(" ")})...`);
  execFileSync(
    "npx",
    [
      "--yes",
      "electron-builder",
      "--mac",
      ...builderArchFlags,
      "--projectDir",
      "apps/desktop",
      "-c.mac.identity=null",
    ],
    { cwd: root, stdio: "inherit" },
  );
} finally {
  rmSync(join(desktopDir, "node_modules"), { recursive: true, force: true });
}
