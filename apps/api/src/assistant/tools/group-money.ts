/**
 * The group's money, from the reads its Money page makes. A part of a whole in percent, and what one member's share
 * of an older pool is worth, are worked out only by the web app, so they are not given.
 */
import { ASSET_INDEX } from "@sync-stellar/asset-groups";
import type { ToolInput } from "@sync-stellar/assistant/shapes";
import { decodeAssetParams } from "@sync-stellar/mandate";
import type { AssetBalances, AssetTermsView, AssetWithdrawalDto, Mandate, Redemption } from "@sync-stellar/schemas";
import {
  amount, done, groupOf, money, read, recordLook, refuse, sentence, Stop, unknown, words,
  type Ctx, type FactCoin, type Draft, type Got,
} from "./kit.ts";

export type GroupKind = "COINS" | "VAULT";
export async function kindOf(ctx: Ctx): Promise<GroupKind> {
  const got = await read(ctx, () => ctx.deps.ports.assetGroups.holds(groupOf(ctx)));
  if (!got.ok) throw new Stop(got.code);
  return got.value ? "COINS" : "VAULT";
}
export const coinService = (ctx: Ctx) => {
  const service = ctx.deps.ports.assetGroups.service;
  if (!service) throw new Stop("NOT_SET_UP");
  return service;
};

/** The pages' own limits for how old a price may be, in seconds: the most that any signed rules may say. */
const oldestPrice = (price: { source: string; pair: string }): number =>
  price.source === "REFLECTOR" ? 600 : price.pair === "XLM/USD" ? 14_400 : 90_000;
const CLOCKS_APART_SECS = 120;

/**
 * The whole value of a coin group, as its page estimates it: nothing when a price is missing, old or refused, so that
 * no such price is ever used in a sum.
 */
export function coinValue(ctx: Ctx, balances: AssetBalances): Draft {
  const { value } = balances;
  const coin = balances.baseAsset;
  const about = { source: "LEDGER" as const, ledger: balances.ledger };
  if (value.status !== "OK") {
    return unknown(ctx, "GROUP_VALUE", { ...about, coin }, /diverg|disagree/i.test(value.reason) ? "DISPUTED" : "UNKNOWN");
  }
  const written = value.prices.map((p) => (p.time === null ? Number.NaN : Date.parse(p.time)));
  const old = value.prices.some((p, i) => {
    const age = (ctx.now.getTime() - written[i]!) / 1000;
    // A price from later than now is no price of now. Two clocks may differ by a little.
    return Number.isNaN(age) || age < -CLOCKS_APART_SECS || age > oldestPrice(p);
  });
  if (old) return unknown(ctx, "GROUP_VALUE", { source: "PRICE_FEED", coin });
  // A value that rests on prices is as old as the oldest of them.
  const priced = written.length > 0 ? { source: "PRICE_FEED" as const, at: new Date(Math.min(...written)), ledger: balances.ledger } : about;
  return value.lowAtoms === value.highAtoms
    ? money(ctx, "GROUP_VALUE", coin, value.lowAtoms, priced)
    : words(ctx, "GROUP_VALUE", `about ${amount(value.lowAtoms, coin)} to ${amount(value.highAtoms, coin)}, an estimate and not a payment`, priced);
}

/** Why a withdrawal waits, in our words. */
const WAITING: Record<string, string> = {
  READY_TO_PAY: "ready to be paid", READY_TO_UNWIND: "money has to come out of a pool first", MEMBER_SIGNATURE_NEEDED: "it needs the member's approval",
  MEMBER_UNWIND_NEEDED: "it needs the member's approval", WAITING_FOR_LIQUIDITY: "the pool cannot pay it out yet", POOL_ILLIQUID: "the pool cannot pay it out yet",
  CASH_HELD_FOR_OTHER_EXITS: "the cash is held for earlier withdrawals", BELOW_MINIMUM: "it would pay less than the member accepts",
  BELOW_MIN_OUT: "it would pay less than the member accepts", NOTHING_TO_PAY: "there is nothing to pay", EXPIRED: "its time ran out",
  TRANSACTION_UNRESOLVED: "a transaction has no known outcome yet", UNREADABLE: "it cannot be read right now", VAULT_UNPRICED: "the pool cannot be valued right now",
  LAST_ATTEMPT_FAILED: "the last attempt failed", READY_TO_SELL: "something has to be sold first", SALE_SIGNATURE_NEEDED: "it needs the member's approval",
  SALE_UNAVAILABLE: "what has to be sold cannot be sold now", SALE_UNKNOWN: "a sale has no known outcome yet",
};
const why = (reason: string | null): string => (reason !== null && WAITING[reason] ? `: ${WAITING[reason]}` : "");
const MOST_OWN = 5;

