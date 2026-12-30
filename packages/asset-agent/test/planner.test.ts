/** LOCAL_UNIT. How the rules planner spreads money over two pools, and gets out of one that failed its review. */
import { describe, expect, it } from "vitest";
import { rulesPlanner, type PlannerAssetView, type PlannerPool } from "../src/planner.ts";

const A = `C${"A".repeat(55)}`;
const B = `C${"B".repeat(55)}`;
const UNIT = 10_000_000n;
const pool = (id: string, value: bigint, over: Partial<PlannerPool> = {}): PlannerPool => (
  { pool: id, value: value * UNIT, liquidity: 1000n * UNIT, maxExposureBps: 4500, ...over });
/** 100 held, of which `lent` is in the pools and the rest cash; a fifth must stay as cash. */
const view = (pools: PlannerPool[], over: Partial<PlannerAssetView> = {}): PlannerAssetView => ({
  asset: "USDC", free: 100n * UNIT - pools.reduce((sum, p) => sum + p.value, 0n), earmarked: 0n, held: 100n * UNIT, minLiquidBps: 2000,
  maxAction: 1000n * UNIT, budgetLeft: 1000n * UNIT, periodLeft: 1000n * UNIT, pools, ...over,
});
const decide = (pools: PlannerPool[], over?: Partial<PlannerAssetView>) =>
  rulesPlanner.propose({ totalShares: 100n, lockedShares: 0n, assets: [view(pools, over)] });
const supply = (id: string, amount: bigint) => ({ action: "SUPPLY", asset: "USDC", pool: id, amount: String(amount) });
const withdraw = (id: string, amount: bigint) => ({ action: "WITHDRAW", asset: "USDC", pool: id, amount: String(amount) });
const HOLD = { action: "HOLD" };

describe("the rules planner over two pools", () => {
  it("lends half of what may be lent to each", async () => {
    expect(await decide([pool(A, 0n), pool(B, 0n)])).toEqual(supply(A, 40n * UNIT - 2n));
    expect(await decide([pool(A, 40n), pool(B, 0n)])).toEqual(supply(B, 40n * UNIT - 2n));
    expect(await decide([pool(A, 40n), pool(B, 40n)])).toEqual(HOLD);
  });

  it("moves what is over a limit, the other pool having room", async () => {
    expect(await decide([pool(A, 80n), pool(B, 0n)])).toEqual(withdraw(A, 35n * UNIT));
    expect(await decide([pool(A, 80n), pool(B, 0n, { verdict: "NO_NEW" })])).toEqual(HOLD);
  });

  it("waits between moves that only even the pools out, and ignores a tiny difference", async () => {
    // Nothing is moved out to even them, though cash that is spare may still go to the pool with nothing in it.
    expect(await decide([pool(A, 80n), pool(B, 0n)], { settled: false })).not.toMatchObject({ action: "WITHDRAW" });
    expect(await decide([pool(A, 45n), pool(B, 30n)], { settled: false })).toEqual(HOLD);
    expect(await decide([pool(A, 40n), pool(B, 40n)], { held: 100n * UNIT + 1000n, free: 20n * UNIT + 1000n })).toEqual(HOLD);
  });

  it("leaves a pool that failed, whatever else there is to do, and as much as it can pay", async () => {
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE" })])).toEqual(withdraw(B, 40n * UNIT));
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE", liquidity: 7n * UNIT })], { settled: false })).toEqual(withdraw(B, 693n * UNIT / 100n));
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE", liquidity: 0n })])).toEqual(HOLD);
    // Scraps of a drained pool are left until it can pay more, rather than fetched one fee at a time.
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE", liquidity: 900n })])).toEqual(HOLD);
  });

  it("lends nothing more to a pool that failed, and only up to the limit of the one that passes", async () => {
    expect(await decide([pool(A, 0n), pool(B, 0n, { verdict: "NO_NEW" })])).toEqual(supply(A, 45n * UNIT - 2n));
    expect(await decide([pool(A, 45n), pool(B, 0n, { verdict: "LEAVE" })])).toEqual(HOLD);
  });

  it("refills cash from a pool that can pay, the failed one first", async () => {
    const short = { free: 0n, held: 80n * UNIT };
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE" })], short)).toEqual(withdraw(B, 16n * UNIT));
    expect(await decide([pool(A, 50n, { liquidity: 0n }), pool(B, 30n)], short)).toEqual(withdraw(B, 16n * UNIT));
  });

  it("lends and evens out nothing once the day's moves are used, and still brings money back", async () => {
    expect(await decide([pool(A, 0n), pool(B, 0n)], { maySupply: false })).toEqual(HOLD);
    expect(await decide([pool(A, 80n), pool(B, 0n)], { maySupply: false })).toEqual(HOLD);
    expect(await decide([pool(A, 40n), pool(B, 40n, { verdict: "LEAVE" })], { maySupply: false })).toEqual(withdraw(B, 40n * UNIT));
    expect(await decide([pool(A, 40n), pool(B, 40n)], { maySupply: false, free: 0n, held: 80n * UNIT })).toEqual(withdraw(A, 16n * UNIT));
  });

  it("does not fetch cash short by interest alone, and fetches any shortfall for people waiting to leave", async () => {
    const pools = [pool(A, 40n), pool(B, 40n)];
    expect(await decide(pools, { free: 20n * UNIT - 40n })).toEqual(HOLD);
    expect(await rulesPlanner.propose({ totalShares: 100n, lockedShares: 1n, assets: [view(pools)] })).toMatchObject({ action: "WITHDRAW" });
  });

  it("never lets a pool's own figure for itself draw more in than its limit", async () => {
    // A pool that claims to have grown is only ever over its limit: nothing is added to it.
    const answer = await decide([pool(A, 500n), pool(B, 40n)], { held: 560n * UNIT, free: 20n * UNIT });
    expect(answer).not.toMatchObject({ action: "SUPPLY", pool: A });
  });
});
