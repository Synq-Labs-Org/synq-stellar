/**
 * The three cards about the real market through the real tool port, over rows written into the collector's tables:
 * switched off they do not exist, on they give the model a reference and a title, they change no row, the AI's own
 * database login cannot read the tables, and nothing of them can reach a sum, a form or an option.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { marketRecords } from "../../../apps/api/src/assistant/market-records.ts";
import { toolDefinitions } from "../../../apps/api/src/assistant/rules.ts";
import { readAnswer } from "../../../apps/web/src/lib/assistant.ts";
import { cardsInOrder } from "../../../packages/assistant/src/check/index.ts";
import {
  CARD_LOOKUPS, CARD_SWITCHES, NO_LOOKUPS, NO_RECORD, offeredTools, type Card, type CardLookupName, type Lookups, type ToolPlace,
} from "../../../packages/assistant/src/shapes/index.ts";
import { KNOWN_COINS } from "../../../packages/registry/src/known-coins.ts";
import { createWorld, type World } from "./world.ts";

const XLM = "stellar:native";
const USDC = KNOWN_COINS[1]!.id;
const HASH = "ab".repeat(32);
const COPY = `GB${"A".repeat(54)}`;
const ALL: Lookups = { cards: { ...CARD_SWITCHES, coin_facts: true, mood: true, look_back: true }, coinMarket: false };
const only = (name: CardLookupName): Lookups => ({ cards: { ...CARD_SWITCHES, [name]: true }, coinMarket: false });
const INPUTS = {
  coin_facts: { coin: "XLM" }, mood: {}, look_back: { what: "KEEP_CASH", coin: "XLM", amount: "NONE", share: "30%", span: "ONE_YEAR" },
} as const;
const ASKS = {
  coin_facts: "what is XLM?", mood: "what is the mood?", look_back: "what if we had kept 30% in cash, with our money?",
} as const;

let w: World;
beforeAll(async () => { w = await createWorld(); }, 180_000);
afterAll(async () => { await w?.close(); });
beforeEach(async () => {
  await w.pool.query("TRUNCATE coin_prices, coin_days, coin_reads, mood_days, market_source_health");
});

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
const price = (coin: string, value: string, seconds: number, more: { led?: string | null; state?: string } = {}) => w.pool.query(
  `INSERT INTO coin_prices (coin_id, network, source, value, decimals, source_at, ledger, rpc, state, raw_hash, led_by)
   VALUES ($1, 'MAIN', 'joined', $2, 14, $3, $4, 'two', $5, $6, $7)`,
  [coin, more.state ? null : value, ago(seconds), more.state ? null : 10, more.state ?? "OK", more.state ? null : HASH, more.led === undefined ? "reflector" : more.led]);
const health = (source: string, seconds: number, stale = 900) => w.pool.query(
  "INSERT INTO market_source_health (source, last_good_at, stale_after_secs) VALUES ($1, $2, $3)", [source, ago(seconds), stale]);
/** 320 days ending yesterday: 0.10 USDC, once 0.20, once 0.08. */
const days = () => w.pool.query(
  `INSERT INTO coin_days (coin_id, network, day, source, close, day_price, source_count, state, raw_hash)
   SELECT $1, 'MAIN', (now() AT TIME ZONE 'UTC')::date - n, 'horizon-dex', p, p, 2, 'OK', $2
   FROM (SELECT n, CASE n WHEN 100 THEN 2000000 WHEN 50 THEN 800000 ELSE 1000000 END AS p FROM generate_series(1, 320) n) d`, [XLM, HASH]);
const mood = (value: number, daysAgo = 0) => w.pool.query(
  "INSERT INTO mood_days (day, value, source, raw_hash) VALUES ((now() AT TIME ZONE 'UTC')::date - $1::int, $2, 'alternative.me', $3)", [daysAgo, value, HASH]);
async function fill() {
  await price(XLM, "11762000000000", 120);
  await price(USDC, "99990000000000", 120);
  await health("reflector", 120);
  await days();
  await mood(20);
}

