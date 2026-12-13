import { accessSync, constants, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DispatchSetup } from "@agy-mirage/core";

// Only the installation provides these paths. No IPC arguments, shell, host config
// edits, or CLI discovery. Keep the command visible before the user runs it.
export function setupSnippets(
  platform: NodeJS.Platform, arch: string, temporary: boolean, program?: string, wheel?: string,
): DispatchSetup {
  const windows = platform === "win32";
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const setup: DispatchSetup = {terminal: windows ? "powershell" : "shell", temporary};
  if (!temporary && program && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(program)) {
    const command = quote(program) + " --mcp";
    setup.mcp = {
      claude: "claude mcp add -s user mirage-dispatch -- " + command,
      codex: "codex mcp add mirage-dispatch -- " + command,
      json: JSON.stringify({mcpServers: {"mirage-dispatch": {command: program, args: ["--mcp"]}}}, null, 2),
    };
  }
  if (wheel) {
    const uri = pathToFileURL(wheel, {windows}).href;
    // Keep the Intel wheel constraint in sync with scripts/dispatch-build.
    const intel = platform === "darwin" && arch === "x64" ? " --with 'cryptography==48.0.1'" : "";
    setup.cli = "uv tool install --upgrade --python 3.11" + intel + " " + quote("agent-dispatch[mcp] @ " + uri);
  }
  return setup;
}

function available(path: string, mode: number) {
  try {
    if (!lstatSync(path).isFile()) return false;
    accessSync(path, mode);
    return true;
  } catch { return false; }
}

export function dispatchSetup(dir: string): DispatchSetup {
  const temporary = !!(process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE ||
    process.env.PORTABLE_EXECUTABLE_DIR || dir.includes("/AppTranslocation/") || dir.startsWith("/Volumes/"));
  const platform = process.platform;
  const empty = () => setupSnippets(platform, process.arch, temporary);
  if (!isAbsolute(dir)) return empty();
  try {
    if (!lstatSync(dir).isDirectory()) return empty();
    const program = join(dir, platform === "win32" ? "mirage-dispatch.exe" : "mirage-dispatch");
    const wheels = readdirSync(dir).filter(f => /^agent_dispatch-\d+\.\d+\.\d+(?:rc\d+)?-py3-none-any\.whl$/.test(f));
    const wheel = wheels.length === 1 ? join(dir, wheels[0]!) : undefined;
    return setupSnippets(platform, process.arch, temporary,
      available(program, constants.X_OK) ? program : undefined,
      wheel && available(wheel, constants.R_OK) ? wheel : undefined);
  } catch { return empty(); }
}
