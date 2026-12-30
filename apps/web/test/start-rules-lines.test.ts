/** The few lines read before signing: shorter than the signed rules, never milder. Random first rules, many of them. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { grouped } from "../src/lib/amount.ts";
import { COINS, coinsOf, type Coin, type Mode } from "../src/lib/asset-groups.ts";
import type { AssetParams } from "../src/lib/asset-groups-params.ts";
import { NO_TERMS_TEXT } from "../src/lib/asset-groups-terms.ts";
import { ruleSections } from "../src/lib/asset-groups-rules.ts";
import { dateTime } from "../src/lib/network.ts";
import { agreedRows } from "../src/views/group/decisions-tab/plain.ts";
import { ruleLines, shownOfParams } from "../src/views/group/start/words.ts";

const NONE_HASH = createHash("sha256").update(NO_TERMS_TEXT).digest("hex");
const PAYEE = `G${"A".repeat(51)}PAYE`;

/** The same rules on every run: a plain linear congruential generator. */
let seed = 7;
const random = (below: number): number => (seed = (seed * 48_271) % 2_147_483_647) % below;
const pick = <T>(...of: T[]): T => of[random(of.length)]!;
const amount = () => pick(0n, 0n, 30_000_000n, 70_000_000n, 1_200_000_000n, 9_000_000_000n);

function rules(): AssetParams {
  const mode = pick<Mode>("USDC_ONLY", "XLM_ONLY", "MIXED");
  const limits = (c: Coin) => (coinsOf(mode).includes(c)
    ? { maxAction: amount(), maxPeriodSpend: amount(), agentBudget: amount(), minLiquidBps: pick(0, 1_000, 5_000), expenseMaxOp: amount(), expenseMaxPeriod: amount() }
    : { maxAction: 0n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n });
  const pools = coinsOf(mode).flatMap((c) => (random(2) ? [{ pool: `C${c}`.padEnd(56, "A"), asset: COINS.indexOf(c) as 0 | 1, wasmHash: "ab".repeat(32), maxExposureBps: pick(500, 2_500, 9_000) }] : []));
  const cap = { bps: 100, amount: 10_000_000n };
  return {
    mode, assets: [limits("USDC"), limits("XLM")], pools, expensePayee: random(2) ? [PAYEE] : [],
    periodSecs: pick(86_400n, 7n * 86_400n, 30n * 86_400n, 3_600n), expiresAt: BigInt(1_800_000_000 + random(1_000_000)),
    price: random(3) ? [{ pricedDeposit: !random(2), period: { ...cap, bps: pick(100, 500) }, lifeBps: pick(1_000, 2_500), op: cap, member: cap }] : [],
    termsHash: random(2) ? NONE_HASH : "cd".repeat(32),
  } as unknown as AssetParams;
}

