# Dispatch

A local AI gateway for model selection, protocol conversion, tool call compatibility and request diagnostics. [Download Dispatch](https://github.com/Audrey-cn/agent-dispatch/releases/latest) · [中文](README.md)

## Latest stable release · [Dispatch v1.0.3](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.3)

Released December 17, 2026. This is the first public Dispatch desktop release since Mirage 0.6.4.

- **Client connections** · One switch connects or restores each supported client. Manage individual models and groups together in **Model orchestration**.
- **Routing and usage** · Web search follows the primary model by default. Single models can share an image reader and a backup. Turning off the global backup also applies to requests still waiting for the primary. Request details link to the relevant settings.
- **Capabilities** · Browser, research and utility helpers have separate switches. Each section saves independently and shows unsaved changes even when collapsed. Image generation routing starts off on new installs. Existing choices carry over.
- **Retired features** · Task dispatch, the queue, dispatch grants and the Python worker have been removed. Previous tasks stay in the local archive and are never replayed during an upgrade.

| Platform | Installer | Alternative |
| --- | --- | --- |
| macOS · Apple silicon | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3-arm64-mac.zip) |
| macOS · Intel | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3-mac.zip) |
| Windows x64 | [Installer](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch.Setup.1.0.3.exe) | [Portable](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch.1.0.3.exe) |
| Linux x64 | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3-linux-amd64.deb) | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/Dispatch-1.0.3-linux-x86_64.AppImage) |

[SHA-256 checksums](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.3/SHA256SUMS.txt) · [Full changelog](CHANGELOG.md) · macOS builds are not notarized by Apple.

## Upgrade

**Already using Dispatch, including 1.0.2** · Open **Settings → General → Software updates** and select **Check for updates**. If the download does not start automatically, select **Download now**. After verification, select **Install and restart** or **Install and restart when idle**. If you see **Show installer**, open the verified package and finish installing manually. The gateway goes offline briefly during a restart.

**Coming from Mirage 0.6.x** · Back up your settings, wait for active requests to finish, quit Mirage and install Dispatch manually. The old updater cannot install the renamed app. On first launch, Dispatch migrates providers, slots and recovery snapshots from the default location. It archives verified legacy integrations and preserves edited or ambiguous entries for review. See the [migration guide](docs/upgrade.md) for custom folders, login items and recovery.

**After restarting** · Confirm v1.0.3 under **Software updates**. Review **Providers**, **Model orchestration** and **Clients**. If Antigravity was connected through Dispatch, open **Health check** and confirm **Antigravity bridge active**, the gateway address and the snapshot count. Leave native connections switched off in Dispatch.

## Connect your first model

Add a provider, create a model slot and connect a client. Model tests may use paid quota. Send a short message and open **Usage & logs** to check the provider, repairs and reported usage. Turn off gateway takeover to restore the previous connection. Keep the app running while a client points to it.

Single models use the configured target. Groups use explicit rules. Vision relay, search, image generation, recovery and backups can make additional calls and send data to additional providers. Usage may be incomplete.

Under Capabilities, single models can share a verified vision reader and a separate backup for explicit overload or server errors. Both defaults start off. Per-model settings take precedence, and groups retain their own rules.

Native image input takes priority. A reader can help on the first explicit rejection, followed by one text request to the primary. Choose global, custom or off separately under Edit → Advanced settings. Web search follows the primary by default, including on upgrades from automatic mode. Select a separate search model or service explicitly. Request details link to the relevant settings.

Browser, research and utility helpers use the primary model unless you choose and save a separate one. Automatic image generation routing may use another provider’s quota. Turning it off also blocks cached image tool calls.

## Development

For isolated development run `npm ci` followed by `npm run dev:sandbox`. See [contributing](CONTRIBUTING.md) for testing and [the architecture overview](PROJECT_PANORAMA.md) for module boundaries.
