/**
 * Short words for what rules allow and what a proposal changes, computed only from terms decoded from the signed bytes.
 * These are summaries: every term, word for word, is in `RulesWords`, which is also what the passkey sheet shows.
 */
import { grouped } from "../../../lib/amount.ts";
import { coinAt, coinsOf, slotOf, MODE_NAME, type Coin } from "../../../lib/asset-groups.ts";
import type { AssetParams } from "../../../lib/asset-groups-params.ts";
import { duration, may, payable, percentOf, ruleSections } from "../../../lib/asset-groups-rules.ts";
import { dateTime } from "../../../lib/network.ts";
import { shortAddress } from "../../../lib/payments.ts";

/** A date as "25 Dec 2027", in UTC like every other time in the app. */
export const day = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });

export interface Figure { text: string; coin?: Coin; /** The text already names the coin. */ named?: boolean }
export interface Agreed {
  key: "once" | "day" | "keep" | "lend" | "pay" | "price" | "words";
  label: string;
  figures: Figure[];
  /** A second line under the label. */
  note?: string;
}

export const inDays = (seconds: bigint): string => (seconds === 86_400n ? "a day" : seconds % 86_400n === 0n ? `${seconds / 86_400n} days` : duration(seconds));

/** "a day" or "in 30 days": how often a limit starts again, as said after an amount. */
export const per = (seconds: bigint): string => (seconds === 86_400n ? "a day" : `in ${inDays(seconds)}`);

/** The reference rules carry when nobody wrote terms: the SHA-256 of `NO_TERMS_TEXT`. A test holds the two together. */
export const NO_TERMS_HASH = "80cdd619a47c38da0914b8b945d1163e50d2bd9c6a8e7641b25f477f92b0825f";

/** What these summaries read of the rules. The first rules are summed up before their bytes exist, from this much. */
export type Powers = Pick<AssetParams, "mode" | "assets" | "pools" | "expensePayee" | "periodSecs" | "termsHash"> & {
  price: (Pick<AssetParams["price"][number], "pricedDeposit" | "lifeBps"> & { period: { bps: number } })[];
};

/** Whether one coin may be added at a price, where the group can hold both, and whether words were written. */
export function extras(p: Powers): Agreed[] {
  const price = p.price[0];
  const written = p.termsHash !== NO_TERMS_HASH;
  return [
    ...(price ? [{
      key: "price" as const, label: "Adding one coin at a price", figures: [{ text: price.pricedDeposit ? "On" : "Off" }],
      ...(price.pricedDeposit ? { note: `a wrong price can cost the others up to ${percentOf(price.period.bps)} of their part ${per(p.periodSecs)}, ${percentOf(price.lifeBps)} in all` } : {}),
    }] : []),
    { key: "words", label: "Written terms", figures: [{ text: written ? "Yes" : "None" }], ...(written ? { note: "your own words, not checked by the contract" } : {}) },
  ];
}

export { may, payable };
const limitsOf = (p: Powers, coin: Coin) => p.assets[slotOf(coin)]!;
/** The pools the agent could really lend to: listed, for a coin it may move, with a share above nothing. */
export const lendable = (p: Powers) => p.pools.filter((r) => r.maxExposureBps > 0 && may(p, coinAt(p.mode, r.asset)));

function amounts(p: AssetParams, pick: (l: AssetParams["assets"][number]) => bigint, coins = coinsOf(p.mode)): Figure[] {
  const found = coins.filter((c) => pick(limitsOf(p, c)) > 0n).map((c) => ({ text: grouped(pick(limitsOf(p, c))), coin: c }));
  return found.length ? found : [{ text: "Nothing" }];
}

