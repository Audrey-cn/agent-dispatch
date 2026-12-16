# Agent Dispatch 文件索引

[使用入口](README.md) · [开发约定](AGENTS.md) · [进度](PROJECT_PANORAMA.md) · [文档目录](docs/README.md)

| 文件 | 责任 |
| --- | --- |
| [优化交接 ADR](docs/decisions/0035-optimization-hardening.md) · [共享契约](schemas/dispatch-pool-sync-v1.schema.json) · [限额](schemas/dispatch-limits.json) · [Python 契约](src/agent_dispatch/dispatch_contract.py) · [报告查询](src/agent_dispatch/queue_views.py) · [IPC 安全](mirage/apps/desktop/src/ipc-security.ts) · [复杂度门禁](scripts/check_complexity.py) · [离线演练汇总](integrations/run_all.py) | P0 网关认证/桌面 IPC 与池同步提示、P1 共享契约/队列只读连接/复杂度与文件拆分、P2 规则与工程卫生。 |
| [核心路由](mirage/packages/core/src/routes/handler.ts) · [路由中间件](mirage/packages/core/src/routes/middleware.ts) · [桌面 IPC 拆分](mirage/apps/desktop/src/ipc/context.ts) · [UI 钩子](mirage/packages/ui/src/useMirageData.ts) · [ESLint](mirage/eslint.config.js) · [索引生成](scripts/index_docs.py) · [变更日志](CHANGELOG.md) | 网关鉴权中间件、桌面 IPC 注册、UI 状态拆分、lint 门禁与文档自动索引。 |
| [0.6.4 补丁收版](docs/decisions/0038-release-0.6.4.md) · [macOS CLI 证书](docs/decisions/0037-macos-cli-certificates.md) · [0.6.3 收版验收](docs/decisions/0036-release-0.6.3.md) · [0.6.2 预发布验收](docs/decisions/0033-mirage-preflight.md) · [客户端临时启动](docs/decisions/0034-mirage-client-launch.md) · [启动器](mirage/apps/desktop/src/agent-launch.ts) · [临时密钥](mirage/packages/core/src/config/client-keys.ts) · [池同步与恢复](src/agent_dispatch/mirage_setup.py) · [队列](src/agent_dispatch/queue.py) · [限额/同步窄接口 `savePoolLimit`/`syncPool`](mirage/packages/core/src/config/dispatch-api.ts) · [路由计费](mirage/packages/core/src/router/topology.ts) · [入站协议](mirage/packages/core/src/adapters/inbound.ts) · [图片 sidecar](mirage/packages/core/src/capabilities/image-sidecar.ts) · [桌面可执行信任](mirage/apps/desktop/src/dispatch-executable.ts) · [本地 UI 校验](mirage/apps/desktop/src/local-ui.ts) · [用量分账](mirage/packages/ui/src/components/UsageBudgetPanel.tsx) · [桌面管理器回归](mirage/packages/ui/test/dispatch-pool-manager.test.ts) · [桌面原生冒烟](mirage/scripts/smoke-desktop.cjs) | 限额、授权、可恢复配置、任务回执、协议转换、本地信任、来源校验与原生布局的回归边界。 |
| [调度中心架构](docs/decisions/0032-dispatch-hub-and-connect.md) · [调度中心](mirage/packages/ui/src/components/DispatchHub.tsx) · [调度资源池](mirage/packages/ui/src/components/DispatchPoolView.tsx) · [专长引擎](mirage/packages/core/src/router/dispatch-specialty.ts) · [任务日志](mirage/packages/ui/src/components/DispatchLogsView.tsx) · [命令弹窗](mirage/packages/ui/src/components/DispatchCommandsModal.tsx) · [独立池自愈](mirage/apps/desktop/src/dispatch-pool.ts) · [一键接入](src/agent_dispatch/connect.py) · [联测](tests/test_connect_and_pool.py) | 一底座双核心、3 Tab 原生 Agent 调度中心、5 大固定工程岗位自动排兵与硬隔离、全站设计元素统一、多模态 `vision` 转发与按实际授权渲染刷新的纯 CLI + Skill 接入 |
| [首次设置](mirage/packages/ui/src/onboarding.ts) · [个人项目表单](mirage/packages/ui/src/components/DispatchPersonal.tsx) · [授权确认](mirage/apps/desktop/src/dispatch-onboarding.ts) · [自动接入](mirage/apps/desktop/src/dispatch-registration.ts) · [首次验收](mirage/scripts/smoke-first.cjs) | 新手引导、单模型授权、客户端注册与撤销、隔离验收 |
| [内置接入](mirage/packages/ui/src/components/DispatchConnect.tsx) · [接入命令](mirage/apps/desktop/src/dispatch-setup.ts) · [终端引用测试](mirage/packages/ui/test/dispatch-setup.test.ts) · [个人项目](src/agent_dispatch/mirage_setup.py) · [执行器](integrations/mirage_worker.py) · [打包测试](mirage/scripts/dispatch-build/smoke_mcp.py) | 项目选择、内置服务与单次命令、跨入口任务核对。 |
| [调度面板](docs/decisions/0031-dispatch-panel.md) · [界面](mirage/packages/ui/src/components/DispatchPanel.tsx) · [桌面核对](mirage/packages/core/src/config/dispatch-verification.ts) · [调用端](src/agent_dispatch/verification.py) | 本机 CLI 与 MCP 一次性检查、权限和桌面任务入口。 |
| [同步设计](docs/decisions/0030-native-catalog-sync.md) · [桌面别名](mirage/packages/core/src/config/desktop-catalog.ts) · [同步时机](mirage/apps/desktop/src/agent-sync.ts) · [Qoder 向导](mirage/packages/ui/src/components/QoderSetup.tsx) | 保留原授权和恢复点，按客户端能力维护本地显示名称与模型列表。 |
| [共享目录](docs/decisions/0029-client-catalog.md) · [密钥范围](mirage/packages/core/src/config/client-keys.ts) · [原生目录检查](mirage/scripts/smoke-codex-catalog.mjs) | 全部槽位授权、模型发现、原生选择器与旧授权兼容。 |
| [网关接管标准](docs/decisions/0028-gateway-takeover.md) · [协议与地址测试](mirage/packages/core/test/agent-forwarding.test.ts) | 客户端默认连接、手动选择、向导与可逆切换的验收条件。 |
| [模型编排](mirage/packages/ui/src/components/RouteWorkbench.tsx) · [新建槽位](mirage/packages/ui/src/components/SlotTypePicker.tsx) | 单个模型和模型编排组共用列表、顺序和默认槽位。 |
| [接管记录](mirage/packages/core/src/config/bridge-session.ts) · [配置保护](mirage/packages/core/src/config/protected-file.ts) · [偏好合并](mirage/packages/core/src/config/agent-merge.ts) | 首次恢复点、中断核对、逐文件校验、分步退回「已添加」。[网关联测](mirage/packages/core/test/agent-forwarding.test.ts)覆盖各可写入口。 |
| [客户端列表](mirage/packages/ui/src/components/AgentList.tsx) · [检测](mirage/apps/desktop/src/agent-install.ts) · [Claude Desktop 模型 ID](mirage/packages/core/src/config/agent-models.ts) | 发现、固定、接入方式和兼容性。原有配置由各客户端适配器负责还原。 |
| [工作区整体审查](docs/decisions/0027-workspace-review.md) | 接入首页、[无头权限](src/agent_dispatch/access.py)与桌面调试权限、首屏引导、更新偏好、批量预览、分页及配置恢复。 |
| [重启提示](mirage/packages/ui/src/components/RestartPrompt.tsx) · [客户端下一步](mirage/packages/ui/src/components/AgentAccess.tsx) | 核对实际写入，展示打开、重启、稍后或手动操作。 |
| [恢复官方直连](mirage/packages/ui/src/components/RestoreDirect.tsx) · [接管与恢复](mirage/packages/core/src/config/takeover.ts) | 配置发生变化后核对请求去向，备份并恢复直连，保护确认后的新修改。 |

