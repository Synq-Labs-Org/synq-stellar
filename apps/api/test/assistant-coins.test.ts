/**
 * The coin, mood and look-back cards from made-up records: what is shown as known, what is said to be not known, and
 * the figures held against a second calculation in exact fractions.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/cards.ts";
import { newTurnSalt, NO_RECORD, type Card } from "../../../packages/assistant/src/shapes/index.ts";
import { KNOWN_COINS } from "../../../packages/registry/src/known-coins.ts";
import { coinCards, whichCoins } from "../src/assistant/coins.ts";
import { lookBackCard, type LookAsk } from "../src/assistant/look-back.ts";
import { moodCard } from "../src/assistant/mood.ts";
import type { CoinReading, DayRecord, Health, MarketRecords, PriceRow } from "../src/assistant/market-records.ts";

const NOW = new Date("2026-12-26T12:00:00.000Z");
const XLM = "stellar:native";
const USDC = KNOWN_COINS[1]!.id;
const ISSUER = KNOWN_COINS[1]!.issuer!;
const COPY = `GB${"A".repeat(53)}7`.slice(0, 56);
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const price = (value: bigint | null, age: number, more: Partial<PriceRow> = {}): PriceRow =>
  ({ value, decimals: 14, at: ago(age), state: "OK", ledBy: "reflector", ...more });
const dayName = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const TODAY = Math.floor(NOW.getTime() / 86_400_000);

/** `count` days ending yesterday; `of` gives a day's price in USDC atoms. */
function series(count: number, of: (i: number) => bigint, more: (i: number) => Partial<DayRecord> = () => ({})): DayRecord[] {
  return Array.from({ length: count }, (_, i) =>
    ({ day: dayName(TODAY - count + i), state: "OK" as const, price: of(i), decimals: 7, sources: 2, corrected: false, ...more(i) }));
}
const flat = () => series(400, (i) => (i === 200 ? 2_000_000n : i === 250 ? 800_000n : 1_000_000n));

interface Fake {
  prices?: Partial<Record<string, { newest: PriceRow | null; agreed?: PriceRow | null }>>;
  health?: Record<string, Health>;
  days?: DayRecord[];
  readings?: Partial<Record<string, CoinReading>>;
  mood?: { day: string; value: number } | null;
}
const records = (fake: Fake = {}): MarketRecords => ({
  price: async (coin) => {
    const found = fake.prices?.[coin];
    return { newest: found?.newest ?? null, agreed: found?.agreed ?? (found?.newest?.state === "OK" ? found.newest : null) };
  },
  health: async () => new Map(Object.entries(fake.health ?? {})),
  days: async (coin) => (coin === XLM ? fake.days ?? [] : []),
  reading: async (coin, kind) => fake.readings?.[`${coin} ${kind}`] ?? null,
  mood: async () => fake.mood ?? null,
  newest: async () => null,
});

const whole = (draft: CardDraft, i = 0): Card => makeCard(draft, newTurnSalt(), i);
async function coins(question: string, words: string, fake: Fake = {}) {
  const found = await coinCards(records(fake), question, words, NOW);
  if (!found.ok) return { code: found.code, cards: [] as Card[] };
  return { code: null, cards: found.drafts.map(whole) };
}
type Coin = Extract<Card, { type: "COIN" }>;
type Unknown = Extract<Card, { type: "UNKNOWN_COIN" }>;
const coin = async (question: string, words: string, fake: Fake = {}) => (await coins(question, words, fake)).cards[0] as Coin;
const fresh = (value = 11_762_000_000_000n, id = XLM): Fake => ({ prices: { [id]: { newest: price(value, 200) } } });

