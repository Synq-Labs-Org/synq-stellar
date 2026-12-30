/**
 * Builds the `POOL` cards for the reviewed test pools (the Blend lending pools, Sync's own among them, and one Aquarius swap
 * pool).
 * Everything else gets "I have no record of this." with zero network reads. The model receives only reference,
 * type and a closed title of ours — never a figure, a pool's own name or a coin's own name.
 */
import { rpc } from "@stellar/stellar-sdk";
import type { CardDraft } from "@sync-stellar/assistant/check";
import { CARD_TITLES, NO_POOL_RECORD, type Coin, type ReasonCode } from "@sync-stellar/assistant/shapes";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { formatAtoms } from "@sync-stellar/domain";
import {
  LOSS_NO_FEES, lossToZeroLine, poolLoss, type PriceMove,
} from "@sync-stellar/intelligence";
import {
  AQUARIUS_POOL, AQUARIUS_REVIEWED_ON, readAquariusPoolFacts, type AquariusPoolFacts,
} from "@sync-stellar/plugin-aquarius";
import {
  BLEND_POOL, CIRCLE_USDC, EURC_TEST, lendingPool, MAIN_POOL, OWN_POOL, readBlendPoolFacts, SECOND_POOL, XLM,
  type BlendPoolFacts, type BlendReserveFacts, type LendingPoolPin,
} from "@sync-stellar/plugin-blend";

export interface PoolReaders {
  /** One reviewed lending pool; the long-standing one where none is named. */
  readonly blend: (pool?: LendingPoolPin) => Promise<BlendPoolFacts>;
  readonly aquarius: () => Promise<AquariusPoolFacts>;
}

/** Wires the two read-only testnet plugin readers. */
export function createPoolReaders(client: ChainClient): PoolReaders {
  const server = new rpc.Server(client.network.rpcUrl, {
    allowHttp: client.network.rpcUrl.startsWith("http:"),
    timeout: 20_000,
  });
  return {
    blend: (pool) => readBlendPoolFacts(client, pool ? { pool } : {}),
    aquarius: () => readAquariusPoolFacts(server),
  };
}

/** Distinguishes a private question, an unread balance, a missing coin row, and a read amount (including 0). */
export type GroupPart =
  | { readonly kind: "PRIVATE" }
  | { readonly kind: "UNREAD" }
  | { readonly kind: "READ"; readonly USDC: bigint | null; readonly XLM: bigint | null };

export type SwapsStatus = "ENABLED" | "DISABLED" | "UNAVAILABLE" | "UNKNOWN";

export interface LossAmount {
  readonly atoms: bigint;
  readonly coin: Coin | null;
}

export interface PoolCardMove extends PriceMove {
  readonly label: string;
  readonly defaulted: boolean;
}

export interface PoolCardsInput {
  readonly readers: PoolReaders;
  readonly question: string;
  readonly pools: readonly string[];
  readonly what: "ALL" | "LOSS";
  readonly lossAmount: LossAmount | null;
  readonly move: PoolCardMove | null;
  readonly now: Date;
  readonly groupPart?: GroupPart;
  /** The group's part in each lending pool asked about, by address; `groupPart` stands for the first pool alone. */
  readonly groupParts?: Readonly<Record<string, GroupPart>>;
  readonly swapsStatus?: SwapsStatus;
}

const STALE_AFTER_SECS = 60n;
const HIGH_UTIL_7 = 9_500_000n;
const DEFAULT_LOSS_ATOMS = 1_000_000_000n; // 100 USDC
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const short = (addr: string): string => `${addr.slice(0, 4)}…${addr.slice(-4)}`;
const fmt = (atoms: bigint): string => formatAtoms(atoms, 7);
const fmtApr = (wad: bigint): string => `${formatAtoms(wad / 10n ** 12n, 4)}%`;
const fmtUtil = (util7: bigint): string => `${formatAtoms((util7 + 999n) / 1_000n, 2)}%`;

