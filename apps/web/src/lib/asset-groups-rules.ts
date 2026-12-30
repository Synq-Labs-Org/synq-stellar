/**
 * The rules of a group in words, made only from terms read out of the signed bytes, and the form that edits them.
 * Every field is said, also one that is off or empty.
 */
import type { AssetReviewedPools, AssetTermsDto, ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal, USDC_DECIMALS } from "./amount.ts";
import { dateTime } from "./network.ts";
import { coinAmount, coinsOf, MODE_NAME, slotOf, type Coin, type Mode } from "./asset-groups.ts";
import { decodeParams, fromHex, isAddress, type AssetParams } from "./asset-groups-params.ts";
import { NO_TERMS_TEXT, reviewedPools, type ShownTerms } from "./asset-groups-terms.ts";
import { TOKENS } from "./pins.ts";
import { HIDDEN, textProblem } from "./plain.ts";

export const percentOf = (bps: number | bigint): string => `${formatAtoms(BigInt(bps), 2)}%`;
const rate = (value: bigint): string => `${formatAtoms(value, 7)} USDC for 1 XLM`;
const when = (seconds: bigint): string => dateTime(Number(seconds) * 1000);
export function duration(seconds: bigint): string {
  const [n, unit] = seconds === 86_400n ? [24n, "hour"] : seconds % 86_400n === 0n ? [seconds / 86_400n, "day"]
    : seconds % 3_600n === 0n ? [seconds / 3_600n, "hour"] : [seconds, "second"];
  return `${n} ${unit}${n === 1n ? "" : "s"}`;
}

/**
 * The line a group shows in its last 7 days of rules and after. `expiresAt` is in seconds; `coins` says the group holds
 * USDC, XLM or both, whose new rules may leave out nobody who has money in it (docs/ASSET_VAULT.md 7.1).
 */
export function rulesEnding(expiresAt: number, now: number, coins: boolean): string | null {
  const left = expiresAt - Math.floor(now / 1000);
  if (left > 7 * 86_400) return null;
  const date = dateTime(expiresAt * 1000);
  const stops = left > 0
    ? `This group's rules end on ${date}. After that the agent stops lending and no money can be added.`
    : `This group's rules ended on ${date}. The agent has stopped lending and no money can be added.`;
  return `${stops} Everybody can still take their own share out. To go on, new rules need a signature from everyone they name${coins ? ", and they must name everyone who has money in the group" : ""}.`;
}

/** What a wrong price could cost those already in, as docs/ASSET_VAULT.md 5.3 counts it, with nothing used yet. */
export function lossBounds(p: AssetParams, now: number): { periodBps: bigint; lifeBps: bigint } {
  const price = p.price[0];
  if (!price?.pricedDeposit) return { periodBps: 0n, lifeBps: 0n };
  const seconds = BigInt(Math.floor(now / 1000));
  const periods = p.expiresAt > seconds ? (p.expiresAt - seconds + p.periodSecs - 1n) / p.periodSecs : 0n;
  const [period, life] = [BigInt(price.period.bps), BigInt(price.lifeBps)];
  return { periodBps: period < life ? period : life, lifeBps: period * periods < life ? period * periods : life };
}
export function lossSentence(p: AssetParams, now: number): string {
  const bound = lossBounds(p, now);
  return `If a price is wrong, people adding one coin can take from those already in at most ${percentOf(bound.periodBps)} of each member's part in any ${duration(p.periodSecs)}, and at most ${percentOf(bound.lifeBps)} from now until these rules end.`;
}

const lower = (a: bigint, b: bigint): bigint => (a < b ? a : b);
type Spending = Pick<AssetParams, "mode" | "assets" | "expensePayee">;
/** Whether the agent may move this coin at all: the contract needs all three limits above nothing. */
export const may = (p: Pick<AssetParams, "assets">, coin: Coin): boolean => {
  const l = p.assets[slotOf(coin)]!;
  return l.maxAction > 0n && l.maxPeriodSpend > 0n && l.agentBudget > 0n;
};
/**
 * The expenses the agent may pay of each coin. A payment counts against the agent's own limits too, so the lower of
 * the two is what it can really pay.
 */