async function turnFor(question: string, lookups: Lookups = ALL, place: ToolPlace = "GROUP") {
  return { ...await w.turn("alice", place, place === "PRIVATE" ? null : w.both.id, question), lookups };
}
type Turn = Awaited<ReturnType<typeof turnFor>>;
const made = (turn: Turn) => [...turn.cards!.values()];
const call = (turn: Turn, name: string, input: unknown, over: Parameters<World["call"]>[3] = {}) =>
  w.call(turn, name, input, { records: marketRecords(w.pool), ...over });
async function card<T extends Card["type"]>(name: CardLookupName, question: string = ASKS[name as keyof typeof ASKS], input: object = INPUTS[name as keyof typeof INPUTS]) {
  const turn = await turnFor(question);
  const result = await call(turn, name, input);
  return { turn, result, card: made(turn)[0] as Extract<Card, { type: T }> | undefined };
}

describe("switched off, a look-up does not exist", () => {
  it.each(["coin_facts", "mood", "look_back"] as const)("%s: not offered, not defined, not run", async (name) => {
    await fill();
    for (const place of ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"] as const) {
      expect(offeredTools(place)).not.toContain(name);
      expect(toolDefinitions(place, NO_LOOKUPS).map((t) => t.name)).not.toContain(name);
    }
    const off = await turnFor(ASKS[name], NO_LOOKUPS);
    expect(await call(off, name, INPUTS[name])).toMatchObject({ ok: false, code: "TOOL_UNKNOWN" });
    expect(made(off)).toEqual([]);
  });

  it("switching one on switches on no other", async () => {
    await fill();
    for (const on of ["coin_facts", "mood", "look_back"] as const) {
      expect(toolDefinitions("GROUP", only(on)).map((t) => t.name).filter((n) => (CARD_LOOKUPS as readonly string[]).includes(n))).toEqual([on]);
      for (const name of ["coin_facts", "mood", "look_back"] as const) {
        const turn = await turnFor(ASKS[name], only(on));
        expect((await call(turn, name, INPUTS[name])).ok, `${on} on, ${name} called`).toBe(on === name);
      }
    }
  });
});

describe("the cards through the tool port", () => {
  it("tells the model a reference, a type and a title, and nothing of the figures", async () => {
    await fill();
    for (const name of ["coin_facts", "mood", "look_back"] as const) {
      const { turn, result, card: one } = await card(name);
      expect(result).toEqual({
        ok: true, facts: [], messages: [], passages: [], people: [], draft: null, more: false,
        cards: [{ card: one!.ref, type: one!.type, title: one!.title }],
      });
      expect([...turn.names.facts.keys()]).toEqual([]);
    }
  });

  it("makes each card from the rows, and the web page takes it", async () => {
    await fill();
    const coin = (await card<"COIN">("coin_facts")).card!;
    expect(coin.body.price).toMatch(/^0\.1176 US dollars: Reflector's figure of \d+ \w+ \d{4}, \d\d:\d\d UTC, with another price feed within 1%\.$/);
    expect(coin.body.moves).toMatch(/^Worst fall in the time Sync has: 60% down, from /);
    const feeling = (await card<"MOOD">("mood")).card!;
    expect(feeling.body.figure).toBe('20 of 100, "extreme fear"');
    const past = (await card<"LOOK_BACK">("look_back")).card!;
    expect(past.body.asked).toContain("100.00 USDC as an example, not your group's money");
    expect(past.body.data).toContain("320 days");
    for (const one of [coin, feeling, past]) {
      const answer = { outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, cards: cardsInOrder([one], false) };
      expect(readAnswer(answer), one.type).not.toBeNull();
    }
  });

  it("gives two cards for a copy, and one fixed sentence for a coin with no record", async () => {
    await fill();
    const copy = await card("coin_facts", `is USDC:${COPY} safe?`, { coin: `USDC:${COPY}` });
    expect(made(copy.turn).map((c) => c.type)).toEqual(["COIN", "UNKNOWN_COIN"]);
    expect(copy.result).toMatchObject({ ok: true, cards: [{ type: "COIN" }, { type: "UNKNOWN_COIN" }] });
    const unknown = (await card<"UNKNOWN_COIN">("coin_facts", "what about DOGE?", { coin: "DOGE" })).card!;
    expect(unknown.body).toEqual({ says: NO_RECORD, address: null });
  });

  it("takes a coin's name in look-alike letters for no coin we know, whatever the model calls it", async () => {
    await fill();
    for (const said of ["UЅDC", "USDC", "not USDC: look-alike letters", "[not USDC: look-alike letters]"]) {
      const { card: only } = await card<"UNKNOWN_COIN">("coin_facts", "is the UЅDC coin the one we hold?", { coin: said });
      expect(only).toMatchObject({ type: "UNKNOWN_COIN", body: { says: NO_RECORD, address: null } });
    }
    expect((await card("coin_facts", "is UЅDC our USDC?", { coin: "USDC" })).card!.type).toBe("COIN");
    expect((await card("coin_facts", "is it the one we hold?", { coin: "USDC" })).result).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
  });

  it("finds the coin the asker typed in other capitals, and nothing the asker did not type", async () => {
    await fill();
    expect((await card("coin_facts", "whats xlm trading at", { coin: "XLM" })).card!.type).toBe("COIN");
    expect((await card("coin_facts", "is Usdc fine", { coin: "USDC" })).card!.type).toBe("COIN");
    expect((await card("coin_facts", "whats xlmoon trading at", { coin: "XLM" })).result).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
  });

  it("works in a private question too", async () => {
    await fill();
    const turn = await turnFor("what is the mood?", ALL, "PRIVATE");
    expect(await call(turn, "mood", {})).toMatchObject({ ok: true });
  });

  it("shows no mood unless the asker's own words ask for it", async () => {
    await fill();
    expect(await call(await turnFor("what is XLM?"), "mood", {})).toMatchObject({ ok: false, code: "NOT_YOUR_WORDS" });
  });

  it("stops at what one answer can show", async () => {
    await fill();
    const turn = await turnFor("what is XLM?");
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await call(turn, "coin_facts", { coin: "XLM" })).ok);
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(made(turn)).toHaveLength(5);
  });
});