/** Formats "2026-12-22" as "22 Dec 2026". */
function formatShortDate(isoDay: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!match) return isoDay;
  const month = MONTHS_SHORT[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : isoDay;
}

/** How each reviewed lending pool is named on its card. */
const LENDING_WORDS: Readonly<Record<string, { title: (typeof CARD_TITLES.POOL)[number]; read: string }>> = {
  [MAIN_POOL.address]: { title: CARD_TITLES.POOL[0], read: "Blend test pool" },
  [SECOND_POOL.address]: { title: CARD_TITLES.POOL[3], read: "Second Blend test pool" },
  [OWN_POOL.address]: { title: CARD_TITLES.POOL[4], read: "Sync's own test pool" },
};
/** The coins a group lends into this pool, of those a card can count. */
const countedCoins = (pin: LendingPoolPin): ("USDC" | "XLM")[] =>
  ([["USDC", CIRCLE_USDC], ["XLM", XLM]] as const).filter(([, address]) => pin.coins.includes(address)).map(([name]) => name);

function knownCoinName(address: string): "USDC" | "XLM" | "EURC" | null {
  if (address === EURC_TEST) return "EURC";
  if (address === CIRCLE_USDC) return "USDC";
  if (address === XLM) return "XLM";
  return null;
}

function staleWarning(nowSec: bigint, readSec: bigint | null): string | null {
  if (readSec === null) return "The time of this reading is not known.";
  const age = nowSec - readSec;
  return age > STALE_AFTER_SECS ? `This reading is old (${age} seconds ago). Figures may have moved.` : null;
}

function isoOf(sec: bigint | null, fallback: Date): string {
  return sec === null ? fallback.toISOString() : new Date(Number(sec) * 1000).toISOString();
}

function unknownPoolCard(address: string | null, now: Date): CardDraft {
  return {
    type: "POOL",
    net: "Test money",
    title: CARD_TITLES.POOL[2],
    source: { words: "Sync's reviewed list of pools", at: now.toISOString(), oneSource: false },
    body: {
      circle: "UNKNOWN",
      circleLine: NO_POOL_RECORD,
      address,
      coins: [],
      howMuch: [],
      yourPart: null,
      canGetOut: "Sync read nothing about it.",
      costOrRate: [],
      whoCanChange: [],
      wentWrongBefore: [],
      loss: null,
      warnings: [],
    },
  };
}

/** The app's own swap switch, as it was read. Never fixed text. */
function swapsLine(swapsStatus: SwapsStatus): string {
  if (swapsStatus === "DISABLED") return "Swaps are off in Sync now.";
  if (swapsStatus === "UNAVAILABLE") return "Swaps are not available in Sync now.";
  if (swapsStatus === "ENABLED") return "Swaps are on in Sync for personal accounts, not groups.";
  return "Whether swaps are on in Sync could not be read.";
}

const checkedLine = (isoDay: string): string => `Its code was checked on ${formatShortDate(isoDay)}. Checked does not mean safe.`;

/** A loss sum asked of the lending pool: said, never passed over. */
const NOT_THIS_KIND = { asked: "Loss from price moves.", lines: ["That is not this kind of pool."], noFees: null, toZero: null };

function unreadablePoolCard(kind: "BLEND" | "AQUARIUS", input: PoolCardsInput, pin: LendingPoolPin = MAIN_POOL): CardDraft {
  const isBlend = kind === "BLEND";
  return {
    type: "POOL",
    net: "Test money",
    title: isBlend ? LENDING_WORDS[pin.address]!.title : CARD_TITLES.POOL[1],
    source: {
      words: isBlend ? `${LENDING_WORDS[pin.address]!.read}, read failed` : "Aquarius test pool, read failed",
      at: input.now.toISOString(),
      oneSource: false,
    },
    body: {
      circle: "REVIEWED",
      circleLine: isBlend
        ? checkedLine(pin.reviewedOn)
        : `${swapsLine(input.swapsStatus ?? "UNKNOWN")} ${checkedLine(AQUARIUS_REVIEWED_ON)}`,
      address: isBlend ? pin.address : AQUARIUS_POOL,
      coins: [],
      howMuch: [],
      yourPart: isBlend ? groupPartSentence(partIn(input, pin), pin) : null,
      canGetOut: "Sync could not read this pool right now.",
      costOrRate: [],
      whoCanChange: [],
      wentWrongBefore: [],
      loss: isBlend && input.what === "LOSS" ? NOT_THIS_KIND : null,
      warnings: ["Whether this pool is open could not be read."],
    },
  };
}

