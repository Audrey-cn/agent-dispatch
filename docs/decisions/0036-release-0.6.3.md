# ADR 0036 · Mirage 0.6.3 / Dispatch 0.10.0rc9 收版检查

## 范围与版本

自 `v0.6.2` 起合并 P0/P1/P2 审计修复、客户端临时启动、优化交接、Windows CI 路径修复以及 `mirage_worker` 派工入口拆分。本次收版将 Mirage 桌面版本统一为 `0.6.3`，Agent Dispatch 版本统一为 `0.10.0rc9`，以标签 `v0.6.3` 触发多端构建与发布。

涉及版本文件：`mirage/apps/desktop/package.json`、`mirage/package-lock.json`、`mirage/packages/ui/src/releases.json`、`pyproject.toml`、`src/agent_dispatch/__init__.py`、根与 `mirage/scripts/dispatch-build/` 的 `uv.lock`。发布说明由 `mirage/scripts/release-notes.mjs` 强制校验顶层双语条目和标签版本一致。

## 收版检查

提交与打标签前运行以下检查，结果以实际执行输出为准：

```sh
uv sync --locked --extra mcp
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src modules/feedback-lab/src
uv run --no-sync python scripts/check_complexity.py
uv run --no-sync python scripts/index_docs.py --check
uv run --no-sync pytest -q --cov=agent_dispatch --cov-report=term-missing
uv run --no-sync agent-dispatch demo --scenario recover
uv run --no-sync python integrations/release_contracts.py
cd mirage
npm ci
npm run lint
npm run typecheck
npm run build
npm test
npm run build:dispatch
node scripts/smoke-dispatch.mjs
node scripts/release-notes.mjs v0.6.3 >/dev/null
```

发布工作流 `release-mirage.yml` 在标签推送后重复质量门禁，构建 macOS arm64/x64、Windows x64、Linux x64 与独立无头 wheel/source，并在 `publish` job 校验资产齐全、生成 `SHA256SUMS.txt` 后创建 GitHub Release。

2026-12-16 本地收版检查结果：Ruff、格式、Mypy（112 files）、复杂度门禁（36 baselined E/F）、文档索引、离线演示与 8 项发布契约通过；`pytest` 2636 passed（95% coverage）。Mirage `npm ci`、lint（0 errors）、typecheck、build、test（1052 passed、3 skipped）、`build:dispatch`、打包 worker 冒烟（0.10.0rc9）与 `release-notes.mjs v0.6.3` 均通过。从提交 `7f5f36f` 生成的 source zip 与 wheel 另经 `check_candidate.py` 核对（版本 0.10.0rc9，379 source files / 119 wheel files）。

## 滚动更新边界

更新按设备顺序逐台进行，每台完成版本与健康检查后再继续：先 SV9（macOS x64），再 SV1（Windows x64），最后本机（macOS arm64）。每台设备使用对应的发布资产，先对照 `SHA256SUMS.txt` 校验 SHA-256，再用 `curl` 下载（避免浏览器给未公证构建附加 quarantine），或在校验后清除 quarantine 并确认真实启动成功。停止 Mirage 并确认进程已退出后，先把旧应用包移到临时目录或保留旧安装器备份，再替换或静默安装；重启后核对应用版本、内置 `mirage-dispatch --cli --version`、新进程及默认 `127.0.0.1:18765` 监听（确认未设置 `MIRAGE_PORT`）。新版本健康检查通过后才删除旧应用备份（可移入废纸篓）并清理 DMG、挂载点、暂存目录、安装器和校验文件；任一步失败都必须停止新进程并把旧版本恢复回原路径，再排查问题。配置与数据目录保持不变。无交互更新时，桌面正常退出可能因客户端配置或接管确认对话框而阻塞；在尝试正常退出与 TERM 超时后终止旧进程，替换后仍须完成版本、进程、CLI 与监听端口校验。

2026-12-16 滚动更新结果：三台已安装 Mirage 的设备（macOS arm64、macOS x64、Windows x64）依次更新至 `0.6.3`，内置及独立 `agent-dispatch` 均为 `0.10.0rc9`，重启后的应用在 `127.0.0.1:18765` 正常监听，暂存与安装文件已清理。未安装 Mirage 的 WSL 环境与离线的备用 Windows 机不在本轮范围内。

已知边界：macOS 构建未经 Apple 公证；Linux 资产由 CI 构建，但本地无 Linux 设备执行更新；SV9 Windows 备用机离线，不参与本轮；真实供应商费用未在收版检查中产生新消耗。
