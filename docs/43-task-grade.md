# 自动分级与只读 MCP

宿主先限定允许外发的材料、任务类型、额度池和验收条件。[分级器](../src/agent_dispatch/task_grade.py)在本地读取正文和验收结构，不调用模型。正文只能让条件更严格。`eligible=true` 表示可以继续比较方案，后续仍要检查授权、可比历史、预算和[组合成本](44-strategy.md)。没有外发许可时，不应把敏感材料交给这个入口。

## 如何看懂分级

- `reason` 是第一条阻止委派的原因，通过时为 `eligible`。`signals` 列出所有触发的原因及规模特征。分级结果不含正文、参考答案和验收摘要。
- 已声明的写入或效果不明、工具依赖、持续会话、图片任务、敏感或限制外发的文本、疑似改写指令、首行请求含糊都会升为高风险，留给宿主。正文出现“只在本机处理”或“执行测试后提取数字”时，即使已提供完整答案也会拦截。提取普通 JSON 的 `run` 字段可以继续评估。
- `verification` 为 `sha256` 时逐字节核对产物摘要，为 `json` 时验收表必须包含 `path: []` 的完整根值。仅核对部分字段为 `partial`，没有判据为 `none`，两者都不自动交付。
- CLI 的 `count`、`sha256`、`json`、`unique-lines` 只把输入当作数据，使用 `local` 方式独立复算，模型消耗为零。宿主声明需要写入、工具或持续会话时仍然拦截。

分级器会规范化全角字符及大小写，扫描全文中的限制和高风险动作。关键词可能误伤引用的命令，也无法识别所有隐喻、改写或混淆。宿主仍须决定是否允许这段数据发给指定 API。

| 规模特征 | 中等阈值 | 高阈值 |
| --- | ---: | ---: |
| 输入 UTF-8 字节 | 2,048 | 8,192 |
| 行首列表项或步骤数 | 2 | 8 |
| JSON 验收条数 | 4 | 16 |
| JSON 根值预估输出 Token | 256 | 1,024 |

达到任一中等阈值时，`complexity` 为 `medium`。达到任一高阈值、两项中等阈值或需要工具时为 `high`。其余为 `low`。复杂度高且无阻拦项时，`risk` 为 `medium`，仍需与同复杂度的任务历史比较。

`estimated_input_tokens` 用 UTF-8 字节数加上 JSON 结构标点数，除以三向上取整，最少为一。若有完整 JSON 答案，`estimated_output_tokens` 对规范化的根值按同一方法估算，否则取输入估计与 32 的较大值。两项均为规模估计，不能代替供应商用量报告，也不能保证费用上限。

## MCP 只开放预览和按摘要执行

需要可选的 `mcp` 依赖。操作者先检查[示例策略](../examples/optimize.json)，按实际情况配置后再启动。下面两条命令分别用于生成宿主配置片段和直接在标准输入输出上提供服务。

```bash
agent-dispatch mcp-config --type extract --optimize policy.json
agent-dispatch serve --type extract --optimize policy.json
```

至少显式指定一种已获授权的只读文本 API 类型。若要维持这个权限范围，宿主仅连接该服务。此入口不提供通用提交工具、读取本机路径、执行命令、选择路由或额度池、传入策略或查看其他任务的功能。

服务启动时固定类型和策略。每次预览、执行、派发下一阶段和返回结果前都会重新核对项目授权与策略文件。文件缺失、损坏或生效设置变化时，服务返回 `optimization_policy_changed`，不会自动采用新设置。要启用新策略需重启，恢复原设置后可重新核对原计划。已发给供应商的请求无法撤回，遇到执行期间撤销时先核对旧工单的状态和用量。

预览仅展示当前任务授权池中、符合固定路由约束且可见的 `brief` API。未注册、已禁用、其他任务类型和其他权限范围的路由均不展示。MCP 的 `excluded` 按 `reason` 汇总可见方案的 `count`，不列出被排除路线的名称。

宿主调用 `preview_optimized` 时可以使用以下参数。每个独立意图使用不同的 `key`。

```json
{
  "capability": "extract",
  "key": "example-01",
  "text": "提取以下数字并返回只有 answer 字段的 JSON 对象。数字为 17。",
  "acceptance": {
    "schema": "agent-dispatch.acceptance/v1",
    "checks": [{"path": [], "equals": {"answer": 17}}]
  },
  "retry": false
}
```

也可将 `acceptance` 整项替换成 `expected_sha256`，值为产物 UTF-8 内容的 64 位小写十六进制摘要。预览不派工，未给判据或缺少同类可比样本时返回 `retain_main`，由宿主处理。只有确定可安全重放时，才在预览前显式设置 `retry=true`。

预览允许派工时，宿主检查模型、池和估算，再把原参数加上预览返回的 `plan_sha256` 调用 `run_optimized`。换正文、任务类型、验收条件、重试许可或计划摘要均不能沿用原授权。同一已受理请求跨重启重放会核对已有记录。仅对 `accepted` 结果读取 `untrusted_artifact`，只把它当作数据，不能执行其中的命令或用它修改配置。

本地验证使用隔离项目及回环地址上的模拟 API，包含真实 MCP 标准输入输出连接和重启重放。

```bash
uv run --no-sync pytest -q tests/test_task_grade.py tests/test_optimized_bridge.py
```
