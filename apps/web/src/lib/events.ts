/** Plain descriptions of server events. Payloads are read field by field and never trusted for a status they do not prove. */
import {
  fundingCardSchema, redeemCardSchema, sharesCardSchema, transactionSchema, txStatePayloadSchema, watchAlertSchema, watchWords, type ChatEvent, type Transaction,
} from "@sync-stellar/schemas";
import type { Names } from "../types.ts";
import { usdc } from "./amount.ts";
import { EXPIRED_DETAIL, TRANSACTION_DETAIL, type Status } from "./status.ts";

const field = (payload: unknown, name: string): unknown =>
  payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>)[name] : undefined;

export function messageText(event: ChatEvent): string | null {
  const text = field(event.payload, "text");
  return event.kind === "MESSAGE" && typeof text === "string" ? text : null;
}

const WHAT: Record<ChatEvent["kind"], string> = {
  MESSAGE: "sent a message", MEMBER_JOINED: "joined the group", PREFERENCES_EXTRACTED: "read preferences from their messages",
  PREFERENCES_CONFIRMED: "confirmed preferences", CONFLICT_DETECTED: "A preference conflict was found", MANDATE_PROPOSED: "New rules were proposed",
  MANDATE_APPROVED: "The rules were signed", MANDATE_ACTIVE: "Rules came into force", MANDATE_PAUSED: "The group was paused",
  AGENT_REVOKED: "The agent was stopped", FUNDING_STATE: "A deposit is on its way", SHARES_CREDITED: "Money was added",
  OBSERVATION_REFRESHED: "Market data was refreshed", PLAN_PROPOSED: "The agent proposed a plan", PLAN_DENIED: "The agent tried something the rules don't allow. No money moved.",
  TX_STATE: "Something was sent for the group", REDEEM_STATE: "A withdrawal moved on", RISK_ALERT: "Risk alert",
  WATCH_ALERT: "Sync sent a notice about the group. Reload the page to read it.",
};
/** Why a plan was refused, for every code either kernel, the supervisor or the asset agent gives. */
const REFUSED_WHY: Record<string, string> = Object.fromEntries(([
  ["the rules are paused", "MANDATE_PAUSED", "PAUSED"],
  ["the rules have ended", "MANDATE_EXPIRED", "EXPIRED"],
  ["the agent's authority was revoked", "AGENT_REVOKED"],
  ["the agent's authority has ended", "AGENT_EXPIRED"],
  ["it came from an agent the rules do not name", "AGENT_MISMATCH"],
  ["the rules changed while it was being made", "MANDATE_HASH_MISMATCH", "EPOCH_MISMATCH", "MODE_MISMATCH"],
  ["it was not made for this group", "NETWORK_MISMATCH", "VAULT_MISMATCH"],
  ["the permission it relies on is not in order", "LEASE_MISMATCH", "LEASE_CHAIN_INVALID", "LEASE_REVOKED"],
  ["the permission it relies on has ended", "LEASE_EXPIRED"],
  ["the rules do not allow that kind of move", "ACTION_NOT_ALLOWED", "ACTION_KIND_MISMATCH"],
  ["the rules do not allow that coin", "ASSET_NOT_ALLOWED"],
  ["the rules do not allow that pool", "POOL_NOT_ALLOWED", "TOO_MANY_POOLS"],
  ["the pool is not the one this app knows", "POOL_WASM_MISMATCH", "POOL_NOT_PINNED"],
  ["the pool is not taking new money", "POOL_NOT_OPEN"],
  ["the pool did not pass its check, so nothing new goes in", "POOL_FAILED_REVIEW"],
  ["the agent has made all its moves for today", "DAILY_MOVE_LIMIT"],
  ["the rules do not allow borrowing", "BORROW_NOT_PERMITTED"],
  ["the same move was already used", "NONCE_USED"],
  ["the amount was not valid", "INVALID_AMOUNT", "BAD_AMOUNT", "OVERFLOW"],
  ["it would bring back too little", "MIN_EFFECT_TOO_LOW"],
  ["it is more than one move may be", "ACTION_LIMIT_EXCEEDED"],
  ["the spending limit for this period would be passed", "PERIOD_LIMIT_EXCEEDED"],
  ["the agent's budget would be passed", "LEASE_BUDGET_EXCEEDED", "BUDGET_EXCEEDED"],
  ["there is not enough idle money", "INSUFFICIENT_IDLE", "INSUFFICIENT_LIQUIDITY"],
  ["too little would be left ready to withdraw", "MIN_LIQUIDITY", "LIQUID_RESERVE"],
  ["one pool would hold more than the rules allow", "EXPOSURE_LIMIT"],
  ["the group does not hold that much there", "POSITION_INSUFFICIENT"],
  ["the debt would pass its limit", "DEBT_LIMIT_EXCEEDED"],
  ["the loan would be too close to being sold off", "HEALTH_TOO_LOW"],
  ["part of what the group holds cannot be priced", "UNPRICED_POSITION", "INSOLVENT"],
  ["it was out of time", "PLAN_EXPIRED", "DEADLINE_PASSED"],
  ["it would stay open longer than the permission", "DEADLINE_BEYOND_AUTHORITY"],
  ["the market figures changed or grew old", "SNAPSHOT_MISMATCH", "SNAPSHOT_EXPIRED"],
  ["the price limits do not match the rules", "ORACLE_LIMITS_MISMATCH"],
  ["a price is out of date", "STALE_ORACLE"],
  ["the two prices disagree", "ORACLE_DIVERGENCE", "PRICE_SOURCES_DIFFER"],
  ["a coin has moved away from its expected price", "DEPEG_GUARD"],
  ["a price could not be read", "MISSING_FEED", "INVALID_PRICE", "PRICE_UNREADABLE"],
  ["when the money could be had back is not known", "LIQUIDITY_HORIZON_UNKNOWN", "MATURITY_DATA_MISSING", "MATURITY_DATA_STALE"],
  ["the term has ended", "MARKET_MATURED"],
  ["the money could not be had back in time", "NO_EXIT_BEFORE_HORIZON"],
  ["it would take a payment the rules do not allow", "EXPENSE_DENIED", "EXPENSE_CAP"],
  ["someone holding a share has not approved the rules", "HOLDER_UNAPPROVED"],
  ["something did not add up after an earlier move, so nothing new is lent", "GROUP_QUARANTINED"],
  ["the facts it needs could not be read", "REQUIRED_CAPABILITY_UNAVAILABLE", "CAPABILITY_UNAVAILABLE", "FACTS_INVALID", "INVALID_SNAPSHOT"],
  ["the proposal or the rules could not be read", "PLAN_INVALID", "INVALID_ACTION", "INVALID_MANDATE"],
  ["the agent could not finish its work", "PLANNER_FAILED", "SUPERVISOR_FAILED", "CHILD_FAILED", "CHILD_OUTPUT_INVALID", "TASK_INVALID", "TASK_DUPLICATE", "CAPABILITY_DENIED", "CANCELLED"],
] as const).flatMap(([words, ...codes]) => codes.map((code) => [code, words])));

