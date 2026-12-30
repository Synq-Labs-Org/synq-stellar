/** Asking for money back, and following it until it is paid. */
import { useState, type ReactNode } from "react";
import type { Redemption, VaultView } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { parseDecimal, usdc, USDC_DECIMALS } from "../lib/amount.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { useOperations, type TrackedOperation } from "../lib/operations.ts";
import { requestIdOf, sharesFor, usePayerStopped, withdrawalView } from "../lib/withdrawals.ts";
import type { Expected } from "../lib/approval.ts";
import { ApprovalReview } from "../ui/ApprovalReview.tsx";
import { Columns, Failure, Field, Pill, Section, StatusTag, TxLink } from "../ui/components.tsx";

type Review =
  | { kind: "request"; shares: string; minOutAtoms: string; deadlineSeconds: number }
  | { kind: "allow"; requestId: string; from: string | null; sale: boolean }
  | { kind: "cancel"; requestId: string };

export function WithdrawalRow({ redemption: r, now, stopped = false, onAllow, onCancel }: { redemption: Redemption; now: number; stopped?: boolean; onAllow: () => void; onCancel: () => void }) {
  const view = withdrawalView(r, now, stopped);
  const title = `Withdrawal ${r.requestId}`;
  // The estimate's caveat follows the figure in smaller type; the words are the same.
  const [figure, ...caveat] = view.amount.split(", ");
  return (
    <article className="withdrawal" aria-label={title}>
      <div className="withdrawal-head">
        <p className="withdrawal-amount"><strong>{figure}</strong>{caveat.length > 0 && <span className="muted">, {caveat.join(", ")}</span>}</p>
        <StatusTag status={view.status} label={view.label} />
      </div>
      <p>{view.why} <span className="muted">{view.next}</span></p>
      <p className="muted">{r.state === "OPEN" ? `Deadline ${dateTime(r.deadline)}` : `Updated ${dateTime(r.updatedAt)}`}</p>
      {r.txHash && <TxLink hash={r.txHash} />}
      {(view.canAllow || view.canCancel) && (
        <div className="actions">
          {view.canAllow && <Pill kind="pri" icon="key" onClick={onAllow}>Allow with passkey</Pill>}
          {view.canCancel && <button type="button" onClick={onCancel}>Cancel request</button>}
        </div>
      )}
    </article>
  );
}

/** A request signed in this tab that the vault does not show yet. */
function Sent({ operation, listed, stopped }: { operation: TrackedOperation; listed: ReadonlySet<string>; stopped: boolean }) {
  const execution = useResource(`execution:${operation.executionId}`, (signal) => operation.executionId
    ? api("execution", { params: { id: operation.executionId }, signal }) : Promise.resolve(null), 5000);
  const transaction = execution.data?.transaction ?? operation.transaction;
  const finality = transaction?.finality;
  // Once the vault's list holds this request, its row there is the one to read.
  const requestId = requestIdOf(execution.data?.effect);
  if (finality === "CONFIRMED" && requestId !== null && listed.has(requestId)) return null;
  const [status, label, text] = finality === "FAILED" ? ["failed", "Failed", "The request did not go through. Nothing changed and nothing was paid."] as const
    // The list is filled by the service that pays, so without it a new request does not show up.
    : finality === "CONFIRMED" ? ["submitted", "Requested", stopped ? "On the ledger. It cannot be listed here while the service that pays is not running. Your money is not lost."
      : "On the ledger. It appears here within a few seconds."] as const
    : finality === "PENDING" ? ["submitted", "Requested", "Sent. Waiting for the network to confirm it."] as const
    : ["unknown", "Unknown", "No answer yet about this request. Do not ask again for the same money."] as const;
  return (
    <div className="row">
      <StatusTag status={status} label={label} />
      <span className="grow">{text}</span>
      {transaction?.txHash && <TxLink hash={transaction.txHash} />}
    </div>
  );
}

