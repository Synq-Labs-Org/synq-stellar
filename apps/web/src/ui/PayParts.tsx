/** What every money screen shares: the example banner, a payment's state and who is paid. */
import type { PaymentDto } from "@sync-stellar/schemas";
import { isExample } from "../lib/example.ts";
import { useNow } from "../lib/hooks.ts";
import type { Unproven } from "../lib/proof.ts";
import { money, outcomeOf, outcomeText, paid, payeeName, timeLeft } from "../lib/payments.ts";
import { Broken, Notice, StatusTag, TxLink } from "./components.tsx";
import "../styles/wallet.css";

export function ExampleNotice() {
  return isExample()
    ? <Notice tone="warn"><strong>Example data.</strong> Every amount, address and payment here is made up. Nothing is live and nothing can be sent or received.</Notice>
    : null;
}

/** How long an approval can still be used. Nothing is said to have failed because a clock ran out. */
export function TimeLeft({ until }: { until: string | null }) {
  const left = timeLeft(until, useNow());
  return (
    <span className="time-left">
      {left ? `The approval can be used for ${left} more.` : "The approval's time is up. Waiting for the ledger to show that it can no longer happen."}
    </span>
  );
}

export function PaymentState({ payment, unproven = null }: { payment: PaymentDto; unproven?: Unproven }) {
  const outcome = outcomeOf(payment);
  const { status, label, detail } = outcomeText(payment, unproven);
  return (
    <div className="pay-state" role="status">
      <StatusTag status={status} label={label} />
      <p>{detail}{(outcome === "open" || outcome === "pending") && <> <TimeLeft until={payment.expiresAt} /></>}</p>
    </div>
  );
}

export function PaymentRow({ payment, unproven = null }: { payment: PaymentDto; unproven?: Unproven }) {
  const { status, label } = outcomeText(payment, unproven);
  return (
    <li className="pay-row">
      <a href={`#/wallet/payments/${payment.id}`}>
        <span className="grow">
          <strong>{payment.kind === "GROUP_DEPOSIT" ? "Deposit" : "To"} <bdi>{payeeName(payment)}</bdi></strong>
          <StatusTag status={status} label={label} />
        </span>
        <span className="pay-amount"><Broken text={money(paid(payment))} /></span>
      </a>
    </li>
  );
}

/** The name is the directory's word and is marked so; the address under it is where the money goes. */
export function Payee({ payment }: { payment: PaymentDto }) {
  return (
    <span className="who-party">
      <bdi className="who-name">{payeeName(payment)}</bdi>
      <code className="address">{payment.payee.address}</code>
    </span>
  );
}

export function Hash({ hash }: { hash: string }) {
  // A made-up hash must not link to a real explorer.
  return isExample() ? <code className="hash">{hash}</code> : <TxLink hash={hash} />;
}
