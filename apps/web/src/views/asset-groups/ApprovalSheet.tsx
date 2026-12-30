/**
 * The approval as a side sheet: "Approve with passkey", Confirming, Confirmed, Failed and "We don't know yet". It is a
 * view of `useApproval`, like `Approval`: the same checks, the same words for what is being agreed to, and the exact
 * signed details always within reach.
 */
import { Isolated } from "../../ui/Isolated.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AssetOperation, Transaction } from "@sync-stellar/schemas";
import { dateTime } from "../../lib/network.ts";
import { TRANSACTION_DETAIL } from "../../lib/status.ts";
import type { TrackedOperation } from "../../lib/operations.ts";
import { Facts, Notice, Pill, TxLink } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { OtherPasskey } from "../../ui/OtherPasskey.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { AmountRows } from "../group/parts.tsx";
import { SendsOnce } from "./Approval.tsx";
import { AssetFailure } from "./parts.tsx";
import { MemberNote } from "../private/MemberNote.tsx";
import { useSignedPools } from "./PoolCheck.tsx";
import { RulesWords } from "./RulesWords.tsx";
import type { ApprovalProps } from "./Approval.tsx";
import { useApproval, useOutcome, type ApprovalRequest, type ApprovalState } from "./useApproval.ts";
import "./approval-sheet.css";
import { VaultAddressWarning } from "../../ui/VaultAddressWarning.tsx";

export interface ApprovalSheetProps extends ApprovalProps {
  /** A short question over the figures, such as "Add this?". */
  heading?: string;
  /** Large figures or faces above the rows. They show what the rows say, never instead of them. */
  lead?: ReactNode;
  /** One line under "Confirmed", only with what stays true whatever was read since. */
  done?: ReactNode;
  onBack?: () => void;
  /** Words and a way back to the form for one that failed, in place of the usual ones. */
  failed?: { words: string; again: () => void } | undefined;
  /** What is read from the request that was prepared and checked: the only place its figures may come from. */
  prepared?: ((operation: AssetOperation) => Prepared) | undefined;
  /** Given once what is under review no longer holds. It is then made anew; a passkey already asked for is not undone. */
  remake?: (() => void) | undefined;
  /** Asked before the passkey. Words returned are shown and nothing is signed. */
  before?: (() => Promise<string | null>) | undefined;
  /** What this request was for is no longer so: said in place of the request, which can then not be approved. */
  stale?: string | null;
  still?: ApprovalRequest["still"];
}

export interface Prepared {
  lead?: ReactNode;
  facts?: (readonly [string, string])[];
  /** Set when the request is worse than what the member last saw. It is read and pressed past before the passkey. */
  moved?: string[];
  /** Why this request cannot be signed at all. */
  refused?: string | undefined;
}

const NOT_YET = "It is done only when it reads Confirmed. You can leave this page; it is not sent again.";

/** One of the states after the passkey. The heading takes the keyboard, so that the change is heard and nothing is lost. */
function State({ kind, title, children }: { kind: "confirming" | "confirmed" | "failed" | "unknown"; title: string; children?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [title]);
  return (
    <div className="approve-state" data-state={kind} role="status">
      <span className="approve-mark" aria-hidden="true">{kind === "confirmed" ? <Icon name="check" size={40} /> : kind === "failed" ? <Icon name="cross" size={36} /> : kind === "unknown" ? "?" : null}</span>
      <h3 tabIndex={-1} ref={heading}><Isolated>{title}</Isolated></h3>
      {children}
    </div>
  );
}

const Link = ({ transaction }: { transaction: Transaction }) => (transaction.txHash ? <TxLink hash={transaction.txHash} /> : null);

