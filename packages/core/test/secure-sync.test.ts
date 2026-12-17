import { describe, it, expect } from "vitest";
import { sealBundle, openBundle, webdav, SyncConflict, SyncUnverified } from "../src/config/secure-sync.js";

const PASSPHRASE = "correct-horse-battery-staple";
const BUNDLE = { servers: [{ url: "https://example.com", token: "abc" }], version: 3 };

async function sealOk(): Promise<string> {
  return sealBundle(BUNDLE, PASSPHRASE);
}

function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init ?? {}));
  }) as typeof fetch;
}

function makeGet(etag = '"v1"', content = "x"): typeof fetch {
  return mockFetch(() => new Response(content, { status: 200, headers: { etag } }));
}

describe("sealBundle", () => {
  it("round-trips through openBundle", async () => {
    const env = await sealOk();
    expect(typeof env).toBe("string");
    const out = await openBundle(env, PASSPHRASE);
    expect(out).toEqual(BUNDLE);
  });

  it("produces randomized envelopes", async () => {
    const a = await sealOk();
    const b = await sealOk();
    expect(a).not.toBe(b);
  });

  it("rejects short passphrase", async () => {
    await expect(sealBundle(BUNDLE, "short")).rejects.toThrow();
    await expect(sealBundle(BUNDLE, "12345678901")).rejects.toThrow();
  });
});

describe("openBundle", () => {
  it("rejects malformed envelopes", async () => {
    await expect(openBundle("not-json", PASSPHRASE)).rejects.toThrow();
    await expect(openBundle("{}", PASSPHRASE)).rejects.toThrow();
    await expect(openBundle(JSON.stringify({ v: 1 }), PASSPHRASE)).rejects.toThrow();
  });

  it("rejects wrong passphrase", async () => {
    const env = await sealOk();
    await expect(openBundle(env, "wrong-passphrase-123")).rejects.toThrow();
  });

  it("rejects tampered ciphertext", async () => {
    const env = JSON.parse(await sealOk()) as Record<string, unknown>;
    const ct = String(env.payload);
    const tampered = { ...env };
    tampered.payload = ct.slice(0, 44) + (ct[44] === "A" ? "B" : "A") + ct.slice(45);
    const text = JSON.stringify(tampered);
    await expect(openBundle(text, PASSPHRASE)).rejects.toThrow();
    expect(ct.length).toBeGreaterThan(0);
  });
});

