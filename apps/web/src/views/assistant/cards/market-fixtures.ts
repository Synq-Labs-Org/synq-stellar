/** Browser-safe story fixtures for market cards. Verified against the server's `makeCard` in `market-cards.test.tsx`. */
import type { CardOf } from "../../../lib/assistant.ts";

const CLOSING = "Sync doesn't give advice. That choice is yours." as const;
const BANNER = "What happened, not what will happen." as const;
const NO_RECORD = "Sync has no reviewed record of that coin. That does not mean it is good or bad." as const;
const NO_POOL_RECORD = "I have no record of this." as const;
const MOOD_LIMITS = "It is about Bitcoin, not your coins. It mostly repeats what prices already did. It does not say what comes next." as const;

const fp = (c: string) => c.repeat(64);
const sampleIssuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const sampleContract = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const unknownAddress = `MOONX:G${"D".repeat(55)}`;

const baseLookBack: CardOf<"LOOK_BACK"> = {
  type: "LOOK_BACK",
  ref: "k_bcdfghjk_b",
  title: "If some had been kept in cash",
  net: "Real market",
  source: { words: "Stellar's own exchange, in Sync's daily record", at: "2026-12-24T00:00:00.000Z", oneSource: true },
  closing: CLOSING,
  fingerprint: fp("a"),
  body: {
    what: "KEEP_CASH",
    coin: "XLM",
    asked: "100.00 USDC, 30% kept as cash, the rest in XLM, over the last 403 days.",
    banner: BANNER,
    worst: "Worst on the way: 44.53% down from its high on 31 May 2026, reached on 4 December 2026. Not back since.",
    result: "On 24 December 2026 it would have been worth 69.53 USDC, down 30.47% from 16 November 2025.",
    beside: [
      "Do nothing: 100.00 USDC stays 100.00 USDC.",
      "All in XLM: 56.47 USDC (down 43.53%), worst fall 60.14%.",
    ],
    costs: "No cost of buying or selling is counted, and nothing is added for lending.",
    data: "Daily prices from Stellar's own exchange: 403 days, 16 November 2025 to 24 December 2026.",
    leftOut: "Left out: no day. 36 days used rest on one source only.",
    graph: {
      from: "2025-11-16",
      points: [
        [0, 10_000, 2], [12, 10_300, 2], [24, 9_700, 2], [36, 10_100, 2],
        [48, 9_500, 1], [60, 9_900, 1], [72, 9_300, 2], [96, 10_400, 2],
        [120, 10_800, 2], [144, 11_200, 2], [168, 11_700, 2], [196, 12_260, 2],
        [220, 11_900, 2], [244, 11_200, 2], [268, 9_600, 2], [292, 9_000, 2],
        [316, 8_400, 2], [340, 8_000, 2], [364, 7_400, 2], [383, 6_800, 2],
        [392, 7_100, 2], [403, 6_953, 2],
      ],
      fall: { bps: -4_453, high: 11, low: 19 },
      start: "1000000000",
      end: "695300000",
      allCoin: { end: "564700000", fallBps: -6_014 },
    },
  },
};

export const lookBackDefault: CardOf<"LOOK_BACK"> = baseLookBack;

export const lookBackNoFall: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_c",
  source: { ...baseLookBack.source, oneSource: false },
  body: {
    ...baseLookBack.body,
    worst: "Never below an earlier high on the way.",
    result: "On 24 December 2026 it would have been worth 118.40 USDC, up 18.4% from 16 November 2025.",
    beside: [
      "Do nothing: 100.00 USDC stays 100.00 USDC.",
      "All in XLM: 126.28 USDC (up 26.28%), never below an earlier high.",
    ],
    leftOut: "Left out: no day.",
    graph: {
      from: "2026-06-01",
      points: [[0, 10_000, 2], [30, 10_250, 2], [60, 10_700, 2], [90, 11_100, 2], [120, 11_500, 2], [150, 11_840, 2]],
      fall: null,
      start: "1000000000",
      end: "1184000000",
      allCoin: { end: "1262800000", fallBps: null },
    },
  },
};

export const lookBackNoGraph: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_d",
  source: { words: "Sync holds no daily price", at: "2026-12-24T00:00:00.000Z", oneSource: false },
  body: {
    ...baseLookBack.body,
    worst: "The worst stretch is not known.",
    result: "Not known: Sync has 4 days of prices for that time and needs 30.",
    beside: [],
    data: "Daily prices from Stellar's own exchange.",
    leftOut: "Nothing was worked out.",
    graph: null,
  },
};

