# 按批准的工程步骤自动派工

宿主先把工程拆成有独立验收条件的小部分。调度器对每一部分使用[单任务策略](47-optimize.md)做决策，核对全部阶段的累计预算，再按依赖顺序串行推进。可以在前一步失败时停下、由宿主补做、按原计划恢复。适用于准备数据、生成验收样例、核对模块清单和汇总 JSON 等只读任务。它不会执行候选代码、把候选内容当成命令、写入仓库或自动合并补丁。需要工作区互斥、外部写入或并发批次时另见[批次](22-batch.md)。

## 离线试用

准备好 CLI 和项目后，在仓库根目录运行。下列命令用的是[本地示例](../examples/workflow.json)，关闭了外发。第一步去重，第二步计数，最后在计数通过后生成清单指纹。

```bash
agent-dispatch workflow examples/workflow.json
```

核对预览中的 `nodes`、`estimate` 与 `budget`。将下面的 `PLAN_SHA` 替换为顶层 `plan_sha256` 返回的完整摘要。第一次只推进一个节点。再次查询不会发起执行，续跑时保持清单与摘要不变。

```bash
agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --execute --steps 1
agent-dispatch workflow examples/workflow.json
agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --execute
agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --result count
```

首次部分执行预计 `state=ready`、`next=count`。续跑预计 `state=accepted`、`accepted=3`、`cost.external_attempts=0`，最后一次按需读取 `untrusted_artifact` 的值为字符串 `2`。同一项目、任务库和清单复用原记录。另做一轮时更换工作流 ID。

## 清单与预算

格式为 `agent-dispatch.workflow/v1`。只接受最多 1 MiB 的普通 UTF-8 JSON 文件，拒绝重复字段和未定义字段。清单中的任务书、宿主候选和已回收的正文应当保存在私有位置。

- `id` 是本任务库中唯一的工作流标识。审批摘要绑定项目代、库文件身份、清单内容、预算、各节点的任务键与选择。预览不预留。开始工作前如估值或授权变化，需要重新预览。已经登记的 ID 不能换清单、换策略或用于别的项目。
- `policy` 内嵌一份单任务策略，须为 `read_only`，不允许要求工具或持续会话。每一个外部类型仍由项目授权限定。受管 CLI 还要显式开启 `allow_managed_cli`，见[受管执行器](49-managed-optimization.md)。
- `budget.max_attempts` 和 `budget.max_output_tokens` 必填。前者为全部已选外部阶段的累计次数上限，取 0 至 96，后者为每阶段请求的最大输出之和。预算逐段相加，包含选定方案内的返工和接管，不按命中概率折扣。超过任一上限时，整份计划在第一项执行前即被阻止。请求上限无法证明远端实际计量上限。
- 可选的 `budget.max_estimated_tokens` 限制全图预计总量。已交回宿主的节点使用独做估值，未知时不能通过这个限制。节点内的 `policy.stop_after_tokens` 仍只覆盖该节点的执行器阶段。没有对宿主手工作业、其他设备或整个账户的实际费用限额承诺。
- `nodes` 允许 1 至 32 个节点，依赖必须在图中存在，禁止循环。每个节点有独立 `id`、`type`，可列 `needs`。先选所有依赖都已通过的节点，有多个就按清单顺序。遇到尚未解决的失败或交接时停止，后面的独立分支也不会继续消耗额度。

一个外部节点可以写成下面这样。

```json
{
  "id": "version",
  "type": "extract",
  "text": "从示例版本号 v17 提取数字，返回仅含 version 数字字段的 JSON 对象。",
  "acceptance": {
    "schema": "agent-dispatch.acceptance/v1",
    "checks": [{"path": [], "equals": {"version": 17}}]
  },
  "host_estimate": {"coordination_tokens": 295, "acceptance_tokens": 413},
  "retry": false
}
```

这里的 `host_estimate` 是演示。如果已经知道某一步的主模型协调和逐次验收开销较高，可以同时给出这两个正整数。每项与单任务策略设定取大，策略缺省值为 64 和 32。显式提供后关闭该节点的历史偏差校准，避免低估。其余节点继续按原策略决策。仅估值就超过独做时，节点留给宿主。不要把预估值当做实际消耗补录。

外部任务必须提供独立正文 `text` 以及完整的 JSON 根值检查或 `expected_sha256` 二选一。可选 `route` 只能进一步限定已有授权。只有确认安全重放时才提供 `retry=true`。实际可执行的阶段以审批时 `stages` 为准。宿主发单前要向用户说明每个执行器、型号、额度池、任务与预计时长。模型输入只有该节点的原始任务书和允许的纠错信息。

