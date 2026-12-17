# Dispatch

A local AI gateway for model selection, protocol conversion, tool call compatibility and request diagnostics. [Download Dispatch](https://github.com/Audrey-cn/agent-dispatch/releases/latest) · [中文](README.md)

## [Dispatch v1.0.4](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.4) · Changes and downloads

- **First setup** · Choose from 35 presets grouped by provider and plan. Dispatch fills in the endpoint and protocol, suggests models, and offers context limits, output limits and reasoning levels. You can also import settings from CC Switch. [How presets work](docs/model-presets.md)
- **Health checks** · After a one-time confirmation, each scan sends a short, potentially billable request to each primary model once per provider. Reopening shows the results. A summary survives restarts. Select **Re-scan** to run another check.
- **Network and clients** · Network recommendations require two consistent checks. Providers and individual models show brand icons. Protocol and network mode align separately. Related clients such as Claude Code and Claude Desktop appear together.
- **Software updates** · Dispatch checks the GitHub stable release link first. Once the version is known, it can verify the installer against that release’s SHA-256 list even if the API is rate-limited (403 or 429).

| Platform | Installer | Alternative |
| --- | --- | --- |
| macOS · Apple silicon | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4-arm64-mac.zip) |
| macOS · Intel | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4-mac.zip) |
| Windows x64 | [Installer](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch.Setup.1.0.4.exe) | [Portable](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch.1.0.4.exe) |
| Linux x64 | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4-linux-amd64.deb) | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/Dispatch-1.0.4-linux-x86_64.AppImage) |

[SHA-256 checksums](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.4/SHA256SUMS.txt) · [Full changelog](CHANGELOG.md) · macOS builds are not notarized by Apple.

## Upgrade

**Already using Dispatch** · Open **Settings → General → Software updates** and select **Check for updates**. If the download does not start automatically, select **Download now**. After verification, select **Install and restart** or **Install and restart when idle**. If you see **Show installer**, open the verified package and finish installing manually. The gateway goes offline briefly during a restart.

**GitHub 403 on 1.0.3** · The previous updater still handles this download. Try again later or use the table above, verify the SHA-256 checksum, wait for requests to finish and quit Dispatch before installing manually. Leave your model provider keys unchanged.

**Coming from Mirage 0.6.x** · Back up your settings, wait for active requests to finish, quit Mirage and install Dispatch manually. The old updater cannot install the renamed app. On first launch, Dispatch migrates providers, slots and recovery snapshots from the default location. It archives verified legacy integrations and preserves edited or ambiguous entries for review. See the [migration guide](docs/upgrade.md) for custom folders, login items and recovery.

**After restarting** · Confirm v1.0.4 under **Software updates**. Review **Providers**, **Model orchestration** and **Clients**. Upgrades preserve saved endpoints. If you used an older Volcengine Ark preset, verify that the endpoint and key match your intended billing plan.

If Antigravity was connected through Dispatch, you can run **Gateway health check** to confirm **Antigravity bridge active**, the gateway address and the snapshot count. Usage charges may apply. Leave native connections switched off in Dispatch.

## Connect your first model

Select a provider and plan, check the endpoint and protocol, then enter your key. Pick a suggested model, fetch the account catalog or enter a model ID. Suggestions do not confirm access. Create a model slot and connect a client. Model tests may use paid quota. Send a short message and open **Usage & logs** to check the provider, repairs and reported usage. Turn off gateway takeover to restore the previous connection. Keep the app running while a client points to it.

Single models use the configured target. Groups use explicit rules. Vision relay, search, image generation, recovery and backups can make additional calls and send data to additional providers. Usage may be incomplete.

Under Capabilities, single models can share a verified vision reader and a separate backup for explicit overload or server errors. Both defaults start off. Per-model settings take precedence, and groups retain their own rules.

Native image input takes priority. A reader can help on the first explicit rejection, followed by one text request to the primary. Choose global, custom or off separately under Edit → Advanced settings. Web search follows the primary by default, including on upgrades from automatic mode. Select a separate search model or service explicitly. Request details link to the relevant settings.

Browser, research and utility helpers use the primary model unless you choose and save a separate one. Automatic image generation routing may use another provider’s quota. Turning it off also blocks cached image tool calls.

## Direct and proxy connections

When both routes work, automatic mode recommends a switch only if two tests agree and the slower route takes at least 1.6 times as long, with a difference of at least 200 ms. Speed fluctuations alone never prompt a switch for a manually selected route. Changes you confirm in the health check apply to the next request.

## Development

For isolated development run `npm ci` followed by `npm run dev:sandbox`. See [contributing](CONTRIBUTING.md) for testing and [the architecture overview](PROJECT_PANORAMA.md) for module boundaries.
