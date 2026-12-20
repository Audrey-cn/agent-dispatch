# Dispatch

A local AI gateway for model selection, protocol conversion, tool call compatibility and request diagnostics. [Download Dispatch](https://github.com/Audrey-cn/agent-dispatch/releases/latest) · [中文](README.md)

## [Dispatch v1.0.13](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.13) · Changes and downloads

- **Security maintenance** · Electron 43.10.1, updated packaging and test dependencies, and the upstream Windows installer path fix.
- **Community and documentation** · [Compatibility reporting](docs/provider-compatibility.md), [offline provider-preset contribution](docs/provider-preset-contributing.md), and [web search, proxy and usage budgets](docs/search-proxy-budgets.md).

**macOS requirement** · v1.0.13 requires macOS 12 or later. macOS 11 users should upgrade their OS first.

| Platform | Installer | Alternative |
| --- | --- | --- |
| macOS · Apple silicon | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-arm64-mac.zip) |
| macOS · Intel | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-mac.zip) |
| Windows x64 | [Installer](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch.Setup.1.0.13.exe) | [Portable](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch.1.0.13.exe) |
| Linux x64 | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-linux-amd64.deb) | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-linux-x86_64.AppImage) |

[SHA-256 checksums](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/SHA256SUMS.txt) · [Full changelog](CHANGELOG.md) · macOS builds are not notarized by Apple.

## Upgrade

**Already using Dispatch** · Open **Settings → General → Software updates** and select **Check for updates**. If the download does not start automatically, select **Download now**. After verification, select **Install and restart** or **Install and restart when idle**. If you see **Show installer**, open the verified package and finish installing manually. The gateway goes offline briefly during a restart.

**GitHub 403 on 1.0.3** · The previous updater still handles this download. Try again later or use the table above, verify the SHA-256 checksum, wait for requests to finish and quit Dispatch before installing manually. Leave your model provider keys unchanged.

**Coming from Mirage 0.6.x** · Back up your settings, wait for active requests to finish, quit Mirage and install Dispatch manually. The old updater cannot install the renamed app. On first launch, Dispatch migrates providers, slots and recovery snapshots from the default location. It archives verified legacy integrations and preserves edited or ambiguous entries for review. See the [migration guide](docs/upgrade.md) for custom folders, login items and recovery.

**After restarting** · Confirm v1.0.13 under **Software updates**. Review **Providers**, **Model orchestration** and **Clients**. Upgrades preserve saved endpoints. If you used an older Volcengine Ark preset, verify that the endpoint and key match your intended billing plan.

If Antigravity was connected through Dispatch, you can run **Gateway health check** to confirm **Antigravity bridge active**, the gateway address and the snapshot count. Usage charges may apply. Leave native connections switched off in Dispatch.

## Connect your first model

Select a provider and plan, check the endpoint and protocol, then enter your key. Pick a suggested model, fetch the account catalog or enter a model ID. Suggestions do not confirm access. See [model preset notes (Chinese)](docs/model-presets.md) and [community compatibility reports](docs/provider-compatibility.md). Create a model slot and connect a client. Model tests may use paid quota. Send a short message and open **Usage & logs** to check the provider, repairs and reported usage. Turn off gateway takeover to restore the previous connection. Keep the app running while a client points to it.

The primary provider menu lists enabled providers. Promoting a configured backup moves the previous primary behind it. Other providers appear only when their default model matches the slot’s current model. Changes apply to the next request.

Single models use the configured target. Groups use explicit rules. Vision relay, search, image generation, recovery and backups can make additional calls and send data to additional providers. Usage may be incomplete.

Under Capabilities, single models can share a verified vision reader and a separate backup for explicit rate limits or service unavailability. Both defaults start off. Per-model settings take precedence, and groups retain their own rules.

Native image input takes priority. A reader can help on the first explicit rejection, followed by one text request to the primary. Choose global, custom or off separately under Edit → Advanced settings. Web search follows the primary by default, including on upgrades from automatic mode. Select a separate search model or service explicitly. Request details link to the relevant settings.

Browser, research and utility helpers use the primary model unless you choose and save a separate one. Automatic image generation routing may use another provider’s quota. Turning it off also blocks cached image tool calls.

## Recovery and backups

- Standard models running tool tasks at high, xhigh or max effort get up to 60 seconds for the first response and 120 seconds between stream updates by default. Explicit timeouts, strict protection and probes retain their settings. Waiting longer does not start another request.
- Dispatch can match a uniquely spelled variant such as `type_name` to a required `TypeName` field locally. Missing or conflicting arguments block that call without generating another answer. Other valid calls can still pass through.
- Explicit rejections such as HTTP 429 or 503 can trigger an authorized backup. After HTTP 408, 500, 502 or 504, a dropped connection or a failure after output starts, Dispatch does not automatically replay the request or switch providers. Check **Usage & logs** and tool receipts before retrying. The provider may have charged for the original request.

If you set a daily spending limit, an interrupted request with an unknown cost can pause calls subject to that limit. Review the breakdown in **Usage & logs**. [Recovery policy (Chinese)](docs/10-RESPONSE-POLICY.md)

## Direct and proxy connections

When both routes work, automatic mode recommends a switch only if two tests agree and the slower route takes at least 1.6 times as long, with a difference of at least 200 ms. Speed fluctuations alone never prompt a switch for a manually selected route. Changes you confirm in the health check apply to the next request.

[Detailed guide to web search, proxy selection and usage budgets](docs/search-proxy-budgets.md).

## Development

**First contribution** · [Test catalog pagination offline](CONTRIBUTING.md#first-pr) · [Open starter tasks](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [Provider reports](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [Windows and Linux tray reports](https://github.com/Audrey-cn/agent-dispatch/issues/15)

For isolated development use Node.js 22.13+ (22.x) or 24+. Desktop builds from the current source require macOS 12 or later (Electron 43). Run `npm ci` followed by `npm run dev:sandbox`. See [contributing](CONTRIBUTING.md) for testing and [the architecture overview](PROJECT_PANORAMA.md) for module boundaries.

## Maintainer’s note on open research

I oppose [Anthropic’s different rules for public and internal models in LLM pretraining research](https://www.anthropic.com/news/expanding-safeguards-ai-research). I ask Anthropic and those acting on its behalf to refrain from using this project for training, evaluation, or improving Claude and Claude Code.

This is a voluntary request from the maintainer. It changes no license, grants no additional rights, and does not restrict independent developers’ choice of tools.
