/** One-time retirement of verifiable desktop integrations. Never execute a legacy command. */
import { legacyQuote as quote, publishedGuide } from "./legacy-guide.js";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  editClientJson, modifyClientJson, parseClientToml, readClientImage, readClientJsonTree, writeClientImage,
} from "@dispatch/core";

export const oldRoot = ".agy-mirage";
export const retirementMarker = ".retired-integrations-v2.json";
const cli = "agent-dispatch";
const sha = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex");
const stat = (name: string) => lstatSync(name, { throwIfNoEntry: false });
const owned = (name: string, dir = false) => {
  const s = stat(name);
  return !!s && (dir ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
    (!process.getuid || (s.uid === process.getuid() && !(s.mode & 0o022)));
};

// Check each component, including the client configuration root. An ancestor
// of the supplied home itself may be a platform alias (e.g. /var on macOS).
function trusted(root: string, ...parts: string[]) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (!owned(path, true)) return false;
  }
  return realpathSync(path) === join(realpathSync(root), ...parts);
}
function smallFile(path: string) {
  if (!owned(path) || lstatSync(path).size > 2 * 1024 * 1024) return;
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8");
  if (Buffer.from(text).equals(bytes)) return text;
}
function json(raw: string) {
  const result = JSON.parse(raw);
  const root = readClientJsonTree(raw);
  if (root?.type !== "object") throw Error("Invalid legacy document");
  function inspect(node: NonNullable<typeof root>) {
    if (node.type === "object") {
      const keys = node.children?.map(pair => pair.children![0]!.value) ?? [];
      if (keys.length !== new Set(keys).size) throw Error("Ambiguous legacy document");
    }
    node.children?.forEach(inspect);
  }
  inspect(root);
  return result;
}
function readRecord(path: string) {
  const text = smallFile(path);
  if (!text) return;
  try { return json(text); } catch { return; }
}
function archiveText(file: string, text: string) {
  if (!stat(file)) writeFileSync(file, text, { mode: 0o600, flag: "wx", flush: true });
  if (smallFile(file) !== text) throw Error("Recovery copy differs");
}
function customRoot(home: string, key: string) {
  if (home !== homedir()) return;
  const root = process.env[key];
  if (!root || !isAbsolute(root) || /^(?:\/\/|\\\\)/.test(root) || /[\p{C}]/u.test(root) ||
      root.split(/[\\/]/).includes("..") || resolve(root) === home || !owned(root, true)) return;
  if (realpathSync(root) === resolve(root)) return root;
}
const clients = [
  ["codex", [".codex"], "CODEX_HOME"], ["claude", [".claude"], "CLAUDE_CONFIG_DIR"],
  ["opencode", [".config", "opencode"], "OPENCODE_CONFIG_DIR"],
  ["antigravity", [".gemini", "antigravity"], ""], ["shared", [".agents"], ""],
] as const;
// Pre-binding guides have no footer. Only use a byte-identical, path-bound
// recovery receipt from the former desktop migrator as evidence.
function originalGuide(archive: string, home: string, path: string, raw: string) {
  if (!raw.includes(join(home, oldRoot, "bin", cli)) || !raw.includes(join(home, oldRoot, "dispatch-project"))) return false;
  const slot = sha(path + "\0" + raw);
  if (!trusted(archive, "client-migration-backup-v1", slot)) {
    return publishedGuide(raw, join(home, oldRoot), () => {
      const project = join(archive, "dispatch-project");
      if (!stat(join(project, "agent.json"))) return null;
      if (!trusted(archive, "dispatch-project")) throw Error("Unsafe project");
      const manifest = readRecord(join(project, "agent.json"));
      if (!manifest?.grants || !/^[a-f0-9]{32}$/.test(manifest.generation)) throw Error("Unknown project");
      const capabilities = Object.keys(manifest.grants).sort();
      if (!manifest.registry_sha256 && !capabilities.length) return { capabilities, routes: [] };
      if (!trusted(project, manifest.generation)) throw Error("Unsafe registry");
      const raw = smallFile(join(project, manifest.generation, "resources.local.json"));
      if (!raw || sha(raw.trim()) !== manifest.registry_sha256) throw Error("Unknown registry");
      const routes = json(raw).profile.routes;
      if (!Array.isArray(routes) || routes.length > 256) throw Error("Unknown routes");
      return {capabilities, routes};
    });
  }
  const dir = join(archive, "client-migration-backup-v1", slot);
  const record = readRecord(join(dir, "restore.json"));
  return record?.version === 1 && record.path === path && record.sha256 === sha(raw) &&
    smallFile(join(dir, "original")) === raw;
}
function boundGuide(archive: string, home: string, client: string, raw: string) {
  const marker = "\n<!-- Mirage managed " + client + " ";
  const at = raw.lastIndexOf(marker);
  if (at < 0 || raw.slice(at) !== marker + sha(raw.slice(0, at)) + " -->\n" ||
      !trusted(archive, "client-grants")) return false;
  const match = /(?:^|[\\/])(codex|claude|opencode|antigravity)-([a-f0-9]{32})\.json/.exec(raw);
  if (match?.[1] !== client) return false;
  const file = client + "-" + match[2] + ".json";
  const path = join(home, oldRoot, "client-grants", file);
  if (!raw.includes("--client-binding " + quote(path) + " ")) return false;
  const info = readRecord(join(archive, "client-grants", file));
  return info?.client === client && info.generation === match[2] && /^[a-f0-9]{64}$/.test(info.grant);
}
function retireGuide(home: string, archive: string, root: string, client: string, id: string) {
  const file = join(root, "skills", cli, "SKILL.md");
  if (!trusted(root, "skills", cli) || !stat(file)) return;
  const raw = smallFile(file);
  if (!raw || !(boundGuide(archive, home, client, raw) || originalGuide(archive, home, file, raw))) return false;
  const dest = join(archive, "retired-guides", id + ".md");
  if (stat(dest) || smallFile(file) !== raw) return false;
  renameSync(file, dest);
  return true;
}