| [文件身份检查](mirage/packages/core/src/config/file-identity.ts) · [桌面执行器](mirage/apps/desktop/src/dispatch.ts) | Windows 路径与句柄复核、并发状态探测与运行任务限制。 |
| [客户端与任务入口](docs/decisions/0026-client-portal.md) | `AgentPoster.tsx` 绘制行内海报，`Workspace.tsx` 承载 Dispatch 顶栏与分组导航。`DispatchBrief`、`DispatchChecks`、`DispatchCompare` 与 `DispatchTools` 负责需求、核对、比选与工具。 |
| [原生客户端接管](docs/decisions/0025-client-takeover.md) | 配置模板、快照与预览在 `mirage/packages/core/src/config/agent-*.ts`。窗口入口为 `AgentAccess.tsx` 和 `AgentPoster.tsx`。 |
| [受管执行和推荐](docs/decisions/0024-dispatch-execution.md) | 选路规则在 `mirage/packages/ui/src/dispatch-advice.ts`，原生授权在 `mirage/apps/desktop/src/dispatch.ts`，网关在 `mirage/packages/core/src/router/dispatch-gateway.ts`。 |
| [桌面派工决策](docs/decisions/0023-mirage-mvp.md) | 工作台、任务编辑和执行中心在 `mirage/packages/ui/src/components/`。原生回归入口为 `mirage/scripts/smoke-desktop.cjs`。 |
| [桌面整合](docs/58-mirage.md) · [ADR 0022](docs/decisions/0022-mirage-desktop.md) | Mirage 桌面项目位于 `mirage/`，单次执行器位于 `integrations/mirage_worker.py`。无头发行物省略桌面工程。 |
| [派工预告](src/agent_dispatch/briefing.py)、[宿主测试](tests/test_agent.py)、[跨目录演练](integrations/supervisor_rehearsal.py) | [主 Agent 跨项目使用](docs/57-supervisor.md) · [ADR 0021](docs/decisions/0021-supervisor.md) |
| [有限修复](src/agent_dispatch/json_repair.py)、[恢复建议](src/agent_dispatch/recovery.py)、[测试](tests/test_json_repair.py) | [原文、纠错与复验](docs/54-json-repair.md) |
| [日常报告](src/agent_dispatch/savings.py)、[测试](tests/test_savings.py)、[离线演练](integrations/savings_rehearsal.py) | [日常与同题口径](docs/55-savings.md) · [成本预留及画像](docs/56-economy.md) |
| [首页](README.md)、[命令速查](docs/quick-reference.md)、[头图](docs/assets/dispatch.jpg)、[恢复轨迹](docs/assets/recover.svg)、[计量图](docs/assets/tokens.svg)、[小屏恢复轨迹](docs/assets/recover-small.svg)、[小屏计量图](docs/assets/tokens-small.svg) | API 与 Agent Harness 组合、离线演示及[分模型用量](docs/52-engineering-pilot.md) |
| [交互向导](src/agent_dispatch/project_wizard.py)、[引导回归](tests/test_project_wizard.py) | [本地初始化和授权](docs/18-agent.md) |
| [研究进度](modules/feedback-lab/src/feedback_lab/contribution.py)、[收件](modules/feedback-lab/src/feedback_lab/inbox.py)、[收件测试](modules/feedback-lab/tests/test_inbox.py)、[首单入组](tests/test_research_routes.py) | [收件约定](modules/feedback-lab/INBOX.md) · [ADR 0020](docs/decisions/0020-daily-feedback.md) |
| [受管 CLI](src/agent_dispatch/managed_cli.py)、[测试](tests/test_managed_cli.py)、[回环演练](integrations/managed_cli_rehearsal.py) | [单轮计量](docs/49-managed-optimization.md) · [ADR 0019](docs/decisions/0019-engineering-workflows.md) |
| [计划](src/agent_dispatch/workflow_plan.py)、[执行](src/agent_dispatch/workflow.py)、[限定 MCP](src/agent_dispatch/workflow_bridge.py)、[样例](examples/workflow.json)、[工作流测试](tests/test_workflow.py)、[MCP 测试](tests/test_workflow_bridge.py) | [工程工作流](docs/50-workflow.md) |
| [三组复算](src/agent_dispatch/delivery.py)、[示例](examples/delivery.json)、[测试](tests/test_delivery.py)、[离线规则](integrations/release_contracts.py) | [交付成本](docs/51-delivery.md) · [真实试点](docs/52-engineering-pilot.md) |
| [候选包检查](integrations/check_candidate.py) | [发行前复验](docs/53-release-candidate.md) |
| [入口与固定决策](src/agent_dispatch/optimizer.py)、[策略](src/agent_dispatch/optimization_plan.py)、[示例](examples/optimize.json)、[验收](tests/test_optimizer.py)、[窗口竞争](tests/test_optimized_windows.py) | [自动委派](docs/47-optimize.md) · [ADR 0018](docs/decisions/0018-automatic-delegation.md) |
| [分级](src/agent_dispatch/task_grade.py)、[MCP](src/agent_dispatch/optimized_bridge.py)、[分级测试](tests/test_task_grade.py)、[MCP 测试](tests/test_optimized_bridge.py) | [自动分级与只读 MCP](docs/43-task-grade.md) |
| [可比历史](src/agent_dispatch/optimization_history.py)、[组合比较](src/agent_dispatch/strategy.py)、[链路测试](tests/test_optimization_history.py)、[成本测试](tests/test_strategy.py) | [条件样本与预计成本](docs/44-strategy.md) |
| [复盘](src/agent_dispatch/forecast.py)、[测试](tests/test_forecast.py)、[计量回归](integrations/forecast_vectors.py) | [有界校准](docs/45-forecast.md) · [试点](docs/48-optimization-pilot.md) |
| [回环脚本](integrations/optimize_rehearsal.py) | [同键恢复与接管](docs/46-optimize-rehearsal.md) |
| [Token 命令](src/agent_dispatch/tokens.py)、[计数校验与汇总](src/agent_dispatch/token_usage.py)、[测试](tests/test_tokens.py)、[总量策略](examples/delegation-total.json) | [查询和汇报](docs/42-tokens.md) · [ADR 0017](docs/decisions/0017-token-accounting.md) |
| [接管入口](src/agent_dispatch/cascade.py)、[审批与任务书](src/agent_dispatch/cascade_plan.py)、[同库复算](src/agent_dispatch/cascade_store.py)、[示例](examples/cascade.json)、[测试](tests/test_cascade.py) | [局部返工与接管](docs/36-cascade.md) · [ADR 0016](docs/decisions/0016-cascade.md) |
| [预算统计与配对](src/agent_dispatch/cascade_cost.py)、[测试](tests/test_cascade_cost.py) | [总成本与计量缺口](docs/37-cascade-cost.md) |
| [审计工具组装](integrations/engineering_delivery.py)、[测试](tests/test_engineering_delivery.py) | [工程交付](docs/38-engineering-delivery.md) · [真实接管试点](docs/41-cascade-pilot.md) |
| [项目 MCP](src/agent_dispatch/project_bridge.py)、[接管测试](tests/test_cascade_mcp.py) | [限定三项 MCP 工具](docs/39-cascade-mcp.md) |
| [三宿主并发](integrations/cascade_stress.py) | [组合派工压力复验](docs/40-cascade-stress.md) |
| [共池压力脚本](integrations/guarded_pool_stress.py) | 双进程争用、换绑前的旧凭据和累计上限，见[本地复验](docs/32-shared-pools.md#本地复验) |
| [画像](src/agent_dispatch/model_profiles.py)、[命令](src/agent_dispatch/profile_commands.py)、[测试](tests/test_model_profiles.py) | [选路与首过率](docs/31-model-profiles.md) · [ADR 0015](docs/decisions/0015-verifiable-dispatch.md) |
| [共池声明](src/agent_dispatch/shared_pools.py)、[凭据核对](src/agent_dispatch/pool_identity.py)、[执行快照](src/agent_dispatch/environment.py)、[测试](tests/test_shared_pools.py) | [绑定、换绑和额度复核](docs/32-shared-pools.md) |
| [工程复验](src/agent_dispatch/patch_verify.py)、[命令](src/agent_dispatch/patch_commands.py)、[测试](tests/test_patch_verify.py) | [受信参考与独立复验](docs/33-engineering-checks.md) |
| [规则复验](src/agent_dispatch/contract_tests.py)、[参考用例](examples/contract-cases.json)、[测试](tests/test_contract_tests.py) | [正例和反例](docs/34-contract-tests.md) |
| [评估](src/agent_dispatch/trials.py)、[连续试点](src/agent_dispatch/study.py)、[测试](tests/test_study.py) | [分组诊断与三组数据](docs/35-pilot-diagnostics.md) |
| [批次调度](src/agent_dispatch/batch.py)、[候补](src/agent_dispatch/admission.py)、[多池测试](tests/test_pool_scheduling.py) | [多池轮转与恢复](docs/28-pool-scheduling.md) · [ADR 0014](docs/decisions/0014-mixed-pools.md) |
| [混合压力脚本](integrations/mixed_pool_stress.py)、[测试](tests/test_mixed_pool_stress.py) | [双宿主双池验证](docs/29-mixed-stress.md) |
| [结果回收](src/agent_dispatch/batch_results.py)、[固定计划 MCP](src/agent_dispatch/project_bridge.py)、[测试](tests/test_batch_results.py) | [按需回收与分页](docs/30-batch-results.md) |
| [Feedback Lab](modules/feedback-lab/README.md)、[构建](modules/feedback-lab/pyproject.toml)、[独立测试](modules/feedback-lab/tests/)、[示例](modules/feedback-lab/examples/) | 整个目录可独立构建，见 [ADR 0013](docs/decisions/0013-portable-research.md) |
| [授权](modules/feedback-lab/src/feedback_lab/consent.py)、[贡献](modules/feedback-lab/src/feedback_lab/contribution.py)、[评审](modules/feedback-lab/src/feedback_lab/review.py)、[跨语言入口](modules/feedback-lab/src/feedback_lab/__main__.py) | [授权和撤回](modules/feedback-lab/CONSENT.md)、[评估契约](modules/feedback-lab/REVIEW.md) |
| [项目研究](src/agent_dispatch/research.py)、[模板复核](src/agent_dispatch/research_pack.py)、[研究测试](tests/test_research.py)、[模板测试](tests/test_research_pack.py) | [首次选择、派工标记、导出和签发前复核](docs/27-feedback-lab.md) |
| [批次](src/agent_dispatch/batch.py)、[认领及效果](src/agent_dispatch/admission.py)、[测试](tests/test_batch.py)、[示例](examples/batch.json) | [批次与 MCP](docs/22-batch.md)、[队列 v5](docs/decisions/0012-batch-scheduling.md) |
| [委派判断](src/agent_dispatch/delegation.py)、[单元测试](tests/test_delegation.py)、[联测](tests/test_batch_policy.py)、[示例](examples/delegation.json) | [保留主模型与分层选路](docs/23-delegation.md) |
| [故障补救](src/agent_dispatch/remedies.py)、[测试](tests/test_remedies.py) | [版本化暂停与离线复核](docs/24-remedies.md) |
| [连续评估](src/agent_dispatch/study.py)、[存储](src/agent_dispatch/study_store.py)、[测试](tests/test_study.py)、[示例](examples/study.json) | [预登记、逐臂取证和复盘](docs/25-study.md) |
| [双宿主压力脚本](integrations/batch_stress.py)、[测试](tests/test_batch_stress.py) | [争用和恢复](docs/26-batch-stress.md) |
| [立项审计](docs/20-design-audit.md)、[技术路线](docs/21-roadmap.md)、[ADR 0011](docs/decisions/0011-health-and-evidence.md) | 版本差异、优先级与队列 v4 |
| [工程压力脚本](integrations/engineering_stress.py)、[测试](tests/test_engineering_stress.py)、[说明](docs/19-stress.md) | 32 个模块、多进程回收、竞争和故障注入 |
| [三组演练](integrations/trial_rehearsal.py)、[测试](tests/test_trial_rehearsal.py) | 固定计划、真队列关联与失败记账 |
| [客户端计量](integrations/cli_meter.py)、[测试](tests/test_cli_meter.py) | 显式合成试跑、上游回执和窗口变化 |
| [行为检查](src/agent_dispatch/patch_behavior.py)、[测试](tests/test_patch_check.py) | 授权 Git 参考提交和独立测试 |
| [路线与预算反例](tests/test_route_health.py)、[项目策略恢复](tests/test_backup.py) | 冷却、续期、身份、返工与授权边界 |
| [项目入门](docs/18-agent.md)、[ADR 0010](docs/decisions/0010-dispatch-agent.md) | 安装、授权、日常使用和边界 |
| [project.py](src/agent_dispatch/project.py)、[agent_commands.py](src/agent_dispatch/agent_commands.py)、[project_bridge.py](src/agent_dispatch/project_bridge.py) | 私有配置代、任务授权、日常 CLI 和多类型 MCP |
| [Skill](src/agent_dispatch/skills/agent-dispatch/SKILL.md)、[显示配置](src/agent_dispatch/skills/agent-dispatch/agents/openai.yaml) | 宿主使用说明及打包资源 |
| [local_tools.py](src/agent_dispatch/local_tools.py)、[background.py](src/agent_dispatch/background.py) | 四种确定性本地任务和独立后台进程 |
| [vision.py](src/agent_dispatch/vision.py)、[patch_check.py](src/agent_dispatch/patch_check.py)、[patch_commands.py](src/agent_dispatch/patch_commands.py) | 视觉快照及证据、隔离基线与候选补丁检查 |
| [trials.py](src/agent_dispatch/trials.py)、[配对样例](examples/trial.json) | 区分新任务、回放和合成材料，核算三组结果 |
| [probe.py](src/agent_dispatch/probe.py)、[free_models.py](src/agent_dispatch/free_models.py) | 单发及双并发试题、免费目录只读核验 |
| [项目](tests/test_agent.py)、[本地](tests/test_local_tools.py)、[后台](tests/test_background.py)、[视觉](tests/test_vision.py)、[补丁](tests/test_patch_check.py)、[评估](tests/test_trials.py)、[探测](tests/test_probe.py)、[免费档](tests/test_free_models.py) | 安装后使用路径和各阶段反例 |
| [cli.py](src/agent_dispatch/cli.py) 与 [bridge.py](src/agent_dispatch/bridge.py) | 命令行和可选 MCP |
| [窗口读数](src/agent_dispatch/windows.py) 与 [管理命令](src/agent_dispatch/window_commands.py) | 账户别名、窗口暂停、预览、手工观测与显式刷新 |
| [streaming.py](src/agent_dispatch/streaming.py) 与 [sse.py](src/agent_dispatch/sse.py) | 流式响应边界、进展和思考字符上限 |
| [cli_events.py](src/agent_dispatch/cli_events.py) | 自定义 CLI 的事件、有效正文、工具回执与停止条件 |
| [acceptance.py](src/agent_dispatch/acceptance.py) 与 [验收样例](examples/acceptance.json) | 声明式 JSON 检查、固定反例与最小返工提示 |
| [receipt.py](src/agent_dispatch/receipt.py) 与 [waiting.py](src/agent_dispatch/waiting.py) | CLI 和 MCP 的紧凑证据、下一步与合并等待 |
| [整链演练](integrations/supervised_dispatch.py)、[操作说明](docs/11-supervision.md) 和 [ADR 0009](docs/decisions/0009-supervised-execution.md) | 临时队列、回环服务与四次请求结果 |
| [多窗口](tests/test_windows.py)、[认领边界](tests/test_supervision.py)、[SSE](tests/test_streaming.py)、[CLI 事件](tests/test_cli_events.py)、[验收](tests/test_acceptance.py) 与 [合并等待](tests/test_waiting.py) | 新接口的故障注入、授权与恢复 |
| [分发格式](schemas/pack-v1.schema.json) 与 [packs.py](src/agent_dispatch/packs.py) | 版本兼容、条目依赖、模板约束与初始包 |
| [pack_store.py](src/agent_dispatch/pack_store.py) 与 [pack_commands.py](src/agent_dispatch/pack_commands.py) | 差异、指定摘要拉取、只追加归档与 CLI |
| [updates.py](src/agent_dispatch/updates.py) 与 [update_cache.py](src/agent_dispatch/update_cache.py) | 单一稳定订阅、检查间隔、影响判断、提醒、独立事务缓存 |
| [pack_release.py](src/agent_dispatch/pack_release.py) 与 [维护者签名工具](integrations/sign_pack.py) | 签名文件验证与离线签发 |
| [Mirage 契约验证](integrations/mirage_feedback.py) 与 [Node 夹具](integrations/mirage_feedback.mjs) | 显式执行指定的受信统计源码，验证两代 v1 汇总 |
| [feedback.py](src/agent_dispatch/feedback.py) | 已有任务库或指定 Mirage 文件的本机统计预览 |
| [provider_commands.py](src/agent_dispatch/provider_commands.py) | 供应商管理和显式只读查询入口 |
| [providers.py](src/agent_dispatch/providers.py) 与 [onboarding.py](src/agent_dispatch/onboarding.py) | 地区及服务预设、模型 ID 校验与多模型绑定生成 |
| [model_info.py](src/agent_dispatch/model_info.py) | models.dev 快照和能力、限制、参考价格的字段筛选 |
| [balance.py](src/agent_dispatch/balance.py) 与 [plan_usage.py](src/agent_dispatch/plan_usage.py) | 独立的账户、Key 和订阅窗口观测 |
| [private_files.py](src/agent_dispatch/private_files.py) | 限制普通文件读取、私有文件另存、拒绝覆盖与失败清理 |
| [operations.py](src/agent_dispatch/operations.py) | 资源、额度、证据与迁移管理命令 |
| [registry.py](src/agent_dispatch/registry.py) 与 [selection.py](src/agent_dispatch/selection.py) | 可信资源登记、预检、授权、同池排序与锁定 |
| [quota.py](src/agent_dispatch/quota.py) | 尝试预算快照、重置与旧版写入保护 |
| [evidence.py](src/agent_dispatch/evidence.py) 与 [comparison.py](src/agent_dispatch/comparison.py) | 近期质量、诊断建议、有限调序与配对统计 |
| [backup.py](src/agent_dispatch/backup.py) | 路线及项目策略导出、差异预览、保留撤销的恢复 |
| [routing.py](src/agent_dispatch/routing.py) | 候选筛选、排序和排除原因 |
| [preflight.py](src/agent_dispatch/preflight.py) | 限定目录的任务书与会话快照读取、管道输入校验 |
| [worker.py](src/agent_dispatch/worker.py) | 执行绑定、预检、任务构建及调度 |
| [queue.py](src/agent_dispatch/queue.py) | SQLite 状态、预留、验收、取消和失联恢复 |
| [execution.py](src/agent_dispatch/execution.py) | 传输回执数据 |
| [http_api.py](src/agent_dispatch/http_api.py) 与 [process.py](src/agent_dispatch/process.py) | 单轮 API 与无头 CLI 传输 |
| [environment.py](src/agent_dispatch/environment.py) 与 [sessions.py](src/agent_dispatch/sessions.py) | 独立配置目录、保留变量和 Codex / Claude Code 预设 |
| [inventory.py](src/agent_dispatch/inventory.py) 与 [setup.py](src/agent_dispatch/setup.py) | 元数据扫描、交互选择和私有绑定另存 |
| [inheritance.py](src/agent_dispatch/inheritance.py) | 用户指令、Skill 全文校验及按任务传入会话 |
| [preferences.py](src/agent_dispatch/preferences.py) | 受限个人偏好和技能摘要渲染 |
| [discovery.py](src/agent_dispatch/discovery.py) | 标准目录、百炼分页、硅基流动筛选与 OpenRouter 公共目录 |
| [integrations](integrations/) | 单独启动真实 CLI 与本地模拟服务做历史对照及 API 配对验证 |
| [ledger.py](src/agent_dispatch/ledger.py) | UAEK 终态账本及未知用量处理 |
| [demo.py](src/agent_dispatch/demo.py) 与 [runtime.py](src/agent_dispatch/runtime.py) | 独立内存演示 |
| [examples](examples/) | 本地任务书、无凭据清单和不可直用的外部绑定模板 |
| [订阅测试](tests/test_updates.py)、[签名测试](tests/test_pack_release.py) 与 [测试隔离](tests/conftest.py) | 模拟稳定源，隔离用户配置与密钥 |
| [tests](tests/) | 单元、进程竞争、回环 HTTP 与真实 stdio MCP 验证 |
| [pyproject.toml](pyproject.toml) 与 [uv.lock](uv.lock) | 打包、开发工具和可选依赖 |
| [CI](.github/workflows/ci.yml) 与 [变更日志](.log/changes.log) | 质量门禁和项目里程碑 |

<!-- AUTO-INDEX:START -->
## 自动索引

由 `scripts/index_docs.py` 扫描生成；请勿手工编辑此区块。更新：
`uv run --no-sync python scripts/index_docs.py --write`。

### Python 模块

| 模块 | 说明 |
| --- | --- |
| [src/agent_dispatch/__init__.py](src/agent_dispatch/__init__.py) | Local task dispatch and independent acceptance. |
| [src/agent_dispatch/__main__.py](src/agent_dispatch/__main__.py) | (无模块说明) |
| [src/agent_dispatch/acceptance.py](src/agent_dispatch/acceptance.py) | Inert, exact JSON checks. A subset can reject a candidate but cannot approve it. |
| [src/agent_dispatch/access.py](src/agent_dispatch/access.py) | Per-user controls for headless jobs. They can restrict, never grant, access. |
| [src/agent_dispatch/admission.py](src/agent_dispatch/admission.py) | Transaction-local admission and effect checks for an operator-approved batch. |
| [src/agent_dispatch/agent_commands.py](src/agent_dispatch/agent_commands.py) | An operator-configured dispatch front end, using the same queue as the low-level CLI. |
| [src/agent_dispatch/background.py](src/agent_dispatch/background.py) | Run exactly one authorized task in a detached worker, with a post-claim handshake. |
| [src/agent_dispatch/backup.py](src/agent_dispatch/backup.py) | Portable v1 routing policy and opt-in curated text. No executable bindings or live state. |
| [src/agent_dispatch/balance.py](src/agent_dispatch/balance.py) | Explicit account or key observations. Never write these amounts to an attempt pool. |
| [src/agent_dispatch/batch.py](src/agent_dispatch/batch.py) | Operator-approved dependency graph over the ordinary project queue. |
| [src/agent_dispatch/batch_results.py](src/agent_dispatch/batch_results.py) | Read one page of independently verified results from a single approved batch snapshot. |
| [src/agent_dispatch/bridge.py](src/agent_dispatch/bridge.py) | Optional stdio bridge. Only the operator may provide bindings or an authorization scope. |
| [src/agent_dispatch/briefing.py](src/agent_dispatch/briefing.py) | A small preflight for a supervising host. Never echo a task or infer a balance. |
| [src/agent_dispatch/cascade.py](src/agent_dispatch/cascade.py) | Bounded, explicitly authorized API handoffs with minimal re-review. |
| [src/agent_dispatch/cascade_cost.py](src/agent_dispatch/cascade_cost.py) | Account for every admitted attempt, including unsuccessful and unsettled work. |
| [src/agent_dispatch/cascade_plan.py](src/agent_dispatch/cascade_plan.py) | Compile API sequences or a single opted-in managed client with an independent check. |
| [src/agent_dispatch/cascade_store.py](src/agent_dispatch/cascade_store.py) | Replay linked attempts in order, deciding the next authorized part under a write lock. |
| [src/agent_dispatch/cli.py](src/agent_dispatch/cli.py) | JSON CLI. Submitting a task never runs a program or opens a network connection. |
| [src/agent_dispatch/cli_events.py](src/agent_dispatch/cli_events.py) | Bounded NDJSON protocol for explicitly supervised custom CLI adapters. |
| [src/agent_dispatch/comparison.py](src/agent_dispatch/comparison.py) | Compare two already-executed jobs. Never start or retry either arm. |
| [src/agent_dispatch/connect.py](src/agent_dispatch/connect.py) | One-command deterministic onboarding for any local desktop or CLI agent. |
| [src/agent_dispatch/contract_tests.py](src/agent_dispatch/contract_tests.py) | Validate positive and negative controls with the same verifier as live jobs. |
| [src/agent_dispatch/delegation.py](src/agent_dispatch/delegation.py) | Non-reserving comparison against doing the work in the host model. |
| [src/agent_dispatch/delivery.py](src/agent_dispatch/delivery.py) | Replay a matched A/B/C engineering cohort from explicitly named read-only journals. |
| [src/agent_dispatch/demo.py](src/agent_dispatch/demo.py) | A credential-free local workload and a UAEK-compatible export for its attempts. |
| [src/agent_dispatch/discovery.py](src/agent_dispatch/discovery.py) | Explicit read-only model inventory for a trusted API binding. |
| [src/agent_dispatch/dispatch_contract.py](src/agent_dispatch/dispatch_contract.py) | Shared Mirage dispatch pool sync contract (mirrored by schemas/dispatch-pool-sync-v1). |
| [src/agent_dispatch/environment.py](src/agent_dispatch/environment.py) | Private paths and reserved environment names shared by transports. |
| [src/agent_dispatch/evidence.py](src/agent_dispatch/evidence.py) | Read-only route evidence. A suggestion never grants consent or triggers another attempt. |
| [src/agent_dispatch/execution.py](src/agent_dispatch/execution.py) | Transport observations. Only the independent verifier decides acceptance. |
| [src/agent_dispatch/feedback.py](src/agent_dispatch/feedback.py) | Local, coarse research preview. No transport, raw identifiers or per-route groups. |
| [src/agent_dispatch/forecast.py](src/agent_dispatch/forecast.py) | Compare pinned estimates with terminal receipts. No prompts or identifiers in reports. |
| [src/agent_dispatch/free_models.py](src/agent_dispatch/free_models.py) | Operator-only Free tier evidence. This command never binds or runs a model. |
| [src/agent_dispatch/http_api.py](src/agent_dispatch/http_api.py) | Direct HTTP transport and single-turn Chat Completions. No tools, retries or redirects. |
| [src/agent_dispatch/inheritance.py](src/agent_dispatch/inheritance.py) | Read only selected Markdown sources. Never import a client's executable settings. |
| [src/agent_dispatch/inventory.py](src/agent_dispatch/inventory.py) | Inspect known user instruction and skill locations without opening any files. |
| [src/agent_dispatch/json_repair.py](src/agent_dispatch/json_repair.py) | Bounded, opt-in JSON formatting fixes. Never synthesize a field or a value. |
| [src/agent_dispatch/ledger.py](src/agent_dispatch/ledger.py) | Export one terminal queue job as a UAEK task-cost ledger. |
| [src/agent_dispatch/local_tools.py](src/agent_dispatch/local_tools.py) | Small deterministic transformations over the submitted UTF-8 snapshot only. |
| [src/agent_dispatch/managed_cli.py](src/agent_dispatch/managed_cli.py) | One authorized Messages request for a single-turn, empty, managed Claude process. |
| [src/agent_dispatch/mirage_setup.py](src/agent_dispatch/mirage_setup.py) | Operator-only project bootstrap for the bundled desktop. Never an MCP tool. |
| [src/agent_dispatch/model_info.py](src/agent_dispatch/model_info.py) | Read a models.dev v1 snapshot. Only an explicit fetch contacts its fixed public URL. |
| [src/agent_dispatch/model_profiles.py](src/agent_dispatch/model_profiles.py) | Quality evidence for an already scoped route. No discovery, I/O, grants or dispatch. |
| [src/agent_dispatch/onboarding.py](src/agent_dispatch/onboarding.py) | Build an operator-reviewed group of routes without reading keys or probing services. |
| [src/agent_dispatch/operations.py](src/agent_dispatch/operations.py) | CLI management operations. They cannot start a worker or call a provider. |
| [src/agent_dispatch/optimization_history.py](src/agent_dispatch/optimization_history.py) | Reconstruct comparable initial attempts and conditional handoffs in one snapshot. |
| [src/agent_dispatch/optimization_plan.py](src/agent_dispatch/optimization_plan.py) | Operator policy, same-pool admission and bounded estimates for automatic dispatch. |
| [src/agent_dispatch/optimized_bridge.py](src/agent_dispatch/optimized_bridge.py) | Two closed MCP tools for authorized, verifiable text requests under a fixed policy. |
| [src/agent_dispatch/optimizer.py](src/agent_dispatch/optimizer.py) | One request, one pinned decision. Route changes never re-plan an admitted intent. |
| [src/agent_dispatch/pack_commands.py](src/agent_dispatch/pack_commands.py) | Explicit package installation and local-only research previews for operators. |
| [src/agent_dispatch/pack_release.py](src/agent_dispatch/pack_release.py) | Detached trust anchor for a single self-contained stable release of the starter pack. |
| [src/agent_dispatch/pack_store.py](src/agent_dispatch/pack_store.py) | Local, append-only data distribution. Pulling and using a pack are separate operations. |
| [src/agent_dispatch/packs.py](src/agent_dispatch/packs.py) | Forward-readable distribution packs. Lacking a required feature never grants access. |
| [src/agent_dispatch/patch_behavior.py](src/agent_dispatch/patch_behavior.py) | Reproduce a bug against two explicitly trusted Git snapshots. No candidate code here. |
| [src/agent_dispatch/patch_check.py](src/agent_dispatch/patch_check.py) | Check a bounded unified diff against committed blobs without checking out or running it. |
| [src/agent_dispatch/patch_commands.py](src/agent_dispatch/patch_commands.py) | Operator-only patch checks. No model can choose a repository or a check command. |
| [src/agent_dispatch/patch_verify.py](src/agent_dispatch/patch_verify.py) | Replay a bounded patch against a pinned independent target. Never run the target. |
| [src/agent_dispatch/plan_usage.py](src/agent_dispatch/plan_usage.py) | Read a MiniMax China subscription snapshot without assigning a dispatch budget. |
| [src/agent_dispatch/pool_identity.py](src/agent_dispatch/pool_identity.py) | Transaction-local checks for optional, explicit account locks on a single queue. |
| [src/agent_dispatch/preferences.py](src/agent_dispatch/preferences.py) | Turn an operator-curated snapshot into bounded, inert CLI prompt context. |
| [src/agent_dispatch/preflight.py](src/agent_dispatch/preflight.py) | Read bounded task briefs, images and context under an operator-selected workspace. |
| [src/agent_dispatch/private_files.py](src/agent_dispatch/private_files.py) | Create private JSON files without overwriting an existing operator profile. |
| [src/agent_dispatch/probe.py](src/agent_dispatch/probe.py) | Opt-in, bounded capability samples on one registered text API route. |
| [src/agent_dispatch/process.py](src/agent_dispatch/process.py) | Single-use, trusted POSIX CLI transport. Private directories are not an OS sandbox. |
| [src/agent_dispatch/profile_commands.py](src/agent_dispatch/profile_commands.py) | Offline per-capability route evidence and operator-controlled ranking preview. |
| [src/agent_dispatch/project.py](src/agent_dispatch/project.py) | Local operator configuration. New generations never mutate running jobs or credentials. |
| [src/agent_dispatch/project_bridge.py](src/agent_dispatch/project_bridge.py) | One stdio endpoint for a fixed set of operator-approved project task types. |
| [src/agent_dispatch/project_wizard.py](src/agent_dispatch/project_wizard.py) | One local setup session. Model discovery is the only optional network step. |
| [src/agent_dispatch/provider_commands.py](src/agent_dispatch/provider_commands.py) | Operator-only tooling for reviewed API presets and explicit read-only queries. |
| [src/agent_dispatch/providers.py](src/agent_dispatch/providers.py) | Reviewed data only. No upstream scripts, credential values or model defaults. |
| [src/agent_dispatch/queue.py](src/agent_dispatch/queue.py) | Single-host job journal. No external calls are made inside a transaction. |
| [src/agent_dispatch/queue_views.py](src/agent_dispatch/queue_views.py) | Read-only report queries over the dispatch queue journal. |
| [src/agent_dispatch/quota.py](src/agent_dispatch/quota.py) | Optional operator-observed attempt budgets. All writes share the queue transaction. |
| [src/agent_dispatch/receipt.py](src/agent_dispatch/receipt.py) | Bounded task handoff. Only evidence needed for the next decision leaves this module. |
| [src/agent_dispatch/recovery.py](src/agent_dispatch/recovery.py) | Map trusted queue facts to a bounded host action. Never replay a task here. |
| [src/agent_dispatch/registry.py](src/agent_dispatch/registry.py) | Local registration of operator-approved bindings. Never persist commands or secrets here. |
| [src/agent_dispatch/remedies.py](src/agent_dispatch/remedies.py) | Local, operator-approved responses to specific journal evidence. |
| [src/agent_dispatch/research.py](src/agent_dispatch/research.py) | Optional operator-side adapter. Routine dispatch never calls a collector or reads a pack. |
| [src/agent_dispatch/research_pack.py](src/agent_dispatch/research_pack.py) | Read-only bridge from paired research evidence to a specific starter pack. |
| [src/agent_dispatch/routing.py](src/agent_dispatch/routing.py) | Static route preview. This module never resolves credentials or starts executors. |
| [src/agent_dispatch/runtime.py](src/agent_dispatch/runtime.py) | Synchronous, bounded dispatch. Only an independent verifier can accept a result. |
| [src/agent_dispatch/savings.py](src/agent_dispatch/savings.py) | Account for activity in one queue or compare an explicitly matched cohort. |
| [src/agent_dispatch/selection.py](src/agent_dispatch/selection.py) | Select only before submission. Each job remains on its pinned binding for its lifetime. |
| [src/agent_dispatch/sessions.py](src/agent_dispatch/sessions.py) | Per-attempt CLI state and fixed arguments for trusted headless clients. |
| [src/agent_dispatch/setup.py](src/agent_dispatch/setup.py) | Operator-only onboarding. Nothing in this module starts a CLI or connects to a service. |
| [src/agent_dispatch/shared_pools.py](src/agent_dispatch/shared_pools.py) | Operator-only shared-account enrollment. No requests, transfers, or credential output. |
| [src/agent_dispatch/sse.py](src/agent_dispatch/sse.py) | Bounded SSE reader for Chat Completions. Only dispatch complete data events. |
| [src/agent_dispatch/strategy.py](src/agent_dispatch/strategy.py) | Compare authorized single-pool strategies using observed conditional outcomes. |
| [src/agent_dispatch/streaming.py](src/agent_dispatch/streaming.py) | Opt-in Chat Completions streaming. Only final, complete text can become an artifact. |
| [src/agent_dispatch/study.py](src/agent_dispatch/study.py) | Prospective registration for trial/v1. No execution, credentials or uploads. |
| [src/agent_dispatch/study_store.py](src/agent_dispatch/study_store.py) | A private, bounded append-only SQLite journal, separate from the dispatch queue. |
| [src/agent_dispatch/task_grade.py](src/agent_dispatch/task_grade.py) | Offline triage. Untrusted text can only restrict an operator-approved task. |
| [src/agent_dispatch/token_usage.py](src/agent_dispatch/token_usage.py) | Validate provider counters once, without deriving missing totals or adding subsets. |
| [src/agent_dispatch/tokens.py](src/agent_dispatch/tokens.py) | On-demand, read-only executor usage. One queue snapshot, one row per claim. |
| [src/agent_dispatch/trials.py](src/agent_dispatch/trials.py) | Read-only, contract-pinned A/B/C trial accounting. No executor or scheduler calls. |
| [src/agent_dispatch/update_cache.py](src/agent_dispatch/update_cache.py) | One private subscription per operator. Never infer a trust root from a workspace. |
| [src/agent_dispatch/updates.py](src/agent_dispatch/updates.py) | One opt-in stable feed for data, independent of dispatch, credentials and feedback. |
| [src/agent_dispatch/verification.py](src/agent_dispatch/verification.py) | Complete a user-initiated local Mirage check without running any tasks. |
| [src/agent_dispatch/vision.py](src/agent_dispatch/vision.py) | Single-image, review-only vision relay. Only the operator can select a local file. |
| [src/agent_dispatch/waiting.py](src/agent_dispatch/waiting.py) | Wait for journal changes, without reserving resources or starting workers. |
| [src/agent_dispatch/window_commands.py](src/agent_dispatch/window_commands.py) | Operator-only window configuration. Only an explicit refresh contacts a provider. |
| [src/agent_dispatch/windows.py](src/agent_dispatch/windows.py) | Per-pool observations, independent of the local budget for execution attempts. |
| [src/agent_dispatch/worker.py](src/agent_dispatch/worker.py) | Bind an operator-selected route to a single trusted executor. |
| [src/agent_dispatch/workflow.py](src/agent_dispatch/workflow.py) | Execute a fixed engineering DAG. Accepted bytes only flow to local transformations. |
| [src/agent_dispatch/workflow_bridge.py](src/agent_dispatch/workflow_bridge.py) | Expose a single reviewed workflow. No arbitrary submissions, supplies or paths. |
| [src/agent_dispatch/workflow_plan.py](src/agent_dispatch/workflow_plan.py) | Closed, read-only workflow manifests and immutable, per-node delegation decisions. |
| [modules/feedback-lab/src/feedback_lab/__init__.py](modules/feedback-lab/src/feedback_lab/__init__.py) | Offline, transport-free feedback and research interfaces. |
| [modules/feedback-lab/src/feedback_lab/__main__.py](modules/feedback-lab/src/feedback_lab/__main__.py) | One strict JSON request on stdin, one verdict on stdout. No file or network access. |
| [modules/feedback-lab/src/feedback_lab/consent.py](modules/feedback-lab/src/feedback_lab/consent.py) | Private, scoped permission and bounded local staging. No transport or event log. |
| [modules/feedback-lab/src/feedback_lab/contribution.py](modules/feedback-lab/src/feedback_lab/contribution.py) | One local, explicitly enrolled question. No plugins loaded from data, no sender. |
| [modules/feedback-lab/src/feedback_lab/inbox.py](modules/feedback-lab/src/feedback_lab/inbox.py) | One offline inbox per public question and period. No account or consent database. |
| [modules/feedback-lab/src/feedback_lab/review.py](modules/feedback-lab/src/feedback_lab/review.py) | Evaluate local paired evidence. No network, storage, signing or publication. |

### 设计文档

| 文档 | 标题 |
| --- | --- |
| [docs/01-design.md](docs/01-design.md) | 产品与架构边界 |
| [docs/02-acceptance.md](docs/02-acceptance.md) | 验收场景与试点评估 |
| [docs/03-operations.md](docs/03-operations.md) | 提交、执行和回收 |
| [docs/04-mcp.md](docs/04-mcp.md) | MCP 标准输入输出接入 |
| [docs/05-sessions.md](docs/05-sessions.md) | CLI 会话隔离和偏好迁移 |
| [docs/06-routing.md](docs/06-routing.md) | 在指定额度池内派工 |
| [docs/07-providers.md](docs/07-providers.md) | 供应商接入与模型资料 |
| [docs/08-upstream.md](docs/08-upstream.md) | 上游调查与采纳建议 |
| [docs/09-packs.md](docs/09-packs.md) | 分发包、版本兼容与本地反馈 |
| [docs/10-stable.md](docs/10-stable.md) | 单一稳定通道与 Mirage 接入 |
| [docs/11-supervision.md](docs/11-supervision.md) | 派工监督、独立验收与回收 |
| [docs/12-background.md](docs/12-background.md) | 宿主离开后继续完成一次派工 |
| [docs/13-vision.md](docs/13-vision.md) | 让视觉模型回答原图上的具体问题 |
| [docs/14-patch-check.md](docs/14-patch-check.md) | 在临时副本检查候选补丁 |
| [docs/15-trials.md](docs/15-trials.md) | 按每份合格交付比较三种工作方式 |
| [docs/16-probe.md](docs/16-probe.md) | 在登记库里单独核验一条文本 API 路线 |
| [docs/17-free.md](docs/17-free.md) | 只考虑免费档时如何核对目录 |
| [docs/18-agent.md](docs/18-agent.md) | Agent Dispatch 0.10.0rc10 使用指南 |
| [docs/19-stress.md](docs/19-stress.md) | 工程压力测试与复跑 |
| [docs/20-design-audit.md](docs/20-design-audit.md) | 从最初立项到 0.1.0 的技术核对 |
| [docs/21-roadmap.md](docs/21-roadmap.md) | 0.1.1 的立项复核与下一步 |
| [docs/22-batch.md](docs/22-batch.md) | 批量派工与断线恢复 |
| [docs/23-delegation.md](docs/23-delegation.md) | 什么时候值得委派 |
| [docs/24-remedies.md](docs/24-remedies.md) | 根据工单故障短暂停用绑定，离线复验修订稿 |
| [docs/25-study.md](docs/25-study.md) | 连续工程试点 |
| [docs/26-batch-stress.md](docs/26-batch-stress.md) | 两个宿主争用同一额度池 |
| [docs/27-feedback-lab.md](docs/27-feedback-lab.md) | 可独立移植的反馈与研究模块 |
| [docs/28-pool-scheduling.md](docs/28-pool-scheduling.md) | 多池并行、等待与恢复 |
| [docs/29-mixed-stress.md](docs/29-mixed-stress.md) | 双宿主、双池混合负载 |
| [docs/30-batch-results.md](docs/30-batch-results.md) | 按需回收一批验收结果 |
| [docs/31-model-profiles.md](docs/31-model-profiles.md) | 用本机工单判断同池模型适合做什么 |
| [docs/32-shared-pools.md](docs/32-shared-pools.md) | 多个 Key 共用一个本地额度池 |
| [docs/33-engineering-checks.md](docs/33-engineering-checks.md) | 工程补丁的独立复验 |
| [docs/34-contract-tests.md](docs/34-contract-tests.md) | 在派工前验证验收规则 |
| [docs/35-pilot-diagnostics.md](docs/35-pilot-diagnostics.md) | 三组复盘与 JSON 断言编写试点 |
| [docs/36-cascade.md](docs/36-cascade.md) | 只返工和接管未通过的部分 |
| [docs/37-cascade-cost.md](docs/37-cascade-cost.md) | 比较同一工程交付的两种派工方式 |
| [docs/38-engineering-delivery.md](docs/38-engineering-delivery.md) | 离线派工质量审计工具的交付与复验 |
| [docs/39-cascade-mcp.md](docs/39-cascade-mcp.md) | 在 MCP 中只开放一份多模型接管计划 |
| [docs/40-cascade-stress.md](docs/40-cascade-stress.md) | 三个 CLI 宿主同时恢复同一份接管计划 |
| [docs/41-cascade-pilot.md](docs/41-cascade-pilot.md) | 0.6.0 工程试点与接管失败复盘 |
| [docs/42-tokens.md](docs/42-tokens.md) | 一行看懂派工用了多少 Token |
| [docs/43-task-grade.md](docs/43-task-grade.md) | 自动分级与只读 MCP |
| [docs/44-strategy.md](docs/44-strategy.md) | 组合派工怎么选 |
| [docs/45-forecast.md](docs/45-forecast.md) | 预估复盘与有限校准 |
| [docs/46-optimize-rehearsal.md](docs/46-optimize-rehearsal.md) | 自动派工回环演练 |
| [docs/47-optimize.md](docs/47-optimize.md) | 让宿主按任务选择是否委派 |
| [docs/48-optimization-pilot.md](docs/48-optimization-pilot.md) | 真实模型试点 计量回归用例 |
| [docs/49-managed-optimization.md](docs/49-managed-optimization.md) | 受管 Claude Code 单轮委派 |
| [docs/50-workflow.md](docs/50-workflow.md) | 按批准的工程步骤自动派工 |
| [docs/51-delivery.md](docs/51-delivery.md) | 工程任务三组交付核算 |
| [docs/52-engineering-pilot.md](docs/52-engineering-pilot.md) | 发行规则试点与现场复核 |
| [docs/53-release-candidate.md](docs/53-release-candidate.md) | 0.9.0rc1 发行前复验 |
| [docs/54-json-repair.md](docs/54-json-repair.md) | 在本机修复 JSON 格式，再按原规则验收 |
| [docs/55-savings.md](docs/55-savings.md) | 本周做了多少，哪些节省能核实 |
| [docs/56-economy.md](docs/56-economy.md) | 把主模型的复核成本算进派工决策 |
| [docs/57-supervisor.md](docs/57-supervisor.md) | 换个项目，让主 Agent 继续当总工 |
| [docs/58-mirage.md](docs/58-mirage.md) | Mirage Desktop 与独立 Agent Dispatch |
| [docs/README.md](docs/README.md) | 设计文档 |
| [docs/handoff-2026-12-15-optimization.md](docs/handoff-2026-12-15-optimization.md) | 优化设计交接稿 · 2026-12-15 |
| [docs/quick-reference.md](docs/quick-reference.md) | Agent Dispatch 0.10.0rc10 命令速查 |
<!-- AUTO-INDEX:END -->
