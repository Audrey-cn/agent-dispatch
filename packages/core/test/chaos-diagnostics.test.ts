import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from "../src/index.js";

async function startMock(
  handler: Parameters<typeof createServer>[0],
): Promise<{ server: Server; port: number; stop(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    server,
    port,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe("Chaos Hardening, Stream Watchdog, Thought Guard & Global Diagnostics", () => {
  it("persists streamIdleTimeoutMs and maxThoughtChars and rejects negative values", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-store-guard-"));
    try {
      const agyConfig = join(dir, "agy.json");
      writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
      const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "t" });
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1", name: "Guard Test", protocol: "openai",
          baseUrl: "http://127.0.0.1:9999/v1", apiKey: "sk-1",
          streamIdleTimeoutMs: 450, maxThoughtChars: 1200,
          enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      const saved = dispatch.store.getUpstream("u1");
      assert.equal(saved?.streamIdleTimeoutMs, 450);
      assert.equal(saved?.maxThoughtChars, 1200);

      assert.throws(() => {
        dispatch.store.setUpstreams({
          version: 1,
          upstreams: [{
            id: "u2", name: "Bad", protocol: "openai",
            baseUrl: "http://127.0.0.1:9999/v1", apiKey: "sk-1",
            streamIdleTimeoutMs: -5,
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          }],
        });
      }, /streamIdleTimeoutMs/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts stalled SSE streams cleanly in both auto and direct networkMode via streamIdleTimeoutMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-idle-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
    const mock = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "first-chunk" } }] })}\n\n`);
        // Intentionally stall forever without ending.
      });
    });
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "t", retryBaseMs: 5 });
    try {
      await dispatch.start();
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [
          {
            id: "u-auto", name: "Auto", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-a",
            networkMode: "auto", streamIdleTimeoutMs: 200,
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
          {
            id: "u-direct", name: "Direct", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-d",
            networkMode: "direct", streamIdleTimeoutMs: 200,
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
        ],
      });
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "s-auto",
        slots: [
          { slotId: "s-auto", displayName: "Auto", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u-auto", model: "m" }] },
          { slotId: "s-direct", displayName: "Direct", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u-direct", model: "m" }] },
        ],
      });

      for (const slot of ["s-auto", "s-direct"]) {
        const started = Date.now();
        const res = await fetch(`http://127.0.0.1:${dispatch.port}/v1beta/models/${slot}:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
          signal: AbortSignal.timeout(4000),
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "stall" }] }] }),
        });
        const text = await res.text();
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 150 && elapsed < 2000, `${slot} elapsed=${elapsed}ms`);
        assert.ok(text.includes("504"), `${slot} should emit 504 idle watchdog error`);
      }
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("intercepts buffered runaway thinking streams immediately and converges via Thought-to-Answer Continuation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-thought-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
    const mock = await startMock((req, res) => {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (body.includes("The previous generation stopped")) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "CONVERGED_FINAL_ANSWER" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        for (let i = 0; i < 12; i++) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "infinite thought loop ".repeat(6) } }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "tok" });
    try {
      await dispatch.start();
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [{
          id: "u1", name: "Runaway", protocol: "openai",
          baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-1",
          maxThoughtChars: 500, enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
        }],
      });
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "s1",
        slots: [{ slotId: "s1", displayName: "S1", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u1", model: "m" }] }],
      });
      const res = await fetch(`http://127.0.0.1:${dispatch.port}/v1beta/models/s1:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-agy-bridge-token": dispatch.bridgeToken, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
      });
      const text = await res.text();
      assert.ok(text.includes("CONVERGED_FINAL_ANSWER"));
      const records = await fetch(`http://127.0.0.1:${dispatch.port}/admin/inspector`, {
        headers: { Authorization: "Bearer tok" },
      }).then(r => r.json()) as Array<{ sanitizations?: Array<{ rule: string }> }>;
      assert.ok(records.some(r => r.sanitizations?.some(s => s.rule === "thinking_runaway_rescued")));
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("POST /admin/diagnostics/run detects missing keys, dead slots, and healthy deep-probed slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-diag-"));
    const agyConfig = join(dir, "agy.json");
    writeFileSync(agyConfig, JSON.stringify({ gateway: { enabled: false } }));
    const mock = await startMock((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m-ok" }] }));
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }));
      });
    });
    const dispatch = createDispatchServer({ port: 0, dataDir: dir, configPath: agyConfig, adminToken: "diag-tok" });
    try {
      await dispatch.start();
      dispatch.store.setUpstreams({
        version: 1,
        upstreams: [
          {
            id: "u-ok", name: "Healthy", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-ok",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
          {
            id: "u-nokey", name: "No Key", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "",
            enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
          {
            id: "u-off", name: "Disabled", protocol: "openai",
            baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: "sk-off",
            enabled: false, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
          },
        ],
      });
      dispatch.store.setRoutes({
        version: 1, defaultSlotId: "slot-ok",
        slots: [
          { slotId: "slot-ok", displayName: "OK Slot", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u-ok", model: "m-ok" }] },
          { slotId: "slot-dead", displayName: "Dead Slot", maxTokens: 65536, maxOutputTokens: 4096, supportsImages: false, targets: [{ upstreamId: "u-off", model: "m-off" }] },
        ],
      });
      const report = await fetch(`http://127.0.0.1:${dispatch.port}/admin/diagnostics/run`, {
        method: "POST",
        headers: { Authorization: "Bearer diag-tok", "Content-Type": "application/json" },
        body: JSON.stringify({ deepProbe: true }),
      }).then(r => r.json()) as {
        summary: { errors: number; warnings: number; ok: number };
        items: Array<{ id: string; severity: string }>;
      };
      const ids = new Set(report.items.map(i => i.id));
      assert.ok(ids.has("missing-key-u-nokey"), "should detect missing API key");
      assert.ok(ids.has("topo-dead-slot-dead"), "should detect dead slot");
      assert.ok(ids.has("deep-ok-slot-ok"), "should confirm healthy slot via deep probe");
      const image = report.items.find(i => i.id === "cap-image-sidecar");
      assert.equal(image?.severity, "ok");
      assert.equal(image && "action" in image, false, "Leaving image routing off requires no repair");
      assert.ok(report.summary.errors >= 2);
      // Errors must be sorted first.
      assert.equal(report.items[0]?.severity, "error");
    } finally {
      await dispatch.stop();
      await mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
