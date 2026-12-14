# 批量派工与断线恢复

主模型明确拆分任务、指定依赖和验收条件。批次共用现有项目和工单库，多个宿主须指向同一份本机数据库。测试机各自独立，不能合并声称账户全局限额。

## 第一次运行

在仓库根目录运行以下纯本地示例，先查看三项输入摘要、额度池、允许尝试次数、执行方式和依赖。

```bash
D=.venv/bin/agent-dispatch
P=$(mktemp -d)
"$D" --project "$P" init
"$D" --project "$P" batch examples/batch.json
```

将输出中的 `plan_sha256` 替换到下面的 `SHA` 处。两项只读任务可以并发，末项只在两项都通过后启动。此例第三项的输入已经给定，用于演示依赖控制。不会自动拼接上游产物。

```bash
"$D" --project "$P" batch examples/batch.json --if-plan SHA --execute --workers 4 --wait 5
"$D" --project "$P" batch-status guide-check
```

预期 `accepted=3` 且 `attempts=3`。同一命令断线后可再次执行，已验收任务保留原 ID。退出码 0 表示全部验收或预览成功，1 表示仍有未验收节点，2 表示参数或校验错误。`--workers` 为 1 至 32，`--wait` 为 0 至 300 秒。等待期限从执行开始计算，限制无任务可运行时继续候补的时间，已发出的请求仍按执行器自己的期限回收。失败或取消的前置会阻断依赖分支，其他分支继续。可以使用普通工单取消命令。重连请用原批次命令，不用单任务入口抢占节点。

0.4.0 支持[多池轮转和紧凑进度](28-pool-scheduling.md)。需要产物时可[按节点回收](30-batch-results.md)。例如只读最后一项，命令如下。

```bash
"$D" --project "$P" batch-status guide-check --compact
"$D" --project "$P" batch-results examples/batch.json --if-plan SHA --node labels --max-bytes 2048
```

## 编写清单

[样例](../examples/batch.json)为 UTF-8 普通文件，最大 2 MiB。顶层固定 `schema=agent-dispatch.batch/v1`、`id`、`tasks`。每批 1 至 64 项，不允许未知字段、重复 ID、环或缺失依赖。

| 节点字段 | 用法 |
| --- | --- |
| `id`、`type`、`text` | 批内唯一名称、项目已授权能力、独立任务书。队列保存正文，请放在私有目录 |
| `after` | 同批前置 ID 列表，全部 `accepted` 才能继续 |
| `route` | 可选指定授权路线。预览选择后，确认时核对项目版本与计划。登记后检查额度、冷却与授权，保留原路线和池 |
| `reads`、`writes` | 各至多 32 个逻辑资源名，如 `module/src`。以斜线分段，ASCII 字母数字、下划线或连字符开头，后续可带点，不能以点结尾。每段最多 64 字符，全名最多 256。忽略大小写，不可在两表中重复 |
| `acceptance`、`expected_sha256` | 外部任务可嵌入[完整 JSON 验收对象](11-supervision.md)或给定预期 UTF-8 正文的 SHA-256。二者互斥。无完整条件时外部结果仍需复核 |
| `retry_on_reject` | 仅明确可重放的外部只读任务可允许一次定向返工。效果不明时禁止自动重放 |
| `policy` | 可嵌入[委派估值对象](23-delegation.md)。指定 `objective=total_tokens` 时会把独做、主模型、执行器、预计总量和差值固定在计划摘要内。实际用量用 [tokens --batch ID](42-tokens.md) 复查。外部任务必须同时有验收条件。建议保留主模型时，整批在建单前停止，宿主接回该项后另行核定计划。省略时使用项目原有授权和选路逻辑 |
| `context`、`continue_from` | 仅用于明确获准的继承任务，二选一。后者引用同一项目版本、能力和绑定下已验收的受管 CLI 工单 ID。核对原产物、最后一次尝试的摘要和已知模型身份，把原上下文、原任务书和标记为不可信的回答交给新进程 |
| `effect_key`、`baseline` | 只有声明写入才填写，分别为全库唯一的目标意图键和目标当前基线的小写 SHA-256 |

预览检查可用性但不预留。计划摘要覆盖清单、项目、队列库身份、选路、输入、检验和绑定，登记时一次性写入。重连仍须使用原队列库，并核对已存任务书、检查、资源及依赖。换库、移动或替换数据库文件、缺少库身份的旧计划均不能沿用批准（`stale_batch_plan`）。可用 `batch-status` 和工单回执核对旧记录；需要迁移时先核对旧工单与外部效果，不要以新批次重新发出未确认的动作。同一批次 ID 不能替换清单，项目版本变化后须核对历史工单。禁止以新键重发尚未确认的效果。继承会增加输入与私有存储，受原上下文上限约束。这里续接的是显式文本记录，不会恢复远端工具进程、桌面会话或其权限。

## 处理阻塞

- `pool_busy` 时按短期候补票先后竞争同池容量。票在 4 秒未续后失效，票本身不消耗预算。等待期间有退避。认领、核查资源、预留在同一 SQLite 写事务内完成。
- `pool_exhausted` 时先核对原池，再由有权操作者决定是否用 [extend-pool](06-routing.md) 追加。时效窗口过期需要新观测。冷却、外部效果未决和权限撤销不会被续期覆盖。
- `resource_busy` 表示相同资源或祖先与子孙资源中至少一方在写。正在执行、取消中、待审或效果未知的节点仍持有声明。范围仅覆盖同库已声明资源。名称无法识别路径别名、硬链接、外部客户端或未声明的写入，执行器仍需自行落实最小权限和真实隔离。
- `stale_baseline` 表示相交写集上的相同基线已有生效记录。重新读取目标、重新核定差异和新意图后再派工。

## 外部写入和确认

只允许本机明确指定的 `custom` 或 `custom-curated` CLI 绑定，不能用 `policy` 自动挑选写入方，不能开启返工。标准输入任务书包含 `instruction`、`writes`、`baseline`、`effect_key`。目标侧应核实真实基线、限制写集并按键去重。执行器输出、目标回执和是否验收分别记录。成功交付也进入 `review`，丢失回执等情况进入 `uncertain`。

操作人先查询独立目标系统，核对键、基线、结果和最后尝试，保留原始回执并计算其摘要。仅在确实生效时使用 `applied`，已确认没有生效才用 `absent`。仍然未知时不要确认。

```bash
agent-dispatch confirm-effect JOB --attempt ATTEMPT --effect-key KEY --receipt-sha256 SHA --outcome applied
```

确认命令仅登记操作人的声明与摘要，不调用目标。随后按[工单操作](03-operations.md)对候选 `review` 或对未决任务 `resolve`。只有已确认生效的待审候选才允许接受。核销未决尝试保留失败，不自动重启。接入真实业务系统前还需验证其按键查询和原子约束。

## 限定 MCP 权限

```bash
"$D" --project "$P" mcp-config --type count --type unique-lines --type json --batch examples/batch.json --if-plan SHA
```

宿主只得到 `run_planned_batch`、`inspect_planned_batch`、`read_planned_result(node_id)` 和 `read_planned_results(node_ids, max_bytes, after)`。仅支持操作者固定的 `local` 和 `brief` 范围且不声明写入。不能临时建单、指定文件、读取其他批次、确认效果或修改预算。已验收产物返回前再核对摘要，内容仍视为不可信。需要评估新的委派时另用普通项目连接或 CLI。

参见[设计决策](decisions/0012-batch-scheduling.md)与[双宿主测试](26-batch-stress.md)。
