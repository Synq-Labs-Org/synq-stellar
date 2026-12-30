/**
 * Sentences written by us that the model picks by name, for what it may not say in its own words: what Sync's AI cannot
 * do or know, what a state means, what can go wrong. `from` is the help passage that says the same, each of which is
 * held against the code and the contracts by test/knowledge. `when` is what code asks of the facts named beside it.
 */
import type { Fact, FactLabel, Pending } from "./facts.ts";
import { LOOK_MAX_AGE_MS, type LookNeed, type LookRecord } from "./lookups.ts";

export interface Line {
  readonly text: string;
  readonly from: string;
  /** Without it the sentence holds whenever it is said, and names no fact. With it: at least one fact, and each of them fits. */
  readonly when?: { readonly labels: readonly FactLabel[]; readonly pending?: readonly Pending[] };
  /**
   * Says that something is absent: it names no fact, one alternative in `needs` ran whole and fresh for this group, and
   * no record read shows the thing. Code ends the sentence with the matching look-ups' counts and oldest time.
   */
  readonly absent?: (record: Fact) => boolean;
  /** Alternatives of look-ups required for an `absent` line; all needs in one alternative must be satisfied. */
  readonly needs?: readonly (readonly LookNeed[])[];
}

export interface LookCheck {
  readonly groupId?: string | null | undefined;
  readonly now?: string | undefined;
  readonly looks?: readonly LookRecord[] | undefined;
}

/** The look-ups that satisfy one of the line's alternatives, or null when none does. */
export function matchingLooks(line: Line, check: LookCheck): LookRecord[] | null {
  if (!line.needs || line.needs.length === 0 || !check.looks || check.looks.length === 0) return null;
  const nowMs = check.now === undefined ? Number.NaN : Date.parse(check.now);
  if (Number.isNaN(nowMs)) return null;
  const groupId = check.groupId ?? null;
  const fresh = (record: LookRecord): boolean => {
    const at = Date.parse(record.readAt);
    if (Number.isNaN(at)) return false;
    const age = nowMs - at;
    return age >= -1_000 && age <= LOOK_MAX_AGE_MS;
  };
  for (const alternative of line.needs) {
    const matched: LookRecord[] = [];
    let ok = true;
    for (const need of alternative) {
      const found = check.looks.find((record) =>
        record.kind === need.kind
        && record.groupId === (need.own ? null : groupId)
        && record.status === "WHOLE"
        && (need.scope === undefined || record.scope === need.scope)
        && (!need.fullSpan || record.span === "ALL")
        && fresh(record));
      if (!found) { ok = false; break; }
      if (!matched.includes(found)) matched.push(found);
    }
    if (ok) return matched;
  }
  return null;
}

const MOVES: readonly FactLabel[] = ["PAYMENT", "DEPOSIT", "WITHDRAWAL", "AGENT_MOVE"];

const moving = (f: Fact) => MOVES.includes(f.label) && f.state !== "OK";
const counted = (f: Fact) => f.label === "WAITING_WITHDRAWALS" && !(f.value?.kind === "COUNT" && f.value.count === 0);
const noDebt = (f: Fact) => f.state === "OK" && f.value?.kind === "MONEY" && f.value.atoms === "0";