export const payable = (p: Spending) => (p.expensePayee[0] ? coinsOf(p.mode) : []).flatMap((coin) => {
  const l = p.assets[slotOf(coin)]!;
  const [once, period] = [lower(l.expenseMaxOp, l.maxAction), lower(l.expenseMaxPeriod, l.maxPeriodSpend)];
  return may(p, coin) && once > 0n && period > 0n ? [{ coin, once: lower(once, period), period }] : [];
});

/** A signed expense limit, and beside it what can really be paid where the agent's own limits are lower. */
export function expenseWords(p: Spending, coin: Coin, limit: "once" | "period"): string {
  const l = p.assets[slotOf(coin)]!;
  const set = limit === "once" ? l.expenseMaxOp : l.expenseMaxPeriod;
  const usable = payable(p).find((e) => e.coin === coin)?.[limit] ?? 0n;
  if (!p.expensePayee[0] || set === usable) return coinAmount(set, coin);
  return `${coinAmount(set, coin)}, but ${usable === 0n ? "none of it can be paid: the agent's own limits do not allow it" : `no more than ${coinAmount(usable, coin)} can be paid, by the agent's own limits`}`;
}

/** What the agent's end means, wherever its day is said. */
export const AGENT_STOPPED = "Sync neither lends nor brings lent money back. Members can still leave with their share.";

export interface RuleSection { title: string; rows: [label: string, value: string][] }

export function ruleSections(p: AssetParams, nameOf: (address: string) => string, now: number): RuleSection[] {
  const sections: RuleSection[] = [{
    title: "Who and how long",
    rows: [
      ["Version", String(p.version)],
      ["Group holds", MODE_NAME[p.mode]],
      ["Members", p.members.map(nameOf).join(", ")],
      ["Time to sign ends", when(p.approvalDeadline)],
      ["Rules end", when(p.expiresAt)],
      ["The agent's account", p.agent],
      ["The agent stops", when(p.agentExpiresAt)],
      ["After the agent stops", AGENT_STOPPED],
      ["Spending limits start again every", duration(p.periodSecs)],
    ],
  }];
  for (const coin of coinsOf(p.mode)) {
    const index = slotOf(coin);
    const t = p.assets[index]!;
    const pools = p.pools.filter((r) => r.asset === index);
    const amount = (atoms: bigint): string => coinAmount(atoms, coin);
    sections.push({
      title: `What the agent may do with ${coin}`,
      rows: [
        ["Most in one action", amount(t.maxAction)],
        [`Most spent in ${duration(p.periodSecs)}`, amount(t.maxPeriodSpend)],
        ["Most spent while these rules last", amount(t.agentBudget)],
        ["Kept as cash after it acts, at least", `${percentOf(t.minLiquidBps)} of the group's ${coin}`],
        ["Largest single expense", expenseWords(p, coin, "once")],
        [`Most for expenses in ${duration(p.periodSecs)}`, expenseWords(p, coin, "period")],
        ...(pools.length
          ? pools.map((r, i): [string, string] => [`Lending pool ${i + 1}`, `${r.pool}: at most ${percentOf(r.maxExposureBps)} of the group's ${coin}. Code ${r.wasmHash}`])
          : [["Lending pools", `None. No ${coin} can be lent.`] as [string, string]]),
      ],
    });
  }
  sections.push({ title: "Expenses", rows: [["May be paid to", p.expensePayee[0] ?? "No one. The group pays no expenses under these rules."]] });
  const price = p.price[0];
  if (price) {
    const cap = (c: { bps: number; amount: bigint }): string => `${percentOf(c.bps)} of what the group holds, and at most ${coinAmount(c.amount, "USDC")}`;
    sections.push({
      title: "Adding one coin at a price",
      rows: [
        ["Turned", price.pricedDeposit ? "On" : "Off"],
        ...(price.pricedDeposit ? [["If a price is wrong", lossSentence(p, now)] as [string, string]] : []),
        ["Most in one addition", cap(price.op)],
        [`Most by one member in ${duration(p.periodSecs)}`, cap(price.member)],
        [`Most by everyone in ${duration(p.periodSecs)}`, cap(price.period)],
        ["Most over the whole life of the group, never counted again from nothing", percentOf(price.lifeBps)],
        ["Price accepted between", `${rate(price.minRate)} and ${rate(price.maxRate)}`],
        ["Margin taken around the price", percentOf(price.haircutBps)],
        ["The two price sources may differ by at most", percentOf(price.maxDivergenceBps)],
        ["Oldest price accepted", `${duration(price.reflectorMaxAge)} (Reflector), ${duration(price.xlmMaxAge)} (Chainlink XLM), ${duration(price.usdcMaxAge)} (Chainlink USDC)`],
        ["XLM share of the group afterwards", `At least ${percentOf(price.xlmMinBps)}, at most ${percentOf(price.xlmMaxBps)}`],
      ],
    });
  }
  return sections;
}

