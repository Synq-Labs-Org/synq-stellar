// LOCAL_UNIT: every snapshot, rate and price below is a fixture. Nothing here is a live read.
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { createChainClient, type RpcPort } from "@sync-stellar/chain-stellar";
import { describe, expect, it } from "vitest";
import {
  CIRCLE_USDC, SCALAR_12, XLM, BLEND_RESERVES, availableLiquidity, bTokens, bTokensBurned, bTokensMinted, borrowRate7,
  buildBorrow, buildRepay, buildSupply, buildWithdraw, dTokens, dTokensBurned, dTokensMinted, debtValue, exposureReport, health,
  BLEND_ORACLE, BLEND_POOL,
  positionView, probeBlend, rateQuotes, reserveView, supplyValue, utilisation,
  type BuildContext, type DebtPolicy, type Holding, type ReserveState, type Snapshot,
} from "../src/index.ts";

const T = 2_000_000_000n;
const U = 10_000_000n; // one token

function reserve(index: number, over: Partial<ReserveState> = {}): ReserveState {
  return {
    address: BLEND_RESERVES[index]!.address, index, decimals: 7, enabled: true, cFactor: 9_800_000n, lFactor: 9_800_000n,
    targetUtil: 7_500_000n, maxUtil: 9_500_000n, rBase: 100_000n, rOne: 500_000n, rTwo: 5_000_000n, rThree: 15_000_000n,
    irMod: 10_000_000n, supplyCap: 1_000_000_000n * U, bRate: 1_001_119_047_445n, dRate: 1_002_973_033_235n,
    bSupply: bTokens(1000n * U), dSupply: dTokens(100n * U), cash: 900n * U, ledger: 100, ledgerTime: T,
    supplyEmissionTime: T - 60n, debtEmissionTime: T - 60n,
    price: { atoms: index === 0 ? 1_000_000n : 10_000_000n, feedTime: T - 100n }, ...over,
  };
}

const none: Holding = { supply: bTokens(0n), collateral: bTokens(0n), debt: dTokens(0n) };
function snapshot(
  holdings: Partial<Record<number, Partial<Holding>>> = {}, reserves: Partial<Record<number, Partial<ReserveState>>> = {},
): Snapshot {
  return {
    // Twice the minimum: 100,000 BLND-units^4 * USDC-units is exactly 100k^5.
    backstop: { tokens: 1n * U, blnd: 100_000n * U, usdc: 200_000n * U },
    holder: "CCBVDCF4UNZEG3BKMVX27NZQWPVQHGU4N7SVQWHOV3UXFLGXKBVHLAWT", status: 0, maxPositions: 6, minCollateral: 0n,
    backstopTakeRate: 5_000_000n, reserves: BLEND_RESERVES.map((_, i) => reserve(i, reserves[i])),
    holdings: BLEND_RESERVES.map((_, i) => ({ ...none, ...holdings[i] })), ledger: 100, ledgerTime: T, latestLedger: 100,
  };
}
const ctx = (s: Snapshot, over: Partial<BuildContext> = {}): BuildContext => ({ snapshot: s, now: T + 5n, lastWriteLedger: null, ...over });
/** 500 XLM collateral at 0.1 is worth 50 USDC. */
const collateral = { 0: { collateral: bTokens(500n * U) } };
const policy: DebtPolicy = { asset: CIRCLE_USDC, maxDebt: 100n * U, minHealthBps: 15_000n, oracleMaxAgeSecs: 900n };

