// LOCAL_UNIT. Every contract read below is a FIXTURE answered in this file; no network is contacted. The Blend rule,
// decisionSnapshot and the kernel are the real ones.
import { StrKey, nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import { buildSnapshot, decisionSnapshot, type Observation } from "../../../packages/intelligence/src/index.ts";
import * as k from "../../../packages/kernel/src/index.ts";
import * as f from "../../../packages/kernel/test/fixtures.ts";
import { describe, expect, it, vi } from "vitest";
import { BLEND_BACKSTOP, BLEND_POOL, readPoolOpen } from "../../blend/src/index.ts";
import { CIRCLE_USDC, EXPECTED_STRATEGIES, POOL, STRATEGY, VAULT, readVenueStatus } from "../src/index.ts";

const VENUE = f.POOL;
const contractId = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));
const SECOND = { address: contractId(2), wasmHash: STRATEGY.wasmHash, pool: contractId(3) };
const WHOLE = 10_000_000n;
const FEEDS = [{ source: "fixture-a", contract: f.addr("R"), decimals: 7 }, { source: "fixture-b", contract: f.addr("W"), decimals: 7 }];

interface World {
  status: number;
  /** null: the backstop cannot be read. */
  backstop: bigint | null;
  secondStatus: number;
  strategies: { address: string; paused: boolean }[];
  pools: Record<string, string>;
  vaultHash: string;
  unreadable: string[];
}
const healthy = (): World => ({
  status: 1, backstop: 500_000n, secondStatus: 1, strategies: [{ address: STRATEGY.address, paused: false }],
  pools: { [STRATEGY.address]: POOL.address, [SECOND.address]: SECOND.pool }, vaultHash: VAULT.wasmHash, unreadable: [],
});
let world = healthy();

vi.mock("@sync-stellar/chain-stellar", async (original) => ({
  ...(await original<object>()),
  readContractIdentity: async (_client: unknown, address: string) => {
    if (world.unreadable.includes(address)) throw new Error("fixture: unreadable");
    const hashes: Record<string, string> = {
      [VENUE]: f.WASM, [VAULT.address]: world.vaultHash, [STRATEGY.address]: STRATEGY.wasmHash, [SECOND.address]: SECOND.wasmHash,
      [BLEND_POOL.address]: BLEND_POOL.wasmHash, [SECOND.pool]: BLEND_POOL.wasmHash, [BLEND_BACKSTOP.address]: BLEND_BACKSTOP.wasmHash,
    };
    return { wasmHash: hashes[address] ?? null, asset: null, ledger: 500 };
  },
  readContract: async (_client: unknown, contract: string, fn: string, args: xdr.ScVal[] = []) => {
    if (world.unreadable.includes(`${contract}.${fn}`)) throw new Error("fixture: unreadable");
    const values: Record<string, () => unknown> = {
      config: () => ({ receipt: VAULT.address, strategy: STRATEGY.address, pool: POOL.address }),
      get_assets: () => [{ address: CIRCLE_USDC, strategies: world.strategies }],
      is_pool: () => true,
      get_config: () => ({ status: contract === SECOND.pool ? world.secondStatus : world.status }),
      // 500k BLND and 500k USDC clear the minimum product; 1 of each does not.
      pool_data: () => {
        if (world.backstop === null) throw new Error("fixture: unreadable");
        return { tokens: 1n, blnd: world.backstop * WHOLE, usdc: world.backstop * WHOLE };
      },
    };
    return { value: values[fn]!(), raw: nativeToScVal(`${fn}:${args.length}`), ledger: 500 };
  },
}));
vi.mock("../src/reads.ts", async (original) => ({
  ...(await original<object>()),
  readStrategyPool: async (_client: unknown, strategy: string) => {
    if (world.unreadable.includes(`${strategy}.pool`)) throw new Error("fixture: unreadable");
    return world.pools[strategy];
  },
}));

const client = {} as never;
const read = (expected = EXPECTED_STRATEGIES) =>
  readVenueStatus(client, VENUE, (pool) => readPoolOpen(client, pool), { now: 990n, expected });

/** The venue's observations through the real reducer, then ENTER and EXIT through the real kernel. */
function decide(status: Observation) {
  const base = { ledger: 500, observedAt: 990n, digest: f.hex("9"), quality: "OK" as const };
  const market = buildSnapshot({
    networkId: f.NET, required: ["contract:venue", status.id, "price:USDC/USD"],
    observations: [
      { ...base, id: "contract:venue", kind: "CONTRACT", source: "fixture", contract: VENUE, wasmHash: f.WASM, unit: "none", decimals: 0, value: null, feedTime: null },
      ...FEEDS.map((feed): Observation => ({ ...base, ...feed, id: "price:USDC/USD", kind: "PRICE", wasmHash: f.WASM, unit: "USD", value: WHOLE, feedTime: 950n })),
      status,
    ],
  }, { maxLedgerSpread: 2 });
  const snapshot = decisionSnapshot(market, [{
    id: "price:USDC/USD", unit: "USD", sources: [...FEEDS],
    maxAge: 120n, maxDevBps: 200, maxFutureSkew: 60n, minSources: 2, peg: null,
  }], 1_000n, f.NOW.time, [{ address: VENUE, wasmHash: f.WASM }]);
  const run = (action: "ENTER" | "EXIT") => k.evaluate(
    f.supply({ action, amount: 60n, minEffect: 59n, snapshotHash: snapshot.hash }), f.mandate(),
    f.vaultState(action === "EXIT" ? { positions: [{ pool: VENUE, value: 60n }] } : {}), [f.rootLease({ actions: 255 })], snapshot, f.NOW,
  );
  return { enter: run("ENTER"), exit: run("EXIT") };
}

