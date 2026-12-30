/**
 * What a coin group could do with one coin of its money: stay as it is, or keep a fixed share in cash and lend the
 * rest to the one reviewed pool. A fixed ladder, never ordered or chosen by what it would earn. Whole numbers only.
 * It takes the group's test money and nothing of the real market or the mood.
 */
import { z } from "zod";
import { I128_MAX, Refusal } from "@sync-stellar/domain";
import { testMoney, WAD, YEAR_SECS, type Money } from "@sync-stellar/intelligence";

const BPS = 10_000n;
const DAY_SECS = 86_400n;
/** Cash kept, in hundredths of a percent, after "as it is now". */
const STEPS = [10_000n, 9_000n, 7_000n] as const;
/** The step that goes when the asker's own would make a fifth option. */
const MIDDLE_STEP = 9_000n;
/** A step this close to where the group stands now says nothing. */
const NEAR_BPS = 200n;
const MOST_OPTIONS = 4;
/** How long an option lets the agent act. It fills new rules, which have their own end, so the old end does not limit it. */
export const AGENT_DAYS = 30n;
const AGENT_SECS = AGENT_DAYS * DAY_SECS;
/** A reading older than this is not "now". */
const FRESH_SECS = 60n;
const CLOCK_SLACK_SECS = 5n;
/** The agent keeps this many atoms back for the pool's rounding and lends only what is above it again. */
const DUST_ATOMS = 4n;

const atoms = z.bigint().min(0n).max(I128_MAX);
const coin = z.enum(["USDC", "XLM"]);
const money = z.strictObject({ net: z.literal("TEST"), coin, atoms });
const holdingsSchema = z.strictObject({
  free: money,
  earmarked: money,
  positions: z.array(z.strictObject({ pool: z.string(), value: money })),
  totalShares: atoms,
  lockedShares: atoms,
  readAt: atoms,
});
const poolSchema = z.strictObject({
  address: z.string(),
  takesDeposits: z.boolean().nullable(),
  supplyAprWad: z.bigint().min(0n).max(100n * WAD).nullable(),
  /** What the pool can let go of now. */
  freeAtoms: atoms.nullable(),
  readAt: atoms,
});
const rulesSchema = z.strictObject({
  cashKeptBps: z.bigint().min(0n).max(BPS),
  /** Null: the pool is not in the rules. */
  poolShareBps: z.bigint().min(1n).max(BPS).nullable(),
  /** The shares of any other pools the signed rules name for this coin, added up. The agent may lend into them too. */
  otherPoolsShareBps: z.bigint().min(0n).max(BPS),
  perPeriodAtoms: atoms,
  atOnceAtoms: atoms,
  inTotalAtoms: atoms,
  agentEndsAt: atoms,
  rulesEndAt: atoms,
  paused: z.boolean(),
  agentStopped: z.boolean(),
});
const inputSchema = z.strictObject({
  now: atoms,
  coin,
  holdings: holdingsSchema.nullable(),
  /** Null: no reviewed pool takes this coin. */
  pool: poolSchema.nullable(),
  /** Null: no rules are signed yet. Rules that could not be read are "NOT_READ", which is never the same thing. */
  rules: z.union([rulesSchema, z.literal("NOT_READ")]).nullable(),
  /** The period of the rules in force, or the one the form will offer. Read only: no option writes it. */
  periodSecs: z.bigint().min(86_400n).max(I128_MAX),
  days: z.bigint().min(1n).max(3_650n),
  askedCashBps: z.bigint().min(0n).max(BPS).nullable(),
  /** The fee of one move of the agent's, in this coin. */
  moveFeeAtoms: atoms,
}).refine((i) => i.holdings === null || [i.holdings.free, i.holdings.earmarked, ...i.holdings.positions.map((p) => p.value)].every((m) => m.coin === i.coin), "one coin")
  .refine((i) => i.holdings === null || (i.holdings.earmarked.atoms <= i.holdings.free.atoms && i.holdings.lockedShares <= i.holdings.totalShares), "books");

/** Money is the group's test money and the input holds nothing else; both are refused at run time as well. */
export interface OptionInput {
  readonly now: bigint;
  readonly coin: "USDC" | "XLM";
  readonly holdings: {
    readonly free: Money<"TEST">;
    readonly earmarked: Money<"TEST">;
    readonly positions: readonly { readonly pool: string; readonly value: Money<"TEST"> }[];
    readonly totalShares: bigint;
    readonly lockedShares: bigint;
    readonly readAt: bigint;
  } | null;
  readonly pool: z.infer<typeof poolSchema> | null;
  readonly rules: CoinRules | null | "NOT_READ";
  readonly periodSecs: bigint;
  readonly days: bigint;
  readonly askedCashBps: bigint | null;
  readonly moveFeeAtoms: bigint;
}
export type CoinRules = z.infer<typeof rulesSchema>;