/**
 * Upstream `blend-contracts-v2` (`0bf9b74`, `backstop/src/backstop/pool.rs:25-30`): `q4w_pct` is scaled by
 * `SCALAR_7` (`10_000_000` = 100%) and rounded up.
 */
function blendLossReserveLine(facts: BlendPoolFacts): string {
  if (facts.backstop === null) return "Set aside for losses: could not be read.";
  if (!facts.backstop.meetsMinimum || (facts.backstop.blnd === 0n && facts.backstop.usdc === 0n)) {
    return "Set aside for losses: below the pool's own minimum, so none that counts.";
  }
  const waiting = facts.backstop.q4wPct === null ? "" : ` ${fmtUtil(facts.backstop.q4wPct)} of it is waiting to leave.`;
  return `Set aside for losses: above the pool's own minimum.${waiting}`;
}

interface CoinExit {
  readonly coin: "USDC" | "XLM";
  /** Lower is worse. */
  readonly rank: number;
  readonly utilisation7: bigint | null;
  readonly freeAtoms: bigint | null;
  /** The group's part in this pool; null: not read. */
  readonly lent: bigint | null;
  /** Read, and nobody has any of this coin in the pool: nothing free is then no sign of a full pool. */
  readonly empty: boolean;
}

function exitOf(coin: "USDC" | "XLM", reserve: BlendReserveFacts | null, lent: bigint | null): CoinExit {
  const free = reserve?.freeAtoms ?? null;
  const utilisation7 = reserve?.utilisation7 ?? null;
  const has = lent !== null && lent > 0n;
  const high = utilisation7 !== null && utilisation7 >= HIGH_UTIL_7;
  const empty = reserve?.suppliedAtoms === 0n && free === 0n && lent === 0n;
  const rank = free === null ? 6
    : free === 0n ? (has ? 1 : lent === null ? 3 : empty ? 10 : 5)
      : has && free < lent ? 2
        : has && high ? 4
          : high ? 7
            : lent === null ? 8
              : has ? 9 : 10;
  return { coin, rank, utilisation7, freeAtoms: free, lent, empty };
}

/** Worse first: the rank, then the smaller cover of the group's part, then the fuller pool. Coins are never compared by amount. */
function compareWorse(a: CoinExit, b: CoinExit): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.freeAtoms !== null && b.freeAtoms !== null && a.lent !== null && b.lent !== null && a.lent > 0n && b.lent > 0n) {
    const left = a.freeAtoms * b.lent;
    const right = b.freeAtoms * a.lent;
    if (left !== right) return left < right ? -1 : 1;
  }
  const left = a.utilisation7 ?? 0n;
  const right = b.utilisation7 ?? 0n;
  return left === right ? 0 : left > right ? -1 : 1;
}

