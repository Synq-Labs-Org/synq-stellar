/**
 * A checkout link's page, for a guest with their own wallet or a signed-in member. The token is read once from the
 * address fragment, removed from the address bar and history, and only ever sent in request bodies. What the server
 * says is checked here against the signed descriptor before anything is shown as payable or signed; "Paid" is shown
 * only from a verified receipt, never after submitting, and an uncertain payment stays "Still checking" with no second
 * pay button.
 */
import { OtherChain } from "./OtherChain.tsx";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AuthorisePaymentRequest, PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { keyFingerprint, type CheckoutDto, type GuestPaymentDto, type GuestStatusDto } from "@sync-stellar/invoices/wire";
import { api, ApiFailure } from "../../lib/api.ts";
import { NoAnswer } from "../../lib/chain-read.ts";
import { trackedArrival } from "../../lib/invoiceArrivals.ts";
import { askedFor, remember, type Asked } from "../../lib/asked.ts";
import {
  amountText, assetName, checkGuestPayment, checkMemberInvoicePayment, checkSignedGuestTx, guestAttemptKey,
  forgetGuestAttemptKey, APPROVED_PREFIX, approvalStillUsable, keepApproval, keptApproval, bindIntent, forgetSent, rememberSent, sentFor, checkoutReceipt, HOLD_SECONDS, paymentIdFor, invoiceApi, memberAsked, memberPaid, startedFrom, takeCheckoutToken, verifyCheckout, verifyGuestStatus,
  EXCEPTION_LABEL, type DescriptorCheck, type GuestTxDetails, type KeptApproval,
} from "../../lib/invoices.ts";
import { useAction, useNow, useResource } from "../../lib/hooks.ts";
import { ASSET_IDS } from "../../lib/requests.ts";
import { dateTime, networkName } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { plain } from "../../lib/plain.ts";
import { Mismatch, type Checked } from "../../lib/paymentCheck.ts";
import { money, rememberSent as rememberApproval, type AssetCode } from "../../lib/payments.ts";
import { signDigest } from "../../lib/signing.ts";
import { connectTestnet, loadWallet, WALLET_PROBLEM, WalletError, type WalletAdapter } from "../../lib/walletAdapter.ts";
import { receiptProblem, receiptsOf } from "../../lib/proof.ts";
import { AssetChoice, FEE_LIMIT, amountOf } from "../../ui/PayFields.tsx";
import { Failure, Facts, Notice, PageHeading, Pill, Section, StatusTag, TxLink } from "../../ui/components.tsx";
import { BusinessName, ExactDetails, FullAddress, PlainText, recipientKind } from "./parts.tsx";
import "../../styles/business.css";

const STRANGER_WARNING = "Payments cannot be reversed, and nobody has checked who is behind this business. Check the amount and the whole address.";

function notPayableText(checkout: CheckoutDto): string {
  if (checkout.status === "PAID") return "This invoice is already recorded as paid, so this link cannot be used to pay it again. No receipt that matches the signed terms came with it, so it is not shown as paid here.";
  if (checkout.status === "VOID") return "This invoice was voided by the business, so it cannot be paid.";
  if (checkout.status === "EXPIRED") return "This invoice has expired, so it cannot be paid.";
  if (checkout.status === "PAYMENT_PENDING") return "A payment of this invoice is being checked. It is not paid until a verified receipt is recorded.";
  return "";
}

/** The whole address, in fours so that it can be compared: a look-alike can match the first and last few characters. */
function GroupedAddress({ address }: { address: string }) {
  return <code className="address">{address.match(/.{1,4}/g)!.map((four, at) => <span key={at} style={{ marginRight: "0.4em", display: "inline-block" }}>{four}</span>)}</code>;
}

