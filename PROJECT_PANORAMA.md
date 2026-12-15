# 项目全景与对话交接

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

| 范围 | 当前进度 |
| --- | --- |
| 派工与成本复核 | 0.10.0rc1 见[主 Agent 指南](docs/57-supervisor.md)与 [ADR 0021](docs/decisions/0021-supervisor.md)。同一信任范围内共用私有配置和任务库。CLI 与 MCP 可先预告、建单后再启动。只在历史足够时估时，汇报仍需宿主配合 |
| 纠错与计量 | [本机修复](docs/54-json-repair.md)仅处理明确授权的文本 API 格式错误。按原标准复核，原文留在私有库。用 [savings](docs/55-savings.md) 分开看直接首过、修复、返工和接管。无同题对照不估实际节省 |
| 自动派工 | 增加[最低节省比例、宿主复核成本预留与空转监督提示](docs/56-economy.md)。配置、模型身份与计量口径必须可比，不自动更改权限或放宽上限 |
| 研究授权 | Feedback Lab 0.3.0 提供六项候选指标，重新选择后每应用每期最多手动导出一项。旧报告独立读取。默认关闭，未开通网络上传。见[研究说明](docs/27-feedback-lab.md) |
| 上一候选 | 0.9.0rc2 更新[首页](README.md)、[速查页](docs/quick-reference.md)和[首次引导](docs/18-agent.md)。已有项目在添加向导中保留原配置时不切换配置代。公开源码和向用户交付的本地候选包分开管理 |
| 既有研究能力 | Feedback Lab 0.2.0 支持[首日进度](docs/27-feedback-lab.md)、自动派工首单和[跨批离线去重](modules/feedback-lab/INBOX.md)。只做本机观察和手动导出。尚无用户真实回流或联网接收服务，不能从测试夹具推断实际用户表现。见 [ADR 0020](docs/decisions/0020-daily-feedback.md) |
| 先前候选 | [GitHub 源码仓库](https://github.com/Audrey-cn/agent-dispatch)公开，0.9.0rc1 已获内部试用批准。公开历史中对应的候选提交为 `4ecab8f`。见[源码复验与候选包说明](docs/53-release-candidate.md) |
| 工程交付 | [固定流程](docs/50-workflow.md)按节点复用自动决策，支持依赖、同键续跑、明确的宿主交回、本地汇总、整包验收与限定 MCP。预先声明的 `host_estimate` 可以收紧该节点成本判断 |
| 受管 CLI | [计量路线](docs/49-managed-optimization.md)支持显式授权的空状态 Claude Code，单轮、无工具、核对服务端和客户端回执。原生 Windows 请使用 WSL。继承、Codex 及任意 CLI 仍须走原显式流程 |
| 对照成本 | [delivery](docs/51-delivery.md)只读复算同题执行、失败、协调、复核与补做。[发行规则试点](docs/52-engineering-pilot.md)的三项任务中，自动派工比独做少用主模型 732 Token、总量少 112 Token，耗时更长。第三题额外协调与复核共 708 Token，单题贵于独做。该对照未使用 Agent Harness。见 [ADR 0019](docs/decisions/0019-engineering-workflows.md) |
| 自动委派 | [CLI 策略](docs/47-optimize.md)和[只读 MCP](docs/43-task-grade.md)按风险、验收与已授权材料筛选，比较[同池执行、返工与接管](docs/44-strategy.md)。低收益或证据不足交还宿主。所有共享宿主升级后再启用。见 [ADR 0018](docs/decisions/0018-automatic-delegation.md) |
| 计量与校准 | [forecast](docs/45-forecast.md)逐份记录合格终态的估值和用量。可补录独立宿主用量，最多回看同组 32 份，至少 5 份计量完整才校准，上下限为原值的 80% 到 120% |
| 0.8 验收 | [回环演练](docs/46-optimize-rehearsal.md)覆盖三进程同键、拒验、接管和恢复。[计量试点](docs/48-optimization-pilot.md)14 次真实生成，C 在 2 份留出题上都保留宿主。没有测得 C 完整交付成本 |
| 用量汇报 | [tokens](docs/42-tokens.md) 只读任务库，含失败、返工、接管、探测和缺测覆盖度。按日、型号、工单、批次或组合计划核对。普通与固定计划 CLI 和 MCP 回执可直接汇报，无需常驻服务 |
| 委派目标 | [总量策略](docs/23-delegation.md)合并估计主模型和执行器用量，计入预计返工与失败接管。持平或证据不足时保留主模型。旧策略默认目标不变。决策见 [ADR 0017](docs/decisions/0017-token-accounting.md) |
| 组合派工 | [局部返工与接管](docs/36-cascade.md)限已授权的纯任务书 API，按部分独立验收，可显式指定首次、一次返工和主模型接管。支持[固定计划 MCP](docs/39-cascade-mcp.md)与按需回收，未扩大普通工单权限 |
| 总预算 | 原授权池约束外，计划还能限制总次数、主模型次数、最大输出累计和输入字节，按已报告用量停发。可[对照两份同任务计划](docs/37-cascade-cost.md)，[三宿主](docs/40-cascade-stress.md)共用原单恢复 |
| 真实工程试点 | [审计 CLI](docs/38-engineering-delivery.md)由可信驱动与四个独立数据模块组装。[三组实测](docs/41-cascade-pilot.md)中局部返工完成交付，模型报告总量增加 935 token。另一次真实接管未通过，保留失败。未证明总体降本 |
| 任务画像 | [同类任务](docs/31-model-profiles.md)按绑定、模型和池核对自动首过、返工、用量与耗时。默认静态，可选有限调序和委派首过门槛 |
| 凭据与账户 | [本地共池](docs/32-shared-pools.md)支持重复映射审计、按摘要确认、换绑和旧读数失效。仅虚构凭据与隔离队列，真实账户关系未知 |
| 独立复核 | [补丁](docs/33-engineering-checks.md)按两个受信提交复算，可选 Python 语法树对照。[验收规则](docs/34-contract-tests.md)可预先核对正反例 |
| 试点诊断 | [20 组断言设计](docs/35-pilot-diagnostics.md)按 0.4.0 执行、0.5.0 复算。A 通过 20 组，B、C 各 17 组。3 组回退，尚无总成本节省结论 |
| 多池与回收 | [按池轮转](docs/28-pool-scheduling.md)，同池优先有效票，临时阻塞保留原单。[按需读取](docs/30-batch-results.md)核对计划、最后尝试、摘要和已确认效果，CLI 与固定计划 MCP 均支持按节点分页 |
| 多任务 | [批次](docs/22-batch.md)支持预览、按计划摘要确认、依赖、同库读写互斥、候补、原单恢复和固定批次 MCP。写入要求固定自定义 CLI 和独立目标确认。尚无通用远端执行或目标侧幂等服务 |
| 委派评估 | [decide](docs/23-delegation.md)分别估算协调、验收、返工、失败接管和外部消耗。可嵌入批次策略。外部样本不足时建议保留主模型。续接已验收上下文有范围和摘要限制 |
| 一次配置 | [项目指南](docs/18-agent.md)贯通初始化、授权映射、撤销、预览、独立启动与回收。配置只保留凭据引用 |
| CLI 与队列 | 已实现跨进程提交、认领、检查、取消、复核、失联隔离、核销和账本导出 |
| 选择与额度 | 可登记资源、核查本机条件、指定单条路线或同池自动选择。认领时检查并发、累计尝试、可选时效预算、多窗口读数、429 整池冷却和单绑定连续 5xx 暂停。支持原池显式追加累计次数。支持目录与手填 ID，实际费用未知 |
| 供应商 | 22 个预设，18 个具备目录查询路径，4 个使用手填。单次生成最多 32 个模型。17 个预设可映射到 models.dev 参考资料 |
| 分发 | `pack` 支持单文件导入、导出、差异和按摘要 HTTPS 拉取。内置 22 个模板、1 条共用规则与 23 条人工提示。已验证向前读取和历史保护，未部署公共分发站 |
| 稳定订阅 | 管理员一次配置受信来源和公钥。订阅后看供应商或报告时按日检查，验签通过的新增内容自动采用，改动已有模板和规则时保留原版并提示 |
| 可选研究 | [独立组件](modules/feedback-lab/README.md)按应用与授权范围隔离，固定周期报告仅本地交接。[宿主适配](docs/27-feedback-lab.md)按工单标记，研究选题与成对评审分离，复核结果可用于离线签发。无服务端和自动上传 |
| 反馈 | `feedback-preview` 仅在本机读取已有队列或指定的 Mirage 日统计，分组隐藏低频事件。无上传功能 |
| 计量 | 实现 DeepSeek、Kimi 两区账户余额、OpenRouter 单 Key 限额和 MiniMax 中国订阅窗口只读适配。可显式绑定到指定池，过期或未知会暂停。已核对部分真实只读回执，跨账户聚合和订阅实际扣额未知 |
| 输入与执行 | 已实现文件快照、UTF-8 管道、四种确定性工具、普通与自定义事件 CLI、普通与流式 Chat Completions。可显式限制可见思考和进展间隔。Codex 和 Claude Code 空状态已用真实服务验证合成输入。Claude 侧栏与 Codex 最近会话索引完成短时观察，重启与跨设备同步未验证 |
| 验收与返工 | 支持 SHA-256 或精确 JSON 答案，局部匹配仍须复核。仅显式许可时按失败编号返工一次，逐轮记账。身份冲突转复核，工具可能已生效但无交付时先核销 |
| 后台与视觉 | [独立工作进程](docs/12-background.md)成功认领后返回，支持重连查询。[单图接力](docs/13-vision.md)强制复核。Windows 受限 MCP 宿主须前台等待或从独立终端执行 |
| 工程验收 | [补丁检查](docs/14-patch-check.md)用指定 Git 基线和文件清单做隔离静态对照，可显式验证由独立审核者指定的受信参考提交。禁止运行候选代码和自动合并 |
| 探测与评估 | [单发与双并发](docs/16-probe.md)和[免费档核验](docs/17-free.md)分开处理。[三组试点](docs/15-trials.md)支持按合同和同一任务库复算。[连续评估](docs/25-study.md)固定 B 为宿主派工，质量回退时暂停登记。命令示例有独立窄范围试点，广义开发样本仍待积累 |
| 宿主入口 | 支持精简 Skill、项目级多类型 MCP、固定绑定或限定范围的资源库 MCP。提供紧凑回执和 1 到 32 单合并等待，已验证真实 stdio 和重启回收。没有改写宿主配置 |
| 个性化 | 已实现 Codex 和 Claude Code 元数据扫描、空状态与继承向导、用户级 Skill 正文和宿主会话交付。支持可迁移的路线策略和显式精选偏好，以及保留撤销与绑定限制的项目策略备份，设备绑定与会话不随策略迁移 |
| 诊断与调序 | 记录建单时的排序依据，按组合统计首轮、最终验收及成本覆盖度。内置静态诊断建议，默认只显示建议顺序，可显式启用有限调序。[四项限时补救](docs/24-remedies.md)可按失败证据显式应用和撤销。允许按原条件离线复核修订稿。无自动扩权和跨机学习 |

## 接手时先看

日常先运行 `agent-dispatch tokens --today` 核对已记录的执行器用量。新计划先读 [ADR 0016](docs/decisions/0016-cascade.md)。旧客户端不能认领接管工单。启用前升级同一队列的所有读写进程。新旧版本的普通单都不自动加入多阶段计划。

**使用已有数据库时**先停旧进程、核对在途执行并备份 SQLite。新版本会将 v1 至 v4 迁移至 v5。旧版无法重新打开，数据库也拒绝旧进程继续认领新的外部执行。策略备份无法替代队列备份。0.10 继续使用 v5，首次成功修复会保存原文。不能混跑不同版本，回滚需先核对外部效果再恢复完整备份。

按 [README](README.md) 完成本地任务。参照[同池派工指南](docs/06-routing.md)登记并预检，先看 `recommend` 的候选和排除原因。参考[操作手册](docs/03-operations.md)演练外部任务的授权、复核与恢复。开发者检查见 [AGENTS.md](AGENTS.md)。MCP 专项使用 `uv sync --locked --extra mcp`。

日常使用见[项目指南](docs/18-agent.md)与 [ADR 0010](docs/decisions/0010-dispatch-agent.md)。底层命令见[派工监督、独立验收与回收](docs/11-supervision.md)与 [ADR 0009](docs/decisions/0009-supervised-execution.md)。运行 `uv run --no-sync python integrations/supervised_dispatch.py` 即可用四次回环请求验证周窗口暂停、检查失败后定向返工、思考超限核销和同池冷却。演练中的合成答案不能证明实际软件行为。

已验证的故障包括空交付、任务书越界、权限请求、超时和取消、进程退出后缺失回执、凭据原文回显、并发提交、返工预算被另一任务抢占。多进程测试的时钟故障通过隔离子进程模拟。更多证据见[验收场景](docs/02-acceptance.md)。

[会话对照与操作步骤](docs/05-sessions.md)记录了受测版本、失败反例和请求体大小。0.6.0 与 0.6.1 的三端真机及压测结果见[验收记录](docs/02-acceptance.md)。原生 Windows 现已支持本地工具、管道、直连 API 与受限工作区/读图文件快照（`_snapshot_windows()`）；POSIX 专属受管 CLI 进程控制仍建议使用 WSL 或 macOS/Linux。设备之间未共享数据库或用户配置。

用 `doctor --scan` 与 `setup` 验证个人配置，见[选择策略](docs/decisions/0004-context-choice.md)。继承需要宿主显式提供完整会话，随任务明文保存。没有读取日常对话数据库或启用脚本。双模式在 WSL 和 macOS 的真实客户端配合模拟模型上通过，不能据此推断桌面侧栏或实际费用。

[供应商指南](docs/07-providers.md)记录开放接口和参数差异。[上游调查](docs/08-upstream.md)对比九个相关项目。2026-12-12 对公开目录实读，OpenRouter 返回 466 个 ID，models.dev 快照中 17 个映射共 756 条供应商与模型组合。两份目录统计口径不同，均不表示本机可用。见[ADR 0006](docs/decisions/0006-provider-evidence.md)。

[分发包指南](docs/09-packs.md)与 [ADR 0007](docs/decisions/0007-distribution-packs.md)说明了版本约定。未知可选内容保留原文，缺必要能力拒绝整包，不会修改已有路线。包拉取使用模拟传输验收，反馈只测合成资料，没有读取用户日志或上传数据。

[稳定通道指南](docs/10-stable.md)与 [ADR 0008](docs/decisions/0008-stable-channel.md)记录了签名工具、订阅、差异确认、退订与密钥边界。已用临时密钥演练本地文件发布。Mirage 的已提交版本 `4e7bbab` 和本地工作树分别通过 3 项、4 项合成契约验证。结果和补救统计只在本轮所验的未提交工作树中可见，未改 Mirage。只需用户明确选择统计文件，不推送资料。

## 建议的下一阶段

1. 优先补充不同开发任务上可独立核实的宿主协调与复核 Token，用实测数据检验派工前总量判断，保留质量与等待约束。对独立新样本比较截断后局部返工与直接接管。当前的四模块交付仅算一个应用，限额测试单列。[单池](docs/26-batch-stress.md)与[多池压力测试](docs/29-mixed-stress.md)已验证同机两个宿主首次交接和 32 轮交替饱和。后续量化真实宿主轮询、回收、返工与接管成本，进一步验证长时负载下不同批次的等待分布。20 条操作示例实测发现输出截断和精确参数不符，保留回退记录。继续按新任务预登记，单列文档与真实软件开发，未实测的人工时间、主模型协调和扣费保持未知。
2. 跨 Key 验证限定在本机共池与换绑。若将来取得可核实的账户归属和测试授权，再评估真实窗口刷新误差。目前没有验证这项关系。
3. 对外开放订阅前落实正式稳定源、独立分发的信任根、密钥轮换、撤销与历史客户端回放。研究优先使用自愿贡献的合成反例。未来如要联网收集，先定义接收端、字段与删除期限，做隐私复核并重新获准。本机导出授权不覆盖任何上传。
4. 基于真实样本检验排序阈值和独立验收质量。用未参与规则制定的独立样本检验限时补救，用真实客户端验证流式空转和工具回执，扩展图像实测和隔离的行为回归，避免把静态检查当成行为验证。

## 复用依据

基于 DevKit `4c998e5` 的 Python 和文档模板初始化。沿用 RPE 独立验收与失败保留思路，终态输出遵循 UAEK `uaek.task-cost-ledger/v1`，已用本地 UAEK 工具复算。Oria、Mirage 的历史反例只保留行为描述，未引入其工程、会话与凭据。
