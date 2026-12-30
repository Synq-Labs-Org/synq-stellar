/**
 * EURC leaving the member's own account: what will be signed, the passkey, then what the ledger says became of it.
 * An answer that did not arrive is looked up; this screen never prepares a second transfer for it.
 */
import { useEffect, useRef, useState } from "react";
import type { AccountSendDto } from "@sync-stellar/schemas";
import { approveAccountSend, prepareAccountSend, readAccountSend, type AskedSend } from "../../lib/accountSend.ts";
import { ApiFailure } from "../../lib/api.ts";
import { moneyText } from "../../lib/coins.ts";
import { Facts, Failure, Notice, Pill, TxLink } from "../../ui/components.tsx";

export interface EuroSendProps {
  asked: AskedSend;
  /** Who it goes to, as the screen before named them. */
  to: string;
  onBack: () => void;
  /** Stood in for in the stories. */
  calls?: { prepare: typeof prepareAccountSend; approve: typeof approveAccountSend; read: typeof readAccountSend };
}

/** The refusals a person can do something about, in words about euros. Each of them means nothing was built. */
function whyNot(error: unknown): string | null {
  if (!(error instanceof ApiFailure)) return null;
  if (error.code === "DESTINATION_MISSING") return "That account is not on the network yet, so it cannot take EURC.";
  if (error.field === "TRUSTLINE") return "That account does not take EURC yet. Its owner adds EURC to it first.";
  if (error.field === "SAME_ADDRESS") return "That is your own account, so nothing would move.";
  if (error.code === "MEMO_REQUIRED") return "That address asks for a memo, which this app cannot add, so the euros would be lost there.";
  if (error.code === "NOT_ENOUGH_FUNDS") return "You do not hold that much EURC.";
  return null;
}

const REAL = { prepare: prepareAccountSend, approve: approveAccountSend, read: readAccountSend };
const LOOK_AGAIN_MS = 4_000;

export function EuroSend({ asked, to, onBack, calls = REAL }: EuroSendProps) {
  const [send, setSend] = useState<AccountSendDto | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  /** Set once the passkey has answered: from then on the transfer may exist whatever this page heard. */
  const [signed, setSigned] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pressing = useRef(false);
  /** One preparation per try, however often the effect runs. */
  const preparing = useRef<{ attempt: number; made: Promise<AccountSendDto> } | null>(null);
  const amount = moneyText(asked.amountAtoms, "EURC");

  useEffect(() => {
    let here = true;
    setSend(null); setError(null); setSigned(false);
    if (preparing.current?.attempt !== attempt) preparing.current = { attempt, made: calls.prepare(asked, crypto.randomUUID()) };
    preparing.current.made.then((made) => { if (here) setSend(made); }, (e: unknown) => { if (here) setError(e); });
    return () => { here = false; };
  }, [attempt]);

  const waiting = !!send && (send.state === "PENDING" || send.state === "UNKNOWN" || (signed && send.state === "PREPARED"));
  const look = async () => {
    if (!send) return;
    try { setSend(await calls.read(send.id)); } catch { /* still not known */ }
  };
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(look, LOOK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [waiting, send]);

  async function approve(): Promise<void> {
    if (!send || pressing.current) return;
    pressing.current = true;
    setBusy(true); setError(null);
    try {
      const done = await calls.approve(send, asked);
      setSigned(true);
      setSend(done);
    } catch (e) {
      // A cancelled passkey and a refusal signed or sent nothing. Anything else may have, so it is looked up.
      if (e instanceof ApiFailure && !e.refused) setSigned(true);
      else setError(e);
    } finally {
      pressing.current = false;
      setBusy(false);
    }
  }

  const link = send?.transaction?.txHash ? <TxLink hash={send.transaction.txHash} /> : null;
  if (send?.state === "CONFIRMED") {
    return (
      <div className="send-step" role="status">
        <h2>Sent</h2>
        <p className="muted">{amount} to <bdi>{to}</bdi></p>
        {link}
        <Pill kind="pri" href="#/wallet">Done</Pill>
      </div>
    );
  }
  if (send?.state === "FAILED" || send?.state === "EXPIRED") {
    return (
      <div className="send-step">
        <Notice tone="warn">It didn't go through. Your money didn't move.</Notice>
        {link}
        <Pill kind="pri" onClick={() => setAttempt(attempt + 1)}>Try again</Pill>
        <button type="button" className="link" onClick={onBack}>Back</button>
      </div>
    );
  }
  // The wake sheet opens by itself. This send is over; another is prepared once the member asks, after the waking.
  if (error instanceof ApiFailure && error.code === "RESTORE_NEEDED") {
    return (
      <div className="send-step">
        <Notice tone="warn">Old data had to be woken first. Nothing was sent. Once it is awake, approve it again.</Notice>
        <Pill kind="pri" onClick={() => setAttempt(attempt + 1)}>Try again</Pill>
        <button type="button" className="link" onClick={onBack}>Back</button>
      </div>
    );
  }
  if (waiting) {
    return (
      <div className="send-step" role="status">
        <h2>We don't know yet</h2>
        <p className="muted">{amount} to <bdi>{to}</bdi> may have been sent. Do not send it again; this page looks it up.</p>
        {link}
        <Pill kind="sur" onClick={() => void look()}>Look again</Pill>
      </div>
    );
  }
  return (
    <div className="send-step">
      {send && <Facts items={[
        ["You send", amount],
        ["To", <><bdi>{to}</bdi> <code className="wrap">{send.destination}</code></>],
        ["Network fee", "Paid by Sync"],
        ["Network", "Stellar testnet"],
      ]} />}
      <p className="muted small">A transfer cannot be taken back.</p>
      {!send && !error && <p className="muted" role="status">Getting it ready…</p>}
      {whyNot(error) ? <Notice tone="error">{whyNot(error)} Nothing was sent.</Notice> : <Failure error={error} what="The transfer" />}
      <Pill kind="pri" disabled={!send || busy} onClick={() => void approve()}>{busy ? "Waiting for your passkey…" : "Send with passkey"}</Pill>
      <button type="button" className="link" disabled={busy} onClick={onBack}>Back</button>
    </div>
  );
}