describe("the coin card", () => {
  it("says the real market, the price with its source and time, and cuts the figure without rounding", async () => {
    const card = await coin("what is XLM?", "XLM", { ...fresh(11_769_999_999_999n), days: flat() });
    expect(card).toMatchObject({ type: "COIN", net: "Real market", title: "About XLM", body: { coin: "XLM", name: "Lumens (XLM)" } });
    expect(card.body.price).toBe("0.1176 US dollars: Reflector's figure of 26 December 2026, 11:56 UTC, with another price feed within 1%.");
    expect(card.source).toEqual({ words: "Price feeds on Stellar and Sync's records", at: ago(200).toISOString(), oneSource: false });
    expect(card.body.issuer).toBe("No issuer: it is the network's own coin.");
    expect(card.body.powers).toEqual({ words: "It has no issuer, so nobody can freeze it in your account or take it back.", checkedOn: "2026-12-26T00:00:00.000Z" });
    expect(card.body.moves).toBe("Worst fall in the last year: 60% down, from 9 June 2026 to 29 July 2026. It has not come back.");
    expect(card.body.use).toContain("Test coins have no value.");
  });

  it.each([
    ["no reading", {}, "Not known. Sync has no reading of it."],
    ["a reading past its limit", { prices: { [XLM]: { newest: price(11_000_000_000_000n, 901) } } }, "Not known now. Last good reading: 26 December 2026, 11:44 UTC."],
    ["sources apart", { prices: { [XLM]: { newest: price(null, 100, { state: "DISAGREE", ledBy: null }), agreed: price(11_000_000_000_000n, 4_000) } } },
      "Not known: the price feeds do not agree. Last agreed reading: 26 December 2026, 10:53 UTC."],
    ["a time that is still to come", { prices: { [XLM]: { newest: price(11_000_000_000_000n, -600) } } }, "Not known. Sync's last reading carries a time that cannot be right."],
  ])("says not known for %s, and shows no figure", async (_name, fake, words) => {
    const card = await coin("what is XLM?", "XLM", fake as Fake);
    expect(card.body.price).toBe(words);
    expect(JSON.stringify(card)).not.toContain("0.11");
  });

  it("shows the older feed only while both of its feeds still give a sign of life, with its own time", async () => {
    const newest = price(11_000_000_000_000n, 7_200, { ledBy: "redstone" });
    const alive = { at: ago(100), staleAfterSecs: 900 };
    const shown = await coin("XLM?", "XLM", { prices: { [XLM]: { newest } }, health: { redstone: alive, chainlink: alive } });
    expect(shown.body.price).toBe("0.11 US dollars as of 26 December 2026, 10:00 UTC, older than usual: RedStone's figure, with Chainlink within 1%.");
    const dead = await coin("XLM?", "XLM", { prices: { [XLM]: { newest } }, health: { redstone: alive, chainlink: { at: ago(5_000), staleAfterSecs: 900 } } });
    expect(dead.body.price).toBe("Not known now. Last good reading: 26 December 2026, 10:00 UTC.");
    const veryOld = price(11_000_000_000_000n, 90_001, { ledBy: "redstone" });
    const old = await coin("XLM?", "XLM", { prices: { [XLM]: { newest: veryOld } }, health: { redstone: alive, chainlink: alive } });
    expect(old.body.price).toMatch(/^Not known now\./);
  });

  it("never says USDC's issuer is the same while the owner has not confirmed it, even for the address on record", async () => {
    for (const question of ["what is USDC?", `is USDC:${ISSUER} the real one? USDC`, `what is ${ISSUER}?`]) {
      const card = await coin(question, question.includes("what is G") ? ISSUER : question.startsWith("is") ? `USDC:${ISSUER}` : "USDC");
      expect(card.body.coin).toBe("USDC");
      const byName = question === "what is USDC?" ? " A name proves nothing: paste the whole address to compare it." : "";
      expect(card.body.issuer).toBe(`Not confirmed yet: Sync's record of the issuer has not been checked by its owner.${byName}`);
      expect(JSON.stringify(card)).not.toMatch(/the same as|\breal one\b/i);
    }
  });

  it("says the same only of the whole address on a record the owner has confirmed", async () => {
    const confirmed = KNOWN_COINS.map((c) => (c.code === "USDC" ? { ...c, confirmedByOwner: "2026-12-26" as const } : c));
    const read = async (question: string, words: string) => {
      const found = await coinCards(records(), question, words, NOW, confirmed);
      return found.ok ? (whole(found.drafts[0]!) as Coin).body.issuer : found.code;
    };
    expect(await read(`is USDC:${ISSUER} it?`, `USDC:${ISSUER}`)).toBe("The same as the issuer Sync has on record.");
    expect(await read("is USDC real?", "USDC")).toBe("Another coin can use the name USDC: paste the whole address to compare it with the one under More.");
    // The first four and the last four letters are the record's own.
    const alike = `${ISSUER.slice(0, 4)}${"A".repeat(48)}${ISSUER.slice(-4)}`;
    expect(await read(`is USDC:${alike} it?`, `USDC:${alike}`)).toBe("Not the same as the issuer Sync has on record.");
  });

  it("knows no coin by a name with a hidden character in it", async () => {
    const found = await coins("what is US\u200bDC?", "US\u200bDC");
    expect(found.cards[0]).toMatchObject({ type: "UNKNOWN_COIN", body: { address: null } });
  });

  it("says a copy is not the same, shows its address whole and as data, and gives two cards", async () => {
    const found = await coins(`is USDC:${COPY} safe?`, `USDC:${COPY}`);
    expect(found.cards.map((c) => c.type)).toEqual(["COIN", "UNKNOWN_COIN"]);
    const [usdc, other] = found.cards as [Coin, Unknown];
    expect(usdc.body.name).toBe("USD Coin (USDC), not the address you pasted");
    expect(usdc.body.issuer).toBe("Not the same as the issuer Sync has on record. That record is not confirmed yet.");
    expect(other.body).toEqual({ says: NO_RECORD, address: `USDC:${COPY}` });
    // The same when the model points at the word and leaves the address out.
    const named = await coins(`is USDC at ${COPY} safe?`, "USDC");
    expect(named.cards.map((c) => c.type)).toEqual(["COIN", "UNKNOWN_COIN"]);
    expect((named.cards[1] as Unknown).body.address).toBe(COPY);
  });

  it.each([
    ["what is DOGE?", "DOGE"], ["what is USDC.e?", "USDC"], ["what is USDC.e?", "USDC.e"], ["what is USDCx?", "USDCx"],
    ["what is UЅDC?", "UЅDC"], ["what is BTC?", "BTC"], ["what is ETH?", "ETH"], ["buy USDC-moon now", "USDC"],
  ])("answers %s (%s) with the one fixed sentence and nothing of the question", async (question, words) => {
    const found = await coins(question, words);
    expect(found.cards).toHaveLength(1);
    expect(found.cards[0]).toMatchObject({ type: "UNKNOWN_COIN", body: { says: NO_RECORD, address: null } });
    expect(JSON.stringify(found.cards[0])).not.toContain(words);
  });

  it.each([["which coin will double?", "coin"], ["which coin will double?", "which coin"], ["what is the best token?", "token"], ["is it safe?", "it"]])(
    "takes words for any coin in %s (%s) for the name of none", async (question, words) => {
      expect(whichCoins(question, words)).toEqual({ ok: false, code: "OUT_OF_RANGE" });
    });

  const kinds = async (question: string, words = question) => (await coins(question, words)).cards.map((c) => (c.type === "COIN" ? (c as Coin).body.coin : c.type));

  it.each([
    "is USDC at GA5Z...KZVN the right one?", "what is USDC", "who can freeze the USDC coin?", "is usd coin safe", "can anyone freeze our XLM", "what is XLM on Stellar",
  ])("finds the reviewed coin's name inside the whole phrase %s, and only that", async (question) => {
    expect(await kinds(question)).toEqual([question.includes("XLM") ? "XLM" : "USDC"]);
  });

  it.each(["GA5Z...KZVN", "GA5Z...KZVN the right one"])("takes the name from the question when the words are only the cut address: %s", async (words) => {
    const found = await coins("is USDC at GA5Z...KZVN the right one?", words);
    expect(found.cards.map((c) => c.type)).toEqual(["COIN"]);
    expect((found.cards[0] as Coin).body.issuer).toBe("Not checked: part of your question looks like an address that is not whole.");
  });

  it.each([
    "what is wrapped USDC", "is the new USDC coin ok", "USDC or USDC.e, which do we hold", "are MOONX and USDC the same", "is USDC better than usdcx", "is UЅDC the same as USDC",
    "what is USDC Gold at GA5Z...KZVN",
  ])("keeps the warning card where the phrase may name another coin: %s", async (question) => {
    expect(await kinds(question)).toEqual(["USDC", "UNKNOWN_COIN"]);
  });

  it.each([
    "what is AQUA on Stellar", "what is aqua", "what about doge, any good?", "tell me about the moonx token", "is SAFE a coin", "what is $moon", "is UЅDC the one we hold", "is USDC.e safe", "is GA5Z...KZVN real",
  ])("still answers a name it does not know with the warning card alone: %s", async (question) => {
    expect(await kinds(question)).toEqual(["UNKNOWN_COIN"]);
  });

  it.each([
    ["which coin will double?", "which coin will double?"], ["which coin will double?", "which coin will double"], ["which coin will double?", "double"],
    ["what coin should we buy next week?", "what coin should we buy next week"], ["WHICH COIN WILL GO UP?", "WHICH COIN WILL GO UP"], ["is this coin safe?", "is this coin safe"],
    ["which coin will 10x?", "which coin will 10x"],
  ])("makes no card where nobody named a coin: %s (%s)", (question, words) => {
    expect(whichCoins(question, words)).toEqual({ ok: false, code: "OUT_OF_RANGE" });
  });

  it.each([COPY, `USDC:${COPY}`])("gives both cards for a pasted copy of USDC however the words point at it: %s", async (words) => {
    expect(await kinds(`is USDC:${COPY} safe?`, words)).toEqual(["USDC", "UNKNOWN_COIN"]);
    expect(await kinds(`is USDC at ${COPY} safe?`, words === COPY ? COPY : "USDC")).toEqual(["USDC", "UNKNOWN_COIN"]);
  });

  it.each([["what is XLM's price?", "XLM"], ["¿qué es USDC?", "USDC"], ["c'est quoi l'USDC ?", "USDC"], ["XLM/USDC", "XLM"], ["what about $XLM.", "XLM"]])(
    "knows the coin in %s", async (question, words) => {
      const found = await coins(question, words);
      expect(found.cards[0]!.type).toBe("COIN");
    });

  it("does not take a part of an address for the whole, and takes no two at once", async () => {
    const card = await coin(`is USDC ${ISSUER.slice(0, 20)} right?`, "USDC");
    expect(card.body.issuer).toBe("Not checked: part of your question looks like an address that is not whole.");
    const short = await coin(`is USDC GA5Z...KZVN right?`, "USDC");
    expect(short.body.issuer).toBe("Not checked: part of your question looks like an address that is not whole.");
    expect((await coins(`${ISSUER} or ${COPY}?`, ISSUER)).code).toBe("OUT_OF_RANGE");
  });

  it("takes USDC's powers from the newest reading of the network, says when it is old, and drops confirmation on a mismatch", async () => {
    const detail = { authRequired: false, authRevocable: true, authImmutable: false, authClawbackEnabled: true, canMintMore: true };
    const read = (at: Date, state = "OK"): Fake => ({ readings: { [`${USDC} ISSUER_FLAGS`]: { state, detail, value: null, at } } });
    const now = await coin("USDC?", "USDC", read(ago(3_600)));
    expect(now.body.powers).toEqual({ words: "Its issuer can freeze it in an account, can take it back, can make more, and can change these powers.", checkedOn: ago(3_600).toISOString() });
    const old = await coin("USDC?", "USDC", read(ago(3 * 86_400)));
    expect(old.body.powers.words).toContain("Not read from the network since then.");
    const never = await coin("USDC?", "USDC");
    expect(never.body.powers.words).toBe("Its issuer can freeze it in an account, cannot take it back, can make more, and can change these powers. From Sync's review, not read from the network.");
    const mismatch = await coin(`USDC:${ISSUER}`, `USDC:${ISSUER}`, read(ago(3_600), "UNVERIFIED"));
    expect(mismatch.body.issuer).toBe("Not confirmed: the issuer's account and its website did not match at the last reading.");
  });

  it("says how far USDC is from one dollar, and not known without a price", async () => {
    const under = await coin("USDC?", "USDC", fresh(99_979_999_999_999n, USDC));
    expect(under.body.price).toMatch(/^0\.9997 US dollars:/);
    expect(under.body.moves).toBe("Meant to stay at 1 US dollar; now 0.03% under. During the Silicon Valley Bank failure in March 2023, USDC traded as low as about 0.86 USD.");
    expect((await coin("USDC?", "USDC")).body.moves).toContain("how far it is from that now is not known.");
  });

  it("says when daily prices stopped, and nothing of a year's swings from under 300 of its days", async () => {
    const stopped = series(400, () => 1_000_000n).slice(0, 350);
    expect((await coin("XLM?", "XLM", { days: stopped })).body.moves).toContain(`Daily prices are known only up to 5 November 2026.`);
    expect((await coin("XLM?", "XLM", { days: series(299, () => 1_000_000n) })).body.moves).toBe("Not known: Sync has prices for only 299 of the last 365 days.");
    expect((await coin("XLM?", "XLM", { days: series(300, () => 1_000_000n) })).body.moves).toBe("No fall from a high in the time Sync has.");
  });

  it("puts the rest behind More, with no link in it", async () => {
    const card = await coin("USDC?", "USDC");
    expect(card.body.more.join(" ")).toContain(`Issuer address on record: ${ISSUER}, not confirmed yet.`);
    expect(card.body.more).toContain("Largest holders: not known.");
    expect(JSON.stringify(card)).not.toMatch(/https?:|www\./);
  });
});

