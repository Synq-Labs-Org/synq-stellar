/** A business's payment receipt for the one verified payment that paid an invoice. Not a tax invoice. */
import { useEffect, useState } from "react";
import { invoiceApi, amountText, assetName, verifyInvoice, verifyPayment, type DescriptorCheck } from "../../lib/invoices.ts";
import { useResource } from "../../lib/hooks.ts";
import { dateTime, networkName } from "../../lib/network.ts";
import { Failure, Facts, Notice, PageHeading, Section, StatusTag, TxLink } from "../../ui/components.tsx";
import { PUBLIC_LEDGER } from "../../ui/RequestCards.tsx";
import { BusinessName, FullAddress, PlainText } from "./parts.tsx";
import "../../styles/business.css";

export function InvoiceReceipt({ invoiceId, paymentId }: { invoiceId: string; paymentId: string }) {
  const read = useResource(`invoice-${invoiceId}`, (signal) => invoiceApi("invoice", { params: { id: invoiceId }, signal }));
  const [check, setCheck] = useState<DescriptorCheck | null>(null);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!read.data) return;
    let live = true;
    void verifyInvoice(read.data).then((result) => { if (live) setCheck(result); }, () => { if (live) setCheck({ problems: ["This invoice cannot be checked."], digest: null }); });
    return () => { live = false; };
  }, [read.data]);

  const invoice = read.data;
  if (!invoice) {
    return (
      <div className="business-page">
        <a className="link back" href={`#/invoices/${invoiceId}`}>Back to the invoice</a>
        <PageHeading title="Payment receipt" lead="What the ledger shows for a payment of this invoice." />
        <Failure error={read.error} what="This receipt" />
        {read.error ? <button type="button" onClick={read.reload}>Try again</button> : <p className="muted" role="status">Reading the receipt…</p>}
      </div>
    );
  }
  const d = invoice.descriptor;
  const payment = invoice.payments.find((p) => p.id === paymentId) ?? null;
  const problems = payment ? [...(check?.problems ?? []), ...verifyPayment(payment, invoice)] : ["That payment is not recorded on this invoice."];
  const valid = check !== null && check.problems.length === 0 && payment !== null && problems.length === 0 && invoice.status === "PAID";
  const lines = payment && d ? [
    ["Receipt for invoice", `#${invoice.number} ${invoice.title}`],
    ["Business", `${d.businessName} (not verified)`],
    ["Amount paid", amountText(payment.assetId, payment.amountAtoms)],
    ["Asset", assetName(payment.assetId)],
    ["From address", payment.fromAddress],
    ["To address", payment.toAddress],
    ["Network", networkName(d.networkId)],
    ["Ledger", String(payment.ledger)],
    ["Paid at", payment.paidAt],
    ["Transaction", payment.txHash ?? ""],
    ["Reference", invoice.reference ?? ""],
    ["Note", "Payment receipt, not a tax invoice."],
  ] : [];
  const download = () => {
    // A spreadsheet runs a cell that starts like a formula; the business chose some of these words.
    const cell = (value: unknown) => `"${String(value).replace(/^[=+\-@\t\r\n]/, "'$&").replace(/"/g, '""')}"`;
    const csv = lines.map(([k, v]) => `${cell(k)},${cell(v)}`).join("\r\n");
    const url = URL.createObjectURL(new Blob([`\uFEFF${csv}\r\n`], { type: "text/csv" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: `receipt-${invoice.number}.csv` });
    link.click();
    URL.revokeObjectURL(url);
  };
  const copy = () => {
    const text = lines.map(([k, v]) => `${k}: ${v}`).join("\n");
    if (!navigator.clipboard?.writeText) return setCopied("Copying is not available here. Select the text instead.");
    void navigator.clipboard.writeText(text).then(() => setCopied("Copied."), () => setCopied("Copying is not available here."));
  };

  return (
    <div className="business-page">
      <a className="link back" href={`#/invoices/${invoice.id}`}>Back to the invoice</a>
      <PageHeading title="Payment receipt" lead="What the ledger shows for the payment that paid this invoice." />
      <Notice tone="warn">A payment receipt, not a tax invoice. A name is the server's word and is not signed.</Notice>
      {!valid && (
        <Notice tone="error">
          <strong>This payment did not pay this invoice.</strong> No receipt is issued for it here.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      {valid && payment && d && (
        <>
          <div className="receipt-head">
            <StatusTag status="confirmed" label="Paid" />
            <h2>{amountText(payment.assetId, payment.amountAtoms)}</h2>
          </div>
          <Section title="Receipt" card>
            <Facts items={[
              ["Business", <BusinessName name={d.businessName} />],
              ["Invoice", `#${invoice.number}`],
              ["Title", <PlainText text={invoice.title} />],
              ["Amount paid", <strong>{amountText(payment.assetId, payment.amountAtoms)}</strong>],
              ["Asset", assetName(payment.assetId)],
              ["From", <FullAddress address={payment.fromAddress} />],
              ["To", <FullAddress address={payment.toAddress} />],
              ["Network", networkName(d.networkId)],
              ["Ledger", String(payment.ledger)],
              ["Paid at", dateTime(payment.paidAt)],
              ["Transaction", <><TxLink hash={payment.txHash!} /><span className="muted">{PUBLIC_LEDGER}</span></>],
              ["Reference", <code>{invoice.reference}</code>],
            ]} />
            <div className="actions">
              <button type="button" onClick={download}>Download receipt (CSV)</button>
              <button type="button" onClick={copy}>Copy receipt text</button>
            </div>
            <p role="status" className="done">{copied}</p>
          </Section>
        </>
      )}
    </div>
  );
}
