/**
 * The only place an action of these groups is signed is `useApproval`; this is its plain view. The plain facts are on top;
 * the raw call sits in one closed section that opens itself when a check fails. `ApprovalSheet` is the other view.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AssetOperation, PrivateCallRequest } from "@sync-stellar/schemas";
import { dateTime } from "../../lib/network.ts";
import { api } from "../../lib/api.ts";
import { useNow } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { dropSigned, heldSigned, noteClosedUnsigned, track, useClosedUnsigned, useOperations, type TrackedOperation } from "../../lib/operations.ts";
import type { Intent, Where } from "../../lib/asset-groups-operation.ts";
import { Facts, Notice, Pill, StatusTag, TransactionLine } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { OtherPasskey } from "../../ui/OtherPasskey.tsx";
import { AssetFailure } from "./parts.tsx";
import { RulesWords } from "./RulesWords.tsx";
import type { AssetParams } from "../../lib/asset-groups-params.ts";
import { useApproval, useOutcome } from "./useApproval.ts";
import { MemberNote } from "../private/MemberNote.tsx";
import "../../styles/review.css";
import { VaultAddressWarning } from "../../ui/VaultAddressWarning.tsx";

/** Said beside every "ask for the result": the server may never have had the request, and then asking is what sends it. */
export function SendsOnce({ expiresAt }: { expiresAt: string }) {
  const now = useNow();
  return (
    <p className="muted">
      {Date.parse(expiresAt) > now ? `This sends the same request once if it never arrived. After ${dateTime(expiresAt)} nothing is sent any more.`
        : `Its time ran out at ${dateTime(expiresAt)}, so nothing is sent any more: asking only reads what happened.`}
    </p>
  );
}

function Result({ operation, title }: { operation: TrackedOperation; title: string }) {
  const transaction = useOutcome(operation);
  const online = useOnline();
  const [error, setError] = useState<unknown>(null);
  const [asking, setAsking] = useState(false);
  const request = heldSigned(operation.operationId);
  /** The same signature under the same key: the server answers for that one request and sends nothing anew. */
  const ask = async () => {
    setAsking(true);
    setError(null);
    try {
      const { body, key } = request!;
      const result = await api("submitSignature", { params: { id: operation.operationId }, body, key });
      dropSigned(operation.operationId);
      track({ ...operation, executionId: result.executionId, transaction: result.transaction });
    } catch (failure) {
      setError(failure);
    }
    setAsking(false);
  };
  if (!transaction) {
    return (
      <>
      <div className="row">
        <StatusTag status="unknown" />
        <span className="grow"><strong>{title}</strong> <span className="muted">No answer yet about whether it was sent. Do not do it again before the balances have been checked.</span></span>
        {request && <button type="button" disabled={!online || asking} onClick={() => void ask()}>Ask for the result of this same request</button>}
      </div>
      {request && <SendsOnce expiresAt={request.expiresAt} />}
      <AssetFailure error={error} what="Asking" />
      </>
    );
  }
  return <TransactionLine transaction={transaction} title={title} />;
}

/** Where the member comes back to after closing a review while the passkey prompt was still up. */
export function ClosedUnsigned() {
  if (!useClosedUnsigned()) return null;
  return (
    <Notice tone="info">
      You closed while your passkey was being asked for, so nothing was sent. <button type="button" className="link" onClick={() => noteClosedUnsigned(false)}>Dismiss</button>
    </Notice>
  );
}

/** What was signed in this tab. Reopening the page reads the results again; it signs and sends nothing. */
export function SignedHere({ groupId }: { groupId: string }) {
  const operations = useOperations(groupId);
  if (!operations.length) return null;
  return (
    <section aria-label="Signed in this tab" className="section">
      <header className="group-header"><h2>Signed in this tab</h2></header>
      {operations.slice(0, 5).map((o) => <Result key={o.operationId} operation={o} title={o.subject ?? "Group action"} />)}
    </section>
  );
}

export interface ApprovalProps {
  title: string;
  intent: Intent;
  where: Where;
  /** What is being agreed to, in words and whole figures. */
  facts: readonly (readonly [string, ReactNode])[];
  prepare: (key: string) => Promise<AssetOperation>;
  onClose: () => void;
  /** For rules: how to name an address, and the version in force to compare with. */
  rules?: { nameOf: (address: string) => string; before: AssetParams | null };
  children?: ReactNode;
  /** The same request from a member the group knows by a private address. */
  privately?: PrivateCallRequest | undefined;
}