describe("arithmetic", () => {
  const rate = 1_001_119_047_445n;

  it("rounds every conversion against the holder", () => {
    // The preflight supply of 5 USDC minted 49,944,110 bTokens at about this rate.
    expect(bTokensMinted(5n * U, 1_001_119_046_895n)).toBe(49_944_110n);
    expect(bTokensBurned(5n * U, 1_001_119_046_895n)).toBe(49_944_111n);
    expect(dTokensMinted(U, rate) - dTokensBurned(U, rate)).toBe(1n);
    expect(supplyValue(bTokens(1n), SCALAR_12 + 1n)).toBe(1n);
    expect(debtValue(dTokens(1n), SCALAR_12 + 1n)).toBe(2n);
    for (const amount of [1n, 7n, 12_345_678n, 10n ** 20n]) {
      expect(supplyValue(bTokensMinted(amount, rate), rate)).toBeLessThanOrEqual(amount);
      expect(debtValue(dTokensMinted(amount, rate), rate)).toBeGreaterThanOrEqual(amount);
    }
  });

  // Vectors from blend-contracts-v2 @ 0bf9b74 pool/src/pool/interest.rs tests, 500 s of accrual.
  it.each([
    [6_565_656n, 1_000_000_852_536n],
    [7_979_797n, 1_000_002_853_078n],
    [9_696_969n, 1_000_018_247_510n],
  ])("reproduces the pool's accrual at utilisation %s", (util, accrual) => {
    const curve = { targetUtil: 7_500_000n, rBase: 100_000n, rOne: 500_000n, rTwo: 5_000_000n, rThree: 15_000_000n, irMod: 10_000_000n };
    const weight = (500n * SCALAR_12) / 31_536_000n;
    const product = weight * borrowRate7(curve, util);
    expect(SCALAR_12 + (product + 9_999_999n) / 10_000_000n).toBe(accrual);
  });

  it("quotes annual rates with their period and compounding", () => {
    const r = reserve(1);
    const q = rateQuotes(r, 5_000_000n);
    expect(q.borrow).toMatchObject({ type: "APR", basisSecs: 31_536_000n, compounding: { mode: "PERIODIC", periodSecs: 5n } });
    expect(q.supply.compounding).toEqual({ mode: "SIMPLE" });
    // Half the interest goes to the backstop, and only the lent share earns.
    expect(q.supply.rateWad).toBeLessThanOrEqual((q.borrow.rateWad * debtValue(r.dSupply, r.dRate)) / supplyValue(r.bSupply, r.bRate) / 2n);
  });

  it("bounds available liquidity by the pool's utilisation rule and its cash", () => {
    const r = reserve(1, { bSupply: bTokens(1_000_000n * U), dSupply: dTokens(500_000n * U), cash: 10n ** 18n });
    const free = availableLiquidity(r);
    const after = (a: bigint) => utilisation(debtValue(r.dSupply, r.dRate), supplyValue(bTokens(r.bSupply - bTokensBurned(a, r.bRate)), r.bRate));
    expect(after(free)).toBeLessThan(10_000_000n);
    // Ten atoms more are rejected by the pool although supplied - borrowed would still cover it.
    expect(after(free + 10n)).toBe(10_000_000n);
    expect(free + 10n).toBeLessThan(supplyValue(r.bSupply, r.bRate) - debtValue(r.dSupply, r.dRate));
    expect(availableLiquidity({ ...r, cash: 5n })).toBe(5n);
  });

  it("computes health from effective values and refuses unpriced debt", () => {
    const leg = { bRate: SCALAR_12, dRate: SCALAR_12, cFactor: 5_000_000n, lFactor: 10_000_000n, price: 10_000_000n, decimals: 7 };
    expect(health([{ ...leg, collateral: bTokens(100n * U), debt: dTokens(25n * U) }]).bps).toBe(20_000n);
    expect(health([{ ...leg, collateral: bTokens(100n * U), debt: dTokens(0n) }]).bps).toBeNull();
    expect(() => health([{ ...leg, price: 0n, collateral: bTokens(1n), debt: dTokens(1n) }])).toThrow("UNPRICED_POSITION");
  });
});

describe("reads", () => {
  it("never reports pool tokens as underlying and carries the trust caveat", () => {
    const s = snapshot({ 1: { supply: bTokens(100n * U), debt: dTokens(10n * U) }, ...collateral });
    const view = positionView(s, 900n);
    const usdc = view.assets[1]!;
    expect(usdc.supplyAtoms).toBeGreaterThan(usdc.supplyBTokens);
    expect(usdc.debtAtoms).toBeGreaterThan(usdc.debtDTokens);
    expect(view.health.status).toBe("OK");
    expect(view.trust).toMatchObject({ priceControl: "OPERATOR_SET" });
    expect(reserveView(s, CIRCLE_USDC).trust.caveat).toContain("operator-set prices");
    expect(positionView(s, 99n).health).toEqual({ status: "STALE_ORACLE", asset: XLM });
  });
});