describe("webdav", () => {
  const base = { url: "https://dav.example.com/bundle.json", user: "u", password: "p" };

  it("GETs with redirect:error and rejects missing or weak ETag", async () => {
    const seen: { method?: string; headers?: HeadersInit; redirect?: RequestRedirect; url: string }[] = [];
    const t = mockFetch((url, init) => {
      seen.push({ method: init.method, headers: init.headers, redirect: init.redirect, url });
      return new Response("body", { status: 200, headers: { etag: 'W/"weak"' } });
    });
    await expect(webdav(base, undefined, t)).rejects.toThrow();
    expect(seen[0].method).toBe("GET");
    expect(seen[0].redirect).toBe("error");
  });

  it("GET returns etag and content", async () => {
    const t = makeGet('"abc"', "hello");
    const r = await webdav(base, undefined, t);
    expect(r).toEqual({ etag: '"abc"', content: "hello" });
  });

  it("PUT with blank etag uses If-None-Match *", async () => {
    const captured: { method?: string; headers?: Record<string, string> } = {};
    const t = mockFetch((_url, init) => {
      captured.method = init.method;
      const h = new Headers(init.headers);
      captured.headers = Object.fromEntries(h.entries());
      return new Response("ok", { status: 201, headers: { etag: '"new"' } });
    });
    const r = await webdav(base, { etag: "", content: "payload" }, t);
    expect(captured.method).toBe("PUT");
    expect(captured.headers?.["if-none-match"]).toBe("*");
    expect(r.etag).toBe('"new"');
  });

  it("PUT with etag uses If-Match", async () => {
    const captured: { headers?: Record<string, string> } = {};
    const t = mockFetch((_url, init) => {
      const h = new Headers(init.headers);
      captured.headers = Object.fromEntries(h.entries());
      return new Response("ok", { status: 200, headers: { etag: '"v2"' } });
    });
    await webdav(base, { etag: '"v1"', content: "c" }, t);
    expect(captured.headers?.["if-match"]).toBe('"v1"');
  });

  it.each([409, 412])("propagates %i without a retry or readback", async status => {
    const methods: string[] = [];
    const t = mockFetch((_, init) => {
      methods.push(init.method!);
      return new Response("conflict", { status });
    });
    await expect(webdav(base, { etag: '"x"', content: "c" }, t)).rejects.toBeInstanceOf(SyncConflict);
    expect(methods).toEqual(["PUT"]);
  });

  it("verifies Apache writes through bounded uncached GETs, never reusing PUT conditionals", async () => {
    const requests: RequestInit[] = [];
    const transport = mockFetch((_, init) => {
      requests.push(init);
      if (init.method === "PUT") return new Response(null, { status: 204 });
      const etag = requests.length === 2 ? 'W/"new"' : '"new"';
      return new Response("ciphertext", { headers: { etag } });
    });
    const result = await webdav(base, { etag: '"old"', content: "ciphertext" }, transport);
    expect(result).toEqual({ etag: '"new"', content: "ciphertext" });
    expect(requests.map(r => r.method)).toEqual(["PUT", "GET", "GET"]);
    expect(new Headers(requests[0].headers).get("if-match")).toBe('"old"');
    for (const r of requests.slice(1)) {
      const headers = new Headers(r.headers);
      expect(headers.get("authorization")).toBe("Basic " + btoa("u:p"));
      expect(headers.has("if-match") || headers.has("if-none-match")).toBe(false);
      expect(r).toMatchObject({ cache: "no-store", redirect: "error" });
      expect(r.body).toBeUndefined();
      expect(r.signal).toBe(requests[0].signal);
    }
  });

  it.each([200, 409, 412])("reports a conflict if readback differs or fails a precondition (%i)", async status => {
    const transport = mockFetch((_, init) => init.method === "PUT"
      ? new Response(null, { status: 201 })
      : new Response("ciphertexX", { status, headers: { etag: '"other"' } }));
    await expect(webdav(base, { etag: "", content: "ciphertext" }, transport)).rejects.toBeInstanceOf(SyncConflict);
  });

  it.each([
    ["missing", 200, ""],
    ["unchanged", 200, '"old"'],
    ["partial", 206, '"new"'],
    ["invalid", 200, '"a", "b"'],
    ["read failed", 500, ""],
    ["always weak", 200, 'W/"new"'],
  ] as const)("does not promote a %s readback to confirmed success", async (_, status, etag) => {
    const methods: string[] = [];
    const transport = mockFetch((_, init) => {
      methods.push(init.method!);
      if (init.method === "PUT") return new Response(null, { status: 204, headers: { etag: '"old"' } });
      return new Response("ciphertext", { status, headers: { etag } });
    });
    await expect(webdav(base, { etag: '"old"', content: "ciphertext" }, transport)).rejects.toBeInstanceOf(SyncUnverified);
    expect(methods).toEqual(etag.startsWith("W/") ? ["PUT", "GET", "GET", "GET"] : ["PUT", "GET"]);
  });

  it("distinguishes a lost PUT response from a rejected request without retrying", async () => {
    let attempts = 0;
    const transport = mockFetch(() => {
      attempts++;
      throw Error("Network disconnected");
    });
    await expect(webdav(base, { etag: "", content: "payload" }, transport)).rejects.toBeInstanceOf(SyncUnverified);
    expect(attempts).toBe(1);
  });

  it("rejects unsupported URLs", async () => {
    const t = makeGet();
    for (const url of [
      "http://example.com/x",
      "https://user:pass@example.com/x",
      "https://example.com/x?q=1",
      "https://example.com/x#frag",
      "ftp://example.com/x",
      "not-a-url",
    ]) {
      await expect(webdav({ ...base, url }, undefined, t)).rejects.toThrow();
    }
  });

  it("allows http on loopback", async () => {
    const t = makeGet();
    for (const url of ["http://localhost/x", "http://127.0.0.1/x", "http://[::1]/x"]) {
      const r = await webdav({ ...base, url }, undefined, t);
      expect(r.etag).toBe('"v1"');
    }
  });

  it("sends basic auth header", async () => {
    const t = mockFetch((_url, init) => {
      const h = new Headers(init.headers);
      const auth = h.get("authorization");
      expect(auth).toBe("Basic " + btoa("u:p"));
      return new Response("x", { status: 200, headers: { etag: '"e"' } });
    });
    await webdav(base, undefined, t);
  });
});
