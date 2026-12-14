# 派工监督、独立验收与回收

主模型可以在交付前固定可核验的答案，再用一份回执判断是否需要接管。耗尽的周额度、没有正文的思考流、缺失的工具回执和答错了一条业务规则，需要四种不同的处理。

**升级提示**　已有任务库请先停用同库的 CLI 工作进程和 MCP 服务，核对未结任务，备份完整 SQLite 库。新版首次以队列方式打开将 v1 或 v2 事务性迁到 v3。旧进程无法再认领外部任务。需要降级时请停机、核对新增执行后恢复旧库。`backup` 只导出个人策略。以下演练使用独立临时库。

## 先验证整条路径

在仓库根目录执行。示例仅使用虚构凭据、回环 HTTP 和临时文件。安装依赖可能联网。

```bash
uv sync --locked
uv run --no-sync python integrations/supervised_dispatch.py
```

| 演练步骤 | 必须观察到的结果 |
| --- | --- |
| 已建单，5 小时剩 85%，周窗口从 15% 降到 0 | 推荐无候选。原工单也被拦住，零请求、零预留 |
| 周窗口恢复，首次交付把重放计数写成 99 | `check_failed`。原任务同一绑定仅返工一次，`verified`。两轮合计 24 个模拟 Token |
| 第三次请求只交付过量思考片段 | `reasoning_limit`，用量未知，无可交付产物。确认模拟服务结束后核销 |
| 第四次请求得到 429，指定等待 120 秒 | 同池下一单被 `pool_cooldown` 暂停，仍然只有 4 次请求、4 次累计预留、0 个未结占位 |

这些数字只验证执行路径与记账。样例核验的是 JSON 答案，无法证明真实应用确实新增了相应条数的后台任务。

## 让额度读数参与派工

默认保持原池限制。要让多个宿主共用预算，必须使用相同的本机数据库、池名和上限。先在演练库尝试以下命令。将 `--preview` 附加到 `bind` 或 `observe` 可单独预览该次写入，不创建或迁移任务库。

```bash
D=.venv/bin/agent-dispatch
DB=.agent-dispatch/windows-practice.sqlite3
"$D" --db "$DB" windows bind demo-pool --source manual --account sample \
  --window 5h=percent --window weekly=percent --ttl 3600
"$D" --db "$DB" windows observe demo-pool --account sample \
  --remaining 5h=85 --remaining weekly=0
"$D" --db "$DB" windows show demo-pool
```

`reason=window_exhausted` 表示任一窗口已经用尽。每次手工观测必须提供整组读数。小时和周窗口可以不同，支持 1 到 16 个命名窗口，单位为 `percent`、`requests`、`tokens`、`credits`、`CNY` 或 `USD`。可用 `unknown` 表示未知余量。`--observed-at` 和 `--reset-at weekly=时间戳` 使用 Unix 秒。有效期为 1 到 2678400 秒。相同绑定重复执行没有副作用，账户、来源、单位、有效期或读取器变动会被拒绝。误绑定时需单独核对实际用量，当前没有原地换绑命令。

**什么时候暂停**　绑定后尚无观测、任一窗口未知、用尽、观测过期、到达重置点、时钟异常或正在刷新时都暂停。到期后需新读数，时钟回拨不会恢复旧读数。过期以及重置会被记录。`recommend`、实际认领、返工安排和再次认领都会检查，已运行的尝试不被强行撤销。

**选择读取来源**　`windows bind` 仅保存策略。`windows refresh 池名 --account 别名` 需要再次给出绑定时的读取参数，并且会访问对应只读接口。刷新失败保持暂停，重新刷新可恢复。并发查询期间以最新启动的一次为准。单独使用 `balance` 和 `plan-usage` 只查看结果。

| `--source` | 绑定所需读取参数 | 范围 |
| --- | --- | --- |
| `deepseek` | `--binding FILE --currency CNY`，也可选 USD | 同池指定币种余额，刷新时只传 `--binding FILE` |
| `moonshot-cn`、`moonshot-intl` | `--binding FILE` | 对应区域账户余额 |
| `openrouter` | `--binding FILE` | 仅该 Key。无上限时余额未知，依然暂停 |
| `minimax-cn` | `--key-env EXAMPLE_PLAN_TOKEN` | 订阅的 5 小时和周窗口，独立于按量密钥 |

同一别名下更换实际凭据无法自动识别。观测仅决定当前能否继续，无法证明足以支付下一次请求。不同单位不得相加，不会自动折算成尝试次数或按返回 Token 更新余额。需要限制本机追加尝试时使用 `set-quota`。其他设备的消费需重新观测。

收到 API 429 时，只有唯一的 1 到 5 位纯数字 `Retry-After` 秒数且在 1 到 86400 之间才会建立冷却。同池使用最晚截止时间；原单不自动重试或换池。普通 API 与流式 API 如果已收到明确的 429 再观察到本地取消，原单按取消结算，回执仍保留 HTTP 状态和等待秒数，已确认的冷却继续限制同池。若取消先于可确认的响应，仍可能是未核实状态，不据此释放占位。时间到后其他待执行任务仍需显式运行。

若拒收后安排重试，但最后一份池预算在重新认领前被其他工单用掉，原单的 `retry_budget_exhausted` 终态回执仍从原工单返回。首次认领预算不足未写终态时仍报告 `pool_exhausted`。

## 在任务开始前设置监督

原有绑定默认保持原协议。支持流式 Chat Completions 的 API 或遵守下述事件协议的自定义 POSIX CLI，可在绑定顶层加入一项配置。修改后需重新登记资源，已建单任务保持原指纹。

