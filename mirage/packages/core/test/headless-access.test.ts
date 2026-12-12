import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { changeHeadlessAccess, readHeadlessAccess } from "../src/config/headless-access.js";

let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mirage-policy-"));
  path = join(dir, "dispatch-access.json");
});
afterEach(() => rmSync(dir, { recursive:true, force:true }));

it("keeps standalone permissions and persists just the four shared fields", () => {
  const initial = readHeadlessAccess(dir);
  expect(initial).toEqual({version:1, configured:false, enabled:true, api:true, agents:true});
  const noAPI = changeHeadlessAccess(dir, "api", false, initial);
  expect(noAPI).toEqual({...initial, configured:true, api:false});
  const paused = changeHeadlessAccess(dir, "enabled", false, noAPI);
  expect(changeHeadlessAccess(dir, "enabled", true, paused)).toEqual(noAPI);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({version:1, enabled:true, api:false, agents:true});
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("does not overwrite a concurrent change or accept unexpected IPC arguments", () => {
  const initial = readHeadlessAccess(dir);
  const current = changeHeadlessAccess(dir, "agents", false, initial);
  expect(() => changeHeadlessAccess(dir, "api", false, initial)).toThrow(/changed/);
  expect(() => changeHeadlessAccess(dir, "version", true, current)).toThrow();
  expect(() => changeHeadlessAccess(dir, "agents", 1, current)).toThrow();
  expect(readHeadlessAccess(dir)).toEqual(current);
});

it.each(["", "null", "1".repeat(4097), '{"version":1,"api":true,"agents":false}',
  '{"version":1,"enabled":1,"api":true,"agents":false}',
  '{"version":1.0,"enabled":true,"api":true,"agents":false}',
  '{"version":1,"enabled":false,"api":true,"agents":false,"api":false}'])("rejects malformed data %#", raw => {
  const initial = readHeadlessAccess(dir);
  writeFileSync(path, raw);
  expect(() => readHeadlessAccess(dir)).toThrow();
  expect(() => changeHeadlessAccess(dir, "enabled", true, initial)).toThrow();
  expect(readFileSync(path, "utf8")).toBe(raw);
});
it.skipIf(process.platform === "win32")("rejects links including dangling targets", () => {
  symlinkSync(join(dir, "missing"), path);
  expect(() => readHeadlessAccess(dir)).toThrow();
});