/** The rows that differ, so that a change is not lost among what stays. */
export function ruleChanges(before: AssetParams, after: AssetParams, nameOf: (address: string) => string, now: number): [string, string][] {
  const flat = (p: AssetParams) => new Map(ruleSections(p, nameOf, now).flatMap((s) => s.rows.map(([label, value]) => [`${s.title}: ${label}`, value] as const)));
  const [was, is] = [flat(before), flat(after)];
  return [...new Set([...was.keys(), ...is.keys()])]
    .filter((k) => !k.endsWith(": Version") && !k.endsWith(": If a price is wrong") && was.get(k) !== is.get(k))
    .map((k) => [k, `${was.get(k) ?? "not there"} becomes ${is.get(k) ?? "not there"}${k.endsWith(": The agent stops") ? `. After that day ${AGENT_STOPPED}` : ""}`]);
}

/** What waits for everyone's signature, said before and while rules are open. */
export function waitingWords(first: boolean): string[] {
  return [
    first
      ? "Until every member listed has signed and the rules are put into effect, no money can be added and the agent can do nothing."
      : "Until every member listed has signed and the rules are put into effect, the rules in force stay as they are: no new limit, pool, payee or price applies.",
    "A former member who still holds shares is asked too, and can hold the rules back for 7 days, not longer. While such a person holds shares and has not signed, the group pays no expenses and nobody can add one coin at a price.",
    "Pausing the group or revoking the agent throws an open proposal away. Leaving and withdrawing never wait for any of this.",
  ];
}

/* ---- editing ---- */

export interface PoolChoice { pool: string; name: string; asset: Coin; coin: string; codeHash: string; takesDeposits: boolean | null }
/** The server's reviewed pools, less any this build's own list does not hold with that code for that coin. */
export function poolChoices(listed: AssetReviewedPools | null): PoolChoice[] {
  return (listed?.coins ?? []).flatMap(({ asset, pools }) => pools
    .filter((p) => reviewedPools().some((r) => r.pool === p.pool && r.codeHash === p.codeHash && r.coins.includes(p.coin)))
    .map((p) => ({ ...p, asset })));
}

export interface CoinDraft { maxAction: string; period: string; budget: string; keep: string; expenseOp: string; expensePeriod: string }
export interface PoolDraft { pool: string; coin: Coin; most: string }
export interface PriceDraft {
  on: boolean; haircut: string; divergence: string; minRate: string; maxRate: string;
  opPct: string; opMost: string; memberPct: string; memberMost: string; periodPct: string; periodMost: string;
  life: string; xlmMin: string; xlmMax: string;
}
export interface Draft {
  coins: Record<Coin, CoinDraft>; pools: PoolDraft[]; payee: string; days: string; price: PriceDraft;
  /** When the agent stops, in days from now. Empty: with the rules. */
  agentDays: string;
  /** The written terms: the words in force, or what the person typed over them. Nothing else puts text here. */
  terms: string;
}

