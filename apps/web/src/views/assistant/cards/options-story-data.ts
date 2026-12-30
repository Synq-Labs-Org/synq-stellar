/** Pure fixture cards for OptionsCard stories; validated against the server's `makeCard` in `test/options-card.test.tsx`. */
import type { CardOf } from "../../../lib/assistant.ts";

export const STORY_GROUP = "11111111-1111-4111-8111-111111111111";
export const STORY_TURN = "22222222-2222-4222-8222-222222222222";

const AT = "2026-12-26T16:40:00.000Z";
const usdc = (whole: bigint) => String(whole * 10_000_000n);

function base(overrides: Partial<CardOf<"OPTIONS">["body"]> = {}): CardOf<"OPTIONS"> {
  return {
    type: "OPTIONS",
    ref: "k_bcdfghjk_b",
    title: "What the group could do with its USDC",
    net: "Test money",
    source: { words: "Blend pool", at: AT, oneSource: false },
    closing: "Sync doesn't give advice. That choice is yours.",
    fingerprint: "a".repeat(64),
    body: {
      coin: "USDC",
      basis: "b".repeat(64),
      options: [
        {
          kind: "NOW",
          name: "Leave it as it is",
          share: null,
          asked: null,
          cash: "In cash: 200 USDC",
          lent: "Lent to the pool: 0 USDC",
          added: "Nothing is added: nothing is lent.",
          ifRateZero: "Adds 0 USDC if the rate falls to 0.",
          worst: "Nothing is lent, so nothing can be lost in the pool.",
          takeBack: "200 USDC could be taken back at once now.",
          changes: [],
          rules: "AS_NOW",
          figures: { cashBps: 10_000, cash: usdc(200n), lent: "0", mayLend: "0", atRisk: "0" },
        },
        {
          kind: "STEP",
          name: "90% in cash",
          share: 9_000,
          asked: null,
          cash: "In cash: 180 USDC",
          lent: "Lent to the pool: 20 USDC",
          added: "Adds 0.00003 USDC in 30 days if today's rate never changed.",
          ifRateZero: "Adds 0 USDC if the rate falls to 0.",
          worst: "Up to all 20 USDC lent can be lost or stuck.",
          takeBack: "200 USDC could be taken back at once now.",
          changes: ["Keep at least 90% of the USDC as cash (now 100%)."],
          rules: "NEW",
          figures: { cashBps: 9_000, cash: usdc(180n), lent: usdc(20n), mayLend: "0", atRisk: usdc(20n) },
        },
        {
          kind: "STEP",
          name: "70% in cash",
          share: 7_000,
          asked: null,
          cash: "In cash: 140 USDC",
          lent: "Lent to the pool: 60 USDC",
          added: "Adds 0.0001 USDC in 30 days if today's rate never changed.",
          ifRateZero: "Adds 0 USDC if the rate falls to 0.",
          worst: "Up to all 60 USDC lent can be lost or stuck.",
          takeBack: "200 USDC could be taken back at once now.",
          changes: ["Keep at least 70% of the USDC as cash (now 100%)."],
          rules: "NEW",
          figures: { cashBps: 7_000, cash: usdc(140n), lent: usdc(60n), mayLend: "0", atRisk: usdc(60n) },
        },
        {
          kind: "ASKED",
          name: "40% in cash",
          share: 4_000,
          asked: { by: "Ada", wrote: "40%" },
          cash: "In cash: 80 USDC",
          lent: "Lent to the pool: 120 USDC",
          added: "Adds 0.0002 USDC in 30 days if today's rate never changed.",
          ifRateZero: "Adds 0 USDC if the rate falls to 0.",
          worst: "Up to all 120 USDC lent can be lost or stuck.",
          takeBack: "200 USDC could be taken back at once now.",
          changes: ["Keep at least 40% of the USDC as cash (now 100%)."],
          rules: "MORE_POWER",
          figures: { cashBps: 4_000, cash: usdc(80n), lent: usdc(120n), mayLend: "0", atRisk: usdc(120n) },
        },
      ],
      worst: "Up to all of what is lent can be lost or stuck, and nobody pays it back.",
      reason: null,
      notes: [
        "Counted from the day the rules are signed, on what the group holds now.",
        "After its last day the agent neither lends nor brings lent money back. Members can still leave with their share.",
        "At most a tenth of the USDC is lent in a day, and no single move is bigger.",
      ],
      pace: "At most a tenth moves in a day.",
      ...overrides,
    },
  };
}

export const OPTIONS_DEFAULT = base();

