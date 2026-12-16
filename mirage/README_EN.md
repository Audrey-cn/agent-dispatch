<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="./docs/assets/mirage/hero-mobile-en.png">
    <img src="./docs/assets/mirage/hero-en.png" width="100%" alt="Mirage · One conversation. Many models. Available on macOS, Windows and Linux.">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest"><img src="./docs/assets/mirage/cta-download-en.svg" width="150" align="middle" alt="Download Mirage for desktop"></a><br>
  <sub><a href="#quick-start">Quick&nbsp;start</a>&ensp;·&ensp;<a href="#live-demos">Demos</a>&ensp;·&ensp;<a href="#connect-other-clients">Clients</a>&ensp;·&ensp;<a href="../README.md">Agent&nbsp;Dispatch</a>&ensp;·&ensp;<a href="./README.md">简体中文</a></sub>
</p>

**Mirage is an open-source local multi-model gateway and Agent Dispatch control deck.** One shared provider catalog powers two independent cores: **Model Routing & Client Gateway** (connect OpenAI, Anthropic, Google Gemini, or compatible APIs into Antigravity, Claude, Codex, and more) and **Agent Dispatch Hub** (a streamlined 3-tab workspace with 5 engineering specialty roles so any desktop or CLI agent can delegate tasks via a single prompt).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/mirage/roles-en.png">
    <img src="./docs/assets/mirage/roles-light-en.png" width="100%" alt="The custom Polaris slot in Mirage shows a primary model, vision and executor roles, and a fallback.">
  </picture>
  <br><sub>Sample model aliases　<a href="./docs/assets/mirage/roles-en.png">Dark</a>　/　<a href="./docs/assets/mirage/roles-light-en.png">Light</a></sub>
</p>

## Name your own slots

A **slot** is an entry in the Antigravity model menu. We called ours **Polaris**. Name yours after a project, a team, or anything you like. You can change the name and the models behind it independently.

### Bring your own orchestrator