/** The warning about tomorrow stands once, in the main sentence. That a part is unread is said under the group's part. */
function exitSentence(exit: CoinExit, main: boolean): string {
  const { coin, freeAtoms: free, lent, utilisation7 } = exit;
  const has = lent !== null && lent > 0n;
  if (free === null) return `How much ${coin} is free to take out now is not known.`;
  if (exit.empty) return `The pool holds no ${coin} now: 0 ${coin} is free to take out.`;
  if (free === 0n) {
    return `The pool is full now: 0 ${coin} is free to take out.${has ? ` The group could not take its ${fmt(lent)} ${coin} back now.` : ""}`;
  }
  if (has && free < lent) {
    return `Only ${fmt(free)} ${coin} is free now, less than the group's ${fmt(lent)} ${coin}. The group could not take all of its ${coin} back now.`;
  }
  if (utilisation7 !== null && utilisation7 >= HIGH_UTIL_7) {
    return `Over 95% of the ${coin} is lent out: ${fmt(free)} ${coin} is free now, so getting out is in doubt.`
      + (has ? ` That covers the group's ${fmt(lent)} ${coin} for now.` : "");
  }
  if (has) {
    return `${fmt(free)} ${coin} is free now. That covers the group's ${fmt(lent)} ${coin} now.`
      + (main ? " It may not tomorrow if others take theirs first." : "");
  }
  return `${fmt(free)} ${coin} is free to take out now.${main ? " It may not be there tomorrow if others take theirs first." : ""}`;
}

const partIn = (input: PoolCardsInput, pin: LendingPoolPin): GroupPart =>
  input.groupParts?.[pin.address] ?? (pin.address === BLEND_POOL.address ? input.groupPart : undefined) ?? { kind: "PRIVATE" };

function groupPartSentence(groupPart: GroupPart, pin: LendingPoolPin): string | null {
  if (groupPart.kind === "PRIVATE") return null;
  const unreadAll = "How much of this is the group's could not be read.";
  if (groupPart.kind === "UNREAD" || countedCoins(pin).every((coin) => groupPart[coin] === null)) return unreadAll;
  const held: string[] = [];
  const missing: string[] = [];
  for (const coin of countedCoins(pin)) {
    const val = groupPart[coin];
    if (val === null) missing.push(coin);
    else if (val > 0n) held.push(`${fmt(val)} ${coin}`);
  }
  if (held.length === 0 && missing.length === 0) return "The group has nothing in this pool.";
  const parts: string[] = [];
  if (held.length > 0) parts.push(`This group has ${held.join(" and ")} in this pool.`);
  for (const coin of missing) parts.push(`How much ${coin} is the group's could not be read.`);
  return parts.join(" ");
}

function blendStatePrefix(facts: BlendPoolFacts): string {
  if (facts.status === null || facts.stateWord === null) return "Whether this pool is open could not be read. ";
  if (facts.stateWord === "on ice") return "This pool is on ice: Sync puts nothing new in. Taking out stays open. ";
  if (facts.stateWord === "frozen") return "This pool is frozen: it takes no new money. Taking out stays open. ";
  if (facts.stateWord === "being set up") return "This pool is being set up: it takes no new money. ";
  return "";
}

/** "Sync can use this one" only when the code is the checked one and the pool was read as open. */
function blendCircleLine(facts: BlendPoolFacts): string {
  const checked = checkedLine(facts.reviewedOn);
  if (facts.codeChanged) return `Sync cannot use this one. ${checked}`;
  if (facts.codeHash === null) return `Sync could not read this pool's code, so it cannot confirm it. ${checked}`;
  if (facts.status === null) return `Sync cannot confirm this pool right now. ${checked}`;
  if (facts.status >= 2) return checked;
  return `Sync can use this one for group lending. ${checked}`;
}

/** Only as far as it was read: an address, not who holds it or how many must sign. */
function blendAdminLine(admin: string | null): string {
  if (admin === null) return "Sync can't see who can change this pool.";
  return admin.startsWith("C")
    ? "A contract can change this pool. Sync can't see who controls it."
    : "One account can change this pool. Sync can't see who holds it.";
}

function unique(lines: readonly string[]): string[] {
  return [...new Set(lines.filter(Boolean))];
}