describe("the mood card", () => {
  const card = (mood: Fake["mood"]) => whole(moodCard(mood ?? null, NOW)) as Extract<Card, { type: "MOOD" }>;

  it.each([[0, "extreme fear"], [25, "extreme fear"], [26, "fear"], [46, "fear"], [47, "neutral"], [54, "neutral"], [55, "greed"], [75, "greed"], [76, "extreme greed"], [100, "extreme greed"]])(
    "calls %i %s by our own table", (value, word) => {
      expect(card({ day: "2026-12-26", value }).body.figure).toBe(`${value} of 100, "${word}"`);
    });

  it("dates the figure by its own day and credits who publishes it", () => {
    const made = card({ day: "2026-12-25", value: 20 });
    expect(made).toMatchObject({ net: "Real market", title: "The market's mood", source: { words: "Alternative.me, the crypto fear and greed figure", at: "2026-12-25T00:00:00.000Z" } });
  });

  it.each([["two days old", "2026-12-24"], ["from a day still to come", "2026-12-29"]])("shows no figure when it is %s", (_name, day) => {
    expect(card({ day, value: 80 }).body.figure).toBe("not known");
  });

  it("shows no figure and says so when none is held", () => {
    const made = card(null);
    expect(made.body.figure).toBe("not known");
    expect(made.source.words).toBe("Alternative.me: Sync holds no figure");
  });
});

