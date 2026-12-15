import { beginVerification, cancelVerification, readVerification, readHeadlessAccess, changeHeadlessAccess } from "@agy-mirage/core";
import { dispatchOnboarding } from "./dispatch-onboarding.js";
import { createDispatchPoolManager } from "./dispatch-pool.js";
import { DesktopDispatch, dispatchWorker } from "./dispatch.js";
import { createAgentInstallProbe } from "./agent-install.js";
import { canLaunchAgent, createAgentLauncher } from "./agent-launch.js";
import { syncBlocked, watchAgentCatalogs } from "./agent-sync.js";
import {launchSwap, markReady, stageUpdate, updateArg, writableBundle} from './mac-update.js';
import { clearUpdateRetry, scheduleUpdateRetry } from './update-retry.js';
import { createDockVisibility } from './dock-visibility.js';
import { isLocalUiUrl } from './local-ui.js';
import { ResearchStore, dispatchStudy } from "./research.js";
import { ResearchLink, readPair } from "./research-link.js";
import { createHash } from "node:crypto";
import { shouldShowHighlights, UpdateCheckError, type CheckTrace, type VerifiedDownload } from './updates.js';
import { UpdateController, updatePreferences } from './update-controller.js';
import { installedWindowsApp, launchWindowsUpdate } from './windows-update.js';
import type { DesktopPrefs, UpdateState } from './update-types.js';
import { net, app, screen, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from "electron";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentManager,
  ccSwitchImportUrl,
  createMirageServer,
  type AgentId,
  type InspectorRecord,
} from "@agy-mirage/core";

type MirageServer = ReturnType<typeof createMirageServer>;

let updates: UpdateController;
let dispatch: DesktopDispatch | undefined;
// Do not query login items or read the prefs file on every download progress event.
let updatePrefs: DesktopPrefs;

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DEV_URL = process.env.MIRAGE_UI_DEV_URL;
const PORT = Number(process.env.MIRAGE_PORT || 18765);
const DATA_DIR = process.env.MIRAGE_DATA_DIR || join(homedir(), ".agy-mirage");
const localClients = app.isPackaged && !UI_DEV_URL &&
  !Object.keys(process.env).some(key => key.startsWith("MIRAGE_SMOKE_"));
let agents: AgentManager;
const LANGUAGE_PATH = join(DATA_DIR, "language.txt");
let language = "zh";
try { if (readFileSync(LANGUAGE_PATH, "utf8") === "en") language = "en"; } catch { /* first run */ }
const L = (zh: string, en: string) => language === "en" ? en : zh;
const PREFS_PATH = join(DATA_DIR, "desktop-prefs.json");
const LINUX_AUTOSTART_PATH = join(homedir(), ".config", "autostart", "mirage.desktop");
const NOTIFY_THROTTLE_MS = 60_000;

let mirage: MirageServer | null = null;
let activeConfigPath: string | undefined;
let deckWindow: BrowserWindow | null = null;
let trayWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
const deckDock = process.platform === "darwin" && app.dock ? createDockVisibility(app.dock) : undefined;
let isQuitting = false;
let quitConfirmed = false;
let quitPromptOpen = false;
let installing = false;
const rolledBack = process.argv.includes('--mirage-rollback');
const lastNotifiedAt = new Map<string, number>();

function getUiDistIndex(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "ui", "index.html")
    : join(__dirname, "../../../packages/ui/dist/index.html");
}

function isAllowedUiUrl(url: string): boolean {
  const indices = [
    join(process.resourcesPath, "ui", "index.html"),
    join(__dirname, "../../../packages/ui/dist/index.html"),
  ];
  return indices.some(index => isLocalUiUrl(url, { devUrl: UI_DEV_URL, index }));
}

let cachedUpdate: UpdateState | undefined;
let notifiedUpdateVersion: string | undefined;

function readDesktopPrefs(): DesktopPrefs {
  const defaults: DesktopPrefs = { autoLaunch: false, autoTakeoverOnLaunch: false, systemNotifications: true, ...updatePreferences() };
  try {
    if (existsSync(PREFS_PATH)) {
      const parsed = JSON.parse(readFileSync(PREFS_PATH, "utf8")) as Partial<DesktopPrefs>;
      defaults.autoLaunch = Boolean(parsed.autoLaunch);
      defaults.autoTakeoverOnLaunch = Boolean(parsed.autoTakeoverOnLaunch);
      if (typeof parsed.systemNotifications === "boolean") {
        defaults.systemNotifications = parsed.systemNotifications;
      }
      Object.assign(defaults, updatePreferences(parsed));
      defaults.dispatchAPI = parsed.dispatchAPI !== false;
      defaults.dispatchClaude = parsed.dispatchClaude !== false;
      if (parsed.startPage === "auto" || parsed.startPage === "home" || parsed.startPage === "ecosystem") {
        defaults.startPage = parsed.startPage;
      }
      if (typeof parsed.skippedUpdateVersion === "string" && parsed.skippedUpdateVersion.trim()) {
        defaults.skippedUpdateVersion = parsed.skippedUpdateVersion.trim();
      }
    }
  } catch {
    // Fall back to safe defaults if prefs file is unreadable
  }
  if (process.platform === "linux") {
    defaults.autoLaunch = existsSync(LINUX_AUTOSTART_PATH);
  } else if (app.isPackaged) {
    try {
      defaults.autoLaunch = Boolean(app.getLoginItemSettings().openAtLogin);
    } catch {
      // Ignore login-item query failures on unsupported platforms
    }
  }
  return defaults;
}

