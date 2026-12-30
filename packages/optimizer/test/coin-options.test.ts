import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { realMoney, testMoney } from "@sync-stellar/intelligence";
import { evaluateAssetAction, type AssetActionPlan, type AssetVaultSnapshot } from "@sync-stellar/kernel";
import { rulesPlanner, type PlannerInput } from "../../asset-agent/src/planner.ts";
import {
  CHANGE_FIELDS, coinOptions, OPTION_REASONS, type CoinOption, type CoinRules, type OptionInput, type RuleChange,
} from "../src/index.ts";
import { diffAssetParams, encodeAssetParams, validateAssetParams, type AssetMandateParams, type DecodedAssetParams } from "../../mandate/src/index.ts";
import {
  AGENT, baseParams, bytes32, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, poolRule, USDC, VAULT, ZERO_TERMS,
} from "../../mandate/test/asset-helpers.ts";

const UNIT = 10_000_000n;
const DAY = 86_400n;
const WAD = 10n ** 18n;
const usdc = (n: bigint) => testMoney("USDC", n * UNIT);

/** 10 percent a year, so that the figures are easy to check by hand. */
const RATE = WAD / 10n;
const rules = (more: Partial<CoinRules> = {}): CoinRules => ({
  cashKeptBps: 10_000n, poolShareBps: 1n, perPeriodAtoms: 0n, atOnceAtoms: 0n, inTotalAtoms: 0n,
  agentEndsAt: NOW + DAY, rulesEndAt: NOW + 90n * DAY, paused: false, agentStopped: false, otherPoolsShareBps: 0n, ...more,
});
interface Given { free?: bigint; earmarked?: bigint; lent?: bigint; elsewhere?: bigint; locked?: bigint; shares?: bigint }
const given = (g: Given = {}, more: Partial<OptionInput> = {}): OptionInput => ({
  now: NOW, coin: "USDC",
  holdings: {
    free: testMoney("USDC", g.free ?? 1_000n * UNIT), earmarked: testMoney("USDC", g.earmarked ?? 0n),
    positions: [
      ...(g.lent ? [{ pool: POOL_A, value: testMoney("USDC", g.lent) }] : []),
      ...(g.elsewhere ? [{ pool: POOL_B, value: testMoney("USDC", g.elsewhere) }] : []),
    ],
    totalShares: g.shares ?? 1_000n * UNIT, lockedShares: g.locked ?? 0n, readAt: NOW,
  },
  pool: { address: POOL_A, takesDeposits: true, supplyAprWad: RATE, freeAtoms: 1_000_000n * UNIT, readAt: NOW },
  rules: rules(), periodSecs: DAY, days: 30n, askedCashBps: null, moveFeeAtoms: 100_000n, ...more,
});
const make = (g: Given = {}, more: Partial<OptionInput> = {}) => coinOptions(given(g, more));
const ladder = (g: Given = {}, more: Partial<OptionInput> = {}) => make(g, more).options.map((o) => `${o.kind} ${o.cashBps}`);
const change = (o: CoinOption, field: RuleChange["field"]) => o.changes.find((c) => c.field === field);

describe("the ladder", () => {
  it("is as it is now, then most cash first, and the step the group already stands on falls away", () => {
    expect(ladder()).toEqual(["NOW 10000", "STEP 9000", "STEP 7000"]);
    expect(ladder({ free: 500n * UNIT, lent: 500n * UNIT })).toEqual(["NOW 5000", "STEP 10000", "STEP 9000", "STEP 7000"]);
  });
  it("drops a step within two points of now, on either side", () => {
    expect(ladder({ free: 920n * UNIT, lent: 80n * UNIT })).toEqual(["NOW 9200", "STEP 10000", "STEP 7000"]);
    expect(ladder({ free: 921n * UNIT, lent: 79n * UNIT })).toEqual(["NOW 9210", "STEP 10000", "STEP 9000", "STEP 7000"]);
    expect(ladder({ free: 680n * UNIT, lent: 320n * UNIT })).toEqual(["NOW 6800", "STEP 10000", "STEP 9000"]);
  });
  it("puts the asker's own figure last whatever it would earn, and never more than four", () => {
    expect(ladder({}, { askedCashBps: 500n })).toEqual(["NOW 10000", "STEP 9000", "STEP 7000", "ASKED 500"]);
    const half = { free: 500n * UNIT, lent: 500n * UNIT };
    // Four steps and theirs would be five: the middle one goes.
    expect(ladder(half, { askedCashBps: 0n })).toEqual(["NOW 5000", "STEP 10000", "STEP 7000", "ASKED 0"]);
    expect(ladder(half, { askedCashBps: 9_900n })).toEqual(["NOW 5000", "STEP 10000", "STEP 7000", "ASKED 9900"]);
    // Theirs equals a step: it stands once, last, and marked.
    expect(ladder({}, { askedCashBps: 7_000n })).toEqual(["NOW 10000", "STEP 9000", "ASKED 7000"]);
    const near = make({}, { askedCashBps: 9_900n });
    expect([near.askedIsNow, near.options.map((o) => o.kind)]).toEqual([true, ["NOW", "STEP", "STEP"]]);
    expect(make({}, { askedCashBps: 500n }).askedIsNow).toBe(false);
  });
});