const EXPECTED = /^(?:an amount that was not recorded|at least \d+(?:\.\d+)? (?:USDC|XLM))$/;
const SEEN = /^(?:the network recorded the move as failed|(?:no amount could be read back|-?\d+(?:\.\d+)? (?:USDC|XLM))(?:, and the permission for the move was not marked as used)?)$/;
const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

/** A held lending agent, or a hold that was lifted, in this page's own words. Loose text in the event is never shown. */
function alertText(event: ChatEvent): string | null {
  if (event.kind !== "RISK_ALERT") return null;
  const [expected, seen, reason, at] = ["expected", "seen", "reason", "at"].map((name) => field(event.payload, name));
  if (typeof expected === "string" && typeof seen === "string" && EXPECTED.test(expected) && SEEN.test(seen)) {
    return `A move of the lending agent did not turn out as expected. Expected: ${expected}. Seen: ${seen}. `
      + "The agent will lend nothing more for this group. Everyone can still leave with their share.";
  }
  if (typeof reason === "string" && reason.trim() && typeof at === "string" && MOMENT.test(at)) {
    return `An operator lifted the hold on lending at ${at.slice(0, 16).replace("T", " ")} UTC. Reason given: ${reason}`;
  }
  return null;
}

/** A warning from the watch, in the words the server and this page make from its figures. */
function watchText(event: ChatEvent): string | null {
  const card = event.kind === "WATCH_ALERT" ? watchAlertSchema.safeParse(event.payload).data : undefined;
  return card ? watchWords(card) : null;
}

