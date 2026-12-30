/**
 * One business: its unverified name, the receiving address money is paid to, the roles (owner only edits them), the
 * invoices and their states, and the audit trail of changes. Roles are app permissions; they never hold or move money.
 */
import { useEffect, useState, type FormEvent } from "react";
import type { BusinessDto, InvoiceDto, Role } from "@sync-stellar/invoices/wire";
import { businessReceivingStepTarget, businessRolesStepTarget, type LoginMethods, type People } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { amountText, exportInvoicesCsv, invoiceApi, invoiceVerdict, verifyInvoice, type DescriptorCheck } from "../../lib/invoices.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { plain } from "../../lib/plain.ts";
import { businessConfirmWith } from "../../lib/signIn.ts";
import { Failure, Field, Notice, PageHeading, Pill, Section, StatusTag } from "../../ui/components.tsx";
import { ConfirmChange } from "../ConfirmChange.tsx";
import { FullAddress, ROLES_ORDER, ROLE_ALLOWS, ROLE_LABEL, Roles, UnverifiedNote } from "./parts.tsx";
import "../../styles/business.css";

const AUDIT_LABEL: Record<string, string> = {
  BUSINESS_CREATED: "Business created", ROLES_SET: "Roles changed", RECEIVING_SET: "Receiving address set", RECEIVING_CLEARED: "Receiving address cleared",
  INVOICE_ISSUED: "Invoice issued", INVOICE_VOIDED: "Invoice voided", LINK_CREATED: "Checkout link created", LINK_REVOKED: "Checkout link revoked",
  PAYMENT_ACCEPTED: "Late or unbound payment accepted", PAYMENT_KEPT: "Payment kept as recorded", PAYMENT_REFUNDED: "Refund recorded",
};

const sameRoles = (a: readonly Role[], b: readonly Role[]): boolean => a.length === b.length && a.every((r) => b.includes(r));

function RoleChecks({ value, onChange, disabled, name }: { value: readonly Role[]; onChange: (next: Role[]) => void; disabled?: boolean; name: string }) {
  return (
    <div className="role-checks" role="group" aria-label={`Roles of ${name}`}>
      {ROLES_ORDER.map((role) => (
        <label key={role}>
          <input type="checkbox" checked={value.includes(role)} disabled={disabled}
            onChange={(e) => onChange(e.target.checked ? ROLES_ORDER.filter((r) => r === role || value.includes(r)) : value.filter((r) => r !== role))} />
          {ROLE_LABEL[role]}
          <span className="sr-only">: {ROLE_ALLOWS[role]}</span>
        </label>
      ))}
    </div>
  );
}

function Downloads({ businessId }: { businessId: string }) {
  const action = useAction();
  const save = () => void action.run(["export", businessId], async () => {
    const blob = await exportInvoicesCsv(businessId);
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement("a"), { href: url, download: "invoices-testnet.csv" });
    link.click();
    URL.revokeObjectURL(url);
  });
  return (
    <>
      <button type="button" disabled={action.busy} onClick={save}>{action.busy ? "Preparing…" : "Download CSV"}</button>
      <Failure error={action.error} what="The invoices file" />
    </>
  );
}

function InvoiceRow({ invoice }: { invoice: InvoiceDto }) {
  const [check, setCheck] = useState<DescriptorCheck | null>(null);
  useEffect(() => {
    let live = true;
    // Never show a state from the server alone: an invoice's digest and receipt are checked in this browser too.
    void verifyInvoice(invoice).then((result) => { if (live) setCheck(result); }, () => { if (live) setCheck({ problems: ["This invoice cannot be checked."], digest: null }); });
    return () => { live = false; };
  }, [invoice]);
  const verdict = check ? invoiceVerdict(invoice, check) : null;
  return (
    <div className="business-row">
      <a href={`#/invoices/${invoice.id}`}>
        <span className="grow">
          <strong><bdi dir="auto">{plain(invoice.title)}</bdi></strong>
          <span className="business-meta">Invoice #{invoice.number} · {invoice.status === "DRAFT" ? "not issued" : `expires ${dateTime(invoice.expiresAt ?? invoice.createdAt)}`}</span>
          <span>{verdict ? <StatusTag status={verdict.status} label={verdict.label} /> : <span className="muted">Checking the signed details…</span>}</span>
          {invoice.openExceptions > 0 && <span className="business-meta"><strong className="bad">{invoice.openExceptions} {invoice.openExceptions === 1 ? "payment needs" : "payments need"} a look</strong></span>}
        </span>
        <span className="business-amount">{amountText(invoice.assetId, invoice.amountAtoms)}</span>
      </a>
    </div>
  );
}