const shownAmount = (atoms: string): string => formatAtoms(BigInt(atoms), USDC_DECIMALS);
const shownPct = (bps: number): string => formatAtoms(BigInt(bps), 2);
/** The recommended price limits of docs/ASSET_VAULT.md 5.3, off. */
const RECOMMENDED: NonNullable<AssetTermsDto["price"]> = {
  pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "500000", maxRate: "50000000",
  op: { bps: 200, amountAtoms: "5000000000" }, member: { bps: 300, amountAtoms: "7500000000" }, period: { bps: 500, amountAtoms: "10000000000" },
  lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
};

const TERMS_MAX = 4000;
/** Words somebody wrote, or nothing where the text is only the server's way of saying there are none. */
export const writtenWords = (text: string | null | undefined): string | undefined => (text && text !== NO_TERMS_TEXT ? text : undefined);

/** How long proposed rules last. */
export const RULES_DAYS = 365;
const DAY_MS = 86_400_000;

/**
 * The agent's own end to ask for where new rules carry on from these: none where it ends with them, else the whole
 * days it has left, so that carrying on never gives it longer. One day is the least that can be asked.
 */
export function agentDaysLeft(from: AssetTermsDto | null, now: number): number | null {
  if (!from || Date.parse(from.agentExpiresAt) >= Date.parse(from.expiresAt)) return null;
  return Math.min(RULES_DAYS, Math.max(1, Math.floor((Date.parse(from.agentExpiresAt) - now) / DAY_MS)));
}

export function draftFrom(from: AssetTermsDto | null, now: number = Date.now()): Draft {
  const coin = (c: Coin): CoinDraft => {
    const l = from?.limits[c];
    return {
      maxAction: shownAmount(l?.maxActionAtoms ?? "0"), period: shownAmount(l?.maxPeriodSpendAtoms ?? "0"), budget: shownAmount(l?.agentBudgetAtoms ?? "0"),
      keep: shownPct(l?.minLiquidBps ?? 0), expenseOp: shownAmount(l?.expenseMaxOpAtoms ?? "0"), expensePeriod: shownAmount(l?.expenseMaxPeriodAtoms ?? "0"),
    };
  };
  const price = from?.price ?? RECOMMENDED;
  return {
    coins: { USDC: coin("USDC"), XLM: coin("XLM"), EURC: coin("EURC") },
    pools: (from?.pools ?? []).map((p) => ({ pool: p.pool, coin: p.asset, most: shownPct(p.maxExposureBps) })),
    payee: from?.expensePayee ?? "",
    days: String((from?.periodSeconds ?? 86_400) / 86_400),
    agentDays: String(agentDaysLeft(from, now) ?? ""),
    terms: writtenWords(from?.termsText) ?? "",
    price: {
      on: price.pricedDeposit, haircut: shownPct(price.haircutBps), divergence: shownPct(price.maxDivergenceBps),
      minRate: formatAtoms(BigInt(price.minRate), 7), maxRate: formatAtoms(BigInt(price.maxRate), 7),
      opPct: shownPct(price.op.bps), opMost: shownAmount(price.op.amountAtoms), memberPct: shownPct(price.member.bps), memberMost: shownAmount(price.member.amountAtoms),
      periodPct: shownPct(price.period.bps), periodMost: shownAmount(price.period.amountAtoms), life: shownPct(price.lifeBps),
      xlmMin: shownPct(price.xlmMinBps), xlmMax: shownPct(price.xlmMaxBps),
    },
  };
}

export interface Edited {
  limits: AssetTermsDto["limits"];
  pools: { pool: string; asset: Coin; maxExposureBps: number }[];
  payee: string | null;
  periodSeconds: number;
  price: AssetTermsDto["price"];
  /** Left out: the agent stops with the rules. */
  agentExpiresDays?: number;
  /** Left out: no written terms. */
  termsText?: string;
}

