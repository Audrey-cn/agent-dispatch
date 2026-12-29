# Dispatch 工程全景

## 产品边界

应用只处理客户端发来的网关请求。客户端管理登录和对话，用户指定主模型及可用的辅助与备援规则。网关不创建独立任务、学习模型优先级或要求用户验收工单。新增请求必须有可追溯的触发条件，未知的用量与外部效果必须保留为未知。

## 工作台外观与信号流

- `packages/ui/src/tokens.css` 合并双套 `:root` 变量为单一真源，统一明暗双态与五组强调色（海蓝、松石青、暖琥珀、静谧紫、极简黑白），跨主窗口与托盘实时同步。
- 顶栏默认以实时网关遥测胶囊替代 605 KB 插画横幅（展示监听端口、接入/槽位数及近 10 分钟成功请求的净解码 `tok/s` 或 P50 首包延迟，点击直达请求与用量），并在「设置 → 通用」保留经典插画横幅切换项。
- `EffectiveSignalFlow` 在槽位详情中以四节点拓扑展示「入站槽位 → 主路执行 → 识图与联网 → 备援接力」，用实线顺向流光表达激活主干、慢速步进虚线表达热备待命；窄容器（`< 380px`）自动收敛为双列卡片避免横向溢出，窗口失焦、隐藏或开启 `prefers-reduced-motion` 时自动暂停动画以保持后台零额外 GPU 消耗。验证见 `effective-signal-flow.test.ts`、`workbench.test.ts` 与 `scripts/smoke-desktop.cjs`。

## 用量、接管与模型编排

- 内置单价按调用时间估算，DeepSeek V4 使用北京时间分档。参考金额独立累计，只有用户保存的单价参与预算。生成速度从首个输出开始计时，缺失时用首字节时间，低于 150 毫秒时隐藏。短请求的 403 上下文超限只记录分类，错误消息保留状态码。
- Claude Code 的四个档位可独立选择目录中的模型，空项跟随默认模型。接管预览、目录刷新和恢复使用同一份绑定记录。CC Switch 导入时复制本机密钥，链接保留占位符。
- macOS 客户端状态与重启分别使用 `GET /admin/client-runtime` 和 `POST /admin/client-restart`。沙盒模拟执行，网关忙时拒绝重启。上下文和输出上限支持 128k、90k、1m 等写法。
- 用 `npm run typecheck`、`npm run lint` 和 Vitest 复核。参考金额与预算隔离见 `builtin-pricing.test.ts`，短请求见 `tier-a-regressions.test.ts`，档位与恢复见 `agent-manager.test.ts`，重启见 `local-recovery.test.ts`，界面指标与输入见 `inspector-metrics.test.ts` 和 `orchestration-context.test.ts`。

## 请求路径

客户端 → 本机认证 → 入站格式转换 → 槽位与明确规则 → 请求修复与可选辅助 → 上游 → 流式或完整响应 → 请求与用量。

适配层区分普通内容与工具响应媒体。视觉代读只在明确配置下工作。前端与托盘共用网关状态。客户端配置由受限的桌面 IPC 和设备快照管理。应用版本、上游模型名称、用户指定的槽位 ID 和内部密钥身份分别演进。

## 故障恢复与工具交付（1.0.6）

- `upstream-wait.ts` 按目标、思考档位及实际可用的函数工具计算等待时间。标准模型 high、xhigh、max 档工具任务默认首包 60 秒、流空闲 120 秒。严格模型、手动设置、计数、探针和单次请求路径保留各自限制。原请求跨过基础阈值时记录 `wait_extended`，不会再发一次请求。
- `shared.ts` 在每次发出 POST 前重置传输状态。HTTP 408、500、502、504 和未收到响应的断线无法证明上游拒绝。此时或已接收成功响应后发生错误，`topology.ts` 阻止重放，保留已知用量，不根据错误文本压缩重试或切换目标。
- `sse-parser.ts` 限制单条原始 SSE 物理行至 16 Mi 个 UTF-16 代码单元，超限清空原始缓冲并终止本次响应。四协议通过 `shared.ts` 统一返回 HTTP 502，释放读取器；已提交的请求仍遵循禁止自动重放的恢复边界。
- 主模型明确拒绝且能修复请求时，优先在原目标处理。例如确认上下文超限后可压缩历史再尝试一次。明确的 429、503 仍可按授权启用备援。槽位备援和全局备援在发出前重新核对配置，每个备援目标只提交一次，不在其内部轮换密钥或重试。
- `guarded.ts` 对当前响应执行本地检查，缺少工具参数不会触发第二次生成。`response-guard.ts` 只修正唯一对应的必填字段拼写，保留值及工具 ID。`run_command` 只允许修正说明字段 `toolSummary`。工具分片须等到协议确认完整后再交付。中断时不下发未完成的工具。同一响应内已交付的调用 ID 再次出现时拦截，其他有效工具可继续交付。历史 `tool_arguments_retry` 仍按旧记录解释。
- 反重力桥接在能识别同一任务时，按命令、工作目录和执行参数核对有副作用的操作。同一回复重复的操作，或中断后重复下发的操作会被拦截。预算表按 `unpricedFailures` 记录结果不明且无价格的失败请求，`toolRepaired` 按请求统计本地参数修复。
- 复核时用本地夹具统计收到完整请求体的次数、各目标和工具 ID，分别覆盖明确拒绝、请求提交后断线、终止帧缺失、重复工具帧及缺参。相关测试见 [代码索引](INDEX.md) 和 [响应策略](docs/10-RESPONSE-POLICY.md)。

