# Agent Dispatch 开发约定

先读 [README](README.md) 和 [项目交接](PROJECT_PANORAMA.md)，按需查看 [设计决策](docs/README.md)。工作区名称 `agent-dispatch` 暂定。所有开发依赖装入本项目的隔离环境。

## 开发与验证

```bash
uv sync --locked
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src
uv run --no-sync python scripts/check_complexity.py
uv run --no-sync python scripts/index_docs.py --check
uv run --no-sync pytest -q --cov=agent_dispatch --cov-report=term-missing
uv run --no-sync agent-dispatch demo --scenario recover
```

Mirage 工程（`mirage/`）检查：

```bash
npm run lint
npm run typecheck
npm test
```

测试默认走本地输入和隔离夹具。真实模型、付费调用、其他设备和用户工作区都放在单独的显式集成测试中。任何真实派工开始前说明执行器、模型、额度池、任务和预计时间，结束时给出耗时、验收与返工结果。未测的消耗保留未知。

## 保持的约束

- 主模型提出目标和验收标准。调度器先执行权限、数据范围、能力和预算限制，再选择合格候选。无可用路线时不得自行改用其他额度池。
- 分开记录进程返回、工具回执、产物和独立验收。未知外部效果要先核对，自动重试仅适用于明确可重放的任务。
- 统一内核与个人配置分离。允许有限的评分与排序更新，禁止从任务输出加载代码或扩大权限。原始模型输出视为不可信输入。
- 配置示例只用虚构标识。真实凭据、个人资料、日志、机器路径和执行产物不进入版本库。
- 对结构和接口的改动同步更新 INDEX、项目全景和相关测试。记录重要架构决策与可复现的验收方法。
