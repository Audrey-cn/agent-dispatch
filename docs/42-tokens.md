# 一行看懂派工用了多少 Token

如果只记一条命令，用 `agent-dispatch tokens`。它在本机只读统计已有任务库，默认输出一行中文。没有后台进程、托盘、上传或账号查询。宿主在派工结束时可直接转述回执的 `token_summary`，无需再运行全库统计。

## 查用量

在装好 Agent Dispatch 的项目目录执行。直接使用源码时可在命令前加 `uv run --no-sync`。

| 想查的范围 | 命令 |
| --- | --- |
| 当前任务库累计 | `agent-dispatch tokens` |
| 本机今天 | `agent-dispatch tokens --today` |
| 近七天按额度池和请求型号分列 | `agent-dispatch tokens --days 7 --by-model` |
| 本轮工单，包含同单重试 | `agent-dispatch tokens --task ID` |
| 一批工单或一份组合派工计划 | `agent-dispatch tokens --batch ID` 或 `agent-dispatch tokens --cascade ID` |
| 让脚本读取详细统计 | `agent-dispatch tokens --days 7 --json` |

用 `--project DIR` 或 `--db FILE` 时放在 `tokens` 前。默认读取项目目录下的 `jobs.sqlite3`。如果多项目共享这个库，累计值包含所有使用该库的宿主。日历筛选和 ID 筛选可以一起用。`ID` 是对应的登记编号，不是计划摘要。没有执行过的计划预览不会入库。

上一轮[工程试点](41-cascade-pilot.md)的 C 组原始队列，用新命令只读复算得到下面一行。

> 组合计划累计 · 执行器 3,317 Token · 5 次尝试，4 次通过 · 失败 1 次（1,251 Token） · 返工 1 次（1,038 Token）

这里的 5 次是执行尝试。一个模块先失败后通过，会产生两条尝试。**总量已经包含所有失败、返工、接管和探测**。一次返工也可能失败，分项不能再相加。工单、模块或批次能否交付要看独立验收。

## 宿主怎么汇报

- 普通工单在有尝试后，从 `ask`、`resume`、`receipt`、MCP 的运行和查询回执中取 `token_summary`。同一工单每次都是累计快照，轮询时只保留最新一份。
- 批次看 `batch-status ID --compact`，组合计划看 `cascade FILE --if-plan SHA --compact`。固定计划 MCP 能返回相同摘要。任务级 MCP 不开放全库查询。
- 组合计划的 `lead_tokens` 仅在批准的主模型身份可核实时统计，包含该模型在执行或返工阶段的消耗。它已在执行器合计内。宿主对话中的拆分、轮询与复核通常没有写入任务库。
- 宿主能精确给出同一范围内、未计入队列的额外 Token 时，可用 `agent-dispatch tokens --cascade ID --host-tokens 200`。示例的 200 为虚构值。另列自报量，执行器读数完整时才展示合计。本次查看后丢弃，不修改工单或历史。禁止把已经包含执行器的全会话总量再加一次。
- 如果用户要求对比，先核对相同任务和验收条件，再取 [`cascade-compare`](37-cascade-cost.md) 的 `token_summary`。两边都通过且总量完整时可说增减。主模型占用与全部执行器用量分开说。例如真实试点中“两组均通过，派工 2,382 → 3,317 Token，增加 935（39.3%），主模型减少 2,382”。该比较不含队列外的宿主用量。

## 派工前判断

```bash
agent-dispatch decide --type count --policy examples/delegation-total.json --compact
```

这是离线估计。按[总量策略](23-delegation.md)先看授权、质量、额度和等待限制，再把主模型的协调、验收、预期返工与失败接管，加上执行器的首次和预期返工。合计没有严格减少，建议主模型独做。真实用量可能与预估不同。

已有策略可在文件顶层一次写入 `"objective": "total_tokens"`。只想看这次预估时可加 `--objective total_tokens`。旧策略省略此字段仍按主模型用量排序。带总量策略的批次节点会固定预计用量与独做差值，不值得委派时返回 `retain_main:no_total_savings`。普通 `ask` 和已批准计划不会被自动改派。

## 如何核对数字

- **计量范围**　按已认领尝试的开始时间计入本机自然日，含今天，`--days` 为 1 至 3660。起点包含，终点不含。跨午夜的返工按各自开始时间归属。结果采用查询时的最新状态。未认领的任务不计，尚在运行、待复核和待核销的尝试单列。处理进程可能在发出请求前就失败，尝试数不等于实际扣额次数。
- **覆盖度**　优先看 `total_tokens`，有一笔外部尝试缺测就保留 `null`。此时展示已知小计 `known_tokens` 和外部读数覆盖 `metered_attempts / external_attempts`。例如“执行器 Token 总量未知（已知 120，有读数 2/3）”。可靠的零保留为零，完全没有读数时无已知外部小计。无尝试时累计为零并显示“暂无执行记录”。
- **来源**　内置确定性工具使用 0 个模型 Token，不提高外部覆盖率。普通 CLI 没有可靠用量，保留未知。[受管单轮 Claude Code](49-managed-optimization.md)另按 Messages 的未缓存输入、缓存创建、缓存读取和输出四项完整读数相加，缺测不补零。直连 API 只认队列里有效的服务端总量。输入、输出、缓存、思考各自保留读数和覆盖次数。缓存和思考属于子项，不额外相加。直连 API 缺总量时不从分项、字符数、上限或费用推算。存储计数冲突整组剔除，尝试本身保留。
- **JSON**　`agent-dispatch.tokens/v1` 的 `by_stage` 区分普通首次、组合执行、返工、主模型独做、接管和探测。`by_outcome` 按尝试分为通过、失败、取消和待定。组合计划另按独立验收汇报“未通过”，包括已结但尚未通过验收的尝试。这些分类用途不同。`by_model` 按额度池、执行器类型和请求型号分组，`unverified_models` 标出供应商未确认的尝试数。`known` 与 `coverage` 分列每个有效字段的小计及样本数。只有额外提供 `declared_host_tokens` 且执行器用量完整时，`combined_tokens` 才有值。
- **数据边界**　默认摘要不列具体型号和池名。详细模式只返回配置中可显示的标识，不回显模型原文、提示、会话和凭据。全库查询不会读取其他客户端会话、初始化队列、升级数据库、刷新额度或触发研究回流。没有现存任务库时返回 `queue_not_found`，请核对路径。不同服务的分词不一定相同，合计表示回报的 Token 数，不代表金额、算力或订阅扣减。
