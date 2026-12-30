// LOCAL_UNIT: the chain reads are replaced by fixtures. Nothing here is a live read.
import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BLEND_BACKSTOP, BLEND_ORACLE, BLEND_POOL, BLEND_RESERVES, BLEND_REVIEWED_ON, CIRCLE_USDC, MANIFEST, SCALAR_12, XLM,
  readBlendPoolFacts,
} from "../src/index.ts";

const T = 2_000_000_000n;
const fixture = vi.hoisted(() => ({
  poolHash: null as string | null,
  backstopHash: null as string | null,
  backstop: { tokens: 100n, blnd: 2_000_000_000_000n, usdc: 2_000_000_000_000n, q4w_pct: 500_000n } as unknown,
  status: 0,
  admin: undefined as unknown,
  oracle: undefined as unknown,
  cash: 9_000_000_000n as unknown,
  bSupply: 10_000_000_000n,
  dSupply: 1_000_000_000n,
  price: null as unknown,
  failFn: new Set<string>(),
}));

vi.mock("@sync-stellar/chain-stellar", async (original) => ({
  ...(await original<object>()),
  readContractIdentity: async (_: unknown, address: string) => {
    const pin = MANIFEST.contracts.find((c) => c.address === address)!;
    const wasmHash = address === BLEND_POOL.address && fixture.poolHash !== null
      ? fixture.poolHash
      : address === BLEND_BACKSTOP.address && fixture.backstopHash !== null
        ? fixture.backstopHash
        : pin.wasmHash;
    return { address, ledger: 500, wasmHash, asset: BLEND_RESERVES.find((r) => r.address === address)?.asset ?? null };
  },
  readContract: async (_: unknown, contract: string, fn: string, args: xdr.ScVal[] = []) => {
    if (fixture.failFn.has(fn) || fixture.failFn.has(`${contract}:${fn}`)) throw new Error(`fixture fail: ${fn}`);
    const value = ((): unknown => {
      if (contract === BLEND_BACKSTOP.address) return fixture.backstop;
      if (contract === BLEND_ORACLE.address) return fn === "decimals" ? BLEND_ORACLE.decimals : fixture.price;
      switch (fn) {
        case "get_admin": return fixture.admin === undefined ? BLEND_POOL.admin : fixture.admin;
        case "get_config":
          return {
            oracle: fixture.oracle === undefined ? BLEND_ORACLE.address : fixture.oracle,
            status: fixture.status,
            max_positions: 6,
            min_collateral: 0n,
            bstop_rate: 1_000_000,
          };
        case "balance": return fixture.cash;
        case "get_reserve": {
          const asset = scValToNative(args[0]!) as string;
          return {
            asset,
            config: {
              index: BLEND_RESERVES.findIndex((r) => r.address === asset), decimals: 7, enabled: true, c_factor: 9_000_000,
              l_factor: 9_000_000, util: 7_500_000, max_util: 9_500_000, r_base: 100_000, r_one: 500_000,
              r_two: 5_000_000, r_three: 15_000_000, supply_cap: 10n ** 18n,
            },
            data: {
              ir_mod: 10_000_000n, b_rate: SCALAR_12, d_rate: SCALAR_12, b_supply: fixture.bSupply,
              d_supply: fixture.dSupply, last_time: T,
            },
          };
        }
        default: throw new Error(`unexpected ${fn}`);
      }
    })();
    return { value, ledger: 500, raw: { toXdr: () => `${contract}:${fn}` } };
  },
}));

const client = createChainClient({ rpcUrl: "https://fixture.invalid" });

beforeEach(() => {
  fixture.poolHash = null;
  fixture.backstopHash = null;
  fixture.backstop = { tokens: 100n, blnd: 2_000_000_000_000n, usdc: 2_000_000_000_000n, q4w_pct: 500_000n };
  fixture.status = 0;
  fixture.admin = undefined;
  fixture.oracle = undefined;
  fixture.cash = 9_000_000_000n;
  fixture.bSupply = 10_000_000_000n;
  fixture.dSupply = 1_000_000_000n;
  fixture.price = { price: 10_000_000n, timestamp: T - 10n };
  fixture.failFn.clear();
});

