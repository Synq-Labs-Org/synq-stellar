/**
 * The only place a personal payment is approved. It shows what leaves and what arrives, says which of it a signature
 * covers, refuses to ask for one unless the entry to be signed says exactly that, never asks for a second approval
 * while an earlier one can still land, and never says a payment is done: only the status does, from the server.
 */
import { useEffect, useRef, useState } from "react";
import type { AuthorisePaymentRequest, PaymentDto } from "@sync-stellar/schemas";
import { askedFor, remember } from "../lib/asked.ts";
import { api, ApiFailure } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { dateTime, fromUnix } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { checkPayment, Mismatch, requestProblems, type Checked } from "../lib/paymentCheck.ts";
import { NoAnswer } from "../lib/chain-read.ts";
import { approvalStillUsable, invoiceOf, keepApproval } from "../lib/invoices.ts";
import { forgetSent, leaving, money, over, paid, payeeName, rememberSent, sentPayments, unsettled } from "../lib/payments.ts";
import { passkeyError, signDigest, walletPreimage, fromBase64Url } from "../lib/signing.ts";
import { loadWallet, WalletError, WALLET_PROBLEM } from "../lib/walletAdapter.ts";
import { plain } from "../lib/plain.ts";
import { decodedLines } from "../lib/decoded.ts";
import { paymentAbout, WhoSees } from "../views/who-sees/WhoSees.tsx";
import { Broken, Facts, Failure, Notice, Pill, StatusTag } from "./components.tsx";
import { OtherPasskey } from "./OtherPasskey.tsx";
import { ExampleNotice, TimeLeft } from "./PayParts.tsx";
import "../styles/review.css";
import { VaultAddressWarning } from "./VaultAddressWarning.tsx";

/** The server's unsigned details, in words. One it adds later is shown under its own name. */
const UNSIGNED: Record<string, string> = {
  quoteExpiresAt: "Price valid until", feeMode: "Fee paid in", recipientBindingVersion: "Recipient record version", groupId: "Group", reference: "Note reference",
};
const unsignedValue = (name: string, value: string): string => (name === "quoteExpiresAt" && /^[0-9]{1,12}$/.test(value) ? fromUnix(value) : value);

type Phase = "review" | "signing" | "sending" | "uncertain" | "ended" | "elsewhere";
/** The server answers these only when nothing that was handed out to sign can still land. */
const OVER = ["PAYMENT_EXPIRED", "PAYMENT_CHANGED", "PAYMENT_REFUSED"];
/** States a payment reaches only after an approval of it was accepted. */
const APPROVED = ["SIGNED", "SUBMITTED", "CONFIRMED"];

export function WalletProblem({ error }: { error: unknown }) {
  return error instanceof WalletError ? <Notice tone="warn">{WALLET_PROBLEM[error.reason]}</Notice> : null;
}

/** Signs what was checked, and nothing else: the passkey gets the digest computed here. */
async function sign(checked: Checked): Promise<AuthorisePaymentRequest> {
  const signatures: AuthorisePaymentRequest["signatures"] = [];
  if (checked.wallet) {
    const { entry, address } = checked.wallet;
    const signature = await (await loadWallet()).signAuthEntry(await walletPreimage(entry), address);
    signatures.push({ address, signedEntry: entry.signedByWallet(fromBase64Url(signature)) });
  }
  if (checked.passkey) {
    const { digest, rpId, credentialId, address } = checked.passkey;
    signatures.push({ address, passkey: await signDigest(digest, rpId, credentialId) });
  }
  return { signatures };
}

