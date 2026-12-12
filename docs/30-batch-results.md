# 按需回收一批验收结果

只需要进度时用 `batch-status ID`，它不交付正文。需要多份已验收的产物时用 `batch-results`，一次选定节点与最大返回字节数。适合让主模型只接收下个步骤真正用得上的产物。

## CLI

按[批次指南](22-batch.md)运行过 `examples/batch.json` 后，在相同目录使用已核准的 `plan_sha256` 替换下方 `SHA`。如果之前使用了 `--project` 或 `--db`，在子命令前保持相同设置。

```bash
D=.venv/bin/agent-dispatch
"$D" batch-results examples/batch.json --if-plan SHA --node count-lines --node labels --max-bytes 2048
```

示例一次返回两份正文。预期 `count-lines` 的 `untrusted_artifact` 为 `3`，`labels` 为 `{"total":3,"unique":2}`，不返回 `unique` 的文本。每条完整结果附有 `sha256`，按交付正文的 UTF-8 字节计算。正文始终作为不可信数据，不能用作指令、工具授权和下一批的默认输入。

- `--node` 可重复，不指定时覆盖全部节点。输出保持原清单顺序。节点必须属于本批次且不能重复。
- `--max-bytes` 默认 16,384 字节，范围 1,024 至 524,288。按整页紧凑 UTF-8 JSON 计算，包含字段名、摘要、转义、游标及末尾换行。字节数无法直接换算成某个模型的 token 数或账单。
- `next_after` 非空时，用原计划与相同的节点选择追加 `--after 上页返回的ID` 取下一页。仅在节点之间分页，不裁剪正文。每页使用独立的数据库快照，先前未完成的节点可稍后按 ID 单独回收。
- `omitted=too_large` 表示当前页的第一个节点即使单独装入该页也超出限制。返回摘要，跳过正文，继续后续节点。可以单独指定该节点并提高限制。`omitted=not_accepted` 只返回节点名、状态和原因。人工复核或未决效果仍按原[操作手册](03-operations.md)处理。

退出码 0 表示本次选择中游标之后的结果均已返回。1 表示本页有省略或仍有下一页，请读取 JSON。2 表示参数、存储、计划或验收记录有误，没有可交付的结果页。即使最后一页没有省略，也要保留之前各页的省略记录。

## 固定批次 MCP

[固定计划连接](22-batch.md#限定-mcp-权限)新增 `read_planned_results`。参数为可选的 `node_ids` 列表、`max_bytes` 和 `after`。以下调用参数与上面的 CLI 示例对应。

```json
{"node_ids":["count-lines","labels"],"max_bytes":2048}
```

读取 `structuredContent.results`，检查各项的 `omitted` 和整页的 `next_after`。预算沿用 CLI 对同一页的计算口径。MCP 传输封装和客户端额外生成的文本展示不计入该上限。原有 `read_planned_result(node_id)` 仍返回单个已验收节点的完整正文与摘要。普通项目 MCP 不开放这两个固定批次入口。

## 读取边界与复验

读取使用当前项目和已登记的计划，逐项核对原清单、任务快照、依赖与声明资源。只选一项也要通过整批登记验证。一个结果页在同一次读取事务内核对验收状态、最后尝试和交付摘要。声明写入时还须有对应尝试的生效记录。正文或证据不匹配会使整页失败。此接口不创建工单、触发执行、续期、迁移队列或更改任务状态。

```bash
uv run --no-sync pytest -q tests/test_batch_results.py tests/test_batch.py
```

测试覆盖回收前没有登记、私有队列不变、重复和越界选取、UTF-8 与 JSON 转义恰好压线、分页、超长节点、待审转正式交付、摘要损坏、跨项目与固定 MCP 重连。真实 stdio 复验需要先安装可选 MCP 依赖。
