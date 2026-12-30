/** The watch's own chain reads against a pretend node that answers in the contracts' shapes. No network. */
import { describe, expect, it } from "vitest";
import { nativeToScVal, SorobanDataBuilder, Address, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { PINNED_POOL_CODE, type AssetGroup } from "../../../packages/asset-groups/src/index.ts";
import { assetParamsToScVal, encodeAssetParams, createAssetMandateParams } from "../../../packages/mandate/src/index.ts";
import { baseInput, contract, NOW, DAY, USDC, XLM, UNIT } from "../../../packages/mandate/test/asset-helpers.ts";
import { rpcWatchChain } from "../src/watch/reader.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";

const POOL = contract(20);
const VAULT = contract(10);
const MANDATE = contract(14);
const GROUP: AssetGroup = {
  groupId: "g", chainGroupId: "01".repeat(32), mode: "USDC_ONLY", interfaceVersion: 1, registryVersion: 1, usdc: USDC, xlm: XLM, founders: [],
  pricedAllowed: false, addresses: { mandate: MANDATE, authority: contract(11), vault: VAULT }, hashes: PINS, ready: true,
};

const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u32 = (n: number) => xdr.ScVal.scvU32(n);

/** A pool that answers what the reader asks it, over the asset group's own pretend chain. */
function world() {
  const chain = new AssetChain();
  const params = createAssetMandateParams(baseInput());
  for (const [address, wasmHash] of [[MANDATE, PINS.mandate], [VAULT, PINS.vault]] as const) chain.contracts.set(address, { wasmHash, rules: [], nextId: 0 });
  chain.poolCodes.set(POOL, PINNED_POOL_CODE);
  chain.vaults.set(VAULT, {
    addresses: GROUP.addresses, config: xdr.ScVal.scvVoid(), mandateConfig: {}, usdc: USDC, xlm: XLM, version: 0,
    proposal: null, approved: new Set(),
    active: { params: assetParamsToScVal(params), hash: encodeAssetParams(params).hash, epoch: 1, paused: false, revoked: false, since: 1n },
    free: [300n * UNIT, 0n], inPools: [700n * UNIT, 0n], pool: POOL, shares: new Map([[contract(40), 1000n * UNIT]]), locked: new Map(),
    requests: new Map(), opIds: new Set(), priceError: null, band: [9n, 100n, 11n, 100n],
  });
  const asked: string[] = [];
  const rpcCalls: Record<string, number> = {};
  const pool = { status: 5, enabled: true };
  const answers = (to: string, fn: string): xdr.ScVal | null => {
    if (to === POOL && fn === "get_reserve") {
      return map({
        config: map({ index: u32(0), enabled: xdr.ScVal.scvBool(pool.enabled) }),
        data: map({ b_rate: i128(1_000_000_000_000n), b_supply: i128(10_000n * UNIT), d_rate: i128(1_000_000_000_000n), d_supply: i128(0n) }),
      });
    }
    if (to === POOL && fn === "get_positions") return map({ supply: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: u32(0), val: i128(700n * UNIT) })]) });
    if (to === POOL && fn === "get_config") return map({ status: u32(pool.status) });
    if (to === USDC && fn === "balance") return i128(10_000n * UNIT);
    return null;
  };
  const client = async () => {
    const under = await chain.client().rpc();
    const server = new Proxy(under, {
      get(target, name) {
        if (typeof name === "string" && ["getLatestLedger", "getLedgerEntries", "simulateTransaction"].includes(name)) {
          return async (...args: unknown[]) => {
            rpcCalls[name] = (rpcCalls[name] ?? 0) + 1;
            if (name === "simulateTransaction") {
              const tx = args[0] as Transaction;
              const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
              if (func.type === "hostFunctionTypeInvokeContract") {
                const to = Address.fromScAddress(func.invokeContract.contractAddress).toString();
                const fn = func.invokeContract.functionName.toString();
                asked.push(`${to === POOL ? "pool" : "own"}:${fn}`);
                const retval = answers(to, fn);
                if (retval) {
                  return { _parsed: true, id: "FIXTURE", latestLedger: chain.ledger, events: [], minResourceFee: "1", transactionData: new SorobanDataBuilder(), result: { auth: [], retval } };
                }
              }
            }
            return (target[name as keyof RpcPort] as (...a: unknown[]) => unknown)(...args);
          };
        }
        return target[name as keyof RpcPort];
      },
    });
    return createChainClient({ rpcUrl: "https://fixture.invalid", server });
  };
  return { chain, asked, rpcCalls, pool, client };
}

