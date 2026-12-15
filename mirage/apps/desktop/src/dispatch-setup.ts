import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DispatchSetup } from "@agy-mirage/core";

// Only the installed executable and the native picker supply paths. No shell execution or
// edits to the calling agent's profile. Each project has a distinct MCP server name.
type Project = NonNullable<DispatchSetup["project"]> & { root: string };
export const safePath = (s: string, windows: boolean) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) &&
  !(windows && /[\u2018-\u201f]/u.test(s));

export function shellQuote(value: string, windows = process.platform === "win32"): string {
  return "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
}

export function cliInvocation(platform: NodeJS.Platform, program: string): string {
  const windows = platform === "win32";
  if (!safePath(program, windows)) throw Error("Invalid connection path");
  return (windows ? "& " : "") + shellQuote(program, windows);
}

export function setupSnippets(
  platform: NodeJS.Platform, arch: string, temporary: boolean, program?: string, wheel?: string, project?: Project,
): DispatchSetup {
  const windows = platform === "win32";
  const quote = (value: string) => shellQuote(value, windows);
  const setup: DispatchSetup = {terminal: windows ? "powershell" : "shell", temporary};
  if (!temporary && program && safePath(program, windows)) {
    const invocation = cliInvocation(platform, program);
    const args = ["--mcp"];
    let name = "mirage-dispatch";
    let command = quote(program) + " --mcp";
    if (project) {
      if (!safePath(project.root, windows) || !/^[a-f0-9]{64}$/.test(project.pin)) throw Error("Invalid project");
      const {root, ...info} = project;
      setup.project = info;
      name = "mirage-" + project.pin.slice(0, 12);
      args.push("--project", root, "--pin", project.pin);
      const binding = " --project " + quote(root) + " --pin " + project.pin;
      command += binding;
      setup.call = invocation + " --call" + binding;
    }
    setup.wizard = invocation + " --init-project";
    setup.mcp = {
      claude: "claude mcp add -s user " + name + " -- " + command,
      codex: "codex mcp add " + name + " -- " + command,
      json: JSON.stringify({mcpServers: {[name]: {command: program, args}}}, null, 2),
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

export function dispatchSetup(dir: string, project?: Project): DispatchSetup {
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
      wheel && available(wheel, constants.R_OK) ? wheel : undefined, project);
  } catch { return empty(); }
}

// Inspection is read-only. Never accept a path from a renderer or use its working directory.
export async function projectSetup(dir: string, selected: string, personal = false): Promise<DispatchSetup> {
  const program = join(dir, process.platform === "win32" ? "mirage-dispatch.exe" : "mirage-dispatch");
  if (!isAbsolute(selected) || !dispatchSetup(dir).mcp) throw Error("Project unavailable");
  const raw = await new Promise<string>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["HOME","USERPROFILE","SystemRoot","WINDIR","TEMP","TMP","TMPDIR","LANG","LC_ALL"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    execFile(program, ["--inspect-project", selected],
      {env, cwd:dir, encoding:"utf8", windowsHide:true, timeout:15000, maxBuffer:65536},
      (error, stdout) => error ? reject(Error("Project unavailable")) : resolve(stdout));
  });
  const {root, pin, capabilities, external, attemptLimit} = JSON.parse(raw);
  const valid = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 132 &&
    list.every(x => typeof x === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(x));
  if (typeof root !== "string" || !isAbsolute(root) || typeof pin !== "string" ||
      !valid(capabilities) || !valid(external) || !external.every(x => capabilities.includes(x))) {
    throw Error("Invalid project");
  }
  const name = basename(root) === ".agent-dispatch" ? basename(dirname(root)) : basename(root);
  const setup = dispatchSetup(dir, {root, name, pin, capabilities, external});
  if (!setup.mcp || !setup.project) throw Error("Project unavailable");
  if (personal && Number.isSafeInteger(attemptLimit) && attemptLimit > 0 && attemptLimit <= 1000) {
    setup.attemptLimit = attemptLimit;
  }
  return {...setup, personal};
}
