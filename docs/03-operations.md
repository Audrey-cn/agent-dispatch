# 提交、执行和回收

以下介绍单条固定路线。需要多个候选、时效预算、数据库升级或策略恢复时，先看[同池派工指南](06-routing.md)。

## 1. 选择路线与授权范围

在仓库根目录完成 `uv sync --locked` 后设 `D=.venv/bin/agent-dispatch`。以下命令使用默认数据库，也可以在子命令前统一指定 `--db`。数据库之间互不共享占位和幂等键。只使用可信、本机、私有的数据库目录。新库为 0600，POSIX 上拒绝他人所有、组或其他用户可访问的旧库。

[示例清单](../examples/profile.json) 只描述能力、池名和优先级。静态预览默认显示所有匹配路线。提交默认限本地，有外部意图时显式指定池。锁定路线不可用时会拒绝，不会换池。

```bash
"$D" plan examples/profile.json --capability summarize --pool demo-pool
"$D" plan examples/profile.json --capability summarize --pool demo-pool --route mock-cli
```

文件方式 `submit --workspace DIR --brief FILE` 只读取操作者指定工作区内的相对文件，拒绝链接、穿越、特殊文件、非 UTF-8、NUL、空白和超过 64 KiB 的任务书。提交保存内容快照，之后修改源文件不改变已排队的任务。对相同键使用不同内容或设置会得到 `key_conflict`。键和路线 ID 最多 64 个字符，使用字母、数字、点、下划线和短横线，以 ASCII 字母或数字开头。

### 通过管道提交

宿主也可以用 `submit --stdin --key trial-1` 从标准输入交付 UTF-8 任务书。将输入管道写完并关闭。禁止与 `--workspace`、`--brief` 或 `--context` 混用。大小上限和文本校验与文件方式一致，保留原始换行。下例只调用本地计数，适用于原生 Windows、Linux 和 macOS。在项目虚拟环境中执行。

```bash
python -c "print('first'); print('second')" | agent-dispatch submit --stdin --key pipe-count
```

外部直连 API 也支持管道方式，保留固定绑定或 `--registry`、`--pool` 和 `--capability` 等授权参数。建议宿主直接向子进程写入 UTF-8 字节，避免 shell 转码。不要把个人正文放进命令行参数。原生 Windows 支持本地工具、管道、直连 API、后台回收和受限工作区文件与视觉读图快照（`--workspace` / `vision`）；依赖 POSIX 文件描述符的资料继承与受管 CLI 进程控制请使用 WSL。

## 2. 外部执行配置

绑定文件具有执行权限，必须由操作者提供和审查，不接受模型输出生成的命令或服务器地址。跟踪的示例均不可直接用于真实服务。将个人副本保存在已忽略的 `profiles/` 下。按需要选择一种绑定。

- [API](../examples/api.binding.json) 使用完整的 Chat Completions URL。仅接受 HTTPS 或本机回环 HTTP。通过 `key_env` 引用 Bearer 环境变量。默认单轮非流式，可按绑定启用[流式监督](11-supervision.md)，禁用代理、重定向与自动跟随工具。仅接收正常停止的文本。响应体上限 1 MiB，交付文本上限 64 KiB。保存请求模型与返回模型，两者可能不同。
- [CLI](../examples/cli.binding.json) 使用固定绝对路径和参数数组。接受标准输入中的纯文本，标准输出只写交付文本，退出码 77 约定为需要授权。交付上限 64 KiB。默认使用独立临时 HOME、TMPDIR、工作目录与精简环境。通过 `env_names` 显式传递所需变量。检测到原样回显会丢弃正文。不会过滤所有变形或编码后的敏感内容。仅用于可信、已限定工具权限的程序。临时目录无法阻止程序访问其他文件、联网或脱离进程组。
- [会话预设](05-sessions.md) 适合已安装的 Codex 和 Claude Code。它将 CLI 绑定中的 `env_names` 替换为 `session`，只接受可执行文件路径，内核生成固定参数。使用 `setup` 可固定空状态或继承策略。选择继承时另传 `submit --context`，详见[向导](05-sessions.md)。原有两类 CLI 仍支持相对路径 `preferences`，不与新模式混用。通用绑定禁止从环境传入 HOME、CODEX_HOME、CLAUDE_CONFIG_DIR、XDG 与其他受保留的状态路径。
- 各类绑定都要显式声明模型、超时秒数、池名、允许并发和累计尝试上限。配置固定后只存绑定摘要和必要标识，运行时重新核对。摘要不锁定环境变量内容、可执行文件字节或供应商的实际路由。
- `doctor --binding` 只检查环境变量或可执行文件是否具备启动条件。额度是否充足、模型是否可用、CLI 是否兼容都需要独立验证。