const oldImage = "mirage-image";
const newImage = "dispatch-image";
function imageEntry(entry: any, token: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(entry?.serverUrl);
  return !!token && !!match && Number(match[1]) <= 65535 &&
    isDeepStrictEqual(entry, { serverUrl: entry.serverUrl, headers: { Authorization: "Bearer " + token } });
}
function migrateImageTool(home: string, archive: string, dest: string) {
  if (!trusted(home, ".gemini", "config")) return;
  const dir = join(home, ".gemini", "config");
  const file = "mcp_config.json";
  const before = readClientImage(dir, file);
  if (!before) return;
  const { text } = before;
  const servers = json(text).mcpServers;
  const token = smallFile(join(archive, "mcp.token"))?.trim();
  if (!token || token !== smallFile(join(dest, "mcp.token"))?.trim() || !servers ||
      !Object.hasOwn(servers, oldImage)) return;
  if (!imageEntry(servers[oldImage], token)) return false;
  let next: string;
  if (Object.hasOwn(servers, newImage)) {
    if (!isDeepStrictEqual(servers[oldImage], servers[newImage])) return false;
    next = editClientJson(text, modifyClientJson(text, ["mcpServers", oldImage], undefined, {}));
  } else {
    // Change just this property name. Do not round numbers, normalize line
    // endings or rewrite credentials and settings belonging to other tools.
    const group = readClientJsonTree(text)?.children?.find(p => p.children?.[0]?.value === "mcpServers");
    const key = group?.children?.[1]?.children?.find(p => p.children?.[0]?.value === oldImage)?.children?.[0];
    if (!key) return false;
    next = text.slice(0, key.offset) + JSON.stringify(newImage) + text.slice(key.offset + key.length);
  }
  const expected = json(text);
  expected.mcpServers[newImage] = servers[oldImage];
  delete expected.mcpServers[oldImage];
  if (!isDeepStrictEqual(expected, json(next))) return false;
  archiveText(join(archive, "mcp-config-before-upgrade.json"), text);
  writeClientImage(dir, file, before, { ...before, text: next });
  return true;
}

// Exact public descriptor and instructions emitted by the former image MCP
// server, as cached by both Antigravity clients. Never remove by name alone.
const cacheFiles = {
  "instructions.md": "0ded652aa95df814cd1005519d16cc1841eaf30e2dfe9a431e4258fe10b96b97",
  "mirage_generate_image.json": "7a62b14bd66c1e3f302ad9f71a3a03f5dabff453cb3af053a3474fd863756c17",
};
function retireImageCache(home: string, archive: string, client: string) {
  if (!trusted(home, ".gemini", client, "mcp", oldImage)) return;
  const path = join(home, ".gemini", client, "mcp", oldImage);
  const target = join(archive, client + "-image-cache");
  if (stat(target) || readdirSync(path).length !== Object.keys(cacheFiles).length ||
      !Object.entries(cacheFiles).every(([key, digest]) => sha(smallFile(join(path, key)) ?? "") === digest)) return false;
  const token = smallFile(join(archive, "mcp.token"))?.trim();
  const saved = readRecord(join(archive, "mcp-config-before-upgrade.json"));
  if (!token || !imageEntry(saved?.mcpServers?.[oldImage], token) || !trusted(home, ".gemini", "config")) return false;
  const current = readRecord(join(home, ".gemini", "config", "mcp_config.json"));
  if (!current || Object.hasOwn(current.mcpServers ?? {}, oldImage)) return false;
  renameSync(path, target);
  return true;
}

