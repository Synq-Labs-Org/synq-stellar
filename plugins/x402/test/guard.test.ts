/** The client's request guard: private addresses, redirects, oversized bodies, unlisted schemes. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGuardedGet, isPublicAddress } from "../src/index.ts";

let server: http.Server;
let port: number;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits++;
    if (req.url === "/redirect") return void res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    if (req.url === "/declared") return void res.writeHead(200, { "content-length": "999999" }).end("x");
    if (req.url === "/chunked") { res.writeHead(200); res.write("a".repeat(600)); return void res.end("a".repeat(600)); }
    if (req.url === "/slow") return;
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

const local = (path: string) => `http://127.0.0.1:${port}${path}`;
const exempt = () => createGuardedGet({ allowPrivate: [`127.0.0.1:${port}`], maxBytes: 1000, timeoutMs: 300 });

describe("guarded request", () => {
  it("classifies addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "nonsense"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(a), a).toBe(true);
  });

  it("refuses private targets, including by DNS, before connecting", async () => {
    const get = createGuardedGet({ resolve: async () => ["93.184.216.34", "127.0.0.1"] });
    await expect(get("https://rebind.example/")).rejects.toMatchObject({ code: "ADDRESS_REFUSED" });
    await expect(createGuardedGet()("https://127.0.0.1/")).rejects.toMatchObject({ code: "ADDRESS_REFUSED" });
    await expect(createGuardedGet()("https://[::1]/")).rejects.toMatchObject({ code: "ADDRESS_REFUSED" });
    await expect(createGuardedGet()("https://2130706433/")).rejects.toMatchObject({ code: "ADDRESS_REFUSED" });
    await expect(createGuardedGet()(local("/"))).rejects.toMatchObject({ code: "URL_REFUSED" });
    await expect(createGuardedGet()("https://user:pw@example.com/")).rejects.toMatchObject({ code: "URL_REFUSED" });
    await expect(createGuardedGet()("file:///etc/passwd")).rejects.toMatchObject({ code: "URL_REFUSED" });
    expect(hits).toBe(0);
  });

  it("follows no redirect and bounds size and time", async () => {
    await expect(exempt()(local("/redirect"))).rejects.toMatchObject({ code: "REDIRECT_REFUSED" });
    await expect(exempt()(local("/declared"))).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    await expect(exempt()(local("/chunked"))).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    await expect(exempt()(local("/slow"))).rejects.toThrow();
    expect((await exempt()(local("/"))).body.toString()).toBe("ok");
    expect(hits).toBe(5);
  });
});
