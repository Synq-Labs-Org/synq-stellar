/** How one event is shown in the group's story: its words, its kind, its mark and whose face stands beside it. */
import { txStatePayloadSchema, type ChatEvent, type Transaction, type TxStatePayload } from "@sync-stellar/schemas";
import { formatAtoms } from "../../lib/amount.ts";
import { assetOf } from "../../lib/requests.ts";
import { actionName, BY_MEMBER, describeEvent, eventAction, eventExpired, messageText, moneyCard, type AgentWhy, type Kind, WORDS } from "../../lib/events.ts";
export { BY_MEMBER, WORDS, type Kind };
import { isNotice } from "../../lib/leaving.ts";
import { EXPIRED_DETAIL, STATUS_LABEL, TRANSACTION_DETAIL, transactionStatus, type Status } from "../../lib/status.ts";
import type { Names } from "../../types.ts";


/** Actions that are the agent's own, shown with its face. */
const AGENTS = new Set(["AGENT_EXECUTE", "ASSET_AGENT", "LEASE_OPEN"]);
/** The ones that move money: a failed one is said plainly, since the reader did not ask for it. */
const AGENT_MOVES = new Set(["AGENT_EXECUTE", "ASSET_AGENT"]);

export const isFailedAgentMove = (event: ChatEvent, transaction: Transaction | null): boolean =>
  event.kind === "TX_STATE" && transaction?.finality === "FAILED" && AGENT_MOVES.has(String(eventAction(event)));

/** The line for a move of the agent that did not happen, with the reason where it was recorded. */
export function agentFailedText(why: AgentWhy | null): string {
  const head = why?.ruled ? "The agent tried something the rules don't allow" : "The agent tried a move that did not go through";
  return `${head}. No money moved${why ? `: ${why.words}` : ""}.`;
}

const KINDS: Record<ChatEvent["kind"], Kind> = {
  MESSAGE: "people", MEMBER_JOINED: "people",
  FUNDING_STATE: "money", SHARES_CREDITED: "money", REDEEM_STATE: "money", OBSERVATION_REFRESHED: "money", PLAN_PROPOSED: "money", PLAN_DENIED: "money",
  TX_STATE: "money",
  PREFERENCES_EXTRACTED: "decisions", PREFERENCES_CONFIRMED: "decisions", CONFLICT_DETECTED: "decisions", MANDATE_PROPOSED: "decisions",
  MANDATE_APPROVED: "decisions", MANDATE_ACTIVE: "decisions", MANDATE_PAUSED: "decisions", AGENT_REVOKED: "decisions", RISK_ALERT: "decisions", WATCH_ALERT: "decisions",
};

/** Who stands beside the line: a member, the agent, a warning for an alert or a refusal, or a plain mark for the kind of thing. */
export type Lead = { member: string } | { agent: true } | { warning: true } | { kind: Kind };

export interface Told {
  text: string;
  kind: Kind;
  lead: Lead;
  /** Null where there is nothing to wait for or to have failed. */
  mark: { status: Status; label: string } | null;
  /** What the ledger says, in one sentence, for the opened line. */
  state: string | null;
}

type Moved = NonNullable<TxStatePayload["moved"]>;

/** The figure in words: by its signer only where it was the signer's own money ("<name> added 50 USDC"), else by itself. */
const MOVED: Record<Moved, { by?: (sum: string) => string; alone: (sum: string) => string }> = {
  deposit: { by: (sum) => `added ${sum}`, alone: (sum) => `${sum} was added` },
  take: { by: (sum) => `took out ${sum}`, alone: (sum) => `${sum} was taken out` },
  free: { by: (sum) => `freed ${sum} for a withdrawal`, alone: (sum) => `${sum} was freed for a withdrawal` },
  pay_former: { alone: (sum) => `${sum} was paid out to a former member` },
  lend: { alone: (sum) => `The agent lent ${sum}` },
  unlend: { alone: (sum) => `The agent took ${sum} back from lending` },
  expense: { alone: (sum) => `The agent paid an expense of ${sum}` },
};

/** Every digit, whole units grouped in threes. */
function figures(atoms: string, decimals: number): string {
  const [whole = "0", fraction] = formatAtoms(atoms, decimals).split(".");
  return whole.replace(/\B(?=([0-9]{3})+$)/g, ",") + (fraction ? `.${fraction}` : "");
}