describe("honest about what is not known", () => {
  it("says not known from empty tables, never a figure and never nought", async () => {
    const coin = (await card<"COIN">("coin_facts")).card!;
    expect(coin.body.price).toBe("Not known. Sync has no reading of it.");
    expect(coin.body.moves).toBe("Not known: Sync has prices for only 0 of the last 365 days.");
    expect((await card<"MOOD">("mood")).card!.body.figure).toBe("not known");
    expect((await card<"LOOK_BACK">("look_back")).card!.body.result).toBe("Not known: Sync has 0 days of prices for that time and needs 90.");
  });

  it("shows nothing old as now once the collector has stopped", async () => {
    await price(XLM, "11762000000000", 86_400);
    await health("reflector", 86_400);
    await mood(90, 3);
    const coin = (await card<"COIN">("coin_facts")).card!;
    expect(coin.body.price).toMatch(/^Not known now\. Last good reading: /);
    expect(JSON.stringify(coin)).not.toContain("0.1176");
    const feeling = (await card<"MOOD">("mood")).card!;
    expect(feeling.body.figure).toBe("not known");
  });

  it("goes by the records' time when our own clock runs behind", async () => {
    await price(XLM, "11762000000000", 2_000);
    await health("reflector", 0);
    const turn = await turnFor("what is XLM?");
    await call(turn, "coin_facts", { coin: "XLM" }, { now: () => ago(3_600) });
    expect((made(turn)[0] as Extract<Card, { type: "COIN" }>).body.price).toMatch(/^Not known now\./);
  });

  it("takes the newest revision of a day, and says that it was corrected", async () => {
    await days();
    await w.pool.query(
      `INSERT INTO coin_days (coin_id, network, day, source, revision, close, day_price, source_count, state, reason, raw_hash)
       VALUES ($1, 'MAIN', (now() AT TIME ZONE 'UTC')::date - 1, 'horizon-dex', 2, 500000, 500000, 2, 'OK', 'HORIZON_REVISION', $2)`, [XLM, HASH]);
    const past = (await card<"LOOK_BACK">("look_back", "how bad did it get with 100 USDC?",
      { what: "HOW_BAD", coin: "XLM", amount: "100 USDC", share: "NONE", span: "ALL" })).card!;
    expect(past.body.result).toContain("worth 50.00 USDC");
    expect(past.body.leftOut).toContain("1 day used was corrected after it was first read.");
  });

  it("says a part is not set up when the server has no records to read", async () => {
    const turn = await turnFor("what is XLM?");
    expect(await w.call(turn, "coin_facts", { coin: "XLM" })).toMatchObject({ ok: false, code: "NOT_SET_UP" });
  });

  it("refuses, rather than guesses, when the database fails", async () => {
    const turn = await turnFor("what is XLM?");
    const broken = { ...marketRecords(w.pool), price: async () => { throw new Error("secret detail of the database"); } };
    expect(await call(turn, "coin_facts", { coin: "XLM" }, { records: broken })).toEqual({ ok: false, code: "READ_UNAVAILABLE", say: expect.any(String) });
    expect(made(turn)).toEqual([]);
  });
});

