# 本周做了多少，哪些节省能核实

`savings` 有两种用法。日常看最近用了多少 Token、修复和接管了几次。要知道比主模型独做少用了多少，提供事先安排的三组对照清单。两种用法都只读现有 v5 任务库，不启动模型、不查余额、不上传统计，也无需开启研究反馈。

## 看日常活动

在已有执行记录的项目里运行。下面三条分别查看默认七天、今天和最近三十天。

```bash
agent-dispatch savings
agent-dispatch savings --days 1
agent-dispatch savings --days 30 --json
```

时间按本机自然日计算，含今天，范围 1 至 3,660 天。以每次尝试的启动时间入账，与 [tokens](42-tokens.md) 一致。可在命令前加 `--project DIR` 或 `--db FILE` 指向其他本机任务库。

- **任务数**只计期间有执行尝试的任务。同键重连不会多算。普通工单的重试合并为一项，组合计划按计划和分片合并首次执行、返工与接管。工作流节点分别计数，不能把它们当作独立工程。未启动、保留给主模型且没有执行记录的任务没有计入。
- **结果**按每项在窗口内的最后尝试归类。独立首过需要首次提交就通过核验，排除人工审批、[本地 JSON 修复](54-json-repair.md)、模型返工和接管。最终核验通过包含已通过的恢复结果，按最终的本地工具、API 和 CLI 分列。人工批准、失败、取消和待定另列。昨日失败今早返工通过，今天只计返工的实际用量，仍不会记作首过。
- **恢复**分别记录本地修复、模型返工、主模型接管和无进展或思考超限。返工、接管列的是尝试次数，`verified_after_retry`、`verified_after_takeover` 给出对应的最终通过数。失败、返工、修复可以重叠。思考超限只能证明到达本地配置的阈值，无法推算上游少扣了多少。
- **用量**含未通过、取消、返工、接管和探测。探测只计入尝试及用量，不计任务或恢复次数。任一外部尝试缺少可信读数时，`usage.total_tokens` 为 `null`，可另看已知小计和计量覆盖度。计量完整的本地工具单独执行消耗 0 个模型 Token。

`--json` 输出 `agent-dispatch.savings/v1`。日常模式为 `mode=activity`，`comparison=null`。任务库只记录已执行的路线，无法从中得知另一条路线在同一项工作上的实际用量。只需要按型号查看执行器用量时用 `tokens --days 7 --by-model`。

## 对照三组实际交付

沿用 [delivery 清单](51-delivery.md)和[格式示例](../examples/delivery.json)。A 由主模型独做，B 由宿主逐项指定执行器，C 自动委派。各组用相同输入和完整验收条件。下例中的清单、别名和路径均需换成对应的本机记录。多个库的别名由命令行指定，同一库可只用全局 `--db`。

```bash
agent-dispatch savings --manifest cohort.json \
  --queue solo=solo/jobs.sqlite3 \
  --queue direct=direct/jobs.sqlite3 \
  --queue automatic=automatic/jobs.sqlite3
agent-dispatch --db shared/jobs.sqlite3 savings --manifest single-queue.json --json
```

`--manifest` 与 `--days` 互斥。对照模式 `mode=comparison` 只输出整份清单的汇总。逐题核查请用 `delivery`。

| 读数 | 计算口径 |
| --- | --- |
| `total_tokens` | 全组有凭据的执行、失败、返工、接管、补做、协调和复核总量 |
| `main_model_tokens` | 每题以 A 的核实型号为准，逐次累加使用该型号的全部尝试。更换客户端、执行角色或池后，同名型号仍计入 |
| `total_tokens_delta`、`main_model_tokens_delta` | C 减对应基准，负数表示少用，正数表示多用 |
| `reduction_ratio`、`main_model_reduction_ratio` | 用相应的合计差额除以基准合计后取反。基准为 0 时保留差额，比例未知 |

`C_vs_A` 和 `C_vs_B` 分开判断。只要一题在对应两组中有交付未通过、计量不全、执行身份缺证或只有保留宿主的声明，就不计算整对的节省。宿主辅助工作仅在确实没有模型调用时声明 `host: "script"`。不能把缺失读数、预估、队列外的未测用量或手动放行当作节省。型号按核实后的字符串精确匹配，无法穿透不同供应商的同名型号或别名。A 没有可核对的模型身份时，主模型用量未知。

这些比率只适用于清单中的同题交付，未包含未列入的校准、日常对话和人工时间。不能据此推断实际扣款和长期收益。

## 本机复现

```bash
uv run --no-sync python integrations/savings_rehearsal.py
uv run --no-sync pytest -q tests/test_savings.py tests/test_tokens.py tests/test_delivery.py tests/test_cascade.py
```

[演练](../integrations/savings_rehearsal.py)用真实 CLI 访问本机回环模拟服务，隔离三个临时任务库。五次校准、三题各三组执行和两次额外复核共 16 次请求。反复查看报告不会增加请求或改写任务库。

第一题模拟 A 用 200，B 用 60 并在本机修正一个尾逗号，C 用 60 再花 40 复核。故 C 比 A 总量少 100、主模型少 160，比 B 总量多 40。加入第二题的缺测复核或第三题的错误答案后，整组比较均须返回不可比。上述数值用于检查算法，全部是合成样本。