type PendingConfirm =
  | { kind: "roles"; userId: string; roles: Role[]; fromForm: boolean; methods: LoginMethods }
  | { kind: "receiving"; receivingKind: "CLASSIC_G" | "CONTRACT_C"; address: string; methods: LoginMethods };

export function BusinessView({ id }: { id: string }) {
  const read = useResource(`business-${id}`, (signal) => invoiceApi("business", { params: { id }, signal }), 12000);
  const invoices = useResource(`business-invoices-${id}`, (signal) => invoiceApi("listInvoices", { params: { id }, signal }), 12000);
  const loginMethods = useResource("business-login-methods", (signal) => api("loginMethods", { signal }));
  const account = useResource("business-account", (signal) => api("account", { signal }));
  const [drafts, setDrafts] = useState<Record<string, Role[]>>({});
  const [newUser, setNewUser] = useState("");
  const [newRoles, setNewRoles] = useState<Role[]>(["VIEWER"]);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [localNote, setLocalNote] = useState<string | null>(null);
  const action = useAction();
  const online = useOnline();
  const business: BusinessDto | null = read.data;
  const isOwner = !!business?.roles.includes("OWNER");
  const contacts = useResource("business-contacts", (signal) => api("people", { signal }));
  const membersSig = business ? business.members.map((m) => `${m.userId}:${m.roles.join(",")}`).join("|") : "";
  useEffect(() => {
    setDrafts(business ? Object.fromEntries(business.members.map((m) => [m.userId, [...m.roles]])) : {});
    // Re-seed edits only when the server's list of members and roles changes.
  }, [membersSig]);

  if (read.error && !business) {
    return (
      <div className="business-page">
        <a className="link back" href="#/business">Back to your businesses</a>
        <PageHeading title="Business" lead="A business profile and its invoices." />
        <Failure error={read.error} what="This business" />
        <button type="button" onClick={read.reload}>Try again</button>
      </div>
    );
  }
  if (!business) {
    return (
      <div className="business-page">
        <a className="link back" href="#/business">Back to your businesses</a>
        <PageHeading title="Business" lead="A business profile and its invoices." />
        <p className="muted" role="status">Reading this business…</p>
      </div>
    );
  }

  const askRoles = (userId: string, roles: readonly Role[], fromForm: boolean) => {
    setLocalNote(null);
    action.clear();
    void action.run(["prepare-roles", id, userId, roles], async () => {
      const methods = loginMethods.data ?? await api("loginMethods");
      loginMethods.set(methods);
      const sorted = [...roles].sort();
      setPending({ kind: "roles", userId, roles: sorted, fromForm, methods });
    });
  };
  // A repeated idempotency key answers the earlier result and does nothing, so each change of roles or address has its own.
  const saveRoles = (userId: string, roles: readonly Role[]) => askRoles(userId, roles, false);
  const addMember = (event: FormEvent) => {
    event.preventDefault();
    const userId = newUser.trim();
    if (!userId || !newRoles.length) return;
    askRoles(userId, newRoles, true);
  };
  const askReceiving = () => {
    setLocalNote(null);
    action.clear();
    void action.run(["prepare-receiving", id], async () => {
      const [methods, acct] = await Promise.all([
        loginMethods.data ? Promise.resolve(loginMethods.data) : api("loginMethods"),
        account.data ? Promise.resolve(account.data) : api("account"),
      ]);
      loginMethods.set(methods);
      account.set(acct);
      const address = acct.smartAccount;
      if (!address) {
        setLocalNote("Your account is not created on Stellar testnet yet. Set up payments before setting a receiving address.");
        return;
      }
      const receivingKind = address.startsWith("G") ? "CLASSIC_G" : "CONTRACT_C";
      setPending({ kind: "receiving", receivingKind, address, methods });
    });
  };
  const runConfirmedRoles = (target: Extract<PendingConfirm, { kind: "roles" }>) => {
    setPending(null);
    void action.run(["roles", id, target.userId, target.roles], async () => {
      const updated = await invoiceApi("setBusinessRoles", { params: { id }, body: { personId: target.userId, roles: [...target.roles] } });
      read.set(updated);
      if (target.fromForm) {
        setNewUser("");
        setNewRoles(["VIEWER"]);
      }
    });
  };
  const runConfirmedReceiving = () => {
    setPending(null);
    void action.run(["receiving", id], async () => {
      const updated = await invoiceApi("setBusinessReceiving", { params: { id }, body: {} });
      read.set(updated);
    });
  };
  const contactsList: People["contacts"] = contacts.data?.contacts ?? [];
  const known = new Set(business.members.map((m) => m.userId));
  const grantable = contactsList.filter((c) => !known.has(c.userId));
  const draftRoles = drafts;
  const memberName = (userId: string): string => {
    const person = contactsList.find((c) => c.userId === userId);
    return person ? `${plain(person.displayName)} (@${plain(person.username ?? "")})` : "";
  };
  const canConfirm = loginMethods.data ? businessConfirmWith(loginMethods.data) : null;
  const needsPasskeyNotice = (isOwner || business.roles.includes("WALLET")) && canConfirm !== null && canConfirm.length === 0;
  const roleSummary = (roles: readonly Role[]): string =>
    roles.length ? ROLES_ORDER.filter((r) => roles.includes(r)).map((r) => ROLE_LABEL[r]).join(", ") : "No roles (removes them from this business)";

  return (
    <div className="business-page">
      <a className="link back" href="#/business">Back to your businesses</a>
      <PageHeading title={<span className="business-name"><bdi dir="auto">{plain(business.name)}</bdi> <span className="tag">Not verified</span></span>}
        lead="A profile for issuing invoices. Its roles never hold keys or move money; money goes to the receiving address below."
        actions={business.roles.includes("BILLING") && <div className="actions"><Pill kind="pri" icon="plus" href={`#/business/${business.id}/new`}>New invoice</Pill></div>} />
      <UnverifiedNote />
      {needsPasskeyNotice && (
        <Notice tone="warn">
          <p><strong>Add a passkey in <a className="link" href="#/security">Security</a> first.</strong> Changing roles or the receiving address needs a passkey (or a login wallet when you have no passkey). Creating businesses, reading and invoicing are unaffected.</p>
        </Notice>
      )}
      {localNote && <Notice tone="warn">{localNote}</Notice>}
      <Section title="Receiving address" card>
        {business.receiving ? (
          <>
            <FullAddress address={business.receiving.address} />
            <p className="muted">{business.receiving.kind === "CLASSIC_G" ? "Stellar account address" : "Contract address"} · binding version {business.receiving.bindingVersion}. New invoices are signed with this address. Existing invoices keep the address they were signed with.</p>
          </>
        ) : (
          <p className="muted">No receiving address is set. A wallet controller has to set one from their own verified receiving address before any invoice can be issued.</p>
        )}
        {business.roles.includes("WALLET") && (
          <div className="actions">
            <button type="button" disabled={action.busy || !online || !!pending} onClick={askReceiving}>{business.receiving ? "Use my current verified address" : "Use my verified receiving address"}</button>
            <Failure error={action.error} what="Setting the receiving address" />
          </div>
        )}
        {pending?.kind === "receiving" && (
          <ConfirmChange
            step={{ action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(business.id, pending.receivingKind, pending.address) }}
            confirmWith={businessConfirmWith(pending.methods)}
            title="Confirm receiving address"
            detail={
              <p>
                New receiving address for <strong><bdi dir="auto">{plain(business.name)}</bdi></strong>{" "}
                ({pending.receivingKind === "CLASSIC_G" ? "Stellar account address" : "Contract address"}):{" "}
                <code className="address">{pending.address}</code>
              </p>
            }
            onConfirmed={runConfirmedReceiving}
            onCancel={() => setPending(null)}
          />
        )}
        <p className="muted">The server reads the address from the wallet controller's own verified account. No address is typed here, and nobody can send a business's money from this page.</p>
      </Section>

      <Section title="Your roles">
        <Roles roles={business.roles} />
        <ul className="business-meta">
          {business.roles.map((r) => <li key={r}>{ROLE_LABEL[r]}: {ROLE_ALLOWS[r]}</li>)}
        </ul>
      </Section>

      <Section title="Invoices" actions={<div className="actions"><Downloads businessId={business.id} /></div>}>
        <Failure error={invoices.error} what="The invoices" />
        {!invoices.data && invoices.loading && <p className="muted" role="status">Reading the invoices…</p>}
        {invoices.data && invoices.data.invoices.length === 0 && <p className="muted">No invoices yet. An invoice costs no Stellar transaction; issuing it signs a description with your passkey.</p>}
        {invoices.data?.invoices.map((invoice) => <InvoiceRow key={`${invoice.id}-${invoice.revision}-${invoice.status}`} invoice={invoice} />)}
      </Section>

      {isOwner && (
        <Section title="Members and roles">
          <p className="muted">Owners change roles. A role can be given only to you or to one of your contacts. Every change is recorded below. Taking wallet controller away from someone also clears their receiving address from this business.</p>
          <Failure error={action.error} what="Changing roles" />
          {pending?.kind === "roles" && (
            <ConfirmChange
              step={{ action: "BUSINESS_ROLES", target: businessRolesStepTarget(business.id, pending.userId, pending.roles) }}
              confirmWith={businessConfirmWith(pending.methods)}
              title="Confirm role change"
              detail={
                <p>
                  Person: {memberName(pending.userId) && <><strong>{memberName(pending.userId)}</strong> · </>}
                  <code className="member-id">{pending.userId}</code>
                  <br />
                  New roles: <strong>{roleSummary(pending.roles)}</strong>
                </p>
              }
              onConfirmed={() => runConfirmedRoles(pending)}
              onCancel={() => setPending(null)}
            />
          )}
          {business.members.map((member) => {
            const draft = draftRoles[member.userId] ?? member.roles;
            const dirty = !sameRoles(draft, member.roles);
            return (
              <div className="business-row" key={member.userId}>
                <span className="grow">
                  <code className="member-id">{member.userId}</code>
                  {memberName(member.userId) && <span className="business-meta">{memberName(member.userId)}</span>}
                </span>
                <RoleChecks name={member.userId} value={draft} disabled={action.busy || !!pending} onChange={(next) => setDrafts({ ...drafts, [member.userId]: next })} />
                <button type="button" disabled={action.busy || !online || !dirty || !!pending} aria-label={`Save roles for ${member.userId}`} onClick={() => saveRoles(member.userId, draft)}>Save roles</button>
              </div>
            );
          })}
          <form className="send-form" onSubmit={addMember} noValidate>
            <h3 className="sub">Give someone a role</h3>
            {grantable.length > 0 ? (
              <Field label="Contact">{(fid) => (
                <select id={fid} value={newUser} onChange={(e) => setNewUser(e.target.value)}>
                  <option value="">Choose a contact</option>
                  {grantable.map((c) => <option key={c.userId} value={c.userId}>{plain(c.displayName)} (@{plain(c.username ?? "")})</option>)}
                </select>
              )}</Field>
            ) : (
              <Field label="Contact's user ID" hint="A role can be given only to one of your contacts; paste their user ID.">{(fid) => (
                <input id={fid} value={newUser} autoComplete="off" spellCheck={false} onChange={(e) => setNewUser(e.target.value)} />
              )}</Field>
            )}
            <RoleChecks name="the new member" value={newRoles} disabled={action.busy || !!pending} onChange={setNewRoles} />
            <button type="submit" className="primary" disabled={action.busy || !online || !newUser.trim() || !newRoles.length || !!pending}>{action.busy ? "Saving…" : "Give roles"}</button>
          </form>
        </Section>
      )}

      <Section title="Activity">
        <AuditLog businessId={business.id} refresh={`${business.roles.join(",")}:${membersSig}:${business.receiving?.address ?? ""}`} />
      </Section>
    </div>
  );
}

