# Agent Dispatch 0.10.0rc10 使用指南

你在主模型里说清目标、能外发的材料和验收条件。派工 Agent 在本机维护队列和额度，按已经授权的任务类型选择执行方。外部返回值默认只作为候选，独立检查通过后才交付。

第一次派工，先看[主 Agent 如何预告和回收](57-supervisor.md)。用 `ask --preview` 查看候选，`--submit-only` 固定路线，向用户说明这次派给谁、用哪个池、预计多久。启动后用原单跟踪，遇到拒收先用 `remedy guide` 查原因。

需要 [受管 Claude Code 单轮计量](49-managed-optimization.md)或[可恢复的工程工作流](50-workflow.md)时，宿主显式给出可外发正文和完整验收条件。可为不同节点声明额外协调和复核成本，用 [delivery](51-delivery.md) 汇总独做、宿主指定和自动委派三组实际用量。候选包复验见[检查指南](53-release-candidate.md)。

想自动决定是否派工，先看[自动委派](47-optimize.md)。用 `ask --optimize FILE --preview` 核对任务风险、验收方式、同池候选和预计总用量。缺少独立验收、可比样本或预期收益时，返回 `retain_main`。只读 API 可使用[专用 MCP](43-task-grade.md)。用 [forecast](45-forecast.md) 查询预估与实际偏差。

多个任务先看[批次指南](22-batch.md)。[多池轮转](28-pool-scheduling.md)允许其他池在某个池临时忙碌时继续工作，产物可[按节点和字节上限回收](30-batch-results.md)。用[委派判断](23-delegation.md)估计独做和派工开销。[故障处理](24-remedies.md)与[连续试点](25-study.md)均由操作者显式启动。旧项目先停用旧进程、核实执行并备份私有数据库，首次打开升级至 v5。

已有项目可以先[查看同类任务表现](31-model-profiles.md)和[核对重复凭据](32-shared-pools.md)。验收前用[正反例](34-contract-tests.md)测试规则，已知目标的补丁可[固定 Git 参考](33-engineering-checks.md)。评估收益时用[三组诊断](35-pilot-diagnostics.md)核对失败成本和缺测项。

可拆成若干独立部分且都有精确验收条件时，使用 [cascade](36-cascade.md) 预先指定第一次执行、局部返工和主模型接管。用 [cascade-compare](37-cascade-cost.md) 比较两份计划，或给宿主[只开放一份接管计划](39-cascade-mcp.md)。完整的离线练习见[三宿主演练](40-cascade-stress.md)。

日常看消耗用 [tokens](42-tokens.md)，`tokens --today` 查看本机今天，`tokens --days 7 --by-model` 查看近七天并分列额度池和请求型号。任务回执中的 `token_summary` 适合直接向用户汇报。

[savings](55-savings.md) 默认列出近七天的首过、修复、返工、接管和用量。用 `savings --manifest FILE` 提供同题对照，证据完整时才计算节省比例。自动派工前可[设置最低预期节省比例](56-economy.md)，并核对预留的复核成本。

## 一次安装，一次配置

从源代码安装时在仓库根目录执行。需要 Python 3.11 或以上。Windows 可直接用 `uv run --no-sync agent-dispatch` 替换下文的 `"$D"`；原生 Windows 支持本地工具、管道、直连 API、后台回收和受限工作区文件与视觉读图快照（`--workspace` / `vision`），POSIX 专属资料继承与受管 CLI 进程控制请使用 WSL。

```bash
uv sync --locked --extra mcp
D=.venv/bin/agent-dispatch
"$D" init
"$D" status
printf '{"b":2,"a":1}' | "$D" ask --type json --key demo-1
```

使用安装包时可在自己的目录里执行以下命令。首次解析 MCP 的可选依赖可能需要联网。不接 MCP 时去掉 `[mcp]`，核心 CLI 无第三方运行时依赖。

```bash
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python './agent_dispatch-0.10.0rc10-py3-none-any.whl[mcp]'
D=.venv/bin/agent-dispatch
"$D" init
```