export function agreedRows(p: AssetParams): Agreed[] {
  const coins = coinsOf(p.mode);
  const keeps = coins.map((c) => [c, limitsOf(p, c).minLiquidBps] as const);
  const same = keeps.every(([, bps]) => bps === keeps[0]![1]);
  const pools = lendable(p);
  const lentCoins = coins.filter((c) => pools.some((r) => r.asset === slotOf(c)));
  const lentNote = lentCoins.map((c) => `at most ${pools.filter((r) => r.asset === slotOf(c)).map((r) => percentOf(r.maxExposureBps)).join(" and ")} of the ${c}`).join(", ");
  const paying = p.expensePayee[0];
  const expenses = payable(p);
  const total = coins.filter((c) => may(p, c)).map((c) => `${grouped(limitsOf(p, c).agentBudget)} ${c}`);
  const count = new Set(pools.map((r) => r.pool)).size;
  return [
    {
      key: "once", label: "Moves at once, at most", figures: amounts(p, (l) => l.maxAction, coins.filter((c) => may(p, c))),
      ...(p.agentExpiresAt < p.expiresAt && coins.some((c) => may(p, c))
        ? { note: `the agent stops ${day(Number(p.agentExpiresAt) * 1000)}; after that nothing is lent or brought back` } : {}),
    },
    {
      key: "day", label: `Moves in ${inDays(p.periodSecs)}, at most`, figures: amounts(p, (l) => l.maxPeriodSpend, coins.filter((c) => may(p, c))),
      ...(total.length ? { note: `${total.join(" and ")} in total while the rules last` } : {}),
    },
    {
      key: "keep", label: "Always keeps in cash",
      figures: same ? [{ text: percentOf(keeps[0]![1]) }] : keeps.map(([c, bps]) => ({ text: percentOf(bps), coin: c })),
    },
    {
      key: "lend", label: count > 1 ? `Lends to ${count} pools` : "Lends to one pool",
      figures: lentCoins.length === 0 ? [{ text: "Never" }] : lentCoins.map((c) => ({ text: lentCoins.length === 1 && coins.length > 1 ? `only ${c}` : c, coin: c, named: true })),
      ...(lentCoins.length ? { note: lentNote } : {}),
    },
    paying && expenses.length
      ? {
        key: "pay", label: "Pays expenses", figures: expenses.map((e) => ({ text: `up to ${grouped(e.once)}`, coin: e.coin })),
        note: `to ${shortAddress(paying)}, at most ${expenses.map((e) => `${grouped(e.period)} ${e.coin}`).join(" and ")} in ${inDays(p.periodSecs)}`,
      }
      : { key: "pay", label: "Pays expenses", figures: [{ text: "Never" }] },
    ...extras(p),
  ];
}

export interface Change {
  title: string;
  label: string;
  /** Both left out where there are no two values to set side by side. */
  from?: string;
  to?: string;
  /** More money may move, somebody or something new may receive or move it, a person comes or goes, or the written
   * words change: always shown. */
  risk?: boolean;
  /** The new rule itself allows more than the one in force: more money, a new place for it, less cash kept. Who is in,
   * the words and the dates are weighty too, but are neither looser nor tighter. */
  looser?: boolean;
  /** Only the end of the rules moves: a renewal. */
  renewal?: boolean;
  /** A group's rules can never change this. "refused" where this app would not sign it either. */
  fixed?: "refused" | "warned";
}

export const SOMETHING_ELSE: Change = { title: "Something else changes", label: "Something else changes. Read every rule.", risk: true };

export const AGENT_END = "The agent stops. After that Sync neither lends nor brings lent money back; members can still leave with their share";

/** The times a renewal moves, and nothing else. */
const TIMES = ["version", "approvalDeadline", "expiresAt"] as const;

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
/** Whether two lists hold what they share in the same order, and each entry once. */
const plainList = <T>(before: readonly T[], after: readonly T[], keyOf: (entry: T) => string): boolean => {
  const [a, b] = [before.map(keyOf), after.map(keyOf)];
  return new Set(b).size === b.length && a.filter((k) => b.includes(k)).join() === b.filter((k) => a.includes(k)).join();
};
const only = <T, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> => Object.fromEntries(keys.map((k) => [k, from[k]])) as Pick<T, K>;

/**
 * Whether some stretch of time can hold more under `amount` per `seconds` than under `was` per `before`. A limit starts
 * again when its period is over, so two full amounts can fall close together: a shorter period is safe only for under
 * half the amount at no higher a rate. Where it cannot be shown to be safe, it counts as more.
 */
