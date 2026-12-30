import { afterEach, describe, expect, it, vi } from "vitest";
import { isPrivateIp, safeFetchText } from "../src/hosts.ts";
import { MAINNET_RPCS } from "../src/pins.ts";
import { createTestnetPoolRpc } from "../src/pool-reader.ts";
import { createMainnetRpc, latestLedgerTime, type MainnetRpc } from "../src/reader.ts";

const publicLookup = async () => [{ address: "140.82.121.4", family: 4 }];
const health = { status: "healthy", latestLedger: 66_188_465, latestLedgerCloseTime: "1798233771" };
const rpcAnswer = (result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => { vi.unstubAllGlobals(); });

describe("the time limit covers the whole answer", () => {
  it("case 9 & 46: stops a page whose body starts and never ends", async () => {
    const endless = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("{")); } });
    await expect(safeFetchText("https://api.alternative.me/fng/?limit=1", {
      lookupFn: publicLookup, timeoutMs: 100, fetchFn: async () => new Response(endless, { status: 200 }),
    })).rejects.toThrow("TIMEOUT");
  }, 3_000);
});

describe("private addresses written as IPv6", () => {
  it("refuses every form that reaches a private machine, and lets public addresses through", () => {
    for (const address of ["::a9fe:a9fe", "64:ff9b::a9fe:a9fe", "64:ff9b::10.0.0.1", "2002:a9fe:a9fe::1", "100::1", "2001:db8::1", "fd00::1", "fe80::1%en0"]) {
      expect(isPrivateIp(address), address).toBe(true);
    }
    for (const address of ["2606:4700:4700::1111", "2a00:1450:4009:81f::200e", "64:ff9b::8c52:7904"]) {
      expect(isPrivateIp(address), address).toBe(false);
    }
  });
});

describe("chain reads go only to the pinned addresses, within limits", () => {
  const url = MAINNET_RPCS[0];
  const connect = (answer: () => Response, lookupFn = publicLookup): MainnetRpc => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    return createMainnetRpc(url, { lookupFn });
  };

  it("refuses an address that is not on the list, and anything but https", () => {
    for (const bad of ["https://evil.example", "http://mainnet.sorobanrpc.com", "https://mainnet.sorobanrpc.com:8443", "https://horizon.stellar.org"]) {
      expect(() => createMainnetRpc(bad), bad).toThrow();
    }
    expect(() => createTestnetPoolRpc("https://evil.example")).toThrow();
    expect(() => createTestnetPoolRpc("http://soroban-testnet.stellar.org")).toThrow();
    expect(() => createTestnetPoolRpc("https://soroban-testnet.stellar.org")).not.toThrow();
    expect(() => createTestnetPoolRpc("http://127.0.0.1:8000/rpc")).not.toThrow();
  });

  it("reads the newest ledger's time from the small health answer", async () => {
    await expect(latestLedgerTime(connect(() => rpcAnswer(health)))).resolves.toEqual({ ledger: 66_188_465, closeTime: 1_798_233_771n });
  });

  it("refuses an unhealthy node and one that gives no close time", async () => {
    await expect(latestLedgerTime(connect(() => rpcAnswer({ ...health, status: "unhealthy" })))).rejects.toThrow("RPC_UNHEALTHY");
    await expect(latestLedgerTime(connect(() => rpcAnswer({ status: "healthy", latestLedger: 5 })))).rejects.toThrow("BAD_LEDGER_CLOSE_TIME");
  });

  it("follows no redirect", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      seen.push(`${String(input)} ${init?.redirect}`);
      return new Response(null, { status: 307, headers: { location: "https://169.254.169.254/" } });
    }));
    await expect(latestLedgerTime(createMainnetRpc(url, { lookupFn: publicLookup }))).rejects.toThrow("RPC_ERROR");
    expect(seen).toEqual([expect.stringMatching(/^https:\/\/mainnet\.sorobanrpc\.com\/? manual$/)]);
  });

  it("refuses an answer larger than the limit", async () => {
    const huge = () => rpcAnswer({ ...health, padding: "x".repeat(3 * 1024 * 1024) });
    await expect(latestLedgerTime(connect(huge))).rejects.toThrow("RPC_ERROR");
  });

  it("asks nothing when the name resolves to a private address", async () => {
    const fetchFn = vi.fn(async () => rpcAnswer(health));
    vi.stubGlobal("fetch", fetchFn);
    const server = createMainnetRpc(url, { lookupFn: async () => [{ address: "169.254.169.254", family: 4 }] });
    await expect(latestLedgerTime(server)).rejects.toThrow("RPC_ERROR");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
