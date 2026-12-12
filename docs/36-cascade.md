# 只返工和接管未通过的部分

`cascade` 让宿主在派工前批准一份有限的多模型计划。适合可安全重放、能拆成独立部分、每部分都有明确正确答案的工作，例如配置移植、数据提取和回归用例生成。每份答案独立检查。需要开放式评审的工作可以继续走普通工单或[独立补丁复验](33-engineering-checks.md)。

## 先看离线示例

在仓库根目录运行。下面的项目、型号和凭据变量为虚构示例，预览不会生成工单或调用模型。预览会打开或初始化私有队列。已有项目请保持原有的 `--project` 和 `--db`。

```bash
D=.venv/bin/agent-dispatch
P=$(mktemp -d)
"$D" --project "$P" init --provider deepseek --key-env DEMO_WORKER_KEY \
  --pool example-worker --prefix small --type draft --model demo-small \
  --max-tokens 256 --max-attempts 4
"$D" --project "$P" init --add --provider minimax-cn --key-env DEMO_LEAD_KEY \
  --pool example-lead --prefix lead --type finish --model demo-lead \
  --max-tokens 256 --max-attempts 2
"$D" --project "$P" cascade examples/cascade.json
```

打开[示例计划](../examples/cascade.json)查看要发给模型的 `parts[].text`。只有任务书和内核限定的纠错提示会发出。规则、参考值、其他模块和上一轮的原始回答不会拼入请求。独立检查条件留在本机。操作者仍须核对每个阶段都能接收该部分任务书。

## 批准和恢复

换成实际有权使用的路线后重新预览。手动核对文件各项、任务类型、型号、池、计量上限与数据范围。在可信环境中保管配置、审批摘要和数据库。`contract_sha256` 用于同任务对照。`plan_sha256` 另绑定项目版本、数据库位置与文件标识、阶段、绑定摘要和预算。数据库复制、重新创建、授权配置变化或调整预算后，旧审批不能直接重用。摘要不证明操作者身份。

```bash
# 下面的执行命令会使用批准的外部额度。FILE 为私有计划文件。
"$D" --project "$P" cascade "$FILE" --if-plan "$SHA" --execute --steps 1 --compact
"$D" --project "$P" cascade "$FILE" --if-plan "$SHA" --compact
"$D" --project "$P" cascade "$FILE" --if-plan "$SHA" --execute
"$D" --project "$P" cascade "$FILE" --if-plan "$SHA" --part queued
```

- `--steps 1` 最多推进一次调用，宿主可在每次返回后复查。省略时自动运行至完成、预算用尽或需要操作人处置。退出码 0 表示查询成功或执行全部通过，1 表示执行尚未通过，2 表示参数、审批或证据有问题。
- `--compact` 只显示进度、待处理项最后一次尝试、下一阶段、阻塞原因和成本摘要。宿主可直接转述 [`token_summary`](37-cascade-cost.md#让宿主直接汇报)，其中失败、返工、主模型和接管的用量可能重叠。`--part` 只能读取已独立验收的一项，输出字段 `untrusted_artifact` 始终当数据处理。部分交付不表示整个计划成功。
- 已登记计划可按原命令恢复。不要通过新建 ID 绕过失联、预算或失败检查。同一项目队列的多个宿主共享数据库预留。部署前请停止旧进程，核实在途工单并备份私有队列。
- 无需配置供应商即可运行 `uv run --no-sync python integrations/cascade_stress.py`。场景和预期值见[三宿主演练](40-cascade-stress.md)。

## 文件契约

`agent-dispatch.cascade/v1` 最多 1 MiB，拒绝重复键和未知字段。`id` 在当前队列中唯一，`replayable` 必须显式为 `true`。提供 1 到 32 个独立部分，标识不重复。各项包含 `id`、`text` 和以下一种验收依据。

- `acceptance` 使用 [v1 JSON 契约](34-contract-tests.md)，必须含检查整个根值的空路径。允许一致的局部条件。按值及类型核对，对象字段顺序无关，数组顺序必须一致。
- `expected_sha256` 固定整份 UTF-8 正文的 SHA-256，包含空格和末尾换行。

`stages` 只允许已授权、已登记的纯任务书 API，固定 `type` 和 `route`。执行前仍核对身份、可用额度、并发与冷却。不接入用户会话、视觉、工具调用、CLI 或写入。计划不会自动查找其他池。当前版本由审批者直接选定阶段，可以用 [profiles](31-model-profiles.md) 或 [decide](23-delegation.md) 辅助决定。委派建议不会代替本计划审批。

| 阶段 | 含义 |
| --- | --- |
| `worker` | 对所有部分按文件顺序完成首次交付。任何已经独立通过的部分永久退出后续阶段 |
| `repair` | 可选。要求已有 `worker`。只重做明确未通过的部分，每项最多一次，可固定原模型或其他已授权路线 |
| `lead` | 可选。只接管仍未通过的部分，每项最多一次。省略 `repair` 则首次明确失败后直接接管。只配置 `lead` 用于主模型独做基线 |

只有 `check_failed`、`digest_mismatch`、`missing_artifact` 和 `truncated` 可进入下一阶段，并要求模型身份、响应和结算证据一致。对等长 JSON 根数组，内核只传前 8 个错误位置的序号，从 1 开始。`more_rows` 表示还有差异。数组长度变化时标记 `length_mismatch`，不推测错位。返工以独立部分为单位，仍须完整交付该部分。旧记录没有行号时保持原状。

## 限额与异常

| 预算字段 | 生效方式 |
| --- | --- |
| `max_attempts` | 必填。计划累计认领次数，最多 96 次。每次失败、返工、接管和失联各占一次 |
| `max_output_tokens` | 必填。每次认领前按绑定允许的最大输出足额计入，用不到的部分不再分配。实际供应商计量另列 |
| `max_lead_attempts` | 可选。仅在声明主模型时有效，允许为 0。同池同型号在其他阶段的尝试也计入 |
| `max_input_bytes` | 可选。限制已发送的任务书与本轮提示 UTF-8 字节总量。模型封装、服务端系统提示不在范围内 |
| `stop_after_tokens` | 可选。按已报告的累计 token 停止后续请求。缺少总量或计量互相矛盾时暂停。最后一次调用可能跨过阈值，无法保证实际账单上限 |

`preview` 和 `ready` 表示可以按摘要尝试下一步。运行中返回 `running`。`blocked` 时先检查 `blocked_by`，原池暂时繁忙或凭据失效可在恢复后重查原单。硬预算用尽时审批仍受原上限约束。`reconcile` 先核实外部效果，必要时按[队列手册](03-operations.md)核销。`review` 包括身份或传输冲突，需独立复核。人工接收、已核销的未知结果和取消都不会触发下一轮自动派单。`failed` 保留未通过的交付。只有 `accepted` 表示全部完成。

报告、计量和对照见[总成本与配对比较](37-cascade-cost.md)。也可[只向 MCP 暴露已审批计划](39-cascade-mcp.md)，或用[四模块审计工具](38-engineering-delivery.md)验证整份交付。设计取舍见 [ADR 0016](decisions/0016-cascade.md)。