export const lookBackLaterStretch: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_f",
  body: {
    ...baseLookBack.body,
    beside: [
      ...baseLookBack.body.beside,
      "A later stretch is not in the result: by 25 December 2026 the change was down 12.4%.",
    ],
  },
};

export const lookBackLongAmount: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_g",
  body: {
    ...baseLookBack.body,
    asked: "12,480,000.5512345 USDC, 30% kept as cash, the rest in XLM, over the last 403 days.",
    result: "On 24 December 2026 it would have been worth 8,677,344.38 USDC, down 30.47% from 16 November 2025.",
    beside: [
      "Do nothing: 12,480,000.5512345 USDC stays 12,480,000.5512345 USDC.",
      "All in XLM: 7,047,456.31 USDC (down 43.53%), worst fall 60.14%.",
    ],
    graph: {
      ...baseLookBack.body.graph!,
      start: "124800005512345",
      end: "86773443832100",
      allCoin: { end: "70474563100000", fallBps: -6_014 },
    },
  },
};

export const lookBackTwoSourcesOnly: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_h",
  source: { ...baseLookBack.source, oneSource: false },
  body: {
    ...baseLookBack.body,
    leftOut: "Left out: no day.",
    graph: {
      ...baseLookBack.body.graph!,
      points: baseLookBack.body.graph!.points.map(([d, v]) => [d, v, 2] as const) as [number, number, 1 | 2][],
    },
  },
};

export const lookBackCloseDates: CardOf<"LOOK_BACK"> = {
  ...baseLookBack,
  ref: "k_bcdfghjk_j",
  source: { ...baseLookBack.source, oneSource: false },
  body: {
    ...baseLookBack.body,
    asked: "100.00 USDC, all of it in XLM, over the last 90 days.",
    graph: {
      from: "2026-09-25",
      points: [[0, 10_000, 2], [30, 10_600, 2], [45, 11_200, 2], [50, 9_400, 2], [90, 9_800, 2]],
      fall: { bps: -1_607, high: 2, low: 3 },
      start: "1000000000",
      end: "980000000",
      allCoin: null,
    },
  },
};

const baseCoin: CardOf<"COIN"> = {
  type: "COIN",
  ref: "k_bcdfghjk_k",
  title: "About USDC",
  net: "Real market",
  source: { words: "Price feeds on Stellar and Sync's records", at: "2026-12-25T20:55:00.000Z", oneSource: false },
  closing: CLOSING,
  fingerprint: fp("b"),
  body: {
    coin: "USDC",
    name: "USD Coin (USDC)",
    use: "A coin meant to stand for one US dollar. Sync groups can hold a test copy. Test coins have no value.",
    issuer: "Not confirmed yet: Sync's record of the issuer has not been checked by its owner. A name proves nothing: paste the whole address to compare it.",
    price: "0.9998 US dollars: Reflector's figure of 25 December 2026, 20:55 UTC, with another price feed within 1%.",
    moves: "Meant to stay at 1 US dollar; now 0.02% under. Lowest: about 0.86, in 2023.",
    powers: {
      words: "Its issuer can freeze it in an account, cannot take it back, can make more, and cannot change these powers.",
      checkedOn: "2026-12-25T10:00:00.000Z",
    },
    short: {
      price: "0.9998",
      about: "Promises one US dollar.",
      low: "Lowest: about 0.86, in 2023.",
      power: "Its issuer can freeze it.",
      issuer: "NOT_CONFIRMED",
    },
    more: [
      "Cash and short-term US government debt, according to Circle.",
      "Largest holders: not known.",
      `Issuer address on record: ${sampleIssuer}, not confirmed yet.`,
      `Its contract on the real network: ${sampleContract}, not confirmed yet.`,
    ],
  },
};

export const coinUsdc: CardOf<"COIN"> = baseCoin;

export const coinPriceUnknown: CardOf<"COIN"> = {
  ...baseCoin,
  ref: "k_bcdfghjk_l",
  body: {
    ...baseCoin.body,
    price: "Not known: the price feeds do not agree. Last agreed reading: 25 December 2026, 18:10 UTC.",
    short: { ...baseCoin.body.short, price: null },
  },
};