/** The form as terms, or every reason it cannot be. Nothing is rounded: a figure with too many decimals is refused. */
export function readDraft(draft: Draft, mode: Mode): { terms: Edited; problems: string[] } {
  const problems: string[] = [];
  const need = (ok: boolean, problem: string): void => { if (!ok && !problems.includes(problem)) problems.push(problem); };
  const amount = (text: string, label: string): string => {
    const value = parseDecimal(text.trim() || "0", USDC_DECIMALS);
    need(value !== null && value >= 0n && value < 1n << 63n, `${label}: write an amount with at most 7 decimals.`);
    return String(value ?? 0n);
  };
  const pct = (text: string, label: string, min = 0, max = 100): number => {
    const value = parseDecimal(text.trim() || "0", 2);
    const ok = value !== null && value >= BigInt(min * 100) && value <= BigInt(max * 100);
    need(ok, `${label}: write a percentage from ${min} to ${max}.`);
    return ok ? Number(value) : 0;
  };
  const zero = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
  const limitsOf = (c: Coin) => {
    if (!coinsOf(mode).includes(c)) return zero;
    const d = draft.coins[c];
    return {
      maxActionAtoms: amount(d.maxAction, `${c}, most in one action`), maxPeriodSpendAtoms: amount(d.period, `${c}, most in a period`),
      agentBudgetAtoms: amount(d.budget, `${c}, most while the rules last`), minLiquidBps: pct(d.keep, `${c}, kept as cash`),
      expenseMaxOpAtoms: amount(d.expenseOp, `${c}, largest expense`), expenseMaxPeriodAtoms: amount(d.expensePeriod, `${c}, expenses in a period`),
    };
  };
  const pools = draft.pools.map((r, i) => {
    need(isAddress(r.pool.trim()) && r.pool.trim().startsWith("C"), `Lending pool ${i + 1}: write the pool's contract address, which starts with C.`);
    need(coinsOf(mode).includes(r.coin), `Lending pool ${i + 1}: the group does not hold ${r.coin}.`);
    const most = pct(r.most, `Lending pool ${i + 1}, most lent there`);
    need(most > 0, `Lending pool ${i + 1}: the most lent there must be above 0%.`);
    return { pool: r.pool.trim(), asset: r.coin, maxExposureBps: most };
  });
  need(pools.length <= 4, "At most four lending pools.");
  for (const c of coinsOf(mode)) need(pools.filter((r) => r.asset === c).length <= 2, `At most two lending pools for ${c}.`);
  need(new Set(pools.map((r) => `${r.pool} ${r.asset}`)).size === pools.length, "Each pool may be listed once for each coin.");
  const payee = draft.payee.trim();
  need(!payee || isAddress(payee), "Who expenses are paid to: write a full address, or leave it empty.");
  need(/^[1-9]\d{0,2}$/.test(draft.days) && Number(draft.days) <= 365, "The spending period is a whole number of days, from 1 to 365.");
  const agentDays = draft.agentDays.trim();
  need(!agentDays || (/^[1-9]\d{0,2}$/.test(agentDays) && Number(agentDays) <= RULES_DAYS), `When the agent stops: a whole number of days, from 1 to ${RULES_DAYS}, or nothing.`);
  need(draft.terms.length <= TERMS_MAX, `Written terms: at most ${TERMS_MAX} characters.`);
  need(!textProblem(draft.terms), `Written terms: ${HIDDEN}`);
  const words = draft.terms.trim() ? draft.terms : undefined;
  let price: AssetTermsDto["price"] = null;
  if (mode === "MIXED") {
    const d = draft.price;
    const rateOf = (text: string): bigint => parseDecimal(text.trim(), 7) ?? 0n;
    const [minRate, maxRate] = [rateOf(d.minRate), rateOf(d.maxRate)];
    need(minRate > 0n && minRate < maxRate, "The lowest price must be above 0 and below the highest.");
    const cap = (share: string, most: string, label: string) => ({ bps: pct(share, `${label}, share`, 0, 10), amountAtoms: amount(most, `${label}, amount`) });
    price = {
      pricedDeposit: d.on, haircutBps: pct(d.haircut, "Margin around the price", 2, 20), maxDivergenceBps: pct(d.divergence, "Difference between sources", 0, 2),
      minRate: String(minRate), maxRate: String(maxRate), op: cap(d.opPct, d.opMost, "One addition"), member: cap(d.memberPct, d.memberMost, "One member"),
      period: cap(d.periodPct, d.periodMost, "Everyone"), lifeBps: pct(d.life, "Whole life", 0, 20), xlmMinBps: pct(d.xlmMin, "Lowest XLM share"), xlmMaxBps: pct(d.xlmMax, "Highest XLM share"),
    };
    need(price.op.bps <= price.member.bps && price.member.bps <= price.period.bps && BigInt(price.op.amountAtoms) <= BigInt(price.member.amountAtoms) && BigInt(price.member.amountAtoms) <= BigInt(price.period.amountAtoms),
      "One addition may not be more than one member's part of a period, and that not more than everyone's.");
    need(price.lifeBps >= price.period.bps, "The whole-life share may not be below the share for one period.");
    need(price.xlmMinBps <= price.xlmMaxBps, "The lowest XLM share may not be above the highest.");
  }
  return { terms: { limits: { USDC: limitsOf("USDC"), XLM: limitsOf("XLM"), ...(mode === "EURC_ONLY" ? { EURC: limitsOf("EURC") } : {}) }, pools, payee: payee || null, periodSeconds: Number(draft.days) * 86_400, price, ...(agentDays ? { agentExpiresDays: Number(agentDays) } : {}), ...(words ? { termsText: words } : {}) }, problems };
}

