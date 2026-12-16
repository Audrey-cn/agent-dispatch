# 设计文档

| 文档 | 用途 |
| --- | --- |
| [ADR 0038](decisions/0038-release-0.6.4.md) | 0.6.4 补丁收版：macOS 内置 CLI 证书修复、版本统一、收版检查与滚动更新 |
| [ADR 0037](decisions/0037-macos-cli-certificates.md) | macOS 内置 CLI 证书信任路径：打包运行时 CA 回退与验证 |
| [ADR 0036](decisions/0036-release-0.6.3.md) | 0.6.3 收版：版本统一、双语发布说明、收版检查与滚动更新边界 |
| [ADR 0035](decisions/0035-optimization-hardening.md) | 优化交接执行：网关认证头/CORS、桌面 IPC 边界、共享契约、队列只读连接与复杂度门禁 |
| [ADR 0034](decisions/0034-mirage-client-launch.md) | 客户端临时启动：环境变量注入临时密钥、不写配置、受信任可执行文件与清理边界 |
| [ADR 0033](decisions/0033-mirage-preflight.md) | 0.6.2 预发布：队列批准、资源池恢复、用量可见性和合成验证 |
| [ADR 0032](decisions/0032-dispatch-hub-and-connect.md) | 一底座双核心、全页 Agent 调度中心、独立资源池与一句提示词接入 |
| [ADR 0031](decisions/0031-dispatch-panel.md) | 调度面板与 Agent 主动核对本机权限 |
| [ADR 0030](decisions/0030-native-catalog-sync.md) | 客户端显示名称、别名、自动同步与原生验收 |
| [ADR 0029](decisions/0029-client-catalog.md) | 共享槽位、默认模型、旧授权迁移和原生目录验证 |
| [ADR 0028](decisions/0028-gateway-takeover.md) | 本机 API 网关、接管的适用范围和新增客户端验收条件 |
| [ADR 0027](decisions/0027-workspace-review.md) | 工作区的多视角评审、功能边界、备份恢复与后续验证 |
| [ADR 0026](decisions/0026-client-portal.md) | 客户端兼容矩阵、统一顶栏、派工需求面板与桌面边界 |
| [ADR 0025](decisions/0025-client-takeover.md) | 客户端接管、CC Switch 研究、验证口径和恢复边界 |
| [ADR 0024](decisions/0024-dispatch-execution.md) | 同类任务的路线表现、受管 Claude Code 与人工验收研究 |
| [ADR 0023](decisions/0023-mirage-mvp.md) | 工作台、并发派发、验收与中断语义 |
| [Mirage 桌面整合](58-mirage.md) · [ADR 0022](decisions/0022-mirage-desktop.md) | 任务调度、统一用量统计、独立无头包与隔离复验 |
| [让主 Agent 当总工](57-supervisor.md) · [ADR 0021](decisions/0021-supervisor.md) | 一次配置、跨项目复用、预告与回收 |
| [本机修复](54-json-repair.md) · [用量报告](55-savings.md) · [派工成本](56-economy.md) | 有限纠错、首过与最终交付、估算与实测 |
| [命令速查](quick-reference.md) · [使用指南](18-agent.md) | 从初始化到首单、试跑与模板管理 |
| [日常研究](27-feedback-lab.md) · [维护者离线收件](../modules/feedback-lab/INBOX.md) · [ADR 0020](decisions/0020-daily-feedback.md) | 首日进度、整周门槛、跨批去重和撤回 |
| [受管 CLI](49-managed-optimization.md) · [工作流](50-workflow.md) · [ADR 0019](decisions/0019-engineering-workflows.md) | 双回执、固定计划、多节点预算与恢复、限定 MCP |
| [交付复算](51-delivery.md) · [实测](52-engineering-pilot.md) · [发行验收](53-release-candidate.md) | 宿主和模型成本、未测项与候选包复验 |
| [自动委派](47-optimize.md) · [ADR 0018](decisions/0018-automatic-delegation.md) | 策略、授权、预览和执行 |
| [任务分级与 MCP](43-task-grade.md) · [组合比较](44-strategy.md) | 风险判定、独立检查、条件概率和同池候选 |
| [预估复盘](45-forecast.md) · [回环演练](46-optimize-rehearsal.md) · [真实小样本](48-optimization-pilot.md) | 估值、偏差、并发重入、留出检验 |
| [Token 汇报](42-tokens.md) · [ADR 0017](decisions/0017-token-accounting.md) | 任务库统计、宿主回执、覆盖度与总量判断 |
| [多模型接管](36-cascade.md) · [ADR 0016](decisions/0016-cascade.md) | 按独立部分验收、只返工失败项、多阶段审批与额度 |
| [总成本与配对比较](37-cascade-cost.md) | 主模型、返工、接管、失败开销与缺测 |
| [独立审计应用](38-engineering-delivery.md) · [真实试点](41-cascade-pilot.md) | 从四个数据模块组装软件、核对原计划与失败案例 |
| [固定计划 MCP](39-cascade-mcp.md) | 按授权接管和定量读取，不开放外部计划 |
| [三宿主实测](40-cascade-stress.md) | 同库并发、断开恢复、失败计量与总预算 |
| [模型画像与自动调序](31-model-profiles.md) · [ADR 0015](decisions/0015-verifiable-dispatch.md) | 自动首过、有限调序和委派质量下限 |
| [共池与换绑](32-shared-pools.md) | 本地重复映射检查、账户确认、凭据漂移和额度重查 |
| [工程补丁复验](33-engineering-checks.md) | 固定基线与参考，按字节或 Python 语法树独立核对 |
| [验收规则测试集](34-contract-tests.md) | 离线正反例与跨语言一致性样本 |
| [试点诊断与实测](35-pilot-diagnostics.md) | 按任务类型复算三组表现、回退和已知消耗 |
| [多池调度与恢复](28-pool-scheduling.md) · [ADR 0014](decisions/0014-mixed-pools.md) | 轮转、候补、临时受阻和原工单恢复 |
| [混合负载](29-mixed-stress.md) | 两进程、两个额度池、交替饱和与预算复核 |
| [按需批量回收](30-batch-results.md) | 固定计划、已验收正文、整项分页与字节限制 |
| [研究与反哺](27-feedback-lab.md) | 可选授权、本机报告、独立评估与签名前核对 |
| [Feedback Lab](../modules/feedback-lab/README.md) · [ADR 0013](decisions/0013-portable-research.md) | 模块提取、跨应用隔离与标准输入评审 |
| [批次派工](22-batch.md) | 计划核对、并发、依赖、逻辑读写资源、原单恢复和固定批次 MCP |
| [委派判断](23-delegation.md) | 估算协调、独立验收、失败接管和外部预算 |
| [故障补救](24-remedies.md) | 按证据暂停、撤销、离线复核 |
| [连续试点](25-study.md) | 主模型独做、宿主派工、程序派工的登记、暂停与复算 |
| [双宿主压力测试](26-batch-stress.md) | 同池争用、重连、首个服务位置与分段计时 |
| [ADR 0012](decisions/0012-batch-scheduling.md) | 队列 v5、计划摘要和本机授权边界 |
| [立项核对](20-design-audit.md) | 0.1.0 的 36 项技术承诺与五个反例 |
| [开发优先级与上游对照](21-roadmap.md) | 0.1.1 增量、剩余缺口和后续决策 |
| [工程压力测试](19-stress.md) | 同键提交、并发争抢、延后返工和断连核销 |
| [ADR 0011](decisions/0011-health-and-evidence.md) | 队列 v4、路线冷却、同池续期、身份与效果 |
| [安装与首次配置](18-agent.md) | 从纯本地到 API 和受管客户端，接入 MCP 和 Skill |
| [独立后台](12-background.md) | 认领确认、会话退出后回收与核销 |
| [视觉接力](13-vision.md) | 图片快照、区域证据和复核 |
| [隔离补丁验收](14-patch-check.md) | 授权文件、静态差异与受信提交行为对照 |
| [配对试点](15-trials.md) | 三组任务登记、成本分账和质量停止条件 |
| [路线探测](16-probe.md) | 单题与双并发探测、预算和排除规则 |
| [免费档](17-free.md) | 免费价格证据与不可用边界 |
| [ADR 0010](decisions/0010-dispatch-agent.md) | 项目授权、独立工作进程和验收信任边界 |
| [派工监督、独立验收与回收](11-supervision.md) | 多窗口、流式监督、工具回执、可复用检查和批量等待 |
| [ADR 0009](decisions/0009-supervised-execution.md) | 队列 v3、授权边界、分阶段证据与有限返工 |
| [产品边界与架构](01-design.md) | 区分设计目标与当前实现，记录受控学习和备份约束 |
| [验收与评估](02-acceptance.md) | 复现历史反例，设计后续配对试点 |
| [ADR 0001](decisions/0001-local-core.md) | 初始技术选择、代价与替代方案 |
| [项目交接](../PROJECT_PANORAMA.md) | 进度、参考来源和下一步 |
| [操作手册](03-operations.md) | 绑定、提交、复核、取消和核销 |
| [MCP](04-mcp.md) | 宿主启动方式、工具契约和权限边界 |
| [ADR 0002](decisions/0002-durable-dispatch.md) | 持久化、授权、额度池及失败恢复 |
| [会话配置与验证](05-sessions.md) | CLI 预设、偏好迁移和真实客户端对照 |
| [ADR 0003](decisions/0003-session-isolation.md) | 会话存储、用户偏好、权限与进程边界 |
| [ADR 0004](decisions/0004-context-choice.md) | 按绑定选择空状态或继承，按任务传递会话 |
| [同池派工指南](06-routing.md) | 登记、预检、预算、排序、配对报告和策略备份 |
| [ADR 0005](decisions/0005-selection-budget.md) | 同池选择、认领时预算检查与有界排序 |
| [供应商与模板](07-providers.md) | 多模型配置、模型目录、参考资料、账户余额和订阅窗口 |
| [上游调查](08-upstream.md) | 九个相关项目的重合点、设计差异、许可和采纳测试 |
| [ADR 0006](decisions/0006-provider-evidence.md) | 供应商声明、公开信息、账户观测和派工预算的边界 |
| [分发包与本地反馈](09-packs.md) | 格式、版本兼容、差异及导入、模板限制与研究选择 |
| [ADR 0007](decisions/0007-distribution-packs.md) | 公开分发、个人策略与研究预览的边界 |
| [稳定通道与 Mirage 接入](10-stable.md) | 一次订阅、兼容内容自动更新、影响确认与统计版本区别 |
| [ADR 0008](decisions/0008-stable-channel.md) | 单一签名来源、按更新影响确认及独立事务缓存 |
