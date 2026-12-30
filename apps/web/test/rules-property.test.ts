/**
 * LOCAL_UNIT. Over random pairs of rules: every signed value that differs is said on the card of a proposal or stands
 * behind "Something else changes", and whatever lets the agent move, pay, lend or price more is marked risky. The
 * generator is seeded, so a failure names a pair that can be made again.
 */
import { describe, expect, it } from "vitest";
import vectors from "../../../packages/mandate/vectors/asset-params.json" with { type: "json" };
import { decodeParams, fromHex, type AssetParams } from "../src/lib/asset-groups-params.ts";
import { changes, NO_TERMS_HASH, SOMETHING_ELSE } from "../src/views/group/decisions-tab/plain.ts";

type Random = <T>(from: readonly T[]) => T;
function seeded(seed: number): Random {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (from) => from[Math.floor(next() * from.length)]!;
}

const DAY = 86_400n;
const BASE = decodeParams(fromHex(vectors.valid.find((v) => v.name === "mixed-priced-on-recommended-caps")!.xdrHex));
/** Addresses that differ at both ends, where the short form shows them. */
const ADDRESSES = ["A", "B", "D", "E"].map((l) => `C${l.repeat(55)}`);
const AMOUNTS = [0n, 0n, 1n, 2n, 50n, 90n, 100n, 101n, 1000n].map((n) => n * 10_000_000n);
const BPS = [0, 1, 100, 200, 5000, 10_000];
/** Whole days and not: a day and an hour, a day and a half, and one that is no whole number of hours. */
const PERIODS = [DAY, DAY + 3_600n, DAY + DAY / 2n, DAY + 1n, 2n * DAY, 27n * DAY, 29n * DAY, 30n * DAY, 90n * DAY];
const TIMES = [2_000_000_000n, 2_000_000_060n, 2_030_000_000n];
const HASHES = [NO_TERMS_HASH, "ab".repeat(32), "cd".repeat(32)];

const some = <T>(pick: Random, list: readonly T[]): T[] => list.filter(() => pick([true, false]));
const limits = (pick: Random) => ({
  maxAction: pick(AMOUNTS), maxPeriodSpend: pick(AMOUNTS), agentBudget: pick(AMOUNTS), minLiquidBps: pick(BPS), expenseMaxOp: pick(AMOUNTS), expenseMaxPeriod: pick(AMOUNTS),
});
const cap = (pick: Random) => ({ bps: pick(BPS), amount: pick(AMOUNTS) });

/** A whole set of rules with every value free. They need not be rules the contract would take. */
function anyRules(pick: Random): AssetParams {
  const expiresAt = pick(TIMES);
  return {
    schema: pick([1, 1, 1, 2]) as 1, version: pick([1, 2, 3]), groupId: pick(["11", "22"]).repeat(32), networkId: pick(["33", "44"]).repeat(32),
    vault: pick(ADDRESSES), authority: pick(ADDRESSES), mode: pick(["MIXED", "MIXED", "MIXED", "USDC_ONLY", "XLM_ONLY"] as const), usdc: pick(ADDRESSES), xlm: pick(ADDRESSES),
    members: some(pick, ADDRESSES), assets: [limits(pick), limits(pick)],
    pools: some(pick, [0, 1, 2]).map((i) => ({ pool: ADDRESSES[i]!, asset: pick([0, 1] as const), wasmHash: pick(["55", "66"]).repeat(32), maxExposureBps: pick(BPS) })),
    price: [{
      reflectorMaxAge: pick([60n, 600n]), xlmMaxAge: pick([60n, 14_400n]), usdcMaxAge: pick([60n, 90_000n]), maxDivergenceBps: pick(BPS), haircutBps: pick(BPS),
      minRate: pick([1n, 500_000n]), maxRate: pick([50_000_000n, 90_000_000n]), pricedDeposit: pick([true, false]), op: cap(pick), member: cap(pick), period: cap(pick),
      lifeBps: pick(BPS), xlmMinBps: pick(BPS), xlmMaxBps: pick(BPS),
    }],
    expensePayee: pick([[], [ADDRESSES[0]!], [ADDRESSES[1]!]]), periodSecs: pick(PERIODS), agent: pick(ADDRESSES), agentExpiresAt: pick([expiresAt, pick(TIMES)]),
    approvalDeadline: pick(TIMES), expiresAt, termsHash: pick(HASHES),
  };
}

/** Every value in a set of rules, by name; a list is one value for its length and one for each entry's parts. */
function values(of: unknown, path = "", into = new Map<string, string>()): Map<string, string> {
  if (of === null || typeof of !== "object") return into.set(path, String(of));
  if (Array.isArray(of)) into.set(`${path}.length`, String(of.length));
  for (const [key, inner] of Object.entries(of)) values(inner, path ? `${path}.${key}` : key, into);
  return into;
}