/** Codes that say the agent could not finish, or could not read what it needed: no rule was what stopped it. */
const UNABLE = new Set([
  "PLANNER_FAILED", "SUPERVISOR_FAILED", "CHILD_FAILED", "CHILD_OUTPUT_INVALID", "TASK_INVALID", "TASK_DUPLICATE", "CANCELLED",
  "REQUIRED_CAPABILITY_UNAVAILABLE", "CAPABILITY_UNAVAILABLE", "FACTS_INVALID", "INVALID_SNAPSHOT", "PLAN_INVALID", "INVALID_ACTION", "INVALID_MANDATE",
  "PRICE_UNREADABLE", "MISSING_FEED", "INVALID_PRICE",
]);
const whyOf = (code: string): string => (Object.hasOwn(REFUSED_WHY, code) ? REFUSED_WHY[code]! : "another check did not pass");

function refusalText(event: ChatEvent): string | null {
  const reasons = event.kind === "PLAN_DENIED" ? field(event.payload, "reasons") : null;
  if (!Array.isArray(reasons)) return null;
  const codes = reasons.filter((r) => typeof r === "string");
  if (!codes.length) return null;
  const head = codes.every((code) => UNABLE.has(code)) ? "The agent could not make a move" : "The agent tried something the rules don't allow";
  return `${head}. No money moved: ${[...new Set(codes.map(whyOf))].join("; ")}.`;
}

/** The contracts' error numbers that say a rule stood in the way (docs/ASSET_VAULT.md 3.7, 7.1), as reason codes. */
const CONTRACT_RULE: Record<number, string> = {
  805: "DEADLINE_PASSED", 806: "NONCE_USED", 808: "PAUSED", 809: "EXPIRED", 831: "INSUFFICIENT_LIQUIDITY", 836: "AGENT_REVOKED", 837: "POOL_NOT_ALLOWED",
  838: "POOL_WASM_MISMATCH", 839: "TOO_MANY_POOLS", 840: "MIN_EFFECT_TOO_LOW", 841: "LIQUID_RESERVE", 842: "EXPOSURE_LIMIT", 843: "EXPENSE_DENIED",
  844: "EXPENSE_CAP", 822: "STALE_ORACLE", 824: "PRICE_SOURCES_DIFFER", 825: "DEPEG_GUARD", 857: "HOLDER_UNAPPROVED",
  1002: "PAUSED", 1003: "EXPIRED", 1004: "AGENT_REVOKED", 1005: "AGENT_MISMATCH", 1011: "BUDGET_EXCEEDED", 1015: "MANDATE_HASH_MISMATCH",
  1017: "DEADLINE_PASSED", 1018: "NONCE_USED", 1019: "ACTION_NOT_ALLOWED", 1020: "POOL_NOT_ALLOWED", 1021: "BAD_AMOUNT", 1022: "PERIOD_LIMIT_EXCEEDED",
};
const LATE = ["TICKET_EXPIRED", "ESTIMATE_TOO_LATE", "EXPIRED_NOT_INCLUDED", "EXPIRED_UNSENT", "NEVER_SENT", "AUTH_EXPIRED", "EXPIRED_NONCE_UNUSED"];

