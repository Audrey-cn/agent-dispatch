import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  readClientImage, writeClientImage, privateClientFile, type DispatchSetup, type RegistrationState as State,
  parseClientToml as parseToml,
  editClientJson as applyEdits, modifyClientJson as modify, readClientJsonTree as parseTree,
} from "@agy-mirage/core";
import { createAgentInstallProbe } from "./agent-install.js";

type Host = "claude" | "codex";
type Action = "status" | "add" | "remove";
type Doc = Record<string, unknown>;
type Target = { name: string; command: string; args: string[] };
const win = process.platform === "win32";

function object(value: unknown): Doc {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) throw Error();
  return value as Doc;
}

// The main process rebuilds setup from the installed executable and pinned project.
// Never run the display snippets. Only accept the two stdio forms that Mirage emits.
function targetOf(setup: DispatchSetup): Target {
  if (setup.temporary || !setup.mcp) throw Error();
  const { pin } = setup.project ?? {};
  const name = pin ? "mirage-" + pin.slice(0, 12) : "mirage-dispatch";
  const entries = object(JSON.parse(setup.mcp.json).mcpServers);
  const { command, args } = object(entries[name]);
  if (Object.keys(entries).length !== 1 || typeof command !== "string" || !isAbsolute(command) ||
      !Array.isArray(args) || args[0] !== "--mcp" || [command, ...args].some(s =>
        typeof s !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s))) throw Error();
  if (setup.project ? !pin || !/^[a-f0-9]{64}$/.test(pin) || args.length !== 5 ||
      args[1] !== "--project" || !isAbsolute(args[2]) || args[3] !== "--pin" || args[4] !== pin
      : args.length !== 1) throw Error();
  return { name, command, args };
}

// Finder does not inherit shell startup files. Use the same fixed locations as the
// client detector first. Never use a relative PATH entry or a Windows cmd wrapper.
function executable(home: string, host: Host, isolated: boolean): string | undefined {
  let found: string | undefined;
  const inspect = (path: string) => {
    if (path.endsWith(".app") || (win && !path.endsWith(".exe"))) return;
    const file = realpathSync(path);
    const entry = lstatSync(file);
    if (!entry.isFile()) return;
    if (!win) {
      const parent = lstatSync(dirname(file));
      const owned = (uid: number) => uid === 0 || uid === process.getuid?.();
      if (!(entry.mode & 0o111) || entry.mode & 0o6022 || !owned(entry.uid) ||
          !owned(parent.uid) || parent.mode & 0o002) return;
    }
    found = file;
    return entry;
  };
  if (isolated) {
    try { inspect(join(home, ".local/bin", win ? host + ".exe" : host)); } catch { /* Missing fixture. */ }
    return found;
  }
  createAgentInstallProbe(home, process.platform, inspect)({ id: host, command: host });
  if (found) return found;
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)
    .map(dir => join(dir, win ? host + ".exe" : host));
  if (host === "codex" && process.platform === "darwin") paths.push(
    "/Applications/Codex.app/Contents/Resources/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  );
  for (const path of paths) {
    try { if (inspect(path)) return found; } catch { /* Unavailable launcher. */ }
  }
}

function uniqueKeys(tree: NonNullable<ReturnType<typeof parseTree>>) {
  if (tree.type === "object") {
    const keys = tree.children?.map(pair => pair.children![0]!.value) ?? [];
    if (new Set(keys).size !== keys.length) throw Error();
  }
  tree.children?.forEach(uniqueKeys);
}

function parse(host: Host, text: string): Doc {
  if (host === "codex") return parseToml(text, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
  const doc = object(JSON.parse(text));
  uniqueKeys(parseTree(text)!);
  return doc;
}

function state(host: Host, doc: Doc, target: Target): State {
  const key = host === "claude" ? "mcpServers" : "mcp_servers";
  if (!Object.hasOwn(doc, key)) return "absent";
  const entries = object(doc[key]);
  if (!Object.hasOwn(entries, target.name)) return "absent";
  const current = entries[target.name];
  if (!current || typeof current !== "object" || Array.isArray(current)) return "conflict";
  const { command, args, type = "stdio", env = {}, ...extra } = object(current);
  // A user-adjusted entry (extra flags, environment, transport etc.) is never ours to remove.
  return command === target.command && isDeepStrictEqual(args, target.args) && type === "stdio" &&
    isDeepStrictEqual(env, {}) && Object.keys(extra).length === 0 ? "connected" : "conflict";
}

// Invoke only the CLI's add/remove operations in a disposable profile. Claude also
// writes migration and machine IDs during registration. Never publish those fields.
// Reading files directly avoids 'mcp list/get' starting unrelated servers.
async function stage(host: Host, cli: string, home: string, target: Target, add: boolean, text: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "mirage-registration-"));
  try {
    const claude = host === "claude";
    const config = claude ? ".claude.json" : "config.toml";
    const { name, command, args } = target;
    // Codex edits TOML in place, preserving comments, tables, and non-Mirage entries.
    // Validate the entire semantic delta before committing the resulting text.
    const seed = claude ? JSON.stringify({
      mcpServers: add ? {} : { [name]: { type: "stdio", command, args, env: {} } },
    }) : text;
    writeFileSync(join(dir, config), seed, { mode: 0o600, flag: "wx" });
    const argv = ["mcp", add ? "add" : "remove", ...(claude ? ["-s", "user"] : []), name];
    if (add) argv.push("--", command, ...args);
    const env: NodeJS.ProcessEnv = {
      HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir,
      DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      PATH: [dirname(cli), join(home, ".local/bin"),
        ...(win ? [] : ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"])].join(delimiter),
    };
    for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cli, argv, { cwd: dir, env, stdio: "ignore", shell: false, windowsHide: true,
        timeout: 10000, killSignal: "SIGKILL" });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(Error()));
    });
    const result = readClientImage(dir, config);
    if (!result) throw Error();
    const doc = parse(host, result.text);
    if (state(host, doc, target) !== (add ? "connected" : "absent")) throw Error();
    if (!claude) return result.text;
    const entry = add ? object(doc.mcpServers)[name] : undefined;
    return applyEdits(text, modify(text, ["mcpServers", name], entry, {}));
  } finally { rmSync(dir, { force: true, recursive: true }); }
}

