/**
 * Shows exactly what issuing an invoice signs: the descriptor the server prepared, with its digest, terms hash,
 * reference, business, receiving address, asset, amount and expiry recomputed here. The passkey is asked only after
 * that check passes, and only for that digest.
 */
import { useEffect, useRef, useState } from "react";
import type { BusinessDto, InvoiceDto } from "@sync-stellar/invoices/wire";
import { issueAssertionSchema } from "@sync-stellar/invoices/wire";
import { api, ApiFailure } from "../../lib/api.ts";
import { invoiceApi } from "../../lib/invoices.ts";
import {
  amountText, bytesFromHex, descriptorDigest, referenceFor, verifyInvoice, verifySigningPayload, type DescriptorCheck,
} from "../../lib/invoices.ts";
import { dateTime, networkName } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { signDigest } from "../../lib/signing.ts";
import { Failure, Facts, Notice, Pill } from "../../ui/components.tsx";
import { BusinessName, ExactDetails, FullAddress, PlainText, recipientKind } from "./parts.tsx";

const LOST = ["NETWORK", "UNREACHABLE", "IDEMPOTENCY_OUTCOME_UNKNOWN", "IDEMPOTENCY_IN_PROGRESS"];

export interface DraftInput {
  title: string;
  details: string | null;
  assetId: string;
  amountAtoms: string;
  expiresInSeconds: number;
}

/** What the draft the server returned must still equal: what the issuer typed, before and at signing. */
function inputProblems(invoice: InvoiceDto, d: NonNullable<InvoiceDto["descriptor"]>, expected: DraftInput): string[] {
  const problems: string[] = [];
  if (invoice.title !== expected.title) problems.push("The draft's title differs from what you typed.");
  if ((invoice.details ?? null) !== expected.details) problems.push("The draft's description differs from what you typed.");
  if (d.assetId !== expected.assetId) problems.push("The asset differs from what you chose.");
  if (d.amountAtoms !== expected.amountAtoms) problems.push("The amount differs from what you entered.");
  if (Date.parse(d.expiresAt) - Date.parse(d.issuedAt) !== expected.expiresInSeconds * 1000) problems.push("The expiry differs from how long you chose it to stay open.");
  return problems;
}

