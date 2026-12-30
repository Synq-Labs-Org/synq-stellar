/**
 * Part C4 (TEST_2.md point 4): pressing an option card (press.ts, fill.ts).
 * Checks rules ended, agent stopped, group/pool changed between card and press, two simultaneous presses,
 * another person's card, leaving, switches off, and exact fillChanges shape.
 */
import { describe, expect, it } from "vitest";
import { createPress } from "../../../apps/api/src/assistant/press.ts";
import { fillChanges } from "../../../apps/api/src/assistant/fill.ts";
import { optionsCard, workOut, type Reading } from "../../../apps/api/src/assistant/options.ts";
import { CARD_SWITCHES, type Lookups } from "../../../packages/assistant/src/shapes/index.ts";
import { testMoney } from "../../../packages/intelligence/src/index.ts";
import { NOW, POOL_A } from "../../../packages/mandate/test/asset-helpers.ts";
import { createHash } from "node:crypto";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const GROUP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TURN = "99999999-9999-4999-8999-999999999999";
const UNIT = 10_000_000n;
const DAY = 86_400n;
const WAD = 10n ** 18n;
const HASH = "ab".repeat(32);

const ON: Lookups = { cards: { ...CARD_SWITCHES, money_options: true }, coinMarket: false };

function makeReading(over: {
  free?: bigint;
  lent?: bigint;
  paused?: boolean;
  agentStopped?: boolean;
  rulesEndAt?: bigint;
  agentEndsAt?: bigint;
  takesDeposits?: boolean;
  supplyAprWad?: bigint;
  readAt?: bigint;
  pool?: string;
} = {}): Reading {
  const free = over.free ?? 1_000n * UNIT;
  const lent = over.lent ?? 0n;
  const paused = over.paused ?? false;
  const agentStopped = over.agentStopped ?? false;
  const rulesEndAt = over.rulesEndAt ?? NOW + 90n * DAY;
  const agentEndsAt = over.agentEndsAt ?? NOW + 30n * DAY;
  const pool = over.pool ?? POOL_A;
  const inForce = [HASH, paused, agentStopped, agentEndsAt > NOW, rulesEndAt > NOW];
  const basis = createHash("sha256")
    .update(
      JSON.stringify(
        ["USDC", free, 0n, 1_000n * UNIT, 0n, lent === 0n ? [] : [pool], inForce, pool],
        (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
      ),
    )
    .digest("hex");

  return {
    input: {
      now: NOW,
      coin: "USDC",
      holdings: {
        free: testMoney("USDC", free),
        earmarked: testMoney("USDC", 0n),
        positions: lent === 0n ? [] : [{ pool, value: testMoney("USDC", lent) }],
        totalShares: 1_000n * UNIT,
        lockedShares: 0n,
        readAt: over.readAt ?? NOW,
      },
      pool: {
        address: pool,
        takesDeposits: over.takesDeposits ?? true,
        supplyAprWad: over.supplyAprWad ?? WAD / 10n,
        freeAtoms: 1_000_000n * UNIT,
        readAt: over.readAt ?? NOW,
      },
      rules: {
        cashKeptBps: 10_000n,
        poolShareBps: 1n,
        otherPoolsShareBps: 0n,
        perPeriodAtoms: 0n,
        atOnceAtoms: 0n,
        inTotalAtoms: 0n,
        agentEndsAt,
        rulesEndAt,
        paused,
        agentStopped,
      },
      periodSecs: DAY,
      moveFeeAtoms: 0n,
    },
    basis,
    coin: "USDC",
    mode: "USDC_ONLY",
    pool,
    rulesHash: null,
    asAt: "2026-12-26T12:00:00.000Z",
  };
}

function makeCard(reading: Reading) {
  const out = workOut(reading, 30n, null);
  const draft = optionsCard(reading, out, { days: { days: 30, words: null }, own: null });
  return { ...draft, ref: "k_bcdfghjk_b" } as const;
}

function makePress(state: {
  reading: Reading;
  seenBy?: string[];
  everythingOn?: boolean;
  allowed?: boolean;
  groupOn?: boolean;
  ownSwitch?: "ON" | "OFF" | "UNSET";
  consented?: boolean;
  card?: ReturnType<typeof makeCard>;
}) {
  const card = state.card ?? makeCard(state.reading);
  return createPress({
    turns: {
      seen: async (userId: string, turnId: string) =>
        (state.seenBy ?? [USER_A, USER_B]).includes(userId) && turnId === TURN
          ? ({ groupId: GROUP, answer: { cards: [card] } } as never)
          : null,
    },
    store: {
      everythingOn: async () => state.everythingOn ?? true,
      standing: async () => ({
        me: true,
        own: state.ownSwitch ?? "ON",
        allowed: state.allowed ?? true,
        on: state.groupOn ?? true,
        consented: state.consented ?? true,
        olderVersion: null,
      }),
    },
    tools: {
      options: async () => state.reading,
    } as never,
    lookups: ON,
  });
}

describe("C4: pressing an option card", () => {
  it("returns exact fillChanges for a valid option and handles two simultaneous presses identically", async () => {
    const reading = makeReading();
    const press = makePress({ reading });
    // Option index 2 is 70% in cash.
    const [r1, r2] = await Promise.all([
      press(USER_A, TURN, "k_bcdfghjk_b.2"),
      press(USER_B, TURN, "k_bcdfghjk_b.2"),
    ]);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.changes).toEqual([
        { rule: "minLiquidBps", coin: "USDC", bps: 7_000, from: "option" },
        { rule: "poolShareBps", coin: "USDC", pool: POOL_A, bps: 3_000, from: "option" },
        { rule: "maxPeriodSpend", coin: "USDC", atoms: String(100n * UNIT), from: "option" },
        { rule: "maxAction", coin: "USDC", atoms: String(100n * UNIT), from: "option" },
        { rule: "agentBudget", coin: "USDC", atoms: String(300n * UNIT), from: "option" },
        { rule: "agentDays", days: 30, from: "option" },
      ]);
    }
  });

  it.each([
    ["rules ended", { rulesEndAt: NOW }],
    ["agent stopped", { agentStopped: true }],
    ["agent permission ended", { agentEndsAt: NOW }],
    ["group paused", { paused: true }],
    ["balance changed", { free: 900n * UNIT, lent: 100n * UNIT }],
    ["pool closed", { takesDeposits: false }],
    ["rate fell to zero", { supplyAprWad: 0n }],
    ["reading went stale", { readAt: NOW - 120n }],
  ])("returns CHANGED when %s between card and press", async (_name, delta) => {
    const card = makeCard(makeReading());
    const press = makePress({ reading: makeReading(delta), card });
    const res = await press(USER_A, TURN, "k_bcdfghjk_b.2");
    expect(res).toMatchObject({ ok: false, reason: "CHANGED" });
  });

  it("refuses another person who cannot see the turn, a leaver, 'Leave it as it is', and switches turned off", async () => {
    const reading = makeReading();
    expect(await makePress({ reading, seenBy: [USER_A] })(USER_B, TURN, "k_bcdfghjk_b.2")).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    expect(await makePress({ reading, seenBy: [] })(USER_A, TURN, "k_bcdfghjk_b.2")).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    expect(await makePress({ reading })(USER_A, TURN, "k_bcdfghjk_b.0")).toMatchObject({ ok: false, reason: "NOT_OFFERED" });
    expect(await makePress({ reading, everythingOn: false })(USER_A, TURN, "k_bcdfghjk_b.2")).toMatchObject({ ok: false, reason: "AI_OFF" });
    expect(await makePress({ reading, allowed: false })(USER_A, TURN, "k_bcdfghjk_b.2")).toMatchObject({ ok: false, reason: "GROUP_NOT_ALLOWED" });
    expect(await makePress({ reading, groupOn: false })(USER_A, TURN, "k_bcdfghjk_b.2")).toMatchObject({ ok: false, reason: "GROUP_OFF" });
  });

  it("maps a removed pool share (null) to bps 0 and always appends agentDays: 30", () => {
    const changes = fillChanges(
      {
        kind: "STEP",
        cashBps: 10_000n,
        cash: testMoney("USDC", 100n * UNIT),
        lent: testMoney("USDC", 0n),
        addedAtoms: 0n,
        addedIfRateZeroAtoms: 0n,
        worstAtoms: 0n,
        takeBackAtoms: 100n * UNIT,
        changes: [
          { field: "POOL_SHARE_BPS", from: 5_000n, to: null, widens: false },
          { field: "AGENT_ENDS_AT", from: NOW + DAY, to: NOW + 30n * DAY, widens: true },
        ],
      },
      "USDC",
      POOL_A,
    );
    expect(changes).toEqual([
      { rule: "poolShareBps", coin: "USDC", pool: POOL_A, bps: 0, from: "option" },
      { rule: "agentDays", days: 30, from: "option" },
    ]);
  });

  it("records behavior when the presser's own switch is OFF or consent is withdrawn (press checks allowed/on, not own/consent)", async () => {
    const reading = makeReading();
    const res = await makePress({ reading, ownSwitch: "OFF", consented: false })(USER_A, TURN, "k_bcdfghjk_b.2");
    // Documented: press.ts reads only ledger state via getGroup (no chat messages), so it returns ok: true.
    expect(res.ok).toBe(true);
  });
});