Mirage offers a local alternative to Antigravity’s built-in [Orchestrator](https://antigravity.google/docs/models/#orchestrator). Select Polaris in the client and stay in the same conversation. Mirage routes each turn according to the rules you set.

- **Discuss a change.** The primary model plans the work and reviews it.
- **Attach a screenshot.** The vision model can answer directly or send a description back to the primary.
- **Get a tool result.** The executor can take the next turn. You can also define roles that match keywords or file extensions.

Switch the slot’s primary provider in Mirage and **the next request takes the new route**. Open Requests to see which model answered, how long it took, and whether a fallback was used.

## How it works

### What happens to your image if the primary model hits a rate limit?

Ask Polaris for alt text for the app icon. The vision model describes the image. The primary hits a rate limit before producing output, so Mirage passes the same description to the fallback. **The client sends just one request.**

This local demo runs the real Mirage gateway with simulated responses from three APIs in sequence — Gemini, Anthropic Messages, and OpenAI Chat Completions.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="./docs/assets/mirage/relay-mobile-en.svg">
    <img src="./docs/assets/mirage/relay-en.svg" width="100%" alt="Local demo. Vision receives a PNG, the primary receives text and returns HTTP 429, and the fallback receives the same text and returns HTTP 200.">
  </picture>
</p>

<details>
<summary><strong>Run the example locally</strong> · No API keys required</summary>

From the repository root, use Node.js 22 or later. If the dependencies and core build are already in place, run only the last line.

```bash
npm ci
npm run build:core
node docs/examples/vision-fallback.mjs
```

The [example](./docs/examples/vision-fallback.mjs) runs the real Mirage gateway with scripted local providers, temporary storage and ephemeral ports. It checks the image and text payloads, call order, final answer and inspector record. The model responses and rate limit are fixtures, so this demonstrates routing behavior only.

Set up a fallback in advance. Once streaming output has started, Mirage won’t replay the request from the beginning. A vision description can miss details. See [response policies and rate limits (Chinese)](./docs/10-RESPONSE-POLICY.md).

</details>

<details>
<summary><strong>View the architecture</strong> · Clients, local gateway and upstream models</summary>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/mirage/architecture-dark-en.svg"><img src="./docs/assets/mirage/architecture-light-en.svg" alt="Mirage architecture: clients, local gateway, upstream models" width="100%"></picture></p>

</details>

### What else can the gateway handle?

| Scenario | How Mirage helps |
| --- | --- |
| Incompatible tool schemas | Clean up tool definitions and convert field types for the provider. Inspect the changes in Requests. |
| Reasoning without an answer | Adjust thinking budgets to the task. When the policy allows, Thought Guard can make one extra request for a final answer. |
| A model lacks search or image generation | Connect a search provider that returns sources or expose your image service through local MCP. |
| Unexplained delays | Compare time to first useful output with total time, and trace tool results, continuations, rate limits and fallback attempts. |
| A change needs to be undone | Back up the client configuration before enabling the bridge. Restore the previous configuration or return to direct access. |

**Data and costs**　The gateway runs locally. Inference requests go to the services you select. Auxiliary models, fallback calls, search and image generation can incur additional charges. Check that each service may receive the conversation before switching.

## Live demos

These recordings use an earlier desktop UI with local mock providers. See the [workspace](#workspace) for the current interface. Latency and usage are illustrative.

<details>
<summary><strong>Switch models in one conversation</strong> · 17 seconds</summary>

In this demo, we named the slot Development. Switching its provider from Vector to Relay sends the next message to the new provider while keeping the same name in the client. Open Requests to see which model responded, how long it took and whether a fallback was used.

<p align="center">
  <img src="./docs/assets/mirage-walkthrough-en.gif" width="960" alt="Switch Development from Vector to Relay, check the next request, and toggle light and dark modes" /><br/>
  <sub><a href="./docs/assets/preview-routing-dark-en.png">Full-size screenshot</a> · <a href="./docs/assets/preview-slots-light-en.png">Light mode</a></sub>
</p>

</details>

<details>
<summary><strong>One tool request, five fixes</strong> · Search, image generation and request details</summary>

<p align="center">
  <img src="./docs/assets/capabilities-repair-en.gif" width="920" alt="Open search and image settings, then inspect five corrections to a tool schema in Requests" /><br/>
  <sub>Capabilities and request repair · Desktop recording with a local mock provider. <a href="./docs/assets/repair-detail-en.png">View the full repair report</a></sub>
</p>

### Extend a model’s capabilities

| Goal | What Mirage does | Where to start |
| --- | --- | --- |
| Give a text model a screenshot | Vision relay asks a vision model to describe the image and sends the description back. Fine details can be lost. | Model routing → Orchestration → vision model |
| Choose different models for browsing and research | Identify subtasks by their tools and route browser, research and lightweight background requests separately while retaining Antigravity’s UI. | Capabilities → subagent routing |
| Recover an answer when reasoning consumes the budget | Thought Guard detects repetitive reasoning or a missing final answer and can request a concise continuation when the configured rules allow it. | Capabilities → Thought Guard |

### Clean up model requests

In the recording, the client sends a tool called `lookup`. Its schema gives a length limit as a string and requires a field that does not exist. Here is what crossed the gateway in that request.

| Field | Client input | Mock OpenAI provider received |
| --- | --- | --- |
| Object and string types | `OBJECT`, `STRING` | `object`, `string` |
| Length limit | `"maxLength": "50"` | `"maxLength": 50` |
| Required fields | `["query", "stale"]` | `["query"]` |
| Provider-specific ordering | `propertyOrdering` | Removed |

The request returned HTTP 200. Its report shows **one integer conversion and four schema corrections**. On the way back, Mirage can also recover objects, arrays and numbers from stringified tool arguments using the declared types. Schema cleanup does not redact sensitive content.

### Repair native tool workflows

- **Web search.** When the main model cannot handle an Antigravity search request, Mirage can use Gemini or an external search service and return results with sources. Availability depends on credentials and network access.
- **Image generation.** Connect an image provider in Capabilities. A local MCP service exposes the tool to Antigravity. An incomplete setup links back to the relevant settings. Restart when prompted after installing MCP.
- **Interrupted calls.** The OpenAI and Anthropic adapters can add a placeholder when an interrupted tool call has no matching result. This keeps the next turn’s history valid without claiming the tool succeeded.
- **Attachments.** Supported Anthropic requests can use native PDF document blocks. Unsupported attachments may fall back to a text notice. Inspect the request to see how each was handled.

</details>

## Quick start

Choose a file from [GitHub Releases](https://github.com/Audrey-cn/agent-dispatch/releases/latest). The `*` below stands for the version number.

| Platform | Download |
| --- | --- |
| macOS · Apple silicon | `Mirage-*-arm64.dmg` |
| macOS · Intel | `Mirage-*.dmg` without the `arm64` suffix |
| Windows · x64 | `Mirage.Setup.*.exe` installer or `Mirage.*.exe` portable |
| Linux · x64 | `Mirage-*-linux-x86_64.AppImage` or `Mirage-*-linux-amd64.deb` |

Apple has not notarized the macOS builds. Check the download source and `SHA256SUMS.txt`, and review your operating system’s security prompts.

1. **Add a provider.** In Providers, enter the endpoint and API key, then choose the model and protocol. Mirage supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and the native Gemini API. Other services can use a compatible protocol. Features vary by service and model.
2. **Name a slot.** In Model routing, enter the name to display in Antigravity. Pick one model or combine models under Orchestration. Add a fallback if needed. Both **Test route** and **Test group** send real requests and may incur charges.
3. **Enable the bridge.** Save your work, then select **Enable bridge → Back up and apply**. Restart Antigravity and choose the new slot in a conversation.
4. **Verify the route.** Send a short message. In Mirage, open Requests and match the time, slot, provider and response status.

**To restore your previous configuration**, open **Model routing → Restore configuration**, select **Previous configuration** and restart Antigravity. If you previously used a different gateway, this restores it. Choose **Official direct** to remove the gateway and custom model list. Find older snapshots under **Settings → Configuration & backups**.

> Keep Mirage running in the background while the bridge is active. Changing the primary provider generally takes effect on the next request. Follow the restart prompt after enabling or restoring the bridge or changing the client’s model list.

**On Mac**, closing the main window hides the Dock icon and keeps the gateway running. Click the V in the menu bar to open the quick panel. Reopening the console brings back the Dock icon. Minimizing keeps it visible.

### No API key yet? Try a free route

Start with the [Agnes AI console](https://platform.agnes-ai.com/). When we checked the [international API price list](https://agnes-ai.com/en/docs/pricing) on December 12, 2026, the `default` trial listed **$0** for input, cached input and output on `agnes-3.0-flash`. Agent Plan billing is separate. Prices and rate limits can change, so check which tier applies to your key first.

1. In **Providers**, choose **OpenAI Chat Completions**. Following the [official quickstart](https://agnes-ai.com/en/docs/quickstart), enter `https://apihub.agnes-ai.com/v1` and your own API key, then select `agnes-3.0-flash`.
2. Create a separate slot with no fallback. Click **Test route** and compare **Requests** with your provider bill. The test sends a real request. Other models in an orchestration have their own charges.

## Workspace

The desktop app opens on **Clients**. Use **Routes** above the client list to change models. **Health** is at the bottom of the sidebar. If another program changes the Antigravity configuration, use **Review changes** to compare the current gateway with the proposed one before choosing whether to reconnect.

Open **Agent Dispatch** in the sidebar for a standalone 3-tab workspace decoupled from client routing: **Dispatch Hub** (global kill switch plus a one-prompt CLI + Skill setup that works with any desktop or terminal agent), **Dispatch Pool** (auto-scans local Claude Code / Codex CLIs, reuses your provider catalog, and assigns primary/fallback routes across **Docs & Text / Frontend & UI / Coding & Fixes / Architecture & Review / Vision** with non-chat media models excluded), and **Task Logs** (live receipts, artifact verification, recovery hints, and adaptive routing stats). [Setup & architecture (Chinese)](../docs/58-mirage.md)

Screenshots from earlier versions use sample data. Usage and latency figures are for illustration only.

<table>
<tr><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-routing-dark-en.png" alt="Model routing"/><br/><b>Model routing</b> · slots, fallback, one-click test</td><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-capabilities-dark-en.png" alt="Capabilities"/><br/><b>Capabilities</b> · search, images, Thought Guard</td></tr>
<tr><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-inspector-en.png" alt="Requests"/><br/><b>Requests</b> · usage, error hints, redacted report</td><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-slots-light-en.png" alt="Light mode"/><br/><b>Light mode</b> · model slots</td></tr>
</table>

- **Routing and orchestration.** Reorder slots in the Antigravity menu, set a default, or offer multiple reasoning levels for one slot.
- **Notifications and recovery.** Cycle through pending notices. Select a background error notification to open the matching request. Delivery depends on system permissions and preferences.
- **Language and appearance.** Use Settings to switch between English and Simplified Chinese or light and dark themes.
- **Accounts and budgets.** Review usage by provider, role and client key in Requests. Set model prices, slot budgets and allowed fallback providers. Charges are estimated locally.
- **Recovery and sync.** Review changes before restoring a local version. Transfer redacted provider settings, slots and orchestration rules manually via an encrypted file or WebDAV. Supply credentials on the destination device. [Guide in Chinese](./docs/11-ACCOUNTS-AND-RECOVERY.md)

## Connect other clients

Mirage supports direct client setup. Close the target app, open Clients, toggle the client, choose a slot and review the file list. Reopen the client, send one request and refresh to verify. Toggle again to restore. Batch actions are below the list. Antigravity has its own confirmation. [Compatibility and recovery](../docs/decisions/0025-client-takeover.md)

Claude Code and Gemini CLI also offer Temporary launch in client details: pick a model and open the client in a separate terminal with a temporary environment-only key, without editing configuration files. The key is revoked when the process or Mirage exits. [Temporary launch decision (Chinese)](../docs/decisions/0034-mirage-client-launch.md).

For local API access alone, skip the Antigravity bridge. Under Clients → Manual setup and keys, select the slots each client can use. Copy the new key immediately and enter it in the client along with its endpoint and slot ID. Send a message and check for the first successful request in Mirage. The default address is `127.0.0.1:18765`. Check the running app for the actual port.

**Share routes across clients.** In our example, Antigravity displays Polaris and other clients use the model ID `polaris` for the same route. A slot with several reasoning levels can expose more than one ID. Copy the exact ID from Clients.

CC Switch users can still choose from eight optional imports at the bottom of Clients. Leave “Switch after import” or “Add to app config” off. After importing, edit `Mirage Local`, replace the placeholder with your client key and save before enabling it.

<details>
<summary><strong>See all eight import options, API endpoints and key setup</strong></summary>

The eight targets are Claude Code, Claude Desktop, Codex, Gemini CLI, OpenCode, Pi, Grok Build and Hermes. [See which clients were tested in v0.4.0 (Chinese)](./docs/reviews/2026-12-12-cc-switch/acceptance.md)

![The Clients page with client keys and the Verify access action](./docs/assets/mirage/clients-light-en.png)

Port `18768` is an example. Copy the address from Clients in your own installation. [View the eight CC Switch import options](./docs/assets/mirage/cc-switch-light-en.png)

| Protocol | Common endpoints |
| --- | --- |
| Google GenAI | `/v1beta/models`, `:generateContent`, `:streamGenerateContent` |
| OpenAI-compatible | `/v1/models`, `/v1/chat/completions`, `/v1/responses` |
| Anthropic-compatible | `/v1/messages`, `/v1/messages/count_tokens` |
| Image generation over MCP | `/mcp` with its own authorization header |

**Migrating from older builds.** For a 401 response, replace the old `mirage-local` placeholder with the key shown in Clients. Administration, model requests, the Antigravity bridge and image MCP have separate credentials. Keep upstream keys and admin tokens out of client settings.

**Where data goes.** Mirage stores its configuration and credentials under `~/.agy-mirage/` by default. Requests go to your selected providers. Search, vision relay and image generation may send relevant content to additional services. Before switching providers, check that you can share the conversation context with the new service. Keep local configurations, backups and keys private.

</details>

<details>
<summary><strong>Desktop updates</strong></summary>

Mirage checks stable GitHub releases by default. After three idle minutes the gateway downloads an update in the background at up to 2 MiB/s. New requests pause the transfer until the gateway is idle again. A prompt appears after size and SHA-256 verification. Installation and the brief gateway restart require your confirmation. You can queue installation until active requests finish, cancel the wait, or postpone the reminder for two hours in the current session.

Find Software updates at the bottom of Settings → General. Automatic checks include reminders and default to on. Disable idle downloads for notifications only. You can check manually or skip a version. Installation requires confirmation. The first main window after an upgrade shows the current release highlights.

One-click installation requires default launch settings and a writable macOS installation in `/Applications` or `~/Applications`, or a standard per-user Windows x64 installation. On macOS, Mirage attempts to restore the old app if the replacement exits during startup. On Linux, portable Windows and unsupported installations, Mirage reveals the downloaded file for manual installation.

Mirage retries a release check up to twice after a connection interruption, timeout or temporary GitHub outage. Rate limits, certificate errors and missing files have separate messages. The local data folder retains one `last-update-issue.json` with the time, app version, error codes and recovery status of the most recent check that encountered an error.

If your build lacks the update button, use the [latest release](https://github.com/Audrey-cn/agent-dispatch/releases/latest). The checksum manifest and installer share a release channel. Review the operating system’s signing prompts as well.

</details>

<details>
<summary><strong>Optional local template study</strong></summary>

Off by default. In Settings → Privacy, opt in on this device to see how often new streaming requests finish in one attempt. The study excludes conversation content, identities, model names and keys. By default you preview and save weekly reports manually.

Paired Macs can opt in separately to automatic delivery. The designated Mac collects eligible reports for full weeks after opt-in. Reports expire 28 days after the reporting week ends. You can turn delivery off or clear the inbox sooner. Disabling the study also clears local samples and pending reports. [Sampling, pairing and withdrawal guide in Chinese](./docs/12-TEMPLATE-RESEARCH.md)

</details>

## Local development

<details>
<summary><strong>Run from source, test and package</strong></summary>

Use Node.js 22 or later. The sandbox uses temporary settings and mock providers. Its preview URL contains a temporary admin token. Keep that URL private.

```bash
git clone https://github.com/Audrey-cn/agent-dispatch.git
cd agent-dispatch/mirage
npm ci
npm run dev:sandbox
```

After stopping the sandbox, choose the command for your task.

| Task | Command |
| --- | --- |
| Run the desktop app | `npm run start:desktop` |
| Run the headless gateway | `npm run build:core`, then `npm run cli -- start --port 18765` |
| Verify changes | `npm run lint && npm run typecheck && npm run build && npm test` |
| Package on the target OS | `npm run dist:mac`, `npm run dist:win`, `npm run dist:linux` |

The desktop app and CLI share a default port. Run one at a time or choose a different port. Explore the [protocol adapters](./packages/core/src/adapters), [schema and stream handling](./packages/core/src/sanitizer), [routing and circuit breakers](./packages/core/src/router), [configuration recovery](./packages/core/src/config/takeover.ts) and [update verification](./apps/desktop/src/updates.ts).

</details>

<p align="center">
  <a href="./CONTRIBUTING.md">Contributing</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/issues">Report a problem</a> · <a href="./LICENSE">MIT license</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/actions/workflows/mirage.yml">CI</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest">Latest release</a>
</p>

## 0.6.4 patch release and verification

Mirage 0.6.4 and Dispatch 0.10.0rc10 include the bundled macOS CLI certificate fix. See [patch release checks and rolling updates](../docs/decisions/0038-release-0.6.4.md), the [certificate fix decision](../docs/decisions/0037-macos-cli-certificates.md), and the [preflight verification record](../docs/decisions/0033-mirage-preflight.md). On Windows, run the copied connection command in PowerShell; keep the quotes and call operator (`&`) for paths with spaces.
