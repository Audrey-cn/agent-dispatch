# Contributing to Dispatch (`agent-dispatch`) · 贡献指南

Welcome! We warmly welcome issues, provider presets, protocol fixes, UI refinements, and upstream Pull Requests.  
欢迎任何形式的 Issue、供应商预设、协议兼容修复、UI 体验打磨与上游 PR！

## First PR

**只想先跑一条测试？** 在仓库根目录安装依赖后，用模拟的供应商响应验证模型列表翻页。无需 API 密钥、付费调用或启动桌面端。现有共测请优先补充到下方对应讨论。

Use Node.js 22.13+ on the 22.x line or Node.js 24+ with npm. From a fresh clone, run the following commands at the repository root. Dependency installation needs registry access. The test uses local fixtures.

```sh
npm ci
npm test -- packages/core/test/model-discovery-hints.test.ts
```

Start with the [catalog helper](packages/core/test/model-discovery-hints.test.ts). It records the request count and query strings. If a second page repeats its cursor, should the first page be shown as a complete catalog? [Issue #21](https://github.com/Audrey-cn/agent-dispatch/issues/21) gives the expected behavior. Pick an [open starter task](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) and check for a PR in progress before coding. English and Chinese are welcome.

| What you observed / 反馈方向 | Where to contribute / 入口 |
| --- | --- |
| Provider, model or routing compatibility / 供应商与模型 | Append a [sanitized observation](docs/provider-compatibility.md) to [#12](https://github.com/Audrey-cn/agent-dispatch/issues/12). |
| Windows or Linux tray behavior / 托盘 | Add your OS, desktop environment and observed behavior to [#15](https://github.com/Audrey-cn/agent-dispatch/issues/15). |
| A separate reproducible bug / 独立缺陷 | [Search first](https://github.com/Audrey-cn/agent-dispatch/issues), then [file a minimal report](https://github.com/Audrey-cn/agent-dispatch/issues/new?template=bug_report.yml). |

## Quick Dev Setup · 本地开发与隔离沙盒

To try the UI with a mock upstream, run the sandbox from a fresh clone. If you already ran `npm ci` above, skip to `npm run dev:sandbox`.

```bash
git clone https://github.com/Audrey-cn/agent-dispatch.git
cd agent-dispatch
npm ci
npm run dev:sandbox
```

- Mock Gateway: `http://127.0.0.1:19765`
- Open the Control Deck URL printed by the sandbox. A fresh token and private temporary directory are created for each run. Local application scans and CC Switch import are disabled.
- For parallel previews set `DISPATCH_PORT`, `DISPATCH_MOCK_PORT` and `DISPATCH_UI_PORT` to three available loopback ports.

## Verification Checklist · 提交前验证清单

Before opening a Pull Request, please verify all checks pass locally:

```bash
npm run typecheck
npm run build
npm test
```

## Security & Privacy Rules · 安全与隐私红线

- **Never** commit real API keys, tokens, `config.json`, `upstreams.json`, `routes.json`, or `*.db` files.
- Keep all real-config write paths guarded behind `DISPATCH_ALLOW_REAL_CONFIG=1` in tests and sandboxes.
- Include unit tests under `packages/core/test/` or `packages/ui/test/` for protocol, sanitizer, or routing changes.

## Good First Contributions · 欢迎贡献的方向

- New provider presets & curated model catalogs ([offline preset walkthrough](docs/provider-preset-contributing.md), [shared definitions](packages/core/src/router/provider-presets.ts), [model discovery](packages/core/src/router/models-discovery.ts))
- [Community provider and model compatibility reports](docs/provider-compatibility.md) · 社区兼容性共测
- [English guide to search, proxy selection and usage budgets](docs/search-proxy-budgets.md)
- Model capability / thinking-tier profiles (`packages/ui/src/model-defaults.ts`, `packages/core/src/sanitizer/model-profiles.ts`)
- Inbound/outbound protocol edge cases (OpenAI / Anthropic / Responses / GenAI)
- Cross-platform desktop polish (Windows / Linux tray, installer icons, auto-restart)