/** Time left, in minutes and seconds. */
function Countdown({ until, children }: { until: number; children: (left: string) => ReactNode }) {
  const left = Math.max(0, Math.round((until - useNow()) / 1000));
  return <>{children(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`)}</>;
}

/** What the passkey signature shows, and what it does not. */
function KeyFacts({ checkout, failed }: { checkout: CheckoutDto; failed: boolean }) {
  const [fingerprint, setFingerprint] = useState("");
  useEffect(() => {
    let live = true;
    void keyFingerprint(checkout.issue.publicKey).then((made) => { if (live) setFingerprint(made); }, () => {});
    return () => { live = false; };
  }, [checkout.issue.publicKey]);
  return (
    <>
      <Facts items={[["Signing key fingerprint", <code>{fingerprint || "—"}</code>]]} />
      <p className="muted">{failed ? "These do not agree with each other." : "The passkey with this fingerprint signed exactly these terms."} That the key belongs to this business is our server's word: it does not show the business is who it says it is. To be sure, compare the fingerprint with one the business gave you some other way.</p>
    </>
  );
}

/** A link that is already paid, shown from the ledger receipt that matches the signed terms. */
function PaidAlready({ checkout, receipt }: { checkout: CheckoutDto; receipt: NonNullable<ReturnType<typeof checkoutReceipt>> }) {
  return (
    <Section title="Receipt">
      <PaymentStatusBox><StatusTag status="confirmed" label="Paid" /><p>This invoice has been paid, so this link cannot be used to pay it again. This does not say who paid it.</p></PaymentStatusBox>
      <Facts items={[
        ["Amount paid", amountText(receipt.assetId, receipt.amountAtoms)],
        ["Network", networkName(checkout.networkId)],
        ["Ledger", String(receipt.ledger)],
        ["Paid at", dateTime(receipt.paidAt)],
        ["Transaction", <TxLink hash={receipt.txHash!} />],
        ...(receipt.exception ? [["Note", `${EXCEPTION_LABEL[receipt.exception]}, accepted by the business`] as const] : []),
      ]} />
    </Section>
  );
}

function CheckoutHead({ checkout, failed }: { checkout: CheckoutDto; failed: boolean }) {
  return (
    <>
      <PageHeading title={<span className="business-name"><bdi dir="auto">{plain(checkout.businessName)}</bdi> <span className="tag">Not verified</span></span>}
        lead={<>Invoice #{checkout.number} · {networkName(checkout.networkId)}</>} />
      <Section title="What you are paying" card>
        <p className="totals">
          <span className="muted">Amount due</span>
          <strong>{amountText(checkout.assetId, checkout.amountAtoms)}</strong>
        </p>
        <Facts items={[
          ["Title", <PlainText text={checkout.title} />],
          ...(checkout.details ? [["Description", <PlainText text={checkout.details} block />] as const] : []),
          ["Paid to", <>{recipientKind(checkout.descriptor.recipient.kind)} <GroupedAddress address={checkout.descriptor.recipient.address} /></>],
          ["Expires", dateTime(checkout.descriptor.expiresAt)],
        ]} />
        <ExactDetails open={failed}>
          <Facts items={[
            ["Paid to", <><FullAddress address={checkout.descriptor.recipient.address} /> <span className="muted">binding version {checkout.descriptor.recipient.bindingVersion}</span></>],
            ["Invoice digest", <code>{checkout.descriptorHash}</code>],
            ["Reference", <code>{checkout.reference}</code>],
            ["Terms hash", <code>{checkout.descriptor.termsHash}</code>],
          ]} />
          <KeyFacts checkout={checkout} failed={failed} />
        </ExactDetails>
      </Section>
    </>
  );
}

export function CheckoutPage({ member = false }: { member?: boolean }) {
  // The address bar and history are cleaned before anything else happens. A second link starts the page afresh.
  const [token, setToken] = useState<string | null>(() => takeCheckoutToken());
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    // An event already on its way when this opened is the link just read, not another opening of it.
    let ready = false;
    const settled = setTimeout(() => { ready = true; }, 0);
    const read = (event: HashChangeEvent): void => {
      setToken(takeCheckoutToken());
      // Opening a link again, the same one too, reads the invoice afresh.
      if (ready && /#\/?checkout\/./.test(event.newURL)) setOpened((n) => n + 1);
    };
    addEventListener("hashchange", read);
    return () => { clearTimeout(settled); removeEventListener("hashchange", read); };
  }, []);
  return <CheckoutOf key={`${opened} ${token ?? ""}`} token={token} member={member} />;
}

/** The checkout for somebody who is not signed in: no account, no app navigation. */
export function GuestCheckout() {
  return (
    <div className="guest">
      <header className="guest-top">
        <span className="wordmark">Sync</span><span className="badge">Testnet</span>
        <a className="link" href="#/" aria-label="Sign in to pay with a Sync account">Sign in</a>
      </header>
      <main id="main" tabIndex={-1}><CheckoutPage /></main>
    </div>
  );
}

/** An approval given for this invoice that may still be used. It is let go only by what the browser reads for itself. */
function useEarlierApproval(descriptorHash: string) {
  const [held, setHeld] = useState(false);
  const [unasked, setUnasked] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    setHeld(!!descriptorHash && keptApproval(descriptorHash) !== null);
    if (!descriptorHash) return;
    const key = `${APPROVED_PREFIX}${descriptorHash}`;
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) {
        setHeld(keptApproval(descriptorHash) !== null);
        setRound((n) => n + 1);
      }
    };
    addEventListener("storage", sync);
    return () => removeEventListener("storage", sync);
  }, [descriptorHash]);
  useEffect(() => {
    if (!descriptorHash || !held) return;
    let stop = false;
    const look = () => void approvalStillUsable(descriptorHash).then(
      (usable) => { if (!stop) { setUnasked(null); setHeld(usable); } },
      (failure: unknown) => { if (!stop) setUnasked(failure instanceof NoAnswer ? failure.message : null); },
    );
    look();
    const timer = setInterval(look, 5000);
    return () => { stop = true; clearInterval(timer); };
  }, [held, descriptorHash, round]);
  const keep = useCallback((approval: KeptApproval) => { keepApproval(descriptorHash, approval); setHeld(true); }, [descriptorHash]);
  const recheck = useCallback(() => {
    setUnasked(null);
    setHeld(!!descriptorHash && keptApproval(descriptorHash) !== null);
    setRound((n) => n + 1);
  }, [descriptorHash]);
  // Read from storage too, so that nothing is offered in the moment before the state above has it.
  return { held: held || (!!descriptorHash && keptApproval(descriptorHash) !== null), unasked, keep, recheck };
}
type Earlier = ReturnType<typeof useEarlierApproval>;

/** Why a new payment has to wait. */
function Waiting({ earlier, guest = false }: { earlier: Earlier; guest?: boolean }) {
  return (
    <Notice tone="warn">
      <p><strong>A new payment has to wait.</strong> You already {guest ? "signed" : "approved"} a payment of this invoice, and that {guest ? "signature" : "approval"} can still be used until its time runs out. A second one now could pay the invoice twice.</p>
      <p>This page asks the network itself and offers a new payment once that time has passed, usually within a few minutes.{guest ? "" : <> You can follow the first one on your <a className="link" href="#/wallet">Wallet</a>.</>}</p>
      {earlier.unasked && (
        <>
          <p role="status">{earlier.unasked}</p>
          <div className="actions"><button type="button" onClick={earlier.recheck}>Try again</button></div>
        </>
      )}
    </Notice>
  );
}

function CheckoutOf({ token, member }: { token: string | null; member: boolean }) {
  const [checkout, setCheckout] = useState<CheckoutDto | null>(null);
  const [check, setCheck] = useState<DescriptorCheck | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const live = useRef(true);
  // Started from this tab on another chain: it is followed, and no second way of paying is offered beside it.
  const [away, setAway] = useState(false);
  const earlier = useEarlierApproval(checkout?.descriptorHash ?? "");

  useEffect(() => {
    live.current = true;
    if (!token) return () => { live.current = false; };
    setLoading(true);
    setError(null);
    setCheck(null);
    invoiceApi("checkout", { body: { checkoutToken: token } }).then(
      async (data) => {
        const verified = await verifyCheckout(data);
        if (!live.current) return;
        setCheckout(data);
        setCheck(verified);
        setLoading(false);
      },
      (failure: unknown) => { if (live.current) { setError(failure); setLoading(false); } },
    );
    return () => { live.current = false; };
  }, [token]);

  /** After a refusal: an invoice that has closed for good is shown closed. Any other answer leaves the page as it is. */
  const reread = async (): Promise<void> => {
    if (!token || !checkout) return;
    try {
      const fresh = await invoiceApi("checkout", { body: { checkoutToken: token } });
      const verified = await verifyCheckout(fresh);
      if (!live.current || fresh.descriptorHash !== checkout.descriptorHash || !["VOID", "EXPIRED"].includes(fresh.status)) return;
      setCheckout(fresh);
      setCheck(verified);
    } catch { /* the refusal is on the screen already */ }
  };

  if (!token) {
    return (
      <div className="business-page checkout-page">
        <PageHeading title="Checkout" lead="A one-time link to pay a business invoice." />
        <Notice tone="warn"><strong>This checkout link is not complete or has already been used in this tab.</strong> Checkout links only work when opened whole; ask the business for the full link again.</Notice>
      </div>
    );
  }
  if (!checkout && !error) {
    return (
      <div className="business-page checkout-page">
        <PageHeading title="Checkout" lead="Reading the invoice from this link…" />
        <p className="muted" role="status">{loading ? "Checking the link and the invoice's details…" : "Reading…"}</p>
      </div>
    );
  }
  if (!checkout) {
    return (
      <div className="business-page checkout-page">
        <PageHeading title="Checkout" lead="A one-time link to pay a business invoice." />
        <Failure error={error} what="This checkout link" />
        <Notice tone="warn">If the link was already paid, voided or has expired, ask the business for a new one.</Notice>
      </div>
    );
  }
  const bad = check?.problems ?? [];
  // A payment this tab already sent is followed up whatever the invoice reads now.
  const tracking = !member && sentFor(checkout.descriptorHash) !== null;
  return (
    <div className="business-page checkout-page">
      {/* A failed check is read before anything it casts doubt on. */}
      {bad.length > 0 && (
        <Notice tone="error">
          <strong>Do not pay this invoice from here.</strong> Its details do not match what was signed.
          <ul>{bad.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      <CheckoutHead checkout={checkout} failed={bad.length > 0} />
      {bad.length > 0 || away ? null : checkoutReceipt(checkout) && !tracking ? (
        <PaidAlready checkout={checkout} receipt={checkoutReceipt(checkout)!} />
      ) : checkout.status !== "ISSUED" && !tracking ? (
        <Notice tone={checkout.status === "PAYMENT_PENDING" ? "warn" : "info"}>
          {checkout.status === "PAYMENT_PENDING" ? <StatusTag status="unknown" label="Still checking" /> : null} {notPayableText(checkout)}
          {checkout.status === "PAYMENT_PENDING" && checkout.heldUntil
            ? <Countdown until={Date.parse(checkout.heldUntil)}>{(left) => <> {left === "0:00" ? "Its hold may have run out; open the link again." : `It is held for at least another ${left}; open the link again after that.`}</>}</Countdown>
            : null}
          {member && checkout.status === "PAYMENT_PENDING" ? <> If you started it, you can follow it on your <a className="link" href="#/wallet">Wallet</a>.</> : null}
        </Notice>
      ) : member ? (
        <MemberPay checkout={checkout} token={token} earlier={earlier} />
      ) : checkout.guestCheckout || tracking ? (
        <GuestPay checkout={checkout} token={token} earlier={earlier} />
      ) : (
        <Section title="Sign in to pay">
          <p>This business asked payers to use a Sync account for this invoice. A guest wallet cannot be used for it.</p>
          <a className="link" href="#/">Sign in</a>
        </Section>
      )}
      {/* Paying from another chain is a new attempt too. One already under way is still followed. */}
      {bad.length === 0 && (!earlier.held || trackedArrival(checkout.descriptorHash) !== null) && <OtherChain key={checkout.descriptorHash} checkout={checkout} token={token} member={member} onUnderway={setAway} onRefused={reread} />}
    </div>
  );
}

// ---- A signed-in member paying from their own Sync account ----

function PaymentStatusBox({ children }: { children: ReactNode }) {
  return <div className="pay-state" role="status">{children}</div>;
}

function MemberPay({ checkout, token, earlier }: { checkout: CheckoutDto; token: string; earlier: Earlier }) {
  const [feeMode, setFeeMode] = useState<AssetCode>("XLM");
  const [intentId, setIntentId] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [payment, setPayment] = useState<PaymentDto | null>(null);
  const [liveCheckout, setLiveCheckout] = useState<CheckoutDto | null>(null);
  const [liveProblems, setLiveProblems] = useState<string[]>([]);
  const [payload, setPayload] = useState<PaymentSigningPayload | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  /** The node gave no answer, so what would be signed is not yet checked. */
  const [unasked, setUnasked] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [verdict, setVerdict] = useState<{ paid: boolean; problems: string[] } | null>(null);
  const [paid, setPaid] = useState(false);
  const [sending, setSending] = useState(false);
  const [heldHere, setHeldHere] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const tries = useRef(0);
  const [tick, setTick] = useState(0);
  const balances = useResource("invoice-balances", (signal) => api("myBalances", { signal }));
  const pay = useAction();
  const online = useOnline();
  const quoted = useRef(false);
  const fetched = useRef(false);
  const busy = useRef(false);
  /** The one approval given here. The server uses it up only when it stores it, so the same one may be sent again. */
  const kept = useRef<AuthorisePaymentRequest | null>(null);
  const effective = liveCheckout ?? checkout;
  const account = balances.data?.account?.address ?? null;
  const heldUntil = effective.heldUntil ? Date.parse(effective.heldUntil) : heldHere;

  const reset = useCallback(() => {
    setIntentId(null); setAsked(null); setPayment(null); setLiveCheckout(null); setLiveProblems([]);
    setPayload(null); setChecked(null); setProblems([]); setUnasked(null); setAttempted(false); setError(null); setVerdict(null); setPaid(false);
    quoted.current = false; fetched.current = false; busy.current = false; kept.current = null; pay.clear(); setTick((t) => t + 1);
  }, [pay]);

  // Poll the payment and the invoice while a payment is under way. Only reads; nothing is ever sent from here.
  useEffect(() => {
    if (!intentId) return;
    let stop = false;
    const read = async () => {
      try {
        const next = await api("payment", { params: { id: intentId } });
        if (!stop) setPayment(next);
      } catch (failure) {
        if (!stop && !(failure instanceof ApiFailure)) setError(failure);
      }
      try {
        const fresh = await invoiceApi("checkout", { body: { checkoutToken: token } });
        const verified = await verifyCheckout(fresh);
        if (stop) return;
        // The link is for one signed invoice. Another, however consistent, is not the one that was agreed to.
        if (fresh.descriptorHash !== checkout.descriptorHash) setLiveProblems(["The link now shows another invoice than the one you opened."]);
        else if (verified.problems.length) setLiveProblems(verified.problems);
        else { setLiveProblems([]); setLiveCheckout(fresh); }
      } catch { /* the next poll tries again; the last verified invoice stays */ }
    };
    void read();
    const timer = setInterval(() => { if (!stop) void read(); }, 2500);
    return () => { stop = true; clearInterval(timer); };
  }, [intentId, token, tick, checkout.descriptorHash]);

  // Ask for the exact fee once, then for the entry to sign once.
  useEffect(() => {
    if (!payment || !intentId || !asked) return;
    if (payment.next.includes("QUOTE") && !quoted.current) {
      quoted.current = true;
      void api("quotePayment", { params: { id: intentId }, body: {}, key: crypto.randomUUID() }).then(
        (quotedPayment) => setPayment(quotedPayment),
        (failure: unknown) => { quoted.current = false; setError(failure); },
      );
    }
    if (payment.next.includes("SIGN") && !fetched.current && !attempted) {
      fetched.current = true;
      void api("paymentSigningPayload", { params: { id: intentId }, body: {}, key: crypto.randomUUID() }).then(
        (made) => setPayload(made),
        (failure: unknown) => { fetched.current = false; setError(failure); },
      );
    }
  }, [payment, intentId, asked, attempted]);

  // The existing payment check against the invoice's signed details, before any passkey is asked.
  useEffect(() => {
    if (!payload || !payment || !asked || !account || attempted || checked || unasked || problems.length) return;
    let live = true;
    checkMemberInvoicePayment({ checkout: effective, payment, payload, asked, account, attempt, now: Date.now(), host: location.hostname || "localhost" }).then(
      (result) => { if (live) setChecked(result); },
      (failure: unknown) => {
        if (!live) return;
        if (failure instanceof NoAnswer) setUnasked(failure.message);
        else setProblems(failure instanceof Mismatch ? failure.problems : ["What the server sent cannot be checked, so nothing is signed."]);
      },
    );
    return () => { live = false; };
    // Not on every poll: the check asks the node, and a re-read of the same payment must not restart it. `approve` checks again.
  }, [payload, payment?.id, payment?.fee?.atoms, asked, account, attempt, attempted, checked, unasked, problems]);

  // Paid, only when the invoice reads paid, this very payment is confirmed with the signed facts, and its receipt matches.
  useEffect(() => {
    if (!payment || payment.state !== "CONFIRMED" || !liveCheckout || !intentId || paid) return;
    const stop = new AbortController();
    void Promise.all([memberPaid(liveCheckout, payment, intentId, account), receiptsOf(intentId, stop.signal)]).then(
      ([result, receipts]) => {
        if (stop.signal.aborted) return;
        const proof = receiptProblem(payment, askedFor(intentId), receipts);
        if (result.paid && proof === null) { setVerdict(result); setPaid(true); }
        else if (proof === "differs") setVerdict({ paid: false, problems: ["The receipt recorded for it differs from what you approved."] });
        // A confirmed payment before the invoice reads paid, or before its receipt arrives, is still checking. Once
        // the invoice reads paid, any other disagreement is shown as needing a look.
        else if (!result.paid && liveCheckout.status === "PAID") setVerdict(result);
        else setVerdict(null);
      },
      () => { if (!stop.signal.aborted) setVerdict(null); },
    );
    return () => stop.abort();
  }, [payment, liveCheckout, intentId, account, paid]);

  /** Starts an attempt and prepares it for review. Nothing is signed here. */
  const begin = (before?: Asked["before"]) => {
    if (keptApproval(checkout.descriptorHash)) { earlier.recheck(); return; }
    setError(null); setProblems([]);
    const most = amountOf(FEE_LIMIT[feeMode]);
    if ("problem" in most) return setError(new Error(most.problem));
    const myAsked: Asked = { ...memberAsked(checkout, feeMode, most.atoms), ...(before ? { before } : {}) };
    void pay.run(["payCheckout", checkout.descriptorHash, feeMode, tries.current], async (key) => {
      const answer = await invoiceApi("payCheckout", { body: { checkoutToken: token, source: { type: "ACCOUNT" }, feeMode, maxFeeAtoms: most.atoms }, key });
      const made = answer.intentId;
      const d = checkout.descriptor;
      if (answer.invoiceId !== d.invoiceId || answer.number !== d.number || answer.reference !== checkout.reference) {
        setProblems(["The server answered with a payment for another invoice, so nothing is signed."]);
        return;
      }
      if (made !== await paymentIdFor(d, answer.attempt)) {
        setProblems(["The server answered with a payment ID that is not the one this invoice gives, so nothing is signed."]);
        return;
      }
      if (!bindIntent(made, checkout.descriptorHash)) {
        setProblems(["The server answered with a payment already started for another invoice, so nothing is signed."]);
        return;
      }
      remember(made, myAsked);
      startedFrom(made, token);
      setHeldHere(Date.now() + HOLD_SECONDS * 1000);
      setAttempt(answer.attempt);
      setAsked(myAsked);
      setIntentId(made);
    });
  };

  /** A new attempt with its own price, after the old one's stopped holding. Approving it is a press of its own. */
  const newPrice = () => {
    const before = payment?.fee ?? undefined;
    tries.current += 1;
    reset();
    begin(before);
  };

  const start = (event: FormEvent) => {
    event.preventDefault();
    if (pay.busy || !online) return;
    begin();
  };

  // The cost rose above the quoted fee: the server ended this attempt, and only a new price can ask for more.
  const rose = payment?.state === "CANCELLED" && !!payment.reason?.startsWith("FEE_ROSE");
  const isRise = (failure: unknown) => failure instanceof ApiFailure && failure.field === "FEE_ROSE";

  async function approve(): Promise<void> {
    if (busy.current || !payload || !payment || !asked || !account || !checked || problems.length || liveProblems.length || attempted || !online || !intentId) return;
    busy.current = true;
    setError(null);
    setUnasked(null);
    try {
      // Checked again at the moment of signing, from the entry itself, against the invoice and what was asked.
      let fresh: Checked;
      try {
        fresh = await checkMemberInvoicePayment({ checkout: effective, payment, payload, asked, account, attempt, now: Date.now(), host: location.hostname || "localhost" });
        if (await approvalStillUsable(checkout.descriptorHash, intentId)) {
          setProblems(["An earlier approval of this invoice can still be used, so another is not asked for yet."]);
          return;
        }
      } catch (failure) {
        if (failure instanceof NoAnswer) { setChecked(null); setUnasked(failure.message); return; }
        setProblems(failure instanceof Mismatch ? failure.problems : ["Nothing was signed: what would be signed cannot be checked."]);
        return;
      }
      const passkey = fresh.passkey;
      if (!passkey) { setProblems(["This payment asks for no passkey that this page can check, so nothing is signed."]); return; }
      const assertion = await signDigest(passkey.digest, passkey.rpId, passkey.credentialId);
      // What the signature covers, which the receipt is held to, here and on the payment's own page.
      remember(intentId, { ...asked, signed: { to: checkout.descriptor.recipient.address, feeAtoms: payment.fee!.atoms } });
      // From here on an approval exists. No second approval is ever asked for; the status is only read.
      setAttempted(true);
      earlier.keep({ ledger: payload.expiresLedger, intent: intentId });
      // The payment's own page keeps it too, so that a reload there does not ask for a second one.
      rememberApproval({ id: intentId, to: checkout.descriptor.recipient.address, liveUntil: payment.expiresAt });
      kept.current = { signatures: [{ address: passkey.address, passkey: assertion }] };
      try {
        await api("authorisePayment", { params: { id: intentId }, body: kept.current, key: crypto.randomUUID() });
      } catch (failure) {
        // The payment's own state says the rest.
        if (isRise(failure)) return;
        if (!(failure instanceof ApiFailure && failure.code === "PAYMENT_STATE")) throw failure;
      }
      try {
        const submitted = await api("submitPayment", { params: { id: intentId }, body: {}, key: crypto.randomUUID() });
        setPayment(submitted);
      } catch (failure) {
        if (isRise(failure)) return;
        // Still pending is the status screen's to say; any other loss is uncertain and stays "Still checking".
        if (!(failure instanceof ApiFailure && failure.code === "PAYMENT_PENDING")) setError(failure);
      }
    } catch (failure) {
      setError(failure);
    } finally {
      busy.current = false;
    }
  }

  async function sendApproved(): Promise<void> {
    if (sending || !intentId) return;
    setSending(true); setError(null);
    try {
      if (kept.current && payment?.next.includes("SIGN")) {
        try {
          await api("authorisePayment", { params: { id: intentId }, body: kept.current, key: crypto.randomUUID() });
        } catch (failure) {
          // Taken on an earlier try after all: go on to send it.
          if (!(failure instanceof ApiFailure && failure.code === "PAYMENT_STATE")) throw failure;
        }
      }
      const submitted = await api("submitPayment", { params: { id: intentId }, body: {}, key: crypto.randomUUID() });
      setPayment(submitted);
    } catch (failure) {
      if (!isRise(failure) && !(failure instanceof ApiFailure && failure.code === "PAYMENT_PENDING")) setError(failure);
    } finally {
      setSending(false);
    }
  }

  const closedFailed = !!payment?.closed && ["FAILED", "CANCELLED", "EXPIRED"].includes(payment.state);

  if (paid && payment) {
    return (
      <Section title="Paid">
        <PaymentStatusBox><StatusTag status="confirmed" label="Paid" /><p>The invoice reads paid and this payment is confirmed with the signed recipient, asset and amount.</p></PaymentStatusBox>
        <Facts items={[
          ["Amount", amountText(checkout.assetId, payment.amountAtoms)],
          ["To", <FullAddress address={checkout.descriptor.recipient.address} />],
          ["From", <><FullAddress address={payment.source.address} /><span className="muted">Your Sync account</span></>],
          ...(payment.fee ? [["Network fee", amountText(ASSET_IDS[payment.fee.asset], payment.fee.atoms)] as const] : []),
          ["Network", "Stellar testnet"],
          ...(payment.txHash ? [["Transaction", <TxLink hash={payment.txHash} />] as const] : []),
          ["Invoice", `#${checkout.number}`],
          ["Business", <BusinessName name={checkout.businessName} />],
        ]} />
        <p className="muted">Keep the transaction hash as your receipt. Names are not signed; the amount, asset and addresses are.</p>
      </Section>
    );
  }

  if (verdict && !verdict.paid && payment?.state === "CONFIRMED") {
    return (
      <Section title="Needs a look">
        <Notice tone="warn">
          <strong>This payment is confirmed, but it does not count as paid here.</strong>
          <ul>{verdict.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
        <PaymentStatusBox><StatusTag status="unknown" label="Needs a look" /><p>Do not pay again from this page. Contact the business with your transaction hash.</p></PaymentStatusBox>
      </Section>
    );
  }

  if (rose && payment) {
    return (
      <Section title="Pay this invoice">
        <Notice tone="warn">
          <p><strong>The network fee rose.</strong> {payment.fee ? `The price you were given, ${money(payment.fee)}, no longer covers it.` : ""} This payment was not sent.</p>
          {/* While the old one could still be carried out, paying again is not offered. */}
          {!payment.closed ? <p>A new price can be fetched once this one is over. This page updates by itself.</p>
            : earlier.held ? null : <Pill kind="pri" disabled={pay.busy || !online} onClick={newPrice}>Get the new price</Pill>}
        </Notice>
        {payment.closed && earlier.held && <Waiting earlier={earlier} />}
      </Section>
    );
  }

  // Nothing was signed and the payment is over: its hold lapsed, or it was released. A new attempt has its own ID.
  if (intentId && !attempted && payment?.id === intentId && ["FAILED", "CANCELLED", "EXPIRED"].includes(payment.state)) {
    return (
      <Section title="Pay this invoice">
        <Notice tone="warn">
          <p><strong>This payment ran out before it was approved.</strong> Nothing was signed or sent.</p>
          {/* While what was handed out to sign could still be used, a new one is not offered. */}
          {payment.closed && earlier.held ? null : payment.closed
            ? <Pill kind="pri" disabled={pay.busy || !online} onClick={() => { tries.current += 1; reset(); }}>Start again</Pill>
            : <p>A new one can be started once this one is over. This page updates by itself.</p>}
        </Notice>
        {payment.closed && earlier.held && <Waiting earlier={earlier} />}
      </Section>
    );
  }

  if (attempted) {
    return (
      <Section title="Paying this invoice">
        <PaymentStatusBox>
          <StatusTag status="unknown" label="Still checking" />
          <p>Your approval may have been sent. It is not paid until a verified receipt is recorded. Do not pay again from this page; this checks by itself.</p>
        </PaymentStatusBox>
        {/* That it is over is the server's word; a new one waits for the network's. */}
        {closedFailed && payment && (earlier.held ? <Waiting earlier={earlier} /> : (
          <Notice tone="warn">
            <strong>The payment did not go through and can no longer happen. Nothing moved.</strong> You can start a new payment.
            <div className="actions"><Pill kind="pri" onClick={reset}>Start a new payment</Pill></div>
          </Notice>
        ))}
        {!closedFailed && (payment?.next.includes("SUBMIT") || (payment?.next.includes("SIGN") && kept.current)) && (
          <div className="actions"><button type="button" disabled={sending || !online} onClick={() => void sendApproved()}>{sending ? "Sending…" : payment.next.includes("SUBMIT") ? "Send the approved payment" : "Send it again"}</button></div>
        )}
        {!closedFailed && (
          <div className="actions"><button type="button" onClick={() => setTick((t) => t + 1)}>Check again</button></div>
        )}
        <Failure error={error} what="This payment" />
        {payment && (
          <p className="muted">Reference <code>{payment.id}</code></p>
        )}
      </Section>
    );
  }

  return (
    <Section title="Pay this invoice">
      <p>{STRANGER_WARNING}</p>
      {!online && <Notice tone="warn">You are offline. Nothing can be started until the connection is back.</Notice>}
      <Failure error={balances.error} what="Your account" />
      {balances.loading && !balances.data && <p className="muted" role="status">Reading your account…</p>}
      {!!balances.error && <button type="button" onClick={balances.reload}>Try again</button>}
      {balances.data && !account && (
        <Notice tone="warn">Your Sync account cannot be checked yet, so nothing is signed here. <a className="link" href="#/wallet">Open your Wallet</a> to see its state.</Notice>
      )}
      {liveProblems.length > 0 && (
        <Notice tone="error">
          <strong>Do not pay this invoice from here.</strong> Its details changed or no longer match what the business signed.
          <ul>{liveProblems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      {!intentId ? (
        earlier.held ? <Waiting earlier={earlier} /> : !account || liveProblems.length > 0 ? null : <form className="pay-box" onSubmit={start} noValidate>
          <AssetChoice legend="Pay the network fee in" name="invoice-fee" value={feeMode} onChange={setFeeMode} />
          <p className="muted">Most you will pay in fees: {FEE_LIMIT[feeMode]} {feeMode}. You see the exact fee and who is paid before you approve.</p>
          <Failure error={pay.error} what="Starting the payment" />
          {problems.length > 0 && <Notice tone="error"><strong>Signing is blocked. Nothing was signed or sent.</strong><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
          <Pill type="submit" kind="pri" icon="key" disabled={pay.busy || !online}>
            {pay.busy ? "Starting…" : `Pay ${amountText(checkout.assetId, checkout.amountAtoms)} from your account`}
          </Pill>
        </form>
      ) : (
        <>
          <PaymentStatusBox>
            {checked && payload && problems.length === 0
              ? <><StatusTag status="pending" label="Review before signing" /><p>Nothing has been signed or sent yet. What will be signed is checked against this invoice.</p></>
              : <><StatusTag status="pending" label="Preparing" /><p>Getting the exact fee and what your passkey would sign. Nothing has been signed or sent yet.</p></>}
          </PaymentStatusBox>
          <Failure error={error ?? pay.error ?? balances.error} what="This payment" />
          <Countdown until={heldUntil}>{(left) => <p className="muted">{left === "0:00" ? "The hold on this invoice has run out, so somebody else may start paying it." : `The invoice is held for you for about ${left} while you review.`}</p>}</Countdown>
          {problems.length > 0 && (
            <Notice tone="error">
              <strong>Signing is blocked. Nothing was signed or sent.</strong>
              <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
            </Notice>
          )}
          {unasked && (
            <Notice tone="warn">
              <p role="status">{unasked}</p>
              <div className="actions"><button type="button" onClick={() => setUnasked(null)}>Try again</button></div>
            </Notice>
          )}
          {payload && checked && payment && problems.length === 0 && liveProblems.length === 0 && !unasked && (
            <>
              <h3 className="sub">Covered by your signature</h3>
              <Facts items={[
                ["Amount", <strong>{amountText(checkout.assetId, payment.amountAtoms)}</strong>],
                ["To", <GroupedAddress address={payment.payee.address} />],
                ["Fee", payment.fee ? amountText(ASSET_IDS[payment.fee.asset], payment.fee.atoms) : "—"],
                ["From", "Your Sync account"],
              ]} />
              {asked?.before && payment.fee && (
                <Notice tone="warn">The network fee rose. Before: <strong>{money(asked.before)}</strong>. Now: <strong>{money(payment.fee)}</strong>. Nothing is signed until you approve this new price.</Notice>
              )}
              <ExactDetails>
                <p className="muted">Read from the authorization entry the server sent, checked here against the invoice and this account.</p>
                <Facts items={checked.signed.map(([label, value], at) => [label, <code key={`${label}-${at}`}>{value}</code>] as const)} />
              </ExactDetails>
              <h3 className="sub">Not signed</h3>
              <p className="muted">The business name is the server's word and is not verified or signed.</p>
              <Facts items={[["Business", <><bdi dir="auto">{plain(checkout.businessName)}</bdi> <span className="tag">not signed</span></>], ["Title", <><PlainText text={checkout.title} /> <span className="tag">not signed</span></>]]} />
              <div className="actions">
                <Pill kind="pri" icon="key" disabled={busy.current || !online || liveProblems.length > 0 || payment.next.length === 0} onClick={() => void approve()}>
                  Approve with passkey
                </Pill>
              </div>
            </>
          )}
          {!payload && !problems.length && !unasked && <p className="muted" role="status">Checking the exact request…</p>}
          <div className="actions"><button type="button" onClick={() => setTick((t) => t + 1)}>Check again</button></div>
          <p className="muted">Reference <code>{intentId}</code></p>
        </>
      )}
    </Section>
  );
}

// ---- A guest paying from their own wallet ----

function GuestPay({ checkout, token, earlier }: { checkout: CheckoutDto; token: string; earlier: Earlier }) {
  // What this tab sent before a reload: it is followed up, never sent again.
  const [before] = useState(() => sentFor(checkout.descriptorHash));
  const [adapter, setAdapter] = useState<WalletAdapter | null>(null);
  const [address, setAddress] = useState<string | null>(before?.from ?? null);
  const [walletError, setWalletError] = useState<WalletError | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [guestPayment, setGuestPayment] = useState<GuestPaymentDto | null>(null);
  const [details, setDetails] = useState<GuestTxDetails | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [signedNotice, setSignedNotice] = useState(false);
  const [sentHash, setSentHash] = useState<string | null>(before?.txHash ?? null);
  const [status, setStatus] = useState<GuestStatusDto | null>(null);
  const [verdict, setVerdict] = useState<Awaited<ReturnType<typeof verifyGuestStatus>> | null>(null);
  const [signing, setSigning] = useState(false);
  const [tick, setTick] = useState(0);
  const pay = useAction();
  const online = useOnline();
  const busy = useRef(false);
  const attemptKey = useRef<string | null>(before ? guestAttemptKey(checkout.descriptorHash) : null);
  // The signed bytes stay in this page's memory, to hand over again if the server never got them.
  const signed = useRef<string | null>(null);

  const connect = async () => {
    setWalletError(null); setConnecting(true);
    try {
      const loaded = await loadWallet();
      const found = await connectTestnet(loaded);
      setAdapter(loaded); setAddress(found); setError(null);
    } catch (failure) {
      setWalletError(failure instanceof WalletError ? failure : new WalletError("UNAVAILABLE"));
    } finally { setConnecting(false); }
  };

  const start = (event: FormEvent) => {
    event.preventDefault();
    if (pay.busy || !address || !online || earlier.held) return;
    setError(null); setProblems([]); setDetails(null); setGuestPayment(null); setSignedNotice(false);
    const key = guestAttemptKey(checkout.descriptorHash);
    attemptKey.current = key;
    void pay.run(["guestPay", checkout.descriptorHash, address], async (k) => {
      const made = await invoiceApi("guestPayCheckout", { body: { checkoutToken: token, from: address, attemptKey: key }, key: k });
      // The browser decodes the transaction and checks it against the signed invoice before showing a Sign button.
      const checked = await checkGuestPayment(made, checkout, address, Date.now());
      if (checked.problems.length || !checked.details) {
        setProblems(checked.problems.length ? checked.problems : ["The transaction cannot be checked."]);
        setGuestPayment(null); setDetails(null);
        return;
      }
      setGuestPayment(made); setDetails(checked.details);
    });
  };

  async function signAndSend(): Promise<void> {
    if (busy.current || !adapter || !address || !guestPayment || !online) return;
    busy.current = true; setSigning(true); setError(null); setProblems([]);
    try {
      // Checked again at the moment of signing; a transaction that expired or changed is never handed to the wallet.
      const again = await checkGuestPayment(guestPayment, checkout, address, Date.now());
      if (again.problems.length) { setProblems(again.problems); return; }
      try {
        if (await approvalStillUsable(checkout.descriptorHash)) {
          earlier.recheck();
          setProblems(["An earlier approval or signature of this invoice can still be used, so another is not asked for yet."]);
          return;
        }
      } catch (failure) {
        if (failure instanceof NoAnswer) {
          earlier.recheck();
          setProblems([failure.message]);
          return;
        }
        throw failure;
      }
      let signedXdr: string;
      try {
        signedXdr = await adapter.signTransaction(guestPayment.xdr, address);
      } catch (failure) {
        setWalletError(failure instanceof WalletError ? failure : new WalletError("REFUSED"));
        return;
      }
      // What the wallet returned must still be the exact transaction that was checked.
      const after = await checkSignedGuestTx(signedXdr, guestPayment, checkout, address, Date.now());
      if (after.problems.length) {
        setProblems(["Your wallet returned something other than the payment that was checked. Nothing was submitted.", ...after.problems]);
        setGuestPayment(null); setDetails(null);
        return;
      }
      setSignedNotice(true);
      signed.current = signedXdr;
      // Kept before it is handed over: from here on only the hash says what happened.
      rememberSent(checkout.descriptorHash, { from: address, txHash: guestPayment.txHash });
      earlier.keep({ until: Date.parse(guestPayment.validUntil) });
      setSentHash(guestPayment.txHash);
      await handOver();
    } catch (failure) {
      setError(failure);
    } finally {
      busy.current = false; setSigning(false);
    }
  }

  /** Gives the service the signed transaction. The same bytes again are the same payment, never a second one. */
  async function handOver(): Promise<void> {
    const xdr = signed.current;
    const key = attemptKey.current;
    if (!xdr || !key) return;
    setError(null);
    try {
      setStatus(await invoiceApi("guestSubmitCheckout", { body: { checkoutToken: token, attemptKey: key, signedXdr: xdr } }));
    } catch (failure) {
      // It may have arrived all the same; the status check decides.
      setError(failure);
    }
    setTick((t) => t + 1);
  }

  // Nothing more can change: a receipt is in, or the ledger says it came to nothing.
  const terminal = !!status && (status.status === "FAILED" || status.status === "EXPIRED" || (status.status === "CONFIRMED" && status.receipt !== null));

  // After signing, only read the verified status. Nothing here can sign or send again.
  useEffect(() => {
    if (!sentHash || !address || !attemptKey.current) return;
    let stop = false;
    const key = attemptKey.current;
    const read = async () => {
      try {
        const next = await invoiceApi("guestCheckoutStatus", { body: { checkoutToken: token, attemptKey: key } });
        if (stop) return;
        setStatus(next);
        const v = await verifyGuestStatus(next, checkout, sentHash, address);
        if (!stop) setVerdict(v);
      } catch (failure) {
        if (!stop && !(failure instanceof ApiFailure)) setError(failure);
      }
    };
    void read();
    const timer = setInterval(() => { if (!stop && !terminal) void read(); }, 2500);
    return () => { stop = true; clearInterval(timer); };
  }, [sentHash, address, token, checkout, tick, terminal]);

  const retry = () => {
    setGuestPayment(null); setDetails(null); setProblems([]); setError(null); setSentHash(null); setStatus(null); setVerdict(null);
    setSignedNotice(false); attemptKey.current = null; signed.current = null; forgetGuestAttemptKey(checkout.descriptorHash); forgetSent(checkout.descriptorHash); pay.clear();
    if (!adapter) setAddress(null);
  };

  if (sentHash) {
    return (
      <Section title="Paying this invoice">
        {verdict?.paid && verdict.receipt ? (
          <>
            <PaymentStatusBox><StatusTag status="confirmed" label="Paid" /><p>What the ledger shows: this payment settled the invoice's signed address, asset and amount.</p></PaymentStatusBox>
            <Facts items={[
              ["Amount paid", amountText(verdict.receipt.assetId, verdict.receipt.amountAtoms)],
              ["From", <FullAddress address={verdict.receipt.fromAddress} />],
              ["To", <FullAddress address={verdict.receipt.toAddress} />],
              ["Network", "Stellar testnet"],
              ["Ledger", String(verdict.receipt.ledger)],
              ["Paid at", dateTime(verdict.receipt.paidAt)],
              ["Transaction", <><TxLink hash={sentHash} /><span className="muted">Keep this transaction hash as your receipt.</span></>],
              ["Reference", <code>{checkout.reference}</code>],
              ["Business", <BusinessName name={checkout.businessName} />],
            ]} />
          </>
        ) : verdict && status?.status === "CONFIRMED" && verdict.problems.length > 0 ? (
          <Notice tone="warn">
            <strong>This transaction is confirmed, but it does not pay this invoice.</strong> Do not pay again from this page; contact the business with your transaction hash.
            <ul>{verdict.problems.map((p) => <li key={p}>{p}</li>)}</ul>
            {verdict.receipt?.exception && <p>The ledger receipt records: {EXCEPTION_LABEL[verdict.receipt.exception]}. The business has to review it.</p>}
            <p>Transaction <code>{sentHash}</code></p>
          </Notice>
        ) : status?.status === "FAILED" || status?.status === "EXPIRED" ? (
          <Notice tone="warn">
            <strong>{status.status === "FAILED" ? "The transaction failed on the ledger. Nothing moved." : "The payment expired before it landed."}</strong> {earlier.held ? null : <>You can start again with a new payment.
            <div className="actions"><Pill kind="pri" onClick={retry}>Start again</Pill></div></>}
          </Notice>
        ) : (
          <>
            <PaymentStatusBox>
              <StatusTag status="unknown" label="Still checking" />
              <p>{status && !status.sent ? "The server does not have your signed payment." : signedNotice ? "Your wallet signed, and the signed payment was handed over to be sent. It is not paid until a verified receipt is recorded." : "Checking the payment."} Do not pay again from this page; this checks by itself.</p>
            </PaymentStatusBox>
            {status && !status.sent && signed.current && <div className="actions"><button type="button" disabled={!online} onClick={() => void handOver()}>Hand it over again</button></div>}
            {!terminal && <div className="actions"><button type="button" onClick={() => setTick((t) => t + 1)}>Check again</button></div>}
            <Failure error={error} what="The network" />
            <p className="muted">Transaction <code>{sentHash}</code> · Reference <code>{checkout.reference}</code></p>
          </>
        )}
        {earlier.held && (status?.status === "FAILED" || status?.status === "EXPIRED") && <Waiting earlier={earlier} guest />}
      </Section>
    );
  }

  return (
    <Section title="Pay with your own wallet">
      <p>{STRANGER_WARNING}</p>
      {!online && <Notice tone="warn">You are offline. Nothing can be started until the connection is back.</Notice>}
      {problems.length > 0 && (
        <Notice tone="error">
          <strong>The payment was not shown to your wallet.</strong> Nothing was signed or sent.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      {walletError && <Notice tone="warn">{WALLET_PROBLEM[walletError.reason]}</Notice>}
      <Failure error={error ?? pay.error} what="This payment" />
      {earlier.held ? <Waiting earlier={earlier} guest /> : !address ? (
        <div className="actions">
          <Pill kind="pri" icon="key" disabled={connecting || !online} onClick={() => void connect()}>{connecting ? "Asking your wallet…" : "Connect your testnet wallet"}</Pill>
          <p className="muted">Your wallet stays in charge of your key. This page never sees a seed phrase or private key.</p>
        </div>
      ) : !guestPayment || !details ? (
        <form className="pay-box" onSubmit={start} noValidate>
          <Facts items={[["Your wallet address", <FullAddress address={address} />], ["From", "Your own wallet"], ["Network", "Stellar testnet"]]} />
          <p className="muted">Paying asks your wallet to sign one transaction that sends exactly this amount of this asset to the signed address. The page decodes it and refuses if anything differs.</p>
          <Pill type="submit" kind="pri" icon="key" disabled={pay.busy || !online}>
            {pay.busy ? "Preparing the transaction…" : `Review paying ${amountText(checkout.assetId, checkout.amountAtoms)}`}
          </Pill>
        </form>
      ) : (
        <>
          <h3 className="sub">Check what your wallet will sign</h3>
          <p className="muted">Decoded here from the transaction the server prepared and compared with the signed invoice.</p>
          <Facts items={[
            ["Amount", <strong>{amountText(checkout.assetId, details.amountAtoms)}</strong>],
            ["Asset", assetName(checkout.assetId)],
            ["From", <GroupedAddress address={details.source} />],
            ["To", <GroupedAddress address={details.to} />],
            ["Network", "Stellar testnet"],
            ["Valid until", dateTime(details.validUntil)],
            ["Network fee, at most", amountText(ASSET_IDS.XLM, details.feeStroops)],
            ["Kind", details.kind === "PAYMENT" ? "Direct payment" : "Token transfer to a contract address"],
          ]} />
          <Countdown until={Date.parse(details.validUntil)}>{(left) => <p className="muted">{left === "0:00" ? "This has run out. Choose Not now and review a new one." : `The invoice is held for you for ${left} more. Sign within that time.`}</p>}</Countdown>
          <ExactDetails>
            <Facts items={[
              ["From", <FullAddress address={details.source} />],
              ["To", <FullAddress address={details.to} />],
              ["Memo", details.memoHash ? <code>{details.memoHash}</code> : "None: a transfer to a contract address cannot carry one. The server finds this payment by its transaction hash."],
              ["Transaction hash", <code>{guestPayment.txHash}</code>],
            ]} />
          </ExactDetails>
          <div className="actions">
            <Pill kind="pri" icon="key" disabled={signing || !online} onClick={() => void signAndSend()}>{signing ? "Waiting for your wallet…" : "Sign in your wallet"}</Pill>
            <button type="button" disabled={signing} onClick={() => { setGuestPayment(null); setDetails(null); setProblems([]); }}>Not now</button>
          </div>
        </>
      )}
    </Section>
  );
}
