/**
 * What happened in the group, from the cards its activity shows and the runs its agent page shows. A card reports
 * something already read from a chain; anything not confirmed there says so first. Nothing a person or a planner
 * wrote is passed on. Why something was refused is worded only by the web app, so no reason is given.
 */
import type { ToolInput } from "@sync-stellar/assistant/shapes";
import type { EventEnvelope } from "@sync-stellar/plugin-sdk";
import { fundingCardSchema, redeemCardSchema, sharesCardSchema, txStatePayloadSchema } from "@sync-stellar/schemas";
import { amount, done, groupOf, money, read, recordLook, refuse, sentence, Stop, unknown, type About, type Ctx, type Draft } from "./kit.ts";
import { kindOf, type GroupKind } from "./group-money.ts";

type About_ = ToolInput<"group_history">["about"];
const PAGE = 500;
/** The activity is read from its start, as its page reads it; past this it is not read through. */
const MOST_PAGES = 100;
/** The part of one read's time after which no further page is asked for, so that there is still time to say so. */
const PAGING = 0.8;

type Label = "DEPOSIT" | "WITHDRAWAL" | "AGENT_MOVE" | "RULE_SIGNATURES" | "RULE_IN_FORCE";

const KINDS: Record<About_, readonly string[] | null> = {
  ANY: null,
  AGENT: ["PLAN_PROPOSED", "PLAN_DENIED", "AGENT_REVOKED", "TX_STATE"],
  DEPOSITS: ["FUNDING_STATE", "SHARES_CREDITED", "TX_STATE"],
  WITHDRAWALS: ["REDEEM_STATE", "TX_STATE"],
  RULES: ["MANDATE_PROPOSED", "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "TX_STATE"],
  RECURRING: [],
};

/**
 * What a later card takes the place of. Every change of a transaction, a withdrawal or a deposit is its own event, and
 * an earlier "not confirmed yet" must not be read once a later one says how it ended.
 */
function supersedes(event: EventEnvelope): string {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const field = event.kind === "TX_STATE" ? ["tx", payload.executionId] : event.kind === "REDEEM_STATE" ? ["out", payload.requestId]
    : event.kind === "FUNDING_STATE" || event.kind === "SHARES_CREDITED" ? ["in", payload.intentId] : null;
  return field && typeof field[1] === "string" ? `${field[0]}:${field[1]}` : event.id;
}

/** The label of a part that could not be given. */
const labelOf = (about: About_) => (about === "WITHDRAWALS" ? "WITHDRAWAL" : about === "RULES" ? "RULE_IN_FORCE" : about === "AGENT" ? "AGENT_MOVE" : "DEPOSIT");

/** The newest cards of the wanted kinds, newest first. */
async function newest(ctx: Ctx, about: About_, limit: number): Promise<{ facts: Draft[]; more: boolean }> {
  const groupId = groupOf(ctx);
  const kind = await kindOf(ctx);
  const wanted = KINDS[about];
  const last = new Map<string, EventEnvelope>();
  let after = "0";
  const until = Date.now() + (ctx.deps.readMs ?? 3_500) * PAGING;
  for (let page = 0; ; page++) {
    // What was read is the oldest part. None of it is given: a later card that was not read may have replaced any of it.
    if (page === MOST_PAGES || (page > 0 && Date.now() >= until)) return { facts: [unknown(ctx, labelOf(about), {}, "NOT_READ")], more: true };
    const got = await read(ctx, () => ctx.deps.ports.conversation.readEvents(ctx.userId, groupId, { after, limit: PAGE }));
    if (!got.ok) throw new Stop(got.code);
    for (const event of got.value.events) {
      if (wanted && !wanted.includes(event.kind)) continue;
      const key = supersedes(event);
      // Taken out first, so that it stands where its latest change does.
      last.delete(key);
      last.set(key, event);
    }
    if (got.value.events.length < PAGE) break;
    after = got.value.cursor;
  }
  const facts: Draft[] = [];
  for (const event of [...last.values()].reverse()) {
    const fact = card(ctx, kind, about, event);
    if (!fact) continue;
    if (facts.length === limit) return { facts, more: true };
    facts.push(fact);
  }
  return { facts, more: false };
}

type Topic = "DEPOSITS" | "WITHDRAWALS" | "AGENT" | "RULES";
/** What each kind of transaction was, in the words the activity page uses, and what it is about. */
const ACTIONS: Record<string, readonly [Label, string, Topic | null]> = {
  DEPOSIT: ["DEPOSIT", "Deposit", "DEPOSITS"], REGISTER_INTENT: ["DEPOSIT", "Deposit registration", "DEPOSITS"],
  CANCEL_INTENT: ["DEPOSIT", "Deposit cancellation", "DEPOSITS"], REDEEM_REQUEST: ["WITHDRAWAL", "Withdrawal request", "WITHDRAWALS"],
  REDEEM_CANCEL: ["WITHDRAWAL", "Withdrawal cancellation", "WITHDRAWALS"], REDEEM_UNWIND: ["WITHDRAWAL", "Permission to free money", "WITHDRAWALS"],
  REDEEM_IN_KIND: ["WITHDRAWAL", "Leaving in kind", "WITHDRAWALS"], REDEMPTION_PAY: ["WITHDRAWAL", "Withdrawal payment", "WITHDRAWALS"],
  REDEMPTION_CANCEL: ["WITHDRAWAL", "Expired withdrawal release", "WITHDRAWALS"], REDEMPTION_UNWIND: ["WITHDRAWAL", "Freeing money for a withdrawal", "WITHDRAWALS"],
  REDEMPTION_RELEASE: ["WITHDRAWAL", "Release of spare set-aside money", "WITHDRAWALS"], ASSET_UNWIND: ["WITHDRAWAL", "Freeing money for a withdrawal", "WITHDRAWALS"],
  ASSET_PAY_OUT: ["WITHDRAWAL", "Payment to a former holder", "WITHDRAWALS"], AGENT_EXECUTE: ["AGENT_MOVE", "Agent move", "AGENT"],
  LEASE_OPEN: ["AGENT_MOVE", "Permission for the agent to supply", "AGENT"], AGENT_REVOKE: ["AGENT_MOVE", "Agent revocation", "AGENT"],
  REPAY: ["AGENT_MOVE", "Debt repayment", "AGENT"], MANDATE_PROPOSE: ["RULE_SIGNATURES", "Rules proposal", "RULES"],
  MANDATE_APPROVAL: ["RULE_SIGNATURES", "Rules approval", "RULES"], MANDATE_ACTIVATE: ["RULE_IN_FORCE", "Rules activation", "RULES"],
  PAUSE: ["RULE_IN_FORCE", "Pause", "RULES"],
};

function transaction(ctx: Ctx, about: About_, event: EventEnvelope): Draft | null {
  const p = txStatePayloadSchema.safeParse(event.payload);
  const action = p.success ? p.data.action : null;
  if (!p.success || !action || !Object.hasOwn(ACTIONS, action)) return null;
  const [label, name, topic] = ACTIONS[action]!;
  if (about !== "ANY" && topic !== about) return null;
  const { finality, ledger, expired } = p.data;
  const pending = finality === "CONFIRMED" ? null : finality === "FAILED" ? (expired ? "RAN_OUT" : "FAILED")
    : finality === "PENDING" ? "NOT_CONFIRMED" : "OUTCOME_UNKNOWN";
  return sentence(ctx, label, pending ? `${name}.` : `${name} confirmed on the ledger.`, { source: pending ? "RECORDS" : "LEDGER", at: event.occurredAt, ledger, pending });
}

function card(ctx: Ctx, kind: GroupKind, about: About_, event: EventEnvelope): Draft | null {
  const recorded: About = { source: "RECORDS", at: event.occurredAt };
  const chain: About = { source: "LEDGER", at: event.occurredAt };
  const person = (userId: string | null) => (userId === null ? null : ctx.turn.names.person(userId));
  // Cards of these amounts are of the older, USDC pool. In a coin group no coin is named, so no amount is read off.
  const one = kind === "VAULT";
  switch (event.kind) {
    case "FUNDING_STATE": {
      const p = fundingCardSchema.safeParse(event.payload);
      if (!p.success) return unknown(ctx, "DEPOSIT", recorded);
      const of = p.data.amountAtoms !== null && one ? `${amount(p.data.amountAtoms, "USDC")} ` : "";
      const arrived = p.data.state === "DEST_CONFIRMED" || p.data.state === "RETURNED";
      const what = of ? `A deposit of ${of.trim()}` : "A deposit";
      const said = p.data.state === "DEST_CONFIRMED" ? `${what} arrived for the group; shares are counted separately.`
        : p.data.state === "RETURNED" ? `${what} was returned to where it came from.` : `${what} left the other chain.`;
      return sentence(ctx, "DEPOSIT", said, { ...chain, person: person(p.data.memberId), pending: arrived ? null : "NOT_ARRIVED" });
    }
    case "SHARES_CREDITED": {
      const p = sharesCardSchema.safeParse(event.payload);
      if (!p.success) return unknown(ctx, "DEPOSIT", recorded);
      const credited = { ...chain, person: person(p.data.memberId) };
      return one ? money(ctx, "DEPOSIT", "USDC", p.data.amountAtoms, credited) : sentence(ctx, "DEPOSIT", "A deposit was counted into shares.", credited);
    }
    case "REDEEM_STATE": {
      const p = redeemCardSchema.safeParse(event.payload);
      if (!p.success) return unknown(ctx, "WITHDRAWAL", recorded);
      const { state, amountAtoms } = p.data;
      const whose = { person: person(p.data.memberId) };
      if (state === "PAID") {
        return one && amountAtoms ? money(ctx, "WITHDRAWAL", "USDC", amountAtoms, { ...chain, ...whose }) : sentence(ctx, "WITHDRAWAL", "A withdrawal was paid.", { ...chain, ...whose });
      }
      const said = state === "REQUESTED" ? "A withdrawal asked for." : state === "SET_ASIDE" ? "A withdrawal, money set aside." : "A withdrawal.";
      const pending = state === "REQUESTED" || state === "SET_ASIDE" ? "NOT_PAID" : state === "CANCELLED" ? "CANCELLED" : "NOT_PAID_OUT";
      return sentence(ctx, "WITHDRAWAL", said, { ...chain, ...whose, pending });
    }
    case "TX_STATE": return transaction(ctx, about, event);
    case "MANDATE_PROPOSED": return sentence(ctx, "RULE_SIGNATURES", "New rules were proposed.", recorded);
    case "MANDATE_APPROVED": return sentence(ctx, "RULE_SIGNATURES", "Proposed rules were approved.", recorded);
    case "MANDATE_ACTIVE": return sentence(ctx, "RULE_IN_FORCE", "Rules took effect.", recorded);
    case "MANDATE_PAUSED": return sentence(ctx, "RULE_IN_FORCE", "The rules were paused.", recorded);
    case "AGENT_REVOKED": return sentence(ctx, "AGENT_MOVE", "The lending agent was stopped.", recorded);
    case "PLAN_PROPOSED": return sentence(ctx, "AGENT_MOVE", "The lending agent planned a move.", { ...recorded, pending: "PLANNED" });
    case "PLAN_DENIED": return sentence(ctx, "AGENT_MOVE", "A move the lending agent planned.", { ...recorded, pending: "REFUSED" });
    default: return null;
  }
}

/** A run of the agent is never a record that a move happened. */
const VERDICT = {
  ALLOW: ["A move the lending agent planned.", "CHECKED_ONLY"], DENY: ["A move by the lending agent, at the checks.", "REFUSED"],
  HOLD: ["The lending agent decided to do nothing.", "NOTHING_DONE"], REFUSED: ["A run of the lending agent.", "REFUSED"],
} as const;

export async function groupHistory(ctx: Ctx, input: ToolInput<"group_history">) {
  const { about, limit } = input;
  const groupId = groupOf(ctx);
  if (about === "RECURRING") return done(ctx, { facts: [unknown(ctx, "DEPOSIT", {}, "NOT_OFFERED")] });
  const [cards, runs] = await Promise.all([
    read(ctx, () => newest(ctx, about, limit)),
    about === "AGENT" ? read(ctx, () => ctx.deps.ports.agent.list(ctx.userId, groupId)) : null,
  ]);
  if (!cards.ok && (!runs || !runs.ok)) return refuse(cards.code);
  const facts: Draft[] = [];
  let more = false;
  if (runs?.ok) {
    const latest = [...runs.value].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    more = latest.length > limit;
    for (const run of latest.slice(0, limit)) facts.push(sentence(ctx, "AGENT_MOVE", VERDICT[run.verdict][0], { source: "RECORDS", at: run.createdAt, pending: VERDICT[run.verdict][1] }));
  } else if (runs) facts.push(unknown(ctx, "AGENT_MOVE"));
  if (cards.ok) {
    facts.push(...cards.value.facts);
    more ||= cards.value.more;
  } else facts.push(unknown(ctx, about === "AGENT" ? "DEPOSIT" : labelOf(about)));
  const unread = cards.ok && cards.value.facts.some((d) => d.fact.state === "NOT_READ" || d.fact.state === "UNKNOWN");
  const failed = !cards.ok || (runs !== null && !runs.ok) || unread;
  recordLook(ctx, "GROUP_HISTORY", failed ? "FAILED" : more ? "CUT" : "WHOLE", facts.length, {
    scope: about,
    span: more ? "LIMITED" : "ALL",
  });
  return done(ctx, { facts, more });
}
