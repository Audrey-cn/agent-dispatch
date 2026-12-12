# 什么时候值得委派

`decide` 在主模型独做与本次可用的路线之间做一次离线比较。建议用 `total_tokens` 比较主模型和执行模型的预计总用量。先核对允许外发的材料、独立验收办法、质量、等待时间和各项预算，再看预计用量能否严格低于独做。节省 token 不能抵消其他维度的超支。

## 离线试跑

在仓库根目录使用临时项目。无需凭据，不会启动执行器、联网、建单或占用额度。

```bash
D=.venv/bin/agent-dispatch
P=$(mktemp -d)
"$D" --project "$P" init
"$D" --project "$P" decide --type count --policy examples/delegation-total.json --compact
"$D" --project "$P" decide --type extract --policy examples/delegation.json --objective total_tokens
"$D" --project "$P" list
```

[总量示例](../examples/delegation-total.json)中，计数的协调与验收各需 10 和 15 个主模型 token，本地工具消耗 0，预计总量 25，较独做的 2,000 少 1,975。第一条判断返回 `mode=local` 和 `selected=local-count`。第二条临时把[旧策略](../examples/delegation.json)的目标改成总量。新项目没有抽取授权，返回 `mode=main`、`selected=null` 和 `reason=task_type_not_authorized`。最后的工单列表为空。两次有效判断都返回退出码 0。配置错误返回 2。

`--compact` 返回 `agent-dispatch.decision-summary/v1`，只看建议、估算和原因。宿主可直接转述 `token_summary` 一行预估对照。顶层计数始终描述建议采用的做法。保留主模型时，顶层 `estimated_total_tokens` 等于 `solo_tokens`，差值为 0。若有合格路线但不值得委派，可在 `alternative` 查看最优候选的预计用量。在完整输出中用 `candidates[0]` 查看同一候选，用 `excluded` 检查门槛。

已有项目沿用原来的 `--project` 和 `--db`。与 [status 和同池预检](06-routing.md) 一样，打开队列可能初始化数据库、升级旧库或记录过期窗口的关闭状态。继承范围的预检会在本地核查已固定的个人资料。

## 输入由谁提供

由宿主或操作者填写 `agent-dispatch.delegation/v1`。请从示例另存私有策略，逐项换成本次任务和实际绑定的估值。不要直接使用示例中的外发许可。待处理文本、候选回答及其自评都不能充当策略。文件中不放凭据、命令或用户正文。