describe("the figures of an option, worked by hand", () => {
  it("says what is kept, lent, added, lost and taken back", () => {
    const [now, ninety, seventy] = make().options;
    expect(now).toMatchObject({ cash: usdc(1_000n), lent: usdc(0n), addedAtoms: 0n, worstAtoms: 0n, takeBackAtoms: 1_000n * UNIT, changes: [] });
    // 100 goes in each day, so at 10 percent a year it is 100 for 30, 29 and 28 of 365 days, cut: 2.3835616.
    expect(seventy).toMatchObject({
      cash: usdc(700n), lent: usdc(300n), addedAtoms: 23_835_616n, addedIfRateZeroAtoms: 0n, worstAtoms: 300n * UNIT, takeBackAtoms: 1_000n * UNIT,
    });
    expect(ninety!.addedAtoms).toBe(8_219_178n);
  });
  it("counts no income on money the option's own rules would not yet have let the agent lend", () => {
    const income = (more: Partial<OptionInput>, g: Given = {}, cashBps = 7_000n) =>
      make(g, more).options.find((o) => o.kind !== "NOW" && o.cashBps === cashBps)!.addedAtoms;
    // A tenth in each week of a signed week-long period: 100 for 30, 23 and 16 days.
    expect(income({ periodSecs: 7n * DAY })).toBe(18_904_109n);
    // A period longer than the agent's thirty days lets one tenth in and no more.
    expect(income({ periodSecs: 40n * DAY })).toBe(8_219_178n);
    // Everything lent takes ten days.
    expect(income({ askedCashBps: 0n }, {}, 0n)).toBe(69_863_013n);
    // Past the agent's end nothing more goes in, however long is shown: five weekly tenths.
    expect(income({ askedCashBps: 0n, periodSecs: 7n * DAY, days: 365n }, {}, 0n)).toBe(480_821_917n);
    // The end of the rules in force says nothing of the new ones the option fills.
    expect(income({ rules: rules({ rulesEndAt: NOW + 2n * DAY }) })).toBe(23_835_616n);
    // What is lent already earns from the first day.
    expect(income({}, { free: 900n * UNIT, lent: 100n * UNIT })).toBe(24_383_561n);
  });
  it("keeps the queued exits and the money set aside in cash", () => {
    const queued = make({ locked: 100n * UNIT }).options.at(-1)!;
    expect([queued.cash, queued.lent]).toEqual([usdc(800n), usdc(200n)]);
    const aside = make({ earmarked: 800n * UNIT }).options.at(-1)!;
    expect([aside.cash, aside.lent, aside.takeBackAtoms]).toEqual([usdc(800n), usdc(200n), 200n * UNIT]);
  });
  it("counts no more back than the pool can pay, and what cannot come back stays at risk", () => {
    const stuck = make({ free: 200n * UNIT, lent: 800n * UNIT }, { pool: { address: POOL_A, takesDeposits: true, supplyAprWad: RATE, freeAtoms: 0n, readAt: NOW } });
    const [now, all] = stuck.options;
    expect(now).toMatchObject({ takeBackAtoms: 200n * UNIT, worstAtoms: 800n * UNIT });
    expect(all).toMatchObject({ cash: usdc(1_000n), lent: usdc(0n), takeBackAtoms: 200n * UNIT, worstAtoms: 800n * UNIT });
    const some = make({ free: 200n * UNIT, lent: 800n * UNIT }, { pool: { address: POOL_A, takesDeposits: true, supplyAprWad: RATE, freeAtoms: 100n * UNIT, readAt: NOW } }).options[1]!;
    expect(some).toMatchObject({ takeBackAtoms: 300n * UNIT, worstAtoms: 700n * UNIT });
  });
});

describe("what an option writes into the rules", () => {
  const written = (o: CoinOption) => Object.fromEntries(o.changes.map((c) => [c.field, c.to]));
  it("is the table and nothing else", () => {
    expect([...CHANGE_FIELDS]).toEqual(["CASH_KEPT_BPS", "POOL_SHARE_BPS", "PER_PERIOD_ATOMS", "AT_ONCE_ATOMS", "IN_TOTAL_ATOMS", "AGENT_ENDS_AT"]);
    const seventy = make().options.at(-1)!;
    expect(written(seventy)).toEqual({
      CASH_KEPT_BPS: 7_000n, POOL_SHARE_BPS: 3_000n, PER_PERIOD_ATOMS: 100n * UNIT, AT_ONCE_ATOMS: 100n * UNIT,
      IN_TOTAL_ATOMS: 300n * UNIT, AGENT_ENDS_AT: NOW + 30n * DAY,
    });
    expect(seventy.changes.map((c) => c.widens)).toEqual([true, true, true, true, true, true]);
  });
  it("says which changes narrow", () => {
    const loose = rules({ cashKeptBps: 0n, poolShareBps: 10_000n, perPeriodAtoms: 10_000n * UNIT, atOnceAtoms: 10_000n * UNIT, inTotalAtoms: 10_000n * UNIT, agentEndsAt: NOW + 80n * DAY });
    const seventy = make({}, { rules: loose }).options.at(-1)!;
    expect(seventy.changes.map((c) => c.widens)).toEqual([false, false, false, false, false, false]);
    expect(change(seventy, "AT_ONCE_ATOMS")).toEqual({ field: "AT_ONCE_ATOMS", from: 10_000n * UNIT, to: 100n * UNIT, widens: false });
  });
  it("leaves the pool in the rules while money is in it, so that it can come back", () => {
    const all = make({ free: 500n * UNIT, lent: 500n * UNIT }, { rules: rules({ poolShareBps: 5_000n }) }).options[1]!;
    expect(change(all, "POOL_SHARE_BPS")).toMatchObject({ to: 1n, widens: false });
    const none = make({ free: 1_000n * UNIT }, { rules: rules({ cashKeptBps: 0n, poolShareBps: 10_000n }), askedCashBps: null }).options.find((o) => o.cashBps === 10_000n && o.kind === "STEP");
    expect(none).toBeUndefined();
    const empty = make({ free: 500n * UNIT, lent: 500n * UNIT }, { rules: null }).options[1]!;
    expect(change(empty, "POOL_SHARE_BPS")).toMatchObject({ from: null, to: 1n });
  });
  it("gives the agent thirty days however soon the rules in force end: an option fills new rules, with their own end", () => {
    // Left unsaid here, the form would keep "as long as the rules", which for new rules is a year.
    const soon = make({}, { rules: rules({ rulesEndAt: NOW + 10n * DAY, agentEndsAt: NOW + 10n * DAY }) }).options.at(-1)!;
    expect(change(soon, "AGENT_ENDS_AT")).toMatchObject({ from: NOW + 10n * DAY, to: NOW + 30n * DAY, widens: true });
  });
  it("says the agent's end every time, also when the signed one falls on the same second", () => {
    const same = make({}, { rules: rules({ agentEndsAt: NOW + 30n * DAY }) }).options.at(-1)!;
    expect(change(same, "AGENT_ENDS_AT")).toEqual({ field: "AGENT_ENDS_AT", from: NOW + 30n * DAY, to: NOW + 30n * DAY, widens: false });
  });
  it("cannot name members, a payee, expenses, priced deposits, the period, the rules' end or written terms", () => {
    // @ts-expect-error there is no such field of a rule change
    const bad: RuleChange = { field: "MEMBERS", from: null, to: 1n, widens: true };
    expect(CHANGE_FIELDS as readonly string[]).not.toContain(bad.field);
  });
});

