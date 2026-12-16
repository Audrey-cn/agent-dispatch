import { dialog, ipcMain } from "electron";
import type { ResearchStore } from "../research.js";
import type { ResearchLink } from "../research-link.js";
import type { IpcContext } from "./context.js";

function saveReport(ctx: IpcContext, store: ResearchStore, prefix: string) {
  return async (event: Electron.IpcMainInvokeEvent, sha: unknown) => {
    const parent = ctx.requireLocalDeck(event);
    if (typeof sha !== "string" || store.status().preview?.sha256 !== sha) {
      throw Error("Refresh the report preview");
    }
    const result = await dialog.showSaveDialog(parent, {
      title: ctx.L("导出本机研究周报", "Export local research report"),
      defaultPath: prefix + sha.slice(0, 12) + ".json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePath) return "cancelled";
    ctx.requireLocalDeck(event);
    try { store.save(sha, result.filePath); }
    catch { throw Error("Could not export research report"); }
    return "saved";
  };
}

export function registerResearchIpc(
  ctx: IpcContext,
  research: ResearchStore,
  link: ResearchLink,
  study: ResearchStore,
): void {
  ipcMain.handle("mirage:study-status", event => {
    ctx.requireLocalDeck(event);
    return study.status();
  });
  ipcMain.handle("mirage:study-choose", (event, enabled: unknown) => {
    ctx.requireLocalDeck(event);
    if (typeof enabled !== "boolean") throw Error("Explicit choice required");
    try { return study.choose(enabled); }
    catch { throw Error("Could not save Dispatch study preference"); }
  });
  ipcMain.handle("mirage:research-status", event => {
    ctx.requireLocalDeck(event);
    return link.status();
  });
  ipcMain.handle("mirage:research-choose", (event, enabled: unknown) => {
    ctx.requireLocalDeck(event);
    if (typeof enabled !== "boolean") throw Error("Explicit choice required");
    try { return link.chooseStudy(enabled); }
    catch { throw Error("Could not save research preference"); }
  });
  ipcMain.handle("mirage:research-delivery", async (event, action: unknown) => {
    ctx.requireLocalDeck(event);
    if (action !== "enable" && action !== "disable" && action !== "sync" && action !== "clear")
      throw Error("Invalid delivery action");
    try { return await link.change(action); }
    catch { throw Error("Research delivery unavailable"); }
  });
  ipcMain.handle("mirage:research-export", saveReport(ctx, research, "Mirage-"));
  ipcMain.handle("mirage:study-export", saveReport(ctx, study, "Mirage-Dispatch-"));
}
