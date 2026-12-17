import type { IpcMainInvokeEvent, BrowserWindow } from "electron";
import { type AgentManager, type createDispatchServer } from "@dispatch/core";
import type { UpdateController } from "../update-controller.js";
import type { DesktopPrefs, UpdateState } from "../update-types.js";

export type DispatchServer = ReturnType<typeof createDispatchServer>;

export interface IpcContext {
  dataDir: string;
  languagePath: string;
  port: number;
  requireApp(event: IpcMainInvokeEvent): BrowserWindow;
  requireDeck(event: IpcMainInvokeEvent): BrowserWindow;
  requireLocalDeck(event: IpcMainInvokeEvent): BrowserWindow;
  requireLocalUi(event: IpcMainInvokeEvent): BrowserWindow;
  deckWindow(): BrowserWindow | null;
  trayWindow(): BrowserWindow | null;
  dispatch(): DispatchServer | null;
  updates(): UpdateController;
  agents(): AgentManager | undefined;
  installing(): boolean;
  isQuitting(): boolean;
  quitPromptOpen(): boolean;
  cachedUpdate(): UpdateState | undefined;
  language(): string;
  setLanguage(lang: string): void;
  recordUpdateSuccess(): void;
  readDesktopPrefs(): DesktopPrefs;
  updateDesktopPrefs(patch: Partial<DesktopPrefs>): DesktopPrefs;
  openDeckAt(page?: string, openDiag?: boolean): void;
  toggleTrayPopover(): void;
  createDeckWindow(): BrowserWindow;
  hideDeckWindow(): void;
  requestQuit(): Promise<void>;
}
