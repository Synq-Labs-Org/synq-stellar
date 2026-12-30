/** LOCAL_UNIT. Which lending pools are offered by name: the one this build reviewed, and only while its code is that. */
import { Address } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { BLEND_POOL, CIRCLE_USDC, XLM } from "../../../plugins/blend/src/index.ts";
import { readReviewedPools } from "../src/index.ts";

const COINS = [{ asset: "USDC" as const, token: CIRCLE_USDC }, { asset: "XLM" as const, token: XLM }];
const OTHER = Address.contract(Buffer.alloc(32, 9)).toString();

const client = (code: string | null) => createChainClient({
  rpcUrl: "https://fixture.invalid",
  server: {
    getNetwork: async () => ({ passphrase: "Test SDF Network ; September 2015" }),
    getLedgerEntries: async () => {
      if (!code) throw new Error("FIXTURE unreachable");
      const instance = { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(code, "hex") } }, storage: null };
      return { latestLedger: 5, entries: [{ val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance } } } }] };
    },
  } as unknown as RpcPort,
});

describe("the reviewed lending pools", () => {
  it("names the pinned pool for each coin it lends, and whether it takes deposits now", async () => {
    const found = await readReviewedPools(client(BLEND_POOL.wasmHash), COINS, async () => true);
    const pool = (coin: string) => ({ pool: BLEND_POOL.address, name: "Blend lending pool", coin, codeHash: BLEND_POOL.wasmHash, takesDeposits: true });
    expect(found).toEqual([{ asset: "USDC", pools: [pool(CIRCLE_USDC)] }, { asset: "XLM", pools: [pool(XLM)] }]);
  });

  it("says it cannot tell about deposits rather than guess", async () => {
    const found = await readReviewedPools(client(BLEND_POOL.wasmHash), COINS, async () => { throw new Error("FIXTURE"); });
    expect(found.map((c) => c.pools[0]!.takesDeposits)).toEqual([null, null]);
  });

  it("offers nothing where the pool runs other code", async () => {
    expect((await readReviewedPools(client("77".repeat(32)), COINS, async () => true)).map((c) => c.pools)).toEqual([[], []]);
  });

  it("offers nothing for a coin no reviewed pool lends, even one of the same name", async () => {
    const found = await readReviewedPools(client(BLEND_POOL.wasmHash), [{ asset: "USDC", token: OTHER }], async () => true);
    expect(found).toEqual([{ asset: "USDC", pools: [] }]);
  });

  it("fails rather than call the list empty when the pool cannot be read", async () => {
    await expect(readReviewedPools(client(null), COINS, async () => true)).rejects.toThrow();
  });
});