/** `after` with one of its top values, or one limit or price value, put back to what `before` has. */
function parts(before: AssetParams, after: AssetParams): [name: string, without: AssetParams][] {
  const out: [string, AssetParams][] = [];
  const differs = (a: unknown, b: unknown) => JSON.stringify([...values(a)]) !== JSON.stringify([...values(b)]);
  for (const key of Object.keys(after) as (keyof AssetParams)[]) {
    if (key === "assets" || key === "price") continue;
    if (differs(before[key], after[key])) out.push([key, { ...after, [key]: before[key] }]);
  }
  for (const i of [0, 1] as const) {
    for (const key of Object.keys(after.assets[i]) as (keyof AssetParams["assets"][number])[]) {
      if (before.assets[i][key] === after.assets[i][key]) continue;
      const assets: AssetParams["assets"] = [{ ...after.assets[0] }, { ...after.assets[1] }];
      assets[i] = { ...assets[i], [key]: before.assets[i][key] };
      out.push([`assets.${i}.${key}`, { ...after, assets }]);
    }
  }
  const [p, q] = [before.price[0]!, after.price[0]!];
  for (const key of Object.keys(q) as (keyof typeof q)[]) {
    if (differs(p[key], q[key])) out.push([`price.${key}`, { ...after, price: [{ ...q, [key]: p[key] }] }]);
  }
  return out;
}

/** `before` with just the one value of `after` that `name` names. */
function onlyOne(before: AssetParams, after: AssetParams, name: string): AssetParams {
  const [top, i, key] = name.split(".") as [keyof AssetParams, string, string];
  if (top === "assets") {
    const assets: AssetParams["assets"] = [{ ...before.assets[0] }, { ...before.assets[1] }];
    const at = Number(i) as 0 | 1;
    assets[at] = { ...assets[at], [key]: after.assets[at][key as "maxAction"] };
    return { ...before, assets };
  }
  if (top === "price") return { ...before, price: [{ ...before.price[0]!, [i]: after.price[0]![i as "lifeBps"] }] };
  return { ...before, [top]: after[top] };
}

/** The card says these itself, beside the lines: when to sign by and when the new rules end. */
const ON_THE_CARD = new Set(["version", "approvalDeadline", "expiresAt"]);
const card = (before: AssetParams, after: AssetParams) => changes(before, after, (a) => a);
/** What differs and is said by no line: taking it back changes nothing the card says. */
function unsaid(before: AssetParams, after: AssetParams): string[] {
  const found = card(before, after);
  if (found.some((c) => c.label === SOMETHING_ELSE.label)) return [];
  const all = JSON.stringify(found);
  // An agent that ends with the rules, before and after, ends when the card says the new rules do.
  const follows = before.agentExpiresAt === before.expiresAt && after.agentExpiresAt === after.expiresAt;
  return parts(before, after).filter(([name, without]) => !ON_THE_CARD.has(name) && !(follows && name === "agentExpiresAt") && JSON.stringify(card(before, without)) === all)
    .map(([name]) => name);
}

const lowest = (...of: bigint[]) => of.reduce((a, b) => (a < b ? a : b));
const COIN = { USDC_ONLY: [0], XLM_ONLY: [1], MIXED: [0, 1], EURC_ONLY: [0] } as const;
/**
 * What the agent may do, in numbers that only ever grow with more power. Written from the contract, not from the card:
 * a limit for a period starts again when the period is over, so a stretch of time can hold two full ones close together.
 */
function powers(p: AssetParams): Map<string, bigint> {
  const out = new Map<string, bigint>();
  let acts = false;
  for (const i of COIN[p.mode]) {
    const l = p.assets[i];
    const may = l.maxAction > 0n && l.maxPeriodSpend > 0n && l.agentBudget > 0n;
    if (!may) continue;
    const pools = p.pools.filter((r) => r.asset === i && r.maxExposureBps > 0);
    const pays = p.expensePayee[0] && l.expenseMaxOp > 0n && l.expenseMaxPeriod > 0n;
    if (!pools.length && !pays) continue;
    acts = true;
    for (const t of [1n, DAY, 2n * DAY, 27n * DAY, 29n * DAY, 30n * DAY, 60n * DAY, 90n * DAY, 365n * DAY]) {
      const within = (limit: bigint) => lowest(l.agentBudget, limit * (t / p.periodSecs + 2n));
      out.set(`moves ${i} in ${t}`, within(l.maxPeriodSpend));
      if (pays) out.set(`pays ${i} in ${t} to ${p.expensePayee[0]}`, within(lowest(l.expenseMaxPeriod, l.maxPeriodSpend)));
    }
    out.set(`moves ${i} at once`, lowest(l.maxAction, l.maxPeriodSpend, l.agentBudget));
    if (pays) out.set(`pays ${i} at once to ${p.expensePayee[0]}`, lowest(l.expenseMaxOp, l.expenseMaxPeriod, l.maxAction, l.maxPeriodSpend, l.agentBudget));
    for (const r of pools) {
      out.set(`lends ${i} to ${r.pool} running ${r.wasmHash}`, BigInt(r.maxExposureBps));
      out.set(`may leave of ${i} out of cash`, BigInt(10_000 - l.minLiquidBps));
    }
  }
  const price = p.price[0];
  if (p.mode === "MIXED" && price?.pricedDeposit) {
    for (const [name, c] of [["one addition", price.op], ["one member", price.member], ["everyone", price.period]] as const) {
      out.set(`priced ${name}, share`, BigInt(c.bps));
      out.set(`priced ${name}, amount`, c.amount);
    }
    out.set("priced over the life", BigInt(price.lifeBps));
    acts = true;
  }
  if (acts) out.set("until", p.expiresAt);
  return out;
}
const raises = (before: AssetParams, after: AssetParams): string[] => {
  const was = powers(before);
  return [...powers(after)].filter(([name, much]) => much > (was.get(name) ?? 0n)).map(([name]) => name);
};