已在 Mirage 管理无头派工时，先用 `"$D" access-status` 查看权限。该命令不依赖项目。已有项目只需在升级后把宿主指向新版本，保留原有的 `--project` 参数与工作目录，重启旧的 MCP 或后台服务一次即可。[权限与范围](58-mirage.md)

首次交互式 `init` 或 `status` 会展示[研究选择](27-feedback-lab.md)。直接回车关闭，稍后可运行 `research consent` 重新选择。选择只保存在操作者的私有配置目录，按项目与任务库分别生效。`research status` 查授权，`research progress` 查本机样本进度，`research disable` 撤回并清除待导出报告。无头调用不会代为同意。是否参加研究与是否授权模型执行分开选择。

`research metrics` 无需授权即可查看六项指标的定义，不读取工单。已授权且上个完整周期样本达标时，可用 `research preview --metric format-recovered` 查看首次经本地 JSON 修复通过的比例分档。每期只可选择一个指标手动导出，不自动上传。

首次运行可先只用本地工具。用 `"$D" demo --scenario recover` 看一次拒收和恢复，演示不调用模型，也不生成日常研究样本。上面的 JSON 示例会创建实际工单。重复执行普通 `init` 返回 `already_initialized`，保留现有项目。

`init` 默认将项目配置写入当前目录下的私有 `.agent-dispatch`。重复初始化会拒绝覆盖。每条命令前可加全局参数 `--project DIR` 指向同一配置目录，例如 `"$D" --project profiles/team status`。数据库默认在其中的 `jobs.sqlite3`，包含明文输入、候选和图像。使用同一池的多个调用方须共用同一台机器的同一任务库，可以统一在子命令前传 `--db ABSOLUTE_PATH`。不要把运行中的数据库放入同步盘。

| 内置类型 | 交付内容 |
| --- | --- |
| `count` | 非空白行数 |
| `sha256` | 所提交 UTF-8 文本的 SHA-256，末尾换行参与计算 |
| `unique-lines` | 保留首次出现顺序的各行，以 LF 连接 |
| `json` | 紧凑、有序的 JSON，拒绝重复键、非有限值和有损小数转换 |

默认示例应看到 `state=accepted`、`next_action=deliver`，正文为 `{"a":1,"b":2}`。外部通道不可用时上述四种工作仍可完成。

## 加入模型或 Agent

`"$D" init --add --wizard` 可选 API、受管 Codex 或 Claude Code。首次初始化也可直接用 `init --wizard`。在终端里填错型号、池名或次数时可以单独重填，向导提示发往标准错误，标准输出保留 JSON。

1. 选来源。新项目直接回车选 `local`，仅启用本地工具。已有项目追加时选 `local` 表示保留当前路线及外发授权。没有其他改动时返回 `saved=false`，原配置代不变。
2. 凭据只填环境变量**名**。由受信宿主注入变量值。缺少凭据也能先保存，之后设置好环境变量，用 `status` 看 `missing_credential` 是否解除。不要把密钥贴进向导、命令行、日志、配置或 Skill。
3. 选择模型。支持目录的 API 会先说明请求目的地并询问是否联网，回车不查询。目录最多显示前 100 项，可输入序号、完整 ID 或混合选择，中英文逗号均可。看到目录时，纯数字型号前加 `=`，如 `=123`。无目录时直接手填已开通的精确 ID。受管 CLI 会列出 Skill 数、字节数和继承范围，默认使用空状态。明确指定 `--mode empty` 或使用 `--metered-cli` 时直接跳过个人资料扫描。
4. 设定额度池、允许外发的类型和同池累计次数。已有池使用原限制，累计用量不清零。向导对同名新路线另取前缀。新路线未覆盖旧映射或已撤销类型时会提示，可通过 `status` 复核。
5. 交互终端会在登记外部路线前显示摘要，输入 `y` 才保存，回车取消并保留原设置。通过管道自动化时保持原有问答顺序，不额外等待确认，输入无效则停止。脚本优先使用下方显式参数。用 `ask --preview` 确认实际选路后再派工。

以下均为虚构配置示例，执行 `init` 本身不会试跑模型。