/* ---- a second calculation, in exact fractions ---- */

interface Fraction { n: bigint; d: bigint }
const frac = (n: bigint, d = 1n): Fraction => (d < 0n ? { n: -n, d: -d } : { n, d });
const add = (a: Fraction, b: Fraction) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Fraction, b: Fraction) => add(a, frac(-b.n, b.d));
const mul = (a: Fraction, b: Fraction) => frac(a.n * b.n, a.d * b.d);
const div = (a: Fraction, b: Fraction) => frac(a.n * b.d, a.d * b.n);
const less = (a: Fraction, b: Fraction) => a.n * b.d < b.n * a.d;

/** End value and worst fall of `amount`, `cash` kept (in ten thousandths), the rest in the coin. */
function second(days: DayRecord[], amount: bigint, cashBps: bigint) {
  const used = days.filter((d) => d.state === "OK");
  // Money is whole atoms: what goes into the coin is rounded down once, and the rest stays cash.
  const put = (amount * (10_000n - cashBps)) / 10_000n;
  const coins = div(frac(put), frac(used[0]!.price!));
  const cash = frac(amount - put);
  let high = frac(0n);
  let worst = frac(0n);
  for (const d of used) {
    const value = add(cash, mul(coins, frac(d.price!)));
    if (less(high, value)) high = value;
    const fall = div(sub(value, high), high);
    if (less(fall, worst)) worst = fall;
  }
  const end = add(cash, mul(coins, frac(used.at(-1)!.price!)));
  return { end: end.n / end.d, worst };
}
/** A loss rounded up to a hundredth of a percent, as "12.34%". */
const lossOf = (fall: Fraction) => percent((-fall.n * 10_000n + fall.d - 1n) / fall.d);
const percent = (bps: bigint) => `${bps / 100n}${bps % 100n === 0n ? "" : `.${String(bps % 100n).padStart(2, "0").replace(/0$/, "")}`}%`;
const cents = (atoms: bigint) => `${atoms / 10_000_000n}.${String((atoms / 100_000n) % 100n).padStart(2, "0")}`;

