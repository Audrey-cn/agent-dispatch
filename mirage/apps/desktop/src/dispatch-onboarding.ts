import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  readPersonalBinding, type createMirageServer, type DispatchSetup, type PersonalSetup,
} from "@agy-mirage/core";
import { managedProjectDirectory, privateDispatchDirectory } from "./dispatch-paths.js";
import { dispatchSetup, projectSetup } from "./dispatch-setup.js";
import { registerDispatch } from "./dispatch-registration.js";

type Gateway = Pick<ReturnType<typeof createMirageServer>, "port" | "dispatchRoutes" | "dispatchPersonalKey">;
type Confirm = (message: string, detail: string, accept: string) => Promise<boolean>;
type Translate = (zh: string, en: string) => string;
function valid(input: unknown): input is PersonalSetup {
  const value = input as PersonalSetup;
  return !!value && Object.keys(value).sort().join() === "capabilities,limit,routeId" &&
    typeof value.routeId === "string" && /^[a-f0-9]{64}$/.test(value.routeId) &&
    Number.isSafeInteger(value.limit) && value.limit > 0 && value.limit <= 1000 &&
    Array.isArray(value.capabilities) && value.capabilities.length > 0 && value.capabilities.length <= 3 &&
    new Set(value.capabilities).size === value.capabilities.length &&
    value.capabilities.every(x => ["summarize","review","extract"].includes(x));
}

async function initialize(dir: string, data: string, payload: object) {
  const program = join(dir, process.platform === "win32" ? "mirage-dispatch.exe" : "mirage-dispatch");
  const env: NodeJS.ProcessEnv = {MIRAGE_DATA_DIR: privateDispatchDirectory(data)};
  for (const key of ["HOME","USERPROFILE","SystemRoot","WINDIR","TEMP","TMP","TMPDIR","LANG","LC_ALL"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  await new Promise<void>((resolve, reject) => {
    const child = execFile(program, ["--create-personal"],
      {env, cwd:dir, encoding:"utf8", windowsHide:true, timeout:20000, maxBuffer:65536},
      (error, stdout, stderr) => {
        if (!error && /^\{"created":\s*(true|false)\}$/.test(stdout.trim())) resolve();
        else reject(Error(stderr.includes("personal_project_conflict") ? "Project exists" : "Project not created"));
      });
    child.stdin?.on("error", () => reject(Error("Project not created")));
    child.stdin?.end(JSON.stringify(payload));
  });
}

// Only native choices enter this map. Re-inspect the selected project before every profile change.
export function dispatchOnboarding(dir: string, data: string, server: () => Gateway, t: Translate) {
  const roots = new Map<string, {root: string; personal: boolean}>();
  const personalDir = join(data, "dispatch-project");
  const endpoint = () => "http://127.0.0.1:" + server().port + "/v1/chat/completions";
  async function connection() {
    const setup = dispatchSetup(dir);
    if (setup.mcp && await registerDispatch("claude", setup, "status") === "missing" &&
        await registerDispatch("codex", setup, "status") !== "missing") setup.preferredHost = "codex";
    return setup;
  }
  async function inspect(root = personalDir, personal = root === personalDir) {
    const selected = personal ? managedProjectDirectory(data) : root;
    const setup = await projectSetup(dir, selected, personal);
    const pin = setup.project!.pin;
    roots.set(pin, {root:selected, personal});
    if (personal) {
      try {
        const binding = readPersonalBinding(data);
        if (!binding && setup.attemptLimit) setup.reuse = "changed";
        if (binding) {
          const route = binding.pin === pin && binding.endpoint === endpoint() &&
            server().dispatchRoutes().find(r => r.model === binding.model &&
              server().dispatchPersonalKey(r.id, binding.token) === binding.routeKey);
          setup.reuse = route ? {slot: route.slot, provider: route.provider, model: route.model} : "changed";
        }
      } catch { setup.reuse = "changed"; }
    }
    return setup;
  }
  async function create(input: unknown, confirm: Confirm) {
    if (!valid(input) || !dispatchSetup(dir).mcp) throw Error("Invalid personal setup");
    const route = server().dispatchRoutes().find(r => r.id === input.routeId && !r.blocked);
    if (!route) throw Error("Model unavailable");
    const tasks = input.capabilities.map(x => x === "review" ? t("审阅","Review") :
      x === "summarize" ? t("摘要","Summary") : t("提取","Extraction")).join(" · ");
    const title = t("创建个人项目？","Create a personal project?");
    const detail = [route.provider + " · " + route.model, tasks,
      t("允许将任务内容发送给此模型，累计最多 " + input.limit + " 次（含重试）。",
        "Allow sending task content to this model for up to " + input.limit + " attempts including retries.")].join("\n");
    if (!await confirm(title, detail, t("创建项目", "Create project"))) return null;
    const token = readPersonalBinding(data)?.token ?? "mdp_" + randomBytes(32).toString("hex");
    const routeKey = server().dispatchPersonalKey(route.id, token);
    await initialize(dir, data, {endpoint:endpoint(), model:route.model, token, routeKey,
      capabilities:input.capabilities, limit:input.limit});
    return inspect();
  }
  async function registration(host: unknown, action: unknown, pin: unknown, confirm: Confirm) {
    if ((host !== "claude" && host !== "codex") ||
        (action !== "status" && action !== "add" && action !== "remove")) throw Error("Invalid registration");
    const resolveSetup = async (): Promise<DispatchSetup> => {
      if (pin === undefined) return dispatchSetup(dir);
      const chosen = typeof pin === "string" && roots.get(pin);
      if (!chosen) throw Error("Select a project");
      const setup = await inspect(chosen.root, chosen.personal);
      if (setup.project?.pin !== pin || (action === "add" && setup.reuse === "changed")) throw Error("Project changed");
      return setup;
    };
    const setup = await resolveSetup();
    if (action === "status") return registerDispatch(host, setup, action, data);
    const add = action === "add";
    const name = host === "claude" ? "Claude Code" : "Codex";
    const scope = setup.personal ? t("个人项目","Personal project") : setup.project?.name ?? t("本地工具","Local tools");
    const detail = add ? t("向当前用户添加 Dispatch 工具。","Add Dispatch tools for this user.") +
      (setup.project ? t("该 Agent 的会话可以读取项目任务结果。"," Agent sessions can read task results.") : "") +
      (setup.project?.external.length ? t("派工可能消耗项目额度。"," Tasks may use project credits.") : "") :
      t("只移除此工具配置，保留项目和任务记录。已打开的会话请重启后确认。","Remove only this entry. Keep the project and task history. Restart existing sessions.");
    if (!await confirm(name + " · " + scope, detail, add ? t("接入", "Connect") : t("移除", "Remove"))) return "canceled";
    return registerDispatch(host, await resolveSetup(), action, data);
  }
  return {connection, inspect, create, registration};
}
