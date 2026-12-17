import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { upgradeGateway } from "../../../apps/desktop/src/gateway-migration.js";

let home: string;
const path = (name: string) => join(home, name);
const old = ".agy-mirage/", current = ".dispatch/", archive = ".dispatch-archive-v1/";
const text = (name: string) => readFileSync(path(name), "utf8");
function put(name: string, value = "{}") {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(path(name), value, { mode: 0o600 });
}
function upgrade() { upgradeGateway(home, path("apps"), path("apps/current")); }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "upgrade-"));
  put(old+"routes.json", '{"slots":[]}');
  put(old+"desktop-prefs.json", '{"autoTakeoverOnLaunch":true,"dispatchAPI":true,"autoLaunch":true}');
  put(old+"dispatch-clients.json", '{"clients":{"antigravity":{"mode":"dispatch"}}}');
  put(old+"dispatch-project/jobs.sqlite3","offline history");
});
afterEach(() => rmSync(home, { recursive:true, force:true }));

it("preserves only gateway data and local recovery, and never promotes a dispatch grant", () => {
  const files = ["desktop-version.txt", "upstreams.json", "usage-budget.json", "usage-stats.json", "bridge-session.json",
    "vault.token", "backups/previous.ref", "versions/123.sealed", "client-keys/"+"1".repeat(24)+".json"];
  for (const name of files) put(old+name, "original "+name);
  put("apps/@agy-mirage/desktop/agent-snapshots/local/codex.json", "snapshot");
  put(old+"client-grants/old.json");
  upgrade();
  for (const name of files) expect(text(current+name)).toEqual("original "+name);
  expect(text("apps/current/agent-snapshots/local/codex.json")).toEqual("snapshot");
  expect(JSON.parse(text(current+"desktop-prefs.json"))).toEqual({autoTakeoverOnLaunch:false,autoLaunch:true});
  for (const name of ["dispatch-project", "dispatch-clients.json", "client-grants", "bin"])
    expect(existsSync(path(current+name))).toBe(false);
  expect(text(archive+"dispatch-project/jobs.sqlite3")).toBe("offline history");
  put(current+"routes.json","edited");
  upgrade();
  expect(text(current+"routes.json")).toBe("edited");
});
it("only archives unmodified signed guides and a symlink to the managed executable", () => {
  const guide = ".codex/skills/agent-dispatch/SKILL.md";
  const raw = binding("codex");
  put(guide,raw);
  const custom = ".claude/skills/agent-dispatch/SKILL.md";
  put(custom,raw.replace("codex","claude")+"edit");
  put(".local/bin/unchanged");
  if (process.platform !== "win32") symlinkSync(path(old+"bin/agent-dispatch"),path(".local/bin/agent-dispatch"));
  upgrade();
  expect(text(archive+"retired-guides/codex.md")).toBe(raw);
  expect(text(custom)).toContain("edit");
  expect(existsSync(path(guide))).toBe(false);
});
it("migrates only the local token-matched image tool and preserves unrelated MCP entries", () => {
  const config = ".gemini/config/mcp_config.json";
  const entry = {serverUrl:"http://127.0.0.1:18765/mcp",headers:{Authorization:"Bearer fake"}};
  put(old+"mcp.token","fake");
  put(config,JSON.stringify({mcpServers:{"mirage-image":entry,other:{ok:true}}}));
  upgrade();
  expect(JSON.parse(text(config))).toEqual({mcpServers:{"dispatch-image":entry,other:{ok:true}}});
  expect(text(archive+"mcp-config-before-upgrade.json")).toContain("mirage-image");
});
it("does not overwrite a different gateway, a custom tool or a user executable", () => {
  put(current+"routes.json","keep");
  put(".local/bin/agent-dispatch","independent");
  const config = ".gemini/config/mcp_config.json";
  put(old+"mcp.token","fake");
  put(config,'{"mcpServers":{"mirage-image":{"command":"custom"}}}');
  expect(upgrade).toThrow(/Both gateway/);
  expect(text(current+"routes.json")).toBe("keep");
  renameSync(path(current),path("other"));
  upgrade();
  expect(text(config)).toContain("custom");
  expect(text(".local/bin/agent-dispatch")).toBe("independent");
});
it.skipIf(process.platform==="win32")("rejects symlinked upstream data before touching either root", () => {
  put("secret");
  symlinkSync(path("secret"),path(old+"upstreams.json"));
  expect(upgrade).toThrow();
  expect(existsSync(path(current))).toBe(false);
  expect(text(old+"routes.json")).toBe('{"slots":[]}');
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function binding(client: string) {
  const generation = "a".repeat(32);
  const grant = old+"client-grants/"+client+"-"+generation+".json";
  put(grant,JSON.stringify({client, generation, grant:"b".repeat(64)}));
  const quote = process.platform === "win32" || !/^[a-zA-Z0-9_@%+=:,./-]+$/.test(path(grant));
  const arg = quote ? "'" + path(grant) + "'" : path(grant);
  const body = "test --client-binding " + arg + " --project fixture\n";
  return body+"\n<!-- Mirage managed "+client+" "+digest(body)+" -->\n";
}
const receipt = current+".retired-integrations-v2.json";
const guideName = "/skills/agent-dispatch/SKILL.md";
const imageConfig = ".gemini/config/mcp_config.json";
const imageEntry = {serverUrl:"http://127.0.0.1:18765/mcp",headers:{Authorization:"Bearer fake"}};
function cache(client: string) {
  const root = ".gemini/"+client+"/mcp/mirage-image/";
  const prompt = {description:"Detailed English or Chinese text description of the image to generate.",type:"string"};
  put(root+"instructions.md",'Use `mirage_generate_image` directly via `call_mcp_tool` with `Arguments: {"prompt": "..."}` when running under Mirage custom gateway mode (where built-in `image-generator` is unavailable). In official native Antigravity mode, prefer the built-in `image-generator`.');
  put(root+"mirage_generate_image.json",JSON.stringify({
    name:"mirage_generate_image",
    description:"Generate an image from a text prompt using the image model configured in Mirage (e.g. Agnes AI, FLUX, Gemini, OpenAI) and save it to disk. Use this directly when running in Mirage custom gateway mode (where built-in `image-generator` is unavailable); in official native Antigravity mode, prefer the built-in `image-generator`.",
    parameters:{properties:{prompt},required:["prompt"],type:"object"},
  }));
  return root;
}
it("retires all four client-bound guides and the exact shared copy with a legacy recovery receipt", () => {
  const targets = {codex:".codex",claude:".claude",opencode:".config/opencode",antigravity:".gemini/antigravity"};
  for (const [client,root] of Object.entries(targets)) put(root+guideName,binding(client));
  const file = ".agents"+guideName;
  const raw = "legacy "+path(old+"bin/agent-dispatch")+" "+path(old+"dispatch-project");
  const slot = old+"client-migration-backup-v1/"+digest(path(file)+"\0"+raw)+"/";
  put(file,raw);
  put(slot+"restore.json",JSON.stringify({version:1,path:path(file),sha256:digest(raw),mode:384}));
  put(slot+"original",raw);
  put(".agents/skills/agent-dispatch/own.txt","mine");
  upgrade();
  for (const [client, root] of Object.entries(targets)) {
    expect(existsSync(path(root+guideName))).toBe(false);
    expect(text(archive+"retired-guides/"+client+".md")).toContain("Mirage managed "+client);
  }
  expect(text(archive+"retired-guides/shared.md")).toEqual(raw);
  expect(text(".agents/skills/agent-dispatch/own.txt")).toBe("mine");
  expect(text(receipt)).not.toContain(home);
});
it("keeps stale or mismatched bindings, custom guides and unrelated launchers", () => {
  const raw = binding("codex");
  put(".codex"+guideName,raw);
  put(old+"client-grants/codex-"+"a".repeat(32)+".json",'{"client":"other"}');
  put(".claude"+guideName,binding("claude")+"edited");
  put(".agents"+guideName,"unrelated");
  put(".local/bin/agent-dispatch","original");
  put("Library/LaunchAgents/com.audrey.agy-mirage.collect-reports.plist","private");
  upgrade();
  expect(text(".codex"+guideName)).toBe(raw);
  expect(text(".claude"+guideName)).toContain("edited");
  expect(text(".agents"+guideName)).toBe("unrelated");
  expect(text(".local/bin/agent-dispatch")).toBe("original");
  expect(text("Library/LaunchAgents/com.audrey.agy-mirage.collect-reports.plist")).toBe("private");
});
it("archives both known image caches and changes only the name in the live MCP document", () => {
  put(old+"mcp.token","fake\n");
  const raw = '{\r\n "mcpServers": {"mirage-image":'+JSON.stringify(imageEntry)+'}, "large": 12345678901234567891\r\n}';
  put(imageConfig,raw);
  const roots = ["antigravity","antigravity-cli"].map(cache);
  upgrade();
  expect(text(imageConfig)).toEqual(raw.replace('"mirage-image"', '"dispatch-image"'));
  expect(text(archive+"mcp-config-before-upgrade.json")).toBe(raw);
  for(const [i,client] of ["antigravity","antigravity-cli"].entries()) {
    expect(existsSync(path(roots[i]!))).toBe(false);
    expect(text(archive+client+"-image-cache/instructions.md")).toContain("mirage_generate_image");
  }
});
it("protects duplicate JSON keys, edited descriptors and mixed user caches", () => {
  put(old+"mcp.token","fake");
  const raw = '{"mcpServers":{},"mcpServers":{"mirage-image":'+JSON.stringify(imageEntry)+'}}';
  put(imageConfig,raw);
  const folder = cache("antigravity");
  put(folder+"own.json");
  const cli = cache("antigravity-cli");
  put(cli+"instructions.md","edited");
  upgrade();
  expect(text(imageConfig)).toBe(raw);
  expect(text(folder+"own.json")).toBe("{}");
  expect(text(cli+"instructions.md")).toBe("edited");
});
it("finishes cleanup once for 1.0 users without replaying login preferences, snapshots or restoring credentials", () => {
  put("apps/Mirage/agent-snapshots/local/codex.json","old");
  put(old+"mcp.token","fake");
  put(imageConfig,JSON.stringify({mcpServers:{"mirage-image":imageEntry}}));
  const raw = binding("codex");
  upgrade();
  unlinkSync(path(receipt));
  const root = cache("antigravity");
  const conflict = cache("antigravity-cli");
  put(conflict+"own.json");
  put(".codex"+guideName,raw);
  put(current+"routes.json","new-routes");
  put(current+"desktop-prefs.json","new-preferences");
  put("apps/current/agent-snapshots/local/codex.json","new-snapshot");
  upgrade();
  expect(existsSync(path(root))).toBe(false);
  expect(text(conflict+"own.json")).toBe("{}");
  expect(existsSync(path(".codex"+guideName))).toBe(false);
  expect(text(current+"routes.json")).toBe("new-routes");
  expect(text(current+"desktop-prefs.json")).toBe("new-preferences");
  expect(text("apps/current/agent-snapshots/local/codex.json")).toBe("new-snapshot");
  const report = text(receipt);
  put(".codex"+guideName,raw);
  upgrade();
  expect(text(receipt)).toBe(report);
  expect(text(".codex"+guideName)).toBe(raw);
});
it("recognises early 1.0 receipts that predate the desktop version file without relaxing gateway checks", () => {
  upgrade();
  unlinkSync(path(receipt));
  unlinkSync(path(current+".upgrade-proof-v2.json"));
  put(archive+"desktop-version.txt","0.6.4");
  put(current+"routes.json","current");
  put(archive+"routes.json","changed");
  upgrade();
  expect(existsSync(path(receipt))).toBe(false);
  put(archive+"routes.json",'{"slots":[]}');
  upgrade();
  expect(existsSync(path(receipt))).toBe(true);
  expect(text(current+"routes.json")).toBe("current");
});
it("honours the first-generation pending hash only for upgrades with no v2 proof", () => {
  upgrade();
  renameSync(path(current+".upgraded-v1"),path(current+".upgrade-pending"));
  put(archive+"desktop-version.txt","0.6.4");
  expect(upgrade).toThrow(/Legacy gateway changed/);
  unlinkSync(path(current+".upgrade-proof-v2.json"));
  upgrade();
  expect(existsSync(path(current+".upgraded-v1"))).toBe(true);
});
it("rejects a changed legacy source after interruption and recovers safely from the original snapshot", () => {
  upgrade();
  renameSync(path(current+".upgraded-v1"),path(current+".upgrade-pending"));
  renameSync(path(archive),path(old));
  put(old+"routes.json","newer");
  expect(upgrade).toThrow(/Legacy gateway changed/);
  expect(text(old+"routes.json")).toBe("newer");
  put(old+"routes.json",'{"slots":[]}');
  upgrade();
  expect(existsSync(path(current+".upgrade-pending"))).toBe(false);
  expect(text(current+".upgraded-v1")).toMatch(/^[a-f0-9]{64}$/);
});

function registered(host: "codex"|"claude") {
  const root = host === "codex" ? path(".codex") : home;
  const file = host === "codex" ? "config.toml" : ".claude.json";
  const name = "mirage-dispatch";
  const command = path("Mirage.app/Contents/Resources/dispatch/mirage-dispatch");
  const raw = host === "codex" ? '[mcp_servers.mirage-dispatch]\ncommand = '+JSON.stringify(command)+'\nargs = ["--mcp"]\n' :
    JSON.stringify({flags:{on:true},mcpServers:{[name]:{type:"stdio", command,args:["--mcp"],env:{}}}});
  const rel = host === "codex" ? ".codex/config.toml" : file;
  put(rel,raw);
  put(old+"dispatch-registration-"+digest(JSON.stringify([root,file,name]))+".json", JSON.stringify({
    newFile:host==="codex",container:host==="claude",digest:digest(raw),
  }));
  return {rel,raw};
}
it("retires owned stdio registrations using exact installation receipts and preserves unrelated settings", () => {
  const codex = registered("codex");
  const claude = registered("claude");
  upgrade();
  expect(existsSync(path(codex.rel))).toBe(false);
  expect(text(archive+"codex-registration-before-upgrade")).toBe(codex.raw);
  expect(JSON.parse(text(claude.rel))).toEqual({flags:{on:true}});
  expect(text(archive+"claude-registration-before-upgrade")).toBe(claude.raw);
});
it("does not invalidate a live gateway snapshot or overwrite post-registration edits", () => {
  const codex = registered("codex");
  const claude = registered("claude");
  put("apps/agy-mirage/agent-snapshots/local/codex.json","snapshot");
  put(claude.rel,claude.raw+"\n");
  upgrade();
  expect(text(codex.rel)).toBe(codex.raw);
  expect(text(claude.rel)).toBe(claude.raw+"\n");
  expect(text("apps/current/agent-snapshots/local/codex.json")).toBe("snapshot");
});
it("rejects mismatched recovery profiles before moving the old root and accepts identical recoveries", () => {
  put("apps/@agy-mirage/desktop/agent-snapshots/local/claude.json","first");
  put("apps/Mirage/agent-snapshots/local/claude.json","second");
  expect(upgrade).toThrow(/Conflicting client recovery/);
  expect(text(old+"routes.json")).toBe('{"slots":[]}');
  expect(existsSync(path(current))).toBe(false);
  put("apps/Mirage/agent-snapshots/local/claude.json","first");
  upgrade();
  expect(text("apps/current/agent-snapshots/local/claude.json")).toBe("first");
});
it("rejects destination drift after publication and before an interrupted upgrade is committed", () => {
  upgrade();
  renameSync(path(current+".upgraded-v1"),path(current+".upgrade-pending"));
  put(current+"routes.json","edited during interruption");
  expect(upgrade).toThrow(/Pending gateway/);
  expect(text(current+"routes.json")).toBe("edited during interruption");
  expect(text(archive+"routes.json")).toBe('{"slots":[]}');
});
it.skipIf(process.platform==="win32")("never traverses a client directory symlink", () => {
  const raw = binding("codex");
  put("elsewhere"+guideName,raw);
  symlinkSync(path("elsewhere"),path(".codex"));
  upgrade();
  expect(text("elsewhere"+guideName)).toBe(raw);
});
