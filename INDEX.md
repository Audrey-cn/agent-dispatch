# Agent Dispatch 文件索引

- [README](README.md) · 安装和试跑
- [AGENTS](AGENTS.md) · 开发与验证
- [项目全景](PROJECT_PANORAMA.md) · 迁入对话后从这里继续
- [文档目录](docs/README.md) · 产品、设计决策和验收场景

| 路径 | 职责 |
| --- | --- |
| [cli.py](src/agent_dispatch/cli.py) | 参数、配置解析、JSON 输出与退出码 |
| [routing.py](src/agent_dispatch/routing.py) | 静态预演、候选排序与排除原因 |
| [runtime.py](src/agent_dispatch/runtime.py) | 同步调用、独立验证和有界返工 |
| [demo.py](src/agent_dispatch/demo.py) | 确定性样例、UAEK 成本账本 |
| [examples/profile.json](examples/profile.json) | 无凭据的路线清单 |
| [tests](tests/) | 路由、执行及命令行契约测试 |
| [pyproject.toml](pyproject.toml) 与 [uv.lock](uv.lock) | 打包、开发工具、依赖锁 |
| [CI](.github/workflows/ci.yml) | Linux 上的质量检查配置 |
| [变更记录](.log/changes.log) | 项目里程碑 |
