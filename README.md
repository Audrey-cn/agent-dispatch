# Agent Dispatch

让宿主 Agent 把一项文本工作交给本地程序、受信 CLI 或兼容的模型 API，跨进程取回结果，再独立决定能否交付。默认只运行本地计数。外部任务需要显式选择额度池和执行配置。

**当前可用**　SQLite 任务队列、幂等提交、预检、共享额度池占位、兼容 API 的模型目录查询、隔离 CLI 会话、空状态与继承向导、精选偏好快照、独立复核、有限返工、UAEK 账本和可选 MCP 标准输入输出服务。CLI 核心只使用 Python 3.11+ 标准库。文件预检和进程管理面向 macOS、Linux。

**验证边界**　使用真实 Codex 和 Claude Code 配合回环模拟服务做过会话对照。未验证桌面侧栏、真实供应商或订阅扣费。当前处理文本任务，不提供代码工作区沙箱。

## 跑第一份真实本地任务

在仓库根目录执行。首次安装开发工具可能需要联网。

```bash
uv sync --locked
uv run --no-sync agent-dispatch doctor
uv run --no-sync agent-dispatch plan examples/profile.json --capability count --local-only
```

下面的命令会提交一份样例任务，并在不同进程中执行、检查、导出。重复用同一键提交相同任务会返回原单。再次有意执行请换一个键。

```bash
D=.venv/bin/agent-dispatch
JOB=$("$D" submit --workspace examples --brief brief.txt --key first-count \
  | .venv/bin/python -c 'import json,sys; print(json.load(sys.stdin)["task_id"])')
"$D" run "$JOB"
"$D" inspect "$JOB" --show-artifact
"$D" ledger "$JOB" > .agent-dispatch/count-ledger.json
```

预期 `state=accepted`，`artifact="3"`。内置 count 计算 UTF-8 文本的非空白行数。数据库默认位于 `.agent-dispatch/jobs.sqlite3`，它含明文输入和候选产物，请放在私有目录。跨项目共享池时在子命令前给出相同的 `--db` 绝对路径。

## 为每个客户端选择空状态或继承

使用 `uv run --no-sync agent-dispatch doctor --scan` 查看配置是否存在、Skill 数量和已知字节数。扫描不读取个人正文。准备好受信任的 Codex 或 Claude Code 会话预设后，用 `agent-dispatch setup --binding profiles/session.binding.json --output profiles/worker.local.json` 选择并另存。

- **空状态**是向导默认项，只用基础 Harness 和任务书。
- **继承**将全局指令、Skill 正文及宿主交付的本次完整会话发送给上游。可能显著增加上下文占用。会话原文保存在本机任务库。两种模式都使用临时会话。

## 从哪里继续

| 需要 | 入口 |
| --- | --- |
| 演练首次空交付和一次返工 | `uv run --no-sync agent-dispatch demo --scenario recover` |
| 预览两个共享额度池的候选 | `uv run --no-sync agent-dispatch plan examples/profile.json --capability summarize` |
| 连接外部文本执行器、核对产物、取消和恢复 | [操作手册](docs/03-operations.md) |
| 复用已安装的客户端并控制历史与偏好 | [会话配置和跨平台对照](docs/05-sessions.md) |
| 让其他 Agent 调用 | [MCP 接入](docs/04-mcp.md) |
| 了解当前证据、计划与设计取舍 | [项目交接](PROJECT_PANORAMA.md) · [设计文档](docs/README.md) |
| 本地开发 | [开发约定](AGENTS.md) · [文件索引](INDEX.md) |

不带参数的 `doctor` 仅查看部分命令是否出现在 PATH，可选检查绑定的环境条件。它不会启动 Agent、请求模型或查询账户余额。预览静态排序不会占用额度。

需要读取供应商目录时，先配置自己的 API 绑定，再显式使用 `agent-dispatch discover --binding profiles/api.local.json`。此命令会发起一次联网查询，保留手填模型与未知额度，不改路由。
