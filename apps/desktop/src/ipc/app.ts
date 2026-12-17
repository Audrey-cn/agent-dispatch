import { app, BrowserWindow, ipcMain, shell } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { ccSwitchImportUrl, type AgentId, type AgentManager } from "@dispatch/core";
import { validatePrefsPatch } from "../ipc-security.js";
import type { IpcContext } from "./context.js";

export function registerAppIpc(ctx: IpcContext): void {
  ipcMain.handle("dispatch:agents", (event, op: unknown, input: unknown) => {
    ctx.requireLocalDeck(event);
    const agents = ctx.agents();
    if (ctx.installing() || ctx.isQuitting() || ctx.quitPromptOpen() || !agents) throw Error("busy");
    try {
      if (op === "list") return agents.list();
      if (op === "sync" && typeof input === "string") return agents.syncCatalogs(input as AgentId);
      if (op === "reveal") {
        const path = agents.backupPath(input);
        if (!path) return false;
        shell.showItemInFolder(path);
        return true;
      }
      if (op === "preview") return agents.preview(input as Parameters<AgentManager["preview"]>[0]);
      if (op === "apply" && typeof input === "string") return agents.apply(input);
    } catch (error) {
      if (error instanceof Error && error.message === "expired") throw Error("expired");
    }
    throw Error("invalid");
  });
  ipcMain.handle("dispatch:open-cc-switch", async (event, target: unknown, model?: unknown) => {
    ctx.requireDeck(event);
    const dispatch = ctx.dispatch();
    if (!dispatch) return false;
    try {
      const url = ccSwitchImportUrl(target, model, dispatch.port, dispatch.store.getRoutes().slots);
      if (!app.getApplicationNameForProtocol(url)) return false;
      await shell.openExternal(url);
      return true;
    } catch { return false; }
  });
  ipcMain.handle("dispatch:version", (event) => { ctx.requireApp(event); return app.getVersion(); });
  ipcMain.handle("dispatch:language", (event, lang: unknown) => {
    ctx.requireDeck(event);
    if ((lang !== "zh" && lang !== "en") || ctx.language() === lang) return;
    ctx.setLanguage(lang);
    mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(ctx.languagePath, lang, { mode: 0o600 });
  });
  ipcMain.handle("dispatch:show-tray", (event) => { ctx.requireApp(event); ctx.toggleTrayPopover(); });
  ipcMain.handle("dispatch:manage", (event) => { ctx.requireApp(event); ctx.openDeckAt("manage"); });
  ipcMain.handle("dispatch:routes-changed", (event, restart?: boolean) => {
    ctx.requireApp(event);
    const trayWindow = ctx.trayWindow();
    const deckWindow = ctx.deckWindow();
    if (restart === true && event.sender === trayWindow?.webContents) ctx.openDeckAt("routes-updated");
    const other = event.sender === deckWindow?.webContents ? trayWindow : deckWindow;
    if (other && !other.isDestroyed()) other.webContents.send("dispatch:refresh-state");
  });
  ipcMain.handle("dispatch:get-connection", (event) => {
    const sender = ctx.requireLocalUi(event);
    const dispatch = ctx.dispatch();
    return {
      baseUrl: `http://127.0.0.1:${dispatch?.port ?? ctx.port}`,
      adminToken: dispatch?.adminToken ?? "",
      port: dispatch?.port ?? ctx.port,
      mode: sender === ctx.trayWindow() ? "tray" : "deck",
    };
  });
  ipcMain.handle("dispatch:open-deck", (event) => {
    ctx.requireApp(event);
    ctx.trayWindow()?.hide();
    ctx.createDeckWindow();
  });
  ipcMain.handle("dispatch:hide-window", (event) => {
    ctx.requireApp(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === ctx.deckWindow()) ctx.hideDeckWindow();
    else win?.hide();
  });
  ipcMain.handle("dispatch:quit-app", (event) => { ctx.requireApp(event); return ctx.requestQuit(); });
  ipcMain.handle("dispatch:get-prefs", (event) => { ctx.requireApp(event); return ctx.readDesktopPrefs(); });
  ipcMain.handle("dispatch:set-prefs", (event, patch: unknown) => {
    ctx.requireApp(event);
    return ctx.updateDesktopPrefs(validatePrefsPatch(patch));
  });
}
