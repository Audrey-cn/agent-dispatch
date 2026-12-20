# Provider and model compatibility

[Community reports (#12)](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [Provider preset guide](provider-preset-contributing.md) · [Model notes (中文)](model-presets.md)

Compatibility depends on the Dispatch version, account plan, upstream protocol, model, client and feature. A preset, advertised capability or successful catalog lookup is useful information. Actual request results establish what worked for that combination.

## Community-verified matrix

No community observations have been accepted into this table yet. Reports can be submitted as comments in [#12](https://github.com/Audrey-cn/agent-dispatch/issues/12), including partial and unsuccessful results.

| Dispatch / OS / date | Provider / plan / public model ID | Client version / upstream protocol | Catalog | Text | Stream | Tools | Vision | Actual route | Evidence |
|---|---|---|---|---|---|---|---|---|---|

Use `pass`, `fail`, `untested` or `conflicting` in each feature column. For a backup or reader, record separate observations for the model that actually handled each feature. Keep a source link to the public report and its date. If a feature succeeds only after fallback, identify that dependency in the route column.

The matrix is grouped by Dispatch version, provider, plan, upstream protocol and model ID, with client version and OS preserved. Record differing configurations separately. Retain conflicting observations and link both reports until a reproducible cause is established. Record vendor-advertised capabilities separately with their vendor documentation and date.

## Submit an observation

Use an existing observation whenever possible. In **Usage & logs**, open the request detail and inspect the provider, model, actual routing and auxiliary calls. A catalog entry, an accepted tool declaration, or a backup response cannot establish that the original model executed the feature.

Copy this report format into the issue:

```text
Dispatch version / OS / date:
Provider / plan type (plan, api, aggregator, local, custom) / public model ID:
Client and version / upstream protocol:
Catalog lookup: pass / fail / untested
Plain text: pass / fail / untested
Streaming: pass / fail / untested
Tools: pass / fail / untested
Vision: pass / fail / untested
Actual route for each observed feature: primary / backup / reader / unknown
First failing step / short redacted error (if applicable):
```

Report the public model identifier only. Omit keys, tokens, account or deployment IDs, private endpoints, prompts, settings screenshots and raw logs. Skip private fields. Do not run tools with side effects or purchase credits to contribute.

## Offline regression coverage

These source-linked tests use synthetic fixtures or loopback mock servers. They establish gateway behavior in the tested cases. Every real provider account and model remains unverified by these fixtures.

| Area | Fixture coverage | Test source |
|---|---|---|
| Preset matching | Exact endpoint and protocol; reject lookalike hosts; separate plans | [provider-presets.test.ts](../packages/ui/test/provider-presets.test.ts) |
| Catalog discovery | Anthropic and Gemini pagination; distinguish HTTP 403 from built-in suggestions | [gateway.test.ts](../packages/core/test/gateway.test.ts), [network-probe.test.ts](../packages/core/test/network-probe.test.ts) |
| OpenAI Chat | Non-streaming replies; streamed multimodal messages and tool calls | [gateway.test.ts](../packages/core/test/gateway.test.ts) |
| Anthropic | Streamed thinking, tool calls, signatures and native forwarding | [gateway.test.ts](../packages/core/test/gateway.test.ts) |
| OpenAI Responses | Streamed text/items and tool-only responses; truncation handling | [responses-inbound.test.ts](../packages/core/test/responses-inbound.test.ts), [streamed-tool-commit.test.ts](../packages/core/test/streamed-tool-commit.test.ts) |
| Google GenAI | Native forwarding, model selection and partial tool argument handling | [gateway.test.ts](../packages/core/test/gateway.test.ts), [streamed-tool-commit.test.ts](../packages/core/test/streamed-tool-commit.test.ts) |
| Vision reader | Image relay, scoped input and primary continuation | [gateway.test.ts](../packages/core/test/gateway.test.ts), [local vision example](examples/vision-fallback.mjs) |

With dependencies installed, run the focused checks from the repository root:

```sh
npx vitest run packages/ui/test/provider-presets.test.ts packages/core/test/network-probe.test.ts packages/core/test/gateway.test.ts packages/core/test/responses-inbound.test.ts packages/core/test/streamed-tool-commit.test.ts
```

Reports that reveal a reproducible issue can become focused follow-up issues or regression tests. See [Contributing](../CONTRIBUTING.md).