describe("supply", () => {
  it("builds the vault action with a tolerant but non-zero minimum effect", () => {
    const s = snapshot();
    const a = buildSupply(ctx(s), { asset: CIRCLE_USDC, amount: 5n * U, idle: 5n * U });
    expect(a).toMatchObject({ action: "SUPPLY", actionBit: 1, requestType: 0, amount: 5n * U, transferFromVault: 5n * U });
    const later = s.reserves[1]!.bRate + 1_000_000n;
    expect(supplyValue(bTokensMinted(5n * U, later), later)).toBeGreaterThanOrEqual(a.minEffect);
    expect(a.minEffect).toBeGreaterThan(5n * U - 10n);
  });

  it("refuses bad input", () => {
    const go = (s: Snapshot, amount = U, over: Partial<BuildContext> = {}) =>
      () => buildSupply(ctx(s, over), { asset: CIRCLE_USDC, amount, idle: U });
    expect(go(snapshot(), 0n)).toThrow("ZERO_AMOUNT");
    expect(go(snapshot(), U + 1n)).toThrow("INSUFFICIENT_IDLE");
    expect(go(snapshot(), 1n)).toThrow("AMOUNT_TOO_SMALL");
    expect(go(snapshot({}, { 1: { enabled: false } }))).toThrow("RESERVE_DISABLED");
    expect(go(snapshot({}, { 1: { supplyCap: U } }))).toThrow("SUPPLY_CAP");
    expect(go({ ...snapshot(), status: 4 })).toThrow("POOL_STATUS");
    expect(go(snapshot(), U, { now: T + 61n })).toThrow("STALE_SNAPSHOT");
    expect(() => buildSupply(ctx(snapshot()), { asset: "CA", amount: U, idle: U })).toThrow("ASSET_NOT_PINNED");
  });

  it("refuses to simulate in the ledger of a previous write", () => {
    const go = (s: Snapshot, lastWriteLedger: number | null) =>
      () => buildSupply(ctx(s, { lastWriteLedger }), { asset: CIRCLE_USDC, amount: U, idle: U });
    expect(go(snapshot({}, { 1: { supplyEmissionTime: T } }), null)).toThrow("SIMULATION_SAME_LEDGER");
    expect(go(snapshot(), 99)).toThrow("SIMULATION_SAME_LEDGER");
    expect(go(snapshot(), 98)).not.toThrow();
  });
});

describe("withdraw", () => {
  const mine = { 1: { supply: bTokens(100n * U) } };
  const ask = { asset: CIRCLE_USDC, expiresAt: T + 600n };

  it("is exact when partial and leaves no dust on a full exit", () => {
    const partial = buildWithdraw(ctx(snapshot(mine)), { ...ask, amount: 2n * U });
    expect(partial).toMatchObject({ status: "READY", action: { amount: 2n * U, minEffect: 2n * U, transferFromVault: null } });
    const value = supplyValue(bTokens(100n * U), reserve(1).bRate);
    const full = buildWithdraw(ctx(snapshot(mine)), { ...ask, amount: 500n * U });
    if (full.status !== "READY") throw new Error(full.status);
    expect(full.action.amount).toBeGreaterThan(value);
    expect(full.action.minEffect).toBe(value);
  });

  it("returns a bounded pending exit when liquidity is short, never a payout", () => {
    const out = buildWithdraw(ctx(snapshot(mine, { 1: { cash: 30n * U } })), { ...ask, amount: 500n * U });
    if (out.status !== "PENDING_EXIT") throw new Error(out.status);
    const value = supplyValue(bTokens(100n * U), reserve(1).bRate);
    expect(out.claimable).toBe(value);
    expect(out.serviceable + out.pending).toBe(value);
    expect(out.serviceable).toBeLessThan(30n * U);
    expect(out.action).toMatchObject({ amount: out.serviceable, minEffect: out.serviceable });
    expect(out).not.toHaveProperty("paid");

    const dry = buildWithdraw(ctx(snapshot(mine, { 1: { cash: 0n } })), { ...ask, amount: U });
    expect(dry).toMatchObject({ status: "PENDING_EXIT", serviceable: 0n, pending: U, action: null });
  });

  it("needs no oracle for plain supply, but does for collateral backing debt", () => {
    const stale = { 0: { price: null }, 1: { price: null } };
    expect(buildWithdraw(ctx(snapshot(mine, stale)), { ...ask, amount: U }).status).toBe("READY");
    const owing = { ...collateral, 1: { debt: dTokens(10n * U) } };
    const go = (s: Snapshot, amount: bigint, debtPolicy?: DebtPolicy) =>
      () => buildWithdraw(ctx(s), { asset: XLM, amount, expiresAt: T + 600n, collateral: true, ...(debtPolicy ? { debtPolicy } : {}) });
    expect(go(snapshot(owing, stale), U, policy)).toThrow("MISSING_PRICE");
    expect(go(snapshot(owing), U)).toThrow("DEBT_POLICY_REQUIRED");
    expect(go(snapshot(owing), 400n * U, policy)).toThrow("HEALTH_TOO_LOW");
    expect(go(snapshot(owing), U, policy)).not.toThrow();
  });

  it("refuses without a position or after expiry", () => {
    expect(() => buildWithdraw(ctx(snapshot()), { ...ask, amount: U })).toThrow("NO_POSITION");
    expect(() => buildWithdraw(ctx(snapshot(mine)), { ...ask, amount: U, expiresAt: T })).toThrow("EXPIRED");
  });
});

