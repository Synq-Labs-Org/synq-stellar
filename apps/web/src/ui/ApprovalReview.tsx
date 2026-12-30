/**
 * The only place a transaction is signed. It shows the prepared operation in full, refuses to sign when it does not
 * match what was asked for or has expired, and never sends a second signature on its own.
 */
import { useEffect, useRef, useState } from "react";
import type { OperationResult, PreparedOperation, SubmitSignatureRequest } from "@sync-stellar/schemas";
import { api, ApiFailure, preparingWith, type SigningPick } from "../lib/api.ts";
import { formatAtoms, usdc } from "../lib/amount.ts";
import { ApprovalRefused, checkApprovalOperation, deadlineOf, problems, type CheckedApproval, type Expected } from "../lib/approval.ts";
import { useNow } from "../lib/hooks.ts";
import { dateTime, networkName } from "../lib/network.ts";
import { track, useOperations, unresolved } from "../lib/operations.ts";
import { signDigest, type signPrepared } from "../lib/signing.ts";
import { Facts, Failure, Notice, Pill, StatusTag, TransactionLine } from "./components.tsx";
import { Icon } from "./icons.tsx";
import { OtherPasskey } from "./OtherPasskey.tsx";
import "../styles/review.css";
import { VaultAddressWarning } from "./VaultAddressWarning.tsx";

const TITLE: Record<Expected["kind"], string> = {
  MANDATE_APPROVAL: "Approve mandate", MANDATE_PROPOSE: "Propose mandate", DEPOSIT: "Deposit", REGISTER_INTENT: "Register deposit", CANCEL_INTENT: "Cancel deposit", REPAY: "Repay debt", PAUSE: "Pause the group", AGENT_REVOKE: "Revoke the agent", REDEEM_REQUEST: "Request withdrawal", REDEEM_CANCEL: "Cancel withdrawal", REDEEM_UNWIND: "Allow the cash to be freed", REDEEM_IN_KIND: "Leave in kind",
};

/** What signing does, in plain words. The exact call follows. */
const PLAIN: Partial<Record<Expected["kind"], string>> = {
  REDEEM_REQUEST: "You are asking to withdraw. Signing does not pay you: it is paid when the cash is free, and the amount is an estimate until then.",
  REDEEM_CANCEL: "This cancels the request. Nothing is paid and your share stays in the group.",
  REDEEM_UNWIND: "This lets the group bring back from lending what your withdrawal still lacks, plus a 0.1% margin. Nothing is sent now. It can be used once, until the request's deadline.",
  REDEEM_IN_KIND: "You are leaving with your share of what the group holds, without anything being sold: USDC from cash and lending, and each token as it is. Signing sends it at once and it cannot be undone. If less than any amount below would arrive, nothing happens at all.",
};

const SALE = "The group's token will be sold for USDC at the market price of the moment it is sold, as far as your withdrawal still lacks plus a 0.1% margin. A little more than that is sold to allow for a worse price, and what is left over stays in the group. If the sale fetches less than the market value, the group's money is worth that much less and every member bears it in proportion to their share, you included. The amount you are paid is not fixed until you are paid. Nothing is sent now. It can be used once, until the request's deadline.";

const remaining = (seconds: number): string =>
  seconds >= 172_800 ? `${Math.floor(seconds / 86_400)} days left` : seconds >= 7200 ? `${Math.floor(seconds / 3600)} hours left` : `${seconds} s left`;

type Phase =
  | { at: "review" }
  | { at: "signing" }
  | { at: "sending" }
  | { at: "sent"; result: OperationResult }
  | { at: "stored" }
  | { at: "uncertain" };

