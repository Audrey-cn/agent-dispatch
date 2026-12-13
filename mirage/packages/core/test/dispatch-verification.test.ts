import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginVerification, cancelVerification, readVerification } from "../src/config/dispatch-verification.js";
import { changeHeadlessAccess, readHeadlessAccess } from "../src/config/headless-access.js";

let dir: string, path: string;
const ttl = 300_000;
const now = 1_800_000_000_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mirage-check-"));
  path = join(dir, "dispatch-verification.json");
  vi.useFakeTimers().setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, {recursive:true, force:true});
});

function receipt(code: string, extra = {}) {
  const {scope, createdAt} = JSON.parse(readFileSync(path, "utf8"));
  const challenge = createHash("sha256").update(code).digest("hex");
  const target = join(dir, `dispatch-verified-${challenge}.json`);
  const data = {source:"cli", agent:"", version:"0.10.0rc3", verifiedAt:Date.now(), createdAt, scope, challenge, ...extra};
  writeFileSync(target, JSON.stringify(data), {mode:0o600});
  return target;
}

it("does nothing on first read, creates a private challenge, and only cancels that code", () => {
  expect(readVerification(dir)).toEqual({});
  expect(readdirSync(dir)).toEqual([]);
  const first = beginVerification(dir), second = beginVerification(dir);
  expect(first.code).toMatch(/^[a-f0-9]{24}$/);
  expect(first.code).not.toEqual(second.code);
  expect(second.expiresAt).toBe(now + ttl);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  cancelVerification(dir, first.code);
  expect(readVerification(dir)).toEqual({pending:second});
  expect(() => cancelVerification(dir, {})).toThrow();
  cancelVerification(dir, second.code);
  expect(readVerification(dir)).toEqual({});
  expect(readHeadlessAccess(dir).configured).toBe(false);
});

it("returns only a matching, timely receipt, keeps it while rechecking and marks it stale after a week", () => {
  const pending = beginVerification(dir);
  receipt(pending.code, {source:"mcp", agent:"codex"});
  const last = {source:"mcp", agent:"codex", verifiedAt:now, stale:false};
  vi.setSystemTime(now + ttl);
  expect(readVerification(dir)).toEqual({last});
  const next = beginVerification(dir);
  expect(readVerification(dir)).toEqual({last, pending:next});
  cancelVerification(dir, next.code);
  expect(readVerification(dir)).toEqual({last});
  vi.setSystemTime(now + 7 * 86_400_000);
  expect(readVerification(dir)).toEqual({last:{...last, stale:true}});
});

it("does not confuse a late previous response with a new one, including after cancel", () => {
  const old = beginVerification(dir);
  const current = beginVerification(dir);
  receipt(old.code);
  expect(readVerification(dir)).toEqual({pending:current});
  receipt(current.code, {agent:"codex"});
  cancelVerification(dir, current.code);
  expect(readVerification(dir)).toEqual({last:{source:"cli", agent:"codex", verifiedAt:now, stale:false}});
});

it("expires pending checks and invalidates both pending and completed checks on permission changes", () => {
  let policy = changeHeadlessAccess(dir, "api", false, readHeadlessAccess(dir));
  beginVerification(dir);
  vi.setSystemTime(now + ttl);
  expect(readVerification(dir)).toEqual({});
  const first = beginVerification(dir);
  receipt(first.code);
  beginVerification(dir);
  policy = changeHeadlessAccess(dir, "enabled", false, policy);
  changeHeadlessAccess(dir, "enabled", true, policy);
  expect(readVerification(dir)).toEqual({last:{source:"cli", agent:"", verifiedAt:now + ttl, stale:true}});
});

it.each([{source:"user"}, {agent:"custom text"}, {version:"secret"}, {verifiedAt:now-1},
  {verifiedAt:now+1}, {verifiedAt:now+ttl}, {scope:"a".repeat(64)}, {challenge:"b".repeat(64)}, {prompt:"private"}])(
  "rejects a malformed or unrelated receipt %#", extra => {
    const first = beginVerification(dir);
    receipt(first.code, extra);
    expect(() => readVerification(dir)).toThrow();
  });

it.skipIf(process.platform === "win32")("rejects symlinked state and receipts", () => {
  const pending = beginVerification(dir);
  const file = receipt(pending.code);
  rmSync(file);
  symlinkSync(path, file);
  expect(() => readVerification(dir)).toThrow();
  rmSync(path);
  symlinkSync(join(dir, "missing"), path);
  expect(() => readVerification(dir)).toThrow();
  expect(() => beginVerification(dir)).toThrow();
});

it("discards the raw code after a return and permits checking again if its receipt was removed", () => {
  const pending = beginVerification(dir);
  const file = receipt(pending.code);
  expect(readVerification(dir).last?.stale).toBe(false);
  for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file), "utf8")).not.toContain(pending.code);
  rmSync(file);
  expect(readVerification(dir)).toEqual({});
  const next = beginVerification(dir);
  receipt(next.code);
  expect(readVerification(dir).last?.stale).toBe(false);
});

it("does not forward corrupt local file text to the panel", () => {
  const first = beginVerification(dir);
  const target = receipt(first.code);
  writeFileSync(target, "private text");
  expect(() => readVerification(dir)).toThrow(/^Invalid Dispatch verification$/);
});

it("uses Python's portable Windows scope while retaining an independent desktop generation", async () => {
  const {windowsScope} = await import("../src/config/dispatch-verification.js");
  const file = {mtimeNs:1_800_000_000_123_456_700n, ino:42n};
  const policy = {enabled:false, api:true, agents:false};
  const scope = windowsScope("C:/Users/Ada/../测试/.AGY-MIRAGE/", file, policy);
  expect(scope.split(":")[0]).toBe("ad48286e07349f882a5eb785915ec02cd0615cb6fc7dc39e92ec13ffedc95527");
  const changed = windowsScope("c:/users/测试/.agy-mirage", {...file, ino:43n}, policy);
  expect(changed.split(":")[0]).toBe(scope.split(":")[0]);
  expect(changed).not.toBe(scope);
});

it.each(["mcp","cli"])("writes canonical Python-compatible %s project challenges and preserves the binding on reread", source => {
  for (const value of ["", "A".repeat(64), "ab", {}, null]) {
    expect(() => beginVerification(dir, value)).toThrow();
  }
  const project = "b".repeat(64);
  const pending = beginVerification(dir, project);
  expect(readVerification(dir)).toEqual({pending});
  const bytes = readFileSync(path, "utf8");
  const data = JSON.parse(bytes);
  expect(bytes).toBe(JSON.stringify(data, Object.keys(data).sort()));
  receipt(pending.code, {source, project});
  const last = {source, agent:"", verifiedAt:now, stale:false, project};
  expect(readVerification(dir)).toEqual({last});
  expect(readVerification(dir)).toEqual({last});
});

it.each([{source:"mcp"}, {source:"mcp", project:"c".repeat(64)}, {source:"cli", project:"c".repeat(64)}])(
  "rejects missing or unrelated project evidence %#", extra => {
    receipt(beginVerification(dir, "b".repeat(64)).code, extra);
    expect(() => readVerification(dir)).toThrow();
  });
