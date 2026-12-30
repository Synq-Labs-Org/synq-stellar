// LOCAL_UNIT: the chain reads are replaced by fixtures. Nothing here is a live read.
import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BLEND_BACKSTOP, BLEND_FACTORY, BLEND_ORACLE, BLEND_POOL, BLEND_RESERVES, CIRCLE_USDC, MANIFEST, SCALAR_12,
  buildRepay, buildSupply, buildWithdraw, readSnapshot,
} from "../src/index.ts";

const T = 2_000_000_000n;
const fixture = vi.hoisted(() => ({
  poolData: undefined as unknown, backstopIdentity: "ok" as "ok" | "throws" | "changed", poolIdentity: "ok" as "ok" | "changed",
}));

vi.mock("@sync-stellar/chain-stellar", async (original) => ({
  ...(await original<object>()),
  readContractIdentity: async (_: unknown, address: string) => {
    const pin = MANIFEST.contracts.find((c) => c.address === address)!;
    const mode = address === BLEND_BACKSTOP.address ? fixture.backstopIdentity : address === BLEND_POOL.address ? fixture.poolIdentity : "ok";
    if (mode === "throws") throw new Error("fixture: unreadable");
    return {
      address, ledger: 100, wasmHash: mode === "changed" ? "00" : pin.wasmHash,
      asset: BLEND_RESERVES.find((r) => r.address === address)?.asset ?? null,
    };
  },
  readContract: async (_: unknown, contract: string, fn: string, args: xdr.ScVal[] = []) => {
    const value = ((): unknown => {
      if (contract === BLEND_BACKSTOP.address) {
        if (fixture.poolData instanceof Error) throw fixture.poolData;
        return fixture.poolData;
      }
      if (contract === BLEND_FACTORY.address) return true;
      if (contract === BLEND_ORACLE.address) {
        return fn === "decimals" ? BLEND_ORACLE.decimals : { price: 10_000_000n, timestamp: T - 100n };
      }
      switch (fn) {
        case "get_admin": return BLEND_POOL.admin;
        case "get_reserve_list": return BLEND_RESERVES.map((r) => r.address);
        case "get_config":
          return { oracle: BLEND_ORACLE.address, status: 0, max_positions: 6, min_collateral: 0n, bstop_rate: 0 };
        case "get_positions": return { supply: { 1: 1_000_000_000n }, collateral: {}, liabilities: { 1: 100_000_000n } };
        case "get_reserve_emissions": return null;
        case "balance": return 9_000_000_000n;
        default: {
          const asset = scValToNative(args[0]!) as string;
          return {
            asset,
            config: {
              index: BLEND_RESERVES.findIndex((r) => r.address === asset), decimals: 7, enabled: true, c_factor: 9_000_000,
              l_factor: 9_000_000, util: 7_500_000, max_util: 9_500_000, r_base: 100_000, r_one: 500_000,
              r_two: 5_000_000, r_three: 15_000_000, supply_cap: 10n ** 18n,
            },
            data: {
              ir_mod: 10_000_000n, b_rate: SCALAR_12, d_rate: SCALAR_12, b_supply: 10_000_000_000n,
              d_supply: 1_000_000_000n, last_time: T,
            },
          };
        }
      }
    })();
    return { value, ledger: 100, raw: { toXdr: () => `${contract}:${fn}` } };
  },
}));

const client = createChainClient({ rpcUrl: "https://fixture.invalid" });
const full = { tokens: 1n, blnd: 2_000_000_000_000n, usdc: 2_000_000_000_000n, shares: 1n, q4w_pct: 0n };
const read = async () => (await readSnapshot(client, "CCBVDCF4UNZEG3BKMVX27NZQWPVQHGU4N7SVQWHOV3UXFLGXKBVHLAWT")).value;

beforeEach(() => Object.assign(fixture, { poolData: full, backstopIdentity: "ok", poolIdentity: "ok" }));

describe("backstop in the snapshot", () => {
  it("carries the backstop's balances", async () => {
    expect((await read()).backstop).toEqual({ tokens: 1n, blnd: full.blnd, usdc: full.usdc });
  });

  it.each([
    ["the read fails", { poolData: new Error("fixture: archived") }],
    ["the answer has the wrong shape", { poolData: { tokens: 1n } }],
    ["there is no answer", { poolData: null }],
    ["the backstop's code cannot be read", { backstopIdentity: "throws" }],
    ["the backstop's code changed", { backstopIdentity: "changed" }],
  ] as const)("is null when %s, which blocks supply but not exits", async (_, change) => {
    Object.assign(fixture, change);
    const snapshot = await read();
    expect(snapshot.backstop).toBeNull();
    const ctx = { snapshot, now: T, lastWriteLedger: null };
    expect(() => buildSupply(ctx, { asset: CIRCLE_USDC, amount: 10n, idle: 10n })).toThrow("BACKSTOP_UNAVAILABLE");
    expect(buildWithdraw(ctx, { asset: CIRCLE_USDC, amount: 10n, expiresAt: T + 600n }).status).toBe("READY");
    expect(buildRepay(ctx, { asset: CIRCLE_USDC, amount: 10n, idle: 10n }).action).toBe("REPAY");
  });

  it("still refuses the whole snapshot when the pool itself is not the pinned one", async () => {
    Object.assign(fixture, { poolIdentity: "changed", backstopIdentity: "changed" });
    await expect(read()).rejects.toThrow("CAPABILITY_DISABLED");
  });
});