const two = [...EXPECTED_STRATEGIES, SECOND];
const both = [{ address: STRATEGY.address, paused: false }, { address: SECOND.address, paused: false }];

it("is open when the strategy's pool is active and its backstop holds the minimum", async () => {
  for (const status of [0, 1]) {
    world = { ...healthy(), status };
    const out = await read();
    expect(out.reasons).toEqual([]);
    expect(out.observation).toMatchObject({ value: 1n, quality: "OK", contract: VENUE, wasmHash: f.WASM, ledger: 500 });
    const { enter, exit } = decide(out.observation);
    expect(enter.verdict).toBe("ALLOW");
    expect(exit.verdict).toBe("ALLOW");
  }
});

it("is open with two expected strategies over two open pools", async () => {
  world = { ...healthy(), strategies: both };
  expect((await read(two)).observation.value).toBe(1n);
});

describe("refuses ENTER and still allows EXIT", () => {
  it.each<[string, Partial<World>, 0n | null, string]>([
    ["on ice, admin", { status: 2 }, 0n, "NOT_OPEN"],
    ["on ice", { status: 3 }, 0n, "NOT_OPEN"],
    ["frozen, admin", { status: 4 }, 0n, "NOT_OPEN"],
    ["frozen", { status: 5 }, 0n, "NOT_OPEN"],
    ["setup", { status: 6 }, 0n, "NOT_OPEN"],
    ["backstop below the minimum", { backstop: 1n }, 0n, "NOT_OPEN"],
    ["backstop unreadable", { backstop: null }, 0n, "NOT_OPEN"],
    ["pool unreadable", { unreadable: [`${POOL.address}.get_config`] }, null, "READ_FAILED"],
    ["strategy pool unreadable", { unreadable: [`${STRATEGY.address}.pool`] }, null, "READ_FAILED"],
    ["vault strategies unreadable", { unreadable: [`${VAULT.address}.get_assets`] }, null, "READ_FAILED"],
    ["venue config unreadable", { unreadable: [`${VENUE}.config`] }, null, "READ_FAILED"],
    ["paused strategy", { strategies: [{ address: STRATEGY.address, paused: true }] }, 0n, "PAUSED"],
    ["unexpected strategy", { strategies: [{ address: f.addr("Z"), paused: false }] }, 0n, "UNEXPECTED"],
    ["a second, unexpected strategy", { strategies: both }, 0n, "UNEXPECTED"],
    ["no strategy", { strategies: [] }, 0n, "UNEXPECTED_ASSETS"],
    ["unexpected pool", { pools: { [STRATEGY.address]: SECOND.pool } }, 0n, "UNEXPECTED_POOL"],
    ["vault code replaced", { vaultHash: f.hex("8") }, 0n, "CODE_MISMATCH"],
  ])("%s", async (_name, over, value, reason) => {
    world = { ...healthy(), ...over };
    const out = await read();
    expect(out.observation.value).toBe(value);
    expect(out.observation.quality).toBe(value === null ? "MISSING" : "OK");
    expect(out.reasons.join(" ")).toContain(reason);
    const { enter, exit } = decide(out.observation);
    expect(f.reasons(enter)).toEqual(["POOL_NOT_OPEN"]);
    expect(exit.verdict).toBe("ALLOW");
  });

  it.each<[string, Partial<World>]>([
    ["two strategies, the second pool on ice", { secondStatus: 3 }],
    ["two strategies, one paused", { strategies: [both[0]!, { address: SECOND.address, paused: true }] }],
  ])("%s", async (_name, over) => {
    world = { ...healthy(), strategies: both, ...over };
    const out = await read(two);
    expect(out.observation.value).toBe(0n);
    expect(out.reasons).toHaveLength(1);
    const { enter, exit } = decide(out.observation);
    expect(f.reasons(enter)).toEqual(["POOL_NOT_OPEN"]);
    expect(exit.verdict).toBe("ALLOW");
  });
});

it("throws, rather than observing anything, when the venue cannot be identified", async () => {
  world = { ...healthy(), unreadable: [VENUE] };
  await expect(read()).rejects.toThrow();
});
