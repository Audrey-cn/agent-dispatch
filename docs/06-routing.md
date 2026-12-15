# 在指定额度池内派工

在一份本地任务库里，多个宿主可以共用相同的预算和验收记录。先告诉调度器允许的任务类型、额度池和资料范围，再由它在合格的 API 和 CLI 之间选择。默认不会按历史结果改变顺序。

**升级已有队列**　先停掉使用同一库的工作进程和 MCP 服务，核对在途任务并备份 SQLite 库。第一次打开会事务性地从 v1 至 v4 升级到 v5，旧版无法重新打开。已启动的 v1 至 v4 写入者也不能再认领新的执行。下文的 `backup` 仅导出策略，不能代替数据库备份。

## 1. 用虚构配置走一遍预检

在仓库根目录执行。示例使用独立演练库，不接触已有额度记录。每次创建绑定和资源库都要用新文件名。

```bash
D=.venv/bin/agent-dispatch
mkdir -p profiles
DB=profiles/practice.sqlite3
R=profiles/resources.local.json
"$D" setup --binding examples/session.binding.json --mode empty \
  --output profiles/empty.local.json
"$D" register examples/profile.json --binding examples/api.binding.json \
  --binding profiles/empty.local.json --output "$R"
"$D" --db "$DB" resources "$R"
"$D" --db "$DB" set-quota demo-pool --remaining 3 --reserve 1 --source manual --ttl 3600
"$D" --db "$DB" quota demo-pool
"$D" --db "$DB" recommend "$R" --pool demo-pool --capability summarize
```

预期可分配两次。没有示例凭据时，最后一条返回 `selected=null` 和退出码 1。查看 `excluded` 的原因。`resources` 在本机核查全部已登记配置，`recommend` 先按池、能力、可用状态和资料范围过滤，再查候选绑定及预算。两者均不启动执行器或请求上游。若使用继承，核查可能会读取绑定指定的个人 Markdown。

实际接入时，先按[操作手册](03-operations.md)准备可信绑定。每个模型或客户端配置使用单独的路线 ID。给共用同一实际预算的 API 和 CLI 设置相同池名、`max_parallel`、`max_attempts`。只把明确获准接收该类任务的目标列入清单。登记固定当时的路线清单、绑定位置（同卷相对路径，跨卷绝对路径）和摘要，最多 128 条路线。变更配置后重新登记并重启宿主。登记不会复制绑定或凭据。不要将本地资源库纳入版本控制。

## 2. 选择可发送的资料

| `--scope` | 合格执行器 | 本次交付 |
| --- | --- | --- |
| `brief`（默认） | 直连 API、空状态 Codex 或 Claude Code | 任务书 |
| `inherit` | 显式选择继承的受管 CLI | 任务书、已固定的用户指令与 Skill 正文、宿主传入的完整会话 |
| `curated` | 受管 CLI | 任务书与精选偏好 |
| `custom` | 自定义命令行程序 | 任务书 |
| `custom-curated` | 自定义命令行程序 | 任务书与精选偏好 |

各范围互斥。自定义程序的原生历史行为未知，需操作者单独核对。继承会增加上下文占用，可能增加成本，且本机会保存会话明文。提交时额外传 `--scope inherit --context conversation.txt`。详见[会话配置](05-sessions.md)。本地计数继续使用原有的本地入口。

## 3. 固定路线或允许自动选择

以下步骤用于已审查的真实配置。将 `R` 和 `DB` 换成实际私有路径，先核对 `recommend` 中的目的路线、模型与池。若只授权某一条，在预检和建单时都加 `--route mock-api`。预检不保留额度，实际选择以建单回执为准。

```bash
"$D" --db "$DB" submit --registry "$R" --pool demo-pool --capability summarize \
  --workspace examples --brief brief.txt --key trial-1
```

从回执取 `task_id` 赋给 `JOB`。`decision` 记录当时的静态首选、建议首选、最终路线、是否固定，以及每条合格路线的样本数和排序依据。执行会向目标发送数据，可能产生费用。核对回执后才调用下列命令。

```bash
"$D" --db "$DB" run "$JOB" --registry "$R"
"$D" --db "$DB" inspect "$JOB" --show-artifact
```

