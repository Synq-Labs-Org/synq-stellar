/** What happened in a group, one line per thing by day, and what was signed in this tab. */
import { useOutcome } from "./asset-groups/useApproval.ts";
import { useEffect, useState } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { actionName, agentWhy, describeEvent, eventExecutionId, eventTransaction, latestPerTransaction, moneyCard } from "../lib/events.ts";
import { isErased, isNotice } from "../lib/leaving.ts";
import { dateTime } from "../lib/network.ts";
import { track, unresolved, useOperations, type TrackedOperation } from "../lib/operations.ts";
import { NEVER_INCLUDED, STATUS_LABEL } from "../lib/status.ts";
import type { StreamState } from "../lib/stream.ts";
import type { Names } from "../types.ts";
import { Failure, StatusTag, TransactionLine, TxLink } from "../ui/components.tsx";
import { Isolated } from "../ui/Isolated.tsx";
import { Avatar, Icon, type IconName } from "../ui/icons.tsx";
import { agentFailedText, isFailedAgentMove, tell, type Kind, type Lead, type Told } from "./activity-tab/words.ts";
import { Empty, Line, LineList } from "./group/parts.tsx";
import "./activity-tab/activity-tab.css";

const DAY = 86_400_000;
/** Times here are UTC, so the days are too. */
function dayName(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const ago = Math.round((Math.floor(Date.now() / DAY) * DAY - date.getTime()) / DAY);
  if (ago === 0) return "Today";
  if (ago === 1) return "Yesterday";
  return date.toLocaleDateString("en-GB", ago > 1 && ago < 7 ? { timeZone: "UTC", weekday: "long" } : { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
}

/** The day is the heading above, so a line shows the time. */
const Time = ({ at }: { at: string }) => <time dateTime={at} title={dateTime(at)}>{dateTime(at).slice(11, 16)} UTC</time>;

/** The server's record of one execution, polled until it has a final state. */
export function Execution({ id, title, onUpdate }: { id: string; title: string; onUpdate?: TrackedOperation }) {
  const [final, setFinal] = useState(false);
  const execution = useResource(`execution:${id}`, async (signal) => {
    const result = await api("execution", { params: { id }, signal });
    setFinal(result.transaction.finality === "CONFIRMED" || result.transaction.finality === "FAILED");
    return result;
  }, final ? undefined : 5000);
  const transaction = execution.data?.transaction;
  useEffect(() => {
    if (onUpdate && transaction && JSON.stringify(transaction) !== JSON.stringify(onUpdate.transaction)) track({ ...onUpdate, transaction });
  }, [transaction, onUpdate]);
  const shown = transaction ?? onUpdate?.transaction;
  const expired = shown?.finality === "FAILED" && NEVER_INCLUDED.has(execution.data?.denialCode ?? "");
  return (
    <>
      {shown ? <TransactionLine transaction={shown} title={title} expired={expired} /> : <div className="row">{title}</div>}
      {/* A code on an unfinished row says why it is still being looked up, which is not a refusal. */}
      {!expired && shown?.finality === "FAILED" && execution.data?.denialCode && <p className="pad bad">Refused: <code>{execution.data.denialCode}</code></p>}
      <Failure error={execution.error} what="Execution status" />
    </>
  );
}

const ICONS: Record<Kind, IconName> = { money: "wallet", decisions: "key", people: "people" };

function Face({ lead, names }: { lead: Lead; names: Names }) {
  if ("member" in lead) return <span className="act-face" aria-hidden="true"><Avatar name={names(lead.member)} seed={lead.member} size={40} /></span>;
  if ("agent" in lead) return <span className="act-face act-agent" aria-hidden="true" />;
  if ("warning" in lead) return <span className="act-face act-warning" aria-hidden="true"><Icon name="alert" size={17} /></span>;
  return <span className="act-face" aria-hidden="true"><Icon name={ICONS[lead.kind]} size={17} /></span>;
}

/** A state that is not confirmed is said in a word beside its dot, so it never hangs on the colour. Confirmed stays quiet. */
const End = ({ told, at }: { told: Told; at: string }) => (
  <>
    {told.mark?.status === "confirmed" && <span className="sr-only" data-status="confirmed">{told.mark.label}</span>}
    {told.mark && told.mark.status !== "confirmed" && (
      <span className="act-state" data-tone={told.mark.status} title={told.mark.label}>
        <span className="act-dot" aria-hidden="true" />
        <span data-status={told.mark.status}>{STATUS_LABEL[told.mark.status]}</span>
      </span>
    )}
    <Time at={at} />
  </>
);

/** The names a line about this event may hold: who did it, and whom it is about. */
const mentioned = (event: ChatEvent, names: Names): string[] => {
  const about = (event.payload as { memberId?: unknown } | null)?.memberId;
  return [event.actor, about].flatMap((id) => (typeof id === "string" ? [names(id)] : []));
};

/** How many of the latest failed moves of the agent are asked about, so that a long history asks little. */
const REASONS = 5;

/** Lines of one day that say the same thing in a row and are shown once: the agent's refusals and failed moves. */
function sameAs(event: ChatEvent, names: Names): string | null {
  if (event.kind === "PLAN_DENIED") return describeEvent(event, names);
  return isFailedAgentMove(event, eventTransaction(event)) ? "agent-move-failed" : null;
}
interface Item { event: ChatEvent; times: number }
function together(events: readonly ChatEvent[], names: Names): Item[] {
  const items: (Item & { same: string | null })[] = [];
  for (const event of events) {
    const same = sameAs(event, names);
    const last = items.at(-1);
    if (same !== null && last?.same === same) last.times++;
    else items.push({ event, times: 1, same });
  }
  return items;
}

/** Signed here with no answer back: looked up by itself, and said as it is once the server has a record of it. */
function Unanswered({ operation }: { operation: TrackedOperation }) {
  const transaction = useOutcome(operation);
  if (transaction) return <TransactionLine transaction={transaction} title={actionName(operation.kind)} />;
  return (
    <div className="row">
      <StatusTag status="unknown" />
      <span className="grow">{actionName(operation.kind)} <span className="muted">The server gave no answer. Do not sign it again.</span></span>
    </div>
  );
}

/** One line of the story. `signed` is what this tab holds about its transaction, when it was signed here. */
function Entry({ event, names, signed, times, ask }: { event: ChatEvent; names: Names; signed: TrackedOperation | undefined; times: number; ask: boolean }) {
  const [open, setOpen] = useState(false);
  const told0 = event.kind === "TX_STATE" ? eventTransaction(event) : null;
  // The answer to the signature can be ahead of the event stream, and the other way round: a final state wins.
  const transaction = told0 && (told0.finality === "PENDING" || told0.finality === "UNKNOWN") && signed && !unresolved(signed) ? signed.transaction! : told0;
  const settled = told0?.finality === "CONFIRMED" || told0?.finality === "FAILED";
  useEffect(() => {
    // So that no screen still counts this signature as waiting.
    if (signed && settled && told0 && unresolved(signed)) track({ ...signed, transaction: told0 });
  }, [signed, settled, event]);

  const told = tell(event, names, transaction, signed?.kind);
  const card = transaction ? null : moneyCard(event, names);
  const executionId = eventExecutionId(event);
  const hash = transaction?.txHash ?? card?.txHash ?? eventTransaction(event)?.txHash ?? null;
  const asked = !transaction && executionId;
  const failedMove = isFailedAgentMove(event, transaction);
  // Why it did not happen is in the record of the execution, not in the event. Unread, the line still stands without it.
  const record = useResource(`agent-why:${failedMove && ask ? executionId : ""}`, async (signal) =>
    (failedMove && ask && executionId ? await api("execution", { params: { id: executionId }, signal }) : null));
  const text = failedMove && record.data ? agentFailedText(agentWhy(record.data.denialCode, record.data.effect)) : told.text;
  const opens = !!(told.state || card || hash || executionId);

  return (
    <Line lead={<Face lead={told.lead} names={names} />} title={<Isolated names={mentioned(event, names)}>{times > 1 ? `${text} Latest of ${times} tries.` : text}</Isolated>} end={<End told={told} at={event.occurredAt} />}
      {...(opens ? { open, onToggle: () => setOpen((o) => !o) } : {})}>
      <dl className="act-facts">
        {told.state && <div><dt>State</dt><dd className={told.mark?.status === "failed" ? "bad" : undefined}>{signed ? `${told.state.replace(/\.$/, "")}. Signed from this tab.` : told.state}</dd></div>}
        {card && <div><dt>State</dt><dd><StatusTag status={card.status} label={card.label} /></dd></div>}
        {executionId && <div><dt>Reference</dt><dd><code>{executionId}</code></dd></div>}
        {hash && <div><dt>Transaction</dt><dd><TxLink hash={hash} label="View" /></dd></div>}
      </dl>
      {asked && <Execution id={executionId} title="Execution" />}
    </Line>
  );
}

const FILTERS: readonly (readonly [Kind | "all", string])[] = [["all", "All"], ["money", "Money"], ["decisions", "Decisions"], ["people", "People"]];

export function Activity({ groupId, events, names, stream = "live" }: { groupId: string; events: readonly ChatEvent[]; names: Names; stream?: StreamState }) {
  const [filter, setFilter] = useState<Kind | "all">("all");
  const operations = useOperations(groupId);
  const history = latestPerTransaction(events.filter((e) => (e.kind === "MESSAGE" ? isNotice(e) && !isErased(e) : true))).reverse();
  const listed = new Set(history.filter((e) => e.kind === "TX_STATE" && eventTransaction(e)).map(eventExecutionId));
  const here = operations.filter((o) => !o.executionId || !listed.has(o.executionId));
  const signedFor = (event: ChatEvent) => operations.find((o) => o.executionId === eventExecutionId(event) && event.kind === "TX_STATE");
  const shown = history.filter((e) => filter === "all" || tell(e, names, e.kind === "TX_STATE" ? eventTransaction(e) : null, signedFor(e)?.kind).kind === filter);
  const days: { day: string; events: ChatEvent[] }[] = [];
  for (const event of shown) {
    const day = event.occurredAt.slice(0, 10);
    if (days.at(-1)?.day !== day) days.push({ day, events: [] });
    days.at(-1)!.events.push(event);
  }
  const lines = days.map((d) => together(d.events, names));
  const asked = new Set(lines.flat().filter((i) => isFailedAgentMove(i.event, eventTransaction(i.event))).slice(0, REASONS).map((i) => i.event.seq));
  return (
    <div className="group-activity">
      {history.length > 0 && (
        <div className="act-filters" role="group" aria-label="Show">
          {FILTERS.map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}
        </div>
      )}
      {here.length > 0 && (
        <section aria-label="Signed from this tab" className="act-signed">
          <h2>Signed from this tab</h2>
          <div className="lines">
            {here.map((o) => {
              if (o.executionId && unresolved(o)) return <Execution key={o.operationId} id={o.executionId} title={actionName(o.kind)} onUpdate={o} />;
              if (o.transaction) return <TransactionLine key={o.operationId} transaction={o.transaction} title={actionName(o.kind)} />;
              return <Unanswered key={o.operationId} operation={o} />;
            })}
          </div>
        </section>
      )}
      {history.length === 0 && (stream === "live"
        ? <Empty title="Nothing yet" line="Your first money shows up here." />
        : <p className="pad muted" role="status">{stream === "connecting" ? "Reading the activity…" : "The activity cannot be read right now."}</p>)}
      {history.length > 0 && shown.length === 0 && <p className="pad muted" role="status">Nothing of this kind yet.</p>}
      {days.map((d, i) => (
        <section key={`${d.day}:${i}`} aria-label={dayName(d.day)}>
          <h2>{dayName(d.day)}</h2>
          <LineList label={dayName(d.day)}>
            {lines[i]!.map(({ event: e, times }) => <Entry key={e.seq} event={e} names={names} signed={signedFor(e)} times={times} ask={asked.has(e.seq)} />)}
          </LineList>
        </section>
      ))}
    </div>
  );
}