/** What the signed bytes give the agent and the members, worked out here as the contract counts it. */
function check(p: AssetParams): void {
  const lines = ruleLines(shownOfParams(p)).map((l) => l.text);
  const all = lines.join("\n");
  const context = () => `${all}\n${JSON.stringify(p, (_, v) => (typeof v === "bigint" ? String(v) : v))}`;
  const each = p.periodSecs === 86_400n ? "a day" : p.periodSecs % 86_400n === 0n ? `in ${p.periodSecs / 86_400n} days` : p.periodSecs === 3_600n ? "in 1 hour" : `in ${p.periodSecs} seconds`;
  const bps = (n: number) => `${n / 100}%`;
  const moves = coinsOf(p.mode).filter((c) => { const l = p.assets[COINS.indexOf(c)]!; return l.maxAction > 0n && l.maxPeriodSpend > 0n && l.agentBudget > 0n; });
  const paid: Coin[] = [];
  for (const coin of coinsOf(p.mode)) {
    const l = p.assets[COINS.indexOf(coin)]!;
    const lent = p.pools.filter((r) => r.asset === COINS.indexOf(coin)).reduce((t, r) => t + r.maxExposureBps, 0);
    const move = `At most ${grouped(l.maxAction)} ${coin} at once, ${grouped(l.maxPeriodSpend)} ${each}, ${grouped(l.agentBudget)} while these rules last`;
    expect(lines.includes(move), context()).toBe(moves.includes(coin));
    expect(lines.includes(`May lend up to ${bps(Math.min(lent, 10_000))} of the ${coin}`), context()).toBe(moves.includes(coin) && lent > 0);
    expect(all.includes(`of the ${coin}`) && lines.some((x) => x.startsWith("May lend") && x.endsWith(coin)), context()).toBe(moves.includes(coin) && lent > 0);
    if (moves.includes(coin) && p.expensePayee[0] && l.expenseMaxOp > 0n && l.expenseMaxPeriod > 0n) paid.push(coin);
  }
  // Pay: only what both the expense limits and the agent's own limits allow.
  const pays = lines.filter((x) => x.startsWith("Pays expenses to"));
  expect(pays.length, context()).toBe(paid.length ? 1 : 0);
  expect(lines.includes("Pays no expenses"), context()).toBe(!paid.length);
  const low = (...of: bigint[]) => of.reduce((a, b) => (a < b ? a : b));
  for (const coin of coinsOf(p.mode)) {
    const l = p.assets[COINS.indexOf(coin)]!;
    const period = low(l.expenseMaxPeriod, l.maxPeriodSpend);
    if (paid.includes(coin)) expect(pays[0], context()).toContain(`${grouped(low(l.expenseMaxOp, l.maxAction, period))} ${coin} at once, ${grouped(period)} ${each}`);
    else expect(pays[0] ?? "", context()).not.toContain(coin);
  }
  // Price: what a wrong one can cost the others stands with it.
  const price = p.price[0];
  const adding = lines.filter((x) => /add one coin|adding one coin/i.test(x));
  expect(adding.length, context()).toBe(price?.pricedDeposit ? 1 : 0);
  if (price?.pricedDeposit) expect(adding[0], context()).toContain(`a wrong price can cost the others up to ${bps(price.period.bps)} of their part ${each}, ${bps(price.lifeBps)} in all`);
  // Written terms, and the end.
  const written = p.termsHash !== NONE_HASH;
  expect(lines.filter((x) => /written terms/i.test(x)), context()).toEqual([written ? "Written terms: your own words, not checked by the contract" : "No written terms"]);
  expect(lines, context()).toContain(`Rules end ${dateTime(Number(p.expiresAt) * 1000)}`);
  if (!moves.length) expect(lines, context()).toEqual(expect.arrayContaining(["The agent only holds the money", "Nothing is lent"]));
}

describe("the short list of the first rules", () => {
  it("says every power the signed rules give, and none they do not", () => {
    for (let i = 0; i < 600; i++) check(rules());
  });
});

describe("the Decisions card and the first-rules list on expenses", () => {
  const coin = (action: bigint) => ({ maxAction: action, maxPeriodSpend: action, agentBudget: action, minLiquidBps: 0, expenseMaxOp: 5_000_000_000n, expenseMaxPeriod: 5_000_000_000n });
  const paying = (action: bigint) => ({
    mode: "USDC_ONLY", assets: [coin(action), coin(0n)], pools: [], expensePayee: [PAYEE], periodSecs: 86_400n, expiresAt: 1_800_000_000n, price: [], termsHash: NONE_HASH,
    version: 1n, approvalDeadline: 1_700_000_000n, agentExpiresAt: 1_800_000_000n, agent: PAYEE, members: [],
  }) as unknown as AssetParams;
  const card = (p: AssetParams) => agreedRows(p).find((r) => r.key === "pay")!;
  const every = (p: AssetParams) => ruleSections(p, (a) => a, 0).flatMap((s) => s.rows);

  it("say what can really be paid when the agent's own limits are lower, and every rule says both", () => {
    const p = paying(100_000_000n);
    expect(card(p).figures.map((f) => f.text)).toEqual(["up to 10"]);
    expect(card(p).note).toContain("at most 10 USDC in a day");
    expect(ruleLines(shownOfParams(p)).map((l) => l.text).join("\n")).toContain("up to 10 USDC at once, 10 a day");
    const rows = every(p);
    for (const label of ["Largest single expense", "Most for expenses in"]) {
      const value = rows.find(([l]) => l.startsWith(label))![1];
      expect(value).toContain("500 USDC");
      expect(value).toContain("no more than 10 USDC");
    }
  });

  it("say that nothing is paid when the agent may not move the coin", () => {
    const p = paying(0n);
    expect(card(p).figures.map((f) => f.text)).toEqual(["Never"]);
    expect(ruleLines(shownOfParams(p)).map((l) => l.text)).toContain("Pays no expenses");
    expect(every(p).find(([l]) => l === "Largest single expense")![1]).toContain("none of it can be paid");
  });

  it("add nothing where the signed limits can be used in full", () => {
    expect(every(paying(9_000_000_000n)).find(([l]) => l === "Largest single expense")![1]).toBe("500 USDC");
  });
});