## 主供应商切换（1.0.5）

- 「模型编排」与托盘共用 [PrimaryProvider](packages/ui/src/components/PrimaryProvider.tsx)。没有可切换项时显示当前供应商和型号。有其他选择时，菜单显示候选供应商及对应型号。单模型更换型号仍在「编辑 → 目标模型」完成。
- 可选范围包括槽位已绑定的供应商和默认型号匹配当前型号的供应商，均需已启用。同一供应商绑定多个目标时，按配置顺序取第一个。切换已有备援会把它移到首位，其他目标相对顺序保持不变。切换到未绑定的同型号供应商时替换首项，原主模型不会自动成为备援。
- 新界面调用 `POST /admin/routes/primary` 时，除原有目标列表 `previous` 外，还传入选定的型号 `expectedModel`。如果打开菜单后目标列表或实际型号已变，接口返回 409，保留当前配置。旧客户端仍可使用原有请求格式。
- 用隔离配置核对主窗口和托盘。一个供应商入库多个型号时，若当前槽位没有其他候选，两处均显示静态文字。再添加同型号供应商和备援，检查可选项、型号及切换后的顺序，确认无关供应商和已停用项无法选取。

## 首次配置与网关体检（1.0.4）

- 添加供应商、粘贴导入与模型选择共用套餐模板。新建槽位按已入库的模型参数和内置建议填入上下文、输出上限与思考选项。手动配置保留，识图验证独立。详见[默认值来源与验收](docs/model-presets.md)。
- 供应商和单模型共用本地图标。客户端按品牌相邻排列，各自维护接管状态和恢复快照。
- 网关体检首次确认后执行小额真实推理。相同主供应商与主模型在一轮内去重。关闭弹窗保留执行状态和结果，重启只恢复时间、耗时和计数，重新体检由用户触发。
- 自动模式下，两轮测速必须指向同一路径才建议切换。比较速度时，较慢路径须同时慢至少 200 毫秒并达到较快路径耗时的 1.6 倍。指定路径只在有持续不可达证据时建议改用另一条路径。鉴权和限流错误单独处理。

## 桌面更新修复（1.0.4）

- 版本检查先读取本仓库 GitHub 稳定版跳转。已是最新版时不访问匿名 REST API。发现新版时，API 补充双语说明、大小和摘要。若 API 限流且已确认版本，改用对应版本的 SHA-256 清单。两个来源版本不一致、证书异常、安装包或校验记录有歧义时停止。
- 启动、聚焦、定时检查共用 30 分钟间隔。手动检查不受这个间隔限制，仍遵守来源各自的退避时间。五分钟内下载同一版可复用 API 元数据，仍复核当前标签、校验清单和实际字节。切换标签、同版本换包或进程重启后不能转移旧授权。
- 用户同意安装和网关空闲是两项独立条件。安装助手先回执再退出旧进程。macOS 新包在本地界面加载及主窗口完成首次更新状态读取后才写入就绪回执。交接期间健康检查返回 HTTP 503 和 Retry-After，暂不接收新推理请求。Windows 安装依赖 NSIS，失败后仅在原可执行文件仍可用时尝试重启。
- 用 `npm test` 覆盖 HTTP 403 和 429、冷却、断点续传、损坏缓存、取消等待和替换失败。在 macOS 打包后，依次运行 `node scripts/smoke-installed.mjs <应用内可执行文件> --update-trial` 和 `node scripts/smoke-installed.mjs <应用内可执行文件> --update-missing-ui`。两者使用临时副本、隔离配置和模拟上游。后者预期有启动失败日志，必须无就绪回执、无客户端配置写入、无模型请求。

## 1.0.3 的收版验证