/** Everything an option may write. There is no member, payee, expense, priced deposit, period, end of the rules or written terms here. */
export const CHANGE_FIELDS = ["CASH_KEPT_BPS", "POOL_SHARE_BPS", "PER_PERIOD_ATOMS", "AT_ONCE_ATOMS", "IN_TOTAL_ATOMS", "AGENT_ENDS_AT"] as const;
export type ChangeField = "CASH_KEPT_BPS" | "POOL_SHARE_BPS" | "PER_PERIOD_ATOMS" | "AT_ONCE_ATOMS" | "IN_TOTAL_ATOMS" | "AGENT_ENDS_AT";
export interface RuleChange {
  readonly field: ChangeField;
  /** Null: there is no such rule now. */
  readonly from: bigint | null;
  /** Null: the pool leaves the rules. */
  readonly to: bigint | null;
  /** The change lets the agent do more. */
  readonly widens: boolean;
}

/** A null figure is not known; it is never zero. */
export interface CoinOption {
  readonly kind: "NOW" | "STEP" | "ASKED";
  /** The share of cash the option keeps; for "now", the share that is cash today. */
  readonly cashBps: bigint | null;
  readonly cash: Money<"TEST"> | null;
  readonly lent: Money<"TEST"> | null;
  /** In the shown days if today's rate never changed and the rules are signed now, cut. */
  readonly addedAtoms: bigint | null;
  readonly addedIfRateZeroAtoms: 0n;
  /**
   * All of this can be lost or stuck: what is lent, and what the pool cannot give back. For "as it is", also what the
   * agent may still lend without anybody signing anything.
   */
  readonly worstAtoms: bigint | null;
  /** On "as it is" only: what the agent may still lend under the rules in force. Zero only when that is certain. */
  readonly mayLendAtoms?: bigint | null;
  /** What could be taken back at once now. */
  readonly takeBackAtoms: bigint | null;
  readonly changes: readonly RuleChange[];
}

export const OPTION_REASONS = {
  NOT_KNOWN: "Sync cannot read everything it needs for this right now.",
  OLD_READING: "The last reading is too old to work out options from.",
  NO_REVIEWED_POOL: "No reviewed lending pool takes this coin.",
  POOL_CLOSED: "The lending pool is not taking new money now.",
  RATE_ZERO: "The lending pool pays nothing right now.",
  NOTHING_HELD: "The group holds none of this coin.",
  MONEY_ELSEWHERE: "Some of this money is in a pool Sync has not reviewed.",
  PAUSED: "The group is paused.",
  AGENT_STOPPED: "The agent has been stopped.",
  RULES_ENDED: "The group's rules have ended.",
  TOO_LITTLE: "There is too little here for a move to be worth its fee.",
} as const;
export type OptionReason = keyof typeof OPTION_REASONS;

export interface CoinOptions {
  readonly coin: "USDC" | "XLM";
  readonly days: bigint;
  /** As it is now first, then most cash first, the asker's own last. */
  readonly options: readonly [CoinOption, ...CoinOption[]];
  /** Why there is nothing but "as it is now". */
  readonly reason: OptionReason | null;
  /** The asker's figure is where the group stands already. */
  readonly askedIsNow: boolean;
}

type Holdings = NonNullable<OptionInput["holdings"]>;
type Pool = NonNullable<OptionInput["pool"]>;

const least = (a: bigint, b: bigint) => (a < b ? a : b);
const most = (a: bigint, b: bigint) => (a > b ? a : b);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const fresh = (readAt: bigint, now: bigint) => now - readAt <= FRESH_SECS && readAt - now <= CLOCK_SLACK_SECS;
/** A gain is cut, never rounded up. `atomSecs` is each atom in the pool times the seconds it is there. */
const added = (atomSecs: bigint, aprWad: bigint) => (atomSecs * aprWad) / (WAD * YEAR_SECS);

/**
 * How long how much is in the pool over the shown days. What is lent already is there from the start. More goes in by
 * the option's own rules, a tenth in each period and only while the agent may act, so it earns only from then on.
 */
function atomSeconds(input: OptionInput, held: bigint, ours: bigint, lent: bigint): bigint {
  const shown = input.days * DAY_SECS;
  const tenth = held / 10n;
  let sum = least(lent, ours) * shown;
  for (let at = 0n, rest = lent - ours; rest > 0n && at < shown && at < AGENT_SECS; at += input.periodSecs, rest -= tenth) {
    sum += least(rest, tenth) * (shown - at);
  }
  return sum;
}

