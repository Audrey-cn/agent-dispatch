<div align="center">

<img src="docs/assets/hero-dispatch.webp" alt="Agent Dispatch — Local AI Model Gateway" width="100%" />

# ⚡ Agent Dispatch

**Local-first AI model gateway &amp; protocol compatibility layer for coding agents.<br />Route OpenAI, Anthropic &amp; Gemini from `127.0.0.1` — repair broken tool calls &amp; SSE streams in flight.**

**English** · [**简体中文**](README.zh-CN.md)

<br />

[![Download Latest](https://img.shields.io/github/v/release/Audrey-cn/agent-dispatch?label=Download&style=for-the-badge&color=2563EB&logo=github)](https://github.com/Audrey-cn/agent-dispatch/releases/latest)
[![4 Protocols](https://img.shields.io/badge/Protocols-OpenAI%20%7C%20Anthropic%20%7C%20Gemini-6366F1?style=for-the-badge)](#-why-dispatch)
[![Zero Blind Replay](https://img.shields.io/badge/Guard-Zero_Blind_Replay-10B981?style=for-the-badge)](#-safety-guardrails)
[![Cross Platform](https://img.shields.io/badge/Desktop_%2B_CLI-macOS_%7C_Win_%7C_Linux-0EA5E9?style=for-the-badge)](#-download)
[![MIT License](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

</div>

---

```yaml
# $ dispatch --manifest
gateway:    127.0.0.1:18765 (Desktop Workbench + CLI · 100% local loopback)
protocols:  OpenAI Chat · OpenAI Responses · Anthropic Messages · Google Gemini
clients:    Claude Code · Codex · Cursor · Antigravity · any OpenAI/Anthropic CLI
locale:     Auto-detects LC_ALL / LC_MESSAGES / LANG (English default outside zh_*)
guarantees:
  - Repair incompatible tool schemas & argument casing locally
  - Bound malformed SSE lines; never silently replay ambiguous mid-stream failures
  - One-click client takeover with byte-for-byte snapshot rollback
```

<div align="center">

| 🔌 **4 Protocols** | 🛡️ **Zero Blind Replay** | 👁️ **Vision Relay** | 📸 **Reversible Takeover** |
| :---: | :---: | :---: | :---: |
| **One Local Entrypoint**<br /><sub>OpenAI · Responses · Anthropic · Gemini</sub> | **No Double-Charge Traps**<br /><sub>Stops &amp; shows receipts on 408/5xx drops</sub> | **Text Models See Images**<br /><sub>Native vision first · opt-in relay fallback</sub> | **Byte-for-Byte Rollback**<br /><sub>Toggle off to restore original client config</sub> |

</div>

---

## 🖥️ Desktop Workbench Preview

<table>
  <tr>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-orchestration.png"><img src="docs/assets/ui-orchestration.png" alt="Model Orchestration Workbench" width="100%" /></a><br />
      <strong>Model Orchestration</strong><br />
      <sub>Single slots &amp; role groups · Live model probe</sub>
    </td>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-inspector.png"><img src="docs/assets/ui-inspector.png" alt="Live Request Inspector & Failover Trace" width="100%" /></a><br />
      <strong>Live Request Inspector</strong><br />
      <sub>Explicit 503 failover trace · Latency &amp; tokens</sub>
    </td>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-takeover.png"><img src="docs/assets/ui-takeover.png" alt="Reversible Client Takeover" width="100%" /></a><br />
      <strong>Reversible Client Takeover</strong><br />
      <sub>One-click Claude Code / Codex binding · Snapshot rollback</sub>
    </td>
  </tr>
</table>

---

## ⚡ Why Dispatch

| When Your Agent Breaks | What Dispatch Does Locally |
| --- | --- |
| **Provider rejects tool schema (`HTTP 400`)** | Strips incompatible private keys, cleans union/empty schema edges, and locally fixes unambiguous argument casing (`type_name` → `TypeName`). |
| **SSE stream stalls or sends malformed chunks** | Bounds oversized raw SSE lines, extends first-byte/chunk waits for high-effort reasoning (`60s` / `120s`), and refuses blind auto-replay after output starts. |
| **Text-only model hits an image turn** | Routes only the image turn through your verified Vision Reader and hands the description back to the primary model. |
| **Silent quota burn &amp; flaky proxy routes** | **Usage &amp; logs** tracks every hop, repair, latency, and daily budget cap; direct vs. proxy health checks only suggest switches after two consistent probes. |

---

## 🧭 Architecture

```mermaid
flowchart LR
    C["Coding Agents & Clients\nClaude Code · Codex · Cursor · Antigravity"] --> G["Dispatch Gateway · 127.0.0.1"]
    subgraph G["Agent Dispatch (Desktop + CLI)"]
      direction TB
      R["Protocol Translation & Role Routing"]
      S["Tool Schema Repair & Bounded SSE Guard"]
      V["Vision Relay · Explicit Backup · Health Check"]
      L["Live Inspector · Token & Daily Budget Guard"]
    end
    G --> U["Upstream Providers\nOpenAI · Anthropic · Gemini · Custom Relays"]
```

---

## 📦 Download

Latest stable release: **[Dispatch v1.0.15](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.15)** · [All Releases](https://github.com/Audrey-cn/agent-dispatch/releases) · [Changelog](CHANGELOG.md) · [SHA-256 Checksums](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/SHA256SUMS.txt)

| Platform | Primary Installer | Alternative |
| --- | --- | --- |
| **macOS · Apple Silicon** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-arm64-mac.zip) |
| **macOS · Intel** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-mac.zip) |
| **Windows x64** | [Installer (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch.Setup.1.0.15.exe) | [Portable (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch.1.0.15.exe) |
| **Linux x64** | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-linux-x86_64.AppImage) | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-linux-amd64.deb) |

> macOS builds require **macOS 12+** and are currently not notarized by Apple.

<details>
<summary><strong>Upgrading from an older Dispatch version or legacy Mirage 0.6.x</strong></summary>

- **Existing Dispatch users:** **Settings → General → Software updates → Check for updates**.
- **Legacy Mirage 0.6.x users:** Back up settings, quit Mirage after active requests finish, and install Dispatch manually. First launch migrates providers, slots, and recovery snapshots automatically. See [Upgrade &amp; Migration Guide](docs/upgrade.md).

</details>

---

## 🚀 Quick Start (60 Seconds)

1. **Add a Provider** — Open **Providers → Add provider**, pick a protocol (OpenAI / Responses / Anthropic / Gemini), and enter your API key.
2. **Create a Slot** — Open **Model orchestration** to bind a single model or multi-role group *(live tests may use provider quota)*.
3. **Connect a Client** — Toggle takeover on in **Clients**, or point any CLI to `127.0.0.1:18765` with the generated local key.
4. **Verify Live** — Send one prompt and inspect the exact upstream hop, repairs, and token breakdown in **Usage &amp; logs**.

---

## 🛡️ Safety Guardrails & Docs

- **Explicit opt-in only:** Vision relay, dedicated web search, image generation routing, and global backups all start **off**.
- **Zero blind replay:** HTTP `429`/`503` can trigger an authorized backup; ambiguous `408`/`500`/`502`/`504` or mid-stream drops halt cleanly and display tool receipts.
- **Deep dives:** [Response Policy](docs/10-RESPONSE-POLICY.md) · [Search, Proxy &amp; Budgets (EN)](docs/search-proxy-budgets.md) · [Accounts &amp; Recovery](docs/11-ACCOUNTS-AND-RECOVERY.md) · [Provider Compatibility](docs/provider-compatibility.md) · [Architecture Panorama](PROJECT_PANORAMA.md)

---

## 🛠️ Development & Contributing

Requires **Node.js 22.13+ (22.x) or 24+** and `npm`.

```bash
npm ci
npm run dev:sandbox       # Isolated sandbox with mock providers
npm test                  # Full Vitest suite (100+ test files)
npm run start:desktop     # Launch Electron workbench
```

**Join in:** [First PR guide](CONTRIBUTING.md#first-pr) · [Good first issues](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [Provider reports (#12)](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [Tray reports (#15)](https://github.com/Audrey-cn/agent-dispatch/issues/15)

---

## Maintainer's Note on Open Research

I oppose [Anthropic's different rules for public and internal models in LLM pretraining research](https://www.anthropic.com/news/expanding-safeguards-ai-research). I ask Anthropic and those acting on its behalf to refrain from using this project for training, evaluation, or improving Claude and Claude Code.

This is a voluntary request from the maintainer. It changes no license, grants no additional rights, and does not restrict independent developers' choice of tools.