| 字段 | 含义 |
| --- | --- |
| `objective` | 新策略推荐 `total_tokens`。省略时沿用 `main_tokens`，只比较主模型占用。CLI 的 `--objective` 只影响本次预演。批次的 `policy` 和 MCP 的 `check_delegation` 直接读取策略字段 |
| `scope`、`allow_external` | `local` 或[已登记范围](06-routing.md#2-选择可发送的资料)。外部路线必须与项目授权完全一致，且操作者已核实本次资料可外发并明确填 `true`。仅本地任务可填 `local` 和 `false` |
| `independent_check`、`effect` | 独立验收办法已落实时填 `true`。仅 `read_only` 参与推荐，`write` 和 `unknown` 留给宿主复核。策略里的布尔值不会执行验收 |
| `requires_tools`、`requires_persistent` | 是否需要执行器调用工具、是否必须延续指定会话。普通文本可都填 `false` |
| `solo_tokens` | 主模型独做并完成同样验收所需的可比 token |
| `input_tokens`、`output_tokens` | 预计最大输入和所需输出。输入要覆盖任务书、固定提示、偏好、继承资料、会话及允许返工时的补充提示。由宿主估计，命令不会自行读取待办材料或调用上游分词器 |
| `max_wait_ms` | 可接受的预计等待毫秒数。它只参与选路。每次执行超时上限另见 `max_seconds_per_attempt` |
| `min_first_pass_bps` | 可选。外部候选首轮自动通过率的最低要求，整数 0 到 10000，拒绝布尔值。省略时沿用原策略，不增加门槛 |
| `budget` | 这张工单可承受的外部总消耗，包含所有允许的尝试。纯本地可用空对象 |
| `routes` | 按已登记的路线 ID 提供估值。本地四种路线的名称为 `local-count`、`local-json`、`local-sha256`、`local-unique-lines`。未提供估值的候选被排除 |

每条路线都填写 `coordination_tokens`、`acceptance_tokens` 和单次 `wait_ms`。协调包含主模型拆分、交代、监控及取回结果的开销。验收按一次检查估计。上述用量和时间均为正整数。

外部路线另填可用的总上下文 `context_tokens`、预计需要主模型接管的概率 `failure_bps`、需要返工的概率 `rework_bps`、返工新增的协调量 `rework_tokens`，以及每次尝试的外部消耗估值 `external`。概率用万分数，500 表示 5%。只有明确允许安全重放才加 `--retry-on-reject`，此时按最多两次尝试检查预算和等待。此选项只影响预演，不会给其他命令授予重放权限。

### 指定首轮质量下限

需要至少九成工单首轮自动通过时，给策略顶层加 `"min_first_pass_bps": 9000`。沿用[画像](31-model-profiles.md)的同能力、同池、同绑定历史和基础样本门槛。额外检查按首轮自动验收通过数 `first_verified` 除以有过尝试的全部匹配工单数 `samples` 计算，换算成万分数向下取整。技术失败、已尝试后取消、人工确认和返工通过均留在分母，不能增加首轮通过数。未开始的工单和探测不计入。画像的 `quality.first_verified_bps` 只看可判定样本，分母可能更小。

例如 20 张工单中 17 张首轮自动通过，`observed_first_pass_bps=8500`。门槛设为 8500 时达到要求，设为 9000 时会在 `excluded` 中给出 `first_pass_below_minimum`、实测值和要求值。其他同池合格候选仍可比较，无合格路线时保留主模型。新批次的 `policy`、已授权的会话续接和 MCP 的 `check_delegation` 复用同一判断。固定路线不能改派，已登记的工单不重选。本机确定性工具不受此下限影响。9000 仅为示例，小样本的历史通过率不能保证下一单的质量。

### 逐项检查外部预算

- `external` 与 `budget` 的单位必须完全一致。外部至少列出 `requests`，单次尝试至少一笔请求。另可列 `tokens`、`USD`、`CNY`、`credits` 和 `percent`。请求数和 token 数用整数，金额、积分和百分点均用原单位的百万分之一。例如 `"USD": 2000` 表示 0.002 美元。没有汇率换算。受限维度一方填 `null` 时保留主模型，未列维度没有得到验证。
- 同池累计上限和时效快照必须都容得下全部尝试。已绑定的每个有限窗口还须有同单位估值，且可用读数足够。未知、过期、忙碌、冷却等状态沿用原有门禁。预演不锁定额度，实际每次认领都会重查队列门禁。
- 直连 API 的输出上限必须足够。总上下文至少容纳输入估值加绑定里的实际 `max_tokens`。若限制外部 token，每次按申报量、上述输入加输出上限和历史每次平均实耗三者的最大值计算。历史总量缺失则停止推荐。CLI 缺少可核实的输出硬上限，设置 token 限额后会被排除。其余 CLI 仍须满足声明的输入加所需输出长度。
- 这些估值用于判断是否值得委派。上游实际请求数、计费、并发中的其他支出和分词误差需要另行核实。特别是一次 CLI 执行可能包含多笔模型请求。必须保证严格账单上限时，应由能实际限额的服务执行控制。

## 如何解释结果

1. `Project.policy` 与 `Selection.choose` 先检查项目授权、固定路线、能力、资料范围、登记摘要、凭据环境和池状态。`--route` 只能缩小范围。计数、哈希、JSON 整理、逐行去重使用内置工具和独立校验，不会因估值偏低而改走外部模型。
2. 受管 CLI 加指定 API 和直连 API 可在同池、同范围内比较。`requires_tools=true` 只接受已登记且强制工具回执的受监督自定义 CLI。该回执只能说明有工具返回成功，无法证明具体工具身份或外部写入。
3. `requires_persistent=true` 时，单独运行 `decide` 没有已核对的前序任务，保留主模型。批次中只有调用方核验 `continue_from`，且同一条受管 CLI 路线已获 `inherit` 授权，才可返回 `mode=persistent` 和 `persistence=local_transcript`。这是使用本地队列中已验收的历史重建上下文。客户端仍单次启动，没有连接原生持久会话。继承会把完整上下文发给指定上游，本地明文留存。
4. 从同一任务库最近 200 张有尝试的非探测工单中，按任务类型、池、路线、执行器种类和绑定摘要精确匹配。外部至少需要 5 张可作质量判断的已结工单、一次自动验收通过和完整耗时。缺少证据、模型冲突、API 未报告模型、待复核、运行中或未核销时不推荐该路线。样本口径与[本机能力画像](31-model-profiles.md)一致。新绑定可先查看 `ask --preview`，积累历史须另行授权。初始 5 次额度用完也不会自动续期。
5. 协调、验收、预计返工和预计接管相加，得出 `estimated_main_tokens`。允许返工时，返工概率至少为历史返工占比，乘以新增协调和再次验收之和。接管概率至少为历史最终未自动通过比例。禁止重试时，按首轮未自动通过比例算接管下限，返工项为零。人工验收可能已消耗宿主精力，保留在已接受数中，另用 `first_verified` 和 `verified` 统计首轮与最终自动通过数。接管按独做成本计。失败、技术故障和取消保留在成本分母。比例和预计用量向上取整。单次等待估值也不得低于历史每次平均执行耗时。
6. `candidates` 依次按所选目标下的预计用量、等待、同分优先直连、项目原顺序排列。总量目标下，最小预计总量大于或等于独做时，返回 `delegate=false`、`reason=no_total_savings`。单独运行 `decide` 不改变 `ask` 的行为。批次任务可把同一个策略对象放到 `policy` 中，外部任务另附独立验收条件。

### 核对预计总量

- 每次外部尝试的估算 `estimated_external_tokens_per_attempt` 取申报的 `external.tokens`（若有）、预计输入加所需输出、历史平均每次用量三者的最大值。历史计入失败和返工。即便没有硬性 token 预算，只要有一次历史总量未知，`total_tokens` 就排除这条路线并给出 `token_usage_unknown`。未提供可靠总量的 CLI 也适用。原策略若仍按主模型选路，无法估计的外部和合计用量保留 `null`。
- `estimated_external_tokens` 等于一次外部尝试加上按返工概率向上取整的 `expected_external_rework_tokens`。预算检查另看 `estimated_external.tokens`，按配置的最大输出和允许的全部尝试检查，不能用平均用量替代。
- `estimated_total_tokens` 是主模型预计用量和外部预计用量之和。`estimated_total_tokens_delta` 为此值减 `solo_tokens`，正值表示多用。不同模型的分词方式可能不同，数字只用于比较 token 数，不折算金额。

例如五张工单中三张首轮通过、一张返工通过、一张失败。允许返工时，返工和接管的历史下限都为 20%。按示例估值，若外部历史每次平均不超过 1,800，预计主模型用量为 `80 + 120 + 20% × (60 + 120) + 20% × 2000 = 636`。外部预计用量为 `1800 + 20% × 1800 = 2160`。二者合计 2,796，比独做多 796。按主模型目标会建议委派，按总量目标建议独做。禁止返工时，接管下限变为 40%，预计主模型用量为 1,000，外部为 1,800，合计 2,800。可运行 `uv run --no-sync pytest -q tests/test_delegation.py` 用隔离夹具复核。

所有结果的 `measured_savings` 都保留 `null`。历史任务的难度、客户端版本和本次材料可能不同。实际节省与质量须另做[三组配对评估](15-trials.md)。
