/**
 * One swap: what was quoted, its approval and what became of it. No second approval is asked while an earlier one can
 * still land, and the passkey is only asked once the entry to be signed says exactly what is on screen.
 */
import { useEffect, useRef, useState } from "react";
import type { AuthorisePaymentRequest, SwapDto } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { NoAnswer } from "../../lib/chain-read.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { Mismatch, type Checked } from "../../lib/paymentCheck.ts";
import { money, outcomeOf } from "../../lib/payments.ts";
import { passkeyError, signDigest } from "../../lib/signing.ts";
import { checkSwap, swapAsked, swapProblems } from "../../lib/swaps.ts";
import { Facts, Failure, Notice, PageHeading, Pill, StatusTag, TxLink } from "../../ui/components.tsx";
import { OtherPasskey } from "../../ui/OtherPasskey.tsx";
import { SwapFailure } from "./Swap.tsx";
import { against, rateText, swapStatus } from "./words.ts";
import "../../styles/review.css";

const SIGNABLE = ["DRAFT", "QUOTED", "AWAITING_SIGNATURE"];
/** The server answers these only when nothing that was handed out to sign can still land. */
const OVER = ["PAYMENT_EXPIRED", "PAYMENT_CHANGED", "PAYMENT_REFUSED"];

export function SwapReview({ id }: { id: string }) {
  const read = useResource(`swap-${id}`, (signal) => api("swap", { params: { id }, signal }), 4000);
  // Kept across a failed re-read, so that an approval on the screen is not thrown away mid-way.
  const [swap, setSwap] = useState<SwapDto | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (read.data) setSwap(read.data); }, [read.data]);
  const now = useNow();

  if (!swap) {
    return (
      <>
        <PageHeading title="Swap" />
        {read.loading && <p className="muted" role="status">Reading the swap…</p>}
        <SwapFailure error={read.error} what="Reading the swap" />
        <p><a className="link" href="#/wallet/swap">Back to swaps</a></p>
      </>
    );
  }
  const { status, label, detail } = swapStatus(swap);
  const expired = !(Date.parse(swap.expiresAt) > now);
  const left = Math.max(0, Math.round((Date.parse(swap.expiresAt) - now) / 1000));
  const signable = SIGNABLE.includes(swap.state) && !swap.closed;
  const amount = (atoms: string, asset: SwapDto["sell"]) => money({ asset, atoms });
  return (
    <section className="review" aria-label="Swap">
      <PageHeading title={signable ? "Review the swap" : "Swap"} />
      <p><StatusTag status={status} label={label} /> <span className="muted">{detail}</span></p>
      <Failure error={read.error} what="Reading the latest state" />
      <p className="arrives">
        <span className="muted">{swap.receivedAtoms ? "You received" : "You receive at least"}</span>{" "}
        <strong>{amount(swap.receivedAtoms ?? swap.minOutputAtoms, swap.buy)}</strong>
      </p>
      <Facts items={[
        ["You give, exactly", amount(swap.amountAtoms, swap.sell)],
        ["Minimum received", amount(swap.minOutputAtoms, swap.buy)],
        ["Expected", <>{amount(swap.quotedOutputAtoms, swap.buy)} <span className="muted">not promised</span></>],
        ...(swap.fee ? [["Network fee, exactly", money(swap.fee)] as const] : []),
        ["Total leaving", <>{swap.totalLeaving.map((a) => <span className="leaving" key={a.asset}>{money(a)}</span>)}</>],
        ["Pool fee", "0.30%, already in the amounts above"],
        ["Quoted price", rateText(swap.price.quoted, swap.sell, swap.buy)],
        ["Reflector price", <>{rateText(swap.price.reflector, swap.sell, swap.buy)} <span className="muted">{against(swap.price.quoted, swap.price.reflector)}</span></>],
        ["Chainlink price", <>{rateText(swap.price.chainlink, swap.sell, swap.buy)} <span className="muted">{against(swap.price.quoted, swap.price.chainlink)}</span></>],
        ["Pool (Aquarius, testnet)", <code className="address">{swap.pool}</code>],
        ["Your account, gives and receives", <code className="address">{swap.account}</code>],
        ["Expires", <>{dateTime(swap.expiresAt)} {signable && <span className={expired ? "bad" : "muted"}>{expired ? "expired" : `${left} s left`}</span>}</>],
        ...(swap.txHash ? [["Transaction", <TxLink hash={swap.txHash} />] as const] : []),
      ]} />
      {(signable || busy) && !expired && <ApproveSwap swap={swap} onBusy={setBusy} onDone={read.reload} />}
      {signable && expired && !busy && <Notice tone="warn">This quote has expired. <a className="link" href="#/wallet/swap">Start again</a></Notice>}
      {swap.state === "SIGNED" && !busy && <SendSigned swap={swap} onDone={read.reload} />}
      <p><a className="link" href="#/wallet/swap">Back to swaps</a></p>
    </section>
  );
}

