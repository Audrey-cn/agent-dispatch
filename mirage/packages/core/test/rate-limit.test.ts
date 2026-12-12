import { expect, it } from "vitest";
import { requireOk } from "../src/adapters/shared.js";
import { UpstreamKeyPool } from "../src/router/key-pool.js";
import { DEFAULT_SANITIZER_FLAGS, type UpstreamProfile } from "../src/index.js";

const profile: UpstreamProfile = {
  id: "shared", name: "shared", baseUrl: "https://example.invalid", protocol: "openai",
  apiKey: "key-a", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
};

it("expires by model and key, without shortening cooldown on concurrent success or shorter 429", () => {
  let now = 0;
  const pool = new UpstreamKeyPool({ now: () => now });
  pool.recordRateLimit(profile, "A", "key-a", 60_000);
  now = 20_000;
  pool.recordRateLimit(profile, "A", "key-a", 10_000);
  pool.recordSuccess(profile.id, 0);
  expect(pool.remainingMs(profile, "A", "key-a")).toBe(40_000);
  expect(pool.remainingMs(profile, "B", "key-a")).toBe(0);
  expect(pool.remainingMs(profile, "A", "key-b")).toBe(0);
  now = 60_000;
  expect(pool.remainingMs(profile, "A", "key-a")).toBe(0);
});

it("prefers server delays and never treats a 429 as overflow", async () => {
  for (const [msg, rateLimit, header, retryAfterMs] of [
    ["token limit exceeded (TPM)", "TPM", "-1", 60_000],
    ["requests per minute", "RPM", "95", 95_000],
    ["account RPM", "RPM", "0", 0],
    ["tokens/min", "TPM", "", 60_000],
    ["token limit", undefined, "", undefined],
  ] as const) {
    await expect(requireOk(new Response(msg, { status: 429, headers: { "Retry-After": header } })))
      .rejects.toMatchObject({ rateLimit, retryAfterMs, isContextOverflow: false });
  }
  await expect(requireOk(new Response("maximum context length", { status: 400 })))
    .rejects.toMatchObject({ isContextOverflow: true });
});