function unrelated(host: Host, doc: Doc, name: string) {
  const key = host === "claude" ? "mcpServers" : "mcp_servers";
  if (Object.hasOwn(doc, key)) {
    const entries = object(doc[key]);
    delete entries[name];
    if (!Object.keys(entries).length) delete doc[key];
  }
  return doc;
}

// Opt-in native smoke runs may only inspect a dedicated, non-linked temporary home.
// Ignore every inherited host config variable, including CODEX_HOME and CLAUDE_CONFIG_DIR.
function smokeHome() {
  const data = process.env.MIRAGE_DATA_DIR;
  if (process.env.MIRAGE_SMOKE_DISPATCH_REGISTRATION !== "1" || !data || !isAbsolute(data)) throw Error();
  const rel = relative(realpathSync(tmpdir()), realpathSync(data));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw Error();
  const home = join(realpathSync(data), "agent-sandbox");
  if (!lstatSync(home).isDirectory()) throw Error();
  return home;
}

export async function registerDispatch(host: Host, setup: DispatchSetup, action: Action, dataDir?: string): Promise<State> {
  try {
    if ((host !== "claude" && host !== "codex") || !["status", "add", "remove"].includes(action)) return "failed";
    const isolated = !!(process.env.MIRAGE_UI_DEV_URL || process.env.MIRAGE_DATA_DIR ||
      process.env.MIRAGE_CONFIG_PATH || process.env.MIRAGE_PORT ||
      Object.keys(process.env).some(k => k.startsWith("MIRAGE_SMOKE_")));
    const home = isolated ? smokeHome() : homedir();
    if (!isAbsolute(home)) return "failed";
    const target = targetOf(setup);
    const cli = executable(home, host, isolated);
    if (!cli) return "missing";
    const claude = host === "claude";
    const custom = claude ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
    const root = !isolated && custom !== undefined ? custom : claude ? home : join(home, ".codex");
    if (!isAbsolute(root)) return "failed";
    const file = claude ? ".claude.json" : "config.toml";
    const before = readClientImage(root, file);
    const text = before?.text ?? (claude ? "{}" : "");
    const doc = parse(host, text);
    const prev = state(host, doc, target);
    const add = action === "add";
    if (action === "status" || prev !== (add ? "absent" : "connected")) return prev;
    // Remember only the shape of a missing file/container, never any host credentials.
    // An existing empty mcpServers object belongs to the user and must be preserved.
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const marker = "dispatch-registration-" + hash(JSON.stringify([root, file, target.name])) + ".json";
    const snapshot = dataDir ? readClientImage(dataDir, marker) : null;
    const owner = !add && snapshot ? JSON.parse(snapshot.text) : undefined;
    const createdContainer = host === "claude" && !Object.hasOwn(doc, "mcpServers");
    let next = await stage(host, cli, home, target, add, text);
    if (!add && owner?.container && host === "claude" &&
        Object.keys(object(doc.mcpServers)).length === 1) {
      next = applyEdits(text, modify(text, ["mcpServers"], undefined, {}));
    }
    const after = parse(host, next);
    if (state(host, after, target) !== (add ? "connected" : "absent") ||
        !isDeepStrictEqual(unrelated(host, doc, target.name), unrelated(host, after, target.name))) return "failed";
    const drop = !add && owner?.newFile === true && owner.digest === hash(text) && !Object.keys(after).length;
    const note = add && dataDir && (!before || createdContainer)
      ? privateClientFile(JSON.stringify({newFile:!before, container:createdContainer, digest:hash(next)})) : null;
    if (add && dataDir) writeClientImage(dataDir, marker, snapshot, note);
    try {
      writeClientImage(root, file, before, drop ? null : before ? { ...before, text: next } : privateClientFile(next));
    } catch (err) {
      if (add && dataDir) writeClientImage(dataDir, marker, note, snapshot);
      throw err;
    }
    if (!add && dataDir && snapshot) writeClientImage(dataDir, marker, snapshot, null);
    return drop ? "absent" : state(host, parse(host, readClientImage(root, file)!.text), target);
  } catch { return "failed"; }
}
