import type { IpcMainInvokeEvent, BrowserWindow } from "electron";
import { type AgentManager, type createMirageServer, type DispatchPoolState } from "@agy-mirage/core";
import type { DesktopDispatch } from "../dispatch.js";
import type { UpdateController } from "../update-controller.js";
import type { DesktopPrefs, UpdateState } from "../update-types.js";

export type MirageServer = ReturnType<typeof createMirageServer>;

export interface IpcContext {
  dataDir: string;
  languagePath: string;
  port: number;
  L(zh: string, en: string): string;
  requireApp(event: IpcMainInvokeEvent): BrowserWindow;
  requireDeck(event: IpcMainInvokeEvent): BrowserWindow;
  requireLocalDeck(event: IpcMainInvokeEvent): BrowserWindow;
  requireLocalUi(event: IpcMainInvokeEvent): BrowserWindow;
  deckWindow(): BrowserWindow | null;
  trayWindow(): BrowserWindow | null;
  mirage(): MirageServer | null;
  dispatch(): DesktopDispatch | undefined;
  updates(): UpdateController;
  agents(): AgentManager | undefined;
  updatePrefs(): DesktopPrefs;
  installing(): boolean;
  isQuitting(): boolean;
  quitPromptOpen(): boolean;
  cachedUpdate(): UpdateState | undefined;
  poolSyncError(): string | null;
  language(): string;
  setLanguage(lang: string): void;
  recordUpdateSuccess(): void;
  syncPool(rethrow?: boolean): Promise<DispatchPoolState | null>;
  readDesktopPrefs(): DesktopPrefs;
  updateDesktopPrefs(patch: Partial<DesktopPrefs>): DesktopPrefs;
  openDeckAt(page?: string, openDiag?: boolean): void;
  toggleTrayPopover(): void;
  createDeckWindow(): BrowserWindow;
  hideDeckWindow(): void;
  requestQuit(): Promise<void>;
}