export interface AgentWhy { ruled: boolean; words: string }

/** Why a move of the agent did not happen, from the record of that execution. Null where nothing recorded says why. */
export function agentWhy(code: string | null, effect: Record<string, unknown> | null): AgentWhy | null {
  if (!code) return null;
  if (LATE.includes(code)) return { ruled: false, words: "it was out of time" };
  if (code === "AGENT_OFF") return { ruled: false, words: "the agent is switched off" };
  if (code === "TX_FAILED") return { ruled: false, words: "the ledger refused it" };
  if (code === "SUBMIT_REJECTED") return { ruled: false, words: "the network did not accept it" };
  if (code === "FEE_CAP_EXCEEDED") return { ruled: false, words: "the network fee would have been too high" };
  if (code === "FOOTPRINT_EXCEEDED" || code === "RESOURCES_EXCEEDED") return { ruled: false, words: "it was more than one transaction can do" };
  if (code === "TERMS_REPLACED") return { ruled: true, words: REFUSED_WHY.MANDATE_HASH_MISMATCH! };
  if (code === "SIMULATION_FAILED") {
    const found = /Error\(Contract, #(\d+)\)/.exec(String(effect?.error ?? ""));
    const rule = found && CONTRACT_RULE[Number(found[1])];
    return rule ? { ruled: true, words: whyOf(rule) } : { ruled: false, words: "the check before sending did not pass" };
  }
  // The second look at the rules before signing: every code it gave, kept as one line.
  const codes = code === "KERNEL_MISMATCH" ? String(effect?.reasons ?? "").split(",").filter(Boolean) : [code];
  const known = codes.filter((c) => Object.hasOwn(REFUSED_WHY, c));
  return known.length ? { ruled: !known.every((c) => UNABLE.has(c)), words: [...new Set(known.map(whyOf))].join("; ") } : null;
}

const BY_A_MEMBER = new Set<ChatEvent["kind"]>(["MESSAGE", "MEMBER_JOINED", "PREFERENCES_EXTRACTED", "PREFERENCES_CONFIRMED"]);

export interface Card { status: Status; label: string; text: string; txHash: string | null }

/** Null unless the payload is exactly a money card; a malformed one shows only the plain line. */
export function moneyCard(event: ChatEvent, names: Names): Card | null {
  const who = (id: string | null) => (id ? names(id) : "A former member");
  if (event.kind === "SHARES_CREDITED") {
    const c = sharesCardSchema.safeParse(event.payload).data;
    return c ? { status: "confirmed", label: "Deposit credited", text: `${who(c.memberId)} added ${usdc(c.amountAtoms)} to the group.`, txHash: c.txHash } : null;
  }
  if (event.kind === "FUNDING_STATE") {
    const c = fundingCardSchema.safeParse(event.payload).data;
    if (!c) return null;
    const amount = c.amountAtoms === null ? "a deposit" : usdc(c.amountAtoms);
    if (c.state === "RETURNED") return { status: "failed", label: "Deposit returned", text: `${amount} from ${who(c.memberId)} was sent back and not added to the group.`, txHash: c.txHash ?? null };
    return c.state === "SOURCE_CONFIRMED"
      ? { status: "submitted", label: "Deposit on its way", text: `${who(c.memberId)} sent ${amount}. It is not in the group yet.`, txHash: null }
      : { status: "submitted", label: "Deposit arrived", text: `${amount} from ${who(c.memberId)} arrived on Stellar and is not credited yet.`, txHash: null };
  }
  if (event.kind === "REDEEM_STATE") {
    const c = redeemCardSchema.safeParse(event.payload).data;
    if (!c) return null;
    const name = who(c.memberId), tx = c.txHash ?? null, amount = c.amountAtoms ? usdc(c.amountAtoms) : null;
    switch (c.state) {
      case "REQUESTED": return { status: "pending", label: "Withdrawal requested", text: `${name} asked to withdraw. Nothing is paid yet.`, txHash: tx };
      case "SET_ASIDE": return { status: "submitted", label: "Set aside", text: `${amount ?? "Cash"} is set aside for ${name}. It is not paid yet.`, txHash: tx };
      case "PAID": return { status: "confirmed", label: "Withdrawal paid", text: amount ? `${name} was paid ${amount}.` : `${name}'s withdrawal was paid.`, txHash: tx };
      case "CANCELLED": return { status: "pending", label: "Withdrawal cancelled", text: `${name}'s withdrawal was cancelled. Nothing was paid.`, txHash: tx };
      case "CLOSED": return { status: "unknown", label: "Withdrawal closed", text: `${name}'s withdrawal is no longer open. How it ended was not seen.`, txHash: tx };
    }
  }
  return null;
}

export type Kind = "money" | "decisions" | "people";

/** What a transaction was: said as done only when the ledger confirmed it, and as an attempt otherwise. */
export const WORDS: Record<string, readonly [done: string, notYet: string, kind: Kind]> = {
  DEPOSIT: ["Money was added", "Adding money", "money"],
  REGISTER_INTENT: ["A deposit was registered", "Registering a deposit", "money"],
  CANCEL_INTENT: ["A deposit was cancelled", "Cancelling a deposit", "money"],
  REPAY: ["A debt was repaid", "Repaying a debt", "money"],
  REDEEM_IN_KIND: ["Money was taken out", "Taking money out", "money"],
  REDEEM_REQUEST: ["A withdrawal was asked for", "Asking to take money out", "money"],
  REDEEM_CANCEL: ["A withdrawal was cancelled", "Cancelling a withdrawal", "money"],
  REDEEM_UNWIND: ["Money was freed for a withdrawal", "Freeing money for a withdrawal", "money"],
  ASSET_UNWIND: ["Money was freed for a withdrawal", "Freeing money for a withdrawal", "money"],
  ASSET_PAY_OUT: ["A former member was paid out", "Paying a former member out", "money"],
  REDEMPTION_PAY: ["A withdrawal was paid", "Paying a withdrawal", "money"],
  REDEMPTION_CANCEL: ["An expired withdrawal was released", "Releasing an expired withdrawal", "money"],
  REDEMPTION_UNWIND: ["Money was freed for a withdrawal", "Freeing money for a withdrawal", "money"],
  REDEMPTION_RELEASE: ["Spare set-aside money was released", "Releasing spare set-aside money", "money"],
  AGENT_EXECUTE: ["The agent made a move", "The agent’s move", "money"],
  ASSET_AGENT: ["The agent made a move", "The agent’s move", "money"],
  LEASE_OPEN: ["The agent was given leave to supply", "Giving the agent leave to supply", "money"],
  DCA_SLOT: ["A recurring buy was made", "Making a recurring buy", "money"],
  CCTP_MINT: ["Money arrived from another chain", "Bringing money from another chain", "money"],
  RECEIVER_FINALIZE: ["A deposit from another chain was added", "Adding a deposit from another chain", "money"],
  RECEIVER_RECOVER: ["A deposit from another chain was sent back", "Sending a deposit from another chain back", "money"],
  CONTRACT_DEPLOY: ["The group was set up", "Setting up the group", "decisions"],
  MANDATE_PROPOSE: ["New rules were proposed", "Proposing new rules", "decisions"],
  MANDATE_APPROVAL: ["The rules were signed", "Signing the rules", "decisions"],
  MANDATE_ACTIVATE: ["Rules came into force", "Putting rules into force", "decisions"],
  PAUSE: ["The group was paused", "Pausing the group", "decisions"],
  AGENT_REVOKE: ["The agent was stopped", "Stopping the agent", "decisions"],
  GOAL_CREATE: ["A goal was started", "Starting a goal", "money"],
  GOAL_GIVE: ["Money was put into a goal", "Putting money into a goal", "money"],
  GOAL_GIVE_FROM_VAULT: ["A vault share was put into a goal", "Putting a vault share into a goal", "money"],
  GOAL_TAKE_BACK: ["Money was taken back from a goal", "Taking money back from a goal", "money"],
  GOAL_CANCEL: ["A goal was cancelled", "Cancelling a goal", "money"],
  GOAL_PAY: ["A goal was paid", "Paying a goal", "money"],
  GOAL_SEND_BACK: ["Money from a goal was sent back", "Sending money from a goal back", "money"],
};

/** The same, said of the member whose signed operation it was: "<name> added money", "<name> is adding money". */
export const BY_MEMBER: Record<string, readonly [did: string, doing: string]> = {
  DEPOSIT: ["added money", "is adding money"],
  REGISTER_INTENT: ["registered a deposit", "is registering a deposit"],
  CANCEL_INTENT: ["cancelled a deposit", "is cancelling a deposit"],
  REPAY: ["repaid a debt", "is repaying a debt"],
  REDEEM_IN_KIND: ["took money out", "is taking money out"],
  REDEEM_REQUEST: ["asked to take money out", "is asking to take money out"],
  REDEEM_CANCEL: ["cancelled a withdrawal", "is cancelling a withdrawal"],
  REDEEM_UNWIND: ["freed money for a withdrawal", "is freeing money for a withdrawal"],
  ASSET_UNWIND: ["freed money for a withdrawal", "is freeing money for a withdrawal"],
  ASSET_PAY_OUT: ["paid a former member out", "is paying a former member out"],
  MANDATE_PROPOSE: ["proposed new rules", "is proposing new rules"],
  MANDATE_APPROVAL: ["signed the rules", "is signing the rules"],
  PAUSE: ["paused the group", "is pausing the group"],
  AGENT_REVOKE: ["stopped the agent", "is stopping the agent"],
  GOAL_CREATE: ["started a goal", "is starting a goal"],
  GOAL_GIVE: ["put money into a goal", "is putting money into a goal"],
  GOAL_GIVE_FROM_VAULT: ["said yes with their vault share", "is saying yes with their vault share"],
  GOAL_TAKE_BACK: ["took money back from a goal", "is taking money back from a goal"],
  GOAL_CANCEL: ["cancelled a goal", "is cancelling a goal"],
};

/** What a transaction was, as a title. An action not listed here is not named. */
const ACTION: Record<string, string> = {
  MANDATE_APPROVAL: "Signing the rules", PAUSE: "Pause", AGENT_REVOKE: "Stopping the agent", REDEEM_REQUEST: "Withdrawal request",
  MANDATE_PROPOSE: "Proposing rules", DEPOSIT: "Deposit", REGISTER_INTENT: "Deposit registration", CANCEL_INTENT: "Deposit cancellation", REPAY: "Debt repayment",
  REDEEM_CANCEL: "Withdrawal cancellation", REDEEM_UNWIND: "Permission to free money", REDEEM_IN_KIND: "Taking money out", MANDATE_ACTIVATE: "Starting the rules",
  AGENT_EXECUTE: "Agent move", LEASE_OPEN: "Permission for the agent to supply", CONTRACT_DEPLOY: "Group contract setup",
  REDEMPTION_PAY: "Withdrawal payment", REDEMPTION_CANCEL: "Expired withdrawal release", REDEMPTION_UNWIND: "Freeing money for a withdrawal",
  REDEMPTION_RELEASE: "Release of spare set-aside money",
  ASSET_UNWIND: "Freeing money for a withdrawal", ASSET_PAY_OUT: "Payment to a former member", ASSET_AGENT: "Agent move", DCA_SLOT: "Recurring buy",
  GOAL_CREATE: "New goal", GOAL_GIVE: "Goal money", GOAL_GIVE_FROM_VAULT: "Vault share for a goal", GOAL_TAKE_BACK: "Taking goal money back",
  GOAL_CANCEL: "Goal cancellation", GOAL_PAY: "Goal payment", GOAL_SEND_BACK: "Goal money sent back",
  CCTP_MINT: "Money arriving from another chain", RECEIVER_FINALIZE: "Deposit from another chain", RECEIVER_RECOVER: "Return of a deposit from another chain",
};
export const actionName = (action: unknown): string => (typeof action === "string" && Object.hasOwn(ACTION, action) ? ACTION[action]! : "Transaction");

export const eventAction = (event: ChatEvent): unknown => field(event.payload, "action");
export const eventExpired = (event: ChatEvent): boolean => field(event.payload, "expired") === true;

/** Each change of a transaction is its own event: only the last one of each is kept, in its own place. */
export function latestPerTransaction(events: readonly ChatEvent[]): ChatEvent[] {
  const last = new Map<string, string>();
  for (const e of events) {
    const id = e.kind === "TX_STATE" ? eventExecutionId(e) : null;
    if (id) last.set(id, e.seq);
  }
  return events.filter((e) => {
    const id = e.kind === "TX_STATE" ? eventExecutionId(e) : null;
    return !id || last.get(id) === e.seq;
  });
}

/**
 * What the chat lists. Setting a group up puts several contracts on the ledger, one transaction each, and to the reader
 * that is one thing: of those standing next to each other, only the latest is said. The activity list keeps them all.
 */
export function chatLines(events: readonly ChatEvent[]): ChatEvent[] {
  const setsUp = (e: ChatEvent | undefined) => e?.kind === "TX_STATE" && eventAction(e) === "CONTRACT_DEPLOY";
  return latestPerTransaction(events).filter((e, i, all) => !(setsUp(e) && setsUp(all[i + 1])));
}

/** The transaction's action and state, only from a payload that reads in full. */
function transactionText(event: ChatEvent, names: Names): string | null {
  const p = event.kind === "TX_STATE" ? txStatePayloadSchema.safeParse(event.payload).data : undefined;
  if (!p) return null;
  const action = typeof p.action === "string" && Object.hasOwn(WORDS, p.action) ? p.action : null;
  if (!action) return `Something for the group: ${p.expired && p.finality === "FAILED" ? EXPIRED_DETAIL : TRANSACTION_DETAIL[p.state]}`;
  const [done, notYet] = WORDS[action]!;
  // Whose signed operation it was, only where a person the reader knows stands behind it: no name answers like no id.
  const by = p.memberId && Object.hasOwn(BY_MEMBER, action) && names(p.memberId) !== names("") ? BY_MEMBER[action]! : null;
  if (p.finality === "CONFIRMED") return by ? `${names(p.memberId!)} ${by[0]}` : done;
  // What failed, or is not certain, is said of the thing itself.
  if (p.finality === "FAILED") return `${notYet} did not go through. ${p.expired ? EXPIRED_DETAIL : "No money moved."}`;
  if (p.finality === "UNKNOWN") return `${notYet}. ${TRANSACTION_DETAIL.UNKNOWN}`;
  return by ? `${names(p.memberId!)} ${by[1]}` : notYet;
}

export const describeEvent = (event: ChatEvent, names: Names): string =>
  moneyCard(event, names)?.text ?? transactionText(event, names) ?? refusalText(event) ?? alertText(event) ?? watchText(event)
    ?? (BY_A_MEMBER.has(event.kind) ? `${names(event.actor)} ${WHAT[event.kind]}` : WHAT[event.kind]);

export function eventTransaction(event: ChatEvent): Transaction | null {
  for (const candidate of [field(event.payload, "transaction"), event.payload]) {
    const parsed = transactionSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export function eventExecutionId(event: ChatEvent): string | null {
  const id = field(event.payload, "executionId");
  return typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? id : null;
}
