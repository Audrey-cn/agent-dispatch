# Contributing to Mirage (`agent-dispatch/mirage`) · 贡献指南

Welcome! We warmly welcome issues, provider presets, protocol fixes, UI refinements, and upstream Pull Requests.  
欢迎任何形式的 Issue、供应商预设、协议兼容修复、UI 体验打磨与上游 PR！

## Quick Dev Setup · 本地开发与隔离沙盒

Mirage ships with a zero-risk local sandbox that **never touches** your real `~/.gemini/config/config.json`:

```bash
git clone https://github.com/Audrey-cn/agent-dispatch.git
cd agent-dispatch/mirage
npm install
npm run dev:sandbox
```

- Mock Gateway: `http://127.0.0.1:19765`
- Open the Control Deck URL printed by the sandbox. A fresh token and private temporary directory are created for each run. Local application scans and CC Switch import are disabled.
- For parallel previews set `MIRAGE_PORT`, `MIRAGE_MOCK_PORT` and `MIRAGE_UI_PORT` to three available loopback ports.

## Verification Checklist · 提交前验证清单

Before opening a Pull Request, please verify all checks pass locally:

```bash
npm run typecheck
npm run build
npm test
```

## Security & Privacy Rules · 安全与隐私红线

- **Never** commit real API keys, tokens, `config.json`, `upstreams.json`, `routes.json`, or `*.db` files.
- Keep all real-config write paths guarded behind `MIRAGE_ALLOW_REAL_CONFIG=1` in tests and sandboxes.
- Include unit tests under `packages/core/test/` or `packages/ui/test/` for protocol, sanitizer, or routing changes.

## Good First Contributions · 欢迎贡献的方向

- New provider presets & curated model catalogs (`packages/ui/src/presets.ts`, `packages/core/src/router/models-discovery.ts`)
- Model capability / thinking-tier profiles (`packages/ui/src/model-defaults.ts`, `packages/core/src/sanitizer/model-profiles.ts`)
- Inbound/outbound protocol edge cases (OpenAI / Anthropic / Responses / GenAI)
- Cross-platform desktop polish (Windows / Linux tray, installer icons, auto-restart)