/** Approved but not known to be sent, for example after a lost answer or a reload: the same swap is sent, never another. */
function SendSigned({ swap, onDone }: { swap: SwapDto; onDone: () => void }) {
  const [error, setError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  const online = useOnline();
  async function send(): Promise<void> {
    setSending(true);
    setError(null);
    try {
      await api("submitSwap", { params: { id: swap.id }, body: {} });
    } catch (failure) {
      setError(failure);
    }
    setSending(false);
    onDone();
  }
  return (
    <>
      <SwapFailure error={error} what="Sending" />
      <div className="actions"><button type="button" disabled={sending || !online} onClick={() => void send()}>Send this same swap</button></div>
    </>
  );
}

type Phase = "review" | "signing" | "sending" | "uncertain" | "ended";

function ApproveSwap({ swap, onBusy, onDone }: { swap: SwapDto; onBusy: (busy: boolean) => void; onDone: () => void }) {
  const [phase, setPhase] = useState<Phase>("review");
  const [error, setError] = useState<unknown>(null);
  const [checked, setChecked] = useState<{ result: Checked | null; problems: string[] }>({ result: null, problems: [] });
  /** The node gave no answer, so what would be signed is not yet checked. */
  const [unasked, setUnasked] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  /** The passkey the member asked for in place of the one first offered. */
  const [picked, setPicked] = useState<string | null>(null);
  const approval = useRef<AuthorisePaymentRequest | null>(null);
  const busy = useRef(false);
  const online = useOnline();
  const asked = swapAsked(swap.id);
  const early = swapProblems(swap, asked);
  const balances = useResource("balances", (signal) => api("myBalances", { signal }));
  const list = useResource("swaps", (signal) => api("listSwaps", { signal }), 4000);
  // Asked for once: asking again returns the same request.
  const request = useResource(`swap-signing-${swap.id}-${picked ?? ""}`, async (signal) =>
    (early.length ? null : api("swapSigningPayload", { params: { id: swap.id }, body: picked ? { credentialId: picked } : {}, signal })));
  const other = list.data?.swaps.find((s) => s.id !== swap.id && ["pending", "open"].includes(outcomeOf(s)));

  const context = (at: number) => ({ swap, asked, account: balances.data?.account?.address ?? null, now: at });
  useEffect(() => {
    let live = true;
    setChecked({ result: null, problems: [] });
    setUnasked(null);
    if (!request.data || !balances.data) return;
    checkSwap(request.data, context(Date.now())).then(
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
  }, [request.data, balances.data, swap.fee?.atoms, swap.minOutputAtoms, swap.amountAtoms, again]);

  const problems = [...early, ...checked.problems];
  const blocked = !checked.result || problems.length > 0 || !list.data || !!other || !online || phase !== "review";

  async function send(): Promise<void> {
    const body = approval.current!;
    setPhase("sending");
    setError(null);
    try {
      try {
        await api("authoriseSwap", { params: { id: swap.id }, body });
      } catch (failure) {
        // Already taken on an earlier try: go on to send it.
        if (!(failure instanceof ApiFailure && failure.code === "PAYMENT_STATE")) throw failure;
      }
      await api("submitSwap", { params: { id: swap.id }, body: {} });
      onBusy(false);
      onDone();
    } catch (failure) {
      const code = failure instanceof ApiFailure ? failure.code : "";
      setError(failure);
      // Still being checked: the status above says so and refreshes itself.
      setPhase(OVER.includes(code) ? "ended" : "uncertain");
      onDone();
    }
  }

  async function approve(): Promise<void> {
    if (busy.current || blocked) return;
    busy.current = true;
    onBusy(true);
    try {
      setError(null);
      setUnasked(null);
      setPhase("signing");
      try {
        // Time may have passed: checked again at the moment of signing.
        const { passkey } = await checkSwap(request.data!, context(Date.now()));
        const { digest, rpId, credentialId, address } = passkey!;
        approval.current = { signatures: [{ address, passkey: await signDigest(digest, rpId, credentialId) }] };
      } catch (failure) {
        if (failure instanceof NoAnswer) { setChecked({ result: null, problems: [] }); setUnasked(failure.message); }
        else if (failure instanceof Mismatch) setChecked({ result: null, problems: failure.problems });
        else setError(failure);
        setPhase("review");
        onBusy(false);
        return;
      }
      await send();
    } finally {
      busy.current = false;
    }
  }

  async function cancel(): Promise<void> {
    try {
      await api("cancelSwap", { params: { id: swap.id }, body: {} });
      onDone();
    } catch (failure) {
      setError(failure);
    }
  }

  return (
    <>
      {checked.result && (
        <>
          <h2 className="sub">Covered by your signature</h2>
          <p className="muted unsigned-lead">Read from the request itself and checked against what you entered.</p>
          <Facts items={checked.result.signed.map(([name, value]) => [name, <code>{value}</code>] as const)} />
          <p className="muted unsigned-lead">The pool and the price sources are not part of the signature. The least amount above is.</p>
        </>
      )}
      {!checked.result && !problems.length && !unasked && !request.error && phase === "review" && <p className="muted" role="status">Checking the exact request…</p>}
      {unasked && (
        <Notice tone="warn">
          <p role="status">{unasked}</p>
          <div className="actions"><button type="button" onClick={() => setAgain((n) => n + 1)}>Try again</button></div>
        </Notice>
      )}
      <SwapFailure error={request.error} what="Preparing the approval" />
      <Failure error={balances.error ?? list.error} what="Checking the request" />
      {!!(request.error ?? balances.error) && <button type="button" onClick={() => { request.reload(); balances.reload(); }}>Try again</button>}
      {problems.length > 0 && <Notice tone="error"><strong>Signing is blocked.</strong><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      {other && phase === "review" && (
        <Notice tone="warn">Another swap is not settled yet. <a className="link" href={`#/wallet/swap/${other.id}`}>See that swap</a></Notice>
      )}
      {!online && <Notice tone="warn">You are offline. Nothing can be approved until the connection is back.</Notice>}
      <SwapFailure error={error} what={passkeyError(error) ? "Signing" : "Sending"} />
      {phase === "uncertain" ? (
        <Notice tone="warn">
          <p><StatusTag status="unknown" label="May still go through" /> The server did not confirm what happened. Do not swap again.</p>
          <div className="actions"><button type="button" disabled={!online} onClick={() => void send()}>Ask for the result of this same swap</button></div>
        </Notice>
      ) : phase !== "ended" && (
        <div className="actions">
          <Pill kind="pri" icon="key" disabled={blocked} onClick={() => void approve()}>
            {phase === "signing" ? "Waiting for passkey…" : phase === "sending" ? "Sending…" : "Approve swap with passkey"}
          </Pill>
          {phase === "review" && checked.result?.passkey && <OtherPasskey used={checked.result.passkey.credentialId} disabled={!online} onPick={setPicked} />}
          {phase === "review" && <button type="button" disabled={!online} onClick={() => void cancel()}>Cancel</button>}
        </div>
      )}
    </>
  );
}
