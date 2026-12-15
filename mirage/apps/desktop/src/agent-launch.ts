import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { AgentLaunchHandle, AgentLaunchRequest } from "@agy-mirage/core";
import { agentCommandCandidates } from "./agent-install.js";
import { shellQuote } from "./dispatch-setup.js";
import { trustedExecutable } from "./dispatch-executable.js";

type Spawn = typeof spawn;

function trustLaunchTarget(candidate: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") {
    // npm installs most Windows CLIs as .cmd shims. They run through cmd.exe.
    if (!/\.(?:exe|cmd)$/i.test(candidate) || !win32.isAbsolute(candidate)) return undefined;
    try {
      const file = realpathSync(candidate);
      return lstatSync(file).isFile() ? file : undefined;
    } catch { return undefined; }
  }
  return trustedExecutable(candidate)?.file;
}

export function resolveLaunchExecutable(
  home: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  trust: (candidate: string, platform: NodeJS.Platform) => string | undefined = trustLaunchTarget,
): string | undefined {
  for (const candidate of agentCommandCandidates(home, { command }, platform)) {
    const trusted = trust(candidate, platform);
    if (trusted) return trusted;
  }
}

function launchEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  // Electron sets these for child helpers; a Node-based client must start normally.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return env;
}

function childExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
}

function writeTerminalScript(executable: string, args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "mirage-launch-"));
  chmodSync(dir, 0o700);
  const script = join(dir, "launch.command");
  const started = join(dir, "started");
  const done = join(dir, "done");
  const quote = (value: string) => shellQuote(value, false);
  const command = [quote(executable), ...args.map(quote)].join(" ");
  // Terminal inherits the launcher's environment. The script carries no credential.
  writeFileSync(script,
    `#!/bin/sh\ncd "$HOME" || exit 1\n: > ${quote(started)}\n` +
    `finish() {\n  status=$?\n  trap - 0 HUP INT TERM\n  rm -f ${quote(script)}\n` +
    `  printf '%s' "$status" > ${quote(done)}\n  exit "$status"\n}\n` +
    `trap finish 0 HUP INT TERM\n${command}\n`,
    { mode: 0o700 });
  return { dir, script, started, done };
}

function scriptedLaunch(
  executable: string,
  args: string[],
  spawnTerminal: (script: string) => ChildProcess,
): AgentLaunchHandle {
  const { dir, script, started, done } = writeTerminalScript(executable, args);
  return { exited: new Promise<void>((resolve, reject) => {
    let settled = false;
    // Assigned after spawn so an early finish() can still observe undefined.
    // eslint-disable-next-line prefer-const
    let timer: NodeJS.Timeout | undefined;
    const deadline = Date.now() + 60_000;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort after exit. */ }
      if (error) reject(error); else resolve();
    };
    let child: ChildProcess;
    try {
      child = spawnTerminal(script);
    } catch (error) {
      finish(error);
      return;
    }
    child.once("error", error => finish(error));
    child.once("exit", code => { if (code && code !== 0) finish(Error("failed")); });
    timer = setInterval(() => {
      if (existsSync(done)) finish();
      else if (!existsSync(started) && Date.now() >= deadline) finish(Error("failed"));
    }, 250);
    timer.unref?.();
  }) };
}

function launchMac(executable: string, args: string[], env: NodeJS.ProcessEnv, spawnProcess: Spawn): AgentLaunchHandle {
  return scriptedLaunch(executable, args, script =>
    spawnProcess("/usr/bin/open", ["-n", "-a", "Terminal", script], { env, stdio: "ignore", shell: false }));
}

function quoteWindowsArg(value: string): string {
  if (!/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1") + '"';
}

function cmdSafe(value: string) {
  // cmd.exe expands % and interprets metacharacters even around quoted paths.
  return !/[\0\r\n"%&|<>^()!]/.test(value);
}

export function windowsShimArgs(executable: string, args: string[]): string[] {
  if (!cmdSafe(executable) || args.some(arg => !cmdSafe(arg))) throw Error("unsafe");
  const command = ['"' + executable + '"', ...args.map(quoteWindowsArg)].join(" ");
  // /s strips the outer quotes, leaving the quoted executable path for cmd.
  return ["/d", "/s", "/c", '"' + command + '"'];
}

function launchWindows(executable: string, args: string[], env: NodeJS.ProcessEnv, home: string, spawnProcess: Spawn): AgentLaunchHandle {
  const shim = /\.cmd$/i.test(executable);
  const program = shim ? (process.env.ComSpec || "cmd.exe") : executable;
  const argv = shim ? windowsShimArgs(executable, args) : args;
  // A detached console process opens its own visible console window.
  const child = spawnProcess(program, argv, {
    env, cwd: home, detached: true, stdio: "ignore", shell: false, windowsHide: false,
    windowsVerbatimArguments: shim,
  });
  child.unref();
  return { exited: childExit(child) };
}

function linuxTerminal() {
  const terminals: [string, (script: string) => string[]][] = [
    ["/usr/bin/x-terminal-emulator", script => ["-e", script]],
    ["/usr/bin/gnome-terminal", script => ["--", script]],
    ["/usr/bin/konsole", script => ["-e", script]],
    ["/usr/bin/xfce4-terminal", script => ["-x", script]],
    ["/usr/bin/xterm", script => ["-e", script]],
  ];
  for (const [terminal, args] of terminals) {
    if (existsSync(terminal) && trustedExecutable(terminal)) return { terminal, args };
  }
}

function launchLinux(executable: string, args: string[], env: NodeJS.ProcessEnv, home: string, spawnProcess: Spawn): AgentLaunchHandle {
  const terminal = linuxTerminal();
  if (!terminal) throw Error("unsupported");
  return scriptedLaunch(executable, args, script => {
    const child = spawnProcess(terminal.terminal, terminal.args(script), {
      env, cwd: home, detached: true, stdio: "ignore", shell: false,
    });
    child.unref();
    return child;
  });
}

export function canLaunchAgent(home: string, command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!resolveLaunchExecutable(home, command, platform)) return false;
  return platform === "darwin" || platform === "win32" || !!linuxTerminal();
}

export function createAgentLauncher(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  spawnProcess: Spawn = spawn,
  resolve: (home: string, command: string, platform: NodeJS.Platform) => string | undefined = resolveLaunchExecutable,
): (request: AgentLaunchRequest) => AgentLaunchHandle {
  return request => {
    const executable = resolve(home, request.command, platform);
    if (!executable) throw Error("missing");
    const env = launchEnv(request.env);
    if (platform === "darwin") return launchMac(executable, request.args, env, spawnProcess);
    if (platform === "win32") return launchWindows(executable, request.args, env, home, spawnProcess);
    return launchLinux(executable, request.args, env, home, spawnProcess);
  };
}
