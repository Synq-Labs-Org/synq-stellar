import { Fragment, useId, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Transaction } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { explain } from "../lib/messages.ts";
import { explorerTx } from "../lib/network.ts";
import { passkeyError } from "../lib/signing.ts";
import { EXPIRED_DETAIL, STATUS_LABEL, TRANSACTION_DETAIL, transactionStatus, type Status } from "../lib/status.ts";
import type { IconName } from "./icons.tsx";

/** Each state differs in shape and fill, not only colour. */
export function Ring({ status }: { status: Status }) {
  return (
    <svg className={`ring ring-${status}`} viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">
      {status === "pending" && <circle cx="13" cy="13" r="12" fill="none" strokeWidth="2" strokeDasharray="4 3.5" />}
      {status === "submitted" && <><circle cx="13" cy="13" r="12" fill="none" strokeWidth="2" /><circle cx="13" cy="13" r="4" /></>}
      {status === "confirmed" && <><circle cx="13" cy="13" r="13" /><path className="mark" d="M7.5 13.5 11 17l7.5-8" fill="none" strokeWidth="2.4" /></>}
      {status === "failed" && <><circle cx="13" cy="13" r="13" /><path className="mark" d="M9 9l8 8M17 9l-8 8" strokeWidth="2.4" /></>}
      {status === "unknown" && <><circle cx="13" cy="13" r="13" /><path className="mark" d="M9.5 10a3.5 3.5 0 1 1 5 3.2c-1 .5-1.5.9-1.5 2.3M13 19.2v.3" fill="none" strokeWidth="2.6" strokeLinecap="round" /></>}
    </svg>
  );
}

export function StatusTag({ status, label }: { status: Status; label?: string }) {
  return (
    <span className={`status status-${status}`} data-status={status}>
      <Ring status={status} />
      {label ?? STATUS_LABEL[status]}
    </span>
  );
}

export function TxLink({ hash, label = "Transaction" }: { hash: string; label?: string }) {
  const href = explorerTx(hash);
  const short = `${hash.slice(0, 8)}…${hash.slice(-8)}`;
  if (!href) return <code className="hash">{hash}</code>;
  return (
    <a className="hash" href={href} target="_blank" rel="noreferrer noopener" title={hash}>
      {label} <code>{short}</code> (testnet)
    </a>
  );
}

