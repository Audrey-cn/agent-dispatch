// Public v0.6.x wrote unsigned shared files. Match the entire shipped document
// and the exact per-installation insertion. No host-provided command is run.
import { createHash } from "node:crypto";
import { join } from "node:path";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const baseDigest = "ddbaaae3ced10d13607dd8536e4f1f6baafd6eb57eb10ece486bcc8e03edabc4";
const fixedHeaders = new Set([
  "922de08402044a4bbc74868385215b961dbea743787a5ca391e6ef0809b6ff9d", // v0.6.0
  "8055d8a81d227dbf41b50be386ec5326b8d6528e8b131491f1e84456c3c5bb87", // v0.6.1–2
]);
const roles: [string[], string][] = [
  [["docs","summarize","extract","draft"], "文档、摘要、翻译与结构化提取"],
  [["frontend"], "前端页面设计、CSS 样式、组件审美与交互动效"],
  [["code","patch"], "后端逻辑、前后端联调、Bug 修复、补丁与单元测试"],
  [["review"], "代码审查、方案比选、安全/并发边界核查与独立验收"],
  [["vision"], "截图、界面与图片识别分析（仅限多模态 API），需用 `--workspace <dir> --brief <file> --image <rel_path>`，勿同时传 stdin"],
];

const code = (s: string) => "`" + s + "`";
const windows = process.platform === "win32";
export const legacyQuote = (path: string) => windows ? "'" + path.replaceAll("'", "''") + "'" :
  /^[a-zA-Z0-9_@%+=:,./-]+$/.test(path) ? path : "'" + path.replaceAll("'", "'\"'\"'") + "'";

interface Route { id: string; enabled: boolean; capabilities: string[] }
export interface GuideContext { capabilities: string[]; routes: Route[] }

// v0.6.3–4 made the insertion depend on the local capabilities and registry.
// Check against the archived manifest, never against claims in the guide.
function matchesDynamic(header: string, cli: string, project: string, context: GuideContext | null) {
  const lines = ["> 本机已接入路径：CLI " + code(cli) + (context ? "，默认调度项目 " + code(project) : "") + "。"];
  if (!context) lines.push("> 尚未初始化默认调度项目 " + code(project) + "，未授权任何外部专长。");
  const caps = context?.capabilities ?? [];
  const details = [];
  for (const [names, label] of roles) {
    const granted = names.filter(name => caps.includes(name));
    if (!granted.length) continue;
    const ids = (context?.routes ?? []).filter(r => r.enabled && r.capabilities.some(c => names.includes(c))).map(r => code(r.id));
    const list = granted.map(code).join(" / ") + (ids.length ? "；路由 " + ids.join(" / ") : "");
    details.push("> - " + code(names[0]!) + "：" + label + "（" + list + "）");
  }
  if (details.length) lines.push("> 当前项目可用专长（按任务性质显式指定 `--type`，只使用下列已授权类型）：", ...details);
  else lines.push("> 当前未授权外部专长，仅可使用本地工具（`count` / `json` / `sha256` / `unique-lines`）；不要尝试未列出的 `--type`。");
  const prefix = (windows ? "& " : "") + legacyQuote(cli) + (context ? " --project " + legacyQuote(project) : "");
  const input = (windows ? "" : "printf ") + "'任务正文' | ";
  const example = context ? (caps.find(c => c !== "vision") ?? "json") + " --preview" : "json --key check-1";
  lines.push("> 文本示例：" + code(prefix + " status") + " 或 " + code(input + prefix + " ask --type " + example) + "。");
  if (caps.includes("vision")) lines.push("> 读图示例：" + code(prefix + " ask --type vision --workspace <dir> --brief brief.txt --image shot.png --preview") + "。");
  if (context) lines.push('> 验收读取：`ask` 返回 `state: "review"` 表示候选已就绪，用 ' +
    code(prefix + " inspect <task_id> --show-artifact") + " 查看产出并独立核验。");
  lines.push("> 收到 `dispatch_disabled` 或其他错误码时立刻停止并回报原因，严禁搜寻其他目录或修改配置文件。");
  return header === "\n" + lines.join("\n") + "\n";
}

export function publishedGuide(raw: string, oldRoot: string, readContext: () => GuideContext | null) {
  const title = "\n# Agent Dispatch\n";
  const at = raw.indexOf(title);
  if (at < 0) return false;
  const start = at + title.length;
  const end = raw.indexOf("\n\n", start + 1) + 1;
  if (end <= start || sha(raw.slice(0,start) + raw.slice(end)) !== baseDigest) return false;
  const header = raw.slice(start,end);
  const project = join(oldRoot, "dispatch-project");
  for (const name of windows ? ["agent-dispatch.cmd", "agent-dispatch.exe"] : ["agent-dispatch"]) {
    const cli = join(oldRoot, "bin", name);
    if (!header.includes(code(cli)) || !header.includes(code(project))) continue;
    if (!header.includes("__CLI__") && !header.includes("__PROJECT__") &&
        fixedHeaders.has(sha(header.replaceAll(cli, "__CLI__").replaceAll(project, "__PROJECT__")))) return true;
    if (matchesDynamic(header, cli, project, readContext())) return true;
  }
  return false;
}
