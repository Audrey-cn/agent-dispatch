// Legacy entrypoint; the shared packager verifies the desktop gateway.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

execFileSync(process.execPath, [
  fileURLToPath(new URL("./package-desktop.mjs", import.meta.url)),
  "--mac",
  ...process.argv.slice(2),
], { stdio: "inherit" });