describe("when there is nothing to offer", () => {
  const pool = given().pool!;
  const cases: [string, Given, Partial<OptionInput>][] = [
    ["NOT_KNOWN", {}, { holdings: null }],
    ["NOT_KNOWN", {}, { pool: { ...pool, takesDeposits: null } }],
    ["NOT_KNOWN", {}, { pool: { ...pool, supplyAprWad: null } }],
    ["NOT_KNOWN", {}, { pool: { ...pool, freeAtoms: null } }],
    ["OLD_READING", {}, { pool: { ...pool, readAt: NOW - 61n } }],
    ["OLD_READING", {}, { now: NOW + 61n }],
    ["OLD_READING", {}, { pool: { ...pool, readAt: NOW + 60n } }],
    ["NO_REVIEWED_POOL", {}, { pool: null }],
    ["POOL_CLOSED", {}, { pool: { ...pool, takesDeposits: false } }],
    ["RATE_ZERO", {}, { pool: { ...pool, supplyAprWad: 0n } }],
    ["NOTHING_HELD", { free: 0n }, {}],
    ["NOTHING_HELD", { shares: 0n }, {}],
    ["MONEY_ELSEWHERE", { elsewhere: 5n * UNIT }, {}],
    ["PAUSED", {}, { rules: rules({ paused: true }) }],
    ["AGENT_STOPPED", {}, { rules: rules({ agentStopped: true }) }],
    ["RULES_ENDED", {}, { rules: rules({ rulesEndAt: NOW }) }],
    ["TOO_LITTLE", { free: 1_000_000n }, {}],
    ["TOO_LITTLE", { free: 40n }, { moveFeeAtoms: 0n }],
  ];
  it.each(cases)("%s leaves only as it is now, in plain words", (reason, g, more) => {
    const out = make(g, more);
    expect([out.reason, out.options.map((o) => o.kind)]).toEqual([reason, ["NOW"]]);
    expect(OPTION_REASONS[out.reason!]).toMatch(/^[A-Z][^.]+\.$/);
    expect(out.options[0].changes).toEqual([]);
  });
  it("says unknown and never zero", () => {
    expect(make({}, { holdings: null }).options[0]).toMatchObject({ cash: null, lent: null, addedAtoms: null, worstAtoms: null, takeBackAtoms: null, cashBps: null });
    // An old reading is not shown as now.
    expect(make({}, { now: NOW + 61n }).options[0]).toMatchObject({ cash: null, lent: null, takeBackAtoms: null });
    const lent = { free: 500n * UNIT, lent: 500n * UNIT };
    expect(make(lent, { pool: { ...pool, supplyAprWad: null } }).options[0]).toMatchObject({ addedAtoms: null, lent: usdc(500n) });
    expect(make(lent, { pool: { ...pool, freeAtoms: null } }).options[0]).toMatchObject({ takeBackAtoms: null });
    expect(make({ ...lent, elsewhere: 5n * UNIT }).options[0]).toMatchObject({ addedAtoms: null, worstAtoms: 505n * UNIT, takeBackAtoms: 1_000n * UNIT });
  });
});

describe("test money only", () => {
  it("refuses a real market price or amount, and a mood", () => {
    const holdings = given().holdings!;
    // @ts-expect-error real market money is not the group's holding
    expect(() => coinOptions(given({}, { holdings: { ...holdings, free: realMoney("USDC", 5n) } }))).toThrow(/OPTION_INPUT_INVALID/);
    // @ts-expect-error nor is a real market price a thing it takes
    expect(() => coinOptions({ ...given(), price: { net: "MAIN", price: 1n } })).toThrow(/OPTION_INPUT_INVALID/);
    // @ts-expect-error nor the mood
    expect(() => coinOptions({ ...given(), mood: { value: 15n } })).toThrow(/OPTION_INPUT_INVALID/);
    expect(() => coinOptions(given({}, { holdings: { ...holdings, free: testMoney("XLM", 5n) } }))).toThrow(/OPTION_INPUT_INVALID/);
  });
});