function blendCard(
  facts: BlendPoolFacts,
  pin: LendingPoolPin,
  what: "ALL" | "LOSS",
  now: Date,
  groupPart: GroupPart,
): CardDraft {
  const nowSec = BigInt(Math.floor(now.getTime() / 1000));
  const warnings: string[] = [];
  if (!facts.codeChanged) {
    const stale = staleWarning(nowSec, facts.ledgerTime);
    if (stale) warnings.push(stale);
  }

  const reserves = facts.reserves ?? [];
  const usdcReserve = reserves.find((r) => r.address === CIRCLE_USDC) ?? null;
  const xlmReserve = reserves.find((r) => r.address === XLM) ?? null;
  const coinByName: Record<"USDC" | "XLM", BlendReserveFacts | null> = { USDC: usdcReserve, XLM: xlmReserve };

  const coins = reserves.map((r) => {
    const name = knownCoinName(r.address);
    return name ? `${name} (test coin)` : `A coin Sync does not know (${short(r.address)})`;
  });

  const reserveLine = blendLossReserveLine(facts);
  const howMuch: string[] = [];
  const costOrRate: string[] = [];

  // The coins the group has lent, or may have; with none, both, so that the worse one is never passed over.
  const partOf = (coin: "USDC" | "XLM"): bigint | null => (groupPart.kind === "READ" ? groupPart[coin] : 0n);
  const lent = countedCoins(pin).filter((c) => partOf(c) === null || partOf(c)! > 0n);
  const tracked = lent.length > 0 ? lent : countedCoins(pin).filter((c) => coinByName[c] !== null);
  const exits = tracked.map((c) => exitOf(c, coinByName[c], partOf(c))).sort(compareWorse);
  const worst = exits[0] ?? null;
  // Said beside the main sentence: each further coin the group has lent.
  const otherExits = exits.slice(1).filter((e) => e.lent !== null && e.lent > 0n);

  const canGetOut = facts.codeChanged
    ? "This pool's code changed, so Sync cannot read or use it."
    : `${blendStatePrefix(facts)}${worst ? exitSentence(worst, true) : "How much is free to take out now is not known."}`;

  if (!facts.codeChanged && reserves.length > 0) {
    for (const r of countedCoins(pin).map((c) => coinByName[c])) {
      if (!r) continue;
      const name = knownCoinName(r.address)!;
      const supplied = r.suppliedAtoms === null ? "not known" : `${fmt(r.suppliedAtoms)} ${name}`;
      const free = r.freeAtoms === null ? "not known" : `${fmt(r.freeAtoms)} ${name}`;
      const full = r.utilisation7 === null ? "not known" : `${fmtUtil(r.utilisation7)} lent out`;
      howMuch.push(`${name}: ${supplied} supplied, ${full}, ${free} free.`);
      // Never show a rate without free cash and loss-reserve status on the card.
      if (r.supplyAprWad !== null && r.freeAtoms !== null && facts.backstop !== null) {
        costOrRate.push(`${name}: ${fmtApr(r.supplyAprWad)} a year now, without reward coins (changes at any moment).`);
      }
    }
    for (const other of otherExits) howMuch.push(exitSentence(other, false));
    howMuch.push(reserveLine);
  }

  const whoCanChange: string[] = [];
  if (!facts.codeChanged) {
    if (pin.ours) whoCanChange.push("Sync runs this pool itself, on the test network only. It holds only test money.");
    whoCanChange.push(pin.ours && facts.admin === pin.admin ? "Sync holds the key that can change this pool." : blendAdminLine(facts.admin));
    if (facts.oracle) {
      whoCanChange.push(facts.oracleKind === "mock"
        ? "Prices here are set by hand by one key holder."
        : facts.oracleKind === "test feed" ? "Prices come from a public test feed. Sync can't see who runs that feed."
          : "Price feed: another contract. Sync can't see who controls it.");
    } else {
      whoCanChange.push("Price feed: not known.");
    }
  }

  const loss = what === "LOSS" ? NOT_THIS_KIND : null;

  return {
    type: "POOL",
    net: "Test money",
    title: LENDING_WORDS[pin.address]!.title,
    source: { words: `${LENDING_WORDS[pin.address]!.read}, read on Stellar test network`, at: isoOf(facts.ledgerTime, now), oneSource: false },
    body: {
      circle: "REVIEWED",
      circleLine: blendCircleLine(facts),
      address: facts.address,
      coins: unique(coins),
      howMuch: unique(howMuch),
      yourPart: groupPartSentence(groupPart, pin),
      canGetOut,
      costOrRate: unique(costOrRate),
      whoCanChange: unique(whoCanChange),
      wentWrongBefore: ["Earlier Blend pools lost funds in February and August 2026; this is a test pool."],
      loss,
      warnings: unique(warnings),
    },
  };
}