const ask = (more: Partial<LookAsk> = {}): LookAsk => ({ what: "KEEP_CASH", coin: "XLM", amount: null, share: { bps: 3000, words: "30%" }, span: { days: 365, words: "ONE_YEAR" }, ...more });
function look(days: DayRecord[], more: Partial<LookAsk> = {}) {
  const made = lookBackCard(days, ask(more), NOW);
  if (!made.ok) return { code: made.code, card: undefined };
  return { code: null, card: whole(made.draft) as Extract<Card, { type: "LOOK_BACK" }> };
}
/** Wavy and uneven, so that no figure comes out round. */
const wavy = (i: number) => 900_001n + BigInt((i * 7919) % 613) * 1_733n + BigInt(Math.abs((i % 90) - 45)) * 9_001n;

describe("the look back", () => {
  it("agrees with a second calculation in exact fractions", () => {
    const days = series(365, wavy, (i) => (i === 40 ? { state: "DISPUTED", sources: 1 } : i % 97 === 3 ? { sources: 1 } : {}));
    for (const cash of [0, 3000, 9999, 10_000]) {
      for (const atoms of [1_000_000_000n, 1_234_567n, 987_654_321_012n]) {
        const card = look(days, { share: { bps: cash, words: "" }, amount: atoms === 1_000_000_000n ? null : { atoms: String(atoms), coin: null, words: "" } }).card!;
        const check = second(days, atoms, BigInt(cash));
        const all = second(days, atoms, 0n);
        expect(card.body.result).toContain(`would have been worth ${cents(check.end)} USDC`);
        expect(card.body.worst).toContain(check.worst.n === 0n ? "Never below" : `Worst on the way: ${lossOf(check.worst)} down`);
        // With nothing kept in cash the result is already that.
        expect(card.body.beside.join(" ").includes(`All in XLM: ${cents(all.end)} USDC`)).toBe(cash > 0);
      }
    }
  });

  it("says the worst, the end, doing nothing, the costs left out and what was left out", () => {
    const days = series(400, (i) => (i === 200 ? 2_000_000n : i === 250 ? 800_000n : 1_000_000n),
      (i) => (i === 100 ? { state: "DISPUTED", sources: 1 } : i === 101 ? { state: "MISSING", price: null } : i === 300 ? { corrected: true } : i === 301 ? { sources: 1 } : {}));
    const { card } = look(days);
    expect(card).toMatchObject({ net: "Real market", title: "If some had been kept in cash", body: { coin: "XLM", banner: "What happened, not what will happen." } });
    expect(card!.body.asked).toBe("100.00 USDC as an example, not your group's money: 30% kept as cash, the rest in XLM, over the last 365 days.");
    expect(card!.body.worst).toMatch(/^Worst on the way: 49\.42% down from its high on 9 June 2026, reached on 29 July 2026\. Not back since\.$/);
    expect(card!.body.beside[0]).toBe("Do nothing: 100.00 USDC stays 100.00 USDC.");
    expect(card!.body.costs).toBe("No cost of buying or selling is counted, and nothing is added for lending.");
    expect(card!.body.leftOut).toBe("Left out: 1 day with no price, 1 disputed. 1 day used rests on one source only. 1 day used was corrected after it was first read.");
    expect(card!.source.oneSource).toBe(true);
  });

  it("names its own title for how bad it got, and keeps nothing in cash unless a share is said", () => {
    const { card } = look(flat(), { what: "HOW_BAD", share: null, amount: { atoms: "2500000000", coin: "USDC", words: "250 USDC" } });
    expect(card!.title).toBe("How bad it got");
    expect(card!.body.asked).toBe("250.00 USDC, all of it in XLM, over the last 365 days.");
    expect(card!.body.worst).toContain("60% down");
    expect(card!.body.beside).toEqual(["Do nothing: 250.00 USDC stays 250.00 USDC."]);
  });

  it("says how far the prices go when the record stopped, and when it is shorter than asked", () => {
    const stopped = series(200, wavy).slice(0, 150);
    const { card } = look(stopped);
    expect(card!.body.data).toContain("Prices are known only up to 5 November 2026.");
    expect(card!.body.data).toContain("Sync has less than the time asked.");
    expect(card!.body.result).toMatch(/^On 5 November 2026 /);
  });

  it("gives no figure from too few days or an empty record, and says which", () => {
    for (const days of [series(40, wavy), []]) {
      const { card } = look(days);
      expect(card!.body.result).toBe(`Not known: Sync has ${days.length} days of prices for that time and needs 90.`);
      expect(card!.body.worst).toBe("The worst stretch is not known.");
      expect(card!.body.beside).toEqual([]);
    }
  });

  it("treats a day kept at another scale as no price, never as one", () => {
    const days = series(365, wavy, (i) => (i === 5 ? { decimals: 14, price: 1n } : {}));
    expect(look(days).card!.body.leftOut).toContain("1 day with no price");
  });

  it("refuses what it has no record for, and a share that was not said", () => {
    expect(look(flat(), { coin: "USDC" }).code).toBe("NOT_OFFERED");
    expect(look(flat(), { amount: { atoms: "100", coin: "XLM", words: "" } }).code).toBe("OUT_OF_RANGE");
    expect(look(flat(), { share: null }).code).toBe("NOT_YOUR_WORDS");
    expect(look(flat(), { amount: { atoms: "0", coin: null, words: "" } }).code).toBe("OUT_OF_RANGE");
  });

  it("forecasts nothing", () => {
    const { card } = look(series(365, wavy));
    expect(JSON.stringify(card!.body)).not.toMatch(/\b(will|expect|likely|should|forecast)\b(?!\s+happen)/i);
  });
});

