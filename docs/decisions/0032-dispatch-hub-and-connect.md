# 0032 · 一底座双核心：Agent 调度中心、独立资源池与一句提示词接入

## 背景

0.5.16 之前，「Agent 调度」被收纳为侧栏弹出的窄对话窗（`DispatchPanel`），且个人项目只能从「模型编排」的聊天槽位里单选 1 个直连主路，导致以下结构性割裂：

1. 桌面 Agent（例如处于 `deploymentMode: "3p"` 的 Claude Desktop）若只走 MCP 注册，会因 `Claude/` 与 `Claude-3p/` 路径分叉或旧版全局 CLI 漂移造成断路。
2. 调度面板与模型编排耦合，用户无法直接从共用供应商库勾选多个模型及本机已安装的 CLI Agent 组成独立调度池，也看不到内核的实时任务、报错恢复建议与自适应优化报告。
3. 弹窗形态限制了开关、资源池、实时任务流和报告的同时呈现，与侧栏其他一级主面板体验不一致。

## 决策

将 Mirage 明确为「**一底座 + 双核心**」架构：

- **共用底座 — 供应商（`upstreams.json`）**：统一维护上游协议、端点、密钥与启用模型。
- **核心 A — 模型编排与客户端接入（保持独立）**：继续负责日常对话客户端的网关接管、槽位编排、备援与还原，不强制 Agent 调度依赖客户端接管。
- **核心 B — Agent 调度（3 Tab 极简一级主面板：`调度中心` / `调度资源池` / `任务日志`）**：
  1. **Tab 1 · 调度中心（`DispatchHub.tsx`）**：
     - 顶部采用严格 `1:1` 等宽等高双卡，沿用 Mirage 原生中性面板与品牌蓝开关（去噪无绿底、无重复底部跳转卡）：左卡「调度开关」以正向文案控制 `dispatch-access.json` 总闸门（关闭后不区分网关接管，全量立刻返回 `dispatch_disabled`）；右卡「接入方式」100% 聚焦 CLI + Skill 一句提示词无感接入（固定入口 `~/.agy-mirage/bin/agent-dispatch connect --code <CODE>`，自动完成握手校验、写入用户级 `SKILL.md` 与安全对齐 `~/.local/bin/agent-dispatch` 软链），桌面调度面板彻底移除专项 MCP 入口。
  2. **Tab 2 · 调度资源池（`DispatchPoolView.tsx`）**：
     - 网关 `poolCatalog()` 直接读取共用 `upstreams.json`（0 聊天槽位亦可独立工作）；左右采用与「客户端接入」一致的原生平铺等高双栏面板（左侧「本机 Agent」带品牌图标，右侧「模型库」按供应商分组），复选框统一对齐行右侧，各自在右上角提供默认开启的「允许调用」原生蓝滑钮（控制 `dispatch-access.json` 的 `agents` 与 `api`）。
     - 首次未配置时后端默认预选本机已安装的 `Claude Code` / `Codex CLI` 及可用模型，每次进入面板或窗口获焦时后台静默自动重扫（移除手动重扫按钮），仍支持通过系统文件选择器手动定位可执行路径（严格校验 POSIX 权限与归属）；前端勾选后自动防抖静默保存生效。
     - 下方新增零自由文本的 **「岗位分工」** 原生平铺面板，固化 **5 大正交工程岗位**：**文档与文本**（`docs` / `summarize` / `extract` / `draft`）、**前端与视觉 UI**（`frontend`）、**工程与修复**（`code` / `patch`）、**架构与审阅**（`review`）、**视觉读图**（`vision`，严格仅限支持图像的 API 路线）。由共享专长引擎（`dispatch-specialty.ts`）依据内置先验自动排兵并对不适配模型做硬隔离（例如自动排除纯文本性价比模型进入 `frontend` 与 `vision`），点击任意岗位可一键切换为「手动指定」主力/备援；后端按岗位生成独立优先级路由（`mirage-<role>-01..`）并写入 `SKILL.md` 供主模型显式派工。
     - 顶栏采用原生 `.secondary-button` 提供「调度策略」与「管理供应商」；「调度策略」使用 Mirage 原生弹窗（`.modal-card`），收拢 `adaptive` 自适应优化、5 大岗位启停与累计调用安全上限（默认 500）。
  6. **全站设计规范统一**：
     - 统一跨页面 4 套开关样式（`.agent-switch` / `.pill-switch` / `.setting-row input[role=switch]` / `.dh-switch`）为 `36×21px`、`17px` 滑块与 `--brand` 品牌蓝；统一分段标签栏（`.route-tabs` / `.segmented` / `.dh-seg`）、一级面板圆角（`14px`）、次级工具按钮高度（`33px` / `8px`）、弹窗圆角（`14px`）、原生 Checkbox 品牌蓝与状态圆点语义色（`--ok`）。
  3. **Tab 3 · 任务日志（`DispatchLogsView.tsx`）**：
     - 将原「任务与验收」「实时回执报错」「产出报告与持续优化」三合一：顶部紧凑 4 项指标条（支持 1/7/30 天切换及按需展开的路线优化明细与 `remedies` 故障规则），主体左右分栏承接筛选、任务流、回执产物、`recovery.guidance` 报错恢复建议与人工验收操作。
     - 下线「调度工具 / 离线演练」整页与顶栏「手动调试」入口，将 CLI 命令参考收拢为右上角「命令参考」弹窗（`DispatchCommandsModal.tsx`）。
  4. **后端自愈与自动重同步（`dispatch-pool.ts`）**：
     - `autoSync()` 在应用启动、网关端口变化或供应商密钥/配置变更时后台核对 `dispatch-personal-key.json`（v2）的端口与 HMAC 指纹，漂移时自动调用 `mirage_setup.sync_pool()` 无感重建绑定并保留 `jobs.sqlite3` 历史。
  5. **智能首屏偏好**：
     - 首次引导选择「客户端模型」或「Agent 派工」自动记住 `startPage`（`ecosystem` / `home`），未选时默认基础网关页 `ecosystem`，并可在「设置 → 通用 → 启动默认首页」随时切换。

## 约束与边界

- 原有 v1 `dispatch-personal-key.json` 与桌面手动调试库 `mirage-dispatch.sqlite3` 保持向后兼容。
- 调度器仍严格先检查权限、能力范围、预算与清单指纹，无合格路线时绝不静默切换未授权额度池。
- 原始模型产物视为不可信输入，自动接入与优化报告均不从任务输出加载代码或扩大权限。

## 可复现的验收方法

```sh
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src
uv run --no-sync pytest -q tests/test_connect_and_pool.py tests/test_mirage_setup.py tests/test_mirage_worker.py tests/test_verification.py
uv run --no-sync pytest -q

cd mirage
npm run typecheck
npm run build
npm test
npm run build:dispatch
node scripts/smoke-dispatch.mjs
```