function aquariusCircleLine(facts: AquariusPoolFacts, swapsStatus: SwapsStatus): string {
  const checked = checkedLine(facts.reviewedOn);
  if (facts.codeChanged || facts.codePending) return `Sync cannot use this one. ${checked}`;
  return `${swapsLine(swapsStatus)} ${checked}`;
}

/** "goes to three quarters", "goes 20% down": the words of a price move, as they follow "if XLM". */
function moveWords(label: string): string {
  if (label === "halves" || label === "doubles") return label;
  return label.endsWith(" down") || label.endsWith(" up") ? `goes ${label}` : `goes to ${label}`;
}

/** What the pool itself does, apart from Sync's own switch. An unread switch is not "open". */
function aquariusState(facts: AquariusPoolFacts): string {
  if (facts.codeChanged) return "This pool's code changed, so Sync cannot read or use it.";
  if (facts.codePending) return "New code for this pool is waiting to start, so Sync does not use it.";
  if (facts.killed === null) return "Whether the pool itself takes swaps could not be read.";
  return facts.killed ? "The pool itself has swaps switched off now." : "The pool itself takes swaps now.";
}

function aquariusCard(
  facts: AquariusPoolFacts,
  what: "ALL" | "LOSS",
  lossAmount: LossAmount | null,
  move: PoolCardMove | null,
  now: Date,
  swapsStatus: SwapsStatus,
): CardDraft {
  const nowSec = BigInt(Math.floor(now.getTime() / 1000));
  const warnings: string[] = [];
  // Neither the changed pool nor one about to change is the one that was checked, so no figure of it is shown.
  const other = facts.codeChanged || facts.codePending;
  if (!other) {
    const stale = staleWarning(nowSec, facts.closeTime);
    if (stale) warnings.push(stale);
  }
  // The Certora audit of December 2024 that Aquarius publishes (finding on upgrades): "In the case of system
  // vulnerability fixes, delay may be bypassed by the Emergency Admin role."
  if (facts.emergencyMode) warnings.push("Emergency mode is on: this pool's code can be changed without the usual waiting time.");

  const canGetOut = aquariusState(facts);

  const howMuch: string[] = [];
  if (!other) {
    const r0 = facts.reserve0 === null ? "not known" : `${fmt(facts.reserve0)} USDC`;
    const r1 = facts.reserve1 === null ? "not known" : `${fmt(facts.reserve1)} XLM`;
    howMuch.push(`In the pool: ${r0} and ${r1}.`);
  }

  const costOrRate: string[] = [];
  if (!other) {
    if (facts.feeBps !== null) costOrRate.push(`Swap fee: ${formatAtoms(BigInt(facts.feeBps), 2)}%.`);
    costOrRate.push("Volume and fee income: not known.");
  }

  // The reader's "admin" is the contract that decides which code this pool runs. Who controls that one was not read.
  const whoCanChange = other ? [] : [facts.admin
    ? "Another contract decides this pool's code. Sync can't see who controls it."
    : "Sync can't see who can change this pool."];

  let loss: { asked: string; lines: string[]; noFees: string | null; toZero: string | null } | null = null;
  if (what === "LOSS" && !other) {
    const atoms = lossAmount?.atoms ?? DEFAULT_LOSS_ATOMS;
    const coin = lossAmount?.coin ?? null;
    const chosen = move ?? { num: 1n, den: 2n, label: "halves", defaulted: true };
    const result = poolLoss({
      kind: "CONCENTRATED",
      coinCount: 2,
      knownCoins: true,
      offMarketBps: facts.offMarketBps,
      quoteAtoms: atoms,
      move: { num: chosen.num, den: chosen.den },
    });
    const note = chosen.defaulted ? " (could not read your move, using halves)" : "";
    const coinLabel = coin === "XLM" ? "XLM" : "USDC";
    const otherLabel = coinLabel === "XLM" ? "USDC" : "XLM";
    const unnamed = coin === null ? " (no coin was named, so USDC)" : "";
    loss = {
      asked: `${fmt(atoms)} ${coinLabel}${unnamed} beside as much worth of ${otherLabel} (${fmt(atoms * 2n)} ${coinLabel} worth put in together), if XLM ${moveWords(chosen.label)}${note}.`,
      lines: [result.ok ? "" : result.say].filter(Boolean),
      noFees: LOSS_NO_FEES,
      toZero: lossToZeroLine("XLM", "USDC"),
    };
  }

  return {
    type: "POOL",
    net: "Test money",
    title: CARD_TITLES.POOL[1],
    source: { words: "Aquarius test pool, read on Stellar test network", at: isoOf(facts.closeTime, now), oneSource: false },
    body: {
      circle: "REVIEWED",
      circleLine: aquariusCircleLine(facts, swapsStatus),
      address: facts.address,
      coins: ["USDC (test coin)", "XLM (test coin)"],
      howMuch: unique(howMuch),
      yourPart: null,
      canGetOut,
      costOrRate: unique(costOrRate),
      whoCanChange: unique(whoCanChange),
      wentWrongBefore: ["If this pool's code changes, Sync stops swapping with it."],
      loss,
      warnings: unique(warnings),
    },
  };
}

