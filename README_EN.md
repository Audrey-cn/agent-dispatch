# Dispatch

A local AI gateway for model selection, protocol conversion, tool call compatibility and request diagnostics. [Download Dispatch](https://github.com/Audrey-cn/agent-dispatch/releases/latest) · [中文](README.md)

Add a provider, create a model slot and connect a client. Check the provider, repairs and reported usage for each request. Turn off gateway takeover to restore the previous connection. Keep the app running while a client points to it.

Single models use the configured target. Groups use explicit rules. Vision relay, search, image generation, recovery and backups can make additional calls and send data to additional providers. Usage may be incomplete.

Under Capabilities, single models can share a verified vision reader and a separate backup for explicit overload or server errors. Both defaults start off. Per-model settings take precedence, and groups retain their own rules.

Native image input takes priority. A reader can help on the first explicit rejection, followed by one text request to the primary. Choose global, custom or off separately under Edit → Advanced settings. Web search follows the primary by default, including on upgrades from automatic mode. Select a separate search model or service explicitly. Request details link to the relevant settings.

Browser, research and utility helpers follow the primary unless individually enabled. Each extension section saves separately. Image generation routing starts off on a new install. Existing automatic or explicit settings carry over. Automatic routing may use a different provider's quota. Turning it off also blocks cached image tool calls.

Version 1.0 retires the separate task scheduler and Python worker. Quit Mirage and install Dispatch manually for the first upgrade. The desktop app migrates gateway settings and client recovery records locally and archives verifiable legacy integrations. Edited or ambiguous entries are preserved. Task history stays offline. Check [upgrade instructions](docs/upgrade.md) for recovery steps.

For isolated development run `npm ci` followed by `npm run dev:sandbox`. See [contributing](CONTRIBUTING.md) for testing and [the architecture overview](PROJECT_PANORAMA.md) for module boundaries.
