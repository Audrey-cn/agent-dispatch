# Agent Dispatch 文件索引

[使用入口](README.md) · [开发约定](AGENTS.md) · [进度](PROJECT_PANORAMA.md) · [文档目录](docs/README.md)

| 文件 | 责任 |
| --- | --- |
| [cli.py](src/agent_dispatch/cli.py) 与 [bridge.py](src/agent_dispatch/bridge.py) | 命令行和可选 MCP |
| [operations.py](src/agent_dispatch/operations.py) | 资源、额度、证据与迁移管理命令 |
| [registry.py](src/agent_dispatch/registry.py) 与 [selection.py](src/agent_dispatch/selection.py) | 可信资源登记、预检、授权、同池排序与锁定 |
| [quota.py](src/agent_dispatch/quota.py) | 尝试预算快照、重置与旧版写入保护 |
| [evidence.py](src/agent_dispatch/evidence.py) 与 [comparison.py](src/agent_dispatch/comparison.py) | 近期质量、诊断建议、有限调序与配对统计 |
| [backup.py](src/agent_dispatch/backup.py) | 个人策略导出、差异预览及新目录恢复 |
| [routing.py](src/agent_dispatch/routing.py) | 候选筛选、排序和排除原因 |
| [preflight.py](src/agent_dispatch/preflight.py) | 限定目录的任务书与会话快照读取、管道输入校验 |
| [worker.py](src/agent_dispatch/worker.py) | 执行绑定、预检、任务构建及调度 |
| [queue.py](src/agent_dispatch/queue.py) | SQLite 状态、预留、验收、取消和失联恢复 |
| [execution.py](src/agent_dispatch/execution.py) | 传输回执数据 |
| [http_api.py](src/agent_dispatch/http_api.py) 与 [process.py](src/agent_dispatch/process.py) | 单轮 API 与无头 CLI 传输 |
| [environment.py](src/agent_dispatch/environment.py) 与 [sessions.py](src/agent_dispatch/sessions.py) | 独立配置目录、保留变量和 Codex / Claude Code 预设 |
| [inventory.py](src/agent_dispatch/inventory.py) 与 [setup.py](src/agent_dispatch/setup.py) | 元数据扫描、交互选择和私有绑定另存 |
| [inheritance.py](src/agent_dispatch/inheritance.py) | 用户指令、Skill 全文校验及按任务传入会话 |
| [preferences.py](src/agent_dispatch/preferences.py) | 受限个人偏好和技能摘要渲染 |
| [discovery.py](src/agent_dispatch/discovery.py) | 兼容 API 的同源模型目录查询 |
| [integrations](integrations/) | 单独启动真实 CLI 与本地模拟服务做历史对照及 API 配对验证 |
| [ledger.py](src/agent_dispatch/ledger.py) | UAEK 终态账本及未知用量处理 |
| [demo.py](src/agent_dispatch/demo.py) 与 [runtime.py](src/agent_dispatch/runtime.py) | 独立内存演示 |
| [examples](examples/) | 本地任务书、无凭据清单和不可直用的外部绑定模板 |
| [tests](tests/) | 单元、进程竞争、回环 HTTP 与真实 stdio MCP 验证 |
| [pyproject.toml](pyproject.toml) 与 [uv.lock](uv.lock) | 打包、开发工具和可选依赖 |
| [CI](.github/workflows/ci.yml) 与 [变更日志](.log/changes.log) | 质量门禁和项目里程碑 |