function updateDesktopPrefs(patch: Partial<DesktopPrefs>): DesktopPrefs {
  const current = readDesktopPrefs();
  const next: DesktopPrefs = {
    autoLaunch: typeof patch.autoLaunch === "boolean" ? patch.autoLaunch : current.autoLaunch,
    autoTakeoverOnLaunch: typeof patch.autoTakeoverOnLaunch === "boolean"
      ? patch.autoTakeoverOnLaunch
      : current.autoTakeoverOnLaunch,
    dispatchAPI: typeof patch.dispatchAPI === 'boolean' ? patch.dispatchAPI : current.dispatchAPI,
    dispatchClaude: typeof patch.dispatchClaude === 'boolean' ? patch.dispatchClaude : current.dispatchClaude,
    startPage: patch.startPage === "auto" || patch.startPage === "home" || patch.startPage === "ecosystem"
      ? patch.startPage : current.startPage,
    systemNotifications: typeof patch.systemNotifications === "boolean"
      ? patch.systemNotifications
      : current.systemNotifications,
    autoCheckUpdates: typeof patch.autoCheckUpdates === "boolean"
      ? patch.autoCheckUpdates
      : current.autoCheckUpdates,
    autoDownload:typeof patch.autoDownload==='boolean'?patch.autoDownload:current.autoDownload,
    ...(patch.skippedUpdateVersion !== undefined
      ? (patch.skippedUpdateVersion ? { skippedUpdateVersion: patch.skippedUpdateVersion } : {})
      : (current.skippedUpdateVersion ? { skippedUpdateVersion: current.skippedUpdateVersion } : {})),
  };
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    mirage?.versions.capture("preferences");
    writeFileSync(PREFS_PATH, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    throw new Error(L("无法保存桌面偏好，请检查数据目录权限","Cannot save preferences. Check data directory permissions."));
  }
  if (typeof patch.autoLaunch === "boolean") {
    if (process.platform === "linux") {
      try {
        if (next.autoLaunch) {
          mkdirSync(dirname(LINUX_AUTOSTART_PATH), { recursive: true });
          const execPath = process.env.APPIMAGE || process.execPath;
          writeFileSync(
            LINUX_AUTOSTART_PATH,
            `[Desktop Entry]\nType=Application\nName=Mirage\nComment=Universal GenAI Gateway for Antigravity\nExec="${execPath}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
          );
        } else if (existsSync(LINUX_AUTOSTART_PATH)) {
          rmSync(LINUX_AUTOSTART_PATH, { force: true });
        }
      } catch (err) {
        throw new Error(L("系统未能更新登录项，请检查系统设置","Login item update failed. Check system settings."));
      }
    } else {
      try {
        app.setLoginItemSettings({
          openAtLogin: next.autoLaunch,
          openAsHidden: true,
        });
      } catch (err) {
        throw new Error(L("系统未能更新登录项，请检查系统设置","Login item update failed. Check system settings."));
      }
    }
  }
  const actual=readDesktopPrefs();
  updatePrefs=actual;
  if (typeof patch.autoLaunch === "boolean" && actual.autoLaunch!==next.autoLaunch) throw new Error(L("系统未允许自动启动，请检查登录项","Check login item permissions."));
  updates?.preferencesChanged();
  return actual;
}

function menuPreference(patch:Partial<DesktopPrefs>){
  try { updateDesktopPrefs(patch); broadcastRefresh(); }
  catch { dialog.showErrorBox(L("设置未保存","Settings not saved"), L("请检查登录项与数据目录权限。","Check login items and data directory permissions.")); }
}

function sendSystemNotification(
  throttleKey: string,
  title: string,
  body: string,
  onClick?: () => void,
): void {
  const prefs = readDesktopPrefs();
  if (!prefs.systemNotifications) return;
  if (!Notification.isSupported()) return;
  const now = Date.now();
  const prev = lastNotifiedAt.get(throttleKey) ?? 0;
  if (now - prev < NOTIFY_THROTTLE_MS) return;
  lastNotifiedAt.set(throttleKey, now);
  try {
    const n = new Notification({ title, body, silent: false });
    if (onClick) {
      n.on("click", () => {
        try { onClick(); } catch { /* ignore */ }
      });
    }
    n.once("failed", () => { lastNotifiedAt.delete(throttleKey); });
    n.show();
  } catch (err) {
    lastNotifiedAt.delete(throttleKey);
    console.warn("[mirage-desktop] notification failed:", err);
  }
}

function openDeckAt(page?: string, openDiag = false): void {
  trayWindow?.hide();
  const win = createDeckWindow();
  const dispatch = () => {
    if (page) win.webContents.send("mirage:navigate", page);
    if (openDiag) win.webContents.send("mirage:open-diagnostics");
  };
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", dispatch);
  } else {
    dispatch();
  }
}

function broadcastRefresh(): void {
  if (deckWindow && !deckWindow.isDestroyed()) {
    deckWindow.webContents.send("mirage:refresh-state");
  }
  if (trayWindow && !trayWindow.isDestroyed()) {
    trayWindow.webContents.send("mirage:refresh-state");
  }
}

// Only the route configuration belongs to takeover. Never modify client integrations.
function applyTakeover(server: MirageServer): void {
  server.takeover.takeover(server.store.getRoutes(), server.bridgeToken);
  broadcastRefresh();
}

function restoreTakeover(server: MirageServer, source = "previous"): void {
  if (server.clientBusy("antigravity")) throw Error(L("请等当前请求结束后再还原。","Wait for the active request to finish."));
  server.takeover.restore(source);
  broadcastRefresh();
}

function attachInspectorNotifications(server: MirageServer): void {
  server.inspector.subscribe((r: InspectorRecord) => {
    // Foreground errors already have an actionable notice in the workspace.
    if (deckWindow?.isVisible() && deckWindow.isFocused() && !deckWindow.isMinimized()) return;
    if (r.continuity && r.statusCode < 400) {
      const task = r.continuity;
      if (["blocked", "stalled", "unconfirmed", "incomplete"].includes(task.state)) {
        sendSystemNotification(
          "task:" + task.id,
          L("Mirage 任务需要核对", "Mirage task needs review"),
          task.state === "blocked" ? L("已拦截重复操作，请核对工具回执。", "Duplicate action blocked. Check tool results.")
            : task.state === "unconfirmed" ? L("30 秒内未收到 Desktop 的后续请求。", "No follow-up from Desktop within 30 seconds.")
            : L("任务未正常结束，请核对已完成的步骤。", "The task stopped. Check completed steps."),
          () => openDeckAt("request:" + r.id),
        );
      }
      return;
    }
    const rescue = r.sanitizations.find(a => a.rule === "thinking_runaway_rescued" || a.rule === "continuation_stopped");
    if (rescue && (!rescue.continuation || ["incomplete", "failed"].includes(rescue.continuation.outcome)) && r.statusCode<400 && !r.sanitizations.some(a=>a.rule==="image_sidecar_unconfigured")) {
      sendSystemNotification(
        `thought-rescue:${r.targetModel || r.slotId}`,
        L(`Mirage 思考守护介入 · ${r.targetModel || r.slotId}`, `Mirage Thought Guard · ${r.targetModel || r.slotId}`),
        rescue.continuation
          ? L("自动处理已结束，请查看请求记录并核对未完成项。", "Check Requests for unfinished work.")
          : rescue.detail.includes("repetition_loop")
          ? L("检测到重复推理，已请求模型接续回答。", "Repeated reasoning detected. Continuation requested.")
          : rescue.detail.includes("max_tokens")
            ? L("输出额度已耗尽，已请求模型接续回答。", "Output budget exhausted. Continuation requested.")
            : L("达到思考字符上限，已请求模型接续回答。", "Reasoning character limit reached. Continuation requested."),
        () => openDeckAt("request:"+r.id),
      );
      return;
    }
    if (r.statusCode<400 && r.sanitizations.some(a => a.rule === "image_sidecar_unconfigured")) {
      sendSystemNotification(
        "image-unconfigured",
        L("Mirage 生图请求已安全拦截", "Image request paused"),
        L("当前未绑定生图模型，点击前往「扩展能力 → 图片生成」一键配置。", "No image model is configured. Open Capabilities to set one up."),
        () => openDeckAt("image"),
      );
      return;
    }
    if ([401,402,403,429].includes(r.statusCode)) {
      const kind = r.statusCode===429 ? L("请求受限，请稍后重试 (429)", "Rate limited, retry later (429)") : r.statusCode===403 ? L("请检查模型权限 (403)", "Check model access (403)") : r.statusCode === 401 ? L("API Key 鉴权失效 (401)", "API key rejected (401)") : L("账户余额/额度不足 (402)", "Insufficient credit or quota (402)");
      sendSystemNotification(
        `auth-err:${r.upstreamId}:${r.statusCode}`,
        L(`Mirage 上游异常 · ${r.upstreamName || r.upstreamId}`, `Mirage provider alert · ${r.upstreamName || r.upstreamId}`),
        L(`${kind}，点击查看该请求的诊断详情。`, `${kind}. Open Requests for details.`),
        () => openDeckAt("request:"+r.id),
      );
    }
  });
}

function attachExternalLinkHandler(win: BrowserWindow): void {
  win.webContents.on("will-navigate", (event, url) => {
    if (isAllowedUiUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
}

const brandingDir = app.isPackaged ? join(process.resourcesPath, "branding") : join(__dirname, "../branding");
const windowIcon = join(brandingDir, process.platform === "win32" ? "icon.ico" : "icon.png");

function createTrayIcon(): Electron.NativeImage {
  if (process.platform === "win32") return nativeImage.createFromPath(windowIcon);
  if (process.platform === "linux") return nativeImage.createFromPath(windowIcon).resize({ width: 32 });

  // Electron loads the adjacent @2x PNG automatically. macOS supplies the menu bar tint.
  const icon = nativeImage.createFromPath(join(brandingDir, "MirageTemplate.png"));
  icon.setTemplateImage(true);
  return icon;
}

function loadUi(win: BrowserWindow, mode: "deck" | "tray"): void {
  if (UI_DEV_URL) {
    const url = new URL(UI_DEV_URL);
    url.searchParams.set("mode", mode);
    void win.loadURL(url.toString());
    return;
  }
  const uiIndex = getUiDistIndex();
  if (!existsSync(uiIndex)) {
    void win.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(
        `<body style="font-family:-apple-system,sans-serif;padding:24px;background:#0d1017;color:#e5e7eb">
          <h3>Mirage UI not built</h3>
          <p>Run <code>npm run build --workspace=@agy-mirage/ui</code> first.</p>
        </body>`,
      )}`,
    );
    return;
  }
  void win.loadFile(uiIndex, { query: { mode } });
}

function hideDeckWindow(): void {
  deckWindow?.hide();
  deckDock?.hide();
}

let autoBridgeNotice = false;
function createDeckWindow(): BrowserWindow {
  deckDock?.show();
  if (deckWindow && !deckWindow.isDestroyed()) {
    if (deckWindow.isMinimized()) deckWindow.restore();
    deckWindow.show();
    deckWindow.focus();
    return deckWindow;
  }
  deckWindow = new BrowserWindow({
    icon: windowIcon,
    width: 1190,
    height: 755,
    minWidth: 880,
    minHeight: 580,
    title: "Mirage — Universal GenAI Gateway for Antigravity",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 18, y: 19 } : undefined,
    vibrancy: process.platform === "darwin" ? "under-window" : undefined,
    backgroundColor: "#0d1017",
    show: false,
    webPreferences: {
      additionalArguments: localClients ? ["--mirage-local-clients"] : [],
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  attachExternalLinkHandler(deckWindow);
  if (autoBridgeNotice) {
    autoBridgeNotice = false;
    const win = deckWindow;
    win.webContents.once("did-finish-load", () => win.webContents.send("mirage:navigate", "bridge-auto"));
  }
  loadUi(deckWindow, "deck");
  deckWindow.once("ready-to-show", () => deckWindow?.show());
  deckWindow.on("close", event => {
    if (!isQuitting) {
      event.preventDefault();
      hideDeckWindow();
    }
  });
  return deckWindow;
}

function toggleTrayPopover(): void {
  if (!tray) return;
  if (trayWindow && !trayWindow.isDestroyed() && trayWindow.isVisible()) {
    trayWindow.hide();
    return;
  }
  if (!trayWindow || trayWindow.isDestroyed()) {
    trayWindow = new BrowserWindow({
      icon: windowIcon,
      width: 368,
      height: 460,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      transparent: false,
      backgroundColor: "#0d1017",
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    attachExternalLinkHandler(trayWindow);
    loadUi(trayWindow, "tray");
    trayWindow.on("blur", () => trayWindow?.hide());
  }
  const bounds = tray.getBounds();
  const x = Math.round(bounds.x + bounds.width / 2 - 184);
  const y = Math.round(bounds.y + bounds.height + 6);
  const area = screen.getDisplayMatching(bounds).workArea;
  const clamp = (n:number, min:number, max:number) => Math.max(min, Math.min(max,n));
  const left = clamp(x,area.x+6,area.x+area.width-374);
  const top = clamp(y+460>area.y+area.height ? bounds.y-466:y,area.y+6,area.y+area.height-466);
  trayWindow.setPosition(left,top,false);
  trayWindow.webContents.send("mirage:refresh-state");
  trayWindow.show();
  trayWindow.focus();
}

async function requestQuit(): Promise<void> {
  if (quitConfirmed) {
    app.quit();
    return;
  }
  if (quitPromptOpen || installing) return;
  quitPromptOpen = true;
  try {
    if (dispatch?.active) {
      const choice = await dialog.showMessageBox({
        type: "warning",
        message: L("任务仍在执行，确定要退出吗？", "Quit while a task is running?"),
        detail: L("已发出的请求可能产生费用。中断后请先核实执行状态，系统不会自动重发。",
          "Requests already sent may incur charges. Check the task status after interruption. It will not be retried automatically."),
        buttons: [L("继续运行", "Keep running"), L("退出", "Quit")],
        defaultId: 0, cancelId: 0,
      });
      if (choice.response !== 1) return;
    }
    if (localClients && agents?.list().some(row => row.keyId && row.issue !== "revoked")) {
      const choice = await dialog.showMessageBox({
        type: "warning",
        message: L("仍有客户端配置了 Mirage 网关", "Clients are configured to use Mirage"),
        detail: L("退出会中断这些客户端的本机连接。可先在「客户端接入」恢复原配置。", "Quitting will disconnect these clients. You can restore their settings in Clients first."),
        buttons: [L("保持运行", "Keep running"), L("直接退出", "Quit anyway")],
        defaultId: 0, cancelId: 0,
      });
      if (choice.response !== 1) return;
    }
    if (mirage) {
      let isBridged = false;
      try {
        isBridged = mirage.takeover.status().status === "bridged";
      } catch {
        isBridged = false;
      }
      if (isBridged) {
        const choice = await dialog.showMessageBox({
          type: "question",
          title: L("退出 Mirage 前确认", "Quit Mirage?"),
          message: L("Antigravity 当前正由 Mirage 本地网关接管。", "Antigravity is configured to use Mirage."),
          detail: L("直接退出会导致 Antigravity 无法连接本地端口。建议先还原配置，或保持后台运行。", "Quitting will disconnect the local gateway. Restore the previous configuration or keep Mirage running."),
          buttons: [L("还原为接管前快照并退出", "Restore previous and quit"), L("直接退出", "Quit anyway"), L("取消", "Cancel")],
          defaultId: 0,
          cancelId: 2,
        });
        if (choice.response === 2) return;
        if (choice.response === 0) {
          try {
            restoreTakeover(mirage, "previous");
          } catch (error) {
            await dialog.showMessageBox({
              type: "error",
              title: L("还原配置失败", "Restore failed"),
              message: L("无法还原 Antigravity 原始配置，Mirage 网关已保持在线以免中断连接。", "Mirage is still running to avoid interrupting the connection."),
              detail: error instanceof Error ? error.message : String(error),
            });
            return;
          }
        }
      }
    }
    quitConfirmed = true;
    isQuitting = true;
    await mirage?.stop();
    app.quit();
  } finally {
    quitPromptOpen = false;
  }
}

function setupTray(): void {
  tray = new Tray(createTrayIcon());
  tray.setToolTip("Mirage — GenAI Gateway for Antigravity");
  tray.on("click", () => toggleTrayPopover());
  tray.on("right-click", () => {
    const prefs = readDesktopPrefs();
    let statusKind: string = "unknown";
    let routes = { version: 1 as const, defaultSlotId: "", slots: [] as Array<{ slotId: string; displayName: string }> };
    if (mirage) {
      try {
        const state = mirage.takeover.status();
        statusKind = state.configInvalid ? "invalid" : state.status === "unmanaged" && state.gatewayEnabled ? "external" : state.status;
      } catch { /* ignore */ }
      try { routes = mirage.store.getRoutes(); } catch { /* ignore */ }
    }
    const isBridged = statusKind === "bridged";
    const isDrift = statusKind === "external_drift";
    const statusHeader = isBridged
      ? L(`🟢 Mirage 接管中 · 127.0.0.1:${mirage?.port ?? PORT}`, `🟢 Mirage bridge · 127.0.0.1:${mirage?.port ?? PORT}`)
      : isDrift
        ? L("🟡 Antigravity 配置待核对", "🟡 Review Antigravity configuration")
        : statusKind === "external" ? L("🟡 第三方网关已启用", "🟡 External gateway enabled")
        : statusKind === "unmanaged" ? L("⚪ Antigravity 官方直连", "⚪ Antigravity direct")
        : statusKind === "missing" ? L("⚪ 尚未配置", "⚪ Not configured") : L("🟡 请检查配置文件", "🟡 Check the configuration file");

    const slotSubmenu: Electron.MenuItemConstructorOptions[] = routes.slots.length > 0
      ? routes.slots.map(s => ({
          label: s.displayName || s.slotId,
          type: "radio" as const,
          checked: routes.defaultSlotId === s.slotId,
          click: () => {
            if (!mirage) return;
            try {
              const latest = mirage.store.getRoutes();
              if(!latest.slots.some(x=>x.slotId===s.slotId)) throw new Error("Removed slot");
              if (latest.defaultSlotId===s.slotId) return;
              mirage.store.setRoutes({ ...latest, defaultSlotId: s.slotId });
              if (mirage.takeover.status().status === "bridged") {
                openDeckAt("routes-updated");
              }
              broadcastRefresh();
            } catch (err) {
              broadcastRefresh();
              dialog.showErrorBox(L("默认模型同步失败","Default model sync failed"),L("请在模型编排中核对默认槽位和接管状态。","Review the default slot and bridge status in Model orchestration."));
            }
          },
        }))
      : [{ label: L("尚未配置模型槽位", "No model slots"), enabled: false }];

    const hasNewUpdate = Boolean(
      cachedUpdate?.available &&
      (cachedUpdate.queued || cachedUpdate.remind) &&
      cachedUpdate.latest !== prefs.skippedUpdateVersion
    );
    const menu = Menu.buildFromTemplate([
      { label: statusHeader, enabled: false },
      ...(hasNewUpdate && cachedUpdate
        ? [{
            label: L(`⬆️ 新版本 v${cachedUpdate.latest} 可用 · 前往更新…`, `⬆️ Mirage v${cachedUpdate.latest} available…`),
            click: () => openDeckAt("updates"),
          }]
        : []),
      { type: "separator" },
      { label: L("打开 Mirage 控制台", "Open Mirage"), click: () => openDeckAt() },
      { label: L("切换极速浮层", "Toggle quick panel"), click: () => toggleTrayPopover() },
      { label: L("默认模型槽位", "Default model slot"), submenu: slotSubmenu },
      { type: "separator" },
      {
        label: isDrift ? L("核对配置…","Review configuration…")
          : isBridged ? L("恢复配置…","Restore configuration…") : L("开启 Mirage 接管…","Enable Mirage bridge…"),
        enabled: statusKind !== "invalid" && statusKind !== "unknown",
        click: () => openDeckAt("manage"),
      },
      ...(process.platform === "darwin"
        ? [{ label: L("重启 Antigravity Desktop", "Restart Antigravity Desktop"), click: () => { openDeckAt("restart"); } }]
        : []),
      { type: "separator" },
      { label: L("实时观测与诊断", "Requests and diagnostics"), click: () => openDeckAt("inspector") },
      { label: L("一键全局体检", "Health check"), click: () => openDeckAt(undefined, true) },
      { type: "separator" },
      {
        label: L("开机静默自启动", "Launch at login"),
        type: "checkbox",
        checked: prefs.autoLaunch,
        click: item => { menuPreference({ autoLaunch: item.checked }); },
      },
      {
        label: L("启动时自动接管 Antigravity", "Enable bridge on launch"),
        type: "checkbox",
        checked: prefs.autoTakeoverOnLaunch,
        click: item => { menuPreference({ autoTakeoverOnLaunch: item.checked }); },
      },
      {
        label: L("系统级事件通知", "System notifications"),
        type: "checkbox",
        checked: prefs.systemNotifications,
        click: item => { menuPreference({ systemNotifications: item.checked }); },
      },
      {
        label: L("自动检查更新", "Auto-check updates"),
        type: "checkbox",
        checked: prefs.autoCheckUpdates,
        click: item => { menuPreference({ autoCheckUpdates: item.checked }); },
      },
      { type: "separator" },
      { label: L("退出 Mirage", "Quit Mirage"), click: () => { void requestQuit(); } },
    ]);
    tray?.popUpContextMenu(menu);
  });
}

// Keep one bounded, credential-free diagnostic, including recoveries after a retry.
function recordUpdateIssue(trace: CheckTrace): void {
  try {
    const entry = {time:new Date().toISOString(),version:app.getVersion(),...trace};
    writeFileSync(join(DATA_DIR, "last-update-issue.json"), JSON.stringify(entry)+"\n", {mode:0o600});
  } catch { /* Diagnostics must not prevent an update. */ }
}

function recordUpdateSuccess(): void {
  clearUpdateRetry();
  try {
    writeFileSync(
      join(DATA_DIR, "last-update-success.json"),
      JSON.stringify({
        time: new Date().toISOString(),
        version: app.getVersion(),
      }) + "\n",
      { mode: 0o600 },
    );
  } catch {
    /* Diagnostics must not affect the update check. */
  }
}

function canUpdateInstallation() {
  return (
    app.isPackaged &&
    !UI_DEV_URL &&
    !process.env.MIRAGE_DATA_DIR &&
    !process.env.MIRAGE_CONFIG_PATH &&
    !process.env.MIRAGE_PORT
  );
}

async function installTarget() {
  if (!canUpdateInstallation()) return;
  if (process.platform === "darwin")
    return writableBundle(process.execPath, homedir()).catch(() => undefined);
  if (await installedWindowsApp()) return process.execPath;
}

async function applyVerifiedUpdate(data: VerifiedDownload): Promise<"installing" | "waiting" | "saved"> {
  if (installing || isQuitting || quitPromptOpen || !mirage) throw Error("Busy");
  installing = true;
  let stage: string | undefined;
  let locked = false;
  try {
    const target = await installTarget();
    if (!target) {
      shell.showItemInFolder(data.file);
      return "saved";
    }
    if (process.platform === "darwin") stage = await stageUpdate(data, app.getVersion(), target);
    if (dispatch?.active || !mirage.beginRestart()) return "waiting";
    locked = true;
    if (stage) await launchSwap(target, stage);
    else await launchWindowsUpdate(data, app.getVersion());
    isQuitting = quitConfirmed = true;
    await mirage.stop().catch(() => {});
    app.quit();
    return "installing";
  } finally {
    if (!isQuitting) {
      if (locked) mirage.cancelRestart();
      if (stage) rmSync(stage, { recursive: true, force: true });
      installing = false;
    }
  }
}

function publishUpdate(state: UpdateState) {
  cachedUpdate = state;
  if (!state.remind) notifiedUpdateVersion = undefined;
  if (deckWindow && !deckWindow.isDestroyed()) deckWindow.webContents.send("mirage:update-available", state);
  if (!state.available || !state.remind || state.queued || state.installing ||
      (state.transfer && state.transfer !== 'failed')) return;
  const key = state.latest + (state.ready ? "-ready" : "-available");
  if (notifiedUpdateVersion === key) return;
  notifiedUpdateVersion = key;
  if (deckWindow?.isFocused()) return;
  sendSystemNotification(
    "app-update-" + key,
    state.ready
      ? L(`Mirage v${state.latest} 已准备就绪`, `Mirage v${state.latest} is ready`)
      : L(`发现 Mirage 新版本 v${state.latest}`, `Mirage v${state.latest} is available`),
    state.ready
      ? L("安装包已校验，点击查看更新。", "Download verified. Click to review the update.")
      : L("点击查看版本说明和下载选项。", "Click to see release notes and download options."),
    () => openDeckAt("updates"),
  );
}

function setupIpc(research: ResearchStore, link: ResearchLink, study: ResearchStore): void {
  const requireDeck = (event: Electron.IpcMainInvokeEvent) => {
    if (
      !deckWindow ||
      event.sender !== deckWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw Error("Invalid sender");
  };
  const deckIndex = getUiDistIndex();
  dispatch?.onChange(() => {
    const win = deckWindow;
    if (isQuitting || !win || win.isDestroyed()) return;
    const contents = win.webContents;
    if (!contents.isDestroyed() && contents.mainFrame.url.startsWith("file:") &&
        fileURLToPath(contents.mainFrame.url) === deckIndex) {
      contents.send("mirage:dispatch-changed");
    }
  });
  const requireLocalDeck = (event: Electron.IpcMainInvokeEvent) => {
    requireDeck(event);
    if (!deckWindow || fileURLToPath(event.sender.mainFrame.url) !== deckIndex) {
      throw Error("Local desktop required");
    }
    return deckWindow;
  };
  const requireLocalUi = (event: Electron.IpcMainInvokeEvent) => {
    const sender = [deckWindow, trayWindow].find(
      win => win && !win.isDestroyed() && win.webContents === event.sender,
    );
    if (!sender || event.senderFrame !== event.sender.mainFrame ||
        !isAllowedUiUrl(event.sender.mainFrame.url)) {
      throw Error("Invalid sender");
    }
    return sender;
  };
  ipcMain.handle("mirage:agents", (event, op: unknown, input: unknown) => {
    requireLocalDeck(event);
    if (installing || isQuitting || quitPromptOpen || !agents) throw Error("busy");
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
  // The dev deck can exercise the last native build, never publish a Python source path.
  const bundleDir = app.isPackaged ? join(process.resourcesPath, "dispatch")
    : join(__dirname, "../../../output/dispatch-build/dist/mirage-dispatch");
  const workerRef = dispatchWorker(app.isPackaged, process.resourcesPath, join(__dirname, "../../../.."));
  const gatewayRef = () => {
    if (!mirage || installing || isQuitting || quitPromptOpen) throw Error("Unavailable");
    return mirage;
  };
  const onboarding = dispatchOnboarding(bundleDir, DATA_DIR, gatewayRef, L);
  const poolManager = createDispatchPoolManager(DATA_DIR, workerRef, gatewayRef);
  poolManager.ensureCli();
  void poolManager.autoSync().catch(() => {});
  const syncPoolOnStoreChange = () => { void poolManager.autoSync().catch(() => {}); };
  const unsubPool = mirage?.store.onRoutesChanged(syncPoolOnStoreChange);
  if (unsubPool) app.once("will-quit", unsubPool);
  // Only the installed local deck can operate the private queue.
  ipcMain.handle("mirage:dispatch", (event, op: unknown, ...args: unknown[]) => {
    requireLocalDeck(event);
    if (installing || isQuitting || quitPromptOpen || !dispatch) throw Error("Dispatch unavailable");
    const confirm = async (message: string, detail: string, accept: string) => {
      const parent = requireLocalDeck(event);
      const result = await dialog.showMessageBox(parent, {type:"question", message, detail,
        buttons:[accept, L("取消","Cancel")], defaultId:0, cancelId:1});
      requireLocalDeck(event);
      return result.response === 0 && !isQuitting && !installing && !quitPromptOpen;
    };
    switch (op) {
      case "create-personal": return onboarding.create(args[0], confirm);
      case "registration": return onboarding.registration(args[0], args[1], args[2], confirm);
      case "connection-setup": return onboarding.connection();
      case "pool-state": return poolManager.state();
      case "pool-sync": return poolManager.autoSync().then(state => state ?? poolManager.state());
      case "save-pool": return poolManager.save(args[0]);
      case "save-pool-limit": return poolManager.saveLimit(args[0]);
      case "pick-agent-binary": {
        const agentId = args[0];
        if (agentId !== "claude" && agentId !== "codex") throw Error("Invalid agent id");
        const parent = requireLocalDeck(event);
        return dialog.showOpenDialog(parent, { properties: ["openFile"] }).then(async choice => {
          if (choice.canceled || !choice.filePaths[0]) return null;
          requireLocalDeck(event);
          return poolManager.setCustomAgentPath(agentId, choice.filePaths[0]);
        });
      }
      case "connect-prompt": return poolManager.connectPrompt(args[0] === "en" ? "en" : "zh");
      case "pool-report": return dispatch.poolReport(typeof args[0] === "number" ? args[0] : 7);
      case "pool-page": return dispatch.poolPage(args[0] as Parameters<DesktopDispatch["page"]>[0], args[1] as number, args[2] as string | undefined);
      case "pool-get": return dispatch.poolGet(args[0] as string);
      case "pool-review": return dispatch.poolReview(args[0] as string, args[1] as boolean, args[2] as string);
      case "pool-cancel": return dispatch.poolCancel(args[0] as string);
      case "project-setup": {
        if (args[0] === "personal") return onboarding.inspect();
        if (args[0] !== "choose") throw Error("Invalid project selection");
        const parent = requireLocalDeck(event);
        return dialog.showOpenDialog(parent, {properties: ["openDirectory"]}).then(choice => {
          if (choice.canceled || !choice.filePaths[0]) return null;
          requireLocalDeck(event);
          return onboarding.inspect(choice.filePaths[0]);
        });
      }
      case "begin-verification": return beginVerification(DATA_DIR, args[0]);
      case "verification": return readVerification(DATA_DIR);
      case "cancel-verification": return cancelVerification(DATA_DIR, args[0]);
      case "headless-access": return readHeadlessAccess(DATA_DIR);
      case "set-headless-access": return changeHeadlessAccess(DATA_DIR, args[0], args[1], args[2]);
      case "overview": return dispatch.overview();
      case "demo": return dispatch.demo(args[0]);
      case "status": return dispatch.status().then(status => ({
        ...status, dispatchAPI: updatePrefs.dispatchAPI !== false, dispatchClaude: updatePrefs.dispatchClaude !== false,
      }));
      case "quality": return dispatch.quality(args[0] as Parameters<DesktopDispatch["quality"]>[0]);
      case "stats": return dispatch.stats(args[0] as Parameters<DesktopDispatch["stats"]>[0]);
      case "list": return dispatch.list();
      case "page": return dispatch.page(args[0] as Parameters<DesktopDispatch["page"]>[0], args[1] as number, args[2] as string | undefined);
      case "get": return dispatch.get(args[0] as string);
      case "review": {
        // Sample only a newly committed manual decision. A study error must never
        // obscure a successful decision or trigger a second submission.
        let observe: ReturnType<ResearchStore["begin"]>;
        try { observe = study.begin(); } catch { /* No sample. */ }
        return dispatch.review(args[0] as string, args[1] as boolean, args[2] as string).then(row => {
          try {
            if (row.state === "accepted") observe?.(true);
            if (row.state === "failed" && row.reason === "rejected") observe?.(false);
          } catch { /* Preserve the receipt. */ }
          return row;
        });
      }
      case "cancel": return dispatch.cancel(args[0] as string);
      case "run": {
        // Applies only to new desktop model jobs. CLI projects own their own policies.
        const input = args[0] as Parameters<DesktopDispatch["run"]>[0];
        if (input && input.kind !== 'count' && input.kind !== 'json' &&
            (input.executor === 'claude' ? updatePrefs.dispatchClaude : updatePrefs.dispatchAPI) === false) {
          throw Error('Desktop dispatch executor disabled');
        }
        return dispatch.run(input);
      }
      default: throw Error("Unknown dispatch action");
    }
  });
  ipcMain.handle("mirage:study-status", event => {
    requireLocalDeck(event);
    return study.status();
  });
  ipcMain.handle("mirage:study-choose", (event, enabled: unknown) => {
    requireLocalDeck(event);
    if (typeof enabled !== "boolean") throw Error("Explicit choice required");
    try { return study.choose(enabled); }
    catch { throw Error("Could not save Dispatch study preference"); }
  });
  ipcMain.handle("mirage:research-status", event => {
    requireLocalDeck(event);
    return link.status();
  });
  ipcMain.handle("mirage:research-choose", (event, enabled: unknown) => {
    requireLocalDeck(event);
    if (typeof enabled !== "boolean") throw Error("Explicit choice required");
    try { return link.chooseStudy(enabled); }
    catch { throw Error("Could not save research preference"); }
  });
  ipcMain.handle("mirage:research-delivery", async (event, action: unknown) => {
    requireLocalDeck(event);
    if (action !== "enable" && action !== "disable" && action !== "sync" && action !== "clear")
      throw Error("Invalid delivery action");
    try { return await link.change(action); }
    catch { throw Error("Research delivery unavailable"); }
  });
  function saveReport(store: ResearchStore, prefix: string) {
    return async (event: Electron.IpcMainInvokeEvent, sha: unknown) => {
      const parent = requireLocalDeck(event);
      if (typeof sha !== "string" || store.status().preview?.sha256 !== sha) {
        throw Error("Refresh the report preview");
      }
      const result = await dialog.showSaveDialog(parent, {
        title: L("导出本机研究周报", "Export local research report"),
        defaultPath: prefix + sha.slice(0, 12) + ".json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (result.canceled || !result.filePath) return "cancelled";
      requireLocalDeck(event);
      try { store.save(sha, result.filePath); }
      catch { throw Error("Could not export research report"); }
      return "saved";
    };
  }
  ipcMain.handle("mirage:research-export", saveReport(research, "Mirage-"));
  ipcMain.handle("mirage:study-export", saveReport(study, "Mirage-Dispatch-"));
  ipcMain.handle("mirage:open-cc-switch", async (event, target: unknown, model?: unknown) => {
    requireDeck(event);
    if (!mirage) return false;
    try {
      const url = ccSwitchImportUrl(target, model, mirage.port, mirage.store.getRoutes().slots);
      if (!app.getApplicationNameForProtocol(url)) return false;
      await shell.openExternal(url);
      return true;
    } catch { return false; }
  });
  ipcMain.handle("mirage:version", () => app.getVersion());
  ipcMain.handle("mirage:get-update-state", () => cachedUpdate ?? null);
  ipcMain.handle("mirage:check-update", async (event) => {
    requireDeck(event);
    try {
      const state = await updates.check();
      recordUpdateSuccess();
      return state;
    } catch (e) {
      return { error: e instanceof UpdateCheckError ? e.kind : "check" };
    }
  });
  ipcMain.handle("mirage:download-update", async (event, version: string) => {
    requireDeck(event);
    await updates.download(version);
    return updates.state;
  });
  ipcMain.handle("mirage:install-update", async (event, version: string) => {
    requireDeck(event);
    await updates.confirm(version);
    return updates.state;
  });
  ipcMain.handle("mirage:update-later", (event, version: string) => {
    requireDeck(event);
    updates.later(version);
  });
  ipcMain.handle("mirage:cancel-update", (event) => {
    requireDeck(event);
    updates.cancel();
  });
  // A hidden launch or tray render never consumes the first visible upgrade.
  const historyFile = join(DATA_DIR, "desktop-version.txt");
  ipcMain.handle("mirage:highlights", (event, legacy: boolean, ack: boolean) => {
    requireDeck(event);
    const current = app.getVersion();
    let previous: string | undefined;
    try {
      previous = readFileSync(historyFile, "utf8").trim();
    } catch {}
    if (!previous && (legacy === true || updateArg || process.argv.includes("--updated")))
      previous = "0.3.12";
    if (shouldShowHighlights(current, previous) && !ack) return current;
    if (!previous || shouldShowHighlights(current, previous)) {
      mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(historyFile, current, { mode: 0o600 });
    }
    return null;
  });
  ipcMain.handle("mirage:language", (event, lang: unknown) => {
    if (event.sender !== deckWindow?.webContents || (lang !== "zh" && lang !== "en") || language === lang)
      return;
    language = lang;
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(LANGUAGE_PATH, lang, { mode: 0o600 });
  });
  ipcMain.handle("mirage:show-tray", () => toggleTrayPopover());
  ipcMain.handle("mirage:manage", () => openDeckAt("manage"));
  ipcMain.handle("mirage:routes-changed", (event, restart?: boolean) => {
    if (restart === true && event.sender === trayWindow?.webContents) openDeckAt("routes-updated");
    const other = event.sender === deckWindow?.webContents ? trayWindow : deckWindow;
    if (other && !other.isDestroyed()) other.webContents.send("mirage:refresh-state");
    void poolManager.autoSync().catch(() => {});
  });
  ipcMain.handle("mirage:get-connection", (event) => {
    const sender = requireLocalUi(event);
    return {
      baseUrl: `http://127.0.0.1:${mirage?.port ?? PORT}`,
      adminToken: mirage?.adminToken ?? "",
      port: mirage?.port ?? PORT,
      mode: sender === trayWindow ? "tray" : "deck",
    };
  });
  ipcMain.handle("mirage:open-deck", () => {
    trayWindow?.hide();
    createDeckWindow();
  });
  ipcMain.handle("mirage:hide-window", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === deckWindow) hideDeckWindow();
    else win?.hide();
  });
  ipcMain.handle("mirage:quit-app", () => requestQuit());
  ipcMain.handle("mirage:get-prefs", () => readDesktopPrefs());
  ipcMain.handle("mirage:set-prefs", (_event, patch: Partial<DesktopPrefs>) =>
    updateDesktopPrefs(patch ?? {}),
  );
}

process.on("uncaughtException", err => {
  console.error("[mirage-desktop] uncaughtException:", err);
});
process.on("unhandledRejection", reason => {
  console.error("[mirage-desktop] unhandledRejection:", reason);
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    createDeckWindow();
  });

  app.whenReady().then(async () => {
    // A replacement at the same path can leave the previous artwork on the running tile.
    if (process.platform === "darwin") {
      const icon = join(brandingDir, "MirageDock.png");
      if (existsSync(icon)) app.dock?.setIcon(icon);
    }
    const resolvedConfigPath =
      process.env.MIRAGE_CONFIG_PATH ??
      (app.isPackaged ? join(homedir(), ".gemini", "config", "config.json") : undefined);
    activeConfigPath = resolvedConfigPath;
    if (app.isPackaged && !process.env.MIRAGE_ALLOW_REAL_CONFIG) {
      process.env.MIRAGE_ALLOW_REAL_CONFIG = "1";
    }
    // Never include consent or samples in gateway backups or WebDAV transfers.
    const scope = createHash("sha256").update(DATA_DIR).digest("hex");
    const lab = join(app.getPath("userData"), "research");
    const pair = process.platform === "darwin" && app.isPackaged && !UI_DEV_URL &&
      !process.env.MIRAGE_DATA_DIR && !process.env.MIRAGE_CONFIG_PATH ? readPair(lab) : undefined;
    const research = new ResearchStore(join(lab, scope + ".sqlite3"), Date.now, pair?.binding);
    const link = new ResearchLink(lab, research, pair);
    const study = dispatchStudy(join(lab, scope + "-dispatch.sqlite3"));
    const pruneResearch = () => { research.status(); study.status(); };
    pruneResearch();
    const expireResearch = setInterval(pruneResearch, 60 * 60 * 1000);
    expireResearch.unref();
    app.once("will-quit", () => { clearInterval(expireResearch); link.close(); research.close(); study.close(); });
    mirage = createMirageServer({
      beginStreamSample: UI_DEV_URL ? undefined : () => research.begin(),
      beforeBridgeOff: () => {
        if (readDesktopPrefs().autoTakeoverOnLaunch) updateDesktopPrefs({autoTakeoverOnLaunch:false});
      },
      onWorkChange: active=>updates?.work(active + (dispatch?.active ?? 0)),
      port: PORT,
      watch: true,
      adminToken: process.env.MIRAGE_ADMIN_TOKEN,
      configPath: resolvedConfigPath,
      dataDir: DATA_DIR,
    });
    await mirage.start();
    const gateway = mirage;
    agents = new AgentManager({
      clientBusy: gateway.clientBusy,
      syncBlocked: localClients ? syncBlocked : undefined,
      port: gateway.port, dataDir: DATA_DIR, slots: () => gateway.store.getRoutes().slots,
      home: localClients ? homedir() : join(DATA_DIR, "agent-sandbox"),
      // Device-only snapshots must never be exported in a gateway backup.
      stateDir: join(app.getPath("userData"), "agent-snapshots", localClients ? "local" : "sandbox-" + scope),
      installed: createAgentInstallProbe(localClients ? homedir() : undefined),
      launch: localClients ? createAgentLauncher(homedir()) : undefined,
      launchReady: localClients ? command => canLaunchAgent(homedir(), command) : undefined,
    });
    app.once("will-quit", () => agents?.close());
    const catalogSync = watchAgentCatalogs(gateway.store, agents,
      () => installing || isQuitting || quitPromptOpen, broadcastRefresh);
    app.on("browser-window-focus", catalogSync.focus);
    app.once("will-quit", () => {
      app.off("browser-window-focus", catalogSync.focus);
      catalogSync.close();
    });
    attachInspectorNotifications(mirage);

    const prefs = readDesktopPrefs();
    // Optional Auto-Takeover on Launch: engages when slots exist and config is Official Direct or Missing
    if (prefs.autoTakeoverOnLaunch && !updateArg && !rolledBack) {
      try {
        const routes = mirage.store.getRoutes();
        const status = mirage.takeover.status();
        if (routes.slots.length > 0 && !status.configInvalid && !status.gatewayEnabled && (status.status === "unmanaged" || status.status === "missing")) {
          applyTakeover(mirage);
          autoBridgeNotice = true;
          sendSystemNotification("auto-takeover", L("Mirage 已自动接管 Antigravity", "Mirage bridge enabled"), L("配置已写入，如客户端已打开请重启。", "Configuration saved. Restart Antigravity if already running."),()=>openDeckAt("restart"));
        }
      } catch (err) {
        sendSystemNotification("auto-takeover-failed",L("自动接管失败","Auto-takeover failed"),L("请打开体检查看配置状态。","Open Health to review the configuration."),()=>openDeckAt("routing",true));
      }
    }

    updatePrefs=prefs;
    updates=new UpdateController({
      current:app.getVersion(),root:join(DATA_DIR,'updates'),prefs:()=>updatePrefs,
      online:()=>net.isOnline(),now:()=>performance.now(),publish:publishUpdate,
      install:applyVerifiedUpdate,canReplace:async()=>!!await installTarget(),report:recordUpdateIssue,
    });
    updates.work(mirage.activeRequests);
    dispatch = new DesktopDispatch(
      dispatchWorker(app.isPackaged, process.resourcesPath, join(__dirname, "../../../..")),
      app.getPath("userData"), DATA_DIR, mirage,
      () => { if (!isQuitting && mirage) updates.work(mirage.activeRequests + (dispatch?.active ?? 0)); },
    );
    app.once("will-quit", () => dispatch?.close());
    setupIpc(research, link, study);
    link.start();
    setupTray();
    const restored=updates.restore().catch(()=>{});
    if(app.isPackaged){
      const idleTimer=setInterval(()=>{
        if(!isQuitting&&!quitPromptOpen)void updates.tick().catch(()=>{});
      },2000);
      idleTimer.unref();
      app.once('will-quit',()=>{clearInterval(idleTimer);updates.close()});
    }
    if(process.argv.includes('--mirage-install-failed')){
      void dialog.showMessageBox({type:'warning',message:L('安装未完成，请在「设置 → 通用 → 软件更新」中重试。','Installation failed. Retry in Settings → General → Software update.')});
    }

    let bgChecking = false;
    let lastBgCheckAt = 0;
    const runBackgroundUpdateCheck = async (force = false, retry = false): Promise<void> => {
      if (bgChecking || !app.isPackaged || isQuitting) return;
      const now = Date.now();
      if (!force && lastBgCheckAt && now - lastBgCheckAt < 30 * 60 * 1000) return;
      const p = readDesktopPrefs();
      if (!p.autoCheckUpdates) return;
      if (!retry) clearUpdateRetry();
      bgChecking = true;
      lastBgCheckAt = now;
      try {
        await restored;
        await updates.check();
        recordUpdateSuccess();
      } catch (error) {
        if (!retry) scheduleUpdateRetry(error, () => runBackgroundUpdateCheck(true, true));
      } finally {
        bgChecking = false;
      }
    };
    const initialUpdateTimer = setTimeout(() => { void runBackgroundUpdateCheck(true); }, 15_000);
    initialUpdateTimer.unref();
    const periodicUpdateTimer = setInterval(() => { void runBackgroundUpdateCheck(true); }, 2 * 60 * 60 * 1000);
    periodicUpdateTimer.unref();
    app.on("browser-window-focus", () => { void runBackgroundUpdateCheck(false); });

    let launchedHidden = process.argv.includes("--hidden");
    try {
      const login = app.getLoginItemSettings();
      launchedHidden ||= login.wasOpenedAsHidden || (process.platform === "darwin" && login.wasOpenedAtLogin);
    } catch {
      // ignore
    }
    if (!launchedHidden) {
      createDeckWindow();
    } else if (!deckWindow) {
      deckDock?.hide();
    }

    app.once("will-quit", () => deckDock?.dispose());
    app.on("activate", () => createDeckWindow());
    if (updateArg) await markReady();
    if (rolledBack) void dialog.showMessageBox({
      type: "warning",
      message: L("新版未能启动，已恢复原版本。","Startup failed. Your previous version was restored."),
      detail: L("请检查系统安装权限，或从下载目录手动安装。","Check macOS permissions or install manually from Downloads."),
    });
  }).catch(err => {
    console.error("[mirage-desktop] startup failed:", err);
    const msg = err instanceof Error ? err.message : String(err);
    const detail = /EADDRINUSE/i.test(msg)
      ? L(`本地端口 ${PORT} 已被其他进程占用。请关闭冲突进程或通过 MIRAGE_PORT 指定其他端口后重试。\n\n原始错误：${msg}`, `Port ${PORT} is in use. Close the conflicting application or set MIRAGE_PORT.\n\n${msg}`)
      : msg;
    if (!updateArg) dialog.showErrorBox(L("Mirage 启动失败", "Mirage failed to start"), detail);
    quitConfirmed = true;
    app.exit(1);
  });
}

app.on("before-quit", event => {
  if (!quitConfirmed) {
    event.preventDefault();
    void requestQuit();
  }
});
