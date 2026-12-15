import {
  beginVerification,
  cancelVerification,
  readVerification,
  readHeadlessAccess,
  changeHeadlessAccess,
} from "@agy-mirage/core";
import { dialog, ipcMain } from "electron";
import { dispatchOnboarding } from "../dispatch-onboarding.js";
import { createDispatchPoolManager } from "../dispatch-pool.js";
import type { ResearchStore } from "../research.js";
import type { IpcContext } from "./context.js";

export interface DispatchIpcDeps {
  onboarding: ReturnType<typeof dispatchOnboarding>;
  poolManager: ReturnType<typeof createDispatchPoolManager>;
  study: ResearchStore;
}

export function registerDispatchIpc(ctx: IpcContext, { onboarding, poolManager, study }: DispatchIpcDeps): void {
  // Only the installed local deck can operate the private queue.
  ipcMain.handle("mirage:dispatch", (event, op: unknown, ...args: unknown[]) => {
    ctx.requireLocalDeck(event);
    const dispatch = ctx.dispatch();
    if (ctx.installing() || ctx.isQuitting() || ctx.quitPromptOpen() || !dispatch) throw Error("Dispatch unavailable");
    const confirm = async (message: string, detail: string, accept: string) => {
      const parent = ctx.requireLocalDeck(event);
      const result = await dialog.showMessageBox(parent, {type:"question", message, detail,
        buttons:[accept, ctx.L("取消","Cancel")], defaultId:0, cancelId:1});
      ctx.requireLocalDeck(event);
      return result.response === 0 && !ctx.isQuitting() && !ctx.installing() && !ctx.quitPromptOpen();
    };
    switch (op) {
      case "create-personal": return onboarding.create(args[0], confirm);
      case "registration": return onboarding.registration(args[0], args[1], args[2], confirm);
      case "connection-setup": return onboarding.connection();
      case "pool-state": return poolManager.state();
      case "pool-sync": return ctx.syncPool(true).then(state => state ?? poolManager.state());
      case "save-pool": return poolManager.save(args[0]);
      case "save-pool-limit": return poolManager.saveLimit(args[0]);
      case "pick-agent-binary": {
        const agentId = args[0];
        if (agentId !== "claude" && agentId !== "codex") throw Error("Invalid agent id");
        const parent = ctx.requireLocalDeck(event);
        return dialog.showOpenDialog(parent, { properties: ["openFile"] }).then(async choice => {
          if (choice.canceled || !choice.filePaths[0]) return null;
          ctx.requireLocalDeck(event);
          return poolManager.setCustomAgentPath(agentId, choice.filePaths[0]);
        });
      }
      case "connect-prompt": return poolManager.connectPrompt(args[0] === "en" ? "en" : "zh");
      case "pool-report": return dispatch.poolReport(typeof args[0] === "number" ? args[0] : 7);
      case "pool-page": return dispatch.poolPage(args[0] as Parameters<typeof dispatch.page>[0], args[1] as number, args[2] as string | undefined);
      case "pool-get": return dispatch.poolGet(args[0] as string);
      case "pool-review": return dispatch.poolReview(args[0] as string, args[1] as boolean, args[2] as string);
      case "pool-cancel": return dispatch.poolCancel(args[0] as string);
      case "project-setup": {
        if (args[0] === "personal") return onboarding.inspect();
        if (args[0] !== "choose") throw Error("Invalid project selection");
        const parent = ctx.requireLocalDeck(event);
        return dialog.showOpenDialog(parent, {properties: ["openDirectory"]}).then(choice => {
          if (choice.canceled || !choice.filePaths[0]) return null;
          ctx.requireLocalDeck(event);
          return onboarding.inspect(choice.filePaths[0]);
        });
      }
      case "begin-verification": return beginVerification(ctx.dataDir, args[0]);
      case "verification": return readVerification(ctx.dataDir);
      case "cancel-verification": return cancelVerification(ctx.dataDir, args[0]);
      case "headless-access": return readHeadlessAccess(ctx.dataDir);
      case "set-headless-access": return changeHeadlessAccess(ctx.dataDir, args[0], args[1], args[2]);
      case "overview": return dispatch.overview();
      case "demo": return dispatch.demo(args[0]);
      case "status": return dispatch.status().then(status => ({
        ...status, dispatchAPI: ctx.updatePrefs().dispatchAPI !== false, dispatchClaude: ctx.updatePrefs().dispatchClaude !== false,
      }));
      case "quality": return dispatch.quality(args[0] as Parameters<typeof dispatch.quality>[0]);
      case "stats": return dispatch.stats(args[0] as Parameters<typeof dispatch.stats>[0]);
      case "list": return dispatch.list();
      case "page": return dispatch.page(args[0] as Parameters<typeof dispatch.page>[0], args[1] as number, args[2] as string | undefined);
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
        const input = args[0] as Parameters<typeof dispatch.run>[0];
        if (input && input.kind !== 'count' && input.kind !== 'json' &&
            (input.executor === 'claude' ? ctx.updatePrefs().dispatchClaude : ctx.updatePrefs().dispatchAPI) === false) {
          throw Error('Desktop dispatch executor disabled');
        }
        return dispatch.run(input);
      }
      default: throw Error("Unknown dispatch action");
    }
  });
}