export const coinXlmNone: CardOf<"COIN"> = {
  ...baseCoin,
  ref: "k_bcdfghjk_m",
  title: "About XLM",
  body: {
    coin: "XLM",
    name: "Stellar Lumens (XLM)",
    use: "Stellar's own coin, which pays the network's fees. Sync groups can hold a test copy. Test coins have no value.",
    issuer: "No issuer: it is the network's own coin.",
    price: "0.1176 US dollars: Reflector's figure of 25 December 2026, 20:55 UTC, with another price feed within 1%.",
    moves: "Worst fall in the last year: 54.2% down, from 14 January 2026 to 4 December 2026. It has not come back.",
    powers: { words: "It has no issuer, so nobody can freeze it in your account or take it back.", checkedOn: "2026-12-01T00:00:00.000Z" },
    short: {
      price: "0.1176",
      about: "Stellar's own coin. Its price moves freely.",
      low: "Worst fall in the last year: 54.2% down.",
      power: "Nobody can freeze it.",
      issuer: "NONE",
    },
    more: ["Largest holders: not known."],
  },
};

const withIssuerState = (ref: string, issuer: CardOf<"COIN">["body"]["short"]["issuer"], line: string): CardOf<"COIN"> => ({
  ...baseCoin,
  ref,
  body: { ...baseCoin.body, issuer: line, short: { ...baseCoin.body.short, issuer } },
});

export const coinSame = withIssuerState("k_bcdfghjk_n", "SAME", "The same as the issuer Sync has on record.");
export const coinMismatch = withIssuerState("k_bcdfghjk_p", "MISMATCH", "Not confirmed: the issuer's account and its website did not match at the last reading.");
export const coinNotSame = withIssuerState("k_bcdfghjk_q", "NOT_SAME", "Not the same as the issuer Sync has on record. That record is not confirmed yet.");
export const coinPaste = withIssuerState("k_bcdfghjk_r", "PASTE", "Another coin can use the name USDC: paste the whole address to compare it with the one under More.");
export const coinNotChecked = withIssuerState("k_bcdfghjk_s", "NOT_CHECKED", "Not checked: part of your question looks like an address that is not whole.");

export const unknownCoinWithAddress: CardOf<"UNKNOWN_COIN"> = {
  type: "UNKNOWN_COIN",
  ref: "k_bcdfghjk_t",
  title: "A coin Sync has no record of",
  net: "Real market",
  source: { words: "Sync's reviewed list of coins", at: "2026-12-01T00:00:00.000Z", oneSource: false },
  closing: CLOSING,
  fingerprint: fp("c"),
  body: { says: NO_RECORD, address: unknownAddress },
};

export const unknownCoinNoAddress: CardOf<"UNKNOWN_COIN"> = {
  ...unknownCoinWithAddress,
  ref: "k_bcdfghjk_v",
  body: { says: NO_RECORD, address: null },
};

const baseMood: CardOf<"MOOD"> = {
  type: "MOOD",
  ref: "k_bcdfghjk_w",
  title: "The market's mood",
  net: "Real market",
  source: { words: "Alternative.me, the crypto fear and greed figure", at: "2026-12-26T00:00:00.000Z", oneSource: true },
  closing: CLOSING,
  fingerprint: fp("d"),
  body: { figure: '15 of 100, "extreme fear"', limits: MOOD_LIMITS },
};

export const moodFear: CardOf<"MOOD"> = baseMood;
export const moodNeutral: CardOf<"MOOD"> = { ...baseMood, ref: "k_bcdfghjk_x", body: { ...baseMood.body, figure: '50 of 100, "neutral"' } };
export const moodGreed: CardOf<"MOOD"> = { ...baseMood, ref: "k_bcdfghjk_y", body: { ...baseMood.body, figure: '82 of 100, "extreme greed"' } };
export const moodUnknown: CardOf<"MOOD"> = {
  ...baseMood,
  ref: "k_bcdfghjk_z",
  source: { words: "Alternative.me: Sync holds no figure", at: "2026-12-26T00:00:00.000Z", oneSource: true },
  body: { ...baseMood.body, figure: "not known" },
};
export const moodStale: CardOf<"MOOD"> = {
  ...baseMood,
  ref: "k_bcdfghjk_bb",
  source: { words: "Alternative.me: Sync holds no newer figure than this day's", at: "2026-12-20T00:00:00.000Z", oneSource: true },
  body: { ...baseMood.body, figure: "not known" },
};

