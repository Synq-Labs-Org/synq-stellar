/**
 * Exact sums on whole numbers. A number is only ever words of the question or a figure already shown this turn, never
 * one the model typed. Rounding is said, parts add up to their total, and two coins are never added.
 */
import {
  assetIdSchema, coinOf, COIN_DECIMALS, locate, type ToolInput,
} from "@sync-stellar/assistant/shapes";
import { formatAtoms, I128_MAX, parseDecimal } from "@sync-stellar/domain";
import { amount, days, done, money, refuse, Stop, words, type FactCoin, type Ctx } from "./kit.ts";

type Sum = ToolInput<"work_out">["sum"];
type Operand = Extract<Sum, { do: "SPLIT" }>["total"];

/** A number in units of 1e-7, and its coin where a figure has one. */
interface Figure { readonly atoms: bigint; readonly coin: FactCoin | null }

const out = (): never => { throw new Stop("OUT_OF_RANGE"); };

function said(ctx: Ctx, operand: Operand): string {
  if (locate(ctx.turn.question, operand.words) === null) throw new Stop("NOT_YOUR_WORDS");
  return operand.words;
}

/** Only a figure of this turn that is known and not old. */
function figureFact(ctx: Ctx, operand: Operand) {
  const fact = operand.from === "FACT" ? ctx.turn.names.facts.get(operand.fact) : undefined;
  return fact && fact.state === "OK" ? fact : out();
}

/** "12" or "12.5": no sign, no separator, at most seven places. */
function decimal(text: string): bigint {
  try {
    return parseDecimal(text, COIN_DECIMALS);
  } catch {
    return out();
  }
}

function figure(ctx: Ctx, operand: Operand): Figure {
  if (operand.from === "QUESTION") return { atoms: decimal(said(ctx, operand)), coin: null };
  const fact = figureFact(ctx, operand);
  if (fact.value.kind !== "MONEY" || !assetIdSchema.safeParse(fact.assetId).success) return out();
  return { atoms: BigInt(fact.value.atoms), coin: coinOf(fact.assetId!) };
}

function whole(ctx: Ctx, operand: Operand): bigint {
  if (operand.from === "QUESTION") {
    const text = said(ctx, operand);
    return /^[0-9]{1,6}$/.test(text) ? BigInt(text) : out();
  }
  const fact = figureFact(ctx, operand);
  return fact.value.kind === "COUNT" ? BigInt(fact.value.count) : out();
}

function hundredths(ctx: Ctx, operand: Operand): bigint {
  if (operand.from === "FACT") {
    const fact = figureFact(ctx, operand);
    return fact.value.kind === "PERCENT" ? BigInt(fact.value.bps) : out();
  }
  const text = said(ctx, operand).replace(/ ?(%|percent)$/i, "");
  return /^[0-9]{1,4}(\.[0-9]{1,2})?$/.test(text) ? parseDecimal(text, 2) : out();
}

const shown = (atoms: bigint, coin: FactCoin | null): string => (coin === null ? formatAtoms(atoms, COIN_DECIMALS) : amount(atoms, coin));
const MOST_WAYS = 1_000n;
const ABOUT = { source: "CALCULATION" } as const;

export async function workOut(ctx: Ctx, input: ToolInput<"work_out">) {
  const { sum } = input;
  if (sum.do === "SPLIT") {
    const total = figure(ctx, sum.total);
    const ways = whole(ctx, sum.ways);
    if (ways < 1n || ways > MOST_WAYS) return refuse("OUT_OF_RANGE");
    const each = total.atoms / ways;
    const over = total.atoms % ways;
    const of = `${shown(total.atoms, total.coin)} split ${ways} ways`;
    // The odd smallest units go one each to as many shares, so that the shares add up to the total.
    const facts = over === 0n
      ? [words(ctx, "WORKED_OUT", `${of}: ${shown(each, total.coin)} each, exactly`, ABOUT)]
      : [words(ctx, "WORKED_OUT", `${of}: ${over} of ${shown(each + 1n, total.coin)} and ${ways - over} of ${shown(each, total.coin)}, which add up exactly`, ABOUT)];
    if (over === 0n && total.coin) facts.push(money(ctx, "WORKED_OUT", total.coin, each, ABOUT));
    return done(ctx, { facts });
  }
  if (sum.do === "PERCENT_OF") {
    const bps = hundredths(ctx, sum.percent);
    const of = figure(ctx, sum.of);
    const product = of.atoms * bps;
    const result = product / 10_000n;
    if (result > I128_MAX) return refuse("OUT_OF_RANGE");
    const rounded = product % 10_000n === 0n ? "exactly" : "rounded down to seven decimal places";
    const facts = [words(ctx, "WORKED_OUT", `${formatAtoms(bps, 2)}% of ${shown(of.atoms, of.coin)} is ${shown(result, of.coin)}, ${rounded}`, ABOUT)];
    if (of.coin) facts.push(money(ctx, "WORKED_OUT", of.coin, result, ABOUT));
    return done(ctx, { facts });
  }
  if (sum.do === "ADD") {
    const figures = sum.amounts.map((operand) => figure(ctx, operand));
    const coin = figures[0]!.coin;
    // The same figure twice is one amount counted twice.
    const pointed = sum.amounts.map((o) => (o.from === "FACT" ? o.fact : `words:${o.words}`));
    if (figures.some((f) => f.coin !== coin) || new Set(pointed).size !== pointed.length) return refuse("OUT_OF_RANGE");
    const total = figures.reduce((a, f) => a + f.atoms, 0n);
    if (total > I128_MAX) return refuse("OUT_OF_RANGE");
    const line = `${figures.map((f) => shown(f.atoms, f.coin)).join(" + ")} = ${shown(total, coin)}`;
    return done(ctx, { facts: [coin ? money(ctx, "WORKED_OUT", coin, total, ABOUT) : words(ctx, "WORKED_OUT", line.length <= 200 ? line : `together ${shown(total, coin)}`, ABOUT)] });
  }
  let target: Date;
  if (sum.date.from === "QUESTION") {
    const text = said(ctx, sum.date);
    target = new Date(`${text}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(target.getTime()) || target.toISOString().slice(0, 10) !== text) return refuse("OUT_OF_RANGE");
  } else {
    const fact = figureFact(ctx, sum.date);
    if (fact.value.kind !== "DATE") return refuse("OUT_OF_RANGE");
    target = new Date(fact.value.at);
  }
  // Calendar days in UTC, from today's date to that date.
  const dayOf = (at: Date): number => Math.floor(at.getTime() / 86_400_000);
  const left = dayOf(target) - dayOf(ctx.now);
  if (left < 0 || left > 1_000_000) return refuse("OUT_OF_RANGE");
  return done(ctx, { facts: [days(ctx, "WORKED_OUT", left, ABOUT)] });
}