/** The agent acts by itself within the signed rules, so leaving everything alone can still lend more. */
describe("what the agent may still lend if the group leaves it as it is", () => {
  /** The rules keep 60 in 100 as cash and allow 80 in the pool; the group holds 200, none of it lent. */
  const open = (more: Partial<CoinRules> = {}) => rules({
    cashKeptBps: 6_000n, poolShareBps: 8_000n, perPeriodAtoms: 20n * UNIT, atOnceAtoms: 20n * UNIT, inTotalAtoms: 1_000n * UNIT,
    agentEndsAt: NOW + 30n * DAY, ...more,
  });
  const two = { free: 200n * UNIT };
  const now = (g: Given = two, more: Partial<OptionInput> = {}) => make(g, { rules: open(), ...more }).options[0];
  const may = (o: CoinOption) => [o.mayLendAtoms, o.worstAtoms];

  it("counts what is spare above the cash the rules keep, whatever one day allows", () => {
    expect(may(now())).toEqual([80n * UNIT, 80n * UNIT]);
    expect(may(now(two, { rules: open({ perPeriodAtoms: 1n, atOnceAtoms: 1n }) }))).toEqual([80n * UNIT, 80n * UNIT]);
  });
  it("counts what is lent already beside it, also in another pool", () => {
    expect(may(now({ free: 160n * UNIT, lent: 40n * UNIT }))).toEqual([40n * UNIT, 80n * UNIT]);
    expect(may(now({ free: 160n * UNIT, elsewhere: 40n * UNIT }))).toEqual([40n * UNIT, 80n * UNIT]);
  });
  it("counts no more than the pool's share or the agent's total, but does count what a called-back withdrawal would free", () => {
    expect(now(two, { rules: open({ poolShareBps: 1_000n }) }).mayLendAtoms).toBe(20n * UNIT);
    expect(now(two, { rules: open({ inTotalAtoms: 30n * UNIT }) }).mayLendAtoms).toBe(30n * UNIT);
    expect(now({ ...two, locked: 100n * UNIT }).mayLendAtoms).toBe(80n * UNIT);
    expect(now({ ...two, earmarked: 150n * UNIT }).mayLendAtoms).toBe(80n * UNIT);
    expect(now({ ...two, earmarked: 200n * UNIT }).mayLendAtoms).toBe(80n * UNIT);
    // Rounded as the agent rounds: cash kept up, the pool's share down.
    expect(now({ free: 101n }, { rules: open({ cashKeptBps: 6_000n, poolShareBps: 3_000n }) }).mayLendAtoms).toBe(30n);
  });
  it("counts another pool the signed rules name, reviewed or not", () => {
    const other = open({ poolShareBps: null, otherPoolsShareBps: 1_000n });
    expect(now(two, { rules: other }).mayLendAtoms).toBe(20n * UNIT);
    expect(now(two, { rules: other, pool: null }).mayLendAtoms).toBe(20n * UNIT);
  });
  it.each<[string, Partial<OptionInput>]>([
    ["no rules are signed", { rules: null }],
    ["the pool is not in the rules", { rules: open({ poolShareBps: null }) }],
    ["the agent is stopped", { rules: open({ agentStopped: true }) }],
    ["the agent's permission has ended", { rules: open({ agentEndsAt: NOW }) }],
    ["the rules have ended", { rules: open({ rulesEndAt: NOW }) }],
    ["the agent may move nothing at once", { rules: open({ atOnceAtoms: 0n }) }],
    ["the agent may move nothing in a day", { rules: open({ perPeriodAtoms: 0n }) }],
  ])("is nothing only when it is certain: %s", (_name, more) => {
    expect(may(now(two, more))).toEqual([0n, 0n]);
    expect(may(now({ free: 160n * UNIT, lent: 40n * UNIT }, more))).toEqual([0n, 40n * UNIT]);
  });
  it.each<[string, Partial<OptionInput>]>([
    ["the group is paused", { rules: open({ paused: true }) }],
    ["the pool takes no new money", { pool: { address: POOL_A, takesDeposits: false, supplyAprWad: RATE, freeAtoms: 0n, readAt: NOW } }],
    ["the pool cannot be read", { pool: { address: POOL_A, takesDeposits: null, supplyAprWad: null, freeAtoms: null, readAt: NOW } }],
    ["the pool's reading is old", { pool: { address: POOL_A, takesDeposits: true, supplyAprWad: RATE, freeAtoms: UNIT, readAt: NOW - 600n } }],
  ])("still counts it when it can be undone: %s", (_name, more) => {
    expect(may(now(two, more))).toEqual([80n * UNIT, 80n * UNIT]);
  });
  it("is not known, never nothing, when the rules or the money cannot be read", () => {
    const unread = make({ free: 160n * UNIT, lent: 40n * UNIT }, { rules: "NOT_READ" });
    expect(may(unread.options[0])).toEqual([null, null]);
    expect([unread.options[0].lent, unread.reason]).toEqual([usdc(40n), "NOT_KNOWN"]);
    expect(may(now(two, { holdings: null }))).toEqual([null, null]);
  });
  it("offers to keep all of it in cash where the agent may still lend, also to the one who asks for what is held now", () => {
    expect(ladder(two, { rules: open() })).toEqual(["NOW 10000", "STEP 10000", "STEP 9000", "STEP 7000"]);
    const asked = make(two, { rules: open(), askedCashBps: 10_000n });
    expect([asked.askedIsNow, asked.options.map((o) => `${o.kind} ${o.cashBps}`)]).toEqual([false, ["NOW 10000", "STEP 9000", "STEP 7000", "ASKED 10000"]]);
    expect(asked.options.at(-1)!.worstAtoms).toBe(0n);
    // Where no more than a fiftieth may be lent, the group stands where it stands.
    expect(ladder(two, { rules: open({ inTotalAtoms: 4n * UNIT }) })).toEqual(["NOW 10000", "STEP 9000", "STEP 7000"]);
  });

  it("is never less than the agent's own planner lends, over any number of runs under the same rules", async () => {
    const amount = fc.oneof(fc.bigInt({ min: 0n, max: 100n }), fc.bigInt({ min: 0n, max: 10n ** 12n }));
    const share = fc.oneof(fc.constantFrom(1n, 5_000n, 10_000n), fc.bigInt({ min: 1n, max: 10_000n }));
    let lent = 0;
    await fc.assert(fc.asyncProperty(fc.record({
      free: amount, ours: amount, elsewhere: fc.oneof(fc.constant(0n), amount), aside: fc.bigInt({ min: 0n, max: 10_000n }), locked: fc.bigInt({ min: 0n, max: 10_000n }),
      cashKept: fc.oneof(fc.constant(0n), share), pool: fc.option(share), others: fc.array(share, { maxLength: 2 }),
      atOnce: amount, perPeriod: amount, inTotal: amount, spent: amount,
    }), async (x) => {
      const ours = x.pool === null ? 0n : x.ours;
      const elsewhere = x.others.length > 0 ? x.elsewhere : 0n;
      const earmarked = (x.free * x.aside) / 10_000n;
      const otherShare = x.others.reduce((a, b) => a + b, 0n);
      const input = given({ free: x.free, lent: ours, elsewhere, earmarked, locked: x.locked, shares: 10_000n }, {
        rules: open({
          cashKeptBps: x.cashKept, poolShareBps: x.pool, otherPoolsShareBps: otherShare > 10_000n ? 10_000n : otherShare,
          atOnceAtoms: x.atOnce, perPeriodAtoms: x.perPeriod, inTotalAtoms: x.inTotal,
        }),
      });
      const worst = coinOptions(input).options[0].worstAtoms!;

      // The agent, run after run, each in a fresh period, on a ledger that moves what it asks for and no more.
      const rulesOf = [...(x.pool === null ? [] : [{ pool: "ours", bps: x.pool, value: ours }]), ...x.others.map((bps, i) => ({ pool: `other${i}`, bps, value: i === 0 ? elsewhere : 0n }))];
      let free = x.free;
      let spent = x.spent > x.inTotal ? x.inTotal : x.spent;
      let most = ours + elsewhere;
      for (let run = 0; run < 60; run++) {
        const held = free + rulesOf.reduce((sum, p) => sum + p.value, 0n);
        const view: PlannerInput = {
          totalShares: 10_000n, lockedShares: x.locked,
          assets: [{
            asset: "USDC", free, earmarked: earmarked > free ? 0n : earmarked, held, minLiquidBps: Number(x.cashKept), maxAction: x.atOnce,
            budgetLeft: x.inTotal - spent, periodLeft: x.perPeriod,
            pools: rulesOf.map((p) => ({ pool: p.pool, value: p.value, liquidity: p.value, maxExposureBps: Number(p.bps) })),
          }],
        };
        const intent = await rulesPlanner.propose(view) as { action: "HOLD" | "SUPPLY" | "WITHDRAW"; pool?: string; amount?: string };
        if (intent.action === "HOLD") break;
        const moved = BigInt(intent.amount!);
        const pool = rulesOf.find((p) => p.pool === intent.pool)!;
        const sign = intent.action === "SUPPLY" ? 1n : -1n;
        free -= sign * moved;
        pool.value += sign * moved;
        if (intent.action === "SUPPLY") { spent += moved; lent++; }
        const now = rulesOf.reduce((sum, p) => sum + p.value, 0n);
        most = now > most ? now : most;
      }
      expect(worst >= most, `told ${worst}, the agent reaches ${most}`).toBe(true);
    }), { numRuns: 4_000 });
    expect(lent).toBeGreaterThan(1_000);
  }, 60_000);
});