const canGrow = (was: bigint, before: bigint, amount: bigint, seconds: bigint): boolean =>
  amount > 0n && !(amount <= was && (seconds >= before || (2n * amount <= was && amount * before <= was * seconds)));

/**
 * What a proposal changes against the rules in force, the weightiest first. Everything named here is also written into
 * a copy of the rules in force; whatever still differs from the proposal after that (a new field, the order of a list,
 * a limit of a coin the group does not hold) is said as "Something else changes". So a change never goes unsaid.
 */
export function changes(before: AssetParams, after: AssetParams, nameOf: (address: string) => string): Change[] {
  const found: Change[] = [];
  const add = (title: string, label: string, from: string, to: string, risk = false, looser = false): void => { found.push({ title, label, from, to, risk, ...(looser ? { looser } : {}) }); };
  const named: AssetParams = { ...before, ...only(after, TIMES) };

  const fixed = <K extends "groupId" | "networkId" | "vault" | "authority" | "mode" | "usdc" | "xlm" | "schema">(
    key: K, label: string, words: (value: AssetParams[K]) => string, kind: "refused" | "warned" = "refused",
  ) => {
    if (before[key] === after[key]) return;
    found.push({ title: "These rules cannot be right", label, from: words(before[key]), to: words(after[key]), risk: true, fixed: kind });
    named[key] = after[key];
  };
  fixed("vault", "The vault", shortAddress);
  fixed("authority", "The contract that holds the agent's powers", shortAddress);
  fixed("networkId", "The network", shortAddress);
  fixed("mode", "What the group holds", (m) => MODE_NAME[m]);
  fixed("usdc", after.mode === "EURC_ONLY" ? "The EURC contract" : "The USDC contract", shortAddress);
  fixed("xlm", "The XLM contract", shortAddress);
  fixed("schema", "The format of the rules", String);
  // The contract refuses it; this app has nothing of its own to check it by.
  fixed("groupId", "The group they are for", shortAddress, "warned");

  const people = (list: readonly string[]) => (list.length ? list.map(nameOf).join(", ") : "nobody");
  const joined = after.members.filter((m) => !before.members.includes(m));
  const left = before.members.filter((m) => !after.members.includes(m));
  if (left.length) add(joined.length ? "Change who is in" : left.length === 1 ? `Remove ${nameOf(left[0]!)}` : `Remove ${left.length} members`, "Removed", people(left), "out", true);
  if (joined.length) add(left.length ? "Change who is in" : joined.length === 1 ? `Add ${nameOf(joined[0]!)}` : `Add ${joined.length} members`, "Added", "out", people(joined), true);
  if (plainList(before.members, after.members, String)) named.members = after.members;

  if (before.agent !== after.agent) add("Use another agent", "Agent's account", shortAddress(before.agent), shortAddress(after.agent), true);
  named.agent = after.agent;
  const [was, is] = [before.expensePayee[0], after.expensePayee[0]];
  if (was !== is) {
    add(!is ? "Stop paying expenses" : !was ? "Pay expenses" : "Change who gets paid", "Expenses paid to", was ? shortAddress(was) : "No one", is ? shortAddress(is) : "No one", !!is);
    named.expensePayee = after.expensePayee.slice(0, 1);
  }

  const poolKey = (r: AssetParams["pools"][number]) => `${r.pool} ${r.asset}`;
  for (const r of after.pools) {
    const old = before.pools.find((o) => poolKey(o) === poolKey(r));
    const where = `${shortAddress(r.pool)}, ${coinAt(after.mode, r.asset)}`;
    if (!old) add("Lend to a new pool", `Pool ${where}`, "not lent to", `at most ${percentOf(r.maxExposureBps)}`, true, true);
    else {
      const more = r.maxExposureBps > old.maxExposureBps;
      if (old.maxExposureBps !== r.maxExposureBps) add(more ? "Lend more in pool" : "Lend less in pool", `Most lent to ${where}`, percentOf(old.maxExposureBps), percentOf(r.maxExposureBps), more, more);
      if (old.wasmHash !== r.wasmHash) add("A pool runs new code", `Pool ${where}`, shortAddress(old.wasmHash), shortAddress(r.wasmHash), true);
    }
  }
  for (const r of before.pools.filter((o) => !after.pools.some((n) => poolKey(n) === poolKey(o)))) {
    add("Stop lending to a pool", `Pool ${shortAddress(r.pool)}, ${coinAt(after.mode, r.asset)}`, `at most ${percentOf(r.maxExposureBps)}`, "not lent to");
  }
  if (plainList(before.pools, after.pools, poolKey)) {
    named.pools = after.pools.map((r) => {
      const old = before.pools.find((o) => poolKey(o) === poolKey(r));
      return old ? { ...old, ...only(r, ["wasmHash", "maxExposureBps"]) } : only(r, ["pool", "asset", "wasmHash", "maxExposureBps"]);
    });
  }

  /** Whether some line already says that the period changes. */
  let periodSaid = false;
  named.assets = [...before.assets];
  for (const coin of coinsOf(after.mode)) {
    const [a, b] = [limitsOf(before, coin), limitsOf(after, coin)];
    const money = (atoms: bigint) => `${grouped(atoms)} ${coin}`;
    const amount = (key: "maxAction" | "maxPeriodSpend" | "agentBudget", more: string, less: string, label: string) => {
      if (a[key] !== b[key]) add(b[key] > a[key] ? more : less, label, money(a[key]), money(b[key]), b[key] > a[key], b[key] > a[key]);
    };
    amount("maxAction", "Move more at once", "Move less at once", `At once, ${coin}`);
    /** A limit for each period and the period are one thing: said together when the period changes. */
    const overTime = (key: "maxPeriodSpend" | "expenseMaxPeriod", title: (grows: boolean) => string, label: string, over: string) => {
      const [was, is] = [a[key], b[key]];
      if (before.periodSecs === after.periodSecs) {
        if (was !== is) add(title(is > was), label, money(was), money(is), is > was, is > was);
        return;
      }
      if (was === 0n && is === 0n) return;
      const grows = canGrow(was, before.periodSecs, is, after.periodSecs);
      add(title(grows), over, `${money(was)} ${per(before.periodSecs)}`, `${money(is)} ${per(after.periodSecs)}`, grows, grows);
      periodSaid = true;
    };
    const [day, same] = [after.periodSecs === 86_400n, before.periodSecs === after.periodSecs];
    overTime("maxPeriodSpend", (grows) => `Move ${grows ? "more" : "less"} ${!same ? "over time" : day ? "each day" : `in ${inDays(after.periodSecs)}`}`,
      `In ${inDays(after.periodSecs)}, ${coin}`, `Over time, ${coin}`);
    amount("agentBudget", "Move more in total", "Move less in total", `In total, ${coin}`);
    if (a.minLiquidBps !== b.minLiquidBps) add(b.minLiquidBps < a.minLiquidBps ? "Keep less in cash" : "Keep more in cash", `Cash kept, ${coin}`, percentOf(a.minLiquidBps), percentOf(b.minLiquidBps), b.minLiquidBps < a.minLiquidBps, b.minLiquidBps < a.minLiquidBps);
    if (a.expenseMaxOp !== b.expenseMaxOp) add("Change expense limits", `Largest expense, ${coin}`, money(a.expenseMaxOp), money(b.expenseMaxOp), b.expenseMaxOp > a.expenseMaxOp, b.expenseMaxOp > a.expenseMaxOp);
    overTime("expenseMaxPeriod", () => "Change expense limits", `Expenses in ${inDays(after.periodSecs)}, ${coin}`, `Expenses over time, ${coin}`);
    named.assets[slotOf(coin)] = { ...a, ...only(b, ["maxAction", "maxPeriodSpend", "agentBudget", "minLiquidBps", "expenseMaxOp", "expenseMaxPeriod"]) };
  }
  const [p, q] = [before.price[0], after.price[0]];
  if (p && q) {
    if (p.pricedDeposit !== q.pricedDeposit) add(q.pricedDeposit ? "Allow one-coin adding" : "Stop one-coin adding", "Adding one coin at a price", p.pricedDeposit ? "On" : "Off", q.pricedDeposit ? "On" : "Off", q.pricedDeposit, q.pricedDeposit);
    // Labels and values as the rules are written in words. Each may move money, so each is weighty, whichever way it goes.
    // While adding at a price is on, the caps of a period are said with their period, as a changed period changes them.
    const rows = (params: AssetParams) => ruleSections(q.pricedDeposit ? params : { ...params, periodSecs: after.periodSecs }, nameOf, 0)
      .find((s) => s.title === "Adding one coin at a price")!.rows.filter(([label]) => label !== "Turned" && label !== "If a price is wrong");
    const old = rows(before);
    rows(after).forEach(([label, value], i) => {
      const [was, wasValue] = old[i]!;
      if (was === label) { if (wasValue !== value) add("Change price limits", label, wasValue, value, true); return; }
      add("Change price limits", label, `${wasValue} in ${duration(before.periodSecs)}`, `${value} in ${duration(after.periodSecs)}`, true);
      periodSaid = true;
    });
    named.price = [{
      ...p, ...only(q, ["pricedDeposit", "reflectorMaxAge", "xlmMaxAge", "usdcMaxAge", "maxDivergenceBps", "haircutBps", "minRate", "maxRate", "lifeBps", "xlmMinBps", "xlmMaxBps"]),
      op: { ...p.op, ...only(q.op, ["bps", "amount"]) }, member: { ...p.member, ...only(q.member, ["bps", "amount"]) }, period: { ...p.period, ...only(q.period, ["bps", "amount"]) },
    }];
  }
  // A renewal moves the agent's end with the rules' end. Anything else about it is said.
  const follows = before.agentExpiresAt === before.expiresAt && after.agentExpiresAt === after.expiresAt;
  if (!follows && before.agentExpiresAt !== after.agentExpiresAt) {
    const at = (seconds: bigint) => dateTime(Number(seconds) * 1000);
    // Weighty both ways: later, it acts for longer; earlier, money it lent may still be out when it stops.
    add("Change when the agent stops", AGENT_END, at(before.agentExpiresAt), at(after.agentExpiresAt), true);
  }
  named.agentExpiresAt = after.agentExpiresAt;

  if (before.termsHash !== after.termsHash) {
    const [title, from, to] = before.termsHash === NO_TERMS_HASH ? ["New written terms", "None", "new"]
      : after.termsHash === NO_TERMS_HASH ? ["Remove the written terms", "written", "none"] : ["Change the written terms", "as before", "changed"];
    add(title!, "Written terms", from!, to!, true);
  }
  named.termsHash = after.termsHash;

  // A period nothing else spoke of. A shorter one lets the same limits be used again sooner.
  if (before.periodSecs !== after.periodSecs && !periodSaid) add("Change the limit period", "Limits start again every", inDays(before.periodSecs), inDays(after.periodSecs), after.periodSecs < before.periodSecs, after.periodSecs < before.periodSecs);
  named.periodSecs = after.periodSecs;

  // Longer rules give the agent, its expenses and adding at a price longer to go on.
  if (after.expiresAt > before.expiresAt && (coinsOf(after.mode).some((c) => may(after, c)) || after.price[0]?.pricedDeposit)) {
    const ends = [before.expiresAt, after.expiresAt].map((seconds) => Number(seconds) * 1000) as [number, number];
    // The day, and the time of day too where the day is the same.
    const [was, is] = day(ends[0]) === day(ends[1]) ? [dateTime(ends[0]), dateTime(ends[1])] : [day(ends[0]), day(ends[1])];
    found.push({ title: "Renew the rules", label: "Rules end", from: was, to: is, risk: true, renewal: true });
  }

  if (!sameValue(named, after)) found.push({ ...SOMETHING_ELSE });
  // Within each rank the order above stays: people and payees, then money, then the rest.
  const rank = (c: Change) => (c.label === SOMETHING_ELSE.label ? 0 : c.fixed ? 1 : c.risk ? 2 : 3);
  return found.sort((a, b) => rank(a) - rank(b));
}
