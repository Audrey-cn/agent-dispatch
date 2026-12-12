// packages/core/test/balance-parser.test.ts
import { describe, it, expect } from "vitest";
import { parseBalance, balanceUrl } from "../src/inspector/balances.js";

// ---------- parseBalance ----------

describe("parseBalance — nested paths & numeric parsing", () => {
  it("parses nested dotted paths with arrays (decimal string)", () => {
    const r = parseBalance(
      { balance_infos: [{ total_balance: "12.500" }] },
      "balance_infos.0.total_balance",
      "",
    );
    expect(r).toEqual({ remaining: 12.5 });
  });

  it("parses finite number values", () => {
    const r = parseBalance({ bal: 42 }, "bal", "");
    expect(r).toEqual({ remaining: 42 });
  });

  it("parses zero (string and number)", () => {
    expect(parseBalance({ a: "0" }, "a", "")).toEqual({ remaining: 0 });
    expect(parseBalance({ a: 0 }, "a", "")).toEqual({ remaining: 0 });
  });

  it("accepts negatives as legitimate overdraft", () => {
    expect(parseBalance({ a: "-3.25" }, "a", "")).toEqual({ remaining: -3.25 });
    expect(parseBalance({ a: -7 }, "a", "")).toEqual({ remaining: -7 });
  });

  it("walks deep arrays / mixed nesting", () => {
    const payload = { x: [{ y: [{ z: "1.10" }] }] };
    expect(parseBalance(payload, "x.0.y.0.z", "")).toEqual({ remaining: 1.1 });
  });

  it("throws on unresolvable paths", () => {
    expect(() => parseBalance({ a: { b: "1" } }, "a.c", "")).toThrow();
    expect(() => parseBalance({}, "a.b.c", "")).toThrow();
    expect(() => parseBalance({ list: [] }, "list.0.x", "")).toThrow(); // index OOB
  });

  it("throws on non-numeric / non-decimal strings (never coerces to 0)", () => {
    const bads: unknown[] = [
      { a: "" },
      { a: "   " },
      { a: true },
      { a: null },
      { a: "NaN" },
      { a: "Infinity" },
      { a: "abc" },
      { a: "1,000" },
      { a: "1e3x" },
      { a: NaN },
      { a: Infinity },
    ];
    for (const p of bads) {
      expect(() => parseBalance(p, "a", "")).toThrow();
    }
  });

  it("throws when value comes from prototype chain", () => {
    const proto = { balance: "99" };
    const obj = Object.create(proto) as Record<string, unknown>;
    expect(() => parseBalance(obj, "balance", "")).toThrow();
  });

  it("throws on boolean / array / object as balance leaf", () => {
    expect(() => parseBalance({ v: true }, "v", "")).toThrow();
    expect(() => parseBalance({ v: ["1"] }, "v", "")).toThrow();
    expect(() => parseBalance({ v: { n: 1 } }, "v", "")).toThrow();
  });
});

describe("parseBalance — resetAt handling", () => {
  it("omits resetAt when resetField is empty string", () => {
    const r = parseBalance({ bal: "1" }, "bal", "");
    expect(r).toEqual({ remaining: 1 });
    expect("resetAt" in r).toBe(false);
  });

  it("parses ISO 8601 string to UTC ISO", () => {
    const r = parseBalance({ bal: 1, reset: "2024-06-01T10:00:00+02:00" }, "bal", "reset");
    expect(r.remaining).toBe(1);
    expect(r.resetAt).toBe("2024-06-01T08:00:00.000Z");
  });

  it("parses Unix seconds into ISO UTC", () => {
    const r = parseBalance({ bal: 1, reset: 1717203600 }, "bal", "reset");
    expect(r.resetAt).toBe(new Date(1717203600 * 1000).toISOString());
  });

  it("parses Unix milliseconds into ISO UTC", () => {
    const r = parseBalance({ bal: 1, reset: 1717203600000 }, "bal", "reset");
    expect(r.resetAt).toBe(new Date(1717203600000).toISOString());
  });

  it("omits resetAt for missing reset field", () => {
    const r = parseBalance({ bal: 1 }, "bal", "reset");
    expect(r).toEqual({ remaining: 1 });
  });

  it("omits resetAt for invalid reset values (but keeps balance)", () => {
    const bads: unknown[] = ["not-a-date", true, -1, 0, 1, "", "   "];
    for (const v of bads) {
      const r = parseBalance({ bal: 5, reset: v }, "bal", "reset");
      expect(r.remaining).toBe(5);
      expect("resetAt" in r).toBe(false);
    }
  });

  it("omits resetAt for non-string/number reset field (null/obj/array)", () => {
    const bads: unknown[] = [null, {}, [], NaN, Infinity];
    for (const v of bads) {
      const r = parseBalance({ bal: 5, reset: v }, "bal", "reset");
      expect(r.remaining).toBe(5);
      expect("resetAt" in r).toBe(false);
    }
  });

  it("accepts valid string-numbers for reset", () => {
    const r = parseBalance({ bal: 1, reset: "1717203600" }, "bal", "reset");
    expect(r.resetAt).toBe(new Date(1717203600 * 1000).toISOString());
  });
});

// ---------- balanceUrl ----------

describe("balanceUrl — same-origin absolute URL", () => {
  it("returns same-origin URL, drops base search/hash, no query inheritance", () => {
    const u = balanceUrl("https://api.example.com/?private=1#frag", "/foo");
    expect(u).toBe("https://api.example.com/foo");
    expect(u.includes("private=1")).toBe(false);
    expect(u.includes("#frag")).toBe(false);
  });

  it("preserves base port and path prefix", () => {
    expect(balanceUrl("https://api.example.com:8443/v1/", "/foo")).toBe("https://api.example.com:8443/foo");
  });

  it("works with path deeper segments", () => {
    expect(balanceUrl("https://api.example.com", "/users/1/bal")).toBe("https://api.example.com/users/1/bal");
  });

  it("allows http only for localhost and 127.0.0.1", () => {
    expect(balanceUrl("http://localhost:3000", "/foo")).toBe("http://localhost:3000/foo");
    expect(balanceUrl("http://127.0.0.1:3000", "/foo")).toBe("http://127.0.0.1:3000/foo");
  });

  it("throws on non-local http base", () => {
    expect(() => balanceUrl("http://api.example.com", "/foo")).toThrow();
  });

  it("throws on unknown / malformed base URLs", () => {
    expect(() => balanceUrl("not-a-url", "/foo")).toThrow();
    expect(() => balanceUrl("", "/foo")).toThrow();
  });

  it("throws on invalid paths", () => {
    const invalids = [
      "",
      "foo", // no leading slash
      "//foo", // not single leading slash
      "/foo?x=1", // query string
      "/foo#x", // fragment
      "/foo\\bar", // backslash
      " /foo", // leading whitespace
      "/foo bar", // internal whitespace
      "https://x.com/f", // full URL
      "/ foo", // whitespace
      "/\tfoo",
    ];
    for (const p of invalids) {
      expect(() => balanceUrl("https://api.example.com", p)).toThrow();
    }
  });

  it('accepts root path "/"', () => {
    expect(balanceUrl("https://api.example.com", "/")).toBe("https://api.example.com/");
  });
});