- 四个扩展分区独立保存。辅助分流逐项开启，草稿只在本分区提交。桌面测试核对另一分区保存前后的配置文件、管理接口和模拟请求次数。
- 新安装默认关闭图片生成分流。旧版已保存的选择保留。生图转发与 MCP 生图工具都记录实际调用和已知用量。关闭时体检显示正常，缺少可用目标才提示配置。
- 全局备援在实际调用前重新核对当前授权。主模型等待期间撤销的目标不会继续收到请求。
- 从首个公开的 1.0 桌面版开始，版本说明跳过只在本地安装过的版本。打包检查验证四个系统与架构组合、八个安装包和校验清单。

## 1.0.2 的调用边界

- 使用 [Monid](https://docs.monid.ai) 时，在网关进程设置 `MONID_API_KEY` 后启动，在「能力 → 联网搜索」选择并保存 Monid（EveryInfra）。仅发送当前查询和结果数上限。搜索和测试均独立于 Dispatch 模型预算（one API key, pay per call）。EveryInfra `/web/search` 的目录类型为 `PER_RESULT`，按 `limit` 每 10 条向上取整分组，未填充的整组不计入。提交和轮询共用 8 秒。取消或超时只停止本地等待，已受理的任务仍可能继续并计入用量。离线验证用 `npm test -- packages/core/test/monid-search.test.ts`。
- [Keenable](https://docs.keenable.ai) 无需 Key，在「能力 → 联网搜索」选择并保存后生效，按 IP 限流。仅发送当前查询和结果数上限，Keenable 会记录查询。可在网关进程设置 `KEENABLE_API_KEY` 改用账号自己的额度（每月 10 万次免费）。失败时不改用其他服务。
- [SearchApi](https://www.searchapi.io/docs/google) 返回 Google 搜索结果。在「能力 → 联网搜索」选择并保存后生效，Key 可在该处填写，或在网关进程设置 `SEARCHAPI_API_KEY`（已保存的 Key 优先）。仅发送当前查询，结果数上限在本地截取，单次请求最多一页。SearchApi 会记录查询并保存响应。结果里的 `google.com/goto` 跳转链接保持原样，标题后附来源站点。失败时不改用其他服务。
- 搜索默认跟随正在处理请求的模型。仅明确指定的搜索服务可独立接收请求。保留原生搜索工具时固定模型。跨协议转换必须保留域名、访问及调用限制。常驻工具声明不能授权独立搜索。工具回执、禁用工具与历史链接不会触发网页读取。
- 单模型原生识图可用时，代读目标待命。收到明确不支持图像的 400 或 422 且尚未输出时，可向唯一指定的代读目标发出请求，再由原主模型接收文字。已知无法识图时省略首个图片请求。测试、计数、普通附件错误及结果不明的请求不进入这条恢复路径。
- 配置跳转根据结构化审计事件选择目标。全局规则与每个槽位的例外分开保存。日志保留首个拒绝和后续调用结果。
- `POST /admin/upstreams/network-mode` 按供应商 ID 和版本核对目标，保留其他设置与 Key 告警。成功后更新原行，无需重新体检。
- 验证见 `search-policy.test.ts`、`capability-sidecars.test.ts`、`vision-rejection.test.ts`、`protocol-completion.test.ts`、`network-mode.test.ts`、`network-probe.test.ts` 和桌面冒烟测试。

## 1.0.1 的约束

- 旧插件处置由 `gateway-migration.ts`、`legacy-integrations.ts` 和 `legacy-guide.ts` 完成。核实文件归属后才归档，处理结果写入本地回执。已有 1.0 用户补查归档，不重新导入或覆盖新配置。
- 全局代读与故障备援存在 `routes.fallbacks`。只为单模型动态解析，覆盖设置和退出继承分别生效，解析结果不回写槽位。图片代读只选当前凭据实测通过的模型。
- 一次全局备援要求收到上游明确拒绝，并且从未向客户端输出。日志保留原模型和状态、备援结果与各自用量。原有槽位显式备援链继续沿用独立规则。测试、计数和编排组不启用全局故障备援。
- 供应商定向删除按版本核对凭据与引用。变更显示名不改槽位 ID。主模型变更时保留手工别名。
- 回归测试见 `upgrade.test.ts`、`vision-probe.test.ts`、`usage-budget.test.ts`、`gateway.test.ts` 和 `scripts/smoke-desktop.cjs`。

## 工程交接

- 使用 npm workspaces。入口和模块见 [INDEX](INDEX.md)。
- 新版本采用独立应用标识和数据目录。升级阶段只读取旧版格式和匹配的恢复信息。详见[迁移说明](docs/upgrade.md)。
- 发布流水线在四种原生构建目标上验证。仅推送匹配标签才能进入发布任务。本地构建不会发布。
- 常规验证见 [AGENTS](AGENTS.md)。外部调用另行验证，避免把本地模拟结果写成真实供应商表现。

## Windows 安装与更新修复（1.0.7）

- 1.0.7 曾对 electron-builder 26.0.12 的 NSIS 模板回移植上游 [#9769](https://github.com/electron-userland/electron-builder/pull/9769) 的有界路径复制。当前固定 26.18.1 已包含该修复，Windows 打包前只读核对有界复制与内存释放，若模板变化则构建失败。
- Windows 自动更新等待旧进程退出，备份安装目录和对应注册表记录，使用静默安装；新版完成网关和界面初始化后才提交。安装失败或启动未确认时恢复旧应用。用户配置目录独立保留。
- Windows 发布流水线在一次性运行器上验证实际安装器的首次静默安装、覆盖安装以及安装后模拟回环；故障回滚通过独立 Windows 进程夹具验证。

## 首包等待分层与慢中转自愈（1.0.8）

- 标准模型在有可用工具时按思考档位分层延长自动首包等待：`low` 30s、`medium`/`high` 60s、`xhigh`/`max` 90s；手动 `ttfbTimeoutMs` 优先。
- 「扩展能力 → 思考与断流守护」新增各供应商首包等待模板（自动 / 30s / 90s / 150s）与 5–600 秒自定义输入。
- 24 小时内同一供应商累计 ≥ 3 次 `Upstream first-chunk timeout` 且未放宽至 90s 时，顶部主动提醒并支持一键写入 90s 或跳转定位；单条 504 详情同步直达守护配置。

## 非标上下文兼容、隐性上限诊断与断流续期（1.0.9）

- 标准模型带工具请求的流中断流上限自动延展：`medium`/`high` 120s、`xhigh`/`max` 180s；未手动覆盖断流上限时自动至少对齐已放宽的 `ttfbTimeoutMs`，防止慢中转半途截断。
- `summarizeGenAIRequest` 与 `error-logs.jsonl` 记录 `turnCount` 与 `estimatedInputTokens`（跳过 base64 图片数据），Inspector 精准区分大上下文空体 403 拦截与鉴权失败，并提供 24 小时内连续拦截提醒及一键收紧槽位上限。
- 单模型与编排组编辑器均开放 `maxOutputTokens` 编辑，新增 64K / 90K / 128K / 200K 快捷预设与一键同步最大输出，兼容非标上下文窗口并满足 `maxTokens >= 2 × maxOutputTokens` 约束。

## 工具与响应 Schema 全协议加固（1.0.10）

- `openai.ts` 仅透传标准 `{ name, description, parameters }`，剥离 Gemini 私有声明字段；`openai.ts`、`openai-responses.ts`、`anthropic.ts` 统一使用 `resolveToolParametersSchema` 并对 `responseSchema` 做顶层对象兜底。
- `schema.ts`、`inbound.ts` 与 `google-native.ts` 全面防护数组逃逸、双字段冲突、`type: ["string", "null"]`、`TYPE_UNSPECIFIED`、空 `enum`、非法 `anyOf/oneOf/allOf`、非对象 `additionalProperties/items` 及重复/悬空 `required`。

## 依赖安全维护

- Electron 43.10.1 已修复本次审计报告的 Electron 高危项，并保留 macOS 12 支持。Electron 44 及以上要求 macOS 13；Electron 38 及以上要求 macOS 12。源码构建使用 Node 22.13+（22.x）或 24+。在 Electron 43 结束官方支持前需复查受支持版本。[Electron 破坏性变更](https://github.com/electron/electron/blob/v43.10.1/docs/breaking-changes.md) · [支持周期](https://github.com/electron/electron/blob/v43.10.1/docs/tutorial/electron-timelines.md)
- electron-builder 26.18.1 与 Vitest 4.1.12 更新构建、测试依赖。构建链的 tar 固定到修复后的 8.1.10，app-builder-lib 的 7.7.x semver 约束定向更新为 7.8.6。上游接受这些修复版本后移除 overrides。
- 本次 npm 审计仍有 glob / minimatch 引起的中危打包链条记录。旧版 glob 与新主版本的 API 存在差异，构建依赖需随上游兼容升级；源码构建只使用项目内受控的文件模式与归档。应用发行包内的 Electron 版本与开发依赖固定为同一版本。
- 新版 Electron 按需安装运行时，CI 从桌面 workspace 安装并定位运行时和 Linux sandbox；冒烟测试从同一 workspace 定位二进制。手动运行发布工作流的分支版本只生成测试安装包和校验清单，实际 GitHub Release 仍由匹配的标签推送触发。