describe("the watch's own reads", () => {
  it("gives a group's rules, books and place in the pool in one look", async () => {
    const w = world();
    const reading = await rpcWatchChain(await w.client(), reviewedAs(POOL)).group(GROUP);
    expect(reading).toMatchObject({
      ledger: w.chain.ledger, totalShares: 1000n * UNIT, free: [300n * UNIT, 0n], earmarked: [0n, 0n], held: [1000n * UNIT, 0n], proposal: null,
      active: { paused: false, agentRevoked: false, expiresAt: Number(NOW + 90n * DAY), agentExpiresAt: Number(NOW + 30n * DAY), reserveBps: [2000, 0], pools: [{ pool: POOL, asset: 0 }] },
      positions: [{ pool: POOL, asset: 0, part: 700n * UNIT }],
    });
    expect(Math.abs(reading.closeSecs - Date.now() / 1000)).toBeLessThan(10);
  });

  it("reads no figure from a pool that runs other code", async () => {
    const w = world();
    w.chain.poolCodes.set(POOL, "ee".repeat(32));
    const reader = rpcWatchChain(await w.client(), reviewedAs(POOL));
    expect((await reader.group(GROUP)).positions).toEqual([{ pool: POOL, asset: 0, part: null }]);
    expect(await reader.pool(POOL, [USDC])).toEqual({ codeHash: "ee".repeat(32), status: null, enabled: {} });
    expect(w.asked.filter((a) => a.startsWith("pool:"))).toEqual([]);
  });

  it("asks a reviewed pool for its status and whether it takes each coin", async () => {
    const w = world();
    w.pool.enabled = false;
    expect(await rpcWatchChain(await w.client(), reviewedAs(POOL)).pool(POOL, [USDC])).toEqual({ codeHash: PINNED_POOL_CODE, status: 5, enabled: { [USDC]: false } });
  });

  it("refuses a group whose own contracts run other code", async () => {
    const w = world();
    w.chain.contracts.set(VAULT, { wasmHash: "09".repeat(32), rules: [], nextId: 0 });
    await expect(rpcWatchChain(await w.client(), reviewedAs(POOL)).group(GROUP)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("reads contract code hashes once per five minutes while keeping pool confirms fresh", async () => {
    const w = world();
    let clock = 1_000_000;
    const reader = rpcWatchChain(await w.client(), reviewedAs(POOL), { codeCacheMs: 300_000, now: () => clock });
    const reset = () => { for (const k of Object.keys(w.rpcCalls)) delete w.rpcCalls[k]; };
    const total = () => Object.values(w.rpcCalls).reduce((a, b) => a + b, 0);

    // Round 1 (t = 0): cold cache reads all 3 code hashes (mandate, vault, pool).
    reset();
    await reader.group(GROUP);
    const cold = total();
    const coldIdentity = w.rpcCalls.getLedgerEntries ?? 0;

    // Rounds 2-5 (t = 1m..4m): warm cache skips all 3 code hash reads.
    const warmTotals: number[] = [];
    for (let m = 1; m <= 4; m++) {
      clock += 60_000;
      reset();
      await reader.group(GROUP);
      warmTotals.push(total());
      expect(w.rpcCalls.getLedgerEntries ?? 0).toBe(0);
    }

    // Round 6 (t = 5m): cache expires and re-reads all 3 code hashes.
    clock += 60_000;
    reset();
    await reader.group(GROUP);
    expect(w.rpcCalls.getLedgerEntries ?? 0).toBe(coldIdentity);
    console.log(`rpc calls per group: cold=${cold} (id=${coldIdentity}), warm=${warmTotals.join(",")}`);

    // A confirming pool() call always reads the pool code fresh and drops the cache on mismatch.
    w.chain.poolCodes.set(POOL, "ee".repeat(32));
    reset();
    expect(await reader.pool(POOL, [USDC])).toEqual({ codeHash: "ee".repeat(32), status: null, enabled: {} });
    expect(w.rpcCalls.getLedgerEntries).toBe(1);
    expect((await reader.group(GROUP)).positions).toEqual([{ pool: POOL, asset: 0, part: null }]);

    // A changed vault hash is caught once the TTL expires, and mismatches are never cached.
    w.chain.contracts.set(VAULT, { wasmHash: "09".repeat(32), rules: [], nextId: 0 });
    clock += 300_000;
    await expect(reader.group(GROUP)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(reader.group(GROUP)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });
});
