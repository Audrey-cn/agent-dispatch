# Contribute a provider preset

[Contributing](../CONTRIBUTING.md) · [Compatibility reports](provider-compatibility.md) · [Model notes (中文)](model-presets.md)

A preset fills in the provider's public endpoint, protocol, plan and suggested model IDs. The shared definitions live in [packages/core/src/router/provider-presets.ts](../packages/core/src/router/provider-presets.ts); [the UI module](../packages/ui/src/presets.ts) re-exports this table.

## 1. Define a preset

For a real contribution, cite the provider's official endpoint, authentication and catalog/model documentation in the PR. Check the plan and region to which each URL belongs. Use stable, unique IDs and readable labels in both languages. Set the appropriate plan type (`plan`, `api`, `aggregator`, `local` or `custom`) and protocol. Suggested models should be public IDs from documentation; account access and capabilities require separate evidence.

This fictional preset illustrates the current fields. It belongs in the walkthrough and temporary offline test only.

```ts
import type { ProviderPreset } from '../../core/src/router/provider-presets';

const example: ProviderPreset = {
  id: 'example-api',
  nameZh: '示例供应商 · 按量 API',
  nameEn: 'Example Provider · API',
  tagZh: '按量 API',
  tagEn: 'Metered API',
  planType: 'api',
  protocol: 'openai',
  baseUrl: 'https://example.invalid/v1',
  suggestedModels: ['example-chat'],
};
```

If the provider documents a separate OpenAI-style model list on the same origin, use `catalogPath`, such as `/catalog/v1/models`. Use a fixed absolute path on the origin with no credentials, query string or alternate hostname. Omit it when default discovery is appropriate. See the [catalog discovery implementation](../packages/core/src/router/models-discovery.ts).

Keep subscription and metered APIs in distinct presets; likewise separate regional endpoints and incompatible protocols. The optional `family` field groups known brands in the picker. Credential sharing across protocols is reserved for existing, explicitly supported same-plan credential groups. A family name alone does not establish shared billing or permission to reuse a key.

## 2. Check matching entirely offline

To try the example, place the snippet above and the test below in a temporary file `packages/ui/test/provider-preset-example.test.ts`. The test registers and removes the fictional entry in a test worker only; the shipped preset list stays untouched. It performs no HTTP requests.

```ts
import { expect, it } from 'vitest';
import { findProviderPreset, PROVIDER_PRESETS } from '../src/presets';

it('matches only the documented example endpoint and protocol', () => {
  expect(findProviderPreset(example)).toBeUndefined();
  PROVIDER_PRESETS.push(example);
  try {
    expect(findProviderPreset({
      baseUrl: ' https://example.invalid/v1/ ',
      protocol: 'openai',
    })).toBe(example);

    expect(findProviderPreset({
      baseUrl: example.baseUrl,
      protocol: 'anthropic',
    })).toBeUndefined();

    expect(findProviderPreset({
      baseUrl: 'https://example.invalid.example.org/v1',
      protocol: 'openai',
    })).toBeUndefined();

    expect(findProviderPreset({
      baseUrl: 'https://example.invalid/v1/other-plan',
      protocol: 'openai',
    })).toBeUndefined();
  } finally {
    PROVIDER_PRESETS.pop();
  }
});
```

From the repository root (after `npm ci`):

```sh
npx vitest run packages/ui/test/provider-presets.test.ts
npx vitest run packages/ui/test/provider-preset-example.test.ts
```

Remove the temporary example test after trying it. For an actual preset contribution, add assertions for the real public URL, plan separation, protocol and catalog behavior to [the existing preset tests](../packages/ui/test/provider-presets.test.ts). No keys or provider requests are needed for those checks.

## 3. Prepare a real pull request

- Include links to official documentation supporting each endpoint, model ID and plan.
- Explain which values are catalog suggestions, which fields are documented capabilities and which behaviors have actually been tested.
- Keep credentials, account-specific model IDs, raw logs and private endpoints out of commits.
- Run the [PR verification checklist](../CONTRIBUTING.md#verification-checklist--提交前验证清单). If you have an existing redacted observation, share it in [the compatibility issue](https://github.com/Audrey-cn/agent-dispatch/issues/12).