describe("readBlendPoolFacts", () => {
  it("reads the pool facts with free cash as the smaller of cash and what the pool lets out", async () => {
    const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    expect(facts.protocol).toBe("blend");
    expect(facts.kind).toBe("LENDING");
    expect(facts.network).toBe("TEST");
    expect(facts.address).toBe(BLEND_POOL.address);
    expect(facts.reviewedOn).toBe(BLEND_REVIEWED_ON);
    expect(facts.codeChanged).toBe(false);
    expect(facts.codeHash).toBe(BLEND_POOL.wasmHash);
    expect(facts.pinnedCodeHash).toBe(BLEND_POOL.wasmHash);
    expect(facts.status).toBe(0);
    expect(facts.stateWord).toBe("active");
    expect(facts.admin).toBe(BLEND_POOL.admin);
    expect(facts.oracle).toBe(BLEND_ORACLE.address);
    expect(facts.oracleKind).toBe("mock");
    expect(facts.backstop).toMatchObject({ tokens: 100n, blnd: 2_000_000_000_000n, usdc: 2_000_000_000_000n, meetsMinimum: true, q4wPct: 500_000n });
    expect(facts.reserves).toHaveLength(BLEND_RESERVES.length);
    const usdc = facts.reserves!.find((r) => r.address === CIRCLE_USDC)!;
    expect(usdc.suppliedAtoms).toBe(10_000_000_000n);
    expect(usdc.borrowedAtoms).toBe(1_000_000_000n);
    expect(usdc.cashAtoms).toBe(9_000_000_000n);
    // Utilisation limit keeps owed / (1 - 1e-7) locked, so free < 9_000_000_000.
    expect(usdc.freeAtoms!).toBeLessThan(9_000_000_000n);
    expect(usdc.freeAtoms!).toBeGreaterThan(8_999_999_000n);
    expect(usdc.supplyAprWad).toBeGreaterThan(0n);
    // Figures that need another source or are not read are null, never 0.
    expect(facts.badDebt).toBeNull();
    expect(facts.valueUsdAtoms).toBeNull();
    expect(facts.ageFirstSeen).toBeNull();
    expect(facts.adminBehind).toBeNull();
  });

  it("caps free cash by actual cash when cash is smaller than what the pool lets out", async () => {
    fixture.cash = 500n;
    const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    const xlm = facts.reserves!.find((r) => r.address === XLM)!;
    expect(xlm.freeAtoms).toBe(500n);
  });

  it("reports code changed when the pool wasm hash differs from the pin", async () => {
    fixture.poolHash = "f".repeat(64);
    const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    expect(facts.codeChanged).toBe(true);
    expect(facts.codeHash).toBe("f".repeat(64));
    expect(facts.codeNote).toBe("this pool's code changed");
    expect(facts.reserves).toBeNull();
    expect(facts.backstop).toBeNull();
    expect(facts.status).toBeNull();
  });

  it("maps statuses to state words and reports closed/full/no-cushion states", async () => {
    for (const [status, word] of [[0, "active"], [1, "active"], [2, "on ice"], [3, "on ice"], [4, "frozen"], [5, "frozen"], [6, "being set up"]] as const) {
      fixture.status = status;
      const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
      expect(facts.status).toBe(status);
      expect(facts.stateWord).toBe(word);
    }
    fixture.status = 0;
    fixture.backstop = { tokens: 0n, blnd: 0n, usdc: 0n };
    const noCushion = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    expect(noCushion.backstop!.meetsMinimum).toBe(false);
    expect(noCushion.backstop!.q4wPct).toBeNull();
  });

  it("leaves unreadable figures null and never 0", async () => {
    fixture.failFn.add("pool_data");
    fixture.failFn.add("get_admin");
    fixture.failFn.add("balance");
    fixture.failFn.add("lastprice");
    const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    expect(facts.backstop).toBeNull();
    expect(facts.admin).toBeNull();
    const usdc = facts.reserves!.find((r) => r.address === CIRCLE_USDC)!;
    expect(usdc.cashAtoms).toBeNull();
    expect(usdc.freeAtoms).toBeNull();
    expect(usdc.oraclePriceAtoms).toBeNull();
    expect(usdc.oracleFeedTime).toBeNull();
    expect(facts.missing.length).toBeGreaterThan(0);
  });

  it("marks backstop null when the backstop code hash changed", async () => {
    fixture.backstopHash = "0".repeat(64);
    const facts = await readBlendPoolFacts(client, { now: () => new Date(Number(T) * 1000) });
    expect(facts.codeChanged).toBe(false);
    expect(facts.backstop).toBeNull();
  });
});