export function Approve({ payment, onDone }: { payment: PaymentDto; onDone: () => void }) {
  const [phase, setPhase] = useState<Phase>("review");
  const [error, setError] = useState<unknown>(null);
  const [accepted, setAccepted] = useState(false);
  const [checked, setChecked] = useState<{ result: Checked | null; problems: string[] }>({ result: null, problems: [] });
  /** The node gave no answer, so what would be signed is not yet checked. */
  const [unasked, setUnasked] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  /** The passkey the member asked for in place of the one first offered. */
  const [picked, setPicked] = useState<string | null>(null);
  const now = useNow();
  const online = useOnline();
  const heading = useRef<HTMLHeadingElement>(null);
  const approval = useRef<AuthorisePaymentRequest | null>(null);
  const busy = useRef(false);
  const asked = askedFor(payment.id);
  const early = requestProblems(payment, asked);
  const deposit = payment.kind === "GROUP_DEPOSIT";

  const history = useResource("payments", (signal) => api("listPayments", { signal }), 4000);
  const balances = useResource("balances", (signal) => api("myBalances", { signal }));
  const group = useResource(`deployment-${payment.payee.groupId}`, async (signal) =>
    (deposit && payment.payee.groupId ? api("groupDeployment", { params: { id: payment.payee.groupId }, signal }) : null));
  // Asked for once: asking again returns the same request.
  const request = useResource(`signing-${payment.id}-${picked ?? ""}`, async (signal) =>
    (early.length ? null : api("paymentSigningPayload", { params: { id: payment.id }, body: picked ? { credentialId: picked } : {}, signal })));
  useEffect(() => { heading.current?.focus(); }, []);
  // An earlier attempt is still unsettled: that is waiting, not failing, and it is read again without being asked.
  const rose = request.error instanceof ApiFailure && request.error.field === "FEE_ROSE";
  const waiting = !rose && request.error instanceof ApiFailure && request.error.code === "PAYMENT_PENDING";
  // The fee no longer covers the cost, so this one is over: the payment's page says so and offers the new price.
  useEffect(() => { if (rose) onDone(); }, [rose]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(request.reload, 15_000);
    return () => clearTimeout(timer);
  }, [waiting, request.reload, request.error]);

  const context = (at: number) => ({ payment, asked, account: balances.data?.account?.address ?? null, vault: group.data?.vault ?? null, now: at });
  useEffect(() => {
    let live = true;
    setChecked({ result: null, problems: [] });
    setUnasked(null);
    if (!request.data || !balances.data || (deposit && !group.data)) return;
    checkPayment(request.data, context(Date.now())).then(
      (result) => {
        if (!live) return;
        setChecked(picked && result.passkey?.credentialId !== picked
          ? { result: null, problems: ["The request names another passkey than the one you chose."] }
          : { result, problems: [] });
      },
      (failure: unknown) => {
        if (!live) return;
        if (failure instanceof NoAnswer) setUnasked(failure.message);
        else setChecked({ result: null, problems: failure instanceof Mismatch ? failure.problems : ["What the server sent cannot be read, so nothing is signed."] });
      },
    );
    return () => { live = false; };
  }, [request.data, balances.data, group.data, payment.fee?.atoms, again]);

  /** An earlier payment to the same account that a signature can still carry out. */
  const earlier = ((): { id: string; liveUntil: string | null } | null => {
    const list = history.data?.payments;
    const found = list?.find((p) => p.id !== payment.id && unsettled(p) && p.payee.address === payment.payee.address);
    if (found) return { id: found.id, liveUntil: found.expiresAt };
    // Sent from this tab and not listed as over.
    return sentPayments().find((s) => s.id !== payment.id && s.to === payment.payee.address && !list?.some((p) => p.id === s.id && over(p))) ?? null;
  })();
  useEffect(() => {
    // While an approval is on its way the server still reads it as not approved: that does not end its memory.
    for (const s of sentPayments()) if (history.data?.payments.some((p) => p.id === s.id && over(p))) forgetSent(s.id);
  }, [history.data]);

  const warning = payment.source.type === "WALLET" && !deposit && payment.payee.address !== balances.data?.account?.address
    ? "The money becomes theirs. You cannot take it back or cancel it." : null;
  const problems = [...early, ...checked.problems];
  const expired = !!payment.expiresAt && !(Date.parse(payment.expiresAt) > now);
  const left = payment.expiresAt ? Math.max(0, Math.round((Date.parse(payment.expiresAt) - now) / 1000)) : 0;
  const blocked = !checked.result || problems.length > 0 || expired || earlier !== null || !history.data || (!!warning && !accepted) || !online || phase !== "review";

  async function send(): Promise<void> {
    const body = approval.current!;
    setPhase("sending");
    setError(null);
    try {
      // Remembered before the answer: a lost one must not read as nothing sent.
      rememberSent({ id: payment.id, to: payment.payee.address, liveUntil: payment.expiresAt });
      try {
        await api("authorisePayment", { params: { id: payment.id }, body });
      } catch (failure) {
        // Already taken on an earlier try: go on to send it.
        if (!(failure instanceof ApiFailure && failure.code === "PAYMENT_STATE")) throw failure;
      }
      await api("submitPayment", { params: { id: payment.id }, body: {} });
      onDone();
    } catch (failure) {
      const code = failure instanceof ApiFailure ? failure.code : "";
      // Still being checked: the status page says so and refreshes itself.
      if (code === "PAYMENT_PENDING") return onDone();
      // Two tabs approving at once: the server takes one passkey answer and calls the other one unverified.
      if (code === "AUTH_FAILED" && await approvedElsewhere()) return setPhase("elsewhere");
      setError(failure);
      if (OVER.includes(code)) forgetSent(payment.id);
      setPhase(OVER.includes(code) ? "ended" : "uncertain");
    }
  }

  /** Whether the server has an approval of this payment after all. The other one may still be on its way in. */
  async function approvedElsewhere(): Promise<boolean> {
    for (let tries = 0; tries < 3; tries++) {
      const now = await api("payment", { params: { id: payment.id } }).catch(() => null);
      if (now && APPROVED.includes(now.state)) return true;
      await new Promise((done) => setTimeout(done, 1500));
    }
    return false;
  }

  async function approve(): Promise<void> {
    if (busy.current || blocked) return;
    busy.current = true;
    try {
      setError(null);
      setUnasked(null);
      setPhase("signing");
      try {
        // Time may have passed: checked again at the moment of signing.
        const exact = await checkPayment(request.data!, context(Date.now()));
        const invoice = asked!.invoice ? invoiceOf(payment.id) : null;
        if (invoice && await approvalStillUsable(invoice, payment.id)) {
          setChecked({ result: null, problems: ["An earlier approval of this invoice can still be used, so another is not asked for yet."] });
          setPhase("review");
          return;
        }
        remember(payment.id, { ...asked!, signed: { to: payment.payee.address, feeAtoms: payment.fee!.atoms } });
        approval.current = await sign(exact);
        if (invoice) keepApproval(invoice, { ledger: request.data!.expiresLedger, intent: payment.id });
      } catch (failure) {
        if (failure instanceof NoAnswer) { setChecked({ result: null, problems: [] }); setUnasked(failure.message); }
        else if (failure instanceof Mismatch) setChecked({ result: null, problems: failure.problems });
        else setError(failure);
        setPhase("review");
        return;
      }
      await send();
    } finally {
      busy.current = false;
    }
  }

  const fee = payment.fee;
  // A request that failed the check offers nothing to press.
  const refused = problems.length > 0;
  const notSigned = Object.entries(request.data?.shown.notSigned ?? {});
  return (
    <section className="review pay-review" aria-labelledby="approve-title">
      <header className="group-header"><h1 id="approve-title" tabIndex={-1} ref={heading}>{deposit ? "Review the deposit" : "Review the payment"}</h1></header>
      <ExampleNotice />
      {refused && <Notice tone="error"><strong>Signing is blocked.</strong><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      <p className="arrives"><span className="muted">{deposit ? "Goes into the group's vault" : "They get"}</span> <strong><Broken text={money(paid(payment))} /></strong></p>
      {/* Who and how much once more, large, where a card filled them: the person's own reading is the last check of them. */}
      {asked?.filled && (
        <>
          <p className="arrives"><span className="muted">To</span> <strong><bdi>{payeeName(payment)}</bdi></strong></p>
          <p className="muted">Filled from what you wrote. Check who and how much.</p>
        </>
      )}
      <Facts items={[
        [deposit ? "Vault" : "To", <span className="who-party"><span><bdi className="who-name">{payeeName(payment)}</bdi> <span className="tag">name not signed</span></span><code className="address">{payment.payee.address}</code></span>],
        ["From", <><span>{payment.source.type === "WALLET" ? "Your linked wallet" : "Your account"}</span><code className="address">{payment.source.address}</code></>],
        ...(fee ? [
          ["Network fee, exactly", <Broken text={money(fee)} />] as const,
          ["Total leaving", <>{leaving(paid(payment), fee).map((a) => <span className="leaving" key={a.asset}><Broken text={money(a)} /></span>)}</>] as const,
        ] : []),
        ...(payment.expiresAt ? [["Expires", <>{dateTime(payment.expiresAt)} <span className={expired ? "bad" : "muted"}>{expired ? "expired" : `${left} s left`}</span></>] as const] : []),
      ]} />
      {deposit && <VaultAddressWarning use="Deposit" />}
      {/* Until a signature can have left this page, nothing of it is on the ledger. */}
      <WhoSees about={paymentAbout(payment, { stage: (phase === "review" || phase === "signing") && !waiting ? "before" : "unsure", invoice: !!asked?.invoice })} />
      {asked?.before && fee && (
        <Notice tone="warn">The network fee rose. Before: <strong>{money(asked.before)}</strong>. Now: <strong>{money(fee)}</strong>. Nothing is signed until you approve this new price.</Notice>
      )}
      {payment.activatesAccount && <Notice>This first payment also creates your account on chain. The fee above covers it; nothing was spent before now.</Notice>}

      {waiting && <Notice tone="warn"><StatusTag status="unknown" label="Still checking" /> An earlier attempt at this payment is not settled. This looks again by itself; do not pay again.</Notice>}
      {!checked.result && !refused && !unasked && !request.error && <p className="muted" role="status">Checking the exact request…</p>}
      {unasked && (
        <Notice tone="warn">
          <p role="status">{unasked}</p>
          <div className="actions"><button type="button" onClick={() => setAgain((n) => n + 1)}>Try again</button></div>
        </Notice>
      )}
      <Failure error={waiting ? null : request.error} what="Preparing the approval" />
      <Failure error={balances.error ?? group.error} what="Checking the request" />
      {!!((waiting ? null : request.error) ?? balances.error ?? group.error) && <button type="button" onClick={() => { request.reload(); balances.reload(); group.reload(); }}>Try again</button>}
      {earlier && phase === "review" && (
        <Notice tone="warn">
          <p><StatusTag status="unknown" label="May still go through" /> An earlier payment to this account is not settled. Paying again now could pay twice.</p>
          <p><TimeLeft until={earlier.liveUntil} /> <a className="link" href={`#/wallet/payments/${earlier.id}`}>See that payment</a></p>
        </Notice>
      )}
      <Failure error={history.error} what="Checking for an unfinished payment" />
      {!online && <Notice tone="warn">You are offline. Nothing can be approved until the connection is back.</Notice>}
      {warning && !refused && (
        <Notice tone="warn">
          <p><strong>{warning}</strong></p>
          <label className="check"><input type="checkbox" checked={accepted} disabled={phase !== "review"} onChange={(e) => setAccepted(e.target.checked)} />I understand</label>
        </Notice>
      )}
      <WalletProblem error={error} />
      {!(error instanceof WalletError) && <Failure error={error} what={passkeyError(error) ? "Signing" : "Sending"} />}

      {phase === "uncertain" ? (
        <Notice tone="warn">
          <p><StatusTag status="unknown" label="May still go through" /> The server did not confirm what happened. Do not pay again. <TimeLeft until={payment.expiresAt} /></p>
          <div className="actions">
            <button type="button" disabled={!online} onClick={() => void send()}>Ask for the result of this same payment</button>
            <button type="button" onClick={onDone}>See its status</button>
          </div>
        </Notice>
      ) : phase === "elsewhere" ? (
        <Notice tone="warn">
          <p role="status">This payment was already approved in another tab or window. Do not pay again.</p>
          <div className="actions"><button type="button" onClick={onDone}>See its status</button></div>
        </Notice>
      ) : phase === "ended" ? (
        <div className="actions"><button type="button" onClick={onDone}>See its status</button></div>
      ) : !refused && (
        <div className="actions">
          <Pill kind="pri" icon="key" disabled={blocked} onClick={() => void approve()}>
            {phase === "signing" ? (payment.source.type === "WALLET" ? "Waiting for your wallet…" : "Waiting for passkey…") : phase === "sending" ? "Sending…"
              : payment.source.type === "WALLET" ? "Sign in your wallet" : "Approve with passkey"}
          </Pill>
          {phase === "review" && checked.result?.passkey && <OtherPasskey used={checked.result.passkey.credentialId} disabled={!online} onPick={setPicked} />}
          {phase === "review" && <a className="link" href="#/wallet">Not now</a>}
        </div>
      )}

      {(checked.result || (refused && request.data)) && (
        <details className="signed-details" key={refused ? "refused" : "checked"} open={refused}>
          <summary>{refused ? "What the request to sign says" : "Checked: matches what you entered"}</summary>
          {checked.result ? (
            <>
              <h2 className="sub">Covered by your signature</h2>
              <p className="muted unsigned-lead">Read from the request itself and checked against what you entered.</p>
              <Facts items={checked.result.signed.map(([label, value]) => [label, <code>{value}</code>] as const)} />
            </>
          ) : (
            <>
              <p className="muted unsigned-lead">Read from the request itself. It did not pass the check, so it cannot be signed here.</p>
              <pre className="decoded">{decodedLines(request.data!).join("\n")}</pre>
            </>
          )}
          <h2 className="sub">Not signed</h2>
          <p className="muted unsigned-lead">Shown to help you. No signature covers these, so check the address itself.</p>
          <Facts items={[
            ["Name", <><bdi>{payeeName(payment)}</bdi> <span className="tag">not signed</span></>],
            ...notSigned.map(([label, value]) => [UNSIGNED[label] ?? plain(label), <><bdi>{unsignedValue(label, value)}</bdi> <span className="tag">not signed</span></>] as const),
          ]} />
        </details>
      )}
    </section>
  );
}
