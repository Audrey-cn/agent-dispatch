# 项目全景与对话交接

## 2026-12-16 · 优化交接执行（P0/P1/P2）

当前收版候选为 Mirage 0.6.4 / Dispatch 0.10.0rc10，见 [ADR 0038](docs/decisions/0038-release-0.6.4.md) 与 [ADR 0037](docs/decisions/0037-macos-cli-certificates.md)。按 [优化交接稿](docs/handoff-2026-12-15-optimization.md) 落地安全、结构、契约与工程卫生改进，决策与验收边界见 [ADR 0035](docs/decisions/0035-optimization-hardening.md)。历史版本记录已移至 [CHANGELOG.md](CHANGELOG.md)。

- P0：网关 `Origin: null` 仅接受 `x-mirage-admin-token` 且不再接受查询串令牌；桌面 IPC 统一发送方校验、prefs 白名单、导航/重定向守卫；调度池同步失败写入系统错误日志并在界面提示重试。
- P1：共享同步契约与限额 JSON（`schemas/` 与 core 镜像，契约测试防止漂移）；队列公开只读/读写连接与 `schema_features(db)`，SQL 报告逻辑集中于 `queue_views.py`；7 个 F 级函数降至 ≤20，新增 `radon` E/F 基线门禁；拆分桌面 `main.ts`、核心 `server.ts`、UI `App.tsx`/`LiveInspector.tsx`/`CapabilitiesDeck.tsx`。
- P1/P2：生产代码移除运行时可被 `-O` 删除的 `assert`，修复 B904；扩展 ruff 规则（`B/SIM/PTH/BLE/S`）；Mirage 引入 ESLint；根包移除误导版本号；全景页历史迁入 `CHANGELOG.md`，`INDEX.md` 增加可校验自动索引；离线演练汇总脚本 `integrations/run_all.py`。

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