const NAMED: Readonly<Record<string, readonly string[]>> = {
  ours: [BLEND_POOL.address, AQUARIUS_POOL], lending: [BLEND_POOL.address], swap: [AQUARIUS_POOL],
};
/** The addresses asked about, each once, our own pools' names read as their addresses. */
export const poolTargets = (pools: readonly string[]): string[] =>
  [...new Set([...(pools.includes("ours") ? NAMED.ours! : []), ...pools.flatMap((entry) => NAMED[entry] ?? [entry])])];

export async function poolCards(input: PoolCardsInput): Promise<
  { readonly ok: true; readonly drafts: readonly CardDraft[] } | { readonly ok: false; readonly code: ReasonCode }
> {
  if (input.pools.length === 0 || input.pools.length > 2) return { ok: false, code: "OUT_OF_RANGE" };
  // "ours" is both, Blend first. More than two pools in all is refused: none is dropped without a word.
  const targets = poolTargets(input.pools);
  if (targets.length > 2) return { ok: false, code: "OUT_OF_RANGE" };
  const swapsStatus: SwapsStatus = input.swapsStatus ?? "UNKNOWN";

  // Read side by side, so that one that fails or never answers takes nothing from the other.
  const drafts = await Promise.all(targets.map(async (asked): Promise<CardDraft> => {
    const pin = lendingPool(asked);
    if (pin) {
      return input.readers.blend(pin).then((facts) => blendCard(facts, pin, input.what, input.now, partIn(input, pin)))
        .catch(() => unreadablePoolCard("BLEND", input, pin));
    }
    if (asked === AQUARIUS_POOL) {
      return input.readers.aquarius().then((facts) => aquariusCard(facts, input.what, input.lossAmount, input.move, input.now, swapsStatus))
        .catch(() => unreadablePoolCard("AQUARIUS", input));
    }
    // Unknown address (including any coin contract address): zero fetches.
    return unknownPoolCard(/^[GC][A-Z2-7]{55}$/.test(asked) ? asked : null, input.now);
  }));
  return { ok: true, drafts };
}
