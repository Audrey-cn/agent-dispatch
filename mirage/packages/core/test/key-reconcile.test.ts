import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UpstreamKeyPool } from "../src/router/key-pool.js";
import type { UpstreamProfile } from "../src/types.js";

const cleanups: Array<() => Promise<void>> = [];

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "key-reconcile-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function makeUpstream(id: string, name: string, baseUrl: string, apiKeys: string[]): UpstreamProfile {
  const apiKey = apiKeys[0];
  if (apiKey === undefined) {
    throw new Error("makeUpstream requires at least one api key");
  }
  return {
    id,
    name,
    baseUrl,
    apiKey,
    apiKeys,
  } as unknown as UpstreamProfile;
}

describe("UpstreamKeyPool key reconciliation", () => {
  it("follows a failed key when keys are reordered and preserves rate limits", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upstream = makeUpstream("a", "A", "https://a.example.com", ["key-a-0", "key-a-1"]);

    pool.recordHardFailure("a", 0, "key-a-0", 401);
    clock = 2000;
    pool.recordRateLimit(upstream, "gpt-4", "key-a-1", 5000);

    const reordered = makeUpstream("a", "A", "https://a.example.com", ["key-a-1", "key-a-0"]);
    pool.reconcile([upstream], [reordered]);

    const alerts = pool.getStickyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.upstreamId).toBe("a");
    expect(alerts[0]?.keyIndex).toBe(1);
    expect(alerts[0]?.statusCode).toBe(401);

    clock = 3000;
    expect(pool.remainingMs(reordered, "gpt-4", "key-a-1")).toBe(4000);
  });

  it("persists sticky alerts across reload and ignores rename", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upstream = makeUpstream("a", "A", "https://a.example.com", ["key-a-0", "key-a-1"]);
    pool.recordHardFailure("a", 0, "key-a-0", 401);
    clock = 2000;
    pool.recordRateLimit(upstream, "gpt-4", "key-a-1", 5000);

    const renamed = makeUpstream("a", "A Renamed", "https://a.example.com", ["key-a-0", "key-a-1"]);
    pool.reconcile([upstream], [renamed]);

    const reloaded = new UpstreamKeyPool({ dataDir, now: () => clock });
    const alerts = reloaded.getStickyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.upstreamId).toBe("a");
    expect(alerts[0]?.keyIndex).toBe(0);
    expect(alerts[0]?.statusCode).toBe(401);
    expect(pool.remainingMs(renamed, "gpt-4", "key-a-1")).toBe(5000);
    expect(reloaded.remainingMs(renamed, "gpt-4", "key-a-1")).toBe(0);
  });

  it("drops only replaced sticky and rate-limit state, and reinserted keys stay cool", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upstream = makeUpstream("a", "A", "https://a.example.com", ["key-a-0", "key-a-1"]);
    pool.recordHardFailure("a", 0, "key-a-0", 402);
    pool.recordRateLimit(upstream, "gpt-4", "key-a-0", 9000);
    clock = 2000;
    pool.recordRateLimit(upstream, "gpt-4", "key-a-1", 5000);

    const replaced = makeUpstream("a", "A", "https://a.example.com", ["key-a-new", "key-a-1"]);
    pool.reconcile([upstream], [replaced]);

    expect(pool.getStickyAlerts()).toHaveLength(0);
    clock = 3000;
    expect(pool.remainingMs(replaced, "gpt-4", "key-a-1")).toBe(4000);

    const reinserted = makeUpstream("a", "A", "https://a.example.com", ["key-a-0", "key-a-1"]);
    pool.reconcile([replaced], [reinserted]);
    expect(pool.getStickyAlerts()).toHaveLength(0);
    clock = 4000;
    expect(pool.remainingMs(reinserted, "gpt-4", "key-a-0")).toBe(0);
  });

  it("clears only the upstream whose endpoint changed", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upA = makeUpstream("a", "A", "https://a.example.com", ["key-a-0"]);
    const upB = makeUpstream("b", "B", "https://b.example.com", ["key-b-0"]);
    pool.recordHardFailure("a", 0, "key-a-0", 401);
    pool.recordHardFailure("b", 0, "key-b-0", 401);

    const movedA = makeUpstream("a", "A", "https://a2.example.com", ["key-a-0"]);
    pool.reconcile([upA, upB], [movedA, upB]);

    const alerts = pool.getStickyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.upstreamId).toBe("b");
    expect(alerts[0]?.keyIndex).toBe(0);
    expect(alerts[0]?.statusCode).toBe(401);
  });

  it("removes all state for a removed upstream", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upA = makeUpstream("a", "A", "https://a.example.com", ["key-a-0"]);
    const upB = makeUpstream("b", "B", "https://b.example.com", ["key-b-0"]);
    pool.recordHardFailure("a", 0, "key-a-0", 401);
    clock = 2000;
    pool.recordRateLimit(upB, "gpt-4", "key-b-0", 5000);

    pool.recordHardFailure("b", 0, "key-b-0", 402);
    pool.reconcile([upA, upB], [upA]);
    expect(pool.getStickyAlerts().map((x) => x.upstreamId)).toEqual(["a"]);
    expect(pool.remainingMs(upB, "gpt-4", "key-b-0")).toBe(0);
  });

  it("clears sticky alert for one upstream via explicit reset", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upA = makeUpstream("a", "A", "https://a.example.com", ["key-a-0"]);
    const upB = makeUpstream("b", "B", "https://b.example.com", ["key-b-0"]);
    pool.recordHardFailure("a", 0, "key-a-0", 401);
    pool.recordHardFailure("b", 0, "key-b-0", 401);

    pool.clearUpstream("a");

    const alerts = pool.getStickyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.upstreamId).toBe("b");
    expect(alerts[0]?.keyIndex).toBe(0);
    expect(alerts[0]?.statusCode).toBe(401);
  });

  it("clears all sticky alerts via explicit reset without id", async () => {
    const dataDir = await makeDataDir();
    let clock = 1000;
    const pool = new UpstreamKeyPool({ dataDir, now: () => clock });

    const upA = makeUpstream("a", "A", "https://a.example.com", ["key-a-0"]);
    pool.recordHardFailure("a", 0, "key-a-0", 401);
    clock = 2000;
    pool.recordRateLimit(upA, "gpt-4", "key-a-0", 5000);

    pool.clearUpstream();

    expect(pool.getStickyAlerts()).toHaveLength(0);
    expect(pool.remainingMs(upA, "gpt-4", "key-a-0")).toBe(0);
  });
});