/* ---- our tables only ---- */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** Every module a file pulls in when it runs: types are left out. */
function reached(entry: string): { files: Set<string>; outside: Set<string> } {
  const files = new Set<string>();
  const outside = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[\w*{}\s,]*?\sfrom\s+)?["']([^"']+)["']/gm)) {
      const [, typeOnly, name] = m as unknown as [string, string | undefined, string];
      if (typeOnly) continue;
      if (name.startsWith(".")) visit(resolve(dirname(file), name));
      else if (name.startsWith("@sync-stellar/")) {
        const [, pkg, ...rest] = name.split("/");
        const dir = resolve(ROOT, "packages", pkg!);
        const { exports } = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as { exports: Record<string, string> };
        visit(resolve(dir, exports[rest.length ? `./${rest.join("/")}` : "."]!));
      } else outside.add(name);
    }
  };
  visit(entry);
  return { files, outside };
}

describe("our tables only", () => {
  it.each(["coins", "mood", "look-back", "market-records"])("%s pulls in no network client", (name) => {
    const { files, outside } = reached(resolve(ROOT, `apps/api/src/assistant/${name}.ts`));
    expect([...outside].filter((o) => !["zod", "pg", "node:crypto"].includes(o))).toEqual([]);
    expect([...files].filter((f) => /market-reader|chain-stellar|request\.ts|\/pool\.ts$/.test(f))).toEqual([]);
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/\bfetch\(|new WebSocket/);
  });
});
