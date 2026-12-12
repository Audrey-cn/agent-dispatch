# 在本机修复 JSON 格式，再按原规则验收

模型给出的值都对，却把 JSON 放进 Markdown 代码块，或在最后一个字段后多写了一个逗号。对于允许的纯文本 API 任务，可以在建单时开启 `--repair-json`。调度器先验原文，只有原文不符合 JSON 格式时才尝试一次本地处理。修复本身不发请求，原来的模型调用和 Token 消耗仍照实登记。

## 先预览

项目已授权 `extract`，并有可选的[直连 API](18-agent.md)时，在仓库根目录使用下列示例。示例仅读取本机配置和预算，不建单、不发请求。请先确认选中的执行器、型号、池和超时。模型应能明确回报所请求的型号。

```bash
printf '生成 start、replay、repeat 三个计数，分别对应零次、一次和两次。' |
  uv run --no-sync agent-dispatch ask --type extract --key repair-counts \
    --acceptance examples/acceptance.json --repair-json --preview
```

可在同样条件下把 `--preview` 换成 `--submit-only` 建单，再按[原单执行和回收](18-agent.md)。低层 `submit` 配合登记库或固定绑定，也接受这两个验收参数。复用同一任务键时，修复授权、任务书、上下文、验收规则和重试授权必须与原单一致。更改授权需使用新键。

## 能修到什么程度

以下回复在[示例合同](../examples/acceptance.json)下可以局部清理后通过。

````text
```json
{"start":0,"replay":1,"repeat":2,}
```
````

- 仅去掉完整、独占回复的单层三反引号围栏。语言标记允许空或 `json`（不区分大小写）。围栏之外只容许 JSON 空白。
- 只删除字符串外且紧邻数组或对象结束符的尾逗号，二者之间可有 JSON 空白。每份最多 8 处。不会把 `[,]` 当成空数组，也不会改动字符串内的逗号、引号和转义。
- 原文不超过 64 KiB。处理后还要通过全部[独立验收规则](11-supervision.md)，其中必须有 `path: []` 对应的完整根值检查。不会猜测遗漏字段、补齐截断内容、转换数值类型、接受重复键、拆选多个结果或拼接部件。
- 只接受传输成功且型号一致的文本 API 响应。图片、纯本地工具、Agent CLI、MCP 提交、自动委派和固定计划不启用该选项。CLI 文件写入、工具回执和异常中断仍走各自的监督流程。
- 本地处理未通过时，原拒收结果保留。只有任务明确可安全重放、另行开启 `--retry-on-reject` 且预算允许，才按[原有流程](11-supervision.md)再发一次。中断、外部效果未明或型号冲突不会因本选项获得重试授权。

## 怎样查证

`receipt TASK_ID` 中的 `repair_json: true` 表示已获授权。只有实际修复通过的尝试才有 `evidence[].json_repair`，记录 `original_sha256`、`repaired_sha256` 和 `operations`。操作名为 `remove_fence` 和 `remove_trailing_comma`，每移除一个尾逗号记一项。最终工单和本次尝试的 `artifact_sha256` 均对应验收通过的正文。按需读取产物时取回修复后的版本。

本地修复计入最终通过，单列为本地恢复，不计为模型原始首过。普通回执、用量和研究汇总不返回原始正文。成功修复的原文保存在私有任务库的 `json_repair_sources_v1` 表中，表在首次修复成功时按需建立。读取修复工单时从原文复算，两份摘要或处理证据不一致会返回 `invalid_json_repair_evidence`。请保护任务库及备份，其中包含明文。未授权的旧工单序列化格式不变。使用修复选项前应升级同库的全部进程，不能用旧版本执行含新授权的工单。

## 离线复验

```bash
uv run --no-sync pytest -q tests/test_json_repair.py
```

[测试](../tests/test_json_repair.py)覆盖格式修复、完整规则验证、重试上限、旧工单、权限变更、证据篡改、回执与历史统计。采用本地模拟响应，不产生真实模型调用。处理逻辑见[修复器](../src/agent_dispatch/json_repair.py)和[队列](../src/agent_dispatch/queue.py)。