```json
{"supervision": {"progress_timeout": 10, "reasoning_limit": 5000}}
```

`init-provider` 可同时指定 `--progress-timeout 10 --reasoning-limit 5000`。前者是首次或后续有效进展的最长等待秒数，必须大于 0 且不超过总 `timeout`。后者是显式思考字符上限，范围 1 到 1000000，超过才停止。两项均须提供。计数无法反映未发送的内部思考或实际计费 Token。

- **API** 使用 `stream=true` 和 `stream_options.include_usage=true`，接收单选 SSE 文本，要求完整 HTTP 响应、`finish_reason=stop` 和 `[DONE]`。独立的 `reasoning_content` 和 `reasoning` 字符串只计数。心跳、纯空白和零宽格式字符不延长时限。结构化思考及混入正文的 `<think>` 标签无法作为合格文本交付。SSE 总量上限 1 MiB，正文上限 64 KiB。上游不支持时应单独核对协议，不会自动退回普通请求。
- **自定义 CLI** 每个事件独占一行 UTF-8 JSON，以 LF 或 CRLF 结尾。`thinking` 可选，只计数。`text` 是正文增量。连续工具成功在两次正文之间最多延长一次时限。要求最后一行 `final` 成功且进程退出码为 0。单行上限 1 MiB，总计 8 MiB，正文 64 KiB，工具回执最多 256 条。当前受管 Codex 和 Claude Code 预设仍使用原协议。
- 工具型绑定可额外在 `supervision` 内设置 `"require_tool_receipt": true`。缺少成功工具回执，即使正文命中摘要也进入 `uncertain`。回执来自适配器，只能证明其报告了成功，涉及外部写入还须查询目标系统。

```jsonl
{"type":"thinking","text":"..."}
{"type":"tool_result","ok":true}
{"type":"text","text":"{\"start\":0,\"replay\":1,\"repeat\":2}"}
{"type":"final","success":true}
```

`{"type":"permission_required"}` 会停止等待并通知宿主处理授权。`tool_result` 报告失败、必需工具回执缺失、进展超时和思考超限均要先核实执行结果。中断时不会交付半截正文。主动脱离进程组的后代和远端执行可能继续，不能据本地结束推断上游停止扣费。

## 给可判定的任务固定答案

在外部 `submit` 命令加 `--acceptance examples/acceptance.json`，与 `--expect-sha256` 二选一。建单时保存规范化快照，随后编辑文件不改变旧单。验收条件留在本机明文库中，默认回执只含摘要、检查数量、是否覆盖根值与失败编号。

```json
{
  "schema": "agent-dispatch.acceptance/v1",
  "checks": [
    {"path": ["replay"], "equals": 1},
    {"path": [], "equals": {"start": 0, "replay": 1, "repeat": 2}}
  ]
}
```

`path` 的字符串访问对象字段，非负整数访问数组下标，空数组精确匹配整个根值。支持 1 到 64 条检查，路径深度最多 32，每个字段名最多 128 字符。条件和待验 JSON 各限 64 KiB。拒绝重复键、浮点数、相互矛盾的条件和未知字段。布尔值和整数分开比较，键顺序不影响结果。

- 全部命中且包含根值检查时可自动通过。只有局部检查时，命中仍交给 `review` 独立复核。
- 仅当外部任务可安全重放且显式指定 `--retry-on-reject`，才允许对空交付、摘要不符或验收失败再执行一次。JSON 返工只追加首项失败编号与固定错误类型，解析失败时提示返回合法 JSON。预期值、路径和原始失败内容均不拼入返工消息。
- MCP 由操作者在服务启动时指定 `--acceptance FILE`，工具调用无法改写验收条件、同意返工或自行扩大授权。更换条件后须用原条件访问旧工单。

## 主模型如何接手

`receipt ID` 和 MCP 工具返回 `agent-dispatch.receipt/v1`。`evidence` 逐轮记录进程、工具、传输、进展计数和独立验收。首字节和首次正文分开计时。只要有一轮总用量未测，任务总量为 `null`。正文按需取回并视为不可信输入。

| `next_action` | 宿主应做的事 |
| --- | --- |
| `run` | 核对授权、执行器、模型、池和任务，再显式运行 |
| `wait` 或 `check_budget` | 检查 `blocked_by` 和可用的 `cooldown_until`，或等待在途任务 |
| `request_permission` | 交由操作者判断所需权限，禁止自动放宽 |
| `reconcile` | 核实上游执行、进程和扣额后再 `resolve ID --confirmed-stopped ATTEMPT_ID` |
| `review` | 取回候选，按原摘要接受或拒绝 |
| `investigate`、`stop` 或 `deliver` | 分别调查失败、结束已取消任务、交付通过验收的结果 |

需要同时等多单时，保存每张回执的 `revision`。CLI 用 `wait ID@版本 ID@版本 --timeout 15`，MCP 用 `wait_tasks(after={任务ID: 版本}, timeout_seconds=15)`。每次 1 到 32 单，等待 0 到 30 秒，版本 0 表示获取初始快照。`changed` 只列出任务事件变化的最新回执，同一任务多个变化合并返回。超时返回空列表和 `timed_out=true`。等待不会启动执行器，不跟踪只改变额度的事件，冷却到期后用 `receipt` 或 `inspect_task` 复查。

`report` 保留失败成本和进展样本。首轮的限流、权限、认证、启动、跳转、网络或工具回执故障仍列入诊断和总成本，另计 `excluded_from_advice`，不作为模型质量样本。未核实、待验收、在途或模型不符时冻结调序。