export const OPTIONS_MAY_LEND = base({
  options: base().body.options.map((o, i) => (i === 0 ? {
    ...o,
    worst: "Nothing is lent now. Today's rules let the agent lend up to 80 USDC of what the group holds now, and all of that can be lost or stuck.",
    figures: { cashBps: 10_000, cash: usdc(200n), lent: "0", mayLend: usdc(80n), atRisk: usdc(80n) },
  } : o)),
});

export const OPTIONS_ALREADY_LENT = base({
  options: base().body.options.map((o, i) => (i === 0 ? {
    ...o,
    cash: "In cash: 120 USDC",
    lent: "Lent to the pool: 80 USDC",
    worst: "Up to all 80 USDC lent can be lost or stuck.",
    figures: { cashBps: 6_000, cash: usdc(120n), lent: usdc(80n), mayLend: "0", atRisk: usdc(80n) },
  } : o)),
});

export const OPTIONS_STUCK = base({
  options: base().body.options.map((o, i) => (i === 3 ? {
    ...o,
    cash: "In cash: a target of 80 USDC. The pool cannot pay all of it now: 50 USDC is free.",
    worst: "Up to 150 USDC can be lost or stuck, more than the 120 USDC it lends: the pool cannot give it back now.",
    figures: { cashBps: 4_000, cash: usdc(80n), lent: usdc(120n), mayLend: "0", atRisk: usdc(150n) },
  } : o)),
});

export const OPTIONS_SINGLE = base({
  options: [base().body.options[0]!],
  reason: "No reviewed pool takes this coin right now.",
  notes: [],
  pace: null,
});

/** A new group: nothing in it, so a plain 0 and the reason. */
export const OPTIONS_NOTHING_HELD = base({
  options: [{
    ...base().body.options[0]!,
    cash: "In cash: 0 USDC",
    takeBack: "0 USDC could be taken back at once now.",
    figures: { cashBps: null, cash: "0", lent: "0", mayLend: "0", atRisk: "0" },
  }],
  reason: "The group holds none of this coin.",
  notes: [],
  pace: null,
});

export const OPTIONS_UNKNOWN = base({
  options: base().body.options.map((o, i) => (i === 0 ? {
    ...o,
    cash: "In cash: not known",
    lent: "Lent to the pool: not known",
    worst: "How much could be lost is not known.",
    figures: { cashBps: null, cash: null, lent: null, mayLend: null, atRisk: null },
  } : o)),
});

export const OPTIONS_LONG_AMOUNT = base({
  options: [
    {
      ...base().body.options[0]!,
      cash: "In cash: 12,480,000.5512345 USDC",
      takeBack: "12,480,000.5512345 USDC could be taken back at once now.",
      figures: { cashBps: 10_000, cash: "124800005512345", lent: "0", mayLend: "0", atRisk: "0" },
    },
    {
      ...base().body.options[1]!,
      cash: "In cash: 11,232,000.4961111 USDC",
      lent: "Lent to the pool: 1,248,000.0551234 USDC",
      worst: "Up to all 1,248,000.0551234 USDC lent can be lost or stuck.",
      figures: { cashBps: 9_000, cash: "112320004961111", lent: "12480000551234", mayLend: "0", atRisk: "12480000551234" },
    },
    {
      ...base().body.options[2]!,
      cash: "In cash: 8,736,000.3858642 USDC",
      lent: "Lent to the pool: 3,744,000.1653703 USDC",
      worst: "Up to all 3,744,000.1653703 USDC lent can be lost or stuck.",
      figures: { cashBps: 7_000, cash: "87360003858642", lent: "37440001653703", mayLend: "0", atRisk: "37440001653703" },
    },
    {
      ...base().body.options[3]!,
      asked: { by: "Maximilian-Example-Long-Name", wrote: "40%" },
      cash: "In cash: 4,992,000.2204938 USDC",
      lent: "Lent to the pool: 7,488,000.3307407 USDC",
      worst: "Up to all 7,488,000.3307407 USDC lent can be lost or stuck.",
      figures: { cashBps: 4_000, cash: "49920002204938", lent: "74880003307407", mayLend: "0", atRisk: "74880003307407" },
    },
  ],
});

export const ALL_OPTION_STORY_CARDS = {
  OPTIONS_DEFAULT,
  OPTIONS_MAY_LEND,
  OPTIONS_ALREADY_LENT,
  OPTIONS_STUCK,
  OPTIONS_SINGLE,
  OPTIONS_NOTHING_HELD,
  OPTIONS_UNKNOWN,
  OPTIONS_LONG_AMOUNT,
};