/** The same, again, in exact fractions and the plainest way. */
const floor = (n: bigint, d: bigint) => n / d;
const ceil = (n: bigint, d: bigint) => (n % d === 0n ? n / d : n / d + 1n);
const min = (...all: bigint[]) => all.reduce((a, b) => (b < a ? b : a));
const max = (...all: bigint[]) => all.reduce((a, b) => (b > a ? b : a));
/** What is lent already for all the days, and each later tenth from its own move, by the sum of the series. */
function atomSeconds(input: OptionInput, held: bigint, lentNow: bigint, lent: bigint) {
  const D = input.days * DAY;
  const P = input.periodSecs;
  const agent = 30n * DAY;
  const tenth = held / 10n;
  const more = lent > lentNow ? lent - lentNow : 0n;
  // Moves that happen both before the agent's end and inside the days shown.
  const moves = ceil(min(D, agent), P);
  const full = min(more / tenth, moves);
  const rest = more % tenth;
  return min(lent, lentNow) * D + tenth * (full * D - P * ((full * (full - 1n)) / 2n))
    + (more / tenth < moves && rest > 0n ? rest * (D - (more / tenth) * P) : 0n);
}
function reference(input: OptionInput) {
  const h = input.holdings!;
  const p = input.pool!;
  const free = h.free.atoms;
  const now = h.positions.reduce((sum, x) => sum + x.value.atoms, 0n);
  const held = free + now;
  const r = input.rules === "NOT_READ" ? null : input.rules;
  const may = r === null || r.poolShareBps === null || r.agentEndsAt <= input.now || r.atOnceAtoms === 0n || r.perPeriodAtoms === 0n ? 0n
    : max(0n, min(
      floor(held * r.poolShareBps, 10_000n) - now, r.inTotalAtoms, free - ceil(held * r.cashKeptBps, 10_000n),
    ));
  const near = (c: bigint) => may * 10_000n <= 200n * held && (free * 10_000n - c * held) ** 2n <= (200n * held) ** 2n;
  let list = [10_000n, 9_000n, 7_000n].filter((c) => !near(c)).map((c) => ["STEP", c] as const);
  const asked = input.askedCashBps;
  if (asked !== null && !near(asked)) {
    list = list.filter(([, c]) => c !== asked);
    if (list.length === 3) list = list.filter(([, c]) => c !== 9_000n);
  }
  const all = [...list, ...(asked !== null && !near(asked) ? [["ASKED", asked] as const] : [])];
  return all.map(([kind, c]) => {
    // The smallest cash that is at least the share, the queued exits and what is set aside, and no more than there is.
    const cash = min(held, max(ceil(held * c, 10_000n) + ceil(held * h.lockedShares, h.totalShares), h.earmarked.atoms));
    const lent = held - cash;
    const moved = lent < now ? min(now - lent, p.freeAtoms!) : 0n;
    const stays = lent < now ? now - moved : lent;
    const takeBack = lent >= now ? cash - h.earmarked.atoms + min(lent, p.freeAtoms!) : free - h.earmarked.atoms + moved + min(stays, p.freeAtoms! - moved);
    const share = 10_000n - c;
    const to: Record<string, bigint | null> = {
      CASH_KEPT_BPS: c,
      POOL_SHARE_BPS: share > 0n ? share : now > 0n ? 1n : null,
      PER_PERIOD_ATOMS: floor(held, 10n),
      AT_ONCE_ATOMS: floor(held, 10n),
      IN_TOTAL_ATOMS: lent,
      AGENT_ENDS_AT: input.now + 30n * DAY,
    };
    const from: Record<string, bigint | null> = {
      CASH_KEPT_BPS: r?.cashKeptBps ?? null, POOL_SHARE_BPS: r?.poolShareBps ?? null, PER_PERIOD_ATOMS: r?.perPeriodAtoms ?? null,
      AT_ONCE_ATOMS: r?.atOnceAtoms ?? null, IN_TOTAL_ATOMS: r?.inTotalAtoms ?? null, AGENT_ENDS_AT: r?.agentEndsAt ?? null,
    };
    return {
      kind, cashBps: c, cash, lent, stays, takeBack,
      added: floor(atomSeconds(input, held, now, lent) * p.supplyAprWad!, WAD * 31_536_000n),
      changes: Object.keys(to).filter((f) => to[f] !== from[f] || f === "AGENT_ENDS_AT").map((f) => [f, from[f], to[f]]),
    };
  });
}