function sums(holdings: Holdings, pool: Pool | null) {
  const lent = holdings.positions.reduce((sum, p) => sum + p.value.atoms, 0n);
  const ours = holdings.positions.reduce((sum, p) => (p.pool === pool?.address ? sum + p.value.atoms : sum), 0n);
  const free = holdings.free.atoms;
  return { free, set: holdings.earmarked.atoms, lent, ours, others: lent - ours, held: free + lent };
}

/**
 * What the agent may still lend if nobody signs anything: the least of the room under the pools' shares, the cash above
 * what must stay, and the agent's total. Rounded as the planner rounds (packages/asset-agent/src/planner.ts). What the
 * agent has used of its total is not among the reads, so the whole total is counted. The day's limit is left out, since
 * days add up. A pause can be lifted, a closed pool can open again and a queued withdrawal can be called back, so none
 * of them makes it less. It is of what the group holds now: income and new deposits are lent by the same shares.
 */
function mayLend(input: OptionInput, holdings: Holdings): bigint | null {
  const { rules, now } = input;
  if (rules === "NOT_READ") return null;
  if (rules === null || rules.agentStopped || rules.agentEndsAt <= now || rules.rulesEndAt <= now) return 0n;
  if (rules.atOnceAtoms === 0n || rules.perPeriodAtoms === 0n || holdings.totalShares === 0n) return 0n;
  const { free, ours, held } = sums(holdings, input.pool);
  const share = (bps: bigint) => (held * bps) / BPS;
  // What other pools hold is not taken from their shares: which of them holds it is not said, and too high is safe.
  const room = most(rules.poolShareBps === null ? 0n : share(rules.poolShareBps) - ours, 0n) + share(rules.otherPoolsShareBps);
  return most(least(least(room, rules.inTotalAtoms), free - ceilDiv(held * rules.cashKeptBps, BPS)), 0n);
}

function asItIs(input: OptionInput): CoinOption {
  const unknown: CoinOption = {
    kind: "NOW", cashBps: null, cash: null, lent: null, addedAtoms: null, addedIfRateZeroAtoms: 0n, worstAtoms: null, mayLendAtoms: null,
    takeBackAtoms: null, changes: [],
  };
  const { holdings, now } = input;
  if (holdings === null || !fresh(holdings.readAt, now)) return unknown;
  const pool = input.pool !== null && fresh(input.pool.readAt, now) ? input.pool : null;
  const { free, set, lent, ours, others, held } = sums(holdings, input.pool);
  const rate = pool?.supplyAprWad ?? null;
  const payable = pool?.freeAtoms ?? null;
  const more = mayLend(input, holdings);
  return {
    ...unknown,
    cashBps: held === 0n ? null : (free * BPS) / held,
    cash: testMoney(input.coin, free),
    lent: testMoney(input.coin, lent),
    // Money in another pool earns at a rate nobody here has read, so nothing is claimed.
    addedAtoms: lent === 0n ? 0n : rate === null || others > 0n ? null : added(ours * input.days * DAY_SECS, rate),
    worstAtoms: more === null ? null : lent + more,
    mayLendAtoms: more,
    takeBackAtoms: lent === 0n ? free - set : payable === null ? null : free - set + least(ours, payable),
  };
}

function whyNot(input: OptionInput): OptionReason | null {
  const { holdings, pool, rules, now } = input;
  if (holdings === null) return "NOT_KNOWN";
  if (!fresh(holdings.readAt, now)) return "OLD_READING";
  if (pool === null) return "NO_REVIEWED_POOL";
  if (!fresh(pool.readAt, now)) return "OLD_READING";
  if (rules === "NOT_READ" || pool.takesDeposits === null || pool.supplyAprWad === null || pool.freeAtoms === null) return "NOT_KNOWN";
  const { held, others } = sums(holdings, pool);
  if (held === 0n || holdings.totalShares === 0n) return "NOTHING_HELD";
  if (others > 0n) return "MONEY_ELSEWHERE";
  if (rules?.paused) return "PAUSED";
  if (rules?.agentStopped) return "AGENT_STOPPED";
  if (rules !== null && rules.rulesEndAt <= now) return "RULES_ENDED";
  if (!pool.takesDeposits) return "POOL_CLOSED";
  if (pool.supplyAprWad === 0n) return "RATE_ZERO";
  return held / 10n <= most(input.moveFeeAtoms, DUST_ATOMS) ? "TOO_LITTLE" : null;
}