### 可选的模型发现

执行 `"$D" discover --binding profiles/api.local.json` 会按端点选择目录读取方式。标准兼容 API 使用原凭据，将末尾 `/chat/completions` 替换为 `/models`，同源 GET 一次，响应上限 1 MiB、4096 项。禁用重定向，不跟随服务返回的分页链接。百炼、硅基流动、OpenRouter 和手填服务的例外及建单前的 `discover --provider` 见[供应商接入](07-providers.md)。

`configured_model` 是原手填值，`models` 是去重后的 ID。标准兼容目录明确标明还有下一页时，返回 `incomplete_catalog` 和空清单。按 `error` 区分失败和真正的空目录。目录中的名称不代表授权、能力或额度。余额 `quota` 保持 null。模型名属于外部输入，改动可信绑定前须由操作者审阅。

### 建单与验收

以下按 API 模板给出操作顺序。先准备自己的绑定并确认可发送的数据。切换成 CLI 时使用对应的文件和路线 ID。

```bash
B=profiles/api.local.json
"$D" doctor --binding "$B"
"$D" submit --workspace examples --brief brief.txt --key trial-1 \
  --profile examples/profile.json --capability summarize \
  --pool demo-pool --route mock-api --binding "$B"
```

把返回的任务 ID 赋给 `JOB`。只有接下来的 `run` 才启动外部执行，可能产生实际费用。

```bash
"$D" run "$JOB" --binding "$B"
"$D" inspect "$JOB" --show-artifact
```

用 `--acceptance examples/acceptance.json` 可固定[本地 JSON 检查](11-supervision.md)。完整根值完全匹配可通过，局部条件通过后仍需复核。没有预设答案的外部候选进入 `review`。默认检查只返回状态与证据，显式取回的正文始终按不可信数据对待。检查候选后，将同一份产物的 `artifact_sha256` 赋给 `SHA`，选择 `review "$JOB" --accept "$SHA"` 或 `review "$JOB" --reject "$SHA"`。也可在建单前用 `--expect-sha256` 指定独立已知答案，按 UTF-8 原文精确比较，换行也计入。

只有外部任务明确可安全重放时，才能在提交时加 `--retry-on-reject`。它允许空交付、摘要或 JSON 验收不符时使用同一绑定再试一次。第二轮单独预留。额度池忙时任务仍待执行，额度耗尽时保留失败记录。异常、超时、人工拒绝和不确定操作均不自动重试。

## 3. 回收与恢复

| 状态或命令 | 处理方式 |
| --- | --- |
| `receipt ID`、`wait ID@版本` | 获取紧凑证据或仅等待有事件变化的工单，不启动执行器。详见[操作指南](11-supervision.md) |
| `list`、`inspect ID` | 查看最近任务、各次尝试、上游声明、工具回执字段、摘要与独立验收事件。当前纯文本执行器没有工具回执时返回 null |
| `pending` | 用 `run ID` 显式执行。当前没有常驻队列消费者 |
| `cancel ID` | 排队或复核中可以取消。运行中标记 cancelling，等待适配器观察停止信号 |
| `recover` | 将超过执行超时加 5 秒宽限期且仍无回执的任务隔离为 uncertain，拒绝迟到的写入 |
| `uncertain` | 外部操作可能已发生。先按原尝试核对进程、供应商记录与副作用。不得盲目重发 |
| `resolve ID --confirmed-stopped ATTEMPT_ID` | 核实已停止且已对账后，按原尝试 ID 关闭为 failed，释放并发槽，保留消耗。不会将未知结果认作已验收 |
| `pools` | 查看每个池的并发占位 held、累计预留 reserved_total 和本地上限 |
| `quota POOL` | 查看该池可选的时效快照。显式未知、到期和预留不足会阻止新的认领，固定路线同样受限 |
| `ledger ID` | 导出已终结且有真实尝试的 UAEK v1 账本。未开始即取消没有可导出的尝试。API 输入包含缓存，无法拆分时留空。CLI 调用次数、费用与未测用量保持未知 |

同一库中，池首次预留时固定 `max_parallel` 与 `max_attempts`。后者按执行尝试计数，包含失败和返工，当前无周期重置。不同绑定对同名池给出不一致上限将被拒绝。该约束无法计量 Agent 内部请求次数、其他数据库和绕过调度器的支出。

退出码 0 表示所请求的管理操作成功，或运行已验收。1 表示预演无候选、预检未就绪或运行未验收（包括待复核）。2 表示配置、参数或状态冲突。自动化应优先读 JSON 的 state、reason 和 error。