/** What became of what was sent, as the ledger has it. */
function Outcome({ record, done, onClose, failed }: { record: TrackedOperation; done: ReactNode; onClose: () => void; failed: ApprovalSheetProps["failed"] }) {
  const transaction = useOutcome(record);
  if (!transaction) {
    return <State kind="unknown" title="We don't know yet"><p>No answer yet about whether it was sent. Do not do it again before the balances have been checked.</p></State>;
  }
  if (transaction.finality === "CONFIRMED") {
    return (
      <>
        <State kind="confirmed" title="Confirmed"><p>{done ?? TRANSACTION_DETAIL[transaction.state]}</p><Link transaction={transaction} /></State>
        <Pill kind="pri" className="approve-main" onClick={onClose}>Done</Pill>
      </>
    );
  }
  if (transaction.finality === "FAILED") {
    if (failed) {
      return (
        <>
          <State kind="failed" title={failed.words}><Link transaction={transaction} /></State>
          <Pill kind="pri" className="approve-main" onClick={failed.again}>Try again</Pill>
        </>
      );
    }
    return (
      <>
        <State kind="failed" title="Failed"><p>{TRANSACTION_DETAIL[transaction.state]}. Nothing moved.</p><Link transaction={transaction} /></State>
        <Pill kind="sur" className="approve-main" onClick={onClose}>Close</Pill>
      </>
    );
  }
  if (transaction.finality === "UNKNOWN") {
    return <State kind="unknown" title="We don't know yet"><p>{TRANSACTION_DETAIL.UNKNOWN}</p><Link transaction={transaction} /></State>;
  }
  return (
    <State kind="confirming" title="Confirming">
      <p>{TRANSACTION_DETAIL[transaction.state]}. {NOT_YET}</p><Link transaction={transaction} />
    </State>
  );
}

function Exact({ a }: { a: ApprovalState }) {
  if (!a.operation) return null;
  return (
    <details className="exact" open={a.showExact}>
      <summary>Exact signed details</summary>
      {a.ready && <p className="muted">Read from the request itself and checked against this screen.</p>}
      <Facts items={[...a.exact.map(([label, value]) => [label, <code>{value}</code>] as const),
        ["Group contract", <code>{a.groupContract}</code>],
        ...(a.privately ? [] : [["Passkey challenge", <code>{a.operation.signingPayload}</code>] as const])]} />
      <VaultAddressWarning use="Add money" />
    </details>
  );
}

