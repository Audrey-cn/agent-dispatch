import type { DesktopPrefs } from "./update-types.js";

export interface GuardWindow {
  isDestroyed?(): boolean;
  webContents: object;
}

export interface IpcEventLike {
  sender: { mainFrame?: { url?: string } };
  senderFrame?: unknown;
}

export function requireAppSender<T extends GuardWindow>(
  event: IpcEventLike,
  windows: ReadonlyArray<T | null | undefined>,
  isAllowedUiUrl: (url: string) => boolean,
): T {
  const win = windows.find(
    candidate => candidate && !(candidate.isDestroyed?.() ?? false) && candidate.webContents === event.sender,
  );
  const mainFrame = event.sender.mainFrame;
  if (!win || !mainFrame || event.senderFrame !== mainFrame ||
      typeof mainFrame.url !== "string" || !isAllowedUiUrl(mainFrame.url)) {
    throw Error("Invalid sender");
  }
  return win;
}

export function requireDeckSender<T extends GuardWindow>(
  event: IpcEventLike,
  deck: T | null | undefined,
  windows: ReadonlyArray<T | null | undefined>,
  isAllowedUiUrl: (url: string) => boolean,
): T {
  const win = requireAppSender(event, windows, isAllowedUiUrl);
  if (!deck || win !== deck) throw Error("Invalid sender");
  return win;
}

export function attachNavigationGuard(
  contents: {
    on(event: string, listener: (event: { preventDefault(): void }, url: string) => void): unknown;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): unknown;
  },
  options: {
    isAllowedUiUrl: (url: string) => boolean;
    openExternal: (url: string) => unknown;
  },
): void {
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (options.isAllowedUiUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void options.openExternal(url);
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void options.openExternal(url);
    return { action: "deny" };
  });
}

const BOOL_PREF_KEYS = [
  "autoLaunch",
  "autoTakeoverOnLaunch",
  "systemNotifications",
  "dispatchAPI",
  "dispatchClaude",
  "autoCheckUpdates",
  "autoDownload",
] as const;

export function validatePrefsPatch(value: unknown): Partial<DesktopPrefs> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("Invalid preferences patch");
  }
  const patch: Partial<DesktopPrefs> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if ((BOOL_PREF_KEYS as readonly string[]).includes(key)) {
      if (typeof val !== "boolean") throw Error("Invalid preferences patch");
      (patch as Record<string, unknown>)[key] = val;
    } else if (key === "startPage") {
      if (val !== "auto" && val !== "home" && val !== "ecosystem") throw Error("Invalid preferences patch");
      patch.startPage = val;
    } else if (key === "skippedUpdateVersion") {
      if (typeof val !== "string" || val.length > 64) throw Error("Invalid preferences patch");
      patch.skippedUpdateVersion = val;
    } else {
      throw Error("Invalid preferences patch");
    }
  }
  return patch;
}