/** How many withdrawals of anybody are open: what the page shows of other members' withdrawals. */
const waiting = (ctx: Ctx, n: number): Draft =>
  sentence(ctx, "WAITING_WITHDRAWALS", n === 0 ? "No withdrawals are waiting to be paid." : n === 1 ? "1 withdrawal is waiting to be paid." : `${n} withdrawals are waiting to be paid.`,
    { source: "RECORDS", pending: n === 0 ? null : "NOT_PAID" });

function ownCoinWithdrawals(ctx: Ctx, mine: readonly AssetWithdrawalDto[]): Draft[] {
  const person = ctx.turn.names.person(ctx.userId);
  return mine.slice(0, MOST_OWN).flatMap((w) => {
    const about = { source: "RECORDS" as const, person, at: w.updatedAt };
    if (w.state === "PAID") {
      const paid = w.amounts.filter((a) => a.status === "PAID");
      if (paid.length === 0) return [unknown(ctx, "WITHDRAWAL", about)];
      return paid.map((a) => money(ctx, "WITHDRAWAL", a.asset, a.atoms, { ...about, source: "LEDGER" }));
    }
    const pending = w.state === "OPEN" ? "NOT_PAID" : w.state === "PREPARED" ? "NOT_ON_LEDGER" : "NOT_PAID_OUT";
    return [sentence(ctx, "WITHDRAWAL", `Your withdrawal${w.state === "OPEN" ? why(w.reason) : ""}.`, { ...about, pending })];
  });
}

function ownVaultWithdrawals(ctx: Ctx, mine: readonly Redemption[]): Draft[] {
  const person = ctx.turn.names.person(ctx.userId);
  return mine.slice(0, MOST_OWN).map((r) => {
    const about = { source: "RECORDS" as const, person, at: r.updatedAt };
    if (r.state === "PAID") return money(ctx, "WITHDRAWAL", "USDC", r.payoutAtoms, { ...about, source: "LEDGER" });
    return sentence(ctx, "WITHDRAWAL", `Your withdrawal${r.state === "OPEN" ? why(r.reason) : ""}.`, { ...about, pending: r.state === "OPEN" ? "NOT_PAID" : "NOT_PAID_OUT" });
  });
}

/*
 * "Nothing is lent" is not "nothing can be lost": the agent lends by itself within the signed rules. These say whether it
 * may; a pause can be lifted, so paused rules still let it.
 */
const unixSeconds = (ctx: Ctx): bigint => BigInt(Math.floor(ctx.now.getTime() / 1000));

function coinMayBeLent(ctx: Ctx, view: AssetTermsView, coin: FactCoin): boolean | null {
  const active = view.active;
  if (!active || active.agentRevoked) return false;
  try {
    const params = decodeAssetParams(active.paramsXdr).params;
    const index = ASSET_INDEX[coin];
    const rule = params.assets[index];
    const at = unixSeconds(ctx);
    return params.agentExpiresAt > at && params.expiresAt > at && rule.maxAction > 0n && rule.maxPeriodSpend > 0n && rule.agentBudget > 0n
      && rule.minLiquidBps < 10_000 && params.pools.some((p) => p.asset === index && p.maxExposureBps > 0);
  } catch {
    return null;
  }
}