export function ApprovalSheet({ title, intent, where, facts, prepare, onClose, onBack, prepared, remake, before, rules, children, heading, lead, done, stale, still, privately, failed }: ApprovalSheetProps) {
  const a = useApproval({ title, intent, where, prepare, privately, ...(still ? { still } : {}) });
  const { operation, ready, problems, error, phase, off, online, expired } = a;
  const asking = phase.at === "review" || phase.at === "signing";
  const gone = phase.at === "review" ? stale ?? a.moved : null;
  const pools = useSignedPools(intent.kind === "APPROVE" || intent.kind === "PROPOSE" ? (ready?.terms?.pools ?? []) : []);
  const overtaken = !!remake && phase.at === "review";
  useEffect(() => { if (overtaken) remake(); }, [overtaken]);
  const view = operation && ready && prepared ? prepared(operation) : null;
  const [seen, setSeen] = useState<string | null>(null);
  const unread = !view?.refused && !!view?.moved?.length && seen !== operation!.operationId;
  // The footer's button is replaced, never turned into the next one, and the keyboard is put on what moved: a second
  // Enter or click meant for the button before must not reach the passkey.
  const warning = useRef<HTMLDivElement>(null);
  useEffect(() => { if (seen !== null) warning.current?.focus(); }, [seen]);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const latest = useRef({ a, held: false });
  latest.current = { a, held: pools.held || gone !== null };
  const pressing = useRef(false);
  async function press(): Promise<void> {
    if (pressing.current) return;
    pressing.current = true;
    try {
      const asked = latest.current.a.operation?.operationId;
      setRefusal(null);
      if (before) {
        setChecking(true);
        let words: string | null;
        try {
          words = await before();
        } catch {
          if (here.current) setRefusal("This could not be checked just now, so nothing was signed. Try again.");
          return;
        } finally {
          if (here.current) setChecking(false);
        }
        // Gone back or closed in the meantime: then no passkey is asked for.
        if (!here.current) return;
        if (words) { setRefusal(words); return; }
      }
      // The request as it stands now, not as it stood when pressed: a new one made during the look is for the member to
      // press for again, and one that ran out is not signed.
      if (latest.current.held || latest.current.a.operation?.operationId !== asked) return;
      await latest.current.a.approve();
    } finally {
      pressing.current = false;
    }
  }

  return (
    <Sheet title={title} onClose={onClose} onBack={phase.at === "review" ? onBack : undefined} stay={a.locked || phase.at === "uncertain" || (phase.at === "sent" && phase.record.transaction?.finality === "UNKNOWN")}>
      <div className="approve">
        {gone ? (
          <>
            <Notice tone="warn">{gone}</Notice>
            <Pill kind="sur" className="approve-main" onClick={onClose}>Close</Pill>
          </>
        ) : <>
        {asking && (
          <>
            {heading && <h3 className="approve-heading"><Isolated>{heading}</Isolated></h3>}
            {view?.lead ?? lead}
            {view?.moved?.length ? <div ref={warning} tabIndex={-1}><Notice tone="warn">{view.moved.map((line) => <p key={line}>{line}</p>)}</Notice></div> : null}
            <AmountRows rows={[
              ...facts, ...(view?.facts ?? []),
              ...a.facts,
              ...(operation ? [["This approval expires", <span key="expires">{dateTime(operation.expiresAt)} <span className={expired ? "bad" : "muted"}>{expired ? "expired" : `${a.secondsLeft} s left`}</span></span>] as const] : []),
            ]} />
            {children}
            {pools.view}
            {rules && ready?.terms && <RulesWords params={ready.terms} written={a.written} before={rules.before} nameOf={rules.nameOf} now={a.now} />}
            {(view?.refused ?? refusal) && <Notice tone="error">{view?.refused ?? refusal}</Notice>}
            {off && <Notice tone="warn">These actions are not on yet: the group contracts are still being reviewed, so this app signs none of them.</Notice>}
            {a.privately && <MemberNote away={a.away} />}
            {!operation && !error && !a.away && <p className="muted" role="status">Preparing the exact request…</p>}
            {operation && !ready && !problems.length && <p className="muted" role="status">Checking the exact request…</p>}
          </>
        )}
        {phase.at === "sending" && <State kind="confirming" title="Sending…"><p>{NOT_YET}</p></State>}
        {phase.at === "sent" && <Outcome record={phase.record} done={done} onClose={onClose} failed={failed} />}
        {phase.at === "uncertain" && operation && (
          <>
            <State kind="unknown" title="We don't know yet"><p>The server did not say whether this was sent. Do not sign again.</p></State>
            <Pill kind="pri" className="approve-main" disabled={!online} onClick={() => void a.askAgain()}>Ask for the result of this same request</Pill>
            <SendsOnce expiresAt={operation.expiresAt} />
          </>
        )}
        <AssetFailure error={error} what={operation ? "Sending" : "Preparing this request"} />
        {!operation && !!error && <button type="button" onClick={a.newRound}>Try again</button>}
        {problems.length > 0 && !off && (
          <Notice tone="error">
            <strong>Signing is blocked.</strong>
            <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
            {a.retryable && <button type="button" onClick={a.newRound}>Try again</button>}
          </Notice>
        )}
        {a.earlier && phase.at === "review" && (
          <Notice tone="warn">
            <p>An earlier approval of this has no final result yet. Doing it again could do it twice.</p>
            <label className="check"><input type="checkbox" checked={a.acknowledged} onChange={(e) => a.setAcknowledged(e.target.checked)} />I checked, and I want to sign a new one</label>
          </Notice>
        )}
        {!online && <Notice tone="warn">You are offline. Nothing can be approved until the connection is back.</Notice>}
        <Exact a={a} />
        {asking && !a.away && (
          <div className="approve-foot">
            {expired && phase.at === "review" ? <Pill key="again" kind="sur" className="approve-main" onClick={a.newRound}>Prepare a new request</Pill> : unread ? (
              <Pill key="go-on" kind="pri" className="approve-main" onClick={() => setSeen(operation!.operationId)}>Go on with these figures</Pill>
            ) : (
              <Pill key="approve" kind="pri" className="approve-main" disabled={a.blocked || checking || pools.held || !!view?.refused}
                // The second click of a double click is not a new wish: it was aimed at what stood here before.
                onClick={(event) => { if (event.detail <= 1) void press(); }}>
                <Icon name="key" />{phase.at === "signing" ? (a.privately ? "Signing…" : "Waiting for passkey…") : a.privately ? "Sign with private address" : "Approve with passkey"}
              </Pill>
            )}
            {a.otherPasskey && <OtherPasskey used={a.otherPasskey.used} disabled={!online || checking} onPick={a.otherPasskey.pick} />}
          </div>
        )}
        </>}
      </div>
    </Sheet>
  );
}
