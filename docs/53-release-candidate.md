# 0.9.0rc1 发行前复验

> 这是已批准的首个候选包记录。当前开发版 0.10.0rc2 的使用方式见[使用指南](18-agent.md)。复核原包时使用对应源码，不能用已修改首页和功能的当前分支替代。

2026-12-12。0.9.0rc1 已获内部试用批准，[源码仓库](https://github.com/Audrey-cn/agent-dispatch)公开。公开历史中 `4ecab8f` 的文件树与内部审批时一致。提交元数据有变，重新生成的 Git 归档与原 ZIP 的文件摘要可能不同。本次未创建版本标签、发布二进制包或启用更新通道，未附开源许可或发行签名。

从 GitHub 获取源码的读者可按[三步上手](../README.md#三步上手)运行本地任务，或直接按下方的[维护者复验](#维护者复验)从检出目录构建。内部审批套件中的文件只用于核对原制品，普通开发和测试无需取得这些文件。

## 建议试用范围

- 先在独立项目运行[本地三步工作流](50-workflow.md)。宿主确认预览后才可推进。对已有凭据、研究数据回流和模板更新均沿用原授权，不随安装启用。
- 可选[受管 Claude Code](49-managed-optimization.md)限 macOS、Linux 或 WSL，需可信客户端、空状态、无工具、单轮、可核验的 Messages 绑定。两次真实请求均为显式指定。自动选中客户端的测试使用真实程序和模拟服务。
- 优先使用有确定判据的只读任务。保留宿主、拒验和返工都应纳入[交付复算](51-delivery.md)。[真实试点](52-engineering-pilot.md)仅覆盖一个小工程，未证明长期节省或稳定加速。原生 Windows 的受管进程、其他 CLI 的自动委派、跨 Key 真实共池和独立项目上的收益仍无完整验证。

## 复验内部试用制品

在只含本轮制品的新目录中先与可信审批记录核对摘要，再用 Python 3.11 或更高版本操作。以下为 macOS 和 Linux 的 shell 示例。安装基本 CLI 不需要联网。解压源码后运行的脚本应来自已核对的源码包。

```bash
shasum -a 256 -c agent-dispatch-0.9.0rc1-SHA256SUMS.txt
SRC=agent-dispatch-0.9.0rc1-source.zip
WHEEL=agent_dispatch-0.9.0rc1-py3-none-any.whl
python3 -m zipfile -e "$SRC" .
python3 -I agent-dispatch/integrations/check_candidate.py "$SRC" "$WHEEL"
python3 -m venv .rc
.rc/bin/python -m pip install --no-index "$WHEEL"
.rc/bin/agent-dispatch --version
.rc/bin/agent-dispatch demo --scenario recover
.rc/bin/agent-dispatch check-acceptance --suite agent-dispatch-0.9.0rc1-contracts.json
.rc/bin/python -I agent-dispatch/integrations/release_contracts.py
```

预期恢复演示尝试两次后通过，交付规则为 3 项，离线参考规则为 8 项。后者包含校准题。两者的规范摘要见[试点记录](52-engineering-pilot.md)，与原始文件 SHA-256 用途不同。需要 MCP 时在解压的项目根目录用 `uv sync --locked --extra mcp`，依赖须已缓存或能连接软件源。

## 维护者复验

在干净检出中运行。使用同一构建后端及版本。候选包使用 Hatchling 1.33.0。缓存齐备时可设置 `UV_OFFLINE=1`。工作流、同键回收和三组费用核对的测试均使用隔离夹具。

```bash
uv sync --locked --extra mcp
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src modules/feedback-lab/src
uv run --no-sync pytest -q --cov=agent_dispatch --cov=feedback_lab --cov-report=term-missing
uv run --no-sync python integrations/optimize_rehearsal.py --takeover
uv run --no-sync python integrations/cascade_stress.py
OUT=$(mktemp -d)
git archive --format=zip --prefix=agent-dispatch/ -o "$OUT/source.zip" HEAD
uv build --wheel --out-dir "$OUT/original"
python3 -m zipfile -e "$OUT/source.zip" "$OUT"
uv build --wheel --out-dir "$OUT/rebuilt" "$OUT/agent-dispatch"
cmp "$OUT"/original/*.whl "$OUT"/rebuilt/*.whl
python3 -I integrations/check_candidate.py "$OUT/source.zip" "$OUT"/rebuilt/*.whl
```

[检查脚本](../integrations/check_candidate.py)核对包名、版本、入口、说明、包内文件、源码对应关系和 RECORD。它不验证源码本身是否可信，也不代替外部签名。真实客户端回环试验单独见[受管执行器](49-managed-optimization.md)。真实账户不能用于日常回归。

## 升级与回退

1. 先停止共用同一任务库的全部 CLI 写入者、工作进程和 MCP 服务。核对未结任务及外部效果，对正在执行或结果未知的请求不可直接重放。
2. 备份项目私有目录、单独指定的共享 SQLite 库和相关配置。数据库请使用 SQLite 一致性备份，单独的策略导出不能恢复任务。保存旧版程序和原计划。备份含明文材料，只在私有目录保留。
3. 在独立副本先核对现有用量、原单和本地验收，再统一切换宿主。0.8.0 到本版已实测本地原单回收。v1 至 v4 旧库升级限制见[队列说明](06-routing.md)。未验证混用两个版本写库。
4. 如需回退，先停用新派工并保存当前完整库。先核对升级后产生的请求、扣量及待核销记录，再将旧程序与升级前的配置和备份一起恢复。在核对完备前保持外发关闭，避免重放或恢复过期余额。不要用旧程序直接处理新工作流。

## 审批边界

内部试用审批只覆盖本轮摘要指定的文件。出现未经批准的外发、重复执行、错误验收、失败用量消失或无法恢复时，暂停试用并保留脱敏复现。对外发布安装包前另行确认分发主体、许可、签名和更新渠道，复查独立工作负载、长期计量与真实客户端自动委派的证据。
