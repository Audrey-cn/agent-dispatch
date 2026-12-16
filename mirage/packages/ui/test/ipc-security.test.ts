import { describe, expect, it, vi } from "vitest";
import { attachNavigationGuard, requireAppSender, requireDeckSender, validatePrefsPatch } from "../../../apps/desktop/src/ipc-security";

function frame(url: string) {
  return { url };
}

function eventFor(sender: object, mainFrame: object, senderFrame: object = mainFrame) {
  return { sender: Object.assign(sender, { mainFrame }), senderFrame };
}

describe("desktop IPC sender validation", () => {
  const allowed = (url: string) => url.startsWith("file:///app/");

  it("accepts only the main frame of a registered deck or tray window", () => {
    const deckContents = { mainFrame: frame("file:///app/index.html?mode=deck") };
    const trayContents = { mainFrame: frame("file:///app/index.html?mode=tray") };
    const deck = { webContents: deckContents };
    const tray = { webContents: trayContents };
    expect(requireAppSender(eventFor(deckContents, deckContents.mainFrame), [deck, tray], allowed)).toBe(deck);
    expect(requireAppSender(eventFor(trayContents, trayContents.mainFrame), [deck, tray], allowed)).toBe(tray);
    expect(requireDeckSender(eventFor(deckContents, deckContents.mainFrame), deck, [deck, tray], allowed)).toBe(deck);
    expect(() => requireDeckSender(eventFor(trayContents, trayContents.mainFrame), deck, [deck, tray], allowed))
      .toThrow("Invalid sender");
  });

  it("rejects unknown senders, subframes and disallowed URLs", () => {
    const deckContents = { mainFrame: frame("file:///app/index.html?mode=deck") };
    const deck = { webContents: deckContents };
    const stranger = { mainFrame: frame("file:///app/index.html?mode=deck") };
    expect(() => requireAppSender(eventFor(stranger, stranger.mainFrame), [deck], allowed))
      .toThrow("Invalid sender");
    expect(() => requireAppSender(
      eventFor(deckContents, deckContents.mainFrame, frame("file:///app/index.html?mode=deck")),
      [deck],
      allowed,
    )).toThrow("Invalid sender");
    const remoteContents = { mainFrame: frame("https://example.com/") };
    const remote = { webContents: remoteContents };
    expect(() => requireAppSender(eventFor(remoteContents, remoteContents.mainFrame), [remote], allowed))
      .toThrow("Invalid sender");
  });
});

describe("desktop navigation guard", () => {
  it("blocks navigation and redirects away from the UI and opens http links externally", () => {
    const listeners = new Map<string, (event: { preventDefault(): void }, url: string) => void>();
    const openExternal = vi.fn();
    const setWindowOpenHandler = vi.fn();
    attachNavigationGuard(
      {
        on: (name, listener) => { listeners.set(name, listener); },
        setWindowOpenHandler,
      },
      { isAllowedUiUrl: url => url.startsWith("file:///app/"), openExternal },
    );
    for (const name of ["will-navigate", "will-redirect"]) {
      const preventDefault = vi.fn();
      listeners.get(name)!({ preventDefault }, "https://example.com/");
      expect(preventDefault).toHaveBeenCalled();
      expect(openExternal).toHaveBeenLastCalledWith("https://example.com/");
      const allowedEvent = { preventDefault: vi.fn() };
      listeners.get(name)!(allowedEvent, "file:///app/index.html?mode=deck");
      expect(allowedEvent.preventDefault).not.toHaveBeenCalled();
    }
    expect(setWindowOpenHandler).toHaveBeenCalled();
  });
});

describe("desktop preferences patch", () => {
  it("accepts whitelisted fields and rejects unknown or mistyped values", () => {
    expect(validatePrefsPatch({
      autoLaunch: true,
      startPage: "home",
      skippedUpdateVersion: "1.2.3",
    })).toEqual({ autoLaunch: true, startPage: "home", skippedUpdateVersion: "1.2.3" });
    expect(validatePrefsPatch({})).toEqual({});
    for (const patch of [null, [], "x", { unknown: true }, { autoLaunch: "yes" },
      { startPage: "elsewhere" }, { skippedUpdateVersion: 4 }, { skippedUpdateVersion: "x".repeat(65) }]) {
      expect(() => validatePrefsPatch(patch)).toThrow("Invalid preferences patch");
    }
  });
});