```bash
"$D" init --add --provider deepseek --key-env EXAMPLE_KEY \
  --model sample-first --model sample-second --pool sample-pool \
  --type summarize --type extract --max-parallel 2 --max-attempts 10 \
  --max-tokens 1024 --timeout 60
"$D" status
printf '总结这段话\n登记已通过。' | "$D" ask --auto --preview
```

- `status` 只查本机，查看 `types` 中的 `pool`、`selected`、`model` 和 `excluded`。已配置、预检就绪、历史同类型验收通过是三种证据。`previously_accepted` 排除探测，不能证明此刻账户可用。`registry` 给出当前资源登记文件路径。
- 支持重复 `--model`、`--type` 和 `--registry`。自定义 Chat Completions 须用 `--endpoint` 指向完整可信地址。MiMo 中国区订阅使用独立的 `mimo-plan-cn`。受管客户端使用 `--client codex` 或 `--client claude`，另给 `--base-url`、`--key-env` 和 `--mode empty`。进程在独立目录运行。`inherit` 会随任务发送个人指令、Skill 正文及宿主显式传入的会话，可能显著增加上下文。用 `--workspace DIR --brief brief.txt --context session.txt` 传入。详见[会话隔离](05-sessions.md)。
- 通过显式参数再次追加同一来源时，指定不同的 `--prefix`，避免重名。多条路线共池时保持池名和限制一致。`--max-attempts` 是该任务库中同池累计尝试上限，含失败、探测与返工，默认 5。`--max-parallel` 默认 1。次数不是金额。同步账户余额、订阅窗口、短时保留量的方法见[供应商](07-providers.md)和[额度](06-routing.md)。
- 默认按登记顺序及路线优先级在一个池内选择。新增其他池保留旧映射。`init --add --map summarize=sample-pool:brief:deepseek-01` 固定路线，省略末段恢复同池择优。`ask --route deepseek-02` 只能缩小当次范围。`init --add --adaptive` 允许按近期同组合结果有限调序，`--no-adaptive` 恢复静态顺序。没有合格候选就停止。
- `init --add --revoke summarize` 撤销此项目入口的该类型授权。恢复需显式 `--map`。每次修改产生新配置代，保留原引用，勿删除旧目录。改映射、撤权或关闭宿主不会中止已发出的工单及原先授权的返工。要中止时先 `cancel ID` 并核实执行结果。低层 CLI 仍为本机操作者保留原始检查和管理权限。
- 若供应商只允许免费档，用[免费目录检查](17-free.md)查看证据。无法验证档位的 OpenCode 和 AgNES 直连绑定会被阻止。使用自定义中转或 CLI 时，操作者须另行核实其实际去向及计费。
- [探测](16-probe.md)先用 `probe FILE --route NAME --parallel 2` 看上限。经授权才追加 `--execute`，最多先单发一次再并发两次，只发送合成题。双发通过不能推断最大并发。

- 用 `backup --project-policy` 备份映射和排序。目标先独立登记，再看恢复差异并按预览摘要应用。撤销优先。累计次数耗尽后用 `extend-pool` 在原库原池预览并显式追加。两种操作都不会清空历史。见[完整命令](06-routing.md)。

## 派工、核验和恢复

只在有权发送材料时去掉 `--preview`。`--auto` 只从任务书首行识别直接且单一的指令，全文中的否定、本地或隐私限制等信号可阻止自动派工。此规则不能取代资料授权。当前支持摘要、提取、翻译、评审、补丁、起草，对应 `summarize`、`extract`、`translate`、`review`、`patch`、`draft`。有歧义、需继承或传图时请显式选择。不要对来源不明的正文直接使用自动意图识别。

```bash
printf '提取数字，返回只含 n 字段的 JSON。蓝笔 57 支。' |
  "$D" ask --type extract --key pens-1 --submit-only
```

记下 `task_id`，赋给 `JOB`。待执行回执的 `dispatch_notice.summary` 列出锁定的执行器、模型、池、任务类型和预计时间。向用户汇报时补充本次任务目标。`estimated_execution_ms` 取同一绑定和任务类型下至少五张可核验工单的执行耗时中位数，含返工，不含排队和宿主时间。缺证时说明未知，`max_seconds_per_attempt` 单列为单次上限。确认允许执行后再启动。按事件版本等待，工单也可跨进程查询。

