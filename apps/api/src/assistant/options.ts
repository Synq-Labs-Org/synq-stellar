/**
 * What a coin group could do with one coin, worked out from the group's own reads for the person asking, and put into
 * the words of a card. The same reading serves the option a person presses, which is worked out again from the ledger.
 */
import { createHash } from "node:crypto";
import { coinOptions, OPTION_REASONS, type CoinOption, type CoinOptions, type OptionInput, type RuleChange } from "@sync-stellar/optimizer";
import { ASSET_INDEX } from "@sync-stellar/asset-groups";
import type { CardDraft } from "@sync-stellar/assistant/check";
import { CARD_TITLES, type Card, type Coin } from "@sync-stellar/assistant/shapes";
import { formatAtoms } from "@sync-stellar/domain";
import { testMoney } from "@sync-stellar/intelligence";
import { decodeAssetParams } from "@sync-stellar/mandate";
import { amount, must, read, Stop, type Reader, type Wired } from "./tools/kit.ts";

/**
 * What one move of the lending agent costs the group: nothing. Its transaction is sent from the service's own account,
 * which pays the network fee and may be no account of the group (packages/asset-agent/src/agent.ts, "source"; tested in
 * tests/adversarial/asset-agent, "pays fees from the service's account"). The vault lets exactly the amount go to the
 * pool (contracts/asset-vault/src/blend.rs, `supply`), and the pool charges no fee to put in or take out.
 */
const AGENT_MOVE_FEE_ATOMS = 0n;
/** The period the rules form offers where no rules are signed. */
const FORM_PERIOD_SECS = 86_400n;
/** From this status on the pool takes no new money. */
const ON_ICE = 2;

export type OptionsInput = Omit<OptionInput, "days" | "askedCashBps">;
export interface Reading {
  readonly input: OptionsInput;
  /** Of the ledger figures and rules above: it changes when they move, and not with interest alone. */
  readonly basis: string;
  /** Of the rules in force, so that a form is filled onto the same ones. Null: none are signed. */
  readonly rulesHash: string | null;
  readonly coin: Coin;
  readonly mode: "USDC_ONLY" | "XLM_ONLY" | "MIXED";
  /** The reviewed pool, or null when none takes the coin. */
  readonly pool: string | null;
  readonly asAt: string;
}

type Ctx = Reader & { readonly deps: Wired };
const seconds = (date: Date): bigint => BigInt(Math.floor(date.getTime() / 1000));