describe("borrow", () => {
  const go = (s: Snapshot, amount = 10n * U, debtPolicy: DebtPolicy | null = policy) =>
    () => buildBorrow(ctx(s), { asset: CIRCLE_USDC, amount, debtPolicy });

  it("builds within the debt rule", () => {
    expect(go(snapshot(collateral))()).toMatchObject({ action: "BORROW", actionBit: 16, requestType: 4, transferFromVault: null });
  });

  it("refuses by default, on a stale or bad oracle and below minimum health", () => {
    expect(go(snapshot(collateral), U, null)).toThrow("BORROW_DENIED");
    expect(go(snapshot(collateral, { 0: { price: { atoms: 1_000_000n, feedTime: T - 901n } } }))).toThrow("STALE_ORACLE");
    expect(go(snapshot(collateral, { 1: { price: null } }))).toThrow("MISSING_PRICE");
    expect(go(snapshot(collateral, { 0: { price: { atoms: 0n, feedTime: T } } }))).toThrow("INVALID_PRICE");
    expect(go(snapshot(collateral, { 0: { price: { atoms: 1n, feedTime: T + 1n } } }))).toThrow("INVALID_PRICE");
    expect(go(snapshot(collateral), 33n * U)).toThrow("HEALTH_TOO_LOW");
    expect(go(snapshot(), U)).toThrow("HEALTH_TOO_LOW");
    expect(go(snapshot(collateral), 101n * U)).toThrow("MAX_DEBT");
    expect(go(snapshot(collateral, { 1: { cash: U } }))).toThrow("INSUFFICIENT_LIQUIDITY");
    expect(go({ ...snapshot(collateral), status: 2 })).toThrow("POOL_STATUS");
    expect(go({ ...snapshot(collateral), maxPositions: 1 })).toThrow("MAX_POSITIONS");
    expect(() => buildBorrow(ctx(snapshot(collateral)), { asset: XLM, amount: U, debtPolicy: policy })).toThrow("DEBT_ASSET_MISMATCH");
  });
});

describe("repay", () => {
  const owing = { ...collateral, 1: { debt: dTokens(10n * U) } };

  it("stays allowed with no oracle and a frozen pool, bounded by the debt and idle cash", () => {
    const s = { ...snapshot(owing, { 0: { price: null }, 1: { price: null, enabled: false } }), status: 5 };
    const owed = debtValue(dTokens(10n * U), reserve(1).dRate);
    const all = buildRepay(ctx(s), { asset: CIRCLE_USDC, amount: 1000n * U, idle: 1000n * U });
    expect(all.amount).toBeGreaterThan(owed);
    expect(all.amount).toBeLessThan(owed + 100n);
    expect(all.transferFromVault).toBe(all.amount);
    expect(all.minEffect).toBeLessThanOrEqual(owed);
    const part = buildRepay(ctx(s), { asset: CIRCLE_USDC, amount: 1000n * U, idle: 3n * U });
    expect(part.amount).toBe(3n * U);
    const r = s.reserves[1]!;
    const burnt = dTokensBurned(part.amount, r.dRate);
    expect(owed - debtValue(dTokens(10n * U - burnt), r.dRate)).toBeGreaterThanOrEqual(part.minEffect);
  });

  it("refuses without debt or cash", () => {
    expect(() => buildRepay(ctx(snapshot()), { asset: CIRCLE_USDC, amount: U, idle: U })).toThrow("NO_DEBT");
    expect(() => buildRepay(ctx(snapshot(owing)), { asset: CIRCLE_USDC, amount: U, idle: 0n })).toThrow("INSUFFICIENT_IDLE");
  });
});

