# 受管 Claude Code 单轮委派

0.9 为只读文本任务增加一条可计量的受管 CLI 路线。普通 CLI、受管 Codex、继承及精选偏好仍走既有显式派工方式。已有配置不会自动切换，旧 API 绑定的指纹和未指定新字段时的优化策略摘要保持不变。

## 适用条件

- 运行环境为 macOS、Linux 或 WSL。操作者安装并信任本机 `claude` 可执行文件，确保它支持非交互、空状态和单轮 JSON 结果。本机临时目录按次隔离，不提供操作系统级隔离。请勿使用未知二进制或不受信任的安装目录。
- 目标端点支持 Messages 的 `POST /v1/messages`、`x-api-key` 及非流式 JSON。服务端需返回与指定模型 ID 一致的单条回复、一个文本块、正常完成状态和完整的四项独立 Token 计数。模型别名、缺失分项和只有流式服务的路线可能无法参加。
- 任务只有一份明确允许外发的正文，具备完整 SHA-256 或根值 JSON 验收条件。CLI 无工具、无连续会话、无个人偏好。多节点项目可分别选择合格执行器。单个节点一旦选择本路线，最多启动一轮，不自动转接或返工。普通组合计划和自动派工专用 MCP 不接受此选项。

## 两项显式选择

先在新的项目中登记专用绑定。已有项目请确认旧授权后加 `init --add`。以下地址、任务、池和凭据引用均为示例，不能直接作为真实路线。凭据仅通过进程环境传入。

```bash
agent-dispatch init --client claude --mode empty --metered-cli \
  --base-url https://messages.example.invalid --model example-model \
  --key-env EXAMPLE_MESSAGES_KEY --type extract --pool sample \
  --max-attempts 20 --max-tokens 512 --timeout 45
```

`--metered-cli` 写入绑定的 `cli_output_tokens`，将该路线的普通任务和自动委派统一限制为按次计量的空状态会话。原绑定没有这个字段就继续使用旧流程。切换到继承模式需另行登记普通绑定。要停用自动选择，删除策略中的 `allow_managed_cli` 或改为 false。要完全停用这条路线，另行撤销对应项目授权。

再在已审核的[优化策略](47-optimize.md)中设置 `"allow_managed_cli": true`，并确认 `effect` 为 `read_only` 且 `allow_external` 为 true。例子中的独做量和上下文大小须用实际配置替换。若要在同池的 API 和 CLI 之间比较，需确保它们在项目中均已获准执行同一类型，额度池真实归属和并发限制已核实。该功能不会自动猜测订阅关系。

```json
{
  "schema": "agent-dispatch.optimize/v1",
  "effect": "read_only",
  "allow_external": true,
  "allow_managed_cli": true,
  "context_tokens": 8192,
  "max_attempts": 1,
  "max_output_tokens": 512,
  "max_wait_ms": 30000,
  "solo_tokens": 1200
}
```

按普通工作流积累至少 5 份同绑定、同类型、同复杂度且验收方式相同的可计量记录。不要为凑样本反复提交同一任务。用原来的 `ask --optimize FILE --preview` 查看候选。没有可靠样本、质量不足、预估消耗不划算或授权不足都会保留宿主。首次预览不会自行消耗额度。

## 运行与计量边界

1. 内核以 `--bare --no-session-persistence --strict-mcp-config`、空工具集、禁止交互、`--max-turns 1` 和临时用户目录启动受管 Claude Code。它只拿到本机随机端口的一次性凭据，真正的上游密钥保留在调度进程内。
2. [传输适配器](../src/agent_dispatch/managed_cli.py)核对客户端请求路径、模型、工具和逐字匹配的单条用户材料。它只向固定绑定提交一份重新构造的 Messages 请求，内容为指定模型、原任务书、`max_tokens` 和非流式选项。客户端模板、系统提示、元数据、个人上下文和工具都不转发。不会跟随重定向或转发第二次请求。这条路径不适用于需要 Claude Code 默认系统提示、仓库访问或工具行为的工作。
3. 预览显示 `executor=cli`、`client=claude` 和 `output_cap_kind=request`。上限按实际发出的 `max_tokens` 请求值预留。服务商仍可能超出请求值，发生时拒收结果并保留已知用量。整个流程不保证现金限额或订阅扣减。
4. 先检查上游原始型号、完成原因和计数，再把已核验的文本和计数封装为本机事件交给客户端。客户端必须正常退出，单轮结果、回复正文、型号和计数均一致。实际试验中，即使模拟上游回报不同型号，客户端的型号用量表仍可显示请求型号，因此上游响应型号与客户端用量表的键都须逐字匹配。客户端附带的辅助字段 `canonicalModel` 若存在，仅接受同名或全小写形式。此项兼容不会接受不同的上游型号或任意别名。完整交付还须通过原任务的独立验收。
5. Messages 按[上游缓存口径](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)把未缓存输入、缓存创建和缓存读取三项相加作为输入总量，另加输出得到本次总量。如上游还给出总数，须与四项之和相等。任一分项未知或冲突不补零。普通 CLI 缺乏受管回执，其用量仍未知。失败或待核对的可用读数进入 `tokens` 汇总，不将其当成已验收交付或新增成功样本。
6. 错误身份、缺失计量、客户端回执冲突、取消和超时均不能用候选交付。出现 `reconcile` 先核对原请求和上游，再处理保留的占位。重连时使用相同任务键、正文和批准摘要，不改用其他池。

## 离线复验

```bash
uv run --no-sync pytest -q tests/test_managed_cli.py
uv run --no-sync python integrations/managed_cli_rehearsal.py
```

第一条使用临时夹具和模拟客户端。第二条是单独的[真实客户端集成演练](../integrations/managed_cli_rehearsal.py)，需本机有可信 `claude`，使用私有临时目录和合成凭据，模拟服务仅监听本机。它应产生 7 次回环请求，含 5 次建立历史、1 次自动通过、1 次错误型号拦截。重复回收不再请求，合计 455 个模拟 Token。没有真实模型调用，不能据此计算真实节省量。
