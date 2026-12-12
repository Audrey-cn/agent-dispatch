# Agent Dispatch 文件索引

[使用入口](README.md) · [开发约定](AGENTS.md) · [进度](PROJECT_PANORAMA.md) · [文档目录](docs/README.md)

| 文件 | 责任 |
| --- | --- |
| [cli.py](src/agent_dispatch/cli.py) 与 [bridge.py](src/agent_dispatch/bridge.py) | 命令行和可选 MCP |
| [routing.py](src/agent_dispatch/routing.py) | 候选筛选、排序和排除原因 |
| [preflight.py](src/agent_dispatch/preflight.py) | 限定目录的任务书读取与输入校验 |
| [worker.py](src/agent_dispatch/worker.py) | 执行绑定、预检、任务构建及调度 |
| [queue.py](src/agent_dispatch/queue.py) | SQLite 状态、预留、验收、取消和失联恢复 |
| [execution.py](src/agent_dispatch/execution.py) | 传输回执数据 |
| [http_api.py](src/agent_dispatch/http_api.py) 与 [process.py](src/agent_dispatch/process.py) | 单轮 API 与无头 CLI 传输 |
| [ledger.py](src/agent_dispatch/ledger.py) | UAEK 终态账本及未知用量处理 |
| [demo.py](src/agent_dispatch/demo.py) 与 [runtime.py](src/agent_dispatch/runtime.py) | 独立内存演示 |
| [examples](examples/) | 本地任务书、无凭据清单和不可直用的外部绑定模板 |
| [tests](tests/) | 单元、进程竞争、回环 HTTP 与真实 stdio MCP 验证 |
| [pyproject.toml](pyproject.toml) 与 [uv.lock](uv.lock) | 打包、开发工具和可选依赖 |
| [CI](.github/workflows/ci.yml) 与 [变更日志](.log/changes.log) | 质量门禁和项目里程碑 |
