/**
 * One payment, driven by what the server says may be done next: approve it, send it, cancel it, watch it, and once
 * the server says it is confirmed, its receipt.
 */
import { useEffect, useRef, useState } from "react";
import { askedFor } from "../lib/asked.ts";
import { api } from "../lib/api.ts";
import { holdCheckoutOf, knowsCheckoutOf } from "../lib/invoices.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { forgetSent, money, outcomeOf, paid, wasSent } from "../lib/payments.ts";
import { receiptProblem, receiptsOf } from "../lib/proof.ts";
import { payAgain } from "../lib/startPayment.ts";
import { Approve } from "../ui/Approve.tsx";
import { Broken, Facts, Failure, Notice, PageHeading, Pill } from "../ui/components.tsx";
import { ExampleNotice, Hash, Payee, PaymentState } from "../ui/PayParts.tsx";
import { VaultAddressWarning } from "../ui/VaultAddressWarning.tsx";
import { explorerTx } from "../lib/network.ts";
import { paymentAbout, WhoSees } from "./who-sees/WhoSees.tsx";

export function PaymentView({ id }: { id: string }) {
  const [quiet, setQuiet] = useState(false);
  const read = useResource(`payment-${id}`, (signal) => api("payment", { params: { id }, signal }), quiet ? undefined : 3000);
  const action = useAction();
  const online = useOnline();
  const payment = read.data;
  const outcome = payment ? outcomeOf(payment) : null;
  const next = payment?.next ?? [];
  const asked = askedFor(id);
  // While it is being approved the page does not re-read, so nothing changes under the person's eyes.
  // An approval given here is being checked: it is neither asked for again nor shown as not given.
  const given = wasSent(id);
  // Decided when the page is opened and when the approval hands over, not on every render: an approval under way, or one
  // whose answer was lost, must stay on screen with what it knows.
  const opened = useRef({ id, over: given });
  if (opened.current.id !== id) opened.current = { id, over: given };
  const approving = !!payment && outcome === "asking" && next.includes("SIGN") && !!asked && !opened.current.over;
  const confirmed = outcome === "confirmed";
  const proof = useResource(`proof-${id}-${confirmed}`, async (signal) => (confirmed ? receiptsOf(id, signal) : null), confirmed ? 3000 : undefined);
  const unproven = payment && confirmed ? receiptProblem(payment, asked, proof.data ?? []) : null;
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    const done = (outcome === "confirmed" && unproven === null) || outcome === "failed";
    setQuiet(done || approving);
    if (done) forgetSent(id);
  }, [outcome, unproven, approving, id]);
  const receipt = confirmed && unproven === null;
  // The cost rose above the quoted fee: the server ended this one, and only a new price can ask for more.
  const rose = payment?.state === "CANCELLED" && !!payment.reason?.startsWith("FEE_ROSE");
  const act = (what: "quote" | "submit" | "cancel") => void action.run([what, id], async (key) => {
    const route = what === "quote" ? "quotePayment" : what === "submit" ? "submitPayment" : "cancelPayment";
    await api(route, { params: { id }, body: {}, key });
    read.reload();
  });

  return (
    <div className="wallet-page narrow">
      {/* While it is being approved the review carries the heading, so that the button is within reach. */}
      {!approving && (
        <div ref={heading} tabIndex={-1}>
          <PageHeading title={receipt ? "Receipt" : "Payment"} lead={receipt ? "What the ledger shows." : "It is done only when it reads Confirmed."} />
        </div>
      )}
      <a className="link" href="#/wallet">Back to Wallet</a>
      {approving ? <Approve key={id} payment={payment} onDone={() => { opened.current.over = true; read.reload(); }} /> : <ExampleNotice />}
      {!payment && read.loading && <p className="muted" role="status">Reading this payment…</p>}
      <Failure error={read.error} what="This payment" />
      {!!read.error && <button type="button" onClick={read.reload}>Try again</button>}
      <Failure error={action.error} what="That" />
      {payment && !approving && (
        <>
          <PaymentState payment={given && outcome === "asking" ? { ...payment, state: "UNKNOWN" } : payment} unproven={unproven} />
          <p className="arrives"><span className="muted">{payment.kind === "GROUP_DEPOSIT" ? "Deposit" : "Amount"}</span> <strong><Broken text={money(paid(payment))} /></strong></p>
          <Facts items={[
            ["To", <Payee payment={payment} />],
            ["From", <code className="address">{payment.source.address}</code>],
            ...(payment.fee ? [["Network fee", money(payment.fee)] as const] : []),
            ["Network", "Stellar testnet"],
            ["Started", dateTime(payment.createdAt)],
            ...(payment.txHash ? [["Transaction", <Hash hash={payment.txHash} />] as const] : []),
            ["Reference", <code>{payment.id}</code>],
            ...(payment.reason && !rose ? [["Reason", <code>{payment.reason}</code>] as const] : []),
          ]} />
          {payment.kind === "GROUP_DEPOSIT" && <VaultAddressWarning use="Deposit" />}
          <WhoSees about={paymentAbout(payment, {
            // "Nothing is on the ledger yet" only where no approval was sent from here and the server has none.
            stage: confirmed && unproven === null ? "paid" : outcome === "failed" ? "ended" : outcome === "asking" && !given && !payment.txHash ? "before" : "unsure",
            invoice: !!asked?.invoice, link: !!payment.txHash && explorerTx(payment.txHash) !== null,
          })} />
          {rose && (
            <Notice tone="warn">
              <p><strong>The network fee rose.</strong> {payment.fee ? `The price you were given, ${money(payment.fee)}, no longer covers it.` : ""} This payment was not sent.</p>
              {/* While the old one could still be carried out, paying again is not offered. */}
              {!payment.closed ? <p>A new price can be fetched once this one is over. This page updates by itself.</p>
                : asked?.invoice
                ? knowsCheckoutOf(id)
                  ? <a className="link" href="#/checkout" onClick={() => holdCheckoutOf(id)}>Back to this invoice's checkout</a>
                  : <p>To get the new price, open the checkout link for this invoice again.</p>
                : asked?.again
                ? <Pill kind="pri" disabled={action.busy || !online} onClick={() => void action.run(["again", id], (key) => payAgain(asked, payment.fee ?? undefined, key))}>Get the new price</Pill>
                : <p>Start it again from where you began it: an invoice from its checkout link, anything else from your Wallet.</p>}
            </Notice>
          )}
          <p className="muted">Names come from this server and are not signed. The addresses, amount and token are what is signed.</p>
          {outcome === "asking" && next.includes("SIGN") && !asked && !given && (
            <Notice tone="warn">This payment was started in another tab or on another device, so what you asked for cannot be checked here. Approve it there, or cancel it and start again.</Notice>
          )}
        </>
      )}
      {payment && (
        <div className="actions">
          {outcome === "asking" && next.includes("QUOTE") && <Pill kind="pri" disabled={action.busy || !online} onClick={() => act("quote")}>Get the exact fee</Pill>}
          {next.includes("SUBMIT") && <Pill kind="pri" icon="up" disabled={action.busy || !online} onClick={() => act("submit")}>Send the approved payment</Pill>}
          {next.includes("CANCEL") && !given && <button type="button" disabled={action.busy || !online} onClick={() => act("cancel")}>Cancel this payment</button>}
        </div>
      )}
    </div>
  );
}
