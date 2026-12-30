/**
 * The rules in a few lines, for reading before signing. From the editor before anything is proposed, and from the signed
 * bytes once it has been. The approval itself shows every rule from the bytes it signs.
 */
import { formatAtoms, grouped, parseDecimal, USDC_DECIMALS } from "../../../lib/amount.ts";
import { coinAt, coinsOf, slotOf, type Coin, type Mode } from "../../../lib/asset-groups.ts";
import type { AssetParams } from "../../../lib/asset-groups-params.ts";
import type { Edited } from "../../../lib/asset-groups-rules.ts";
import { dateTime } from "../../../lib/network.ts";
import { extras, lendable, may, NO_TERMS_HASH, payable, per, type Powers } from "../decisions-tab/plain.ts";
import type { IconName } from "../../../ui/icons.tsx";

interface Limit { action: bigint; period: bigint; total: bigint; keepBps: bigint; expenseOp: bigint; expensePeriod: bigint }
export interface Shown {
  coins: readonly Coin[];
  limits: Record<Coin, Limit>;
  pools: { coin: Coin; address: string; bps: bigint }[];
  payee: string | null;
  periodSeconds: bigint;
  priced: boolean;
  ends: string;
  /** The same rules as the Decisions cards read them, so both say a power by one rule. */
  rules: Powers;
}

function shownFrom(rules: Powers, ends: string): Shown {
  const limit = (c: Coin): Limit => {
    const t = rules.assets[slotOf(c)]!;
    return { action: t.maxAction, period: t.maxPeriodSpend, total: t.agentBudget, keepBps: BigInt(t.minLiquidBps), expenseOp: t.expenseMaxOp, expensePeriod: t.expenseMaxPeriod };
  };
  return {
    coins: coinsOf(rules.mode), limits: { USDC: limit("USDC"), XLM: limit("XLM"), EURC: limit("EURC") },
    pools: rules.pools.map((r) => ({ coin: coinAt(rules.mode, r.asset), address: r.pool, bps: BigInt(r.maxExposureBps) })),
    payee: rules.expensePayee[0] ?? null, periodSeconds: rules.periodSecs, priced: !!rules.price[0]?.pricedDeposit, ends, rules,
  };
}

/** What a proposal of these terms would hold. Without them, the agent may do nothing. */
export function shownOf(edited: Edited | null, mode: Mode): Shown {
  const limit = (c: Coin) => {
    const l = coinsOf(mode).includes(c) ? edited?.limits[c] : undefined;
    return {
      maxAction: BigInt(l?.maxActionAtoms ?? 0), maxPeriodSpend: BigInt(l?.maxPeriodSpendAtoms ?? 0), agentBudget: BigInt(l?.agentBudgetAtoms ?? 0),
      minLiquidBps: l?.minLiquidBps ?? 0, expenseMaxOp: BigInt(l?.expenseMaxOpAtoms ?? 0), expenseMaxPeriod: BigInt(l?.expenseMaxPeriodAtoms ?? 0),
    };
  };
  return shownFrom({
    mode, assets: [limit(coinAt(mode, 0)), limit("XLM")],
    pools: (edited?.pools ?? []).map((p) => ({ pool: p.pool, asset: slotOf(p.asset), wasmHash: "", maxExposureBps: p.maxExposureBps })),
    expensePayee: edited?.payee ? [edited.payee] : [], periodSecs: BigInt(edited?.periodSeconds ?? 86_400),
    price: edited?.price ? [edited.price] : [],
    // The first rules are never proposed with written terms.
    termsHash: NO_TERMS_HASH,
  }, "Rules end in a year");
}

/** The same, read from the bytes a member would sign. */
export const shownOfParams = (p: AssetParams): Shown => shownFrom(p, `Rules end ${dateTime(Number(p.expiresAt) * 1000)}`);

export const shortAddress = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;
const percent = (bps: bigint): string => `${formatAtoms(bps, 2)}%`;

export interface Line { icon: IconName; text: string }

/** Shorter than the signed rules, never milder: a power stands here by the same rule as on a Decisions card. */
export function ruleLines(s: Shown): Line[] {
  const out: Line[] = [];
  const each = per(s.periodSeconds);
  if (!s.coins.some((c) => may(s.rules, c))) out.push({ icon: "key", text: "The agent only holds the money" }, { icon: "swap", text: "Nothing is lent" });
  else {
    const pools = lendable(s.rules);
    for (const coin of s.coins) {
      if (!may(s.rules, coin)) { out.push({ icon: "cross", text: `Does nothing with ${coin}` }); continue; }
      const l = s.limits[coin];
      const lent = pools.filter((p) => p.asset === slotOf(coin)).reduce((t, p) => t + BigInt(p.maxExposureBps), 0n);
      out.push(
        { icon: "swap", text: lent > 0n ? `May lend up to ${percent(lent > 10_000n ? 10_000n : lent)} of the ${coin}` : `Lends none of the ${coin}` },
        { icon: "up", text: `At most ${grouped(l.action)} ${coin} at once, ${grouped(l.period)} ${each}, ${grouped(l.total)} while these rules last` },
        { icon: "wallet", text: `Keeps at least ${percent(l.keepBps)} of the ${coin} in cash` },
      );
    }
  }
  const paying = payable(s.rules);
  if (!paying.length) out.push({ icon: "business", text: "Pays no expenses" });
  else {
    out.push({
      icon: "business",
      text: `Pays expenses to ${shortAddress(s.payee!)}: ${paying.map((p) => `up to ${grouped(p.once)} ${p.coin} at once, ${grouped(p.period)} ${each}`).join("; ")}`,
    });
  }
  for (const row of extras(s.rules)) {
    if (row.key === "price" && row.note) out.push({ icon: "refresh", text: `Members may add one coin at a price: ${row.note}. For testing only` });
    if (row.key === "words") out.push({ icon: "copy", text: row.note ? `Written terms: ${row.note}` : "No written terms" });
  }
  out.push({ icon: "save", text: s.ends });
  return out;
}

/** The most the agent may spend while these rules last when a group only lends a little. */
export const LEND_TOTAL = "1000";

export const units = (text: string): bigint => parseDecimal(text, USDC_DECIMALS) ?? 0n;