export function IssueInvoice({ invoice, business, expected, onIssued }: {
  invoice: InvoiceDto; business: BusinessDto; expected?: DraftInput; onIssued: (issued: InvoiceDto) => void;
}) {
  const [payload, setPayload] = useState<{ descriptor: NonNullable<InvoiceDto["descriptor"]>; digest: string } | null>(null);
  const [check, setCheck] = useState<DescriptorCheck | null>(null);
  const [reference, setReference] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [round, setRound] = useState(0);
  const online = useOnline();
  const live = useRef(true);
  const busy = useRef(false);

  useEffect(() => {
    live.current = true;
    setPayload(null);
    setCheck(null);
    setReference(null);
    setProblems([]);
    setNotice(null);
    setError(null);
    setLoadError(null);
    // One request for the signing payload; the digest is never taken from it on trust.
    invoiceApi("invoiceSigningPayload", { params: { id: invoice.id }, body: {} }).then(
      async (made) => {
        if (!live.current) return;
        setPayload(made);
        const verified = await verifySigningPayload(made, invoice, business);
        const ref = verified.digest ? await referenceFor(verified.digest) : null;
        const typed = expected ? inputProblems(invoice, made.descriptor, expected) : [];
        if (!live.current) return;
        setCheck(verified);
        setReference(ref);
        if (verified.problems.length || typed.length) setProblems([...verified.problems, ...typed]);
      },
      (failure: unknown) => { if (live.current) setLoadError(failure); },
    );
    return () => { live.current = false; };
  }, [invoice.id, invoice.status, invoice.title, invoice.details, business.id, round, expected?.title, expected?.details, expected?.assetId, expected?.amountAtoms, expected?.expiresInSeconds]);

  async function approve(): Promise<void> {
    if (busy.current || !payload || !check || check.problems.length || problems.length || !online) return;
    busy.current = true;
    setWorking(true);
    setNotice(null);
    setError(null);
    let assertion;
    try {
      // Checked again at the moment of signing, from the descriptor itself, against the invoice and the business.
      const again = await verifySigningPayload(payload, invoice, business);
      const digest = await descriptorDigest(payload.descriptor);
      const typed = expected ? inputProblems(invoice, payload.descriptor, expected) : [];
      if (again.problems.length || typed.length || digest !== payload.digest || digest !== check.digest) {
        setProblems([...again.problems, ...typed, ...(digest !== payload.digest || digest !== check.digest ? ["The digest to sign changed since it was shown."] : [])]);
        return;
      }
      const host = location.hostname;
      if (!host) { setProblems(["This page has no site name, so a passkey cannot be used here."]); return; }
      // The list is the account service's, which not every server runs. Without it the person picks the passkey, and
      // the server takes only an active one of theirs.
      const status = await api("passkeys").catch((failure: unknown) => {
        if (failure instanceof ApiFailure && failure.code === "CAPABILITY_UNAVAILABLE") return null;
        throw failure;
      });
      const active = status?.passkeys.filter((p) => p.active);
      if (active && active.length === 0) {
        setProblems(["No active passkey is available in this browser session, so nothing can be signed. Check your passkeys on the account screen."]);
        return;
      }
      // The passkey challenge is the digest computed here, never a value from the server's summary.
      assertion = issueAssertionSchema.parse(await signDigest(bytesFromHex(digest), host, (active?.find((p) => p.current) ?? active?.[0])?.credentialId));
      setWorking(true);
      let issued: InvoiceDto;
      try {
        issued = await invoiceApi("issueInvoice", { params: { id: invoice.id }, body: { digest, assertion }, key: crypto.randomUUID() });
      } catch (failure) {
        if (failure instanceof ApiFailure && LOST.includes(failure.code)) {
          setNotice("The server's answer was lost. The invoice may or may not be issued; open the invoice to check before signing again.");
          return;
        }
        setError(failure);
        return;
      }
      const checkedIssued = await verifyInvoice(issued);
      if (issued.id !== invoice.id || issued.status !== "ISSUED" || issued.descriptorHash !== digest || checkedIssued.problems.length > 0
        || (expected && (issued.title !== expected.title || (issued.details ?? null) !== expected.details))) {
        setNotice("The server answered, but the invoice did not come back as issued with exactly the details that were signed. Nothing is shown as issued here; open the invoice to check its state.");
        return;
      }
      onIssued(issued);
    } catch (failure) {
      // A passkey refusal or a failed read before anything was sent: nothing was issued.
      setError(failure);
    } finally {
      busy.current = false;
      setWorking(false);
    }
  }

  if (!payload && !loadError) return <p className="muted" role="status">Preparing what will be signed…</p>;
  if (!payload) {
    return (
      <>
        <Failure error={loadError} what="Preparing the invoice signature" />
        <button type="button" onClick={() => setRound((n) => n + 1)}>Try again</button>
      </>
    );
  }
  const d = payload.descriptor;
  return (
    <section className="business-issue" aria-label="Check what will be signed">
      <h2>Check what will be signed</h2>
      <p className="muted">It cannot be paid until your passkey issues it, on Stellar testnet. No money moves.</p>
      {notice && <Notice tone="warn">{notice}</Notice>}
      <Facts items={[
        ["Business", <BusinessName name={d.businessName} />],
        ["Invoice", `#${d.number}, revision ${d.revision}`],
        ["Title", <PlainText text={invoice.title} />],
        ...(invoice.details ? [["Description", <PlainText text={invoice.details} block />] as const] : []),
        ["Amount", <strong>{amountText(d.assetId, d.amountAtoms)}</strong>],
        ["Paid to", <>{recipientKind(d.recipient.kind)} <FullAddress address={d.recipient.address} /></>],
        ["Expires", dateTime(d.expiresAt)],
      ]} />
      {!check && <p className="muted" role="status">Recomputing the digest from the details…</p>}
      {problems.length > 0 && (
        <Notice tone="error">
          <strong>Signing is blocked.</strong> Nothing has been signed.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      <ExactDetails open={problems.length > 0}>
        <Facts items={[
          ["Paid to", <><FullAddress address={d.recipient.address} /> <span className="muted">binding version {d.recipient.bindingVersion}</span></>],
          ["Network", networkName(d.networkId)],
          ["Issued", dateTime(d.issuedAt)],
          ["Terms hash", <code>{d.termsHash}</code>],
          ["Reference", <code>{reference ?? "—"}</code>],
          ["Digest to sign", <code>{payload.digest}</code>],
        ]} />
      </ExactDetails>
      <Failure error={error} what="Issuing the invoice" />
      <div className="actions">
        <Pill kind="pri" icon="key" disabled={working || !online || !check || check.problems.length > 0 || problems.length > 0 || notice !== null} onClick={() => void approve()}>
          {working ? "Waiting for your passkey…" : "Approve and issue with passkey"}
        </Pill>
      </div>
      {!online && <Notice tone="warn">You are offline. Nothing can be signed until the connection is back.</Notice>}
    </section>
  );
}
