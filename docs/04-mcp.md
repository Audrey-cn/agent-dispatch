# MCP 标准输入输出接入

如果宿主只需要处理预先核准的多阶段计划，见[固定计划 MCP](39-cascade-mcp.md)。该模式不开放通用派单和审核接口。

使用 Mirage 0.5.15 及以上桌面包时，可从[调度面板](58-mirage.md#在-mirage-管理其他-agent-的派工)选择项目，直接接入项目服务。只需对话指令的客户端可用同一项目命令。桌面包已包含这些能力。下面的安装步骤适用于单独部署。

基础 CLI 没有运行时依赖。需要 MCP 时在仓库中执行下列命令，安装可选 SDK。

```bash
uv sync --locked --extra mcp
uv run --no-sync pytest -q tests/test_bridge.py tests/test_registry.py
```

有执行记录的普通回执、已登记的批次进度和组合派工摘要带有 [`token_summary`](42-tokens.md)。转述对应范围的最近一份，避免重复累计。项目 MCP 可将 `objective` 设为 `total_tokens` 预估委派收益。未开放全库统计工具。

## 已初始化项目

`agent-dispatch mcp-config` 输出 stdio 配置，宿主以 `serve` 启动。默认包含本地类型和已授权的普通任务书类型，排除视觉。用 `mcp-config --type count --type json` 可固定只开两个本地工具。连接后无参数调用 `dispatch_info` 列举能力，再用 `{"capability":"count"}` 检查单个类型。项目版提交需要显式类型，如 `{"capability":"count","key":"trial-1","text":"first\n\nsecond"}`，其余工具与下表相同。修改项目授权后重启服务。服务仅使用进程获得的凭据，不会把密钥写进配置片段。详见[项目接入](18-agent.md)。

普通项目服务还提供 `check_delegation(capability, policy)`，只为已暴露的任务类型做[委派估算](23-delegation.md)，不授予执行权限。

要把宿主限定在一份事先核对的只读批次，使用 [固定批次模式](22-batch.md#限定-mcp-权限)。通过 `mcp-config --batch FILE --if-plan SHA` 生成独立配置。此模式仅开放 `run_planned_batch`、`inspect_planned_batch`、`read_planned_result` 和 `read_planned_results`，不能另行提交普通工单。运行和进度检查可传 `{"compact":true}` 查看[按池汇总](28-pool-scheduling.md)。[批量回收](30-batch-results.md)可以指定节点、字节预算和游标。不要同时向同一宿主提供权限更宽的连接。

## 固定能力或受限资源库

宿主启动项目虚拟环境内的 `agent-dispatch`，参数为 `--db`、私有 SQLite 文件绝对路径、`mcp`。请在宿主配置中使用本机绝对路径。服务通过 stdio 通信，不监听网络端口。基础版 `uv sync --locked` 可能移除可选依赖，启用 MCP 的环境继续使用带 extra 的命令。

默认只开放本地非空行计数。先用下面的调用顺序验证。

| 工具 | 输入示例 | 结果 |
| --- | --- | --- |
| dispatch_info | `{}` | 固定能力、额度池与复核要求，当前预计的路线和模型。CLI 还返回客户端、会话策略和可选偏好摘要 |
| submit_task | `{"key":"trial-1","text":"first\n\nsecond"}` | 只保存文本并返回 task_id。继承模式另需 context 字符串 |
| start_task | `{"task_id":"返回的ID"}` | 返回认领回执或原单等待状态，`pending` 时尚未启动，按 revision 继续等待。[后台说明](12-background.md) |
| run_task | `{"task_id":"返回的ID"}` | 等待一次任务运行，返回摘要 |
| inspect_task | `{"task_id":"返回的ID","include_artifact":true}` | 取回 untrusted_artifact，本地示例为 2 |
| wait_tasks | `{"after":{"返回的ID":1},"timeout_seconds":15}` | 按各自的 revision 合并等待最多 32 单，超时不执行、不重放 |
| cancel_task | `{"task_id":"返回的ID"}` | 请求取消，仍须核对最终状态 |

服务重启后可用原数据库与相同绑定取回任务。调用方不能通过工具传入文件路径、命令、目标地址、额度池、返工许可或审批结果。仅使用单条外部路线时，操作者启动服务时同时指定 `--capability`、`--profile` 与 `--binding`。默认外部候选进入 review，由独立验收方使用 CLI 核对。操作者可在启动时用 `--acceptance FILE` 固定检查，完整根值一致时可自动通过。宿主应在派工前展示执行方与额度池，在确认交付前检查状态。

也可以使用[已登记资源](06-routing.md)。用下列参数启动后，调用方只允许在指定池中按固定能力和资料范围派工。默认使用静态顺序，只有操作者可以在启动时加 `--adaptive`。

```bash
.venv/bin/agent-dispatch --db profiles/practice.sqlite3 mcp \
  --registry profiles/resources.local.json --pool demo-pool --capability summarize --scope brief
```

`dispatch_info` 返回当前首选，暂无合格者时路线为 null。预览不会占位。`submit_task` 建单时重新筛选，宿主要在 `run_task` 前核对实际锁定的路线与模型。资源登记文件变更后，旧服务拒绝新的预览、提交与执行，需要重启。原授权内的查询与取消仍可用于收尾。已有运行不会自动中止。额度策略保存在同一数据库中，认领时再次检查。

返回的[紧凑回执](11-supervision.md)包括 `revision`、`next_action` 和逐次证据。使用 `wait_tasks` 时把每张任务最新收到的 `revision` 传给 `after`，初次用 0。等待 0 到 30 秒。批次内混入越权任务会整批拒绝。预算变化不增加事件版本，冷却结束后主动 `inspect_task`。等待期间需要已有执行者，服务不会自动启动后台任务。

当前面向同一信任域的本地宿主。持有任务 ID 且使用同一绑定的 MCP 客户端能访问该任务。它不能直接操作 CLI 来源的工单。不要把共享库当作多租户权限隔离。中断客户端等待无法证明外部操作已终止，按[恢复流程](03-operations.md)处理。

[会话预设和精选偏好](05-sessions.md)由操作者在启动时固定。MCP 调用方无法通过工具改选偏好文件或恢复原生会话。[供应商配置、模型发现和额度查询](07-providers.md)只通过操作端 CLI 显式触发。

先查询 `dispatch_info`。当 `context_required=true` 时，宿主必须把本次完整会话以 `submit_task(key, text, context)` 的第三个参数传入。该参数接收正文，不能指定路径。会话原文随任务明文保存在本机，执行时发给已绑定的接收方，可能增加上下文占用。其他模式禁止附带此参数。调用方不能从 MCP 改变继承策略。拒绝缺失、空白、超限或无权传入的会话。