`review` 表示候选待验收，`run` 的退出码为 1。按[验收与恢复流程](03-operations.md)检查正文，独立决定接受或拒绝。有意重复委托请换键。同一意图再次提交会返回原单，授权范围必须仍覆盖原路线。建单后缺少凭据、绑定发生变化或预算不足时，保持原路线，不会另找模型。未知外部效果须先核对。

## 4. 理解额度和统计

- 无头预览与认领使用相同的总开关和 API / Agent 执行器开关。禁止的路线不会显示就绪，不改变已建工单的绑定；认领仍重新检查实时开关。独立的桌面队列沿用其自身控制。
- 可选的[多窗口绑定](11-supervision.md)会同时检查短窗口、周窗口或余额。任一窗口不满足要求时暂停，同池也会遵守上游返回的有效 429 等待秒数。`receipt ID` 能显示排队受阻原因。
- 每次认领消耗一份本地尝试预算，包括失败、取消中的已启动执行和返工。`pools` 查看累计上限与并发。`quota POOL` 查看时效快照，`available` 只反映该快照，认领还要通过累计及并发限制。快照不能提高这两个上限。
- 从未配置快照的池沿用原有上限。显式录入 `--remaining unknown` 会暂停认领。`--source` 填来源标识，禁止放密钥。`--observed-at` 默认现在，`--ttl` 从观测时起算，也可改用 `--valid-until`。可选 `--reset-at` 指定重置时点。绝对时间均为 Unix 秒。
- 观测后的尝试及观测时尚未完结的执行都会占用额度。扣除 `reserve` 后无余额、快照过期或到达重置点都会阻止新认领。发现过期或重置会记录窗口关闭，回拨时钟不会重新打开。用更新的观测刷新，重置后必须提供重置时刻或之后的数据。未知不会自动变为可用。
- 快照依赖操作者核对和本机时钟。单次 CLI 内可能含多次请求。不同任务库、其他设备和绕过本调度器的支出无法自动合并。部分[供应商余额与订阅窗口](07-providers.md)可显式查询，不自动换算货币、推算调用次数或写入本地预算。

```bash
"$D" --db "$DB" report --limit 200
"$D" --db "$DB" compare "$BASELINE" "$CANDIDATE"
```

`report` 统计全库最近有执行尝试的任务，默认 200 张，可选 1 到 1000 张。按能力、池、路线、执行类型和绑定摘要分组。每张任务包含全部尝试，保留失败、返工、取消和待核实项。`observed` 为已观测小计，`coverage` 为对应的尝试数，缺项的总数保留 null。诊断建议只供核查。

默认按静态优先级从小到大、同分按路线 ID 排序。`report.advice` 保留包含人工验收的历史口径。首轮限流、认证、权限、启动、跳转、网络、工具失败或工具回执缺失仍计成本，明确失败且归入该类的工单计入 `excluded_from_advice`。实际调序采用[本机能力画像](31-model-profiles.md)，单独统计自动核验。至少五张可判定工单全部首轮自动通过才考虑优先一档，低于 80% 建议后移一档。模型身份冲突、API 未报告模型或未结工单会暂停调序。低层命令的 `--adaptive` 只在该次推荐、建单或 MCP 服务中应用，项目可用 `init --add --adaptive` 和 `init --add --no-adaptive` 切换。调整后同分按原优先级再按 ID，不会累加或改写原优先级。

`compare` 接收两个不同的、有尝试的终态任务 ID，要求任务书、会话、能力、预期摘要、JSON 条件和重试许可相同。差值按候选减基线计算。只有两边均通过，且同一请求模型在每次回执中得到核对、所有尝试都有总用量、基线为正时，才显示 Token 降幅。人工复核尺度与客户端附加文本仍需单独检查。不会发起额外执行。

### 服务健康与同池追加

连续两次明确的 HTTP 5xx 在 60 秒内到达时，仅对应 API 绑定暂停 30 秒。有效的 429 等待时间作用于同一池。探测也会更新原绑定的健康状态。已建单的任务等原路线恢复。新单可以在同一授权池选择合格的其他路线。统计保留故障耗时和可见消耗，服务错误、无效协议和取消不作为模型答题样本。身份不符时复核产物，遇到外部效果不明确则先核销。

累计尝试上限用完且没有运行中或效果未明的尝试时，操作者可在原库原池追加。例中原上限为 5，再批 2 次。第一行不追加次数，但打开数据库可触发旧库迁移并锁存过期窗口。第二行确认追加。

