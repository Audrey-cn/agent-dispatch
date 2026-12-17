import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sameOpenedFile } from "../src/config/file-identity.js";

it("rechecks a missing Windows volume ID without accepting other file identities", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-volume-"));
  const path = join(dir, "access.json");
  const other = join(dir, "other.json");
  writeFileSync(path, "{}");
  writeFileSync(other, "{}");
  const fd = openSync(path, "r");
  try {
    const before = lstatSync(path);
    const opened = fstatSync(fd);
    // Electron 35 on NTFS supplies an inode for both, but a device ID only for fstat.
    const noVolume = Object.assign(lstatSync(path), {dev: 0});
    expect(sameOpenedFile(path, fd, before, opened)).toBe(true);
    expect(sameOpenedFile(path, fd, noVolume, opened, "win32")).toBe(true);
    if (opened.dev !== 0) {
      expect(sameOpenedFile(path, fd, noVolume, opened, "darwin")).toBe(false);
      expect(sameOpenedFile(other, fd, noVolume, opened, "win32")).toBe(false);
    }
    before.dev = opened.dev + 1;
    expect(sameOpenedFile(path, fd, before, opened, "win32")).toBe(false);
    noVolume.ino = opened.ino + 1024;
    expect(sameOpenedFile(path, fd, noVolume, opened, "win32")).toBe(false);
    noVolume.ino = opened.ino;
    noVolume.nlink = 2;
    expect(sameOpenedFile(path, fd, noVolume, opened, "win32")).toBe(false);
  } finally {
    closeSync(fd);
    rmSync(dir, {recursive: true, force: true});
  }
});