describe("pool status and backstop", () => {
  const healthy = { tokens: U, blnd: 100_000n * U, usdc: 100_000n * U }; // exactly the minimum
  const short = { tokens: U, blnd: 100_000n * U, usdc: 99_999n * U + U - 1n };
  const zero = { tokens: 0n, blnd: 0n, usdc: 0n };
  const owing = { ...collateral, 1: { supply: bTokens(100n * U), debt: dTokens(10n * U) } };
  const states = [
    ["healthy", healthy, null], ["just under the minimum", short, "BACKSTOP_BELOW_MINIMUM"],
    ["zero", zero, "BACKSTOP_BELOW_MINIMUM"], ["unreadable", null, "BACKSTOP_UNAVAILABLE"],
  ] as const;
  const cases = [0, 1, 2, 3, 4, 5, 6].flatMap((status) => states.map(([name, backstop, refusal]) => ({ status, name, backstop, refusal })));

  it.each(cases)("status $status with a $name backstop", ({ status, backstop, refusal }) => {
    const s = { ...snapshot(owing), status, backstop };
    const expected = status > 1 ? "POOL_STATUS" : refusal;
    const opening = [
      () => buildSupply(ctx(s), { asset: CIRCLE_USDC, amount: U, idle: U }),
      () => buildSupply(ctx(s), { asset: CIRCLE_USDC, amount: U, idle: U, collateral: true }),
      () => buildBorrow(ctx(s), { asset: CIRCLE_USDC, amount: U, debtPolicy: policy }),
    ];
    for (const open of opening) {
      if (expected) expect(open).toThrow(expected);
      else expect(open).not.toThrow();
    }
    const ask = { expiresAt: T + 600n, amount: U };
    expect(buildWithdraw(ctx(s), { ...ask, asset: CIRCLE_USDC }).status).toBe("READY");
    expect(buildWithdraw(ctx(s), { ...ask, asset: XLM, collateral: true, debtPolicy: policy }).status).toBe("READY");
    expect(buildRepay(ctx(s), { asset: CIRCLE_USDC, amount: U, idle: U }).action).toBe("REPAY");
  });
});

describe("probe", () => {
  it("disables the adapter when identity cannot be confirmed", async () => {
    // A fixture RPC that finds no contracts and fails every simulation.
    const server = {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
      getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }),
      simulateTransaction: async () => ({ error: "fixture", latestLedger: 1 }),
    } as unknown as RpcPort;
    const status = await probeBlend(createChainClient({ rpcUrl: "https://fixture.invalid", server }));
    expect(status.status).toBe("DISABLED");
    expect(status.reasons).toContain("pool: CONTRACT_NOT_FOUND");
    expect(status.reasons).toContain("pool.admin: READ_FAILED");
  });
});

describe("exposure report", () => {
  const enabled = { pluginId: "blend", status: "ENABLED" as const, reasons: [], ledger: 100 };

  it("names the pool's protocol, oracle, admin, code and every reserve issuer once", () => {
    const report = exposureReport(enabled);
    expect(report).toMatchObject({ node: BLEND_POOL.address, kind: "POOL", underlying: [] });
    expect(report.dependencies).toContainEqual({ kind: "ORACLE", id: BLEND_ORACLE.address });
    const issuers = report.dependencies.filter((d) => d.kind === "ASSET_ISSUER").map((d) => d.id);
    // XLM has no issuer and CETES and TESOURO share one.
    expect(issuers).toHaveLength(2);
  });

  it("reports unknown composition unless the probe found the pinned pool", () => {
    expect(exposureReport({ ...enabled, status: "DISABLED" }).underlying).toBeNull();
    expect(exposureReport({ ...enabled, pluginId: "other" }).underlying).toBeNull();
  });
});
