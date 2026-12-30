/**
 * Paying a checkout's invoice from another chain. The payer sends two calls with their own wallet on that chain; this
 * page reads them first, takes the transaction hash and then only follows. It reads Paid only when the invoice does,
 * with a receipt that matches the signed terms.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { ArrivalBurn, ArrivalQuote, ArrivalStatus, GuestLatestArrival } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { checkArrivalBurn, checkArrivalQuote, forgetArrival, newAttemptKey, SOURCE, trackArrival, trackedArrival, type ArrivalTerms, type TrackedArrival } from "../../lib/invoiceArrivals.ts";
import { amountText, assetCodeOf, checkoutReceipt, invoiceApi, verifyCheckout } from "../../lib/invoices.ts";
import type { CheckoutDto } from "@sync-stellar/invoices/wire";
import { useAction, useNow, useResource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { isAddress } from "../../lib/asset-groups-params.ts";
import { Facts, Failure, Field, Notice, Pill, Section, StatusTag } from "../../ui/components.tsx";

/** The server's reasons for not offering it, in words. */
const REASONS: Record<string, string> = {
  CCTP_ROUTE_DISABLED: "Paying from another chain is switched off on this server.",
  CCTP_BLOCKED_PROVIDER: "Paying from that chain is not available.",
  CCTP_UNSUPPORTED_TOKEN: "Paying with that token is not available.",
  INVOICE_PAYING: "A payment of this invoice from another chain is already under way.",
  INTENT_EXPIRING: "This invoice expires too soon for money to arrive from another chain.",
  // The server says no more than this about which of the two it was.
  ACCOUNT_NOT_VERIFIED: "An account this needs could not be confirmed: the business's receiving address, or the one money would come back to. Both must exist and be able to hold USDC.",
  BURN_ALREADY_ISSUED: "The calls for this payment were already given out once.",
};

/**
 * Why this page will not ask about an offer, or null. It can check calls for one token on one chain, paying a USDC
 * invoice, so anything else is turned away before the server is asked for anything.
 */
function unsupported(offer: NonNullable<CheckoutDto["arrivals"]>, assetId: string): string | null {
  if (offer.sourceDomain !== SOURCE.domain) return "The server offers a source chain other than Arc testnet. This page cannot check that, so send nothing from another chain.";
  if (offer.sourceToken.toLowerCase() !== SOURCE.usdc) return "The server offers a token other than USDC on Arc testnet. This page cannot check that, so send nothing from another chain.";
  return assetCodeOf(assetId) === "USDC" ? null : "Only a USDC invoice can be paid from another chain.";
}

const minutes = (n: number): string => (n === 1 ? "1 minute" : `${n} minutes`);

const LABEL: Record<ArrivalStatus["state"], string> = {
  READY: "Waiting for your burn", AWAITING_SOURCE: "Waiting for your burn",
  BRIDGING: "On its way", AWAITING_ATTESTATION: "On its way", DESTINATION_PENDING: "On its way",
  CREDITED: "Arrived, not yet recorded on the invoice", RECOVERY_NEEDED: "Cannot pay, coming back", RECOVERED: "Came back",
  PAID_WITHOUT_CREDIT: "Reached the business, invoice not paid", SOURCE_REJECTED: "That transaction was not accepted",
};

