/**
 * The "leave it as it is" option says how much in all could be lost or stuck: what is lent now plus what the
 * agent's signed rules still let it lend. The property test in the optimizer checks that figure against the
 * rules planner while the ledger only moves by the planner's own moves. These two cases move the ledger the way
 * an ordinary week does (a queued withdrawal is called back, interest is paid into the pool) and then run the same
 * planner. A call-back frees money the group holds already, so it must be counted beforehand. Interest is new money:
 * it is lent by the same share, and the card says that its figures are of what the group holds now.
 */
import { describe, expect, it } from "vitest";
import { testMoney } from "../../../packages/intelligence/src/index.ts";
import { coinOptions, type CoinRules, type OptionInput } from "../../../packages/optimizer/src/index.ts";
import { rulesPlanner, type PlannerInput } from "../../../packages/asset-agent/src/planner.ts";

const UNIT = 10_000_000n;
const DAY = 86_400n;
const NOW = 1_800_000_000n;
const WAD = 10n ** 18n;
const POOL = "ours";
const HUGE = 1_000_000n * UNIT;

const open = (more: Partial<CoinRules> = {}): CoinRules => ({
  cashKeptBps: 1_000n, poolShareBps: 10_000n, otherPoolsShareBps: 0n,
  perPeriodAtoms: HUGE, atOnceAtoms: HUGE, inTotalAtoms: HUGE,
  agentEndsAt: NOW + 30n * DAY, rulesEndAt: NOW + 90n * DAY, paused: false, agentStopped: false, ...more,
});

const input = (g: { free: bigint; lent: bigint; locked: bigint; shares: bigint }, rules: CoinRules): OptionInput => ({
  now: NOW, coin: "USDC",
  holdings: {
    free: testMoney("USDC", g.free), earmarked: testMoney("USDC", 0n),
    positions: g.lent === 0n ? [] : [{ pool: POOL, value: testMoney("USDC", g.lent) }],
    totalShares: g.shares, lockedShares: g.locked, readAt: NOW,
  },
  pool: { address: POOL, takesDeposits: true, supplyAprWad: WAD / 10n, freeAtoms: 1_000_000n * UNIT, readAt: NOW },
  rules, periodSecs: DAY, days: 30n, askedCashBps: null, moveFeeAtoms: 0n,
});

/** The rules planner, run in fresh periods until it holds; what is lent in total at the end and at its highest. */
async function lentAfterPlanner(free0: bigint, lent0: bigint, lockedShares: bigint, rules: CoinRules) {
  let free = free0;
  let pool = lent0;
  let most = lent0;
  for (let run = 0; run < 40; run++) {
    const held = free + pool;
    const view: PlannerInput = {
      totalShares: 1_000n * UNIT, lockedShares,
      assets: [{
        asset: "USDC", free, earmarked: 0n, held,
        minLiquidBps: Number(rules.cashKeptBps), maxAction: rules.atOnceAtoms,
        budgetLeft: rules.inTotalAtoms, periodLeft: rules.perPeriodAtoms,
        pools: [{ pool: POOL, value: pool, liquidity: pool, maxExposureBps: Number(rules.poolShareBps!) }],
      }],
    };
    const intent = await rulesPlanner.propose(view) as { action: "HOLD" | "SUPPLY" | "WITHDRAW"; pool?: string; amount?: string };
    if (intent.action === "HOLD") break;
    const moved = BigInt(intent.amount!);
    if (intent.action === "SUPPLY") {
      free -= moved;
      pool += moved;
    } else {
      free += moved;
      pool -= moved;
    }
    if (pool > most) most = pool;
  }
  return { lent: pool, most };
}

describe("the worst figure on what the group has now, against the rules planner later", () => {
  it("holds once a queued withdrawal is called back", async () => {
    const rules = open();
    // 1,000 held: 700 cash, 300 lent in the reviewed pool. Half the shares are queued to leave.
    const before = input({ free: 700n * UNIT, lent: 300n * UNIT, locked: 500n * UNIT, shares: 1_000n * UNIT }, rules);
    const worst = coinOptions(before).options[0].worstAtoms!;
    // The queue keeps 500 in cash only until it is called back, so only the 10% cash rule limits the figure.
    expect(worst).toBe(900n * UNIT);

    // The queued member calls the withdrawal back; the rules, cash and lending are untouched.
    const after = { ...before, holdings: { ...before.holdings!, lockedShares: 0n } };
    expect(coinOptions(after).options[0].worstAtoms).toBe(900n * UNIT);
    const { most } = await lentAfterPlanner(700n * UNIT, 300n * UNIT, 0n, rules);
    expect(worst >= most, `the card said ${worst}; the planner lends up to ${most} under the same rules`).toBe(true);
  });

  it("grows with interest by the same share and by no more", async () => {
    const rules = open({ poolShareBps: 5_000n });
    // 1,000 held: 900 cash, 100 lent; the rules lend at most half of the holding into the pool.
    const before = input({ free: 900n * UNIT, lent: 100n * UNIT, locked: 0n, shares: 1_000n * UNIT }, rules);
    const worst = coinOptions(before).options[0].worstAtoms!;
    // Room is 400 more of the 1,000: 500 in all is the most the card names.
    expect(worst).toBe(500n * UNIT);

    // The pool pays 100 in interest. No rule moved and no member did anything; the holding is now worth 1,100.
    const after = {
      ...before,
      holdings: { ...before.holdings!, positions: [{ pool: POOL, value: testMoney("USDC", 200n * UNIT) }] },
    };
    expect(coinOptions(after).options[0].worstAtoms).toBe(550n * UNIT);
    const { most } = await lentAfterPlanner(900n * UNIT, 200n * UNIT, 0n, rules);
    expect(most <= 550n * UNIT, `a new card says 550; the planner lends up to ${most} after interest`).toBe(true);
  });
});