/** Reads as this person, through the services their own pages use. A part that cannot be read is not known. */
export async function readForOptions(ctx: Ctx, userId: string, groupId: string, coin: Coin, now: Date): Promise<Reading> {
  const { assetGroups } = ctx.deps.ports;
  if (!(await must(ctx, () => assetGroups.holds(groupId)))) throw new Stop("NOT_OFFERED");
  const service = assetGroups.service;
  if (!service) throw new Stop("NOT_SET_UP");
  const [view, balances, terms, reviewed] = await Promise.all([
    must(ctx, () => service.view(userId, groupId)),
    read(ctx, () => service.balances(userId, groupId)),
    read(ctx, () => service.terms(userId, groupId)),
    read(ctx, () => service.reviewedPools(userId, groupId)),
  ]);
  const token = view.assets.find((a) => a.asset === coin)?.contract;
  if (token === undefined || view.mode === null || view.mode === "EURC_ONLY") throw new Stop("NOT_OFFERED");
  const listed = reviewed.ok ? reviewed.value.coins.find((c) => c.asset === coin)?.pools[0] ?? null : undefined;
  const lending = ctx.deps.lending;
  const figures = listed && lending ? await read(ctx, () => lending(listed.pool, token)) : null;
  const at = seconds(now);

  const signed = (() => {
    if (!terms.ok) return undefined;
    if (!terms.value.active) return null;
    try {
      return { active: terms.value.active, params: decodeAssetParams(terms.value.active.paramsXdr).params };
    } catch {
      return undefined;
    }
  })();
  const index = ASSET_INDEX[coin];
  const rules: OptionInput["rules"] = signed === undefined ? "NOT_READ" : signed ? {
    cashKeptBps: BigInt(signed.params.assets[index].minLiquidBps),
    poolShareBps: (() => {
      const rule = signed.params.pools.find((r) => r.pool === listed?.pool && r.asset === index);
      return rule ? BigInt(rule.maxExposureBps) : null;
    })(),
    perPeriodAtoms: signed.params.assets[index].maxPeriodSpend,
    atOnceAtoms: signed.params.assets[index].maxAction,
    inTotalAtoms: signed.params.assets[index].agentBudget,
    // Every other pool the rules name for this coin, whether it is reviewed or not: the agent may lend into it.
    otherPoolsShareBps: (() => {
      const sum = signed.params.pools.reduce((all, r) => (r.asset === index && r.pool !== listed?.pool ? all + BigInt(r.maxExposureBps) : all), 0n);
      return sum > 10_000n ? 10_000n : sum;
    })(),
    agentEndsAt: signed.params.agentExpiresAt,
    rulesEndAt: signed.params.expiresAt,
    paused: signed.active.paused,
    agentStopped: signed.active.agentRevoked,
  } : null;

  const holdings: OptionInput["holdings"] = (() => {
    const row = balances.ok ? balances.value.assets.find((a) => a.asset === coin) : undefined;
    if (!balances.ok || !row) return null;
    const cash = BigInt(row.cashAtoms);
    const aside = BigInt(row.reservedExitAtoms);
    const lent = BigInt(row.inPoolsAtoms);
    const positions = balances.value.positions.filter((p) => p.asset === coin);
    // What each of two pools holds is not said here; anything but the reviewed pool alone counts as elsewhere.
    const ours = positions.length > 0 && positions.every((p) => p.pool === listed?.pool);
    return {
      free: testMoney(coin, cash),
      // As the vault counts it: an earmark the cash no longer covers is off.
      earmarked: testMoney(coin, aside > cash ? 0n : aside),
      positions: lent === 0n ? [] : [{ pool: ours ? listed!.pool : "elsewhere", value: testMoney(coin, lent) }],
      totalShares: BigInt(balances.value.totalShares),
      lockedShares: BigInt(balances.value.lockedShares),
      readAt: at,
    };
  })();

  const pool: OptionInput["pool"] = listed === null ? null : {
    address: listed?.pool ?? "",
    takesDeposits: !listed ? null : figures?.ok && figures.value.status >= ON_ICE ? false : listed.takesDeposits,
    supplyAprWad: figures?.ok ? figures.value.supplyAprWad : null,
    freeAtoms: figures?.ok ? figures.value.freeAtoms : null,
    readAt: figures?.ok ? figures.value.readAt : at,
  };

  // The hash covers every figure of the signed rules. Whether their dates have passed is said beside it.
  const inForce = rules === "NOT_READ" || rules === null ? rules
    : [signed!.active.hash, rules.paused, rules.agentStopped, rules.agentEndsAt > at, rules.rulesEndAt > at];
  const basis = createHash("sha256").update(JSON.stringify([
    coin, holdings?.free.atoms, holdings?.earmarked.atoms, holdings?.totalShares, holdings?.lockedShares,
    holdings?.positions.map((p) => p.pool), inForce, listed?.pool ?? null,
  ], (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))).digest("hex");

  return {
    input: {
      now: at, coin, holdings, pool, rules, periodSecs: signed ? signed.params.periodSecs : FORM_PERIOD_SECS,
      moveFeeAtoms: AGENT_MOVE_FEE_ATOMS,
    },
    basis,
    rulesHash: signed?.active.hash ?? null,
    coin,
    mode: view.mode,
    pool: listed?.pool ?? null,
    asAt: now.toISOString(),
  };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const dateWords = (date: Date): string => `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
const dayOf = (secs: bigint): string => dateWords(new Date(Number(secs) * 1000));
const percentWords = (bps: bigint): string => `${formatAtoms(bps, 2)}%`;
const daysWords = (days: bigint): string => (days === 1n ? "1 day" : `${days} days`);
const periodWords = (secs: bigint): string =>
  secs === 86_400n ? "in a day" : secs % 86_400n === 0n ? `in each ${secs / 86_400n} days` : `in each ${secs / 3_600n} hours`;

export interface Asked {
  readonly days: { readonly days: number; readonly words: string | null };
  /** The asker's own share and name, when they named one. */
  readonly own: { readonly words: string; readonly by: string } | null;
}

/** One sentence for each thing an option would write, beside what is signed now. */
function changeWords(change: RuleChange, coin: Coin, periodSecs: bigint): string {
  const money = (atoms: bigint) => amount(atoms, coin);
  const now = (say: (value: bigint) => string) => (change.from === null ? "no such rule now" : `now ${say(change.from)}`);
  switch (change.field) {
    case "CASH_KEPT_BPS": return `Keep at least ${percentWords(change.to!)} of the ${coin} as cash (${now(percentWords)}).`;
    case "POOL_SHARE_BPS": return change.to === null
      ? `The lending pool leaves the rules (${now((v) => `at most ${percentWords(v)}`)}).`
      : `At most ${percentWords(change.to)} of the ${coin} in the lending pool (${now(percentWords)}).`;
    case "PER_PERIOD_ATOMS": return `The agent may lend at most ${money(change.to!)} ${periodWords(periodSecs)} (${now(money)}).`;
    case "AT_ONCE_ATOMS": return `No single move of the agent's over ${money(change.to!)} (${now(money)}).`;
    case "IN_TOTAL_ATOMS": return `The agent may lend ${money(change.to!)} in all (${now(money)}).`;
    case "AGENT_ENDS_AT": return `The agent's permission ends on ${dayOf(change.to!)} (${now(dayOf)}).`;
  }
}

