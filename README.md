# Agent Dispatch

本地任务调度与验收工具。宿主 Agent 提出目标与验收条件，调度器选择执行路线、回收结果，并保留每次尝试的证据。

**当前是离线脚手架。** 可以预览路线、运行内置任务、演练空交付和导出成本账本。预览与执行是两个独立入口。示例中的 API 和 CLI 都是配置数据，程序不连接服务、不扫描本机凭据、不调用外部模型。

## 两分钟跑通

需要 Python 3.11 或更高版本。仓库使用 uv 锁定开发环境。首次安装可能需要联网下载开发工具。

```bash
uv sync --locked
uv run --no-sync agent-dispatch plan examples/profile.json --capability summarize
uv run --no-sync agent-dispatch demo --scenario recover
```

第一条预演显示 `mock-api` 优先于 `mock-cli`，两者共享同一个示例额度池。加上 `--local-only` 会得到 `selected: null`，没有可用路线时不会放宽约束。改用 `--capability count --local-only` 可以选中本地执行器。

第二条命令统计四条样例记录中的错误数。首轮执行器报告成功却没交出结果，验收器给出 `missing_artifact`。第二轮返回 `2`，通过后才交付。两轮共用任务 ID，各有独立的尝试 ID。

| 命令参数 | 预期结果 | 退出码 |
| --- | --- | ---: |
| `demo --scenario ok` | 一次验收通过 | 0 |
| `demo --scenario recover` | 首次缺失，返工一次通过 | 0 |
| `demo --scenario exhausted` | 两次缺失，停止且不交付 | 1 |
| `plan` 无合格路线 | 给出排除原因 | 1 |
| 配置文件无效、参数错误 | 错误写入标准错误流 | 2 |

## 不安装开发依赖也能运行

在仓库根目录使用 Python 3.11+。运行时代码只使用标准库。

```bash
PYTHONPATH=src python3.11 -m agent_dispatch demo
```

## 核对成本

```bash
mkdir -p .agent-dispatch
uv run --no-sync agent-dispatch demo --format ledger > .agent-dispatch/demo.json
# 已单独安装 UAEK 时可选
uaek task-cost-summary --ledger .agent-dispatch/demo.json
```

本例的模型调用和 token 为已知的 0。现金支出和人工时间未测，保持空值。样例耗时只覆盖本地回调和验证，不能外推到模型任务。

## 继续开发

从 [项目全景与交接](PROJECT_PANORAMA.md) 开始。开发命令见 [AGENTS.md](AGENTS.md)，[设计文档](docs/README.md) 和 [文件索引](INDEX.md) 列出了入口。