/**
 * The figures of the test pools are made up; the addresses are the reviewed pools' own, and every sentence is in the
 * server's words (`apps/api/src/assistant/pools.ts`; `pool-card.test.tsx` holds them to it).
 */
const POOL_CHECKED = "Its code was checked on 22 Dec 2026. Checked does not mean safe.";
const POOL_OPEN = `Sync can use this one for group lending. ${POOL_CHECKED}`;
const SWAP_LINE = "Swaps are off in Sync now. Its code was checked on 24 Dec 2026. Checked does not mean safe.";
const LOSSES = "Set aside for losses: above the pool's own minimum.";
const ADMIN = "One account can change this pool. Sync can't see who holds it.";
const MOCK = "Prices here are set by hand by one key holder.";
const BEFORE = "Earlier Blend pools lost funds in February and August 2026; this is a test pool.";
const TOMORROW = "It may not be there tomorrow if others take theirs first.";
const rate = (coin: string, apr: string) => `${coin}: ${apr}% a year now, without reward coins (changes at any moment).`;

export const poolReviewed: CardOf<"POOL"> = {
  type: "POOL",
  ref: "k_bcdfghjk_cc",
  title: "Blend lending pool, test money",
  net: "Test money",
  source: { words: "Blend test pool, read on Stellar test network", at: "2026-12-26T19:20:00.000Z", oneSource: false },
  closing: CLOSING,
  fingerprint: fp("e"),
  body: {
    circle: "REVIEWED",
    circleLine: POOL_OPEN,
    address: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
    coins: ["USDC (test coin)"],
    howMuch: ["USDC: 40000 USDC supplied, 30% lent out, 28000 USDC free.", LOSSES],
    yourPart: null,
    canGetOut: `28000 USDC is free to take out now. ${TOMORROW}`,
    costOrRate: [rate("USDC", "0.0029")],
    whoCanChange: [ADMIN, MOCK],
    wentWrongBefore: [BEFORE],
    loss: null,
    warnings: [],
  },
};

const pool = (ref: string, body: Partial<CardOf<"POOL">["body"]>, more: Partial<CardOf<"POOL">> = {}): CardOf<"POOL"> =>
  ({ ...poolReviewed, ref, ...more, body: { ...poolReviewed.body, ...body } });

/** The group has some of it, and the pool holds two coins. */
export const poolGroup: CardOf<"POOL"> = pool("k_bcdfghjk_ff", {
  coins: ["XLM (test coin)", "USDC (test coin)"],
  howMuch: [
    "USDC: 1000 USDC supplied, 10% lent out, 899.9999 USDC free.",
    "XLM: 5000 XLM supplied, 2% lent out, 4899.9999 XLM free.",
    `${LOSSES} 5% of it is waiting to leave.`,
  ],
  yourPart: "This group has 50 USDC in this pool.",
  canGetOut: "899.9999 USDC is free now. That covers the group's 50 USDC now. It may not tomorrow if others take theirs first.",
  costOrRate: [rate("USDC", "0.0029"), rate("XLM", "0.0167")],
});

export const poolBlocked: CardOf<"POOL"> = pool("k_bcdfghjk_gg", {
  howMuch: ["USDC: 40000 USDC supplied, 100% lent out, 0 USDC free.", LOSSES],
  yourPart: "This group has 50 USDC in this pool.",
  canGetOut: "The pool is full now: 0 USDC is free to take out. The group could not take its 50 USDC back now.",
});

export const poolOld: CardOf<"POOL"> = pool("k_bcdfghjk_hh", { warnings: ["This reading is old (5400 seconds ago). Figures may have moved."] });

export const poolUnreadable: CardOf<"POOL"> = pool("k_bcdfghjk_jj", {
  circleLine: POOL_CHECKED,
  coins: [], howMuch: [], costOrRate: [], whoCanChange: [], wentWrongBefore: [],
  yourPart: "How much of this is the group's could not be read.",
  canGetOut: "Sync could not read this pool right now.",
  warnings: ["Whether this pool is open could not be read."],
}, { source: { words: "Blend test pool, read failed", at: "2026-12-26T19:20:00.000Z", oneSource: false } });

export const poolFiguresMissing: CardOf<"POOL"> = pool("k_bcdfghjk_kk", {
  howMuch: ["USDC: not known supplied, not known, not known free.", "Set aside for losses: could not be read."],
  canGetOut: "How much USDC is free to take out now is not known.",
  costOrRate: [],
  whoCanChange: ["Sync can't see who can change this pool.", "Price feed: not known."],
});

