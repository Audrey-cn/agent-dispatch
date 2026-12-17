import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { fetchPublicBinary, fetchUrlContexts } from "../src/capabilities/url-context.js";

const { lookup, get } = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({lookup}));
vi.mock("node:https", () => ({get}));
afterEach(() => { vi.resetAllMocks(); });

const fetchPage = () => fetchUrlContexts(["https://fixture.example/article"], new AbortController().signal);
const external = [{address:"93.184.216.34",family:4}];
const internal = [{address:"127.0.0.1",family:4}];
function respond(statusCode:number, text:string, location?:string) {
  get.mockImplementationOnce((_url, options, done) => {
    options.lookup("fixture.example", {}, (_e:unknown,address:string) => expect(address).toBe(external[0]!.address));
    const res = Object.assign(Readable.from([Buffer.from(text)]), {statusCode,headers:{"content-type":"text/plain",location}});
    done(res);
    return res;
  });
}
it("rejects a hostname with any private DNS answer before opening a socket", async () => {
  lookup.mockResolvedValue([...external,...internal]);
  expect(await fetchPage()).toEqual([]);
  expect(get).not.toHaveBeenCalled();
});
it("pins the first public address and checks the redirect host again", async () => {
  lookup.mockResolvedValueOnce(external).mockResolvedValueOnce(internal);
  respond(302,"","https://private.example/path");
  expect(await fetchPage()).toEqual([]);
  expect(get).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(2);
});
it("accepts a public text page and stops oversized bodies", async () => {
  lookup.mockResolvedValue(external);
  respond(200,"public fixture");
  respond(200,"a".repeat(131073));
  expect((await fetchPage())[0]?.content).toBe("public fixture");
  expect(await fetchPage()).toEqual([]);
});

const fetchImage = () => fetchPublicBinary("https://fixture.example/image.png", new AbortController().signal, { maxBytes: 4 });
it("bounds public binary downloads", async () => {
  lookup.mockResolvedValue(external);
  get.mockImplementationOnce((_url, options, done) => {
    options.lookup("fixture.example", {}, (_e: unknown, address: string) => expect(address).toBe(external[0]!.address));
    const res = Object.assign(Readable.from([Buffer.from([1, 2, 3, 4, 5])]), {
      statusCode: 200, headers: { "content-type": "image/png" },
    });
    done(res);
    return res;
  });
  await expect(fetchImage()).rejects.toThrow("Response too large");
});
it("rejects redirects from public binary URLs to private hosts", async () => {
  lookup.mockResolvedValueOnce(external).mockResolvedValueOnce(internal);
  respond(302, "", "https://private.example/x.png");
  await expect(fetchImage()).rejects.toThrow("Restricted address");
  expect(get).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(2);
});