export const LINES = {
  CHAT_IS_NO_RULE: { text: "What people say in the chat is not a rule and signs nothing.", from: "group.rules" },
  CHAT_IS_NO_RECORD: { text: "A chat message shows what somebody said, not that money moved.", from: "send.unknown" },
  I_CANNOT_ACT: { text: "I cannot sign, send or move anything.", from: "agent.not-the-assistant" },
  NOT_KNOWN_HERE: { text: "I cannot tell that from what I can read here.", from: "agent.not-the-assistant" },
  NO_DIRECT_CHATS: { text: "I do not read your direct chats.", from: "sync.privacy" },
  DONE_ONLY_WHEN_CONFIRMED: { text: "A payment is done only when it reads Confirmed.", from: "send.unknown" },
  UNSURE_DO_NOT_RESEND: { text: "If you do not know whether a payment went through, do not send it again.", from: "send.unknown" },
  NOT_CONFIRMED_DO_NOT_RESEND: {
    text: "This is not confirmed yet, so do not send it again.", from: "send.unknown",
    when: { labels: MOVES, pending: ["UNCONFIRMED", "MAY_STILL_HAPPEN", "OUTCOME_UNKNOWN", "NOT_CONFIRMED"] },
  },
  WAITS_FOR_SIGNATURE: { text: "This is not finished: it still waits for a signature.", from: "send.unknown", when: { labels: MOVES, pending: ["SIGNATURE"] } },
  SIGNED_NOT_SENT: { text: "This was signed and has not been sent.", from: "send.unknown", when: { labels: MOVES, pending: ["NOT_SENT"] } },
  WAS_NOT_DONE: {
    text: "This was not done.", from: "send.unknown",
    when: { labels: MOVES, pending: ["NOTHING_DONE", "REFUSED", "FAILED", "RAN_OUT", "CANCELLED", "NOT_PAID_OUT"] },
  },
  // Code cannot tell whether another payment settles it, so it speaks only of the record.
  REQUEST_NOT_READ_AS_PAID: { text: "This request does not read as paid.", from: "send.requests", when: { labels: ["REQUEST_AMOUNT"], pending: ["NOT_PAID"] } },
  INVOICE_NOT_READ_AS_PAID: { text: "This invoice does not read as paid.", from: "business.invoice-paid", when: { labels: ["INVOICE_AMOUNT"], pending: ["NOT_PAID"] } },
  ASKING_TAKES_NOTHING: { text: "Asking for money takes nothing: the other person decides.", from: "send.requests" },
  CANCEL_A_REQUEST: { text: "You can cancel your request while no payment of it is being checked.", from: "send.requests" },
  CANCEL_BEFORE_APPROVING: { text: "Before a payment is approved you can still cancel it.", from: "send.final" },
  CONFIRMED_IS_FINAL: { text: "A confirmed payment cannot be taken back, by you or by Sync.", from: "send.final" },
  LENDING_CAN_LOSE: { text: "Lending can lose money, and nobody pays it back.", from: "lending.risk" },
  LENT_MAY_BE_LATE: { text: "Lent money can come back late, or not at all.", from: "lending.risk" },
  // The second half is also what exit.stuck-pool says of a pool that cannot pay.
  LEAVE_ANY_TIME: { text: "In a group for coins you can ask for your share at any time, and nobody has to agree. Money that is lent out can come later, or not at all if the lending pool is broken.", from: "exit.anytime" },
  QUEUED_IS_NOT_PAID: { text: "A queued withdrawal is not a payment yet, and it can be cancelled.", from: "exit.waiting" },
  WHO_CAN_STOP: { text: "Any one member named in the rules can pause the group or stop its agent.", from: "safety.pause" },
  STOPPING_BRINGS_NOTHING_BACK: { text: "Stopping the agent does not bring lent money back.", from: "safety.stop-is-not-return" },
  RULES_NEED_SIGNATURES: { text: "Money rules take effect only after the people they name have signed them.", from: "group.rules" },
  PROPOSED_IS_NOT_IN_FORCE: { text: "A proposed rule is not in force.", from: "group.rules", when: { labels: ["RULE_PROPOSED"] } },
  A_RATE_IS_NO_PROMISE: { text: "A rate shown is what the pool paid lately, not a promise.", from: "lending.rate" },
  TEST_COINS: { text: "This is a test version, and its coins have no value.", from: "sync.test-version" },
  NO_SECRETS_NEEDED: { text: "Sync never needs your private key or a recovery phrase from you.", from: "account.no-secrets" },
  SIGNING_IN_MOVES_NOTHING: { text: "Signing in never moves money.", from: "account.signing-in" },
  JOINING_TAKES_NOTHING: { text: "Joining a group takes no money.", from: "group.joining" },
  I_ONLY_EXPLAIN: { text: "I explain and prepare forms for you to check. I have no way to sign or send them.", from: "agent.not-the-assistant" },
  CHECK_FORM_BEFORE_SIGNING: { text: "Check every field of a prepared form before you sign or approve it.", from: "assistant.draft-check" },
  TURN_SYNC_OFF: { text: "You can turn Sync's AI off for yourself at any time, and any member can switch it off for the group.", from: "assistant.switch-off" },
  TAKE_YES_BACK: { text: "You can take your yes back at any time, even after you leave the group.", from: "assistant.withdraw-consent" },
  ONLY_YOU_MOVE_YOUR_MONEY: { text: "Money in your own account moves only when you approve that exact action with a passkey.", from: "account.signing-in" },
  FEE_SHOWN_FIRST: { text: "You see the exact fee before you approve a payment.", from: "send.how" },
  PAYMENTS_ARE_PUBLIC: { text: "Payments are on a public ledger that anyone can look up. Names are not on it.", from: "sync.privacy" },
  WHAT_I_AM: { text: "I am Sync, a computer program. An outside AI service helps me answer, and it can change.", from: "assistant.what-it-is" },
  ONLY_TWO_COINS: { text: "Only XLM, USDC and EURC on Stellar work.", from: "send.other-chains" },
  FIRST_DEPOSIT_MINIMUM: { text: "The first deposit into a group for coins has a smallest amount.", from: "group.first-deposit" },
  HOLDER_STAYS: { text: "Somebody who still has something in the group cannot be removed from its chat.", from: "group.remove-from-chat" },
  PAUSED_CAN_STILL_LEAVE: { text: "A paused group does not lock you in: you can still leave.", from: "safety.pause" },
  AGENT_IS_LIMITED: { text: "The agent is a separate program with its own limited key. It cannot send money to anyone of its own choosing.", from: "agent.what" },
  INVOICE_NOT_EDITED: { text: "An issued invoice is not edited. It is voided and a corrected one is made.", from: "business.invoice-change" },
  LOST_PASSKEYS: { text: "If you lose every passkey, nobody can restore the money in your account.", from: "account.lost-passkeys" },
  NO_PAYMENT_WAITING_SEEN: {
    text: "I see no payment waiting in what I read", from: "send.unknown",
    absent: (f) => moving(f) || counted(f),
    needs: [[{ kind: "GROUP_WAITING_WITHDRAWALS", fullSpan: true }, { kind: "GROUP_HISTORY", scope: "ANY", fullSpan: true }]],
  },
  NO_OWN_PAYMENT_WAITING_SEEN: {
    text: "I see nothing of yours waiting to be paid in what I read", from: "send.unknown",
    absent: (f) => moving(f),
    needs: [[{ kind: "MY_UNFINISHED", fullSpan: true, own: true }]],
  },
  NO_UNPAID_REQUEST_SEEN: {
    text: "I see no unpaid request of yours in what I read", from: "send.requests",
    absent: (f) => f.label === "REQUEST_AMOUNT" && f.state !== "OK",
    needs: [[{ kind: "MY_REQUESTS", fullSpan: true, own: true }]],
  },
  NO_SIGNATURE_WAITING_SEEN: {
    text: "I see nothing waiting for a signature in what I read", from: "group.rules",
    absent: (f) => f.label === "RULE_PROPOSED" || f.label === "RULE_SIGNATURES" || (f.state === "UNFINISHED" && f.pending === "SIGNATURE"),
    needs: [[{ kind: "GROUP_PROPOSED_RULES", fullSpan: true }, { kind: "GROUP_RULE_SIGNATURES", fullSpan: true }, { kind: "GROUP_HISTORY", scope: "ANY", fullSpan: true }]],
  },
  NO_OWN_SIGNATURE_WAITING_SEEN: {
    text: "I see nothing waiting for your signature in what I read", from: "send.unknown",
    absent: (f) => f.state === "UNFINISHED" && f.pending === "SIGNATURE",
    needs: [[{ kind: "MY_UNFINISHED", fullSpan: true, own: true }]],
  },
  NO_DEBT_SEEN: {
    text: "I see no group debt in what I read", from: "exit.debt",
    absent: (f) => f.label === "GROUP_DEBT" && !noDebt(f),
    needs: [[{ kind: "GROUP_DEBT", fullSpan: true }]],
  },
  NO_PROPOSED_RULE_SEEN: {
    text: "I see no proposed rule in what I read", from: "group.rules",
    absent: (f) => f.label === "RULE_PROPOSED",
    needs: [[{ kind: "GROUP_PROPOSED_RULES", fullSpan: true }]],
  },
} as const satisfies Record<string, Line>;
export type LineName = keyof typeof LINES;
export const LINE_NAMES = Object.keys(LINES) as [LineName, ...LineName[]];
