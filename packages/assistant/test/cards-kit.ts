import { CARD_TITLES, CLOSING_LINES, makeRef, MOOD_LIMITS, NO_POOL_RECORD, NO_RECORD, type Card } from "../src/shapes/index.ts";
import { SALT } from "./shapes/kit.ts";

const at = "2026-12-26T10:00:00.000Z";
const base = (index: number) => ({
  ref: makeRef("CARD", SALT, index), source: { words: "Stellar test network", at, oneSource: false },
  closing: CLOSING_LINES.NO_ADVICE, fingerprint: "a".repeat(64),
});
/** Of 100 USDC. */
const figures = (cashBps: number) => {
  const lent = String((10_000 - cashBps) * 100_000);
  return { cashBps, cash: String(cashBps * 100_000), lent, mayLend: "0", atRisk: lent };
};
const option = (kind: "NOW" | "STEP" | "ASKED", name: string, share: number | null = null) => ({
  kind, name, share, asked: kind === "ASKED" ? { by: "Ada", wrote: "5%" } : null,
  cash: "in cash: 100 USDC", lent: "lent: 0 USDC", added: "0 USDC added in 30 days if today's rate never changed",
  ifRateZero: "0 USDC if the rate falls to 0", worst: "Nothing is lent.", takeBack: "100 USDC can be taken back now", changes: [],
  rules: kind === "NOW" ? "AS_NOW" as const : kind === "ASKED" ? "MORE_POWER" as const : "NEW" as const,
  figures: figures(share ?? 10_000),
});
export type Of<T extends Card["type"]> = Extract<Card, { type: T }>;
export const options = (): Of<"OPTIONS"> => ({
  ...base(0), type: "OPTIONS", net: "Test money", title: CARD_TITLES.OPTIONS[0],
  body: {
    coin: "USDC", basis: "b".repeat(64),
    options: [option("NOW", "As it is now"), option("STEP", "100% in cash", 10_000), option("STEP", "70% in cash", 7_000), option("ASKED", "5% in cash", 500)],
    worst: "Up to all of the lent part can be lost or stuck.", reason: null, notes: [], pace: "At most a tenth is lent in a day.",
  },
});
export const lookBack = (net: "Test money" | "Real market" = "Real market"): Of<"LOOK_BACK"> => ({
  ...base(1), type: "LOOK_BACK", net, title: CARD_TITLES.LOOK_BACK[0],
  body: {
    what: "KEEP_CASH", coin: "XLM", asked: "100 USDC, 30% of it in cash", banner: "What happened, not what will happen.",
    worst: "Worst stretch: 100.00 became 60.00", result: "End: 70.00", beside: ["Do nothing: 100.00"], costs: "No buying cost counted",
    data: "403 days", leftOut: "0 days missing, 0 disputed",
    graph: {
      from: "2025-11-18", points: [[0, 10_000, 2], [40, 10_400, 1], [190, 12_000, 2], [380, 7_200, 2], [402, 7_000, 2]],
      fall: { bps: -4_000, high: 2, low: 3 }, start: "1000000000", end: "700000000", allCoin: { end: "571428571", fallBps: -5_100 },
    },
  },
});
export const coin = (): Of<"COIN"> => ({
  ...base(2), type: "COIN", net: "Real market", title: CARD_TITLES.COIN[0],
  body: {
    coin: "XLM", name: "Stellar Lumens (XLM)", use: "Sync groups can hold test XLM. Test coins have no value.",
    issuer: "not confirmed", price: "not known", moves: "not enough history",
    powers: { words: "nothing we know of", checkedOn: at }, more: [],
    short: { price: null, about: "Stellar's own coin.", low: "Worst fall in a year: not known.", power: "Nobody can freeze it.", issuer: "NONE" },
  },
});
export const unknownCoin = (address: string | null = null): Of<"UNKNOWN_COIN"> => ({
  ...base(3), type: "UNKNOWN_COIN", net: "Real market", title: CARD_TITLES.UNKNOWN_COIN[0],
  body: { says: NO_RECORD, address },
});
export const mood = (): Of<"MOOD"> => ({
  ...base(4), type: "MOOD", net: "Real market", title: CARD_TITLES.MOOD[0],
  body: { figure: '15 of 100, "extreme fear"', limits: MOOD_LIMITS },
});
export const draft = (): Of<"DRAFT"> => ({
  ...base(5), type: "DRAFT", net: "Test money", title: CARD_TITLES.DRAFT[1],
  body: {
    what: "PAYMENT", open: "00000000-0000-4000-8000-000000000001", only: "Only Ada can open this",
    rows: [{ label: "To", now: null, next: "@lea", said: ["you wrote “@lea”"] }], read: null, notes: [],
  },
});
export const pool = (circle: "REVIEWED" | "UNKNOWN" = "REVIEWED"): Of<"POOL"> => ({
  ...base(6), type: "POOL", net: "Test money",
  title: circle === "UNKNOWN" ? CARD_TITLES.POOL[2] : CARD_TITLES.POOL[0],
  body: circle === "UNKNOWN"
    ? {
      circle: "UNKNOWN", circleLine: NO_POOL_RECORD, address: `C${"D".repeat(55)}`,
      coins: [], howMuch: [], yourPart: null, canGetOut: NO_POOL_RECORD,
      costOrRate: [], whoCanChange: [], wentWrongBefore: [], loss: null, warnings: [],
    }
    : {
      circle: "REVIEWED", circleLine: "Sync can use this one for group lending. Its code was checked on 22 Dec 2026. Checked does not mean safe.",
      address: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
      coins: ["USDC (test coin)"], howMuch: ["USDC: 100 USDC supplied, 10% lent out, 89.99999 USDC free.", "Set aside for losses: above the pool's own minimum."],
      yourPart: null, canGetOut: "89.99999 USDC is free to take out now. It may not be there tomorrow if others take theirs first.",
      costOrRate: ["USDC: 0.0029% a year now, without reward coins (changes at any moment)."],
      whoCanChange: ["One account can change this pool. Sync can't see who holds it."],
      wentWrongBefore: ["Earlier Blend pools lost funds in February and August 2026; this is a test pool."],
      loss: null, warnings: [],
    },
});
export const shown = <T>(card: T): T => structuredClone(card);