/** Any rule that lets the agent do more, a later last day included, unless the option lets it lend nothing at all. */
const givesMore = (o: CoinOption): boolean => o.lent?.atoms !== 0n && o.changes.some((change) => change.widens);

export function optionWords(o: CoinOption, reading: Reading, days: bigint, own: Asked["own"]) {
  const { coin, input } = reading;
  const money = (atoms: bigint) => amount(atoms, coin);
  const holdings = input.holdings;
  const lent = o.lent?.atoms ?? null;
  // What the agent may still lend, leaving everything as it is. A step's own rules let it lend what the step says.
  const more = o.kind === "NOW" ? o.mayLendAtoms! : 0n;
  const stuck = o.kind !== "NOW" && lent !== null && o.worstAtoms !== null && o.worstAtoms > lent;
  const added = (() => {
    const later = " What the agent may lend later is not counted.";
    if (lent === 0n) return more === 0n ? "Nothing is added: nothing is lent." : `Nothing is added while nothing is lent.${later}`;
    if (o.addedAtoms === null) return "What it would add is not known.";
    const gain = `Adds ${money(o.addedAtoms)} in ${daysWords(days)}`;
    return more === 0n ? `${gain} if today's rate never changed.` : `${gain} on what is lent today, if today's rate never changed.${later}`;
  })();
  const worst = (() => {
    if (o.worstAtoms === null || more === null) return "How much could be lost is not known.";
    if (o.worstAtoms === 0n) return "Nothing is lent, so nothing can be lost in the pool.";
    if (stuck) return `Up to ${money(o.worstAtoms)} can be lost or stuck, more than the ${money(lent!)} it lends: the pool cannot give it back now.`;
    if (more === 0n) return `Up to all ${money(o.worstAtoms)} lent can be lost or stuck.`;
    return lent === 0n
      ? `Nothing is lent now. Today's rules let the agent lend up to ${money(more)} of what the group holds now, and all of that can be lost or stuck.`
      : `${money(lent!)} is lent now, and today's rules let the agent lend up to ${money(more)} more of what the group holds now: up to ${money(o.worstAtoms)} can be lost or stuck.`;
  })();
  const cash = (() => {
    if (o.cash === null) return "In cash: not known";
    if (!stuck || holdings === null) return `In cash: ${money(o.cash.atoms)}`;
    const ours = holdings.positions.reduce((sum, p) => (p.pool === reading.pool ? sum + p.value.atoms : sum), 0n);
    const free = holdings.free.atoms - holdings.earmarked.atoms + ours - o.worstAtoms!;
    return `In cash: a target of ${money(o.cash.atoms)}. The pool cannot pay all of it now: ${money(free)} is free.`;
  })();
  return {
    kind: o.kind,
    name: o.kind === "NOW" ? "Leave it as it is" : `${percentWords(o.cashBps!)} in cash`,
    share: o.kind === "NOW" ? null : Number(o.cashBps),
    asked: o.kind === "ASKED" ? { by: own!.by, wrote: own!.words } : null,
    cash,
    lent: lent === null ? "Lent to the pool: not known" : `Lent to the pool: ${money(lent)}`,
    added,
    ifRateZero: `Adds ${money(0n)} if the rate falls to 0.`,
    worst,
    takeBack: o.takeBackAtoms === null ? "How much can be taken back now is not known." : `${money(o.takeBackAtoms)} could be taken back at once now.`,
    changes: o.changes.map((change) => changeWords(change, coin, input.periodSecs)),
    rules: o.kind === "NOW" ? "AS_NOW" as const : givesMore(o) ? "MORE_POWER" as const : "NEW" as const,
    figures: {
      cashBps: o.cashBps === null ? null : Number(o.cashBps),
      cash: o.cash === null ? null : String(o.cash.atoms),
      lent: lent === null ? null : String(lent),
      mayLend: more === null ? null : String(more),
      atRisk: o.worstAtoms === null ? null : String(o.worstAtoms),
    },
  };
}

