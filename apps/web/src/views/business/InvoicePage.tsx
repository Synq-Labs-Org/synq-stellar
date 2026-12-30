/**
 * One invoice for the business: its signed details (checked here), its state, its checkout links, its void button,
 * the payments that paid it and every payment that did not with what the business can do about it.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { InvoiceDto, InvoicePaymentDto, PaymentException } from "@sync-stellar/invoices/wire";
import { invoiceApi, amountText, assetName, checkoutUrl, exceptionAdvice, EXCEPTION_LABEL, invoiceVerdict, verifyInvoice, type DescriptorCheck, type Resolution } from "../../lib/invoices.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { dateTime, networkName } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { lineProblem } from "../../lib/plain.ts";
import { Confirm } from "../../ui/Confirm.tsx";
import { Failure, Facts, Field, Notice, PageHeading, Section, StatusTag, TxLink } from "../../ui/components.tsx";
import { BusinessName, FullAddress, PlainText, recipientKind } from "./parts.tsx";
import { IssueInvoice } from "./IssueInvoice.tsx";
import "../../styles/business.css";

const REFUND_TX = /^[0-9a-f]{64}$/;

function LinkCopy({ url }: { url: string }) {
  const [said, setSaid] = useState("");
  const copy = () => {
    if (!navigator.clipboard?.writeText) return setSaid("Copying is not available here. Select the link instead.");
    void navigator.clipboard.writeText(url).then(() => setSaid("Copied."), () => setSaid("Copying is not available here. Select the link instead."));
  };
  return (
    <div className="link-box">
      <code className="link-url">{url}</code>
      <button type="button" onClick={copy}>Copy link</button>
      <p role="status" className="done">{said}</p>
    </div>
  );
}

function PaymentFacts({ payment }: { payment: InvoicePaymentDto }) {
  return (
    <Facts items={[
      ["Amount", amountText(payment.assetId, payment.amountAtoms)],
      ["From", <FullAddress address={payment.fromAddress} />],
      // For money from another chain, a refund goes to the address its payer named and not to the sender.
      ...(payment.refundTo !== payment.fromAddress ? [["Send a refund to", <FullAddress address={payment.refundTo} />] as const] : []),
      ["To", <FullAddress address={payment.toAddress} />],
      ["Ledger", String(payment.ledger)],
      ["Paid at", dateTime(payment.paidAt)],
      ["Transaction", payment.txHash ? <TxLink hash={payment.txHash} /> : "No transaction hash"],
      ...(payment.note ? [["Note", <PlainText text={payment.note} />] as const] : []),
      ...(payment.refundTxHash ? [["Refund transaction", <TxLink hash={payment.refundTxHash} label="Refund" />] as const] : []),
    ]} />
  );
}

const RESOLUTION_LABEL: Record<NonNullable<InvoicePaymentDto["resolution"]>, string> = { ACCEPTED: "Accepted as paying", REFUNDED: "Refund recorded", KEPT: "Kept as recorded" };
const ACTION_LABEL: Record<Resolution, string> = { ACCEPT: "Accept the payment", REFUND: "Record a refund", KEEP: "Keep it as recorded" };

function ResolveBox({ invoiceId, payment, actions, onDone }: {
  invoiceId: string;
  payment: InvoicePaymentDto;
  actions: readonly Resolution[];
  onDone: (invoice: InvoiceDto) => void;
}) {
  const [chosen, setChosen] = useState<Resolution | null>(null);
  const [note, setNote] = useState("");
  const [refundTx, setRefundTx] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const online = useOnline();
  if (chosen === null) {
    return (
      <div className="actions">
        {actions.map((a) => <button key={a} type="button" onClick={() => { setChosen(a); setProblem(null); }}>{ACTION_LABEL[a]}</button>)}
      </div>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setProblem(null);
    const cleanNote = note.trim() || null;
    if (cleanNote !== null) {
      if (cleanNote.length > 280) return setProblem("The note can be up to 280 characters.");
      const bad = lineProblem(cleanNote);
      if (bad) return setProblem(bad);
    }
    if (chosen === "REFUND") {
      if (!REFUND_TX.test(refundTx.trim())) return setProblem("Enter the 64-character lowercase hex transaction hash of the refund. A refund is recorded only when it is on the ledger.");
    }
    const body = chosen === "REFUND"
      ? { action: "REFUND" as const, refundTxHash: refundTx.trim(), ...(cleanNote ? { note: cleanNote } : {}) }
      : { action: chosen, ...(cleanNote ? { note: cleanNote } : {}) };
    void action.run(["resolve", payment.id, body], async () => {
      const updated = await invoiceApi("resolveInvoicePayment", { params: { id: invoiceId, paymentId: payment.id }, body });
      onDone(updated);
    });
  };
  return (
    <form className="resolve-form" onSubmit={submit} noValidate aria-label={`${ACTION_LABEL[chosen]} for ${amountText(payment.assetId, payment.amountAtoms)}`}>
      <h3>{ACTION_LABEL[chosen]}</h3>
      {chosen === "ACCEPT" && <p className="muted">Accepting counts this exact payment as paying the invoice only if it matches the signed address, asset and amount. The server checks that again.</p>}
      {chosen === "REFUND" && <p className="muted">A refund is recorded only once it is proven on the ledger. This does not send anything.</p>}
      {chosen === "KEEP" && <p className="muted">Keeping records that you saw this payment. It changes nothing about whether the invoice is paid.</p>}
      {chosen === "REFUND" && (
        <Field label="Refund transaction hash" hint="64 lowercase hex characters of the transaction that sent the money back.">{(id) => (
          <input id={id} value={refundTx} autoComplete="off" spellCheck={false} onChange={(e) => setRefundTx(e.target.value)} />
        )}</Field>
      )}
      <Field label="Note" hint="Optional, up to 280 characters. Plain text.">{(id) => (
        <input id={id} value={note} maxLength={280} dir="auto" autoComplete="off" onChange={(e) => setNote(e.target.value)} />
      )}</Field>
      {problem && <p className="bad" role="alert">{problem}</p>}
      <Failure error={action.error} what="That decision" />
      <div className="actions">
        <button type="submit" className="primary" disabled={action.busy || !online}>{action.busy ? "Saving…" : ACTION_LABEL[chosen]}</button>
        <button type="button" disabled={action.busy} onClick={() => { setChosen(null); setProblem(null); }}>Not now</button>
      </div>
    </form>
  );
}

function AdviceBlock({ exception }: { exception: PaymentException }) {
  const advice = exceptionAdvice(exception);
  return (
    <Notice tone="warn">
      <p><strong>{EXCEPTION_LABEL[exception]}:</strong> {advice.what}</p>
      <p>{advice.todo}</p>
    </Notice>
  );
}

export function InvoiceView({ id }: { id: string }) {
  const read = useResource(`invoice-${id}`, (signal) => invoiceApi("invoice", { params: { id }, signal }), 5000);
  const action = useAction();
  const online = useOnline();
  const [check, setCheck] = useState<DescriptorCheck | null>(null);
  const [shown, setShown] = useState<{ linkId: string; token: string } | null>(null);
  const [linkError, setLinkError] = useState<unknown>(null);
  const invoice = read.data;
  const businessId = invoice?.businessId ?? null;
  const business = useResource(`invoice-business-${businessId ?? "none"}`, (signal) =>
    (businessId ? invoiceApi("business", { params: { id: businessId }, signal }) : Promise.resolve(null)), 15000);

  useEffect(() => {
    if (!invoice) { setCheck(null); return; }
    let live = true;
    void verifyInvoice(invoice).then(
      (result) => { if (live) setCheck(result); },
      () => { if (live) setCheck({ problems: ["This invoice cannot be read, so nothing about it can be checked."], digest: null }); },
    );
    return () => { live = false; };
  }, [invoice]);

  const verdict = useMemo(() => (invoice && check ? invoiceVerdict(invoice, check) : null), [invoice, check]);
  const tampered = !!check && check.problems.length > 0;
  const roles = business.data?.roles ?? [];
  const canBill = !tampered && roles.includes("BILLING");
  const canResolve = !tampered && roles.includes("WALLET");
  const setInvoice = (updated: InvoiceDto) => read.set(updated);

  if (!invoice) {
    return (
      <div className="business-page">
        <a className="link back" href="#/business">Back to businesses</a>
        <PageHeading title="Invoice" lead="An invoice from a business on Stellar testnet." />
        <Failure error={read.error} what="This invoice" />
        {read.error ? <button type="button" onClick={read.reload}>Try again</button> : <p className="muted" role="status">Reading this invoice…</p>}
      </div>
    );
  }
  const d = invoice.descriptor;
  const refresh = () => void action.run(["refresh", invoice.id], async () => {
    const updated = await invoiceApi("refreshInvoice", { params: { id: invoice.id }, body: {} });
    setInvoice(updated);
  });
  const voidInvoice = () => void action.run(["void", invoice.id], async () => {
    const updated = await invoiceApi("voidInvoice", { params: { id: invoice.id }, body: {} });
    setInvoice(updated);
  });
  const createLink = () => {
    setLinkError(null);
    void action.run(["link", invoice.id], async (key) => {
      try {
        const link = await invoiceApi("createInvoiceLink", { params: { id: invoice.id }, body: {}, key });
        setShown({ linkId: link.linkId, token: link.token });
        read.reload();
      } catch (failure) {
        setLinkError(failure);
      }
    });
  };
  const releaseHold = () => void action.run(["release", invoice.id], async () => {
    setInvoice(await invoiceApi("releaseInvoiceHold", { params: { id: invoice.id }, body: {} }));
  });
  const revokeLink = (linkId: string) => void action.run(["revoke", invoice.id, linkId], async () => {
    await invoiceApi("revokeInvoiceLink", { params: { id: invoice.id, linkId }, body: {} });
    if (shown?.linkId === linkId) setShown(null);
    read.reload();
  });

  const settlements = invoice.payments.filter((p) => verdict?.settled?.id === p.id);
  const exceptions = invoice.payments.filter((p) => p.exception !== null && verdict?.settled?.id !== p.id);
  const others = invoice.payments.filter((p) => p.exception === null && !p.settles);
  const activeLinks = invoice.links.filter((l) => !l.revoked);
  const revokedLinks = invoice.links.filter((l) => l.revoked);
  const canVoid = canBill && ["DRAFT", "ISSUED", "PAYMENT_PENDING"].includes(invoice.status);
  const canLink = canBill && (invoice.status === "ISSUED" || invoice.status === "PAYMENT_PENDING");

  return (
    <div className="business-page">
      <a className="link back" href={`#/business/${invoice.businessId}`}>Back to the business</a>
      <PageHeading
        title={<span className="business-name">Invoice #{invoice.number} {verdict && <StatusTag status={verdict.status} label={verdict.label} />}</span>}
        lead={verdict ? verdict.detail : "Checking the signed details of this invoice…"}
        actions={<div className="actions"><button type="button" disabled={action.busy || !online} onClick={refresh}>{action.busy ? "Checking…" : "Check for payments"}</button></div>} />
      <Failure error={action.error} what="That" />
      {tampered && (
        <Notice tone="error">
          <strong>These invoice details do not match what was signed.</strong> Do not issue, pay, void or resolve anything here until the business checks it.
          <ul>{check!.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      <Section title="Invoice">
        <Facts items={[
          ["Business", <>{business.data ? <BusinessName name={business.data.name} /> : <span className="muted">Reading the business…</span>}</>],
          ["Title", <PlainText text={invoice.title} />],
          ...(invoice.details ? [["Description", <PlainText text={invoice.details} block />] as const] : []),
          ["Amount", <strong>{amountText(invoice.assetId, invoice.amountAtoms)}</strong>],
          ["Asset", assetName(invoice.assetId)],
          ["Revision", String(invoice.revision)],
          ["Created", dateTime(invoice.createdAt)],
          ["Issued", invoice.issuedAt ? dateTime(invoice.issuedAt) : "Not issued yet"],
          ["Expires", invoice.expiresAt ? dateTime(invoice.expiresAt) : "Not set until issued"],
          ...(d ? [
            ["Paid to", <><FullAddress address={d.recipient.address} /> <span className="muted">{recipientKind(d.recipient.kind)} · binding version {d.recipient.bindingVersion}</span></>] as const,
            ["Network", networkName(d.networkId)] as const,
            ["Reference", <code>{invoice.reference}</code>] as const,
            ["Signed digest", <code>{check?.digest ?? "—"}</code>] as const,
          ] : []),
        ]} />
      </Section>

      {invoice.status === "DRAFT" && business.data && canBill && (
        <Section title="Issue this draft">
          <IssueInvoice invoice={invoice} business={business.data} onIssued={setInvoice} />
        </Section>
      )}

      <Section title="Payments that paid it">
        {verdict && !verdict.settled && <p className="muted">No verified payment of the exact signed amount, asset and address is recorded yet.</p>}
        {settlements.map((p) => (
          <article className="invoice-payment" key={p.id} aria-label={`Settling payment of ${amountText(p.assetId, p.amountAtoms)}`}>
            <div className="payment-head">
              <StatusTag status="confirmed" label="Paid" />
              <strong>{amountText(p.assetId, p.amountAtoms)}</strong>
              {p.resolution && <span className="tag">{RESOLUTION_LABEL[p.resolution]}</span>}
              <a className="link" href={`#/invoices/${invoice.id}/receipts/${p.id}`}>Open receipt</a>
            </div>
            <PaymentFacts payment={p} />
          </article>
        ))}
      </Section>

      <Section title="Payments that need a look" actions={<button type="button" disabled={read.loading} onClick={read.reload}>Refresh</button>}>
        {invoice.openExceptions > 0 && (
          <Notice tone="warn"><strong>{invoice.openExceptions} {invoice.openExceptions === 1 ? "payment did" : "payments did"} not pay this invoice and {invoice.openExceptions === 1 ? "needs" : "need"} a decision.</strong> None of them counts as paying it unless it is accepted as exact.</Notice>
        )}
        {exceptions.length === 0 && <p className="muted">No payment has gone wrong on this invoice.</p>}
        {exceptions.map((p) => (
          <article className="invoice-payment" key={p.id} aria-label={`${EXCEPTION_LABEL[p.exception!]} payment of ${amountText(p.assetId, p.amountAtoms)}`}>
            <div className="payment-head">
              <span className="tag warn">{EXCEPTION_LABEL[p.exception!]}</span>
              <strong>{amountText(p.assetId, p.amountAtoms)}</strong>
              {p.resolution ? <StatusTag status="submitted" label={RESOLUTION_LABEL[p.resolution]} /> : <StatusTag status="unknown" label="Needs a decision" />}
              {verdict?.settled?.id === p.id && <a className="link" href={`#/invoices/${invoice.id}/receipts/${p.id}`}>Open receipt</a>}
            </div>
            <PaymentFacts payment={p} />
            <AdviceBlock exception={p.exception!} />
            {!tampered && p.resolution === null && canResolve && (
              <ResolveBox invoiceId={invoice.id} payment={p} actions={exceptionAdvice(p.exception!).actions} onDone={setInvoice} />
            )}
            {!tampered && p.resolution === null && !canResolve && <p className="muted">A wallet controller can decide what to do with this payment.</p>}
          </article>
        ))}
        {others.length > 0 && (
          <>
            <h3 className="sub">Other payments recorded</h3>
            {others.map((p) => (
              <article className="invoice-payment" key={p.id}>
                <div className="payment-head"><StatusTag status="unknown" label="Did not pay" /></div>
                <PaymentFacts payment={p} />
              </article>
            ))}
          </>
        )}
      </Section>

      <Section title="Checkout links" actions={canLink && <button type="button" disabled={action.busy || !online} onClick={createLink}>{action.busy ? "Working…" : "Create checkout link"}</button>}>
        <p className="muted">A checkout link lets anyone pay this invoice once. The link is shown once when made; only a hash of it is kept. Revoking a link stops it from being paid; voiding the invoice stops all of them. Neither cancels money already sent.</p>
        <Failure error={linkError} what="Making the checkout link" />
        {shown && (
          <Notice tone="warn">
            <p><strong>Copy this link now. It is shown only once.</strong> Anyone who has it can open this invoice's checkout; it carries no password beyond the random link itself.</p>
            <LinkCopy url={checkoutUrl(shown.token)} />
            <div className="actions"><button type="button" onClick={() => setShown(null)}>Hide it</button></div>
          </Notice>
        )}
        {activeLinks.length === 0 && !shown && <p className="muted">No active checkout link.</p>}
        {activeLinks.map((l) => (
          <div className="business-row" key={l.id}>
            <span className="grow">
              <strong>Checkout link</strong>
              <span className="business-meta">Made {dateTime(l.createdAt)}</span>
            </span>
            <span className="tag">Active</span>
            {canBill && (
              <Confirm label="Revoke link" name={`Revoke the checkout link made ${dateTime(l.createdAt)}`} yes="Revoke it"
                question="Revoke this checkout link? Any page already open with it cannot start a payment after this." disabled={action.busy || !online} onYes={() => revokeLink(l.id)} />
            )}
          </div>
        ))}
        {revokedLinks.map((l) => (
          <div className="business-row" key={l.id}>
            <span className="grow">
              <strong>Checkout link</strong>
              <span className="business-meta">Made {dateTime(l.createdAt)}</span>
            </span>
            <StatusTag status="failed" label="Revoked" />
          </div>
        ))}
      </Section>

      {canBill && invoice.status === "PAYMENT_PENDING" && (
        <Section title="Held by a payment">
          <p className="muted">Somebody has started paying this invoice, which holds it for a couple of minutes so that nobody else pays it too. A hold that nothing was asked to be signed for can be given back now. One that may already have been signed stays until the ledger shows what became of it.</p>
          <Confirm label="Release the hold" name={`Release the hold on invoice #${invoice.number}`} yes="Release it"
            question="Release the hold? A payment that was only started and never signed is cancelled." disabled={action.busy || !online} onYes={releaseHold} />
        </Section>
      )}

      {invoice.notice && <Notice tone="warn">{invoice.notice}</Notice>}
      {canVoid && (
        <Section title="Void this invoice">
          {invoice.bridgeLateUntil && <Notice tone="warn">Somebody may be paying this from another chain. Money already on its way can still reach your account until {dateTime(invoice.bridgeLateUntil)}, even if you void it. It would not mark the invoice paid; you would have to return it.</Notice>}
          <p className="muted">Voiding stops checkout links from starting payments. It does not cancel money already sent to the receiving address.</p>
          <Confirm label="Void invoice" name={`Void invoice #${invoice.number}`} yes="Void it"
            question={invoice.bridgeLateUntil ? "Void this invoice? Money already on its way from another chain may still arrive, and you would have to return it." : "Void this invoice? Checkout links stop working. Money already sent is not cancelled."} disabled={action.busy || !online} onYes={voidInvoice} />
        </Section>
      )}
    </div>
  );
}
