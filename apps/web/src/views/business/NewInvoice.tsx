/** Creates an unpaid draft, then shows exactly what issuing it will sign before the passkey is asked. */
import { useState, type FormEvent } from "react";
import type { InvoiceDto } from "@sync-stellar/invoices/wire";
import { invoiceApi } from "../../lib/invoices.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { lineProblem, textProblem } from "../../lib/plain.ts";
import { ASSET_IDS, assetOf } from "../../lib/requests.ts";
import type { AssetCode } from "../../lib/payments.ts";
import { Failure, Field, Notice, PageHeading, Pill, Section } from "../../ui/components.tsx";
import { AmountField, amountOf, AssetChoice } from "../../ui/PayFields.tsx";
import { BusinessName, FullAddress, recipientKind } from "./parts.tsx";
import { IssueInvoice } from "./IssueInvoice.tsx";
import "../../styles/business.css";

const ASSETS: readonly AssetCode[] = ["XLM", "USDC"];

export function NewInvoice({ businessId }: { businessId: string }) {
  const read = useResource(`business-${businessId}`, (signal) => invoiceApi("business", { params: { id: businessId }, signal }));
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [asset, setAsset] = useState<AssetCode>("XLM");
  const [amount, setAmount] = useState("");
  const [expiry, setExpiry] = useState("604800");
  const [problem, setProblem] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ invoice: InvoiceDto; input: { title: string; details: string | null; assetId: string; amountAtoms: string; expiresInSeconds: number } } | null>(null);
  const action = useAction();
  const online = useOnline();
  const business = read.data;

  if (read.error && !business) {
    return (
      <div className="business-page narrow">
        <a className="link back" href={`#/business/${businessId}`}>Back to the business</a>
        <PageHeading title="New invoice" lead="Create a draft, check what will be signed, then issue it with your passkey." />
        <Failure error={read.error} what="This business" />
        <button type="button" onClick={read.reload}>Try again</button>
      </div>
    );
  }
  if (!business) {
    return (
      <div className="business-page narrow">
        <a className="link back" href={`#/business/${businessId}`}>Back to the business</a>
        <PageHeading title="New invoice" lead="Create a draft, check what will be signed, then issue it with your passkey." />
        <p className="muted" role="status">Reading this business…</p>
      </div>
    );
  }

  const canBill = business.roles.includes("BILLING");
  const receiving = business.receiving;

  const create = (event: FormEvent) => {
    event.preventDefault();
    setProblem(null);
    const cleanTitle = title.trim();
    const cleanDetails = details.trim() ? details.trim() : null;
    const line = lineProblem(cleanTitle);
    if (!cleanTitle || line) return setProblem(line ?? "Enter a title.");
    if (cleanTitle.length > 120) return setProblem("The title can be up to 120 characters.");
    if (cleanDetails !== null) {
      if (cleanDetails.length > 2000) return setProblem("The description can be up to 2000 characters.");
      const bad = textProblem(cleanDetails);
      if (bad) return setProblem(bad);
    }
    const value = amountOf(amount);
    if ("problem" in value) return setProblem(value.problem);
    if (!receiving) return setProblem("Set a receiving address on the business first.");
    if (!ASSETS.includes(asset)) return setProblem("Choose XLM or USDC.");
    if (!assetOf(ASSET_IDS[asset])) return setProblem("That asset is not available.");
    const body = {
      title: cleanTitle, details: cleanDetails, assetId: ASSET_IDS[asset], amountAtoms: value.atoms,
      expiresInSeconds: Number(expiry),
    };
    void action.run(["createInvoice", business.id, body], async (key) => {
      const made = await invoiceApi("createInvoice", { params: { id: business.id }, body, key });
      setDraft({ invoice: made, input: { title: body.title, details: body.details, assetId: body.assetId, amountAtoms: body.amountAtoms, expiresInSeconds: body.expiresInSeconds } });
    });
  };

  if (draft) {
    return (
      <div className="business-page narrow">
        <a className="link back" href={`#/business/${business.id}`}>Back to the business</a>
        <PageHeading title="New invoice" />
        <IssueInvoice invoice={draft.invoice} business={business} expected={draft.input} onIssued={(issued) => { location.hash = `#/invoices/${issued.id}`; }} />
      </div>
    );
  }

  return (
    <div className="business-page narrow">
      <a className="link back" href={`#/business/${business.id}`}>Back to the business</a>
      <PageHeading title="New invoice" lead="Create a draft, check what will be signed, then issue it with your passkey. Creating an invoice costs no Stellar transaction." />
      {!canBill && <Notice tone="warn">Your roles on <BusinessName name={business.name} /> do not include billing editor, so an invoice cannot be issued from this account.</Notice>}
      {!receiving && (
        <Notice tone="warn">
          <strong>No receiving address is set.</strong> A wallet controller has to set one on the business page before an invoice can be issued. <a className="link" href={`#/business/${business.id}`}>Open the business</a>
        </Notice>
      )}
      <Section title="Invoice details">
        <form className="send-form" onSubmit={create} noValidate>
          <p className="muted">Business: <BusinessName name={business.name} /></p>
          {receiving && <p className="muted">Paid to: <FullAddress address={receiving.address} /> ({recipientKind(receiving.kind)}, binding version {receiving.bindingVersion})</p>}
          <Field label="Title" hint="1 to 120 characters. The payer sees it as plain text.">{(id) => (
            <input id={id} value={title} maxLength={120} dir="auto" autoComplete="off" onChange={(e) => setTitle(e.target.value)} />
          )}</Field>
          <Field label="Description" hint="Optional, up to 2000 characters. Plain text; it is part of the signed terms.">{(id) => (
            <textarea id={id} value={details} maxLength={2000} rows={4} dir="auto" onChange={(e) => setDetails(e.target.value)} />
          )}</Field>
          <AssetChoice legend="Asset" name="invoice-asset" value={asset} onChange={(a) => { setAsset(a); setAmount(""); }} />
          <AmountField label="Amount" hint={`Exact amount in ${asset}. Up to 7 decimals; the payer must pay it in full.`} value={amount} invalid={!!problem} onChange={(v) => { setAmount(v); setProblem(null); }} />
          <Field label="Expires after">{(id) => (
            <select id={id} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
              <option value="3600">1 hour</option>
              <option value="86400">1 day</option>
              <option value="604800">7 days</option>
              <option value="2592000">30 days</option>
            </select>
          )}</Field>
          {problem && <p className="bad" role="alert">{problem}</p>}
          <Failure error={action.error} what="Creating the invoice draft" />
          <Pill type="submit" kind="pri" disabled={action.busy || !online || !canBill || !receiving}>{action.busy ? "Creating draft…" : "Create and preview"}</Pill>
        </form>
      </Section>
    </div>
  );
}
