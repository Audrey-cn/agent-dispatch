# ADR 0038 · Mirage 0.6.4 / Dispatch 0.10.0rc10 补丁收版

## 范围与版本

本次补丁收版包含 macOS 桌面内置 `mirage-dispatch` 的默认 HTTPS 证书路径修复，架构决策与验收方法见 [ADR 0037](0037-macos-cli-certificates.md)，不改变调度、网关或 CLI 协议。本次收版将 Mirage 桌面版本统一为 `0.6.4`，Agent Dispatch 版本统一为 `0.10.0rc10`，以标签 `v0.6.4` 触发多端构建与发布。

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
npm ci --dry-run
npm run lint
npm run typecheck
npm run build
npm test
npm run build:dispatch
node scripts/smoke-dispatch.mjs
node scripts/release-notes.mjs v0.6.4 >/dev/null
```

发布工作流 `release-mirage.yml` 在标签推送后重复质量门禁，执行完整 `npm ci`，构建 macOS arm64/x64、Windows x64、Linux x64 与独立无头 wheel/source，并在 `publish` job 校验资产齐全、生成 `SHA256SUMS.txt` 后创建 GitHub Release。

2026-12-16 本地收版检查结果：`uv sync --locked --extra mcp`、Ruff、格式（344 文件）、Mypy（112 files）、复杂度门禁（36 baselined E/F）、文档索引、离线演示与 8 项发布契约通过；`pytest` 2644 passed（95% coverage）。Mirage `npm ci --dry-run`、lint（0 errors）、typecheck、build、test（1052 passed、3 skipped）、`build:dispatch`、打包 worker 冒烟（0.10.0rc10）与 `release-notes.mjs v0.6.4` 均通过；构建 spec 含 `runtime_hooks=[...rthook_certs.py]` 与内置 `certifi/cacert.pem`。从提交 `1d6df3d` 生成的 source zip 与 wheel 另经 `check_candidate.py` 核对（版本 0.10.0rc10，382 source files / 119 wheel files）。

## 发布与滚动更新边界

沿用 [ADR 0036](0036-release-0.6.3.md) 的滚动更新边界：先 SV9（macOS x64），再 SV1（Windows x64），最后本机（macOS arm64）。每台设备使用对应的发布资产并对照 `SHA256SUMS.txt` 校验 SHA-256，停止旧进程并备份旧应用包后替换，重启后核对应用版本、内置 `mirage-dispatch --cli --version`、新进程及默认 `127.0.0.1:18765` 监听，健康检查通过后再删除旧备份与临时文件。任一步失败都必须停止新进程并恢复旧版本。配置与数据目录保持不变。

2026-12-16 滚动更新结果：发布工作流 `49700153286`（attempt 2）全部 7 个 job 通过并创建 GitHub Release `v0.6.4`（11 份资产含 `SHA256SUMS.txt`）；首次 attempt 的 macOS x64 原生桌面冒烟在渲染器阶段失败，重跑后通过。三台已安装设备按 SV9 → SV1 → 本机顺序完成更新并逐台校验 SHA-256：SV9（macOS x64）应用 `0.6.4`、内置 CLI 与独立 uv tool 均为 `0.10.0rc10`，旧进程正常退出阻塞后终止并完成替换；SV1（Windows x64）应用 `0.6.4.0`、内置 CLI `0.10.0rc10`，会话 1 进程与 `127.0.0.1:18765` 正常；本机（macOS arm64）应用 `0.6.4`、内置入口 `~/.local/bin/agent-dispatch` 与 `~/.agy-mirage/bin/agent-dispatch` 均为 `0.10.0rc10`。三台重启后 `/health` 返回 `{"status":"ok"}`，临时下载、安装器与备份清理完成。

2026-12-16 默认 HTTPS 复验：清空 `SSL_CERT_FILE`/`SSL_CERT_DIR`，用两台 macOS 已安装内置 CLI 和本机 `mimo-plan-cn` 配置对 `mimo-v2.6-pro` 各执行 1 次 JSON 精确抽取：本机 1.12 秒、33 Token，SV9 1.23 秒、35 Token，均 `accepted`/`verified`、`model_matches=true`。Windows 证书路径未改变，仅核对版本、进程、CLI 与健康端点，未新增真实模型消耗。

## 已知边界

macOS 构建未经 Apple 公证；Linux 资产由 CI 构建，但本地无 Linux 设备执行更新；SV9 Windows 备用机离线，不参与本轮；WSL 未安装 Mirage，不在本轮滚动更新范围内。