export function Approval({ title, intent, where, facts, prepare, onClose, rules, children, privately }: ApprovalProps) {
  const a = useApproval({ title, intent, where, prepare, privately });
  const { operation, ready, problems, error, phase, off, online, expired } = a;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  return (
    <section className="review" aria-labelledby="asset-approve">
      <header className="group-header">
        <h2 id="asset-approve" tabIndex={-1} ref={heading}>{title}</h2>
        <button type="button" className="close" aria-label="Close" onClick={onClose} disabled={a.locked}><Icon name="cross" /></button>
      </header>
      <Facts items={[
        ...facts,
        ...a.facts,
        ...(operation ? [["This approval expires", <>{dateTime(operation.expiresAt)} <span className={expired ? "bad" : "muted"}>{expired ? "expired" : `${a.secondsLeft} s left`}</span></>] as const] : []),
      ]} />
      {children}
      {rules && ready?.terms && <RulesWords params={ready.terms} written={a.written} before={rules.before} nameOf={rules.nameOf} now={a.now} />}
      {off && <Notice tone="warn">These actions are not on yet: the group contracts are still being reviewed, so this app signs none of them.</Notice>}
      {a.privately && <MemberNote away={a.away} />}
      {!operation && !error && !a.away && <p className="muted" role="status">Preparing the exact request…</p>}
      {operation && !ready && !problems.length && <p className="muted" role="status">Checking the exact request…</p>}
      <AssetFailure error={error} what={operation ? "Sending" : "Preparing this request"} />
      {!operation && !!error && <button type="button" onClick={a.newRound}>Try again</button>}
      {problems.length > 0 && !off && (
        <Notice tone="error">
          <strong>Signing is blocked.</strong>
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          {a.retryable && <button type="button" onClick={a.newRound}>Try again</button>}
        </Notice>
      )}
      {operation && (
        <details className="exact" open={a.showExact}>
          <summary>Exact signed details</summary>
          {ready && <p className="muted">Read from the request itself and checked against this screen.</p>}
          <Facts items={[...a.exact.map(([label, value]) => [label, <code>{value}</code>] as const),
            ["Group contract", <code>{a.groupContract}</code>],
            ...(a.privately ? [] : [["Passkey challenge", <code>{operation.signingPayload}</code>] as const])]} />
          <VaultAddressWarning use="Add money" />
        </details>
      )}
      {a.earlier && phase.at === "review" && (
        <Notice tone="warn">
          <p>An earlier approval of this has no final result yet. Doing it again could do it twice.</p>
          <label className="check"><input type="checkbox" checked={a.acknowledged} onChange={(e) => a.setAcknowledged(e.target.checked)} />I checked, and I want to sign a new one</label>
        </Notice>
      )}
      {!online && <Notice tone="warn">You are offline. Nothing can be approved until the connection is back.</Notice>}
      {phase.at === "sent" && (
        <>
          <Result operation={phase.record} title={title} />
          <p className="muted">It is done only when it reads Confirmed. You can leave this page; it is not sent again.</p>
        </>
      )}
      {phase.at === "uncertain" && operation && (
        <Notice tone="warn">
          <p><StatusTag status="unknown" /> The server did not say whether this was sent. Do not sign again.</p>
          <button type="button" disabled={!online} onClick={() => void a.askAgain()}>Ask for the result of this same request</button>
          <SendsOnce expiresAt={operation.expiresAt} />
        </Notice>
      )}
      {!a.away && (phase.at === "review" || phase.at === "signing" || phase.at === "sending") && (
        <div className="actions">
          {expired && phase.at === "review" ? <button type="button" onClick={a.newRound}>Prepare a new request</button> : (
            <Pill kind="pri" icon="key" disabled={a.blocked} onClick={() => void a.approve()}>
              {phase.at === "signing" ? (a.privately ? "Signing…" : "Waiting for passkey…") : phase.at === "sending" ? "Sending…" : a.privately ? "Sign with private address" : "Approve with passkey"}
            </Pill>
          )}
          {a.otherPasskey && <OtherPasskey used={a.otherPasskey.used} disabled={!online} onPick={a.otherPasskey.pick} />}
        </div>
      )}
    </section>
  );
}