const atoms = (most = 10n ** 18n) => fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: most }));
const bps = fc.oneof(fc.constantFrom(0n, 7_000n, 9_000n, 10_000n), fc.bigInt({ min: 0n, max: 10_000n }));
const anyRules = fc.option(fc.record({
  cashKeptBps: bps, poolShareBps: fc.option(fc.bigInt({ min: 1n, max: 10_000n })), perPeriodAtoms: atoms(), atOnceAtoms: atoms(), inTotalAtoms: atoms(),
  agentEndsAt: fc.bigInt({ min: 0n, max: NOW + 400n * DAY }), rulesEndAt: fc.bigInt({ min: NOW + 1n, max: NOW + 400n * DAY }),
  paused: fc.constant(false), agentStopped: fc.constant(false), otherPoolsShareBps: fc.constant(0n),
}));
const anyInput = fc.record({
  free: fc.bigInt({ min: 1_000_000n, max: 10n ** 18n }), lent: atoms(), aside: fc.bigInt({ min: 0n, max: 10_000n }), locked: fc.bigInt({ min: 0n, max: 10_000n }),
  rate: fc.bigInt({ min: 1n, max: 10n * WAD }), poolFree: atoms(2n * 10n ** 18n), days: fc.bigInt({ min: 1n, max: 3_650n }),
  period: fc.oneof(fc.constant(DAY), fc.bigInt({ min: DAY, max: 45n * DAY })),
  asked: fc.option(bps), rules: anyRules,
}).map((x) => given(
  { free: x.free, lent: x.lent, earmarked: (x.free * x.aside) / 10_000n, locked: x.locked, shares: 10_000n },
  { pool: { address: POOL_A, takesDeposits: true, supplyAprWad: x.rate, freeAtoms: x.poolFree, readAt: NOW }, days: x.days, askedCashBps: x.asked, rules: x.rules, periodSecs: x.period },
));

describe("held against a second implementation", () => {
  it("agrees over thousands of made-up groups", () => {
    let compared = 0;
    fc.assert(fc.property(anyInput, (input) => {
      const out = coinOptions(input);
      if (out.reason !== null) return;
      compared++;
      const want = reference(input);
      expect(out.options.slice(1).map((o) => ({
        kind: o.kind, cashBps: o.cashBps, cash: o.cash!.atoms, lent: o.lent!.atoms, stays: o.worstAtoms, takeBack: o.takeBackAtoms, added: o.addedAtoms,
        changes: o.changes.map((c) => [c.field, c.from, c.to]),
      }))).toEqual(want);
    }), { numRuns: 5_000, seed: 20261226 });
    expect(compared).toBeGreaterThan(3_000);
  }, 60_000);
  it("never holds more than there is, shares add up, more cash never means more at risk and rounding never flatters", () => {
    fc.assert(fc.property(anyInput, (input) => {
      const out = coinOptions(input);
      const h = input.holdings!;
      const held = h.free.atoms + h.positions.reduce((sum, x) => sum + x.value.atoms, 0n);
      for (const o of out.options) {
        expect(o.cash!.atoms + o.lent!.atoms).toBe(held);
        expect(o.takeBackAtoms! <= held - h.earmarked.atoms).toBe(true);
        expect(o.takeBackAtoms! <= h.free.atoms - h.earmarked.atoms + input.pool!.freeAtoms!).toBe(true);
        expect(o.worstAtoms! >= o.lent!.atoms && o.worstAtoms! <= held).toBe(true);
        // Never more than if everything the option lends had been there from the first second.
        expect(o.addedAtoms! * WAD * 31_536_000n <= o.lent!.atoms * input.pool!.supplyAprWad! * input.days * DAY).toBe(true);
        expect(o.addedAtoms! >= 0n).toBe(true);
        if (o.kind !== "NOW") expect(o.cash!.atoms * 10_000n >= held * o.cashBps!).toBe(true);
      }
      const offered = out.options.slice(1).toSorted((a, b) => (a.cashBps! < b.cashBps! ? -1 : 1));
      for (let i = 1; i < offered.length; i++) {
        expect(offered[i]!.lent!.atoms <= offered[i - 1]!.lent!.atoms).toBe(true);
        expect(offered[i]!.worstAtoms! <= offered[i - 1]!.worstAtoms!).toBe(true);
      }
      expect(out.options.length).toBeLessThanOrEqual(4);
    }), { numRuns: 3_000 });
  });
});

/**
 * The rules' own check. The group's signed rules before, then with each option's changes, go through the mandate
 * package's validation and the kernel's check. Every limit of the option is probed one atom inside and one over,
 * in a state where that limit alone decides.
 */
