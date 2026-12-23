import { contextBridge, ipcRenderer } from "electron";

import type { AgentAPI } from "@dispatch/core";
import type {DesktopPrefs,UpdateState} from './update-types.js';
declare const location: { readonly protocol: string };
export interface DispatchDesktopBridge {
  platform: NodeJS.Platform;
  initialLanguage?: "zh" | "en";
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
ipcRenderer.on("dispatch:navigate", (_event,page:string)=>{if(navigate)navigate(page);else pendingPage=page});
ipcRenderer.on("dispatch:open-diagnostics",()=>{if(diagnostics)diagnostics();else pendingDiagnostics=true});
function detectPosixInitialLanguage(env: NodeJS.ProcessEnv): "zh" | "en" | undefined {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const raw = env[key]?.trim();
    if (raw) return /^zh(?:[-_.]|$)/i.test(raw) ? "zh" : "en";
  }
  const first = env.LANGUAGE?.split(":").map(part => part.trim()).find(Boolean);
  if (first) return /^zh(?:[-_.]|$)/i.test(first) ? "zh" : "en";
  return undefined;
}
const api: DispatchDesktopBridge = {
  platform: process.platform,
  initialLanguage: detectPosixInitialLanguage(process.env),
  openCcSwitch: (app, model) => ipcRenderer.invoke("dispatch:open-cc-switch", app, model),
  version: () => ipcRenderer.invoke("dispatch:version"),
  getUpdateState: () => ipcRenderer.invoke("dispatch:get-update-state"),
  checkUpdate: () => ipcRenderer.invoke("dispatch:check-update"),
  downloadUpdate: version => ipcRenderer.invoke("dispatch:download-update",version),
  remindLater: version => ipcRenderer.invoke("dispatch:update-later",version),
  installUpdate: version => ipcRenderer.invoke("dispatch:install-update",version),
  cancelUpdate:()=>ipcRenderer.invoke("dispatch:cancel-update"),
  highlights:(legacy,ack)=>ipcRenderer.invoke("dispatch:highlights",legacy,ack),
  ...(location.protocol === "file:" && {
    agents: {
      sandbox: !process.argv.includes("--dispatch-local-clients"),
      list: () => ipcRenderer.invoke("dispatch:agents", "list"),
      sync: (id: string) => ipcRenderer.invoke("dispatch:agents", "sync", id),
      revealBackup: (id: string) => ipcRenderer.invoke("dispatch:agents", "reveal", id),
      preview: (request: Parameters<AgentAPI["preview"]>[0]) => ipcRenderer.invoke("dispatch:agents", "preview", request),
      apply: (id: string) => ipcRenderer.invoke("dispatch:agents", "apply", id),
    },
  }),
  getConnection: () => ipcRenderer.invoke("dispatch:get-connection"),
  showTray: () => ipcRenderer.invoke("dispatch:show-tray"),
  manageBridge: () => ipcRenderer.invoke("dispatch:manage"),
  routesChanged: (restart?: boolean) => ipcRenderer.invoke("dispatch:routes-changed", restart),
  setLanguage: lang => ipcRenderer.invoke("dispatch:language", lang),
  openDeck: () => ipcRenderer.invoke("dispatch:open-deck"),
  hideWindow: () => ipcRenderer.invoke("dispatch:hide-window"),
  quitApp: () => ipcRenderer.invoke("dispatch:quit-app"),
  getPrefs: () => ipcRenderer.invoke("dispatch:get-prefs"),
  setPrefs: (patch: Partial<DesktopPrefs>) => ipcRenderer.invoke("dispatch:set-prefs", patch),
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
    ipcRenderer.on("dispatch:refresh-state", handler);
    return () => ipcRenderer.removeListener("dispatch:refresh-state", handler);
  },
  onUpdateAvailable: cb => {
    const handler = (_event: Electron.IpcRendererEvent, info: UpdateState) => cb(info);
    ipcRenderer.on("dispatch:update-available", handler);
    return () => ipcRenderer.removeListener("dispatch:update-available", handler);
  },
};

contextBridge.exposeInMainWorld("dispatchDesktop", api);