/** Null unless every coin is one known here. Each coin's decimals are those its own ID ends with. */
function sumOf(amounts: NonNullable<TxStatePayload["amounts"]>): string | null {
  const said = amounts.map(({ assetId, atoms }) => {
    const code = assetOf(assetId);
    // A space that does not break: a figure is never read apart from its coin.
    return code && `${figures(atoms, Number(assetId.slice(assetId.lastIndexOf(":") + 1)))}\u00a0${code}`;
  });
  return said.every(Boolean) ? said.join(" and ") : null;
}

/** What the ledger confirmed was moved, or null: then the line says what it said without a figure. */
function figure(event: ChatEvent, member: string | null, names: Names): { text: string; own: boolean } | null {
  const p = txStatePayloadSchema.safeParse(event.payload).data;
  const sum = p?.finality === "CONFIRMED" && p.amounts && p.moved ? sumOf(p.amounts) : null;
  if (!sum) return null;
  const words = MOVED[p!.moved!];
  return p!.ownMoney && member && words.by ? { text: `${names(member)} ${words.by(sum)}`, own: true } : { text: words.alone(sum), own: false };
}

const memberIn = (event: ChatEvent): string | null => {
  const id = (event.payload as { memberId?: unknown } | null)?.memberId;
  return typeof id === "string" ? id : null;
};

/** `transaction` is the state to show, which can be ahead of the event's own. */
export function tell(event: ChatEvent, names: Names, transaction: Transaction | null, signedKind?: string): Told {
  if (event.kind === "TX_STATE" && transaction) {
    const action = eventAction(event) ?? signedKind;
    const words = typeof action === "string" && Object.hasOwn(WORDS, action) ? WORDS[action]! : null;
    const kind = words?.[2] ?? "money";
    const expired = transaction.finality === "FAILED" && eventExpired(event);
    const status = transactionStatus(transaction);
    const member = memberIn(event);
    const by = member && words && typeof action === "string" && Object.hasOwn(BY_MEMBER, action) ? BY_MEMBER[action]! : null;
    let text = words ? words[transaction.finality === "CONFIRMED" ? 0 : 1] : actionName(action);
    // The name is said only of what happened or is under way. What failed, or is not certain, is said of the thing itself.
    if (by && transaction.finality === "CONFIRMED") text = `${names(member!)} ${by[0]}`;
    else if (by && transaction.finality === "PENDING") text = `${names(member!)} ${by[1]}`;
    else if (by && transaction.finality === "FAILED") text = `${text} failed`;
    if (isFailedAgentMove(event, transaction)) text = agentFailedText(null);
    const sum = transaction.finality === "CONFIRMED" ? figure(event, member, names) : null;
    return {
      text: sum?.text ?? text,
      kind,
      // Where the figure was not the signer's own money, their face does not stand beside it either.
      lead: typeof action === "string" && AGENTS.has(action) ? { agent: true } : member && (!sum || sum.own) ? { member } : { kind },
      mark: { status, label: STATUS_LABEL[status] },
      state: expired ? EXPIRED_DETAIL : TRANSACTION_DETAIL[transaction.state],
    };
  }
  // A line the server wrote itself, such as who left: its words are its own, and nobody's face stands beside it.
  if (isNotice(event)) return { text: messageText(event) ?? "", kind: "people", lead: { kind: "people" }, mark: null, state: null };
  const card = moneyCard(event, names);
  const kind = KINDS[event.kind];
  const member = memberIn(event) ?? (event.kind === "MEMBER_JOINED" || event.kind.startsWith("PREFERENCES") ? event.actor : null);
  return {
    // Every word of an alert or a refusal comes from `describeEvent`, never from loose text in the event.
    text: describeEvent(event, names),
    kind,
    lead: event.kind === "RISK_ALERT" || event.kind === "PLAN_DENIED" || (event.kind === "WATCH_ALERT" && (event.payload as { phase?: unknown } | null)?.phase !== "OVER") ? { warning: true } : member ? { member } : event.kind === "PLAN_PROPOSED" ? { agent: true } : { kind },
    // A cancelled withdrawal is over, though its card is drawn as pending: "Pending" beside it would be false.
    mark: card && card.label !== "Withdrawal cancelled" ? { status: card.status, label: card.label } : null,
    state: null,
  };
}
