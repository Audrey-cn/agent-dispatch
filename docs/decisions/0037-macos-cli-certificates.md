# ADR 0037 · macOS 内置 CLI 证书信任路径

## 背景与根因

`Mirage` 桌面包内置的 `mirage-dispatch`（同时作为 `~/.agy-mirage/bin/agent-dispatch` 与 `~/.local/bin/agent-dispatch` 使用）在 macOS 上直连供应商 HTTPS 时，默认环境会在约 30–50ms 内返回 `network_error`。

根因是打包运行时与宿主证书路径不匹配：PyInstaller 冻结的 Python 3.11.9 framework 构建，其 OpenSSL 编译默认目录为 `/Library/Frameworks/Python.framework/Versions/3.11/etc/openssl`，该目录在包内和常见宿主上都不存在；[HTTP 传输实现](../../src/agent_dispatch/http_api.py) 使用默认 `http.client.HTTPSConnection`，证书校验失败被归类为 `network_error`。安装包已随 `mcp → httpx → certifi` 携带 `_internal/certifi/cacert.pem`，但运行时没有使用它。桌面启动 worker 的白名单环境也会移除 `SSL_CERT_FILE`。

该问题在 `v0.6.2`/`0.10.0rc8` 到 `0.6.3`/`0.10.0rc9` 之间没有相关代码差异，属于既有打包遗漏；此前本地/CI 冒烟只验证了回环 HTTP，没有覆盖冻结进程的默认公网 TLS 校验。

## 决策

- 新增打包运行时钩子 [`mirage/scripts/dispatch-build/rthook_certs.py`](../../mirage/scripts/dispatch-build/rthook_certs.py)：仅在 macOS（`sys.platform == "darwin"`）且未设置 `SSL_CERT_FILE` 或 `SSL_CERT_DIR` 时，将 `SSL_CERT_FILE` 指向 `certifi.where()`。显式设置任一证书环境变量的调用方保持原值；其他平台不改变默认证书处理；运行期若缺少证书则保持未设置，不阻断本地计数、JSON 与 MCP，打包完整性由构建断言兜底。
- [`mirage/scripts/build-dispatch.mjs`](../../mirage/scripts/build-dispatch.mjs) 通过 `--runtime-hook` 把该钩子编入冻结程序，并显式 `--collect-data certifi`；构建后断言生成的 spec 的 `runtime_hooks` 包含钩子、`_internal/certifi/cacert.pem` 存在且与构建环境 `certifi.where()` 文件逐字节一致；冒烟前移除 `SSL_CERT_FILE`/`SSL_CERT_DIR`，让冻结程序实际走默认路径。
- [`mirage/scripts/dispatch-build/pyproject.toml`](../../mirage/scripts/dispatch-build/pyproject.toml) 显式声明 `certifi` 依赖并更新锁定文件，避免依赖 `mcp` 的传递依赖。
- 覆盖范围仅冻结的 macOS 桌面内置 CLI。已安装的 `0.6.3` 应用包不会因源码修改自动改变，需重建/重新发布后生效；独立 Python wheel 仍使用宿主 Python 的默认证书路径。

## 验收方法

```sh
uv run --no-sync pytest -q tests/test_dispatch_build.py
cd mirage
npm run build:dispatch
node scripts/smoke-dispatch.mjs
```

2026-12-16 实测：`tests/test_dispatch_build.py` 8 项通过；`npm run build:dispatch` 生成 arm64 冻结程序，日志确认包含自定义 runtime hook，spec 记录 `runtime_hooks=[...rthook_certs.py]`，内置 `certifi/cacert.pem` 与构建环境 SHA-256 一致（`bb92c6ac…be00d1`），去掉证书环境变量的冻结 MCP 冒烟与 `smoke-dispatch.mjs` 通过。以重建后的 `mirage/output/dispatch-build/dist/mirage-dispatch/mirage-dispatch --cli`、清空 `SSL_CERT_FILE`/`SSL_CERT_DIR`、使用本机 `mimo-plan-cn` 配置对 `mimo-v2.6-pro` 发起 1 次真实 JSON 精确验收抽取：首次重建 2.9 秒、43 Token，最终重建 2.03 秒、36 Token，均为状态 `accepted`、原因 `verified`，观测模型 `mimo-v2.6-pro`，`model_matches=true`。

修复前对照（同一 0.10.0rc9 冻结代码）：默认环境 `uncertain/network_error`（0 Token、约 33–49ms）；设置 `SSL_CERT_FILE=/etc/ssl/cert.pem` 后通过。Windows 内置 CLI 使用系统证书库，SV9 独立 uv tool 使用宿主 Python 默认路径，均不属此问题。

2026-12-16 随 Mirage 0.6.4 / Dispatch 0.10.0rc10 发布（发布与滚动更新记录见 [ADR 0038](0038-release-0.6.4.md)）：清空 `SSL_CERT_FILE`/`SSL_CERT_DIR` 后，本机 arm64 与 SV9 x64 已安装内置 CLI 各完成 1 次真实 JSON 抽取（1.12 秒/33 Token、1.23 秒/35 Token，均 `accepted`/`verified`、`model_matches=true`）。

## 回退与限制

如运行时钩子造成异常，可移除 `build-dispatch.mjs` 中的 `--runtime-hook` 与证书断言后重建；临时绕过可在外部启动时显式设置 `SSL_CERT_FILE`。外部覆盖不适用于桌面自己派生的 worker 环境（白名单会剥离该变量），因此正式修复必须随冻结包发布。