/** Most pairs differ in a few values, where one line has to carry them; some in nearly all. */
function pair(seed: number): [AssetParams, AssetParams] {
  const pick = seeded(seed);
  const before = anyRules(pick);
  const other = anyRules(pick);
  const share = pick([1, 1, 3, 10]);
  const mix = <T>(a: T, b: T): T => (pick(Array.from({ length: 10 }, (_, i) => i < share)) ? b : a);
  const each = <T extends object>(a: T, b: T): T => Object.fromEntries(Object.keys(a).map((k) => [k, mix(a[k as keyof T], b[k as keyof T])])) as T;
  // A renewal usually moves the agent's end with the rules' end.
  const after: AssetParams = {
    ...each(before, other),
    assets: [each(before.assets[0], other.assets[0]), each(before.assets[1], other.assets[1])],
    price: [each(before.price[0]!, other.price[0]!)],
  };
  // The same pools may come back in another order, and nothing else about them.
  const pools = pick([true, false, false, false]) ? [...after.pools].reverse() : after.pools;
  return [before, { ...after, pools, ...(pick([true, false]) && before.agentExpiresAt === before.expiresAt ? { agentExpiresAt: after.expiresAt } : {}) }];
}

const PAIRS = Array.from({ length: 3000 }, (_, seed) => pair(seed + 1));

describe("the card of a proposal, over random pairs of rules", () => {
  it("is given pairs that differ in every value the rules hold", () => {
    const reached = new Set(PAIRS.flatMap(([a, b]) => {
      const was = values(a);
      return [...values(b)].filter(([name, value]) => was.get(name) !== value).map(([name]) => name.replace(/^(members|pools)\.\d+/, "$1.0").replace(/^expensePayee\.\d+/, "expensePayee.0"));
    }));
    const every = [...values(BASE).keys(), "expensePayee.0"].map((n) => n.replace(/^(members|pools)\.\d+/, "$1.0"));
    expect([...new Set(every)].filter((name) => !reached.has(name) && name !== "price.length" && name !== "assets.length")).toEqual([]);
  });

  it("says that something else changes where the pools only come back in another order", () => {
    const reordered = PAIRS.map(([a]) => a).filter((a) => a.pools.length > 1);
    expect(reordered.length).toBeGreaterThan(100);
    const missed = reordered.filter((a) => !card(a, { ...a, pools: [...a.pools].reverse() }).some((c) => c.label === SOMETHING_ELSE.label && c.risk));
    expect(missed).toEqual([]);
  });

  it("says a period in days or hours, never as a row of seconds, where it can", () => {
    const said = PAIRS.flatMap(([a, b]) => card(a, b)).map((c) => `${c.title} | ${c.label} | ${c.from} | ${c.to}`);
    // 86 401 seconds has no shorter name; 25 and 36 hours have one.
    expect(said.filter((line) => /(?<![\d,])(90000|129600) seconds/.test(line)).slice(0, 5)).toEqual([]);
    expect(said.some((line) => line.includes("25 hours"))).toBe(true);
  });

  it("says every value that differs, or that something else changes", () => {
    const missed = PAIRS.flatMap(([a, b], i) => unsaid(a, b).map((name) => `pair ${i + 1}: ${name}`));
    expect(missed.slice(0, 10)).toEqual([]);
  });

  it("is given enough pairs where one value alone gives more", () => {
    const by = new Set(PAIRS.flatMap(([a, b]) => parts(a, b).map(([name]) => name).filter((name) => raises(a, onlyOne(a, b, name)).length)));
    expect([...by].sort()).toEqual(expect.arrayContaining([
      "assets.0.agentBudget", "assets.0.expenseMaxOp", "assets.0.expenseMaxPeriod", "assets.0.maxAction", "assets.0.maxPeriodSpend", "assets.0.minLiquidBps",
      "expensePayee", "expiresAt", "periodSecs", "pools", "price.lifeBps", "price.member", "price.op", "price.period", "price.pricedDeposit",
    ]));
  });

  it("marks as risky whatever gives the agent or adding at a price more", () => {
    const missed = PAIRS.flatMap(([a, b], i) => {
      // The whole proposal, and each of its values alone, which no other line can cover for.
      const alone = parts(a, b).map(([name]) => [name, a, onlyOne(a, b, name)] as const);
      return [["all", a, b] as const, ...alone].flatMap(([name, x, y]) => (raises(x, y).length && !card(x, y).some((c) => c.risk) ? [`pair ${i + 1}, ${name}: ${raises(x, y)[0]}`] : []));
    });
    expect(missed.slice(0, 10)).toEqual([]);
  });
});