function mandateLetsLend(ctx: Ctx, mandates: readonly Mandate[]): boolean {
  const active = mandates.filter((m) => m.state === "ACTIVE" || m.state === "PAUSED").sort((a, b) => b.version - a.version)[0];
  if (!active) return false;
  const p = active.params;
  const at = unixSeconds(ctx);
  return BigInt(p.agentExpiresAt) > at && BigInt(p.expiresAt) > at && p.maxAction !== "0" && p.maxPeriodSpend !== "0" && p.agentBudget !== "0"
    && p.minLiquidBps < 10_000 && p.pools.some((pool) => pool.maxExposureBps > 0);
}

/** Keeps the failed reads, so that a call where nothing could be read is refused rather than answered empty. */
function reads(ctx: Ctx) {
  const failed: Got<unknown>[] = [];
  let answered = 0;
  return {
    async of<T>(wanted: boolean, from: () => Promise<T>): Promise<Got<T> | null> {
      if (!wanted) return null;
      const got = await read(ctx, from);
      if (got.ok) answered++;
      else failed.push(got);
      return got;
    },
    refusal: () => (answered === 0 && failed[0] && !failed[0].ok ? failed[0].code : null),
  };
}

export async function groupMoney(ctx: Ctx, input: ToolInput<"group_money">) {
  const groupId = groupOf(ctx);
  const parts = new Set(input.parts);
  const mayOwn = ctx.turn.place !== "GROUP" && ctx.turn.place !== "CATCH_UP";
  const person = (userId: string) => ctx.turn.names.person(userId);
  const run = reads(ctx);
  const facts: Draft[] = [];
  const { ports } = ctx.deps;

  if ((await kindOf(ctx)) === "COINS") {
    const service = coinService(ctx);
    const [balances, holders, withdrawals, terms] = await Promise.all([
      run.of(parts.has("HOLDINGS") || parts.has("LENT_OUT") || parts.has("WAITING_WITHDRAWALS") || (parts.has("SHARES") && mayOwn), () => service.balances(ctx.userId, groupId)),
      run.of(parts.has("SHARES"), () => service.holders(ctx.userId, groupId)),
      run.of(parts.has("WAITING_WITHDRAWALS"), () => service.withdrawals(ctx.userId, groupId)),
      // Read only to say how "nothing is lent" is to be taken: it is no part of the money, so it refuses nothing.
      parts.has("LENT_OUT") ? read(ctx, () => service.terms(ctx.userId, groupId)) : null,
    ]);
    const refusal = run.refusal();
    if (refusal) return refuse(refusal);
    if (balances && !balances.ok) {
      if (parts.has("HOLDINGS")) {
        facts.push(unknown(ctx, "GROUP_HELD"), unknown(ctx, "GROUP_CASH"), unknown(ctx, "GROUP_VALUE"));
        recordLook(ctx, "GROUP_CASH", "FAILED", 0);
      }
      if (parts.has("LENT_OUT")) facts.push(unknown(ctx, "GROUP_LENT"));
      if (parts.has("WAITING_WITHDRAWALS")) facts.push(unknown(ctx, "GROUP_SET_ASIDE"));
    }
    if (balances?.ok) {
      const b = balances.value;
      const about = { source: "LEDGER" as const, ledger: b.ledger };
      if (parts.has("HOLDINGS")) {
        facts.push(coinValue(ctx, b));
        recordLook(ctx, "GROUP_CASH", "WHOLE", b.assets.length + 1);
      }
      for (const a of b.assets) {
        if (parts.has("HOLDINGS")) {
          facts.push(money(ctx, "GROUP_HELD", a.asset, a.heldAtoms, about), money(ctx, "GROUP_CASH", a.asset, a.cashAtoms, about));
        }
        if (parts.has("HOLDINGS") || parts.has("WAITING_WITHDRAWALS")) {
          // Part of the cash above, so never a figure of its own that could be added to it.
          if (a.reservedExitAtoms !== "0") facts.push(sentence(ctx, "GROUP_SET_ASIDE", `${amount(a.reservedExitAtoms, a.asset)} of the group cash is set aside for withdrawals.`, about));
        }
        if (parts.has("LENT_OUT") || (parts.has("HOLDINGS") && a.inPoolsAtoms !== "0")) {
          if (a.inPoolsAtoms !== "0") {
            facts.push(money(ctx, "GROUP_LENT", a.asset, a.inPoolsAtoms, about));
            continue;
          }
          const only = b.assets.length === 1;
          const may = terms?.ok ? coinMayBeLent(ctx, terms.value, a.asset) : null;
          const none = only ? "Nothing is lent out" : `No ${a.asset} is lent out`;
          facts.push(sentence(ctx, "GROUP_LENT", may === false ? `${none}.`
            : may ? `${none} now, but today's rules let the agent lend ${only ? a.asset : "it"}.`
              : `${none} now. Whether the agent may lend${only ? "" : " it"} is not known.`, { ...about, coin: a.asset }));
        }
      }
      if (parts.has("SHARES") && mayOwn) {
        if (b.me.sharesAtoms === "0") facts.push(sentence(ctx, "YOUR_SHARE", "You hold no share of this group's money.", about));
        else {
          const first: FactCoin = b.mode === "EURC_ONLY" ? "EURC" : "USDC";
          for (const [coin, atoms] of [[first, b.me.claim.usdcAtoms], ["XLM", b.me.claim.xlmAtoms]] as const) {
            if (atoms !== "0") facts.push(money(ctx, "YOUR_SHARE_VALUE", coin, atoms, about));
          }
        }
      }
    }
    if (holders?.ok) {
      for (const h of holders.value.holders) {
        if (h.userId === null) continue;
        facts.push(sentence(ctx, "MEMBER_SHARE", h.sharesAtoms === "0" ? "{name} holds no share." : "{name} holds a share of the money.", { source: "LEDGER", person: person(h.userId) }));
      }
    } else if (holders) facts.push(unknown(ctx, "MEMBER_SHARE"));
    if (withdrawals?.ok) {
      const list = withdrawals.value.withdrawals;
      facts.push(waiting(ctx, list.filter((w) => w.state === "OPEN").length));
      if (mayOwn) facts.push(...ownCoinWithdrawals(ctx, list.filter((w) => w.mine)));
      recordLook(ctx, "GROUP_WAITING_WITHDRAWALS", "WHOLE", list.length);
    } else if (withdrawals) {
      facts.push(unknown(ctx, "WITHDRAWAL"));
      recordLook(ctx, "GROUP_WAITING_WITHDRAWALS", "FAILED", 0);
    }
    // These groups borrow nothing.
    if (parts.has("DEBT")) {
      facts.push(unknown(ctx, "GROUP_DEBT", {}, "NOT_OFFERED"));
      recordLook(ctx, "GROUP_DEBT", "FAILED", 0);
    }
    return done(ctx, { facts });
  }

  const [view, strategies, shares, redemptions] = await Promise.all([
    run.of(parts.has("HOLDINGS") || parts.has("WAITING_WITHDRAWALS") || (parts.has("SHARES") && mayOwn), () => ports.vault.view(ctx.userId, groupId)),
    run.of(parts.has("HOLDINGS") || parts.has("LENT_OUT") || parts.has("DEBT"), () => ports.strategy.strategies(ctx.userId, groupId)),
    run.of(parts.has("SHARES"), () => ports.vault.shares(ctx.userId, groupId)),
    run.of(parts.has("WAITING_WITHDRAWALS"), () => ports.vault.redemptions(ctx.userId, groupId)),
  ]);
  // As the page does: with no contracts there is no pool, whatever else answered.
  if ([view, strategies, shares].some((r) => r && !r.ok && r.refusal === "NOT_DEPLOYED")) return refuse("NOT_SET_UP");
  const refusal = run.refusal();
  if (refusal) return refuse(refusal);

  if (view) {
    // What the page will not draw from, this will not say: confirmed values of a reading that is in order.
    const seen = view.ok && view.value.quality === "OK" ? view.value.confirmed : null;
    if (seen) {
      const about = { source: "LEDGER" as const, ledger: seen.ledger, at: seen.observedAt };
      if (parts.has("HOLDINGS")) {
        facts.push(money(ctx, "GROUP_VALUE", "USDC", seen.navAtoms, about), money(ctx, "GROUP_CASH", "USDC", seen.liquidAtoms, about));
        recordLook(ctx, "GROUP_CASH", "WHOLE", 2);
      }
      if ((parts.has("HOLDINGS") || parts.has("WAITING_WITHDRAWALS")) && seen.reservedExitAtoms !== "0") {
        facts.push(sentence(ctx, "GROUP_SET_ASIDE", `${amount(seen.reservedExitAtoms, "USDC")} is set aside for withdrawals.`, about));
      }
      if (parts.has("SHARES") && mayOwn) {
        facts.push(sentence(ctx, "YOUR_SHARE", seen.myShares === "0" ? "You hold no share of this group's money." : "You hold a share of this group's money.", about));
      }
    } else {
      if (parts.has("HOLDINGS")) {
        facts.push(unknown(ctx, "GROUP_VALUE", { coin: "USDC" }), unknown(ctx, "GROUP_CASH", { coin: "USDC" }));
        recordLook(ctx, "GROUP_CASH", "FAILED", 0);
      }
      if (parts.has("WAITING_WITHDRAWALS")) facts.push(unknown(ctx, "GROUP_SET_ASIDE", { coin: "USDC" }));
      if (parts.has("SHARES") && mayOwn) facts.push(unknown(ctx, "YOUR_SHARE"));
    }
  }
  if (strategies?.ok) {
    const s = strategies.value;
    const about = { source: "LEDGER" as const };
    if (parts.has("LENT_OUT") || parts.has("HOLDINGS")) {
      const only = s.holdings.length === 1 ? s.holdings[0]! : null;
      if (s.holdings.length === 0) {
        const mandates = await read(ctx, () => ports.mandate.list(ctx.userId, groupId));
        const may = mandates.ok ? mandateLetsLend(ctx, mandates.value) : null;
        facts.push(sentence(ctx, "GROUP_LENT", may === false ? "Nothing is lent out."
          : may ? "Nothing is lent out now, but today's rules let the agent lend."
            : "Nothing is lent out now. Whether the agent may lend is not known.", about));
      }
      else if (only) facts.push(money(ctx, "GROUP_LENT", "USDC", only.valueAtoms, about));
      else {
        for (const h of s.holdings) {
          facts.push(h.valueAtoms === null ? unknown(ctx, "GROUP_LENT", { ...about, coin: "USDC" })
            : words(ctx, "GROUP_LENT", `${h.name}: ${amount(h.valueAtoms, "USDC")}`, about));
        }
      }
    }
    if (parts.has("DEBT")) {
      facts.push(money(ctx, "GROUP_DEBT", "USDC", s.debtAtoms, about));
      recordLook(ctx, "GROUP_DEBT", "WHOLE", 1);
    }
  } else if (strategies) {
    if (parts.has("LENT_OUT")) facts.push(unknown(ctx, "GROUP_LENT", { coin: "USDC" }));
    if (parts.has("DEBT")) {
      facts.push(unknown(ctx, "GROUP_DEBT", { coin: "USDC" }));
      recordLook(ctx, "GROUP_DEBT", "FAILED", 0);
    }
  }
  if (shares?.ok) {
    for (const m of shares.value.members) {
      facts.push(sentence(ctx, "MEMBER_SHARE", m.shares === "0" ? "{name} holds no share." : "{name} holds a share of the money.", { source: "LEDGER", person: person(m.userId) }));
    }
  } else if (shares) facts.push(unknown(ctx, "MEMBER_SHARE"));
  if (redemptions?.ok) {
    facts.push(waiting(ctx, redemptions.value.filter((r) => r.state === "OPEN").length));
    if (mayOwn) facts.push(...ownVaultWithdrawals(ctx, redemptions.value.filter((r) => r.mine)));
    recordLook(ctx, "GROUP_WAITING_WITHDRAWALS", "WHOLE", redemptions.value.length);
  } else if (redemptions) {
    facts.push(unknown(ctx, "WITHDRAWAL"));
    recordLook(ctx, "GROUP_WAITING_WITHDRAWALS", "FAILED", 0);
  }
  return done(ctx, { facts });
}