export function TransactionLine({ transaction, title, expired = false }: { transaction: Transaction; title: string; expired?: boolean }) {
  return (
    <div className="row">
      <StatusTag status={transactionStatus(transaction)} />
      <span className="grow">
        <strong>{title}</strong> <span className="muted">{expired ? EXPIRED_DETAIL : TRANSACTION_DETAIL[transaction.state]}</span>
      </span>
      {transaction.txHash && <TxLink hash={transaction.txHash} />}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error"; children: ReactNode }) {
  return <div className={`notice notice-${tone}`} role={tone === "error" ? "alert" : "status"}>{children}</div>;
}

const EARLIER: Record<string, string> = {
  deposit: "deposit", repay_debt: "repayment", request_redeem: "withdrawal request", redeem_in_kind: "in-kind withdrawal", cancel_redeem: "cancellation",
  unwind_for_exit: "consent to free cash", add_context_rule: "passkey addition", remove_context_rule: "passkey removal", propose: "proposal",
  approve: "approval of the mandate", pause: "pause", revoke_agent: "agent revocation", register_intent: "registration", cancel_intent: "cancellation",
  give: "gift to the goal", give_from_vault: "yes from the vault", take_back: "take back", create: "new goal", cancel: "cancellation",
};

/**
 * An earlier approval took effect, or could not be checked. Nothing of its kind is prepared until the member says they
 * have seen that.
 */
function WentThrough({ earlier, what, checked }: { earlier: string; what: string; checked: boolean }) {
  const acknowledge = useAction();
  const [fn, id] = earlier.split(".") as [string, string];
  const [seen, setSeen] = useState(false);
  const named = EARLIER[fn] ?? "approval";
  return (
    <Notice tone="warn">
      <strong>{what}:</strong>{" "}
      {checked ? (
        <>Your earlier {named} went through, so nothing new was prepared.
          {id.startsWith("x") ? " Its details could not be read." : <> Transaction <code>{id.slice(0, 12)}…</code>.</>} Check your balances first.</>
      ) : explain("EARLIER_APPROVAL_UNCHECKED")}
      {seen ? <> Noted. Start again only if you want another one.</> : (
        <> <button type="button" disabled={acknowledge.busy} onClick={() => void acknowledge.run(earlier, async (key) => {
          await api("acknowledgeEarlier", { body: { earlier }, key });
          setSeen(true);
        })}>{checked ? "I have seen it and want to make another" : "I have checked and want to continue"}</button></>
      )}
      {acknowledge.error !== null && <> That could not be saved.</>}
    </Notice>
  );
}

/** A refusal or failure in plain words, naming what is unavailable. */
export function Failure({ error, what }: { error: unknown; what: string }) {
  if (!error) return null;
  const passkey = passkeyError(error);
  if (passkey) return <Notice tone="warn">{passkey}</Notice>;
  if (!(error instanceof ApiFailure)) return <Notice tone="error">{what} failed in this browser.</Notice>;
  // The engine names the one reason a person can act on in the field.
  if (error.code === "PAYMENT_NOT_POSSIBLE" && error.field === "RECIPIENT_NOT_ACTIVATED") {
    return <Notice tone="error"><strong>{what}:</strong> {explain("RECIPIENT_NOT_ACTIVATED")} <code>{error.field}</code></Notice>;
  }
  // The server's own allowance for network fees, which is the same one whichever coin repays it.
  if (error.code === "FEE_UNAVAILABLE" && (error.field === "SPONSOR_BUDGET_EXHAUSTED" || error.field === "SPONSOR_QUOTA_EXCEEDED")) {
    return <Notice tone="error"><strong>{what}:</strong> Sync cannot cover the network fee just now, so nothing was sent. The other coin would not help. Try again later. <code>{error.field}</code></Notice>;
  }
  if (error.code === "CONFIRMATION_REQUIRED" && error.field === "PASSKEY_REQUIRED") {
    return <Notice tone="warn"><strong>{what}:</strong> Add a passkey in <a className="link" href="#/security">Security</a> first. Nothing was changed. <code>{error.code}</code></Notice>;
  }
  if (error.code === "CAPABILITY_UNAVAILABLE") {
    return (
      <Notice tone="warn">
        <strong>{what} is unavailable.</strong> {explain(error.code)} <code>{error.code}</code>
      </Notice>
    );
  }
  if (error.code === "EARLIER_APPROVAL_LIVE" && /^\d+$/.test(error.field ?? "")) {
    return (
      <Notice tone="warn">
        <strong>{what}:</strong> {explain(error.code)} That is in about {error.field} seconds. <code>{error.code}</code>
      </Notice>
    );
  }
  if ((error.code === "EARLIER_APPROVAL_APPLIED" || error.code === "EARLIER_APPROVAL_UNCHECKED") && error.field) {
    return <WentThrough earlier={error.field} what={what} checked={error.code === "EARLIER_APPROVAL_APPLIED"} />;
  }
  return (
    <Notice tone="error">
      <strong>{what}:</strong> {explain(error.code)} <code>{error.code}</code>
      {error.field && <> Field: <code>{error.field}</code>.</>}
      {error.requestId && <span className="muted"> Request {error.requestId}</span>}
    </Notice>
  );
}

/** `card`: on a filled panel. `proposed`: what is in it is not real yet, and it is drawn with a dashed outline. */
export function Section({ title, actions, card, proposed, children }: { title: string; actions?: ReactNode; card?: boolean; proposed?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={["section", card && "card", proposed && "proposed"].filter(Boolean).join(" ")}>
      <header className="group-header">
        <h2 id={id}>{title}</h2>
        {actions}
      </header>
      {children}
    </section>
  );
}

/** A long figure may wrap only between its groups of digits, never inside one. */
export function Broken({ text }: { text: string }) {
  return <span className="figure-text">{text.split(/(?<=[,.])/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}</span>;
}

export function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="facts">
      {/* Two rows may carry one name, such as two transfers: the place tells them apart. */}
      {items.map(([name, value], i) => (
        <div key={`${i}:${name}`}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <span className="muted">{hint}</span>}
    </div>
  );
}

/** `pri`: cobalt, the main act. `ink`: the pool colour. `sur`: quiet. `bg`: quiet, on a filled panel. */
type PillLook = { kind?: "pri" | "ink" | "sur" | "bg"; icon?: IconName; className?: string };

/** The pill button, words only: a link when `href` is given, otherwise a button. `icon` is accepted and not drawn. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- taken out so that it never reaches the button
export function Pill({ kind = "ink", icon: _icon, className, href, children, type = "button", ...button }: PillLook & { href?: string; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const classes = `pill pill-${kind}${className ? ` ${className}` : ""}`;
  const inside = children;
  return href !== undefined
    ? <a className={classes} href={href}>{inside}</a>
    : <button type={type} className={classes} {...button}>{inside}</button>;
}

/** The big title of a page, a line under it, and what can be done from it. */
export function PageHeading({ title, lead, actions }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-title">
        <h1>{title}</h1>
        {lead && <p>{lead}</p>}
      </div>
      {actions}
    </header>
  );
}

/** Two columns that fold into one on a narrow screen. */
export function Columns({ main, side }: { main: ReactNode; side: ReactNode }) {
  return (
    <div className="columns">
      <div className="column">{main}</div>
      <div className="column side">{side}</div>
    </div>
  );
}
