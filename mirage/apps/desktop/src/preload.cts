import { contextBridge, ipcRenderer } from "electron";

import type { AgentAPI, DispatchAPI } from "@agy-mirage/core";
import type {DesktopPrefs,UpdateState} from './update-types.js';
import type { DeliveryAction, ResearchStatus } from "./research-types.js";
declare const location: { readonly protocol: string };
export interface MirageDesktopBridge {
  platform: NodeJS.Platform;
  openCcSwitch(app:string, model?:string):Promise<boolean>;
  version():Promise<string>;
  getUpdateState(): Promise<UpdateState | null>;
  checkUpdate():Promise<UpdateState|{error:string}>;
  downloadUpdate(version:string):Promise<UpdateState|undefined>;
  remindLater(version:string):Promise<void>;
  installUpdate(version:string):Promise<UpdateState|undefined>;
  cancelUpdate():Promise<void>;
  highlights(legacy:boolean,ack:boolean):Promise<string|null>;
  agents?: AgentAPI;
  dispatch?: DispatchAPI;
  researchDelivery?(action: DeliveryAction): Promise<ResearchStatus>;
  studyStatus?(): Promise<ResearchStatus>;
  studyChoose?(enabled: boolean): Promise<ResearchStatus>;
  studyExport?(sha256: string): Promise<"saved" | "cancelled">;
  researchStatus?(): Promise<ResearchStatus>;
  researchChoose?(enabled: boolean): Promise<ResearchStatus>;
  researchExport?(sha256: string): Promise<"saved" | "cancelled">;
  getConnection(): Promise<{ baseUrl: string; adminToken: string; port: number; mode: "deck" | "tray" }>;
  showTray(): Promise<void>;
  manageBridge(): Promise<void>;
  setLanguage(lang:"zh"|"en"): Promise<void>;
  routesChanged(restart?: boolean): Promise<void>;
  openDeck(): Promise<void>;
  hideWindow(): Promise<void>;
  quitApp(): Promise<void>;
  getPrefs(): Promise<DesktopPrefs>;
  setPrefs(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  getPoolSyncError?(): Promise<string | null>;
  onPoolSyncError?(cb: (message: string | null) => void): () => void;
  onNavigate(cb: (page: string) => void): () => void;
  onOpenDiagnostics(cb: () => void): () => void;
  onRefreshState(cb: () => void): () => void;
  onUpdateAvailable(cb: (info: UpdateState) => void): () => void;
}

// Native notifications can open the first window before React subscribes.
let pendingPage: string | undefined;
let navigate: ((page: string) => void) | undefined;
let pendingDiagnostics=false;
let diagnostics:(()=>void)|undefined;
ipcRenderer.on("mirage:navigate", (_event,page:string)=>{if(navigate)navigate(page);else pendingPage=page});
ipcRenderer.on("mirage:open-diagnostics",()=>{if(diagnostics)diagnostics();else pendingDiagnostics=true});
const api: MirageDesktopBridge = {
  platform: process.platform,
  openCcSwitch: (app, model) => ipcRenderer.invoke("mirage:open-cc-switch", app, model),
  version: () => ipcRenderer.invoke("mirage:version"),
  getUpdateState: () => ipcRenderer.invoke("mirage:get-update-state"),
  checkUpdate: () => ipcRenderer.invoke("mirage:check-update"),
  downloadUpdate: version => ipcRenderer.invoke("mirage:download-update",version),
  remindLater: version => ipcRenderer.invoke("mirage:update-later",version),
  installUpdate: version => ipcRenderer.invoke("mirage:install-update",version),
  cancelUpdate:()=>ipcRenderer.invoke("mirage:cancel-update"),
  highlights:(legacy,ack)=>ipcRenderer.invoke("mirage:highlights",legacy,ack),
  ...(location.protocol === "file:" && {
    agents: {
      sandbox: !process.argv.includes("--mirage-local-clients"),
      list: () => ipcRenderer.invoke("mirage:agents", "list"),
      sync: (id: string) => ipcRenderer.invoke("mirage:agents", "sync", id),
      revealBackup: (id: string) => ipcRenderer.invoke("mirage:agents", "reveal", id),
      preview: (request: Parameters<AgentAPI["preview"]>[0]) => ipcRenderer.invoke("mirage:agents", "preview", request),
      apply: (id: string) => ipcRenderer.invoke("mirage:agents", "apply", id),
    },
    dispatch: {
      createPersonal: (input: Parameters<NonNullable<DispatchAPI["createPersonal"]>>[0]) => ipcRenderer.invoke("mirage:dispatch", "create-personal", input),
      registration: (host: "claude" | "codex" | "claude-desktop", action: "status" | "add" | "remove", pin?: string) => ipcRenderer.invoke("mirage:dispatch", "registration", host, action, pin),
      connectionSetup: () => ipcRenderer.invoke("mirage:dispatch", "connection-setup"),
      projectSetup: (choice: "personal" | "choose") => ipcRenderer.invoke("mirage:dispatch", "project-setup", choice),
      poolState: () => ipcRenderer.invoke("mirage:dispatch", "pool-state"),
      syncPool: () => ipcRenderer.invoke("mirage:dispatch", "pool-sync"),
      savePoolLimit: (limit: number) => ipcRenderer.invoke("mirage:dispatch", "save-pool-limit", limit),
      savePool: (config: Parameters<NonNullable<DispatchAPI["savePool"]>>[0]) => ipcRenderer.invoke("mirage:dispatch", "save-pool", config),
      pickAgentBinary: (agent: "claude" | "codex") => ipcRenderer.invoke("mirage:dispatch", "pick-agent-binary", agent),
      connectPrompt: (lang: "zh" | "en") => ipcRenderer.invoke("mirage:dispatch", "connect-prompt", lang),
      poolReport: (days: number) => ipcRenderer.invoke("mirage:dispatch", "pool-report", days),
      poolPage: (filter: Parameters<DispatchAPI["page"]>[0], offset: number, id?: string) => ipcRenderer.invoke("mirage:dispatch", "pool-page", filter, offset, id),
      poolGet: (id: string) => ipcRenderer.invoke("mirage:dispatch", "pool-get", id),
      poolReview: (id: string, accept: boolean, artifactSha256: string) => ipcRenderer.invoke("mirage:dispatch", "pool-review", id, accept, artifactSha256),
      poolCancel: (id: string) => ipcRenderer.invoke("mirage:dispatch", "pool-cancel", id),
      beginVerification: (project?: string) => ipcRenderer.invoke("mirage:dispatch", "begin-verification", project),
      verification: () => ipcRenderer.invoke("mirage:dispatch", "verification"),
      cancelVerification: (code: string) => ipcRenderer.invoke("mirage:dispatch", "cancel-verification", code),
      headlessAccess: () => ipcRenderer.invoke("mirage:dispatch", "headless-access"),
      setHeadlessAccess: (...args: Parameters<NonNullable<DispatchAPI["setHeadlessAccess"]>>) =>
        ipcRenderer.invoke("mirage:dispatch", "set-headless-access", ...args),
      demo: (scenario: "ok" | "recover" | "exhausted") => ipcRenderer.invoke("mirage:dispatch", "demo", scenario),
      overview: () => ipcRenderer.invoke("mirage:dispatch", "overview"),
      status: () => ipcRenderer.invoke("mirage:dispatch", "status"),
      list: () => ipcRenderer.invoke("mirage:dispatch", "list"),
      page: (filter: Parameters<DispatchAPI["page"]>[0], offset: number, id?: string) => ipcRenderer.invoke("mirage:dispatch", "page", filter, offset, id),
      quality: (period: Parameters<DispatchAPI["quality"]>[0]) => ipcRenderer.invoke("mirage:dispatch", "quality", period),
      stats: (period: Parameters<DispatchAPI["stats"]>[0]) => ipcRenderer.invoke("mirage:dispatch", "stats", period),
      get: (id: string) => ipcRenderer.invoke("mirage:dispatch", "get", id),
      review: (id: string, accept: boolean, artifactSha256: string) =>
        ipcRenderer.invoke("mirage:dispatch", "review", id, accept, artifactSha256),
      cancel: (id: string) => ipcRenderer.invoke("mirage:dispatch", "cancel", id),
      run: (input: Parameters<DispatchAPI["run"]>[0]) => ipcRenderer.invoke("mirage:dispatch", "run", input),
      onChange: (listener: () => void) => {
        const handler = () => listener();
        ipcRenderer.on("mirage:dispatch-changed", handler);
        return () => { ipcRenderer.removeListener("mirage:dispatch-changed", handler); };
      },
    },
    researchDelivery: (action: DeliveryAction) => ipcRenderer.invoke("mirage:research-delivery",action),
    studyStatus: () => ipcRenderer.invoke("mirage:study-status"),
    studyChoose: (enabled: boolean) => ipcRenderer.invoke("mirage:study-choose",enabled),
    studyExport: (sha: string) => ipcRenderer.invoke("mirage:study-export",sha),
    researchStatus: () => ipcRenderer.invoke("mirage:research-status"),
    researchChoose: (enabled: boolean) => ipcRenderer.invoke("mirage:research-choose", enabled),
    researchExport: (sha256: string) => ipcRenderer.invoke("mirage:research-export", sha256),
  }),
  getConnection: () => ipcRenderer.invoke("mirage:get-connection"),
  showTray: () => ipcRenderer.invoke("mirage:show-tray"),
  manageBridge: () => ipcRenderer.invoke("mirage:manage"),
  routesChanged: (restart?: boolean) => ipcRenderer.invoke("mirage:routes-changed", restart),
  setLanguage: lang => ipcRenderer.invoke("mirage:language", lang),
  openDeck: () => ipcRenderer.invoke("mirage:open-deck"),
  hideWindow: () => ipcRenderer.invoke("mirage:hide-window"),
  quitApp: () => ipcRenderer.invoke("mirage:quit-app"),
  getPrefs: () => ipcRenderer.invoke("mirage:get-prefs"),
  setPrefs: (patch: Partial<DesktopPrefs>) => ipcRenderer.invoke("mirage:set-prefs", patch),
  getPoolSyncError: () => ipcRenderer.invoke("mirage:get-pool-sync-error"),
  onPoolSyncError: cb => {
    const handler = (_event: Electron.IpcRendererEvent, message: string | null) => cb(message);
    ipcRenderer.on("mirage:pool-sync-error", handler);
    return () => ipcRenderer.removeListener("mirage:pool-sync-error", handler);
  },
  onNavigate: cb => {
    navigate=cb;
    if(pendingPage){cb(pendingPage);pendingPage=undefined}
    return ()=>{if(navigate===cb)navigate=undefined};
  },
  onOpenDiagnostics: cb => {
    diagnostics=cb;
    if(pendingDiagnostics){pendingDiagnostics=false;cb()}
    return ()=>{if(diagnostics===cb)diagnostics=undefined};
  },
  onRefreshState: cb => {
    const handler = () => cb();
    ipcRenderer.on("mirage:refresh-state", handler);
    return () => ipcRenderer.removeListener("mirage:refresh-state", handler);
  },
  onUpdateAvailable: cb => {
    const handler = (_event: Electron.IpcRendererEvent, info: UpdateState) => cb(info);
    ipcRenderer.on("mirage:update-available", handler);
    return () => ipcRenderer.removeListener("mirage:update-available", handler);
  },
};

contextBridge.exposeInMainWorld("mirageDesktop", api);