export const poolHuge: CardOf<"POOL"> = pool("k_bcdfghjk_mm", {
  howMuch: ["USDC: 98765432109.1234567 USDC supplied, 62.5% lent out, 37037037040.9212962 USDC free.", LOSSES],
  canGetOut: `37037037040.9212962 USDC is free to take out now. ${TOMORROW}`,
});

/** Too little lent to draw to scale, and very little of everything. */
export const poolTiny: CardOf<"POOL"> = pool("k_bcdfghjk_nn", {
  howMuch: ["USDC: 0.0000002 USDC supplied, 0.01% lent out, 0.0000001 USDC free.", LOSSES],
  canGetOut: `0.0000001 USDC is free to take out now. ${TOMORROW}`,
});

/** Nobody has this coin in the pool: not the same as a pool that is full. */
export const poolEmpty: CardOf<"POOL"> = pool("k_bcdfghjk_tt", {
  howMuch: ["USDC: 0 USDC supplied, 0% lent out, 0 USDC free.", LOSSES],
  canGetOut: "The pool holds no USDC now: 0 USDC is free to take out.",
});

/** The longest the server's own words get. */
export const poolLongWords: CardOf<"POOL"> = pool("k_bcdfghjk_pp", {
  coins: ["XLM (test coin)", "USDC (test coin)", "A coin Sync does not know (CCW6…MI75)"],
  howMuch: [
    "USDC: 1000 USDC supplied, 98% lent out, 20 USDC free.",
    "XLM: 5000 XLM supplied, 96% lent out, 200 XLM free.",
    "How much XLM is free to take out now is not known.",
    "Set aside for losses: below the pool's own minimum, so none that counts.",
  ],
  yourPart: "This group has 9000 USDC and 7000 XLM in this pool.",
  canGetOut: "This pool is on ice: Sync puts nothing new in. Taking out stays open. Only 20 USDC is free now, less than the group's 9000 USDC. The group could not take all of its USDC back now.",
  costOrRate: [rate("USDC", "12.4999"), rate("XLM", "10.0001")],
  whoCanChange: ["A contract can change this pool. Sync can't see who controls it.", "Price feed: another contract. Sync can't see who controls it."],
});

export const poolExchange: CardOf<"POOL"> = pool("k_bcdfghjk_qq", {
  circleLine: SWAP_LINE,
  address: "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL",
  coins: ["USDC (test coin)", "XLM (test coin)"],
  howMuch: ["In the pool: 823878 USDC and 6996233 XLM."],
  canGetOut: "The pool itself takes swaps now.",
  costOrRate: ["Swap fee: 0.3%.", "Volume and fee income: not known."],
  whoCanChange: ["Another contract decides this pool's code. Sync can't see who controls it."],
  wentWrongBefore: ["If this pool's code changes, Sync stops swapping with it."],
}, { title: "Aquarius swap pool, test money", source: { words: "Aquarius test pool, read on Stellar test network", at: "2026-12-26T19:20:00.000Z", oneSource: false } });

/** Emergency mode on, asked what a fall of XLM would do. */
export const poolEmergency: CardOf<"POOL"> = {
  ...poolExchange,
  ref: "k_bcdfghjk_rr",
  body: {
    ...poolExchange.body,
    loss: {
      asked: "200 XLM beside as much worth of USDC (400 XLM worth put in together), if XLM halves.",
      lines: ["It can lose more, and below the range you hold only XLM."],
      noFees: "Without fees and rewards: they are not known beforehand.",
      toZero: "If XLM went to nothing, all of it would be gone, the USDC too.",
    },
    warnings: ["Emergency mode is on: this pool's code can be changed without the usual waiting time."],
  },
};

export const poolUnknown: CardOf<"POOL"> = pool("k_bcdfghjk_dd", {
  circle: "UNKNOWN", circleLine: NO_POOL_RECORD, address: `C${"D".repeat(55)}`,
  coins: [], howMuch: [], yourPart: null, canGetOut: "Sync read nothing about it.",
  costOrRate: [], whoCanChange: [], wentWrongBefore: [], loss: null, warnings: [],
}, { title: "A pool Sync has no record of", source: { words: "Sync's reviewed list of pools", at: "2026-12-26T19:20:00.000Z", oneSource: false } });