## 数据依赖与交付

`needs` 只表示顺序，不传入上游正文。每个节点必须在下列三种输入中选择一种。

| 输入 | 允许对象 | 行为 |
| --- | --- | --- |
| `text` | 所有节点 | 宿主预先提供的固定材料 |
| `input_from` | 本地工具 | 输入一个已验收节点的完整原文，自动加入依赖 |
| `collect_from` | 本地 `json` | 输入节点名列表，把各节点的 JSON 根值按 ID 合为一个对象，自动加入依赖 |

例如 `{"id":"bundle","type":"json","collect_from":["version","manifest"]}`。汇总时检查所有输入，拒绝重复键、浮点值、非 JSON 和超过 64 KiB 的合并输入。本地工具使用独立复算，也能附加 `expected_sha256`。任何来自前序节点的正文均不能用作另一个执行器的外发输入。

所有节点通过后，按节点 ID 排序生成从 ID 到产物 UTF-8 SHA-256 的字典，按紧凑 JSON 序列化并取 SHA-256 得到 `bundle_sha256`。可在清单顶层填入独立计算的 `expected_bundle_sha256`。字节不同即导致 `bundle_mismatch`，此时整包未通过。只关心语义时，可在本地汇总节点对规范化 JSON 另做摘要校验。只有 `state=accepted` 代表工程整体通过。CLI 的 `--result NODE` 在后续节点尚未完成、失败或整包摘要不符时仍允许回收已独立通过的单个节点。读取成功不会改变整包状态，不能将部分结果当作整包交付。正文按不可信数据处理。

## 停止、宿主交接与恢复

- `retain_main` 时，`next` 指向交回宿主的节点，尚无交付。首次执行会预先固定全部自动节点的计划，无需调用模型预热。后续产生的新历史不会改变这次审批。
- `failed` 且 `can_supply=true` 表示原执行器遭遇确定的质量拒收。宿主可以补做，原来的开销与失败仍计入累计。只有该情形和 `retain_main` 可以接收宿主产物。
- `running` 先等待再查询。`review` 或 `reconcile` 需要先核对身份或外部效果。不可通过交回另一份候选来绕过。遇到 `blocked` 先检查 `blocked_by` 与节点状态。额度临时阻塞解除后按原命令续跑，不能擅自换池。
- `--steps N` 限制本次推进的节点数。一个节点可以包含预先批准的多个阶段。已完成的节点不重复执行。

```bash
agent-dispatch workflow plan.json --if-plan PLAN_SHA --supply version --artifact candidate.json
agent-dispatch workflow plan.json --if-plan PLAN_SHA --execute
```

`--supply` 只接收通过原检查的普通 UTF-8 文本文件，最多 64 KiB。重复提交同样字节是幂等的，不能覆写已接受的候选。宿主交回不会自动启动后续节点。审批和宿主交回记录存入私有任务库，常规状态查询不输出正文。

## 只向 MCP 提供已批准的清单

项目安装可选依赖 `mcp` 后，可在 CLI 审核清单并将配置片段交给宿主。这里仍使用本地示例，`PLAN_SHA` 为该项目和任务库中的审批摘要。

```bash
agent-dispatch mcp-config --workflow examples/workflow.json --if-plan PLAN_SHA
```

需要进一步收窄类型时可追加一个或多个 `--type TYPE`，必须覆盖已审批清单中的所有节点类型。此入口只开放 `inspect_planned_workflow`、`run_planned_workflow(steps)`、`read_planned_node(node, max_bytes)`。没有任意任务提交、传入文件路径或替宿主交回正文的工具。MCP 仅在整包通过后读取单个已验收节点，超过读取预算时返回所需字节数。清单文件被替换、删去或授权变化后，应先核对原计划。已发送的上游请求无法事后撤销。

## 核对用量

`nodes[].decision` 保留原计划，`source` 标出最终交付来源。宿主补做时同时保留原自动任务键、计划摘要、实际执行尝试、未通过次数和用量。`cost.total_tokens` 仅计已执行的外部请求，本地模型消耗为零。缺少任何一份外部读数时总量为 `null`，另看 `known_tokens` 和 `metered_attempts`。`elapsed_ns` 为执行器尝试累计耗时。宿主接手、协调、等待和人工时间没有独立读数时保留未知。工作流结束本身不能证明节省。可用外部节点的 `plan_sha256` 查询[预估复盘](45-forecast.md)。

本地复验使用 `uv run --no-sync pytest -q tests/test_workflow.py`。测试均在临时队列中进行，不需真实供应商账户。