/**
 * What differs from the rules in force, of the six things an option writes. The agent's end is always among them: new
 * rules have their own end, and a form left alone there would let the agent act for as long as they last.
 */
function changes(rules: CoinRules | null, to: Readonly<Record<ChangeField, bigint | null>>): RuleChange[] {
  const from: Readonly<Record<ChangeField, bigint | null>> = {
    CASH_KEPT_BPS: rules?.cashKeptBps ?? null,
    POOL_SHARE_BPS: rules?.poolShareBps ?? null,
    PER_PERIOD_ATOMS: rules?.perPeriodAtoms ?? null,
    AT_ONCE_ATOMS: rules?.atOnceAtoms ?? null,
    IN_TOTAL_ATOMS: rules?.inTotalAtoms ?? null,
    AGENT_ENDS_AT: rules?.agentEndsAt ?? null,
  };
  return CHANGE_FIELDS.filter((field) => to[field] !== from[field] || field === "AGENT_ENDS_AT").map((field) => {
    const a = from[field];
    const b = to[field];
    // Less cash kept is more for the agent; every other figure is more when it is higher.
    const widens = b !== null && (a === null || (field === "CASH_KEPT_BPS" ? b < a : b > a));
    return { field, from: a, to: b, widens };
  });
}

type ReadInput = OptionInput & { readonly rules: CoinRules | null };

/** A step, worked out from readings `whyNot` has passed. */
function step(input: ReadInput, kind: "STEP" | "ASKED", cashBps: bigint): CoinOption {
  const holdings = input.holdings!;
  const pool = input.pool!;
  const payable = pool.freeAtoms!;
  const { free, set, ours, held } = sums(holdings, pool);
  /** The share, the queued exits' part and what is set aside must all stay as cash. */
  const needed = ceilDiv(held * cashBps, BPS) + ceilDiv(held * holdings.lockedShares, holdings.totalShares);
  const cash = least(held, most(needed, set));
  const lent = held - cash;
  const back = lent < ours ? least(ours - lent, payable) : 0n;
  /** What stays in the pool: what the option lends, or more where the pool cannot give it back. */
  const stays = lent < ours ? ours - back : lent;
  const takeBack = lent >= ours ? cash - set + least(lent, payable) : free - set + back + least(stays, payable - back);
  const share = BPS - cashBps;
  return {
    kind,
    cashBps,
    cash: testMoney(input.coin, cash),
    lent: testMoney(input.coin, lent),
    addedAtoms: added(atomSeconds(input, held, ours, lent), pool.supplyAprWad!),
    addedIfRateZeroAtoms: 0n,
    worstAtoms: stays,
    takeBackAtoms: takeBack,
    changes: changes(input.rules, {
      CASH_KEPT_BPS: cashBps,
      // A share of nothing cannot be written; with money still in the pool the smallest share keeps the way back open.
      POOL_SHARE_BPS: share > 0n ? share : ours > 0n ? 1n : null,
      PER_PERIOD_ATOMS: held / 10n,
      AT_ONCE_ATOMS: held / 10n,
      IN_TOTAL_ATOMS: lent,
      AGENT_ENDS_AT: input.now + AGENT_SECS,
    }),
  };
}

export function coinOptions(input: OptionInput): CoinOptions {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("OPTION_INPUT_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  const now = asItIs(input);
  const reason = whyNot(input);
  const base = { coin: input.coin, days: input.days };
  if (reason !== null) return { ...base, options: [now], reason, askedIsNow: false };

  // With the rules not read there is a reason above, so here they are read.
  const read = input as ReadInput;
  const { free, held } = sums(input.holdings!, input.pool);
  // Where the agent may still lend more than this, the group does not stand where it stands now.
  const settled = now.mayLendAtoms! * BPS <= NEAR_BPS * held;
  const near = (cashBps: bigint) => {
    const apart = free * BPS - cashBps * held;
    return settled && (apart < 0n ? -apart : apart) <= NEAR_BPS * held;
  };
  const asked = input.askedCashBps;
  const askedIsNow = asked !== null && near(asked);
  const theirs = asked === null || askedIsNow ? null : asked;
  let steps: bigint[] = STEPS.filter((s) => !near(s) && s !== theirs);
  if (theirs !== null && steps.length + 2 > MOST_OPTIONS) steps = steps.filter((s) => s !== MIDDLE_STEP);
  return {
    ...base,
    options: [now, ...steps.map((s) => step(read, "STEP", s)), ...(theirs === null ? [] : [step(read, "ASKED", theirs)])],
    reason: null,
    askedIsNow,
  };
}
