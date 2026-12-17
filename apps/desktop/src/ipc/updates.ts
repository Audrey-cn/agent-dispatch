import { app, ipcMain } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateArg } from "../mac-update.js";
import { shouldShowHighlights, UpdateCheckError } from "../updates.js";
import type { IpcContext } from "./context.js";

export function registerUpdatesIpc(ctx: IpcContext): void {
  ipcMain.handle("dispatch:get-update-state", (event) => { ctx.requireApp(event); return ctx.cachedUpdate() ?? null; });
  ipcMain.handle("dispatch:check-update", async (event) => {
    ctx.requireDeck(event);
    try {
      const state = await ctx.updates().check();
      ctx.recordUpdateSuccess();
      return state;
    } catch (e) {
      return { error: e instanceof UpdateCheckError ? e.kind : "check" };
    }
  });
  ipcMain.handle("dispatch:download-update", async (event, version: string) => {
    ctx.requireDeck(event);
    await ctx.updates().download(version);
    return ctx.updates().state;
  });
  ipcMain.handle("dispatch:install-update", async (event, version: string) => {
    ctx.requireDeck(event);
    await ctx.updates().confirm(version);
    return ctx.updates().state;
  });
  ipcMain.handle("dispatch:update-later", (event, version: string) => {
    ctx.requireDeck(event);
    ctx.updates().later(version);
  });
  ipcMain.handle("dispatch:cancel-update", (event) => {
    ctx.requireDeck(event);
    ctx.updates().cancel();
  });
  // A hidden launch or tray render never consumes the first visible upgrade.
  const historyFile = join(ctx.dataDir, "desktop-version.txt");
  ipcMain.handle("dispatch:highlights", (event, legacy: boolean, ack: boolean) => {
    ctx.requireDeck(event);
    const current = app.getVersion();
    let previous: string | undefined;
    try {
      previous = readFileSync(historyFile, "utf8").trim();
    } catch {}
    if (!previous && (legacy === true || updateArg || process.argv.includes("--updated")))
      previous = "0.3.12";
    if (shouldShowHighlights(current, previous) && !ack) return current;
    if (!previous || shouldShowHighlights(current, previous)) {
      mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(historyFile, current, { mode: 0o600 });
    }
    return null;
  });
}
