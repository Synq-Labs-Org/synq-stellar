/** What a goal's page, cards and buttons say: worked out from the goal as the server read it from the ledger. */
import type { Goal } from "@sync-stellar/schemas";

export const COMMIT_SECS = 7 * 86_400;
export type Phase = "open" | "full" | "paid" | "missed" | "cancelled";

export function phaseOf(goal: Goal, nowMs: number): Phase {
  if (goal.state === "PAID") return "paid";
  if (goal.state === "CANCELLED") return "cancelled";
  if (goal.raisedAtoms === goal.terms.target) return "full";
  return nowMs / 1000 > Number(goal.terms.deadline) ? "missed" : "open";
}
export const closed = (phase: Phase): boolean => phase === "missed" || phase === "cancelled";

/** Until then a full goal is held for the payee. Zero while it is not full. */
export const heldUntilMs = (goal: Goal): number => (goal.fullAt === "0" ? 0 : (Number(goal.fullAt) + COMMIT_SECS) * 1000);
export const leftAtoms = (goal: Goal): bigint => BigInt(goal.terms.target) - BigInt(goal.raisedAtoms);
export const myAtoms = (goal: Goal): bigint => BigInt(goal.givers.find((g) => g.address === goal.myAddress)?.atoms ?? "0");

/** How much of the ring is drawn, 0 to 1. */
export const progress = (goal: Goal): number =>
  Math.min(1, Number((BigInt(goal.raisedAtoms) * 10_000n) / BigInt(goal.terms.target)) / 10_000);

export function timeLeft(deadlineSeconds: string, nowMs: number): string {
  const left = Number(deadlineSeconds) - nowMs / 1000;
  if (left <= 0) return "The date has passed";
  const days = Math.floor(left / 86_400);
  if (days >= 1) return days === 1 ? "1 day left" : `${days} days left`;
  const hours = Math.floor(left / 3600);
  return hours >= 1 ? (hours === 1 ? "1 hour left" : `${hours} hours left`) : "Less than an hour left";
}

export const PAYEE_CLOSED = "The person this pays has closed their account. Nothing more can be given.";

/** What the reader may do now, the same rules as the contract's. */
/** `outside`: the reader is no longer in the group, so only getting their own back is left to them. */
export function actions(goal: Goal, me: string, nowMs: number, outside = false) {
  const phase = phaseOf(goal, nowMs);
  const mine = myAtoms(goal);
  const member = goal.myAddress !== null;
  const held = phase === "full" && nowMs <= heldUntilMs(goal);
  return {
    give: !outside && member && phase === "open" && !goal.payeeClosed,
    // Also after a miss or a cancel, so that nobody waits on Sync to send it.
    takeBack: mine > 0n && phase !== "paid" && !held,
    cancel: !outside && goal.creatorId === me && goal.state === "OPEN" && phase === "open",
    decline: !outside && member && phase === "open" && goal.fromVault && mine === 0n && !goal.declinedIds.includes(me),
  };
}

export type Mark = "plain" | "good" | "held" | "waiting";
export interface Person { personId: string | null; address: string; me: boolean; atoms: bigint; text: "amount" | "back" | "sent" | "held" | "waiting"; mark: Mark }

/** One line for each of the goal's people: what they have in, or what has become of it. */
export function people(goal: Goal, nowMs: number): Person[] {
  const phase = phaseOf(goal, nowMs);
  return goal.members.map(({ address, personId }) => {
    const base = { address, personId, me: address === goal.myAddress };
    const holding = BigInt(goal.givers.find((g) => g.address === address)?.atoms ?? "0");
    const back = BigInt(goal.returned.find((g) => g.address === address)?.atoms ?? "0");
    if (closed(phase)) {
      if (holding > 0n) {
        const stuck = goal.blocked.members.includes(address);
        return { ...base, atoms: holding, text: stuck ? "held" as const : "waiting" as const, mark: stuck ? "held" as const : "waiting" as const };
      }
      if (back > 0n) return { ...base, atoms: back, text: "back" as const, mark: "good" as const };
    }
    return { ...base, atoms: holding, text: "amount" as const, mark: "plain" as const };
  });
}

export type Answer = "Yes" | "No answer" | "Not me" | "Paid" | "Didn't pay" | "Sent back" | "Sending" | "Held";
/** The rows of a question to pay from the vault. */
export function answers(goal: Goal, nowMs: number): { personId: string | null; address: string; me: boolean; answer: Answer; atoms: bigint }[] {
  const phase = phaseOf(goal, nowMs);
  return people(goal, nowMs).map((p) => {
    const declined = p.personId !== null && goal.declinedIds.includes(p.personId);
    let answer: Answer = p.atoms > 0n ? "Yes" : declined ? "Not me" : "No answer";
    if (phase === "paid") answer = p.atoms > 0n ? "Paid" : "Didn't pay";
    else if (p.text === "back") answer = "Sent back";
    else if (p.text === "held") answer = "Held";
    else if (p.text === "waiting") answer = "Sending";
    return { personId: p.personId, address: p.address, me: p.me, answer, atoms: p.atoms };
  });
}

/** Amounts offered as one tap: round figures under what is possible, and all of it. */
export function quickAmounts(most: bigint): bigint[] {
  if (most <= 0n) return [];
  const atoms = 10_000_000n;
  // The largest of 1, 2, 5, 10, 20, 50... that is at most half, and half of that.
  let step = atoms / 100n;
  for (let ten = atoms / 100n; ten <= atoms * 10_000n; ten *= 10n) {
    for (const unit of [1n, 2n, 5n]) if (unit * ten * 2n <= most) step = unit * ten;
  }
  const smaller = step / 2n;
  return [...new Set([smaller, step, most])].filter((n) => n > 0n && n <= most);
}

/**
 * The shares to redeem so that the vault hands over at least `amount` of one coin, from what the member's shares would
 * pay now. Null when their share does not reach that far.
 */
export function sharesFor(amount: bigint, myShares: bigint, myClaim: bigint): bigint | null {
  if (amount <= 0n || myClaim <= 0n || amount > myClaim) return null;
  const shares = (amount * myShares + myClaim - 1n) / myClaim;
  return shares <= myShares ? shares : null;
}

/** A contract's refusal in plain words. Anything else is for the general failure line. */
export function refusalWords(field: string | null): string | null {
  const words: Record<string, string> = {
    OverTarget: "That is more than is still needed.", DeadlinePassed: "The date has passed.", NotOpen: "This is already paid or cancelled.",
    Committed: "It is full, so it is held for the payment for seven days.", NotEnough: "That is more than you have in it.",
    NotMember: "You are not one of its people.", Exists: "This goal already exists.", BadPayee: "Money sent to that address could never come out. Choose another.",
    BadAddress: "That is not a Stellar address.", PayeeHasNoAccount: "That person has no account yet.", PayeeClosed: "The person this pays has closed their account. Take yours back.", MemberAccountMissing: "Set up your account first.",
    TooManyMembers: "A goal can have at most 16 people.", NoVault: "This group has no vault to pay from.", EuroGroup: "A euro group has no goals yet.", MinimumTooLow: "The vault would not hand over enough.",
    MinOut: "Your share would give less than this now. Try again.", InsufficientLiquidity: "The vault cannot hand this out right now.",
    NotCreator: "Only who started it can cancel it.",
    StillChecking: "An earlier one is still being checked. Nothing new was sent.",
    Replaced: "Something changed since this was prepared. Nothing was sent. Check the figures, then try again.", PrivateMember: "A private address cannot be used for a goal.",
  };
  return field ? words[field] ?? (field.includes(" ") ? field : null) : null;
}