export function ApprovalReview({ expected, prepare, onClose, sign }: {
  expected: Expected;
  prepare: (key: string) => Promise<PreparedOperation>;
  onClose: () => void;
  sign?: (operation: PreparedOperation) => ReturnType<typeof signPrepared>;
}) {
  const [operation, setOperation] = useState<PreparedOperation | null>(null);
  const [checked, setChecked] = useState<{ ready: CheckedApproval | null; problems: string[]; retryable: boolean }>({ ready: null, problems: [], retryable: false });
  const [error, setError] = useState<unknown>(null);
  const [phase, setPhase] = useState<Phase>({ at: "review" });
  const [acknowledged, setAcknowledged] = useState(false);
  const [round, setRound] = useState(0);
  /** The passkey the member asked for in place of the one first offered. */
  const pick = useRef<SigningPick | null>(null);
  const now = useNow();
  const heading = useRef<HTMLHeadingElement>(null);
  const signature = useRef<{ body: SubmitSignatureRequest; key: string } | null>(null);
  const busy = useRef(false);
  const preparing = useRef<{ round: number; request: Promise<PreparedOperation> } | null>(null);
  const subject = "mandate" in expected ? expected.mandate.id : "intent" in expected ? expected.intent.intentId : null;
  const earlier = useOperations(expected.groupId).filter(
    (o) => o.kind === expected.kind && o.subject === subject && unresolved(o) && o.operationId !== operation?.operationId);

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    let live = true;
    setOperation(null);
    setChecked({ ready: null, problems: [], retryable: false });
    setError(null);
    setPhase({ at: "review" });
    // One prepare per round, also when React runs the effect twice.
    preparing.current = preparing.current?.round === round ? preparing.current : { round, request: preparingWith(pick.current, () => prepare(crypto.randomUUID())) };
    preparing.current.request.then(async (o) => {
      if (!live) return;
      setOperation(o);
      try {
        if (pick.current && o.credentialId !== pick.current.credentialId) throw new ApprovalRefused(["The request names another passkey than the one you chose."]);
        const ready = await checkApprovalOperation(o, expected, Date.now());
        if (live) setChecked({ ready, problems: [], retryable: false });
      } catch (failure) {
        if (!live) return;
        if (failure instanceof ApprovalRefused) setChecked({ ready: null, problems: failure.problems, retryable: failure.retryable });
        else setChecked({ ready: null, problems: ["What the server sent cannot be read, so nothing is signed."], retryable: false });
      }
    }, (e: unknown) => { if (live) setError(e); });
    return () => { live = false; };
  }, [round]);

  /** `again`: asking about a request that may already have been sent, where only a success settles anything. */
  async function send(op: PreparedOperation, again = false): Promise<void> {
    const { body, key } = signature.current!;
    setPhase({ at: "sending" });
    setError(null);
    const record = { operationId: op.operationId, groupId: op.groupId, kind: op.kind, subject, at: new Date().toISOString() };
    try {
      // A consent is kept by the server for later use, so there is no transaction to follow.
      if (op.kind === "REDEEM_UNWIND") {
        await api("consentOperation", { params: { id: op.operationId }, body, key });
        setPhase({ at: "stored" });
        return;
      }
      const result = await api("submitSignature", { params: { id: op.operationId }, body, key });
      track({ ...record, executionId: result.executionId, transaction: result.transaction });
      setPhase({ at: "sent", result });
    } catch (failure) {
      setError(failure);
      if (!again && failure instanceof ApiFailure && failure.refused) {
        setPhase({ at: "review" });
      } else {
        if (op.kind !== "REDEEM_UNWIND") track({ ...record, executionId: null, transaction: null });
        setPhase({ at: "uncertain" });
      }
    }
  }

  async function signAndSend(): Promise<void> {
    if (!operation || !checked.ready || busy.current) return;
    busy.current = true;
    try {
      // Time may have passed since the screen was drawn.
      const again = problems(operation, checked.ready.expected, Date.now());
      if (again.length) {
        setChecked({ ready: null, problems: again, retryable: false });
        return;
      }
      setError(null);
      setPhase({ at: "signing" });
      let body: SubmitSignatureRequest;
      try {
        const fresh = await checkApprovalOperation(operation, checked.ready.expected, Date.now());
        body = sign ? await sign(operation) : await signDigest(fresh.digest, fresh.rpId, fresh.credentialId);
      } catch (failure) {
        if (failure instanceof ApprovalRefused) setChecked({ ready: null, problems: failure.problems, retryable: failure.retryable });
        else setError(failure);
        setPhase({ at: "review" });
        return;
      }
      if (problems(operation, checked.ready.expected, Date.now()).length) {
        setError(new ApiFailure("OPERATION_EXPIRED", 410));
        setPhase({ at: "review" });
        return;
      }
      signature.current = { body, key: crypto.randomUUID() };
      await send(operation);
    } finally {
      busy.current = false;
    }
  }

  const timeProblems = operation && checked.ready && !(deadlineOf(operation, checked.ready.expected) > now) ? ["This request has expired."] : [];
  const found = [...new Set([...checked.problems, ...timeProblems])];
  const checking = operation !== null && !checked.ready && checked.problems.length === 0;
  const sale = expected.kind === "REDEEM_UNWIND" && expected.sale === true;
  const title = sale ? "Allow a sale for your withdrawal" : TITLE[expected.kind];
  const plain = sale ? SALE : PLAIN[expected.kind];
  const deadline = operation ? deadlineOf(operation, checked.ready?.expected ?? expected) : 0;
  const expired = operation !== null && !(deadline > now);
  const left = Math.max(0, Math.round((deadline - now) / 1000));
  const blocked = !checked.ready || found.length > 0 || (earlier.length > 0 && !acknowledged) || phase.at !== "review";
  const exactItems: readonly (readonly [string, string])[] = checked.ready?.exact ?? (operation ? [
    ["Contract", operation.invocation.contract],
    ["Function", operation.invocation.function],
    ...operation.invocation.args.map((a): [string, string] => [`${a.name} (${a.type})`, a.value]),
  ] : []);

  return (
    <section className="review" aria-labelledby="review-title">
      <header className="group-header">
        <h2 id="review-title" tabIndex={-1} ref={heading}>{title}</h2>
        <button type="button" className="close" aria-label="Close" onClick={onClose} disabled={phase.at === "signing" || phase.at === "sending"}><Icon name="cross" /></button>
      </header>
      {plain && <p className="pad">{plain}</p>}
      {!operation && !error && <p className="pad muted" role="status">Preparing the exact request…</p>}
      {checking && <p className="pad muted" role="status">Checking the exact request…</p>}
      <Failure error={error} what={operation ? "Signing" : "Preparing this request"} />
      {!operation && !!error && <button type="button" onClick={() => setRound((n) => n + 1)}>Try again</button>}
      {operation && (
        <>
          {"intent" in expected && (
            <Facts items={[["Amount (atoms, 7 decimals)", <code>{expected.intent.expectedAtoms}</code>],
              ["Minimum shares (atoms)", <code>{expected.intent.minSharesAtoms}</code>]]} />
          )}
          {"mandate" in expected && (
            <Facts items={[
              ["Policy", `Mandate version ${expected.mandate.version}, objective ${expected.mandate.terms.objective}`],
              ["Mandate hash", <code>{expected.mandate.id}</code>],
            ]} />
          )}
          {expected.kind === "REDEEM_IN_KIND" && (
            <>
              <Facts items={[
                ["USDC", `At least ${usdc(expected.minBaseAtoms).replace(" USDC", "")} USDC`],
                ...expected.receipts.map((r) => [r.symbol, `At least ${formatAtoms(r.minAtoms, r.decimals)} ${r.symbol}`] as const),
              ]} />
              {expected.forfeit.map((f) => (
                <Notice tone="warn" key={f.receipt}>
                  <strong>You give up your share of {f.symbol}</strong>
                  {f.amountAtoms !== null && `, about ${formatAtoms(f.amountAtoms, f.decimals)} ${f.symbol}`}. It stays with the remaining members and you cannot get it back.
                </Notice>
              ))}
            </>
          )}
          {expected.kind === "REDEEM_REQUEST" && (
            <Facts items={[["Lowest amount you accept", usdc(expected.minOutAtoms)]]} />
          )}
          <Facts items={[
            ["Network", <>{networkName(operation.networkId)} <code>{operation.networkId}</code></>],
            ["Expires", <>{dateTime(deadline)} <span className={expired ? "bad" : "muted"}>{expired ? "expired" : remaining(left)}</span></>],
            ["Operation", <code>{operation.operationId}</code>],
          ]} />
          <h3 className="sub">Server summary of amounts and policy</h3>
          <pre className="summary">{operation.summary}</pre>
          {/* Open from the start when the signature covers more than the one call, or when signing is blocked. */}
          <details className="exact" open={operation.invocation.subInvocations.length > 0 || found.length > 0}>
            <summary>See the exact call and payload</summary>
            <h3 className="sub">Call you are signing</h3>
            <Facts items={exactItems.map(([label, value], i): [string, React.ReactNode] => [i === 0 && checked.ready ? label : i === 0 ? "Recipient contract" : label, <code>{value}</code>])} />
            {!checked.ready && operation.invocation.subInvocations.map((call, i) => (
              <div key={i}>
                <h3 className="sub">Also authorised</h3>
                <Facts items={[
                  ["Contract", <code>{call.contract}</code>],
                  ["Function", <code>{call.function}</code>],
                  ...call.args.map((a): [string, React.ReactNode] => [`${a.name} (${a.type})`, <code>{a.value}</code>]),
                ]} />
              </div>
            ))}
            <VaultAddressWarning use="Deposit" />
            <h3 className="sub">Payload</h3>
            <pre className="summary">{operation.signingPayload}</pre>
          </details>

          {found.length > 0 && (
            <Notice tone="error">
              <strong>Signing is blocked.</strong>
              <ul>{found.map((p) => <li key={p}>{p}</li>)}</ul>
              {checked.retryable && <button type="button" onClick={() => setRound((n) => n + 1)}>Try again</button>}
            </Notice>
          )}
          {earlier.length > 0 && phase.at === "review" && (
            <Notice tone="warn">
              <p>An earlier signature for this has no final result yet. Check Activity before signing again.</p>
              <label className="check">
                <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
                I checked, and I want to sign a new request
              </label>
            </Notice>
          )}

          {phase.at === "sent" && (
            <>
              <TransactionLine transaction={phase.result.transaction} title={TITLE[expected.kind]} />
              <p className="pad muted">Follow it in Activity. It is done only when it reads Confirmed.</p>
            </>
          )}
          {phase.at === "stored" && (
            <Notice>Your permission is saved. Nothing has moved yet: it is used only to bring back what this withdrawal lacks, until the deadline.</Notice>
          )}
          {phase.at === "uncertain" && (
            <Notice tone="warn">
              <p><StatusTag status="unknown" /> The server did not say whether this was sent. Do not sign again.</p>
              <button type="button" onClick={() => void send(operation, true)}>Ask for the result of this same request</button>
            </Notice>
          )}

          {(phase.at === "review" || phase.at === "signing" || phase.at === "sending") && (
            <div className="actions">
              {expired ? (
                <button type="button" onClick={() => setRound((n) => n + 1)}>Prepare a new request</button>
              ) : (
                <Pill kind="pri" icon="key" disabled={blocked} onClick={() => void signAndSend()}>
                  {phase.at === "signing" ? "Waiting for passkey…" : phase.at === "sending" ? "Sending…" : "Sign with passkey"}
                </Pill>
              )}
              {phase.at === "review" && operation.credentialId && (
                <OtherPasskey used={operation.credentialId} disabled={false} onPick={(credentialId) => {
                  pick.current = { credentialId, replaces: operation.operationId };
                  setRound((n) => n + 1);
                }} />
              )}
              {/* The way out sits beside the button; it closes the same way the cross above does. */}
              <button type="button" onClick={onClose} disabled={phase.at === "signing" || phase.at === "sending"}>Not now</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
