/** Small shared pieces of the business, invoice and checkout screens: roles, states and plain text isolation. */
import type { ReactNode } from "react";
import type { BusinessDto, InvoiceDto, InvoicePaymentDto, Role } from "@sync-stellar/invoices/wire";
import { plain } from "../../lib/plain.ts";
import { EXCEPTION_LABEL, invoiceVerdict, verifyCheckout, verifyInvoice, type DescriptorCheck } from "../../lib/invoices.ts";
import type { Status } from "../../lib/status.ts";
import { StatusTag } from "../../ui/components.tsx";

export const ROLE_LABEL: Record<Role, string> = { OWNER: "Owner", BILLING: "Billing editor", VIEWER: "Viewer", WALLET: "Wallet controller" };
export const ROLE_ALLOWS: Record<Role, string> = {
  OWNER: "Manage roles and everything billing can do.",
  BILLING: "Create, issue and void invoices, and make checkout links.",
  VIEWER: "Read the business and its invoices.",
  WALLET: "Set the receiving address and deal with money received.",
};
export const ROLES_ORDER: readonly Role[] = ["OWNER", "BILLING", "VIEWER", "WALLET"];

/** A business's name is only a name: nobody has checked who is behind it. */
export function BusinessName({ name, heading = false }: { name: string; heading?: boolean }) {
  return (
    <span className="business-name">
      {heading ? <h2><bdi dir="auto">{plain(name)}</bdi></h2> : <strong><bdi dir="auto">{plain(name)}</bdi></strong>}
      <span className="tag">Not verified</span>
      <span className="sr-only">Nobody has checked who is behind this business.</span>
    </span>
  );
}

export function UnverifiedNote() {
  return (
    <p className="muted">Nobody has checked who is behind a business. Its name is not verified. Check the address and amount before paying.</p>
  );
}

/** Another person's words: plain text, direction isolated, never markup. */
export function PlainText({ text, block = false }: { text: string; block?: boolean }) {
  return block
    // The line breaks are part of the signed words: each line is cleaned on its own.
    ? <p className="business-details"><bdi dir="auto">{text.split("\n").map(plain).join("\n")}</bdi></p>
    : <bdi dir="auto">{plain(text)}</bdi>;
}

/** A whole address, always shown in full. */
export function FullAddress({ address }: { address: string }) {
  return <code className="address">{address}</code>;
}

/** Enough to tell two addresses apart at a glance. The whole one is under the exact details. */
export const shortAddress = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** Addresses and hashes, closed until asked for. It opens by itself when a check fails. */
export function ExactDetails({ open = false, children }: { open?: boolean; children: ReactNode }) {
  return (
    <details className="exact" open={open}>
      <summary>Exact signed details</summary>
      {children}
    </details>
  );
}

export function recipientKind(kind: "CLASSIC_G" | "CONTRACT_C"): string {
  return kind === "CLASSIC_G" ? "Stellar account address" : "Contract address";
}

export function Roles({ roles }: { roles: readonly Role[] }) {
  return <ul className="role-list" aria-label="Roles">{roles.map((r) => <li key={r}><span className="tag">{ROLE_LABEL[r]}</span></li>)}</ul>;
}

export function StateTag({ status, label }: { status: Status; label: string }) {
  return <StatusTag status={status} label={label} />;
}

export function exceptionLabel(payment: Pick<InvoicePaymentDto, "exception">): string | null {
  return payment.exception ? EXCEPTION_LABEL[payment.exception] : null;
}

export { invoiceVerdict, verifyCheckout, verifyInvoice };
export type { DescriptorCheck, InvoiceDto, InvoicePaymentDto, BusinessDto };