/* ---- what a proposal is made of ---- */

/** How long members are given to sign. */
export const SIGN_DAYS = 14;

/** The hash of the written terms inside the rules in force. Bytes that cannot be read hold none, so nothing matches. */
function hashInForce(from: AssetTermsDto): string {
  try { return decodeParams(fromHex(from.paramsXdr)).termsHash; } catch { return ""; }
}

/**
 * The request for new rules, and beside it what the phone holds the bytes to. `edited` is what the form holds; without
 * it the rules carry on from `from`, or, for the first ones, the agent may do nothing.
 */
export function proposalOf({ mode, members, from, edited, now }: {
  mode: Mode; members: readonly { userId: string; address: string }[]; from: AssetTermsDto | null; edited: Edited | null; now: number;
}): { body: ProposeAssetTermsRequest; terms: ShownTerms } {
  const left = agentDaysLeft(from, now);
  const base: Edited | null = edited ?? (from && {
    limits: from.limits, pools: from.pools.map((p) => ({ pool: p.pool, asset: p.asset, maxExposureBps: p.maxExposureBps })),
    payee: from.expensePayee, periodSeconds: from.periodSeconds, price: from.price, ...(left ? { agentExpiresDays: left } : {}),
  });
  const periodSeconds = base?.periodSeconds ?? 86_400;
  const agentEnd = base?.agentExpiresDays ? { agentExpiresDays: base.agentExpiresDays } : {};
  // What the form holds, or, with no form, the words in force. Nothing else puts text into a proposal.
  const text = edited ? edited.termsText : writtenWords(from?.termsText);
  const written = text === undefined ? {} : { termsText: text };
  return {
    body: {
      memberIds: members.map((m) => m.userId),
      limits: base ? Object.fromEntries(coinsOf(mode).map((c) => [c, base.limits[c]])) : {},
      pools: base?.pools ?? [], periodSeconds, approvalDays: SIGN_DAYS, expiresDays: RULES_DAYS, ...agentEnd,
      ...(base?.payee ? { expensePayee: base.payee } : {}),
      ...(base?.price ? { price: base.price } : {}),
      ...written,
    },
    terms: {
      mode, after: from?.version ?? 0, members: members.map((m) => m.address), limits: base?.limits ?? null, pools: base?.pools ?? [],
      payee: base?.payee ?? null, periodSeconds, approvalDays: SIGN_DAYS, expiresDays: RULES_DAYS, ...agentEnd, price: base?.price ?? null,
      ...written, ...(from && text !== undefined && text === from.termsText ? { wordsInForce: hashInForce(from) } : {}),
    },
  };
}

