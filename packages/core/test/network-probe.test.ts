import { expect, it, vi } from "vitest";
import { dispatchFetch, probeNetworkAdvice } from "../src/adapters/transport.js";

const request = vi.hoisted(() => vi.fn((..._args: unknown[]): never => {
  throw Error("Only recording transport destinations");
}));
vi.mock("node:http", () => ({request}));

it("sends only the origin on both network probes, preserving private paths and queries for the business request", async () => {
  const origin = "http://provider.invalid:8133";
  const url = origin + "/tenant/private-path/v1?api_key=private-tenant";
  const proxy = "http://127.0.0.1:1";
  const result = await probeNetworkAdvice(url, new AbortController().signal, proxy);
  expect(result?.reason).toBe("both_unreachable");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.[0]).toEqual(new URL(origin));
  expect(request.mock.calls[0]?.[1]).toMatchObject({method:"HEAD",headers:{}});
  expect(request.mock.calls[1]?.[0]).toMatchObject({method:"HEAD",path:origin+"/"});
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/private-|api_key/);
  await expect(dispatchFetch(url, { method:"GET" }, "direct")).rejects.toThrow(/Only recording/);
  expect(request.mock.calls[2]?.[0]).toEqual(new URL(url));
});