describe("the rules' own check", () => {
  const H = 1_000n * UNIT;
  const T = H / 10n;
  const scale = 1_000_000_000_000n;
  const paramsOf = (r: CoinRules): AssetMandateParams => baseParams({
    assets: [{
      maxAction: r.atOnceAtoms, maxPeriodSpend: r.perPeriodAtoms, agentBudget: r.inTotalAtoms, minLiquidBps: Number(r.cashKeptBps),
      expenseMaxOp: 0n, expenseMaxPeriod: 0n,
    }, ZERO_TERMS],
    pools: r.poolShareBps === null ? [] : [poolRule(POOL_A, 0, { maxExposureBps: Number(r.poolShareBps) })],
    agentExpiresAt: r.agentEndsAt, expiresAt: r.rulesEndAt,
  });
  const APPLY: Record<RuleChange["field"], keyof CoinRules> = {
    CASH_KEPT_BPS: "cashKeptBps", POOL_SHARE_BPS: "poolShareBps", PER_PERIOD_ATOMS: "perPeriodAtoms",
    AT_ONCE_ATOMS: "atOnceAtoms", IN_TOTAL_ATOMS: "inTotalAtoms", AGENT_ENDS_AT: "agentEndsAt",
  };
  const apply = (before: CoinRules, changes: readonly RuleChange[]): CoinRules =>
    changes.reduce((r, c) => ({ ...r, [APPLY[c.field]]: c.to }), before);

  interface State { free: bigint; lent: bigint; other?: bigint; used?: bigint; spent?: bigint }
  const snapshotOf = (s: State): AssetVaultSnapshot => ({
    networkId: bytes32(2), vault: VAULT, mode: "USDC_ONLY", free: [s.free, 0n], earmarked: [0n, 0n],
    positions: [
      { pool: POOL_A, asset: 0, wasmHash: poolRule(POOL_A, 0).wasmHash, bTokens: s.lent, rate: scale, liquidity: 10n ** 20n },
      { pool: POOL_B, asset: 0, wasmHash: bytes32(95), bTokens: s.other ?? 0n, rate: scale, liquidity: 10n ** 20n },
    ],
    totalShares: H, lockedShares: 0n, agentSpent: [s.spent ?? 0n, 0n],
    agentWindow: [{ start: NOW, used: s.used ?? 0n }, { start: 0n, used: 0n }], expenseWindow: [{ start: 0n, used: 0n }, { start: 0n, used: 0n }],
    holders: [MEMBERS[0]], approvedHolders: [MEMBERS[0]], usedNonces: [],
  });
  const allows = (params: AssetMandateParams, kind: "SUPPLY" | "WITHDRAW", amount: bigint, state: State, now = NOW): boolean => {
    const hash = encodeAssetParams(params).hash;
    const plan: AssetActionPlan = {
      schemaVersion: 1, action: kind, networkId: bytes32(2), vault: VAULT, mandateHash: hash, epoch: 1, agent: AGENT,
      asset: USDC, pool: POOL_A, amount, minEffect: kind === "WITHDRAW" ? amount : 0n, nonce: bytes32(77), deadline: now + 60n,
    };
    return evaluateAssetAction(plan, { params, hash, epoch: 1, paused: false, agentRevoked: false }, snapshotOf(state), now).verdict === "ALLOW";
  };

  /** What the option means, as probes: the answer each one must get. Derived from the option, never from the rules. */
  function probes(o: CoinOption, lentNow: bigint): [string, boolean, "SUPPLY" | "WITHDRAW", bigint, State, bigint?][] {
    const c = o.cashBps!;
    const L = o.lent!.atoms;
    const kept = (H * c + 9_999n) / 10_000n;
    const room = H - kept;
    const poolIn = c < 10_000n || lentNow > 0n;
    const out: [string, boolean, "SUPPLY" | "WITHDRAW", bigint, State, bigint?][] = [];
    const whole = { free: 0n, lent: H };
    const empty = { free: H, lent: 0n };
    // The first step of the move the option asks for.
    if (L > lentNow) out.push(["its own first supply", true, "SUPPLY", min(L - lentNow, T), { free: H - lentNow, lent: lentNow }]);
    if (L < lentNow) out.push(["its own first withdrawal", true, "WITHDRAW", min(lentNow - L, T), { free: H - lentNow, lent: lentNow }]);
    // At once, on a withdrawal, which no period or total counts.
    out.push(["a withdrawal of a tenth", poolIn, "WITHDRAW", T, whole]);
    out.push(["an atom over a tenth at once", false, "WITHDRAW", T + 1n, whole]);
    const s = min(T, room);
    if (s > 0n) {
      out.push(["the rest of the period", true, "SUPPLY", s, { ...empty, used: T - s }]);
      out.push(["an atom over in a period", false, "SUPPLY", s, { ...empty, used: T - s + 1n }]);
      // The pool's share, up to the last atom of it.
      out.push(["up to the pool's share", true, "SUPPLY", 1n, { free: H - room + 1n, lent: room - 1n }]);
      // The cash kept, with money in another pool, so that the share of this one is far from full.
      out.push(["down to the cash kept", true, "SUPPLY", 1n, { free: kept + 1n, lent: 0n, other: H - kept - 1n }]);
    }
    out.push(["an atom under the cash kept", false, "SUPPLY", 1n, { free: kept, lent: 0n, other: H - kept }]);
    const t = min(s, L);
    if (t > 0n) {
      out.push(["up to the total", true, "SUPPLY", t, { ...empty, spent: L - t }]);
      out.push(["an atom over the total", false, "SUPPLY", t, { ...empty, spent: L - t + 1n }]);
    }
    const end = change(o, "AGENT_ENDS_AT")?.to ?? NOW + 30n * DAY;
    out.push(["the agent's last second", poolIn, "WITHDRAW", 1n, whole, end - 1n]);
    out.push(["the agent's end", false, "WITHDRAW", 1n, whole, end]);
    return out;
  }
  const wrong = (params: AssetMandateParams, o: CoinOption, lentNow: bigint) =>
    probes(o, lentNow).filter(([, want, kind, amount, state, now]) => allows(params, kind, amount, state, now) !== want).map(([name]) => name);

  /** What no action of the agent's can show, and why: something else already refuses all it could. */
  const unseen = (o: CoinOption, c: RuleChange, before: CoinRules, lentNow: bigint): boolean => {
    const poolIn = o.cashBps! < 10_000n || lentNow > 0n;
    // A narrower pool share is the cash share over again: what is not cash is all that can be in the pool.
    if (c.field === "POOL_SHARE_BPS" && c.to !== null && before.poolShareBps !== null && c.to < before.poolShareBps) return true;
    // Everything in cash says "supply nothing" three times over: all of it cash, nothing in total, the smallest pool
    // share. No supply is ever allowed, so none of the supply limits can be seen on its own.
    if (o.cashBps === 10_000n && (c.field === "CASH_KEPT_BPS" || c.field === "PER_PERIOD_ATOMS" || c.field === "IN_TOTAL_ATOMS")) return true;
    // No pool in the rules: the agent can do nothing, however much or long it may.
    return !poolIn && (c.field === "AT_ONCE_ATOMS" || c.field === "AGENT_ENDS_AT");
  };

  const befores: Record<string, CoinRules> = {
    "tight rules": rules({ poolShareBps: 1n, agentEndsAt: NOW + DAY }),
    "loose rules": rules({
      cashKeptBps: 0n, poolShareBps: 10_000n, perPeriodAtoms: 100n * H, atOnceAtoms: 100n * H, inTotalAtoms: 100n * H, agentEndsAt: NOW + 80n * DAY,
    }),
    "middling rules": rules({ cashKeptBps: 8_000n, poolShareBps: 2_000n, perPeriodAtoms: T / 2n, atOnceAtoms: T / 2n, inTotalAtoms: H / 20n }),
  };

  for (const [name, before] of Object.entries(befores)) {
    for (const lentNow of [0n, 300n * UNIT, 800n * UNIT]) {
      it(`says yes to every option with all its changes, and no with any one left out: ${name}, ${lentNow / UNIT} lent`, () => {
        const offered = [500n, 0n].flatMap((asked) =>
          make({ free: H - lentNow, lent: lentNow }, { rules: before, askedCashBps: asked }).options.slice(1));
        expect(offered.length).toBeGreaterThan(3);
        for (const o of offered) {
          const after = paramsOf(apply(before, o.changes));
          expect(() => validateAssetParams(after)).not.toThrow();
          expect([o.cashBps, wrong(after, o, lentNow)]).toEqual([o.cashBps, []]);
          for (const left of o.changes) {
            const partial = apply(before, o.changes.filter((c) => c !== left));
            // A pool share of 0 cannot be written, so leaving out its removal leaves the old rule standing.
            const caught = wrong(paramsOf(partial), o, lentNow).length > 0;
            expect([o.cashBps, left.field, caught]).toEqual([o.cashBps, left.field, !unseen(o, left, before, lentNow)]);
          }
          // Two that say the same thing are caught when both are left out.
          const without = (...fields: RuleChange["field"][]) =>
            wrong(paramsOf(apply(before, o.changes.filter((c) => !fields.includes(c.field)))), o, lentNow);
          const share = change(o, "POOL_SHARE_BPS");
          const cash = change(o, "CASH_KEPT_BPS");
          if (o.cashBps! < 10_000n && share && cash && unseen(o, share, before, lentNow)) {
            expect(without("POOL_SHARE_BPS", "CASH_KEPT_BPS")).not.toEqual([]);
          }
          if (o.cashBps === 10_000n && cash && change(o, "IN_TOTAL_ATOMS") && lentNow > 0n) {
            expect(without("CASH_KEPT_BPS", "IN_TOTAL_ATOMS")).not.toEqual([]);
          }
        }
      });
    }
  }
  it("lets the agent walk from today to every option, with exits queued and money set aside, and no further", () => {
    const made = fc.record({
      free: fc.bigInt({ min: 100n * UNIT, max: 10n ** 15n }), lent: fc.bigInt({ min: 0n, max: 10n ** 15n }),
      locked: fc.bigInt({ min: 0n, max: 10_000n }), aside: fc.bigInt({ min: 0n, max: 10_000n }), asked: bps,
    });
    let walked = 0;
    fc.assert(fc.property(made, ({ free, lent, locked, aside, asked }) => {
      const before = befores["tight rules"]!;
      const set = (((free * aside) / 10_000n) * locked) / 10_000n;
      const out = make({ free, lent, locked, shares: 10_000n, earmarked: set }, { rules: before, askedCashBps: asked });
      for (const o of out.options.slice(1)) {
        const target = o.lent!.atoms;
        const tenth = (free + lent) / 10n;
        const params = paramsOf(apply(before, o.changes));
        const hash = encodeAssetParams(params).hash;
        const state = { free, lent, spent: 0n };
        const move = (kind: "SUPPLY" | "WITHDRAW", amount: bigint, at: bigint) => evaluateAssetAction({
          schemaVersion: 1, action: kind, networkId: bytes32(2), vault: VAULT, mandateHash: hash, epoch: 1, agent: AGENT,
          asset: USDC, pool: POOL_A, amount, minEffect: kind === "SUPPLY" ? 0n : amount, nonce: bytes32(77), deadline: NOW + 40n * DAY,
        }, { params, hash, epoch: 1, paused: false, agentRevoked: false }, {
          ...snapshotOf(state), earmarked: [set, 0n], totalShares: 10_000n, lockedShares: locked,
        } satisfies AssetVaultSnapshot, at);
        // One move a day, each at most a tenth, inside the agent's thirty days.
        for (let day = 0n; state.lent !== target; day++) {
          expect(day).toBeLessThan(30n);
          const supply = state.lent < target;
          const apart = supply ? target - state.lent : state.lent - target;
          const amount = apart < tenth ? apart : tenth;
          const got = move(supply ? "SUPPLY" : "WITHDRAW", amount, NOW + day * DAY);
          expect([o.cashBps, supply, amount, got.verdict === "ALLOW" ? [] : got.reasons]).toEqual([o.cashBps, supply, amount, []]);
          state.free += supply ? -amount : amount;
          state.lent += supply ? amount : -amount;
          if (supply) state.spent += amount;
          walked++;
        }
        // What the walk holds lent, day by day for the thirty days shown, is never less than what was claimed.
        let held = 0n;
        for (let day = 0n, at = lent; day < 30n; day++) {
          if (at < target) at += target - at < tenth ? target - at : tenth;
          else at = target;
          held += at * DAY;
        }
        expect([o.cashBps, o.addedAtoms! * WAD * 31_536_000n <= held * RATE]).toEqual([o.cashBps, true]);
        // One atom more than the option lends is refused.
        expect([o.cashBps, move("SUPPLY", 1n, NOW + 29n * DAY).verdict]).toEqual([o.cashBps, "DENY"]);
      }
    }), { numRuns: 300, seed: 20261226 });
    expect(walked).toBeGreaterThan(1_000);
  }, 60_000);
  it("changes nothing else that is signed", () => {
    const before = befores["middling rules"]!;
    const decoded = (p: AssetMandateParams): DecodedAssetParams => ({ params: p, ...encodeAssetParams(p) });
    for (const o of make({ free: H - 300n * UNIT, lent: 300n * UNIT }, { rules: before, askedCashBps: 0n }).options.slice(1)) {
      const was = paramsOf(before);
      const after = paramsOf(apply(before, o.changes));
      for (const key of Object.keys(was) as (keyof AssetMandateParams)[]) {
        if (key === "assets" || key === "pools" || key === "agentExpiresAt") continue;
        expect(after[key], key).toEqual(was[key]);
      }
      expect(after.expensePayee).toEqual([PAYEE]);
      expect([after.assets[0].expenseMaxOp, after.assets[0].expenseMaxPeriod, after.assets[1]]).toEqual([0n, 0n, ZERO_TERMS]);
      expect(diffAssetParams(decoded(was), decoded(after))).toBeDefined();
    }
  });
});

describe("whole numbers only", () => {
  it("has no float anywhere", () => {
    const source = readFileSync(new URL("../src/coin-options.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
    expect(source).toContain("bigint");
    expect(source).not.toMatch(/\bMath\b|\bNumber\b|parseFloat|parseInt|toFixed|\bnumber\b|\b\d+\.\d+|\b\d+e-?\d+\b/);
  });
});