function AuditLog({ businessId, refresh }: { businessId: string; refresh: string }) {
  const audit = useResource(`business-audit-${businessId}`, (signal) => invoiceApi("businessAudit", { params: { id: businessId }, signal }), undefined, refresh);
  if (audit.error) return <Failure error={audit.error} what="The activity record" />;
  if (!audit.data) return <p className="muted" role="status">Reading the activity record…</p>;
  if (audit.data.entries.length === 0) return <p className="muted">No changes recorded yet.</p>;
  return (
    <>
      {audit.data.entries.map((entry, at) => (
        <div className="business-row" key={`${entry.at}-${entry.action}-${at}`}>
          <span className="grow">
            <strong><bdi dir="auto">{plain(AUDIT_LABEL[entry.action] ?? entry.action)}</bdi></strong>
            <span className="business-meta"><time dateTime={entry.at}>{dateTime(entry.at)}</time> · by <code>{entry.actorId}</code>{entry.subjectId && <> · for <code>{entry.subjectId}</code></>}</span>
            {Object.keys(entry.detail).length > 0 && (
              <span className="business-meta">{Object.entries(entry.detail).map(([k, v]) => <span key={k}> <bdi dir="auto">{plain(k)}</bdi>: <bdi dir="auto">{plain(v || "—")}</bdi></span>)}</span>
            )}
          </span>
        </div>
      ))}
    </>
  );
}