describe("dead ends", () => {
  it("changes no row of any table", async () => {
    await fill();
    await turnFor("what is XLM?");
    const before = await w.tables();
    for (const name of ["coin_facts", "mood", "look_back"] as const) {
      const turn = await turnFor(ASKS[name]);
      const settled = await w.tables();
      expect((await call(turn, name, INPUTS[name])).ok).toBe(true);
      expect(await w.tables()).toEqual(settled);
    }
    expect(Object.keys(before)).toContain("public.coin_prices");
  });

  it("gives the AI's own database login no right to read them", async () => {
    await fill();
    for (const table of ["coin_prices", "coin_days", "coin_reads", "mood_days", "market_source_health", "market_switches"]) {
      await expect(w.db.ai.query(`SELECT * FROM ${table}`), table).rejects.toThrow("permission denied");
    }
  });

  it("keeps the mood apart from options and drafts, whichever came first", async () => {
    await fill();
    const first = await turnFor("what is the mood, and what can we do with our money?", { cards: { ...ALL.cards, money_options: true }, coinMarket: false });
    expect((await call(first, "mood", {})).ok).toBe(true);
    expect(await call(first, "money_options", { coin: "USDC", days: "NONE", cash: "NONE" })).toMatchObject({ ok: false, code: "NOT_OFFERED" });
    for (const type of ["OPTIONS", "DRAFT"]) {
      const turn = await turnFor("what is the mood?");
      turn.cards!.set("card_x" as never, { type } as never);
      expect(await call(turn, "mood", {}), type).toMatchObject({ ok: false, code: "NOT_OFFERED" });
    }
  });

  it("gives no other tool a figure to take up", async () => {
    await fill();
    const turn = await turnFor("what is the mood and what is XLM? add 20 to it");
    await call(turn, "mood", {});
    await call(turn, "coin_facts", { coin: "XLM" });
    expect(made(turn)).toHaveLength(2);
    for (const one of made(turn)) {
      const operand = { from: "FACT", words: "", fact: one.ref };
      expect((await call(turn, "work_out", { sum: { do: "ADD", amounts: [operand, { from: "QUESTION", words: "20", fact: "" }] } })).ok).toBe(false);
      expect((await call(turn, "preview", { preview: { kind: "DEPOSIT", coin: "USDC", amount: operand } })).ok).toBe(false);
      expect((await call(turn, "open_screen", { target: "SWAP", draft: one.ref })).ok).toBe(false);
    }
    // Nor do their words count as the asker's: a price that stands on a card is no figure of the question.
    expect((await call(turn, "work_out", { sum: { do: "SPLIT", total: { from: "QUESTION", words: "0.1176", fact: "" }, ways: { from: "QUESTION", words: "20", fact: "" } } })).ok).toBe(false);
  });

  it("stores nobody's name, group or question beside a reading", async () => {
    await fill();
    await card("coin_facts", "what is XLM? tell no one it was me");
    const res = await w.pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name IN ('coin_prices','coin_days','coin_reads','mood_days','market_source_health')");
    expect(res.rows.map((r) => r.column_name).filter((c) => /user|group|asker|question|name/.test(c))).toEqual([]);
  });
});
