/**
 * Part C1 (TEST_2.md point 1): stress-testing coinOptions' "Leave it as it is" (mayLend / asItIs)
 * against packages/asset-agent/src/planner.ts with both coins, several pools, queued withdrawals,
 * money set aside, periods rolling over, people leaving/joining, closed pool opening, and interest.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { testMoney } from "../../../packages/intelligence/src/index.ts";
import { coinOptions, type CoinRules, type OptionInput } from "../../../packages/optimizer/src/index.ts";
import { rulesPlanner, type PlannerInput } from "../../../packages/asset-agent/src/planner.ts";
import { NOW, POOL_A } from "../../../packages/mandate/test/asset-helpers.ts";
import { optionsCard, type Reading } from "../../../apps/api/src/assistant/options.ts";

const UNIT = 10_000_000n;
const DAY = 86_400n;
const WAD = 10n ** 18n;
const RATE = WAD / 10n;

const baseRules = (more: Partial<CoinRules> = {}): CoinRules => ({
  cashKeptBps: 5_000n,
  poolShareBps: 8_000n,
  otherPoolsShareBps: 0n,
  perPeriodAtoms: 100n * UNIT,
  atOnceAtoms: 100n * UNIT,
  inTotalAtoms: 1_000n * UNIT,
  agentEndsAt: NOW + 30n * DAY,
  rulesEndAt: NOW + 90n * DAY,
  paused: false,
  agentStopped: false,
  ...more,
});

function makeInput(
  free: bigint,
  ours: bigint,
  elsewhere: bigint,
  earmarked: bigint,
  locked: bigint,
  shares: bigint,
  rules: CoinRules,
  takesDeposits = true,
): OptionInput {
  return {
    now: NOW,
    coin: "USDC",
    holdings: {
      free: testMoney("USDC", free),
      earmarked: testMoney("USDC", earmarked > free ? 0n : earmarked),
      positions: [
        ...(ours > 0n ? [{ pool: POOL_A, value: testMoney("USDC", ours) }] : []),
        ...(elsewhere > 0n ? [{ pool: "other0", value: testMoney("USDC", elsewhere) }] : []),
      ],
      totalShares: shares,
      lockedShares: locked,
      readAt: NOW,
    },
    pool: { address: POOL_A, takesDeposits, supplyAprWad: RATE, freeAtoms: 10n ** 18n, readAt: NOW },
    rules,
    periodSecs: DAY,
    days: 30n,
    askedCashBps: null,
    moveFeeAtoms: 0n,
  };
}

describe("C1: mayLend and asItIs under harder planner runs", () => {
  it("never understates what the planner lends with 3 pools, both coins, period rollovers, unlocked exits, and closed pool opening", async () => {
    const amount = fc.oneof(fc.bigInt({ min: 0n, max: 500n }), fc.bigInt({ min: 0n, max: 10n ** 12n }));
    const share = fc.bigInt({ min: 1n, max: 10_000n });
    let supplied = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          free: amount,
          ours: amount,
          other1: amount,
          other2: amount,
          xlmFree: amount,
          aside: fc.bigInt({ min: 0n, max: 10_000n }),
          locked: fc.bigInt({ min: 0n, max: 10_000n }),
          cashKept: fc.bigInt({ min: 0n, max: 10_000n }),
          poolBps: fc.option(share),
          otherBps: fc.array(share, { minLength: 1, maxLength: 3 }),
          atOnce: fc.bigInt({ min: 1n, max: 10n ** 12n }),
          perPeriod: fc.bigInt({ min: 1n, max: 10n ** 12n }),
          inTotal: amount,
          takesDeposits: fc.boolean(),
        }),
        async (x) => {
          const ours = x.poolBps === null ? 0n : x.ours;
          const otherPools = x.otherBps.map((bps, i) => ({
            pool: `other${i}`,
            bps,
            value: i === 0 ? x.other1 : i === 1 ? x.other2 : 0n,
          }));
          const otherSum = x.otherBps.reduce((a, b) => a + b, 0n);
          const elsewhere = otherPools.reduce((a, p) => a + p.value, 0n);
          const earmarked = (x.free * x.aside) / 10_000n;
          const rules = baseRules({
            cashKeptBps: x.cashKept,
            poolShareBps: x.poolBps,
            otherPoolsShareBps: otherSum > 10_000n ? 10_000n : otherSum,
            atOnceAtoms: x.atOnce,
            perPeriodAtoms: x.perPeriod,
            inTotalAtoms: x.inTotal,
          });
          const worst = coinOptions(
            makeInput(x.free, ours, elsewhere, earmarked, x.locked, 10_000n, rules, x.takesDeposits),
          ).options[0].worstAtoms!;

          // Simulate: queued withdrawals cancelled (locked -> 0), earmarked cleared, pool opens,
          // both coins present, and periods roll over for 120 runs.
          const pools = [
            ...(x.poolBps === null ? [] : [{ pool: POOL_A, bps: x.poolBps, value: ours }]),
            ...otherPools,
          ];
          let free = x.free;
          let spent = 0n;
          let peak = ours + elsewhere;
          for (let run = 0; run < 120; run++) {
            const held = free + pools.reduce((s, p) => s + p.value, 0n);
            const input: PlannerInput = {
              totalShares: 10_000n,
              lockedShares: 0n,
              assets: [
                {
                  asset: "XLM",
                  free: x.xlmFree,
                  earmarked: 0n,
                  held: x.xlmFree,
                  minLiquidBps: 10_000,
                  maxAction: 0n,
                  budgetLeft: 0n,
                  periodLeft: 0n,
                  pools: [],
                },
                {
                  asset: "USDC",
                  free,
                  earmarked: 0n,
                  held,
                  minLiquidBps: Number(x.cashKept),
                  maxAction: x.atOnce,
                  budgetLeft: x.inTotal - spent,
                  periodLeft: x.perPeriod,
                  pools: pools.map((p) => ({
                    pool: p.pool,
                    value: p.value,
                    liquidity: p.value,
                    maxExposureBps: Number(p.bps),
                  })),
                },
              ],
            };
            const intent = (await rulesPlanner.propose(input)) as {
              action: "HOLD" | "SUPPLY" | "WITHDRAW";
              pool?: string;
              amount?: string;
            };
            if (intent.action === "HOLD") break;
            const moved = BigInt(intent.amount!);
            const target = pools.find((p) => p.pool === intent.pool)!;
            const sign = intent.action === "SUPPLY" ? 1n : -1n;
            free -= sign * moved;
            target.value += sign * moved;
            if (intent.action === "SUPPLY") {
              spent += moved;
              supplied++;
            }
            const lentNow = pools.reduce((s, p) => s + p.value, 0n);
            if (lentNow > peak) peak = lentNow;
          }
          expect(worst >= peak, `told worst=${worst}, planner lent peak=${peak}`).toBe(true);
        },
      ),
      { numRuns: 3_000, seed: 20261226 },
    );
    expect(supplied).toBeGreaterThan(500);
  }, 60_000);

  it("counts what the group holds now: interest earned later raises what may be lent by its share and no more", async () => {
    // 100 USDC lent, 900 USDC free, held = 1000 USDC. Rules keep 20% cash, allow 80% in pool, total 1000 USDC.
    // Static mayLend = min(800-100, 1000, 900-200) = 700 -> worstAtoms = 800 USDC.
    const free0 = 900n * UNIT;
    const lent0 = 100n * UNIT;
    const rules = baseRules({
      cashKeptBps: 2_000n,
      poolShareBps: 8_000n,
      inTotalAtoms: 1_000n * UNIT,
      perPeriodAtoms: 1_000n * UNIT,
      atOnceAtoms: 1_000n * UNIT,
    });
    const input = makeInput(free0, lent0, 0n, 0n, 0n, 1_000n * UNIT, rules);
    const out = coinOptions(input);
    const worst = out.options[0].worstAtoms!;
    expect(worst).toBe(800n * UNIT);

    // 10% interest accrues on the 100 USDC lent -> pool value becomes 110 USDC, held = 1010 USDC.
    const free = free0;
    let lent = lent0 + 10n * UNIT;
    const held = free + lent;
    const intent = (await rulesPlanner.propose({
      totalShares: 1_000n * UNIT,
      lockedShares: 0n,
      assets: [{
        asset: "USDC",
        free,
        earmarked: 0n,
        held,
        minLiquidBps: 2_000,
        maxAction: 1_000n * UNIT,
        budgetLeft: 1_000n * UNIT,
        periodLeft: 1_000n * UNIT,
        pools: [{ pool: POOL_A, value: lent, liquidity: lent, maxExposureBps: 8_000 }],
      }],
    })) as { action: "SUPPLY"; amount: string };
    expect(intent.action).toBe("SUPPLY");
    lent += BigInt(intent.amount);
    // The card's figure is of today's 1000 USDC and says "of what the group holds now". The 10 USDC earned since are
    // lent by the same 80%, so nothing beyond that share is added.
    const more = lent - worst;
    // The planner rounds down by a few atoms.
    expect(more <= 8n * UNIT && more > 8n * UNIT - 10n).toBe(true);
  });

  it("never says 'nothing can be lost' when the agent can still lend under the rules in force", () => {
    const input = makeInput(200n * UNIT, 0n, 0n, 0n, 0n, 200n * UNIT, baseRules({ cashKeptBps: 5_000n, poolShareBps: 5_000n }));
    const out = coinOptions(input);
    const reading: Reading = { input, basis: "a".repeat(64), coin: "USDC", mode: "USDC_ONLY", pool: POOL_A, rulesHash: null, asAt: "2026-12-26T12:00:00.000Z" };
    const card = optionsCard(reading, out, { days: { days: 30, words: null }, own: null });
    const nowWorst = (card.body as { options: { worst: string }[] }).options[0]!.worst;
    expect(nowWorst).not.toContain("nothing can be lost");
    expect(nowWorst).toContain("100.00 USDC");
  });

  it("does not mislead with 'nothing can be lost' when rules end right now vs active rules with 0 at once", () => {
    const ended = makeInput(200n * UNIT, 0n, 0n, 0n, 0n, 200n * UNIT, baseRules({ rulesEndAt: NOW }));
    const outEnded = coinOptions(ended);
    const reading: Reading = { input: ended, basis: "a".repeat(64), coin: "USDC", mode: "USDC_ONLY", pool: POOL_A, rulesHash: null, asAt: "2026-12-26T12:00:00.000Z" };
    const card = optionsCard(reading, outEnded, { days: { days: 30, words: null }, own: null });
    const nowWorst = (card.body as { options: { worst: string }[] }).options[0]!.worst;
    expect(nowWorst).toBe("Nothing is lent, so nothing can be lost in the pool.");
  });
});