export const workOut = (reading: Reading, days: bigint, askedCashBps: bigint | null): CoinOptions =>
  coinOptions({ ...reading.input, days, askedCashBps });

export function optionsCard(reading: Reading, out: CoinOptions, asked: Asked): CardDraft {
  const options = out.options.map((o) => optionWords(o, reading, out.days, asked.own));
  const { input, coin } = reading;
  const notes: string[] = [];
  if (out.reason === null) {
    notes.push(
      "Counted from the day the rules are signed, on what the group holds now.",
      "After its last day the agent neither lends nor brings lent money back. Members can still leave with their share.",
      `At most a tenth of the ${coin} is lent ${periodWords(input.periodSecs)}, and no single move is bigger.`,
      `Income is shown for ${daysWords(out.days)}, ${asked.days.words === null ? "as you named none" : "as you asked"}. One pool is reviewed, so nothing is split between pools.`,
    );
    const aside = input.holdings!.earmarked.atoms;
    if (aside > 0n) notes.push(`${amount(aside, coin)} is set aside for queued withdrawals and stays in cash.`);
    if (out.askedIsNow) notes.push("The share you named is what the group keeps now, so it is “Leave it as it is”.");
  }
  return {
    type: "OPTIONS",
    net: "Test money",
    title: CARD_TITLES.OPTIONS[coin === "USDC" ? 0 : 1],
    source: { words: "Stellar test network", at: reading.asAt, oneSource: false },
    body: {
      coin,
      basis: reading.basis,
      options,
      worst: out.reason !== null ? options[0]!.worst : "Up to all of what is lent can be lost or stuck, and nobody pays it back.",
      reason: out.reason === null ? null : OPTION_REASONS[out.reason],
      notes,
      pace: out.reason === null ? `At most a tenth is lent ${periodWords(input.periodSecs)}.` : null,
    },
  } satisfies Extract<CardDraft, { type: "OPTIONS" }>;
}

export type OptionsCard = Extract<Card, { type: "OPTIONS" }>;