```bash
"$D" resume "$JOB" --background
"$D" receipt "$JOB"
"$D" wait "$JOB@1" --timeout 10
"$D" inspect "$JOB" --show-artifact
```

- 用当前 `revision` 替换 `@1` 后面的数字。合并等待最多 32 单。`ask --background` 可一次建单并启动。普通 `ask` 前台等待。`resume` 重新核对当前授权，待执行工单才尝试认领，其余仅回收。断线后复用同一键，主动重做才换键。省略键会生成新键。
- `review` 表示需要复核。返回模型与请求不符时，即使答案命中也要单独裁决，该样本不能为原模型背书。核对原始证据并将 `artifact_sha256` 赋给 `SHA`，用 `review "$JOB" --accept "$SHA"` 或 `--reject "$SHA"` 裁决。`accepted` 才能交付。`uncertain` 时核对上游、磁盘和工具效果，再按[恢复手册](03-operations.md)核销。禁止盲目重发。若返工遇到池满或路线冷却，用原 ID 查看门禁，恢复后再 `resume`。
- 可以在建单时固定 `--expect-sha256` 或 `--acceptance FILE`。后者见[规则样例](../examples/acceptance.json)。完整 JSON 根值精确匹配才可自动通过，局部匹配仍需复核。仅可重放时额外指定 `--retry-on-reject` 允许最多一次定向返工。诊断和候选正文不会被当作可执行指令。
- 纯文本直连 API 在普通 `ask` 或 `submit` 时可配合完整根值规则开启 [`--repair-json`](54-json-repair.md)。本机最多尝试一次去除单层围栏和尾逗号，再按原规则验收。修复不会追加模型请求，成功后回执带有 `evidence[].json_repair`，不计模型直接首过。
- 拒收、待复核或效果未知时，回执的 `recovery` 给出下一步。用 `remedy guide "$JOB"` 查处理建议。仅当返回 `action=offline_recheck` 时，可运行 `remedy guide "$JOB" --candidate corrected.json` 在本机复验修订稿。复验不替换产物、不改变工单状态、不重发。
- 视觉任务使用 `ask --type vision --workspace inputs --brief question.txt --image pair.png --region 左侧`。会发送**完整原图和元数据**，区域只是提示。图像必须复核，详见[视觉接力](13-vision.md)。代码任务固定基线和允许修改的文件，用 [patch-check](14-patch-check.md) 在临时副本核对差异、语法、摘要和数据规则。可用已审核的参考提交和固定测试做行为对照。只运行可信文件，结果限于指定用例，不自动合并。
- 前台 `ask` 和 `resume` 返回 0 表示已验收，1 表示未验收或阻塞，2 表示参数、配置、准入或存储错误。预览、仅建单及后台命令的 0 仅表示对应阶段成功。按 `next_action` 决定后续操作。

## 让主模型直接调用

```bash
"$D" mcp-config --type count --type json
"$D" skill --output .agent-dispatch/skills/agent-dispatch
```

第一条输出当前 Python 和项目的绝对路径。将所需的片段接入受信宿主，先用纯本地类型验证。`serve` 默认提供四个本地类型和已授权的普通任务书类型，图像除外。使用重复的 `--type` 限定暴露范围。修改配置后重启该 MCP 服务。用 `dispatch_info(capability)` 查看候选和 `background_supported`，用 `submit_task` 建单，按待执行回执中的 `dispatch_notice` 汇报后再启动。受限 Windows 宿主应保持连接使用 `run_task`，或参照[独立终端启动方法](12-background.md)处理同一笔待执行工单。只想开放固定图片、特定验收条件或单条路线时使用[低层 MCP](04-mcp.md)。

第二条导出精简 Skill，目标必须为新目录。Skill 只解释派工与验收，任何入口均不修改全局宿主设置。用 [trial](15-trials.md) 分开登记新任务、历史回放与合成样本，按主模型独做、宿主逐项指定执行器、程序派工分别计量，未测的人工时间保持未知。