function RequestForm({ vault, loading, onReview }: { vault: VaultView | null; loading: boolean; onReview: (review: Extract<Review, { kind: "request" }>) => void }) {
  const [amount, setAmount] = useState("");
  const [minimum, setMinimum] = useState("");
  const [days, setDays] = useState("7");
  const c = vault?.quality === "OK" ? vault.confirmed : null;
  const free = c ? BigInt(c.myShares) - BigInt(c.myLockedShares) : 0n;
  const nav = c?.navAtoms ? BigInt(c.navAtoms) : 0n;
  const total = c ? BigInt(c.totalShares) : 0n;
  if (!vault && loading) return <p className="pad muted">Reading the value of your share.</p>;
  // No share is said first: an emptied vault is worth nothing, and that is a reading, not a failure to read.
  if (c && free <= 0n) return <p className="pad muted">You have no share free to withdraw.</p>;
  if (!c || nav <= 0n) {
    return <p className="pad muted">The value of your share cannot be read right now, so a withdrawal cannot be prepared.</p>;
  }
  const available = (free * nav) / total;
  const wanted = parseDecimal(amount, USDC_DECIMALS);
  const chosen = wanted === null ? null : sharesFor(wanted, free, nav, total);
  const typed = minimum.trim() ? parseDecimal(minimum, USDC_DECIMALS) : null;
  const floor = chosen ? (minimum.trim() ? typed : (chosen.estimate * 99n) / 100n) : null;
  const seconds = Math.round(Number(days) * 86400);
  const valid = chosen !== null && floor !== null && seconds >= 60 && seconds <= 30 * 86400;
  return (
    <form className="withdraw-form" onSubmit={(e) => {
      e.preventDefault();
      if (valid) onReview({ kind: "request", shares: chosen.shares.toString(), minOutAtoms: floor.toString(), deadlineSeconds: seconds });
    }}>
      <p className="muted">You can withdraw about {usdc(available)}. Amounts are estimates until paid.</p>
      <div className="inline">
        <Field label="Amount (USDC)">{(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="No less than (USDC)">{(id) => <input id={id} inputMode="decimal" value={minimum} placeholder="99% of it" onChange={(e) => setMinimum(e.target.value)} />}</Field>
        <Field label="Open for (days)">{(id) => <input id={id} type="number" min="1" max="30" value={days} onChange={(e) => setDays(e.target.value)} />}</Field>
      </div>
      {chosen && floor !== null && <p role="status">About {usdc(chosen.estimate)}, and never less than {usdc(floor)}.</p>}
      <div className="withdraw-acts">
        <button type="submit" className="primary" disabled={!valid}>Review request</button>
        <button type="button" className="link" onClick={() => setAmount(usdc(available).replace(" USDC", ""))}>Everything available</button>
      </div>
      <p className="muted">A request is not a payout. It can wait until the cash is free.</p>
    </form>
  );
}

/** `before` and `side` are what the Money page sets around the withdrawals. A review takes the whole page. */
export function Withdrawals({ groupId, vault, loading, revision, onChanged, before, side }: {
  groupId: string; vault: VaultView | null; loading: boolean; revision: string; onChanged: () => void; before?: ReactNode; side?: ReactNode;
}) {
  const list = useResource(`redemptions:${groupId}`, (signal) => api("redemptions", { params: { id: groupId }, signal }), 10_000, revision);
  const sent = useOperations(groupId).filter((o) => o.kind === "REDEEM_REQUEST");
  const [review, setReview] = useState<Review | null>(null);
  const now = useNow(30_000);
  const stopped = usePayerStopped("withdrawals");
  const close = () => { setReview(null); list.reload(); onChanged(); };

  if (review?.kind === "request") {
    const { shares, minOutAtoms, deadlineSeconds } = review;
    return (
      <ApprovalReview expected={{ kind: "REDEEM_REQUEST", groupId, shares, minOutAtoms, deadlineSeconds }} onClose={close}
        prepare={(key) => api("redeem", { params: { id: groupId }, key, body: { shares, minOutAtoms, deadlineSeconds } })} />
    );
  }
  if (review) {
    const route = review.kind === "allow" ? "redemptionUnwind" : "redemptionCancel";
    const expected: Expected = review.kind === "allow"
      ? { kind: "REDEEM_UNWIND", groupId, requestId: review.requestId, from: review.from, sale: review.sale }
      : { kind: "REDEEM_CANCEL", groupId, requestId: review.requestId };
    return (
      <ApprovalReview expected={expected} onClose={close}
        prepare={(key) => api(route, { params: { id: groupId, requestId: review.requestId }, body: {}, key })} />
    );
  }

  const all = list.data?.redemptions ?? [];
  const mine = all.filter((r) => r.mine).reverse();
  const others = all.filter((r) => !r.mine && r.state === "OPEN").length;
  return (
    <Columns
      main={<>
        {before}
        <Section title="Your withdrawals" actions={<button type="button" onClick={list.reload}>Reload</button>}>
          <Failure error={list.error} what="Withdrawals" />
          {list.loading && !list.data && <p className="pad muted" role="status">Reading your withdrawals…</p>}
          {sent.map((o) => <Sent key={o.operationId} operation={o} stopped={stopped} listed={new Set(mine.map((r) => r.requestId))} />)}
          {list.data && mine.length === 0 && sent.length === 0 && <p className="pad muted">No withdrawals yet.</p>}
          {mine.map((r) => (
            <WithdrawalRow key={r.requestId} redemption={r} now={now} stopped={stopped}
              onAllow={() => setReview({ kind: "allow", requestId: r.requestId, from: r.unwindFrom, sale: r.reason === "SALE_SIGNATURE_NEEDED" })} onCancel={() => setReview({ kind: "cancel", requestId: r.requestId })} />
          ))}
          {others > 0 && <p className="pad muted">{others === 1 ? "1 other withdrawal is" : `${others} other withdrawals are`} waiting in this group.</p>}
        </Section>
      </>}
      side={<>
        <div id="withdraw">
          <Section title="Withdraw">
            <RequestForm vault={vault} loading={loading} onReview={setReview} />
          </Section>
        </div>
        {side}
      </>} />
  );
}
