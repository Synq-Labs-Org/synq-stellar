import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { marketSchema } from "@sync-stellar/schemas";
import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { marketPort } from "../src/adapters/market.ts";
import { testnetMarketReader, type MarketRead, type MarketReader } from "../src/market.ts";

/** What the pool read does in the real reader below; the two feeds always answer. */
const pool = vi.hoisted(() => ({ fail: null as null | (() => never) }));
vi.mock("@sync-stellar/plugin-blend", async (original) => ({
  ...(await original<typeof import("@sync-stellar/plugin-blend")>()), readSnapshot: async () => pool.fail!(),
}));
const feed = async () => {
  const at = Math.floor(Date.now() / 1000);
  return { status: "OK" as const, source: "x", pair: "USDC/USD", atoms: "10000000", decimals: 7, ledger: 100, feedTime: at - 30, observedTime: at, ageSeconds: 30, rawDigest: "cd".repeat(32) };
};
vi.mock("@sync-stellar/oracle-reflector", async (original) => ({ ...(await original<typeof import("@sync-stellar/oracle-reflector")>()), readReflectorPrice: () => feed() }));
vi.mock("@sync-stellar/oracle-chainlink", async (original) => ({ ...(await original<typeof import("@sync-stellar/oracle-chainlink")>()), readChainlinkPrice: () => feed() }));

vi.mock("@sync-stellar/ledger", async (original) => ({
  ...(await original<typeof import("@sync-stellar/ledger")>()), verifiedContracts: async () => ({ vault: "vault" }),
}));

const POOL = StrKey.encodeContract(Buffer.alloc(32, 1));
const GROUP = "00000000-0000-4000-8000-000000000002", USER = "00000000-0000-4000-8000-000000000001";
const HOURS_20 = 72_000;
const now = () => Math.floor(Date.now() / 1000);

function read(o: { written?: number; quality?: "OK" | "STALE" } = {}): MarketRead {
  const written = BigInt(o.written ?? now() - HOURS_20);
  const price = {
    id: "price:USDC/USD", kind: "PRICE" as const, source: "Chainlink", contract: POOL, wasmHash: "ab".repeat(32), unit: "USD", decimals: 7,
    value: o.quality === "STALE" ? null : 10_000_000n, ledger: 100, observedAt: BigInt(now()), feedTime: written, digest: "cd".repeat(32), quality: o.quality ?? "OK",
  };
  return { required: ["price:USDC/USD"], observations: [price], guards: () => [], rates: [] };
}
const client = { network: { networkId: "ef".repeat(32) }, evidence: "LOCAL_UNIT" } as ChainClient;
const reader = (r: MarketReader["read"]): MarketReader => ({ evidence: "LOCAL_UNIT", developerDeployed: [], pools: async () => [], read: r });
const snapshot = (r: MarketReader["read"]) => marketPort({
  pool: { query: async () => ({ rowCount: 1, rows: [] }) } as never, client, pins: {} as never, market: reader(r),
}).snapshot(USER, GROUP);

describe("the age of a price", () => {
  it("says when the source wrote it, apart from when it was read, and counts the age from the writing", async () => {
    const written = now() - HOURS_20;
    const out = marketSchema.parse(await snapshot(async () => read({ written })));
    const [price] = out.observations;
    expect(price).toMatchObject({ quality: "OK", writtenAt: new Date(written * 1000).toISOString() });
    expect(price?.quality === "OK" && Date.parse(price.observedAt) / 1000).toBeGreaterThan(written + HOURS_20 - 5);
    expect(out.ageSeconds).toBeGreaterThanOrEqual(HOURS_20);
    expect(out.ageSeconds).toBeLessThan(HOURS_20 + 5);
  });

  it("counts the age of a price that is too old from the writing as well", async () => {
    const out = await snapshot(async () => read({ quality: "STALE" }));
    expect(out.ageSeconds).toBeGreaterThanOrEqual(HOURS_20);
  });
});

describe("a pool that cannot be read", () => {
  const real = () => testnetMarketReader(client, "http://localhost:1");
  const port = () => marketPort({ pool: { query: async () => ({ rowCount: 1, rows: [] }) } as never, client, pins: {} as never, market: real() }).snapshot(USER, GROUP);

  for (const [name, error, quality, reason] of [
    ["does not answer", new Refusal("READ_FAILED"), "MISSING", "the lending pool could not be read"],
    ["is not the pinned contract", new Refusal("CAPABILITY_DISABLED", { reasons: "pool: MISMATCH" }), "INVALID", "the lending pool is not the one this app knows"],
  ] as const) {
    it(`still gives both prices when the pool ${name}, and says the pool is not checked`, async () => {
      pool.fail = () => { throw error; };
      const out = marketSchema.parse(await port());
      expect(out.observations.map((o) => o.quality)).toEqual(["OK", "OK"]);
      expect(out.rates).toEqual([expect.objectContaining({ quality, reason })]);
      expect(out.quality).toBe("MISSING");
    });
  }

  // Decisions and drafting ask without `partial`, and must go on refusing outright.
  it("still fails the whole read for a decision", async () => {
    pool.fail = () => { throw new Refusal("READ_FAILED"); };
    await expect(real().read("vault")).rejects.toMatchObject({ code: "READ_FAILED" });
  });
});
