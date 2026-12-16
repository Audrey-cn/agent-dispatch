# 变更日志

历史版本与里程碑从 [PROJECT_PANORAMA.md](PROJECT_PANORAMA.md) 迁入，全景页只保留当前状态与下一阶段。近期也见 [.log/changes.log](.log/changes.log)。

## 2026-12-16 · Mirage 0.6.4 / Dispatch 0.10.0rc10（补丁收版）

发布包含 macOS 内置 CLI 证书修复的补丁版本，桌面版本统一为 `0.6.4`，Agent Dispatch 统一为 `0.10.0rc10`，以标签 `v0.6.4` 触发多端构建与发布。双语发布说明见 [releases.json](mirage/packages/ui/src/releases.json)，收版检查与滚动更新见 [ADR 0038](docs/decisions/0038-release-0.6.4.md)。

## 2026-12-16 · 修复 macOS 内置 CLI 证书信任路径

macOS 桌面包内置的 `mirage-dispatch`（`agent-dispatch` 入口）默认使用 OpenSSL 编译时遗留的 Python framework 证书目录，直连 HTTPS 会以 `network_error` 失败。新增 PyInstaller 运行时钩子，在 macOS 且未显式设置 `SSL_CERT_FILE`/`SSL_CERT_DIR` 时使用随包 `certifi/cacert.pem`；`dispatch-build` 显式声明 `certifi` 并在构建/冒烟时校验钩子与证书文件。重建后的内置 CLI 在清空证书环境变量的情况下通过真实模型 HTTPS 验收。见 [ADR 0037](docs/decisions/0037-macos-cli-certificates.md)。

## 2026-12-16 · Mirage 0.6.3 / Dispatch 0.10.0rc9（收版检查）

自 `v0.6.2` 起的收版范围包括 P0/P1/P2 审计加固、客户端临时启动、优化交接（网关认证头与 Origin/Host 收紧、桌面 IPC 边界、共享同步契约与限额配置、队列只读连接/视图查询、复杂度门禁）、`mirage_worker` 派工入口拆分及 Windows CI 路径修复。双语发布说明见 [releases.json](mirage/packages/ui/src/releases.json)，版本统一、收版检查与滚动更新边界见 [ADR 0036](docs/decisions/0036-release-0.6.3.md)。

## 2026-12-16 · 客户端临时启动（延续暂停分支契约）

从旧分支 `codex/mirage-agent-adapter-wip` 留下的 `AgentLaunch` 契约出发，按当前主线适配器架构补齐了不写配置的临时启动：Claude Code 与 Gemini CLI 在客户端详情中选择模型后，由桌面主进程通过受信任可执行文件和独立终端启动，临时密钥只经环境变量传入并在进程退出、Mirage 退出或下次启动时清理；预览/应用接口不暴露密钥、路径或参数，隔离模式不可用。见 [ADR 0034](docs/decisions/0034-mirage-client-launch.md) 与[桌面指南](docs/58-mirage.md)。

## 2026-12-15 · Mirage 0.6.2 / Dispatch 0.10.0rc8（候选版）

参见[恢复边界、批次批准与验收方法](docs/decisions/0033-mirage-preflight.md)。本轮进一步锁定首次额度与同步事务、代理路径与配置写入顺序、视觉主备授权、本地计量及限额编辑提交边界。首次接入与项目设置共用终端路径校验，路径不合规时不签发验证码。测试数据来自隔离夹具，尚未发布或部署。