/* ---- filling the form ---- */

/** Where a new value comes from: the person typed it, picked it from what was offered, or wrote it in a message. */
export type ChangeSource = "typed" | "option" | "message";
/**
 * One value of the form that may be filled. Members, the payee, expense limits, adding at a price, the period's length,
 * the rules' end and written terms have no name here: only a person's own hand changes them.
 */
export type RuleChange = { from: ChangeSource } & (
  | { rule: "maxAction" | "maxPeriodSpend" | "agentBudget"; coin: Coin; atoms: string }
  | { rule: "minLiquidBps"; coin: Coin; bps: number }
  /** The most of this coin lent to this pool. Nothing takes the pool out of the rules. */
  | { rule: "poolShareBps"; coin: Coin; pool: string; bps: number }
  | { rule: "agentDays"; days: number }
);
export interface FilledValue {
  rule: RuleChange["rule"]; coin?: Coin; pool?: string;
  /** As the form writes it: what is in force now, or null for a pool the rules do not name, and what it becomes. */
  now: string | null; next: string; from: ChangeSource;
}

const AMOUNT_FIELD = { maxAction: "maxAction", maxPeriodSpend: "period", agentBudget: "budget" } as const;
/** The names each kind of change holds, besides `rule` and `from`. */
const NAMES: Record<RuleChange["rule"], readonly string[]> = {
  maxAction: ["coin", "atoms"], maxPeriodSpend: ["coin", "atoms"], agentBudget: ["coin", "atoms"],
  minLiquidBps: ["coin", "bps"], poolShareBps: ["coin", "pool", "bps"], agentDays: ["days"],
};

/** Refuses anything a change may not say, whatever its type claims: what arrives here was built at run time. */
function checkedChange(change: unknown, mode: Mode): RuleChange {
  const refuse = (): never => { throw new Error("The form cannot be filled with this."); };
  if (!change || typeof change !== "object") refuse();
  const c = change as Record<string, unknown>;
  if (typeof c.rule !== "string" || !Object.hasOwn(NAMES, c.rule)) refuse();
  const names = [...NAMES[c.rule as RuleChange["rule"]], "rule", "from"];
  if (Object.keys(c).sort().join() !== names.sort().join()) refuse();
  if (c.from !== "typed" && c.from !== "option" && c.from !== "message") refuse();
  const whole = (value: unknown, from: number, to: number) => typeof value === "number" && Number.isInteger(value) && value >= from && value <= to;
  if ("coin" in c && !coinsOf(mode).includes(c.coin as Coin)) refuse();
  if ("atoms" in c && !(typeof c.atoms === "string" && /^(0|[1-9]\d{0,18})$/.test(c.atoms) && BigInt(c.atoms) < 1n << 63n)) refuse();
  if ("bps" in c && !whole(c.bps, 0, 10_000)) refuse();
  if ("days" in c && !whole(c.days, 1, RULES_DAYS)) refuse();
  if ("pool" in c && !(typeof c.pool === "string" && isAddress(c.pool))) refuse();
  return c as unknown as RuleChange;
}