// The old installer left an exact registration receipt only when creating a
// file or the Claude mcpServers collection. Other installations are ambiguous.
function retireRegistration(home: string, root: string, archive: string, userData: string, host: string, id: string) {
  const claude = host === "claude";
  const file = claude ? ".claude.json" : "config.toml";
  const personal = readRecord(join(archive, "dispatch-personal-key.json"))?.pin;
  const names = ["mirage-dispatch"];
  if (typeof personal === "string" && /^[a-f0-9]{64}$/.test(personal)) names.push("mirage-" + personal.slice(0, 12));
  for (const name of names) {
    const marker = "dispatch-registration-" + sha(JSON.stringify([root, file, name])) + ".json";
    const receipt = readRecord(join(archive, marker));
    if (!receipt || (receipt.newFile !== true && (!claude || receipt.container !== true))) continue;
    if (stat(join(userData, "agent-snapshots", "local", host + ".json"))) return false;
    const before = readClientImage(root, file);
    if (!before || receipt.digest !== sha(before.text)) return false;
    const doc = claude ? json(before.text) :
      parseClientToml(before.text, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
    const key = claude ? "mcpServers" : "mcp_servers";
    if (Object.keys(doc[key] ?? {}).length !== 1) return false;
    const args = name === "mirage-dispatch" ? ["--mcp"] :
      ["--mcp", "--project", join(home, oldRoot, "dispatch-project"), "--pin", personal];
    const {command, type = "stdio", env = {}, ...rest} = doc[key][name] ?? {};
    if (typeof command !== "string" || !isAbsolute(command) ||
        !/[\\/]resources[\\/]dispatch[\\/]mirage-dispatch(?:\.exe)?$/i.test(command) ||
        type !== "stdio" || !isDeepStrictEqual(env, {}) || !isDeepStrictEqual(rest, {args})) return false;
    delete doc[key];
    const empty = Object.keys(doc).length === 0;
    if (receipt.newFile === true && !empty) return false;
    const next = receipt.newFile === true ? null : {
      ...before, text: editClientJson(before.text, modifyClientJson(before.text, [key], undefined, {})),
    };
    if (next && !isDeepStrictEqual(json(next.text), doc)) return false;
    archiveText(join(archive, id + "-registration-before-upgrade"), before.text);
    writeClientImage(root, file, before, next);
    return true;
  }
}

// A migration never depends on access to third-party directories. The receipt
// contains fixed labels only (no paths, filenames supplied by clients or keys).
export function retireIntegrations(home: string, archive: string, dest: string, userData: string) {
  const marker = join(dest, retirementMarker);
  if (stat(marker)) return;
  const retired: string[] = [], preserved: string[] = [];
  function attempt(id: string, run: () => boolean | undefined) {
    try {
      const moved = run();
      if (moved !== undefined) (moved ? retired : preserved).push(id);
    } catch {
      // Includes read-only volumes, symlinks, antivirus locks and concurrent edits.
      preserved.push(id);
    }
  }
  const save = join(archive, "retired-guides");
  attempt("guide-archive", () => {
    if (!stat(save)) mkdirSync(save, { mode: 0o700 });
    return undefined;
  });
  for (const [client, parts, key] of clients) {
    function inspect(root: string, id: string) {
      attempt(id + "-guide", () => trusted(archive, "retired-guides") ?
        retireGuide(home, archive, root, client, id) : undefined);
      if (client === "claude" || client === "codex") {
        const base = id === "claude" ? home : root;
        attempt(id + "-registration", () => retireRegistration(home, base, archive, userData, client, id));
      }
    }
    attempt(client + "-directory", () => {
      const standard = join(home, ...parts);
      if (trusted(home, ...parts)) inspect(standard, client);
      else if (client === "claude") {
        attempt("claude-registration", () => retireRegistration(home, home, archive, userData, client, client));
      }
      const custom = key && customRoot(home, key);
      if (custom && !clients.some(([, rel]) => join(home, ...rel) === custom)) inspect(custom, client + "-custom");
      return undefined;
    });
  }
  attempt("previous-cli", () => {
    const link = join(home, ".local", "bin", cli);
    if (!trusted(home, ".local", "bin") || !stat(link)?.isSymbolicLink()) return;
    const path = resolve(dirname(link), readlinkSync(link));
    const target = join(save, "previous-cli");
    if (path !== join(home, oldRoot, "bin", cli) || !trusted(archive, "retired-guides") || stat(target)) return false;
    renameSync(link, target);
    return true;
  });
  attempt("image-tool", () => migrateImageTool(home, archive, dest));
  for (const client of ["antigravity", "antigravity-cli"]) {
    attempt(client + "-image-cache", () => retireImageCache(home, archive, client));
  }
  archiveText(marker, JSON.stringify({version: 2, retired, preserved}) + "\n");
  if (preserved.length) console.warn("Review preserved integrations in", retirementMarker);
}