全仓多维度审查后修复 5 类 P0 缺口：Mirage 失败转移计费只按显式 backup 标记判定，前置 synergy/fast-tier/subagent 辅助 target 不再把主 target 误判为 backup（`topology.ts`）；图片 sidecar 在 OpenAI Chat、Anthropic、Responses 入站协议的流式与非流式输出都保留 `inlineData`（`image_url` / image block / `image_generation_call`），不再返回 200 空内容（`inbound.ts`）；sidecar 上游错误先脱敏，图片 URL 抓取复用公网地址、DNS 固定与逐跳重定向校验并限制大小与类型（`image-sidecar.ts`、`url-context.ts`）；`connect` 在 Windows 优先解析 `.cmd` 入口、冻结 worker 回退携带 `--cli`、按 POSIX/PowerShell 正确引用路径（`connect.py`）；发布工作流增加 Python 质量门禁 job 并让 publish 依赖它，headless 构建后实装运行 wheel、离线演示、验收契约与 `release_contracts.py`（`release-mirage.yml`）。回归见[ADR 0033](docs/decisions/0033-mirage-preflight.md)。

审查后继续修复 P1 缺口：Python 与桌面端统一受管目录/可执行文件信任口径（拒绝组可写父目录、setuid 与 `MIRAGE_DATA_DIR` 非私有模式），`connect` 按实际授权渲染并原子刷新 Skill、支持 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`；池同步绑定纳入岗位能力与 CLI 路径校验，防止漂移误报已同步。Mirage 流式错误按 Anthropic/Responses/OpenAI 协议收尾并保留 `retryAfter`，修正 Anthropic 缓存的 usage，上游单改会触发资源池重建，预算阻塞模型会被目录与派工前检查排除（派工池日预算槽位映射仍待后续设计）。桌面待验收角标汇总池库，任务日志/详情/侧栏在可见时低频轮询外部写入；统计报告与来源/周期绑定并区分加载、错误与真实空样本，展示生效中的恢复暂停；开关保存失败回读展示，验证提示词过期/权限变化会提示重新复制，资源池增加首帧加载、错误重试与 `syncPool` 窄接口；发布工作流降权、禁用 checkout 持久凭据并锁定第三方 action SHA。回归与未验证项见[ADR 0033](docs/decisions/0033-mirage-preflight.md)。

随后修复 P2 项：自定义 `MIRAGE_DATA_DIR` 的接入提示词携带对应 shell 环境变量；用量分账未知费用改用 `unpricedSuccesses`；Electron 增加同窗导航白名单与 `get-connection` 发送方本地 UI 校验；固定 Hatchling 构建后端并统一文档版本、Windows 支持说明与旧入口文案；CI 增加 Windows 原生 Python job，并补齐测试与集成脚本的 Windows 便携性。未处理项为安装包实际启动冒烟与派工池日预算槽位映射，仍见 [ADR 0033](docs/decisions/0033-mirage-preflight.md)。

## 2026-12-14 · Mirage 0.6.1 与 Agent Dispatch 0.10.0rc7（三端真机 + 6 维度压测 10 项根修加固）

围绕 macOS Apple Silicon、macOS Intel `x86_64`（`sv9`）与 Windows 11 `AMD64`（`sv1-win`）三端真机及 4 种上游协议（`openai`/`anthropic`/`openai-responses`/`google-native`）完成 6 维度并发、混沌故障、安全边界与重负载实测，集中修复 10 类真实生产问题：`sessions.py` 为 npm 包装的 Codex 自动解析受信任 `node` 目录并附加 `approval_policy="never"`；`dispatch-gateway.ts`/`server.ts` 为 Codex `/v1/responses` 输出标准 SSE 事件流并补模型一致校验；`research.py` 跳过 Mirage 托管项目及自动宿主的 PTY 交互提示；`dispatch-specialty.ts`/`dispatch-pool.ts` 改为逐岗位专长挑选 CLI 底座模型、硬排除文生图/视频等非对话模型、均衡首次默认池并补全 `bindingMatchesCurrent()` 漂移校验；`managed_cli.py`/`dispatch-gateway.ts` 兼容 CC Switch `[1M]`/`[1m]` 后缀；`vision.py`/`queue.py` 安全剥离单层外围 JSON 代码块；`mirage_setup.py`/`dispatch-gateway.ts` 将并发度提至 `6`、输出上限提至 `8192`、非流式超时提至 `110s` 并同步更新 `jobs.sqlite3` 限额；`preflight.py` 新增 Windows 原生安全文件快照 `_snapshot_windows()` 解除 Windows `vision`/工作区限制；`connect.py` 补全 `SKILL.md` 读图与验收示例。

## 2026-12-14 · Mirage 0.6.0 与 Agent Dispatch 0.10.0rc6（一底座双核心 + 5 岗位专长分工 + 全站视觉统一）

将「Agent 调度」重构为与「模型编排 / 客户端接入」解耦的 3 Tab 极简主面板（**调度中心 / 调度资源池 / 任务日志**），共用同一「供应商」库并完成了全软件跨页面的原生设计规范统一（开关、分段标签、面板圆角、弹窗、次级按钮、复选框与状态圆点）。`调度中心` 采用 1:1 等宽等高双卡（「调度开关」正向引导与原生品牌蓝开关、「接入方式」纯 CLI + Skill 一句提示词无感接入，彻底移除桌面端专项 MCP 入口与底部重复卡片）；`调度资源池` 上半区采用与「客户端接入」一致的等高平铺双栏面板与右侧复选框、静默自动重扫本机 Agent，下半区引入 **5 大正交工程岗位「岗位分工」**（`文档与文本` / `前端与视觉 UI` / `工程与修复` / `架构与审阅` / `视觉读图`），通过共享先验引擎（`dispatch-specialty.ts`）自动排兵并硬隔离不适配模型，支持点击任意岗位零文本微调主力/备援；后端按岗位生成独立优先级路由并同步到 `SKILL.md` 供主模型显式派工；`任务日志` 将队列、验收、报错诊断与产出优化明细三合一，移除离线演练并将命令参考收为顶栏小弹窗。详见[架构决策 0032](docs/decisions/0032-dispatch-hub-and-connect.md)与[桌面指南](docs/58-mirage.md)。

## 2026-12-13 · Mirage 0.5.16 与 Dispatch 0.10.0rc5（本地候选）

首次使用可从模型或派工开始。选择个人项目后复用网关内的单模型主路，设定任务范围和累计调用上限。已有项目保留原有策略。Claude Code 和 Codex 支持当前用户注册、回读及移除。连接配置和真实回执分别显示。未发布。见[使用说明](docs/58-mirage.md)与[验收方法](docs/decisions/0031-dispatch-panel.md)。

## 2026-12-13 · Mirage 0.5.15 与 Dispatch 0.10.0rc4（本地候选）

「接入 Agent」先选项目和客户端，支持已有授权和个人项目。内置服务和对话命令可共用项目队列，提交、执行与读取能跨入口完成。验证回执绑定本次选择的项目。无项目的旧服务继续只提供本地工具。独立命令行安装入口已移至调度工具。[接入步骤](docs/58-mirage.md) · [设计与验证](docs/decisions/0031-dispatch-panel.md)

## 2026-12-13 · Mirage 0.5.14 内置 Dispatch MCP（本地候选）

侧栏可直接复制 Claude Code 或 Codex 的接入命令、mcpServers 配置或独立 CLI 的安装命令。内置服务只开放检查与本地计数、JSON 任务。项目能力仍由独立 Dispatch 管理。网关状态保留地址与密钥入口。[接入步骤](docs/58-mirage.md) · [打包和回归](docs/decisions/0031-dispatch-panel.md)

## 2026-12-13 · Mirage 0.5.13 调度面板（本地候选）

[交互和验证约定](docs/decisions/0031-dispatch-panel.md) · [接入说明](docs/58-mirage.md)

侧栏「Agent 调度」在当前工作区打开面板。独立 Agent Dispatch 0.10.0rc3 可经 CLI 或 MCP 完成一次性接入核对，接入回执和任务执行状态分开显示。桌面调试、任务与验收及演练保留独立入口。新旧界面做了模拟走查，尚无真实用户随机分组结果。

## 2026-12-13 · 客户端名称和自动同步（本地候选）

[决策与实机复验](docs/decisions/0030-native-catalog-sync.md) · [桌面操作](docs/58-mirage.md)

Claude Desktop 支持独立路由别名和自定义名称。受管静态列表可保留密钥自动同步。24 个入口包含 16 个默认接管、4 个手动选择、4 个 Qoder 向导。国际版 Qoder 桌面端的实测止于登录界面。

## 2026-12-13 · 客户端共享模型目录（本地候选）

[共享目录决策与复验](docs/decisions/0029-client-catalog.md) · [桌面操作](docs/58-mirage.md)

新接入默认包含当前和未来的公开槽位。初选模型独立于授权范围，旧密钥保留原范围。平台分别适配动态发现、配置内列表和受限选择器。已在隔离环境用 Codex CLI 和 Claude Code 检查 130 项列表与还原，其他入口按适配器和回环网关联测。模型编排改用列表末尾的引导式添加入口，调度页补充 CLI 与 MCP 接入说明。

## 2026-12-13 · Mirage 0.5.11 客户端默认连接与还原

[长期接管标准](docs/decisions/0028-gateway-takeover.md)要求默认模型请求经 Mirage 本机 API 网关转发，关闭后能恢复原连接。

16 个入口可将支持范围内的新会话默认连接至本机网关，4 个需在客户端手动选用，2 个由客户端原生向导配置。首次接管保留原连接，关闭时还原。旧版已添加的模型可单独升级和分步撤销。客户端独立密钥有成功推理记录时才显示已验证。[接入矩阵](docs/decisions/0026-client-portal.md) · [操作与验证](docs/58-mirage.md) · [实现与回归](docs/decisions/0027-workspace-review.md)

## 2026-12-13 · Mirage 0.5.10 统一槽位与客户端接入

新建槽位时选择单个模型或模型编排组。供应商在侧栏独立显示。客户端行支持直接展开、重新检测、固定和撤销添加。无头任务和普通请求沿用各自的选路与权限。[操作说明](docs/58-mirage.md) · [交互与隔离验收](docs/decisions/0027-workspace-review.md)

## 2026-12-13 · Mirage 0.5.9 就地重启提示

手动改动 Antigravity 配置后，在当前工作区确认打开或重启客户端。选择稍后可回到客户端行继续，连续排序结束时只提示一次。其他客户端逐项显示下一步。[使用说明](docs/58-mirage.md) · [验证方法](docs/decisions/0027-workspace-review.md)

## 2026-12-13 · Mirage 0.5.8 恢复官方直连

配置待核对时可保留、重新接管或恢复直连。确认时核对版本，保留其他设置和写入前备份。账号与登录仍由 Antigravity 处理。[恢复说明](docs/58-mirage.md) · [验证方法](docs/decisions/0027-workspace-review.md)

## 2026-12-13 · Mirage 0.5.7 与 Agent Dispatch 0.10.0rc2

桌面保留 Mirage 名称与 V 图标。Agent Dispatch 作为派工引擎和独立命令行，沿用人物插画。共用数据目录的 CLI、MCP 与后台任务在提交、领取时读取同一份无头权限，桌面手动调试独立管理。客户端默认逐项接入，网关状态可直达协议地址与密钥。自动检查默认开启并包含提醒。[接入步骤](docs/58-mirage.md) · [验收方法](docs/decisions/0027-workspace-review.md)

收版补充了 Windows Electron 的文件身份复核和并发状态查询合并，覆盖无头权限、客户端配置及多面板同时打开的场景。发布前以同一份源码验证两种 Mac 架构和 Windows x64。

## 2026-12-13 · Mirage 0.5.6 接入首页

客户端接入为桌面首页。调度页优先介绍独立 CLI，桌面端可以分别限制模型 API 和 Claude Code 的新派工。调试、验收与工具作为二级入口保留。首次引导与更新说明在主窗口内独立呈现。软件更新移至设置的通用页。[交互审查](docs/decisions/0027-workspace-review.md) 记录了开关的生效范围和回归方法。

## 2026-12-13 · Mirage 0.5.5 首次使用与确认操作

工作台直接提供免模型的 JSON 示例。客户端列表先显示预览范围，确认时根据实际计划显示可接管或恢复的数量，并优先展示跳过原因。全跳过时无法提交。[交互审查](docs/decisions/0027-workspace-review.md) 记录了隔离验收场景。

## 2026-12-12 · Mirage 0.5.4 工作区与验收

所有分区共享常驻头像和固定位置的全局操作。调度与路由的子页面移至标题下方。任务历史按完整 ID 跳转，列表显示与详情相同的短编号。队列请求可传入目标 ID，在同一快照中确定所在页。未找到目标时不得改选其他任务。[交互审查与验证方法](docs/decisions/0027-workspace-review.md) 包含 30 条任务的独立回归步骤。

## 2026-12-12 · Mirage 0.5.2 桌面预览

以本地备份、可恢复的路由接入和派工验收为边界。客户端页提供 22 款独立插画，总开关旁可恢复已接管项。启动、接管、恢复不再写入用户 MCP 配置。独立无头服务保持可用。[整体交互审查](docs/decisions/0027-workspace-review.md) 记录用户与工程视角、页面取舍及未验证项。

## 2026-12-12 · Mirage 0.5.1 客户端与派工预览

客户端接入的 Dispatch 肖像固定在顶栏，品牌海报留在各自的行。覆盖 19 类客户端的 22 个配置入口，按接管、仅添加、向导和单独桥接区分操作。任务调度集中需求、比选、执行与验收，另有离线演练和独立 CLI 命令目录。详见[决策 0026](docs/decisions/0026-client-portal.md)。

## 2026-12-12 · Mirage 0.5.0 客户端接管试用

桌面端直接配置八组客户端，复用网关槽位与独立密钥。Antigravity 在同页单独确认。CC Switch 导入和手动接入仍可用。研究、格式和验证范围见[决策 0025](docs/decisions/0025-client-takeover.md)。macOS arm64、x64 已验收隔离桌面流程，尚未逐个真实客户端完成上游请求。无头发行物不变。

## 2026-12-12 · Mirage 0.4.5 桌面试用

新增供应商范围内的单路推荐、受管 Claude Code 单轮执行、路线表现和独立可选的人工验收研究。新研究只允许手动导出分档周报。桌面桥接协议升级到 2，无头包仍为 0.10.0rc1。详见[桌面指南](docs/58-mirage.md)和[决策与验收边界](docs/decisions/0024-dispatch-execution.md)。本轮在 macOS arm64 验证，Windows 和 Linux 尚未实测。

## 2026-12-12 · Mirage 0.4.4 桌面 MVP

工作台使用原仓库首图中的男性调度员。已接入自定义任务、文本审阅与最多三路独立派发，新增按状态筛选、核对原文和产物、取消未启动任务的执行中心。见[试用步骤](docs/58-mirage.md)和[派工决策](docs/decisions/0023-mirage-mvp.md)。当前为本机整合版本，真实平台费用和跨设备运行尚未在本轮核验。

## 2026-12-12 · Mirage 桌面整合预览

在 Agent Dispatch 单仓保留无头发行方式，引入 Mirage 桌面与网关。第一阶段已接本机计数、JSON、经用户确认的摘要、验收与统一统计。现有首页和首图保持原样。后续图标以首图男性调度员为原型，面板按执行路径组织。客户端接管适配另行推进。详见[使用与复验](docs/58-mirage.md)和[架构及视觉方向](docs/decisions/0022-mirage-desktop.md)。

## 2026-12-12 · Agent Dispatch 0.10.0rc1

项目面向已有 Agent 宿主。主模型提出目标和验收标准，调度器负责筛选、预检、预留、回收和成本证据。以 Token 统一比较执行量。质量、主模型占用、实际扣减与等待分别衡量。一套规则集已测得组间差异，长期收益未知。参见[原始 36 项](docs/20-design-audit.md)、[修订方案](docs/21-roadmap.md)和[队列 v5 决策](docs/decisions/0012-batch-scheduling.md)。