export function OtherChain({ checkout, token, member, onUnderway, onRefused }: {
  checkout: CheckoutDto;
  token: string;
  member: boolean;
  /** True while money may be moving from another chain, so that no second way of paying is offered beside it. */
  onUnderway: (underway: boolean) => void;
  /** The server said no before any money could move: the invoice may have closed since it was read. */
  onRefused: () => Promise<void>;
}) {
  const hash = checkout.descriptorHash;
  const offer = checkout.arrivals ?? null;
  const [tracked, setTracked] = useState<TrackedArrival | null>(() => trackedArrival(hash));
  const [refund, setRefund] = useState("");
  const [quote, setQuote] = useState<ArrivalQuote | null>(null);
  const [burn, setBurn] = useState<ArrivalBurn | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [status, setStatus] = useState<ArrivalStatus | null>(null);
  const [live, setLive] = useState<CheckoutDto>(checkout);
  const [txHash, setTxHash] = useState("");
  const [tick, setTick] = useState(0);
  const [elsewhere, setElsewhere] = useState<GuestLatestArrival["arrival"]>(null);
  const attempt = useRef<string | null>(null);
  const balances = useResource(`arrival-balances-${member}`, async (signal) => (member ? api("myBalances", { signal }) : null));
  const action = useAction();
  const online = useOnline();
  const now = useNow(1000);
  const account = balances.data?.account?.address ?? null;
  const recovery = member ? account : refund.trim();
  // A guest's own G address, checksum and all: money that comes back has nowhere else to go.
  const usable = !!recovery && (member || (recovery.startsWith("G") && isAddress(recovery)));
  const turnedAway = offer ? unsupported(offer, checkout.assetId) : null;
  const terms: ArrivalTerms = {
    // The signed receiving address, never the unsigned copy beside it.
    assetId: checkout.assetId, amountAtoms: checkout.amountAtoms, reference: checkout.reference, payee: checkout.descriptor.recipient.address,
    recovery: recovery ?? "", invoiceExpiresAt: Math.floor(Date.parse(checkout.expiresAt) / 1000), maxHours: offer?.maxHours ?? 0,
  };

  const forget = () => {
    forgetArrival(hash);
    attempt.current = null;
    setTracked(null); setQuote(null); setBurn(null); setProblems([]); setStatus(null); setTxHash(""); action.clear();
  };

  // Before the screen is painted, so the other way of paying is never drawn beside money that may be moving.
  useLayoutEffect(() => { onUnderway(tracked !== null); }, [tracked, onUnderway]);

  // A transfer started before a reload or on another device. A member's own is followed; a guest without this tab's key
  // is told only that there is one.
  useEffect(() => {
    // Only a USDC invoice can be paid that way.
    if (tracked || assetCodeOf(checkout.assetId) !== "USDC") return;
    let stop = false;
    void (async () => {
      try {
        if (member) {
          const found = (await api("latestArrival", { body: { checkoutToken: token } })).arrival;
          if (!stop && found && !["READY", "RECOVERED"].includes(found.state)) setTracked({ id: found.id, attemptKey: null });
        } else {
          const found = (await api("guestLatestArrival", { body: { checkoutToken: token } })).arrival;
          if (!stop && found && !["READY", "RECOVERED", "SOURCE_REJECTED"].includes(found.state)) setElsewhere(found);
        }
      } catch { /* nothing to follow, or a server without the route */ }
    })();
    return () => { stop = true; };
    // Asked once for this link: afterwards this page knows what it started itself.
  }, [token, member, checkout.assetId]);

  // Follow the money and the invoice. Only reads: nothing is sent from here.
  useEffect(() => {
    if (!tracked) return;
    let stop = false;
    const read = async () => {
      try {
        const next = tracked.attemptKey === null
          ? await api("arrival", { params: { id: tracked.id } })
          : await api("guestArrival", { body: { checkoutToken: token, attemptKey: tracked.attemptKey, id: tracked.id } });
        if (!stop) setStatus(next);
      } catch { /* the next poll tries again; the last answer stays */ }
      try {
        const fresh = await invoiceApi("checkout", { body: { checkoutToken: token } });
        const verified = await verifyCheckout(fresh);
        if (!stop && fresh.descriptorHash === hash && verified.problems.length === 0) setLive(fresh);
      } catch { /* as above */ }
    };
    void read();
    const timer = setInterval(() => void read(), 5000);
    return () => { stop = true; clearInterval(timer); };
  }, [tracked, token, hash, tick]);

  const ask = (event: FormEvent) => {
    event.preventDefault();
    if (!offer || turnedAway || !recovery || !usable || action.busy || !online) return;
    setProblems([]); setQuote(null);
    const attemptKey = member ? null : (attempt.current ??= newAttemptKey());
    void action.run(["arrivalQuote", hash, recovery], async (key) => {
      const route = { sourceDomain: offer.sourceDomain, sourceToken: offer.sourceToken };
      let made: ArrivalQuote;
      try {
        made = attemptKey === null
          ? await api("quoteArrival", { body: { kind: "INVOICE", ...route, invoice: token }, key })
          : await api("guestArrivalQuote", { body: { checkoutToken: token, attemptKey, ...route, refundAddress: recovery }, key });
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.refused) void onRefused();
        throw failure;
      }
      if (!made.canBurn) void onRefused();
      const found = made.canBurn ? await checkArrivalQuote(made, terms, Date.now()) : [];
      setProblems(found);
      setQuote(made);
    });
  };

  const showCalls = () => {
    if (!quote?.id) return;
    const id = quote.id;
    const attemptKey = attempt.current;
    void action.run(["arrivalBurn", id], async (key) => {
      // Followed from here on: once the calls are out, money may move whatever happens to this page.
      trackArrival(hash, { id, attemptKey });
      let calls: ArrivalBurn;
      try {
        calls = attemptKey === null
          ? await api("arrivalBurn", { params: { id }, body: {}, key })
          : await api("guestArrivalBurn", { body: { checkoutToken: token, attemptKey, id }, key });
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.refused && failure.field !== "BURN_ALREADY_ISSUED") { forgetArrival(hash); void onRefused(); }
        else setTracked({ id, attemptKey });
        throw failure;
      }
      const found = await checkArrivalBurn(calls, quote, terms, Date.now());
      if (found.length) { forgetArrival(hash); setProblems(found); return; }
      setBurn(calls);
      setTracked({ id, attemptKey });
    });
  };

  const report = (event: FormEvent) => {
    event.preventDefault();
    const sent = txHash.trim();
    if (!tracked || !/^0x[0-9a-fA-F]{64}$/.test(sent)) return;
    void action.run(["arrivalSource", tracked.id, sent], async (key) => {
      if (tracked.attemptKey === null) await api("arrivalSource", { params: { id: tracked.id }, body: { txHash: sent }, key });
      else await api("guestArrivalSource", { body: { checkoutToken: token, attemptKey: tracked.attemptKey, id: tracked.id, txHash: sent }, key });
      setBurn(null); setTxHash(""); setTick((t) => t + 1);
    });
  };

  const amount = amountText(checkout.assetId, checkout.amountAtoms);
  const sourceName = offer?.sourceName ?? "the other chain";
  const receipt = checkoutReceipt(live);

  if (tracked) {
    const byThis = !!receipt && !!status?.creditTxHash && receipt.txHash === status.creditTxHash;
    const expired = !!status?.expiresAt && status.expiresAt * 1000 <= now;
    const waiting = !status || ["READY", "AWAITING_SOURCE", "SOURCE_REJECTED"].includes(status.state);
    return (
      <Section title="Paying from another chain">
        <div className="pay-state" role="status">
          {receipt
            ? <><StatusTag status="confirmed" label="Paid" /><p>{byThis ? "Your money arrived and paid this invoice." : "The invoice is paid, but not by this payment. What this one sends comes back or is returned; see below."}</p></>
            : <><StatusTag status="unknown" label={status ? (waiting && expired ? "Time is over" : LABEL[status.state]) : burn ? "Waiting for your burn" : "Still checking"} />
              <p>{status && waiting && expired ? "Do not send now: money sent from here on cannot pay this invoice." : "Not paid. The invoice is paid only when the money has arrived and is confirmed."}</p></>}
        </div>
        {status?.outlook && <Notice tone="warn">{status.outlook}</Notice>}
        {burn && waiting && !expired && (
          <>
            <Notice tone="warn"><strong>Send each call once.</strong> First the approval, then the burn, from your own wallet on {sourceName}. Sending the burn twice sends the money twice.</Notice>
            <Facts items={[
              ["Chain ID", <code>{burn.chainId}</code>],
            ]} />
            {/* Boxes to copy from: a call's data is far too long to read down a page. */}
            {([["1. Approval, to", burn.approve.to], ["1. Approval, data", burn.approve.data], ["2. Burn, to", burn.burn.to], ["2. Burn, data", burn.burn.data]] as const).map(([label, value]) => (
              <Field key={label} label={label}>{(id) => <textarea id={id} className="arrival-call" readOnly rows={value.length > 100 ? 4 : 2} value={value} onFocus={(e) => e.target.select()} />}</Field>
            ))}
          </>
        )}
        {!burn && waiting && !expired && <Notice tone="warn">The calls are given out only once and are not kept. If you have sent the burn, give its hash below and do not send anything again. If you have not sent it, nothing has moved; a new payment can be started when this one's time is over.</Notice>}
        {waiting && (
          <form className="pay-box" onSubmit={report} noValidate>
            <Field label="Burn transaction hash" hint="The 0x hash of the second call, from your wallet.">{(id) => <input id={id} value={txHash} autoComplete="off" spellCheck={false} onChange={(e) => setTxHash(e.target.value)} />}</Field>
            <button type="submit" disabled={action.busy || !online || !/^0x[0-9a-fA-F]{64}$/.test(txHash.trim())}>Report it</button>
          </form>
        )}
        <Failure error={action.error} what="Paying from another chain" />
        {status && (
          <Facts items={[
            ["Amount", amount],
            ...(waiting ? [["From", `${sourceName}, your own wallet there`], ["Stellar address that receives it", <code className="address">{status.recipient}</code>]] as const : []),
            ...(status.expiresAt ? [[waiting ? "Send before" : "Open until", dateTime(new Date(status.expiresAt * 1000).toISOString())] as const] : []),
            ...(offer && waiting ? [["Takes", `About ${minutes(offer.minutes)} once sent`] as const] : []),
            ["Money that cannot pay goes back to", <code className="address">{status.recovery}</code>],
            ...status.sources.map((s) => ["Source transaction", <code className="address">{s.txHash}</code>] as const),
          ]} />
        )}
        <div className="actions">
          <button type="button" onClick={() => setTick((t) => t + 1)}>Check again</button>
          {(status?.state === "RECOVERED" || (status && waiting && expired && status.sources.length === 0)) && <button type="button" onClick={forget}>Start a new one</button>}
        </div>
      </Section>
    );
  }

  if (elsewhere) {
    return (
      <Section title="A transfer from another chain">
        <Notice tone="warn">
          <strong>Somebody holding this link has a transfer from another chain for this invoice: {LABEL[elsewhere.state].toLowerCase()}.</strong>{" "}
          If it was you, do not send it again; open the link in the tab you started it in to follow it. The invoice is not paid until it reads Paid.
        </Notice>
      </Section>
    );
  }

  // Switched off, or nothing that can be offered: nothing is shown, and no button that would do nothing.
  if (!offer || checkout.status !== "ISSUED") return null;
  if (turnedAway) {
    return (
      <Section title="Pay from another chain">
        <Notice tone="warn">{turnedAway}</Notice>
      </Section>
    );
  }

  const s = quote?.summary ?? null;
  return (
    <Section title="Pay from another chain">
      <p>Send {amount} from {offer.sourceName} with your own wallet there. It usually takes about {minutes(offer.minutes)} to arrive.</p>
      {problems.length > 0 && (
        <Notice tone="error">
          <strong>Do not send anything.</strong> What the server prepared does not match this invoice.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      {quote && !quote.canBurn && <Notice tone="warn">{REASONS[quote.reason ?? ""] ?? "Paying from another chain is not possible for this invoice right now."}</Notice>}
      {action.error instanceof ApiFailure && action.error.code === "ACCOUNT_NOT_VERIFIED"
        ? <Notice tone="warn">{REASONS.ACCOUNT_NOT_VERIFIED}</Notice>
        : <Failure error={action.error} what="Paying from another chain" />}
      {!(quote?.canBurn && s && problems.length === 0) ? (
        <form className="pay-box" onSubmit={ask} noValidate>
          {!member && (
            <Field label="Your Stellar address for money that comes back" hint="Your own G address that can hold USDC. It is not checked to be yours.">{(id) => (
              <input id={id} value={refund} autoComplete="off" spellCheck={false} onChange={(e) => { setRefund(e.target.value); attempt.current = null; setProblems([]); setQuote(null); }} />
            )}</Field>
          )}
          {!member && recovery && !usable && <Notice tone="warn">That is not a Stellar account address. It starts with G and has 56 characters; check that it was copied whole.</Notice>}
          {member && balances.data && !account && <Notice tone="warn">Your Sync account cannot be checked yet, so money could not come back to it.</Notice>}
          <button type="submit" disabled={action.busy || !online || !usable}>See what it would do</button>
        </form>
      ) : (
        <>
          <h3 className="sub">Read this before you send</h3>
          <Facts items={[
            ["From", `${offer.sourceName}, your own wallet there`],
            ["Exactly", <strong>{amount}</strong>],
            ["Stellar address that receives it", <code className="address">{s.recipientAddress}</code>],
            ["For", <code className="address">{s.payee}</code>],
            ["Takes", `About ${minutes(offer.minutes)}`],
            ["Send before", dateTime(new Date(quote.expiresAt! * 1000).toISOString())],
            ["After that, it goes back to", <code className="address">{s.recovery}</code>],
          ]} />
          {/* The server's own words about this transfer, every line, including what happens to late money. */}
          <ul className="arrival-lines">{s.lines.map((l) => <li key={l}>{l}</li>)}</ul>
          <p><strong>Nothing is held yet.</strong> Asking for the two calls holds this invoice's payment from another chain for you for up to {offer.maxHours} hours, whether or not you send them.</p>
          <ul>
            <li>The invoice is paid only when the money has arrived and is confirmed, not when you send it.</li>
            <li>Money that arrives after that time goes back to the address above.</li>
            <li>Send only once. A burn cannot be undone.</li>
            <li>If the business voids the invoice or it is paid another way before then, your money can still reach the business, which would have to return it.</li>
            <li>This page checks the calls and works out the receiving address from the invoice's terms. The server names who creates the contract there, and this page does not read what is deployed, so that the money reaches the business is the server's word.</li>
          </ul>
          <div className="actions">
            <Pill kind="pri" disabled={action.busy || !online} onClick={showCalls}>{action.busy ? "Preparing…" : "Show the two calls (once)"}</Pill>
            <button type="button" disabled={action.busy} onClick={() => { setQuote(null); }}>Not now</button>
          </div>
        </>
      )}
    </Section>
  );
}