/** Makes one checked change to a draft, in place. What it replaced, or null where nothing differs. */
function applyChange(draft: Draft, change: RuleChange): { now: string | null; next: string } | null {
  const differs = (now: string | null, next: string) => (next === (now ?? "0") ? null : { now, next });
  if (change.rule === "agentDays") {
    const made = differs(draft.agentDays, String(change.days));
    if (made) draft.agentDays = made.next;
    return made;
  }
  if (change.rule === "minLiquidBps") {
    const made = differs(draft.coins[change.coin].keep, shownPct(change.bps));
    if (made) draft.coins[change.coin].keep = made.next;
    return made;
  }
  if (change.rule === "poolShareBps") {
    const at = draft.pools.findIndex((r) => r.pool === change.pool && r.coin === change.coin);
    const made = differs(draft.pools[at]?.most ?? null, shownPct(change.bps));
    if (!made) return null;
    if (change.bps === 0) draft.pools.splice(at, 1);
    else if (at >= 0) draft.pools[at] = { ...draft.pools[at]!, most: made.next };
    else {
      if (!reviewedPools().some((r) => r.pool === change.pool && r.coins.includes(TOKENS[change.coin]))) throw new Error("The form cannot be filled with this.");
      draft.pools.push({ pool: change.pool, coin: change.coin, most: made.next });
    }
    return made;
  }
  const field = AMOUNT_FIELD[change.rule];
  const made = differs(draft.coins[change.coin][field], shownAmount(change.atoms));
  if (made) draft.coins[change.coin][field] = made.next;
  return made;
}

/**
 * The form's values with these changes made to the rules in force, and what each change replaces. Only what differs is
 * listed. A pool the rules do not name yet must be on the reviewed list.
 */
export function fillRules(current: { mode: Mode; terms: AssetTermsDto | null; now: number }, changes: readonly RuleChange[]): { draft: Draft; changed: FilledValue[] } {
  const refuse = (): never => { throw new Error("The form cannot be filled with this."); };
  if (!Array.isArray(changes)) refuse();
  const draft = draftFrom(current.terms, current.now);
  const changed: FilledValue[] = [];
  const seen = new Set<string>();
  for (const change of changes.map((c) => checkedChange(c, current.mode))) {
    const coin = "coin" in change ? { coin: change.coin } : {};
    const pool = "pool" in change ? { pool: change.pool } : {};
    const target = `${change.rule} ${coin.coin} ${pool.pool}`;
    if (seen.has(target)) refuse();
    seen.add(target);
    const made = applyChange(draft, change);
    if (made) changed.push({ rule: change.rule, ...coin, ...pool, ...made, from: change.from });
  }
  return { draft, changed };
}

/** What a form already holds, with one more change the person chose. It is checked as any filled value is. */
export function withChange(draft: Draft, change: RuleChange, mode: Mode): Draft {
  const next = structuredClone(draft);
  applyChange(next, checkedChange(change, mode));
  return next;
}

/** What the form holds for one thing that may be filled, as it writes it; null for a pool it does not list. */
export function heldValue(draft: Draft, of: { rule: RuleChange["rule"]; coin: Coin | null; pool: string | null }): string | null {
  if (of.rule === "agentDays") return draft.agentDays;
  if (!of.coin) return null;
  if (of.rule === "poolShareBps") return draft.pools.find((r) => r.pool === of.pool && r.coin === of.coin)?.most ?? null;
  return of.rule === "minLiquidBps" ? draft.coins[of.coin].keep : draft.coins[of.coin][AMOUNT_FIELD[of.rule]];
}

/**
 * Limits that cannot all bite. The server and the contract take them as they are, so nothing is refused here: the form
 * says it before the person goes on.
 */
export function limitWarnings(draft: Draft, mode: Mode): string[] {
  return coinsOf(mode).flatMap((coin) => {
    const d = draft.coins[coin];
    const [once, period, total] = [d.maxAction, d.period, d.budget].map((v) => parseDecimal(v.trim() || "0", USDC_DECIMALS));
    const said: string[] = [];
    if (once != null && period != null && once > period) said.push(`At once (${coinAmount(once, coin)}) is more than one period allows (${coinAmount(period, coin)}).`);
    if (period != null && total != null && period > total) said.push(`One period (${coinAmount(period, coin)}) is more than the total allows (${coinAmount(total, coin)}).`);
    return said;
  });
}
