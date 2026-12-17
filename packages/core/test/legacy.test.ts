import { createHash, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { digest, privateFile } from "../src/config/agent-files.js";
import { AgentManager } from "../src/config/agent-manager.js";
import { permittedModel } from "../src/config/client-keys.js";
import { desktopCatalog, desktopRoute, resolveDesktopRoute } from "../src/config/desktop-catalog.js";
import { encrypt, openBundle, sealBundle } from "../src/config/secure-sync.js";

const slots = () => [{ slotId: "chat", displayName: "Chat", maxTokens: 8192, maxOutputTokens: 1024,
  supportsImages: false, targets: [{ upstreamId: "example", model: "demo" }] }];

it("resolves a legacy Desktop alias only for an unambiguous model in the managed catalog", () => {
  const alias = "claude-sonnet-mirage-" + createHash("sha256").update("chat").digest("hex").slice(0,32);
  const grant = { id: "k", name: "desktop", slotIds: ["chat"], allSlots: true as const,
    claudeDesktop: true as const, createdAt: new Date().toISOString() };
  expect(permittedModel(slots(), grant, alias)).toBe("chat");
  expect(permittedModel(slots(), {...grant, claudeDesktop: undefined}, alias)).toBeUndefined();
  expect(permittedModel(slots(), {...grant, allSlots: undefined}, alias)).toBeUndefined();
  expect(permittedModel([], grant, alias)).toBeUndefined();
  expect(resolveDesktopRoute(["chat",alias], alias)).toBeUndefined();
  expect(resolveDesktopRoute(["chat","chat"], alias)).toBeUndefined();
  expect(resolveDesktopRoute(["chat"], alias + "-extra")).toBeUndefined();
  expect(desktopRoute("chat")).toMatch(/^claude-sonnet-dispatch-[0-9a-f]{32}$/);
  expect(() => desktopCatalog([{ model: alias, displayName: "Alias" }], alias)).toThrow("conflict");
});

const appSupport = process.platform === "darwin" ? "Library/Application Support" :
  process.platform === "win32" ? "AppData/Local" : ".config";
it.each([
  ["claude-desktop", appSupport + "/Claude-3p/configLibrary/_meta.json"],
  ["claude", ".claude/settings.json"],
  ["opencode", ".config/opencode/opencode.json"],
  ["pi", ".pi/agent/models.json"],
] as const)("replays the verified %s template while preserving independent preferences", (id, path) => {
  const root = mkdtempSync(join(tmpdir(), "legacy-json-"));
  try {
    const file = join(root, path);
    const options = { home: root, dataDir: join(root, "data"), stateDir: join(root, "state"), port: 22904, slots };
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, '{"preference":"blue"}\n');
    const current = new AgentManager(options);
    expect(current.apply(current.preview({action: "takeover", ids: [id], model: "chat"}).id)[0]?.ok).toBe(true);
    const journal = join(options.stateDir, id + ".json");
    const j = JSON.parse(readFileSync(journal, "utf8"));
    for (const name of Object.keys(j.after)) {
      const live = join(root, name);
      if (!existsSync(live)) continue;
      const old = readFileSync(live, "utf8").replaceAll("dispatch", "mirage").replaceAll("Dispatch", "Mirage");
      writeFileSync(live, old);
      j.after[name] = digest(privateFile(old));
    }
    const original = readFileSync(file, "utf8");
    expect(original).toContain("Mirage");
    const edited = JSON.stringify({...JSON.parse(original), preference: "green"});
    writeFileSync(journal, JSON.stringify(j));
    const upgraded = new AgentManager(options);
    const info = () => upgraded.list().find(a => a.id === id);
    writeFileSync(file, edited.replace("Mirage", "customized"));
    expect(info()?.state).toBe("conflict");
    writeFileSync(file, edited);
    if (id === "pi") {
      const settings = ".pi/agent/settings.json";
      writeFileSync(journal, JSON.stringify({...j, after: {...j.after, [settings]: digest(privateFile("unrelated"))}}));
      expect(info()?.state).toBe("conflict");
      writeFileSync(journal, JSON.stringify(j));
    }
    expect(info()?.preserveEdits).toBe(true);
    expect(upgraded.apply(upgraded.preview({action:"restore",ids:[id]}).id)[0]?.ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({preference: "green"});
  } finally { rmSync(root, {recursive: true, force: true}); }
});

it("authenticates legacy encrypted exports with their original associated data", async () => {
  const phrase = "example fixture passphrase";
  const salt = Buffer.alloc(16, 8);
  const key = scryptSync(phrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const version = "mirage-config-v1";
  const bundle = { version: 1, upstreams: [], routes: [] };
  const saved = { version, salt: salt.toString("hex"), payload: encrypt(bundle, key, version) };
  expect(await openBundle(JSON.stringify(saved), phrase)).toEqual(bundle);
  const current = JSON.parse(await sealBundle(bundle, phrase));
  expect(current.version).toBe("dispatch-config-v1");
  await expect(openBundle(JSON.stringify({...saved, version: current.version}), phrase)).rejects.toThrow();
});

it("reconciles an old owned Codex profile only when the adapter reproduces the original digest", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-codex-"));
  try {
    const dir = ".codex/config.toml";
    const file = join(root, dir);
    const options = {
      home: root, dataDir: join(root, "data"), stateDir: join(root, "state"), port: 22904,
      slots,
    };
    mkdirSync(join(root, ".codex"));
    writeFileSync(file, 'model = "original"\n');
    const current = new AgentManager(options);
    expect(current.apply(current.preview({ action: "takeover", ids: ["codex"], model: "chat" }).id)[0]?.ok).toBe(true);
    const old = readFileSync(file, "utf8").replaceAll("dispatch", "mirage").replaceAll("Dispatch", "Mirage");
    const journal = join(options.stateDir, "codex.json");
    const j = JSON.parse(readFileSync(journal,"utf8"));
    j.after[dir] = digest(privateFile(old));
    writeFileSync(journal, JSON.stringify(j));
    const migrated = new AgentManager(options);
    const info = () => migrated.list().find(a => a.id === "codex");
    const edited = old + '\n[projects."/demo"]\ntrust_level = "trusted"\n';
    writeFileSync(file, edited.replace('name = "Mirage"', 'name = "customized"'));
    expect(info()?.state).toBe("conflict");
    writeFileSync(file, edited);
    expect(info()?.preserveEdits).toBe(true);
    expect(migrated.apply(migrated.preview({action:"restore",ids:["codex"]}).id)[0]?.ok).toBe(true);
    const restored = readFileSync(file, "utf8");
    expect(restored).toContain('model = "original"');
    expect(restored).toContain('trust_level = "trusted"');
    expect(restored).not.toContain("mirage");
    expect(restored).not.toContain("mrg_");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("blocks writes and restores while an old recovery directory may contain a displaced original", async () => {
  const { hasPendingRecovery, protectedRemove, protectedWrite } = await import("../src/config/protected-file.js");
  const root = mkdtempSync(join(tmpdir(), "legacy-recovery-"));
  const file = join(root, "config.toml");
  const holding = join(root, ".config.toml.mirage-recovery");
  try {
    mkdirSync(holding);
    writeFileSync(join(holding, "original"), "before");
    expect(hasPendingRecovery(file)).toBe(true);
    expect(() => protectedWrite(file, undefined, "new")).toThrow("interrupted");
    writeFileSync(file, "live");
    expect(() => protectedWrite(file, "live", "next")).toThrow("interrupted");
    expect(() => protectedRemove(file, "live")).toThrow("interrupted");
    expect(readFileSync(file, "utf8")).toBe("live");
    expect(readFileSync(join(holding, "original"), "utf8")).toBe("before");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
