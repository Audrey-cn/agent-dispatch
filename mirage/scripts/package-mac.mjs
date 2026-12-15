// Legacy entrypoint; the shared packager builds and verifies a native worker.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

execFileSync(process.execPath, [
  fileURLToPath(new URL("./package-desktop.mjs", import.meta.url)),
  "--mac",
  ...process.argv.slice(2),
], { stdio: "inherit" });