```bash
"$D" --db "$DB" extend-pool demo-pool --by 2
"$D" --db "$DB" extend-pool demo-pool --by 2 --if-max 5 --execute
```

先核对预览中的 `previous_limit`、`new_limit` 和 `other_gate`。同一上限只能批准一次，每次最多追加原始上限，总额至多十亿次。保留原绑定、历史消耗、并发、时效快照、冷却和订阅门禁。禁止通过修改绑定中的初始上限来续期。实际账户不会因此充值或刷新。详见 [ADR 0011](decisions/0011-health-and-evidence.md)。

## 5. 带走自己的策略

```bash
"$D" backup examples/profile.json --preferences examples/preferences.json \
  --output profiles/backup.local.json
"$D" restore profiles/backup.local.json --profile examples/profile.json \
  --preferences examples/preferences.json
"$D" restore profiles/backup.local.json --expected-sha256 "$SHA" \
  --output profiles/restored
```

将导出时另行保管的 `sha256` 赋给 `SHA`。内置摘要用于检查规范化载荷的一致性，不能证明来源。默认只导出声明式策略。`--preferences` 显式包含明文精选偏好，须先检查个人文本。预览仅显示差异字段。指定输出时只创建新目录，拒绝覆盖。恢复后重新核对本机绑定、资料范围与额度。不会携带机器绑定、继承的 Skill 文件、会话、账本、历史调序统计或额度快照。

## 6. 迁移已初始化项目的授权与偏好

上一节的 `policy-backup/v1` 面向独立路线清单。对已用 `init` 初始化的项目，使用 `--project-policy` 导出 `agent-dispatch.project-policy/v1`。这两个入口各自校验版本，旧命令不变。

```bash
"$D" --project "$SOURCE" backup --project-policy --output "$ARCHIVE"
"$D" --project "$TARGET" restore "$ARCHIVE" --project-policy --expected-sha256 "$SHA"
```

`SOURCE` 和 `TARGET` 是各自包含 `agent.json` 的私有配置目录。`ARCHIVE` 是另存的新文件。`SHA` 来自导出时另行保管的 `sha256`。备份保留路线与池别名、任务类型、执行器种类、模型 ID 摘要、资料范围、优先级、路线固定、撤销和 `adaptive`。不会复制端点、命令、凭据变量、个人正文、设备路径、并发与累计上限、额度读数或队列。请为路线、池和类型选用不含个人资料的别名。模型摘要用于比对身份，无法提供匿名保证。

先在目标设备用 `init` 登记并独立核准各条路线。两边的路线集合、能力、池、模型、执行器种类和资料范围需一致。检查器会逐条复读本机绑定并核对登记摘要，不联网、不验证账户余额。不同设备的凭据变量名和端点可以不同，实际账户和服务去向仍须由操作者确认。

- 预览中的 `changes` 列出旧值和生效值，按顺序显示 `adaptive`、授权和优先级的差异。`types` 中的 `null` 表示该能力未授权。任一侧未授权，恢复后也未授权。`held_revocations` 列出备份已授权但目标仍禁止的能力。
- 新旧配置任一侧锁定具体路线时，保留该锁定。若双方锁定不同路线，或同一能力的资料范围或授权池冲突，拒绝切换。可在目标本机独立复查后通过 `init --add --map` 另行授权。
- 审核后取本次预览的 `preview_sha256` 赋给 `PREVIEW`。它同时约束来源、目标的当前配置代和本机绑定指纹。源文件、目标配置或绑定变化后需要重新预览。摘要不能证明备份来源，仍需通过可信渠道核实。

```bash
"$D" --project "$TARGET" restore "$ARCHIVE" --project-policy \
  --expected-sha256 "$SHA" --apply-preview "$PREVIEW"
```

切换在原项目目录加锁并原子替换配置指针。数据库、原有工单、占位与累计尝试数不会被重置。原来显式指定 `--db` 时仍应沿用相同路径。切换不会中止之前已经启动的执行，更新后重启相关 MCP 服务。

回滚时，用上一次切换返回的 `generation` 拼出 `$TARGET/$GENERATION/previous-policy.json`，用该次 `rollback_sha256` 核实，按同一方式预览并应用。回滚可恢复排序偏好和调序开关。仍然保留撤销及更严格的锁定，不能用旧备份恢复权限。若期间新增路线导致集合不同，请先在本机核对差异。勿删除旧配置代，引用的机器绑定仍可能在其中。
