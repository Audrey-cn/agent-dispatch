<div align="center">
  <img src="apps/desktop/branding/DispatchDock.png" alt="Dispatch" width="88" />
  <h1>Dispatch</h1>
  <p><strong>Local-first AI model gateway &amp; protocol compatibility layer for coding agents.</strong></p>
  <p>
    <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest"><img src="https://img.shields.io/github/v/release/Audrey-cn/agent-dispatch?style=flat-square&color=2563eb" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-64748b?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square" alt="Node 22+" />
  </p>
  <p>
    <a href="#download">Download</a> ·
    <a href="#why-dispatch">Why Dispatch</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#development">Development</a> ·
    <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

---

**Dispatch** runs a local desktop workbench and CLI gateway (`127.0.0.1`) between your AI coding clients and model providers. Route requests across **OpenAI Chat Completions**, **OpenAI Responses**, **Anthropic Messages**, and **Google Gemini** native APIs—repair incompatible tool schemas and SSE streams in flight, and audit every forwarded call locally.

> **Language support:** Dispatch automatically detects your system locale (`LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`, and OS/browser locale)—launching in **English by default** outside Chinese locales, and Chinese in `zh_*` / `zh-*` locales. You can switch languages anytime in Settings.

---

## Why Dispatch?

| Pain Point | How Dispatch Handles It |
| --- | --- |
| **Fragmented provider protocols** | Connect OpenAI, Anthropic, Gemini, and OpenAI-compatible relays once; expose clean model slots to any desktop or CLI coding client. |
| **Broken tool schemas & flaky SSE streams** | Strips provider-specific schema keys, locally fixes unambiguous tool-argument casing (`type_name` → `TypeName`), bounds oversized SSE lines, and **refuses blind auto-replay** on ambiguous mid-stream failures (HTTP 408/500/502/504). |
| **Text-only models hitting image inputs** | Optional verified **Vision Relay** describes images for a text-only primary model only when needed—native vision always takes priority. |
| **Black-box client overrides** | One-click client takeover backed by reversible snapshots; turn takeover off to restore your original config byte-for-byte. |
| **Silent quota burn & hidden latency** | **Usage & logs** records every provider hop, repair, vision relay, backup trigger, latency, and daily budget guard locally. |

---

## How It Works

```mermaid
flowchart LR
    C["Coding Agents & Clients\n(Claude Code · Codex · Cursor · Antigravity · CLI)"] --> G["Dispatch Local Gateway\n127.0.0.1"]
    subgraph G["Dispatch Local Gateway (Desktop + CLI)"]
      direction TB
      R["Protocol Translation\n& Model Orchestration"]
      S["Tool Schema Repair\n& Bounded SSE Guard"]
      V["Vision Relay · Explicit Backup\n& Direct/Proxy Health Check"]
      L["Live Inspector\nUsage · Latency · Budget"]
    end
    G --> U["Upstream Providers\nOpenAI · Anthropic · Gemini · Custom Relays"]
```

---

## Download

Latest stable release: **[Dispatch v1.0.14](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.14)** ([All Releases](https://github.com/Audrey-cn/agent-dispatch/releases) · [Changelog](CHANGELOG.md) · [SHA-256 Checksums](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/SHA256SUMS.txt))

| Platform | Primary Installer | Alternative |
| --- | --- | --- |
| **macOS · Apple Silicon** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-arm64-mac.zip) |
| **macOS · Intel** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-mac.zip) |
| **Windows x64** | [Installer (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch.Setup.1.0.14.exe) | [Portable (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch.1.0.14.exe) |
| **Linux x64** | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-linux-x86_64.AppImage) | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-linux-amd64.deb) |

> **System notes:** macOS builds require **macOS 12+** and are currently not notarized by Apple.

<details>
<summary><strong>Upgrading from an older version or legacy Mirage 0.6.x</strong></summary>

- **Already using Dispatch:** Open **Settings → General → Software updates → Check for updates**, download, verify, and install.
- **Coming from legacy Mirage 0.6.x:** Back up your settings, wait for active requests to finish, quit Mirage, and install Dispatch manually. On first launch, Dispatch migrates providers, slots, and recovery snapshots from the default directory. See the full [Upgrade & Migration Guide](docs/upgrade.md).

</details>

---

## Quick Start

1. **Add a Provider:** Open **Providers → Add provider**, verify the endpoint and protocol (OpenAI Chat Completions / Responses / Anthropic Messages / Google Gemini), and enter your API key.
2. **Create a Model Slot:** Open **Model orchestration** to bind a single model or multi-role group. Optionally run **Test model** to verify text and native vision support *(note: live tests may consume provider quota)*.
3. **Connect a Client:** Open **Clients**, select your coding client, and toggle gateway takeover on (or copy the local endpoint & client key for manual setup).
4. **Inspect Live Traffic:** Send a prompt and open **Usage & logs** to verify the upstream route, latency, schema repairs, and reported token usage. Toggle takeover off anytime to restore your previous client config.

---

## Core Capabilities & Safety Guardrails

- **No silent auto-replay on ambiguous failures:** Explicit rejections (HTTP 429 / 503) can trigger an authorized backup. After HTTP 408 / 500 / 502 / 504, dropped connections, or mid-stream failures, Dispatch stops and shows tool receipts in **Usage & logs** instead of silently double-charging or re-running side effects.
- **Adaptive waiting for reasoning & tool calls:** Standard models running tool tasks at `high` / `xhigh` / `max` effort wait up to 60s for first byte and 120s between stream chunks by default.
- **Explicit opt-in for extra calls:** Vision relay, dedicated web search, image generation routing, and global backups all default **off** and only fire when explicitly configured.
- **Direct vs. proxy health checks:** Automatic mode only recommends switching routes after two consistent probes where the slower route is ≥1.6× slower and ≥200ms behind.

### Documentation
- [Response Policy, Rate Limits & Reasoning Guard](docs/10-RESPONSE-POLICY.md)
- [Web Search, Proxy Selection & Usage Budgets (EN)](docs/search-proxy-budgets.md)
- [Accounts, Backups & Recovery](docs/11-ACCOUNTS-AND-RECOVERY.md)
- [Community Provider Compatibility Reports](docs/provider-compatibility.md) · [Model Presets](docs/model-presets.md)
- [Architecture Panorama](PROJECT_PANORAMA.md) · [Code Index](INDEX.md) · [Vision Fallback Example](docs/examples/vision-fallback.mjs)

---

## Development

Requires **Node.js 22.13+ (22.x) or 24+** and `npm`. Desktop source builds require macOS 12+ on Apple platforms (Electron 43).

```bash
npm ci
npm run dev:sandbox       # Isolated sandbox with mock services (safe for local dev)
npm test                  # Full Vitest test suite (100+ test files)
npm run start:desktop     # Launch Electron desktop workbench
```

Build platform installers with `npm run dist:mac`, `npm run dist:win`, or `npm run dist:linux`.

**First contribution?** [Test catalog pagination offline](CONTRIBUTING.md#first-pr) · [Good first issues](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [Provider reports (#12)](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [Windows/Linux tray reports (#15)](https://github.com/Audrey-cn/agent-dispatch/issues/15)

---

## Maintainer's Note on Open Research

I oppose [Anthropic's different rules for public and internal models in LLM pretraining research](https://www.anthropic.com/news/expanding-safeguards-ai-research). I ask Anthropic and those acting on its behalf to refrain from using this project for training, evaluation, or improving Claude and Claude Code.

This is a voluntary request from the maintainer. It changes no license, grants no additional rights, and does not restrict independent developers' choice of tools.
