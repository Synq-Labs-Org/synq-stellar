/**
 * The page a pay link opens, for somebody with no account. It shows who is asking, how much and what for, and nothing
 * else. The words are checked against the link, and the wallet's transaction against the words, before it is asked.
 */
import { useEffect, useRef, useState } from "react";
import type { GuestStateDto, LinkTerms, PayLinkDto } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { explorerTx } from "../../lib/network.ts";
import { checkPayLinkTx, forgetPayLink, keepUnsettledLink, takePayLink, verifyPayLink } from "../../lib/pay-link.ts";
import { assetOf } from "../../lib/requests.ts";
import { amountOnly, dayAndTime } from "../../lib/splits.ts";
import { connectTestnet, loadWallet, WALLET_PROBLEM, WalletError } from "../../lib/walletAdapter.ts";
import { OrbFigure, Rows, Status } from "./parts.tsx";
import "./split.css";

export type GuestStage =
  | { at: "reading" | "bad" | "gone" | "off" }
  | { at: "open"; problem?: string }
  | { at: "wallet" | "sending" | "unsure" }
  | { at: "failed"; problem: string }
  | { at: "paid"; txHash: string; paidAt: string | null }
  | { at: "ended" };

export function GuestView({ terms, stage, onPay, onCancel, onCheck }: {
  terms: LinkTerms | null; stage: GuestStage; onPay: () => void; onCancel: () => void; onCheck: () => void;
}) {
  const name = terms?.askedBy.name ?? "";
  const unit = terms ? assetOf(terms.assetId) ?? "" : "";
  const amount = terms ? amountOnly(terms.amountAtoms) : "0";
  const shown = (
    <>
      {terms && <Rows items={[["To", <><bdi>{name}</bdi> <code>{terms.to}</code></>], ["Ask ends", new Date(terms.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" })]]} />}
    </>
  );
  return (
    <main className="split-guest" id="main">
      <header><strong>Sync</strong><span className="badge">Testnet</span></header>
      {stage.at === "reading" && <div className="split-mid"><Status>Reading the link.</Status></div>}
      {stage.at === "unsure" && !terms && <div className="split-mid"><Status tone="warn">This link couldn't be read just now.</Status><button type="button" className="pill" onClick={onCheck}>Try again</button></div>}
      {stage.at === "bad" && (
        <div className="split-mid"><h1>This link can't be used</h1><p className="split-fine">Nothing to pay here. Ask the person who sent it for a new one.</p></div>
      )}
      {stage.at === "gone" && (
        <div className="split-mid"><h1>Open the link again</h1><p className="split-fine">Use the link you were sent. If you already paid, it will say so. Don't pay twice.</p></div>
      )}
      {stage.at === "off" && (
        <div className="split-mid"><h1>Paying by link is off</h1><p className="split-fine">Nothing can be paid here right now. Ask the person who sent it.</p></div>
      )}
      {stage.at === "ended" && (
        <>
          <div className="split-mid">
            <p className="split-fine">Nothing to pay</p><h1>This ask has ended</h1>
            <OrbFigure amount="0" unit={unit} size={172} dim />
          </div>
          <p className="split-fine">It was paid, withdrawn or ran out.{name && ` Ask ${name}.`}</p>
        </>
      )}
      {terms && !["reading", "bad", "gone", "off", "ended"].includes(stage.at) && (
        <>
          <div className="split-mid">
            <p className="split-fine">{stage.at === "paid" ? <>Paid to <bdi>{name}</bdi></> : <><bdi>{name}</bdi> asks you for</>}</p>
            <h1><bdi>{terms.title}</bdi></h1>
            <OrbFigure amount={amount} unit={unit} size={172} />
            {stage.at === "paid"
              ? <Rows items={[["Paid", stage.paidAt ? dayAndTime(stage.paidAt) : "…"], ["Network", "Confirmed"]]} />
              : shown}
          </div>
          <div className="split-actions">
            {stage.at === "open" && (
              <>
                {stage.problem && <Status tone="warn">{stage.problem}</Status>}
                <button type="button" className="pill pill-pri" onClick={onPay}>Pay with a Stellar wallet</button>
                <a className="pill" href="#/">Make a free account</a>
                <p className="split-fine">This page shows only your part.</p>
              </>
            )}
            {stage.at === "wallet" && (
              <>
                <Status>Approve it in your wallet.</Status>
                <button type="button" className="pill" disabled>Waiting for your wallet</button>
                <button type="button" className="split-quiet" onClick={onCancel}>Cancel</button>
              </>
            )}
            {stage.at === "sending" && <><Status>Sending. Not paid until the network confirms it.</Status><button type="button" className="pill" disabled>Waiting for the network</button></>}
            {stage.at === "unsure" && <><Status tone="warn">Sent, not confirmed yet. Don't pay again.</Status><button type="button" className="pill" onClick={onCheck}>Check again</button></>}
            {stage.at === "failed" && <><Status tone="warn">{stage.problem}</Status><button type="button" className="pill pill-pri" onClick={onPay}>Try again</button></>}
            {stage.at === "paid" && (
              <>
                {explorerTx(stage.txHash) && <a className="pill" href={explorerTx(stage.txHash)!} target="_blank" rel="noreferrer">See it on the network</a>}
                <p className="split-fine">You can close this page.</p>
              </>
            )}
          </div>
        </>
      )}
    </main>
  );
}

const DID_NOT = "It didn't go through. Your money didn't move.";
/** What this browser keeps of its own payment, so that a reload looks it up and never pays twice. */
interface Kept { attemptKey: string; signed?: string }
const keptAt = (digest: string) => `sync.paylink.${digest.slice(0, 16)}`;
const readKept = (digest: string): Kept | null => {
  try { return JSON.parse(sessionStorage.getItem(keptAt(digest)) ?? "null") as Kept | null; } catch { return null; }
};
const writeKept = (digest: string, kept: Kept | null) => {
  try { if (kept) sessionStorage.setItem(keptAt(digest), JSON.stringify(kept)); else sessionStorage.removeItem(keptAt(digest)); } catch { /* a private window keeps nothing */ }
};
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function GuestPay() {
  const [link] = useState(() => takePayLink());
  const [terms, setTerms] = useState<LinkTerms | null>(null);
  const [stage, setStage] = useState<GuestStage>({ at: "reading" });
  const [round, setRound] = useState(0);
  const busy = useRef(false);
  const cancelled = useRef(0);
  useEffect(() => () => forgetPayLink(), []);

  const settle = (state: GuestStateDto): boolean => {
    if (!link) return true;
    if (state.state === "PAID" || state.state === "FAILED" || state.state === "EXPIRED") keepUnsettledLink(null);
    if (state.state === "PAID") setStage({ at: "paid", txHash: state.txHash, paidAt: null });
    else if (state.state === "FAILED" || state.state === "EXPIRED") { writeKept(link.digest, null); setStage({ at: "failed", problem: DID_NOT }); }
    else if (state.state === "NEEDS_A_LOOK") setStage({ at: "unsure" });
    else return false;
    return true;
  };

  /** Follows one's own payment. It never sends another. */
  async function follow(kept: Kept) {
    setStage({ at: "sending" });
    for (let i = 0; i < 40; i++) {
      try {
        // A hand-in that was refused or got no answer is looked up next, not given up on.
        if (i === 0 && kept.signed) {
          const handed = await api("payLinkSubmit", { body: { linkToken: link!.token, attemptKey: kept.attemptKey, signedXdr: kept.signed } }).catch(() => null);
          if (handed && settle(handed)) return;
        }
        else if (settle(await api("payLinkStatus", { body: { linkToken: link!.token, attemptKey: kept.attemptKey } }))) return;
      } catch { break; }
      await new Promise((r) => setTimeout(r, 3000));
    }
    setStage({ at: "unsure" });
  }

  useEffect(() => {
    if (!link) return setStage({ at: "gone" });
    let live = true;
    void (async () => {
      let found: PayLinkDto;
      try {
        found = await api("payLink", { body: { linkToken: link.token } });
      } catch (failure) {
        if (live) setStage(failure instanceof ApiFailure && failure.refused ? { at: "ended" } : { at: "unsure" });
        return;
      }
      const words = await verifyPayLink(found.terms, link.digest);
      if (!live) return;
      if (!words.terms) return setStage({ at: "bad" });
      setTerms(words.terms);
      const kept = readKept(link.digest);
      if (found.status === "PAID" && found.receipt) keepUnsettledLink(null);
      if (found.status === "PAID" && found.receipt) return setStage({ at: "paid", txHash: found.receipt.txHash, paidAt: found.receipt.paidAt });
      if (kept?.signed) return void follow(kept);
      if (found.status === "OFF") return setStage({ at: "off" });
      if (found.status === "CLOSED" || found.status === "EXPIRED" || found.status === "PAID") return setStage({ at: "ended" });
      setStage({ at: "open", ...(found.status === "HELD" && !kept ? { problem: "Somebody is paying this right now. If it isn't you, try again in a few minutes." } : {}) });
    })();
    return () => { live = false; };
  }, [round]);

  async function pay() {
    if (busy.current || !link || !terms) return;
    busy.current = true;
    const mine = ++cancelled.current;
    // After Cancel, nothing more of this try is shown or kept: a later try may already be further on.
    const dropped = () => cancelled.current !== mine;
    try {
      setStage({ at: "wallet" });
      const wallet = await loadWallet();
      const from = await connectTestnet(wallet);
      if (dropped()) return;
      const attemptKey = readKept(link.digest)?.attemptKey ?? randomKey();
      writeKept(link.digest, { attemptKey });
      const tx = await api("payLinkPrepare", { body: { linkToken: link.token, from, attemptKey } });
      const check = await checkPayLinkTx(tx, terms, from);
      if (dropped()) return;
      if (check.problems.length) return setStage({ at: "failed", problem: `Nothing was signed. ${check.problems[0]}` });
      const signed = await wallet.signTransaction(tx.xdr, from);
      if (dropped()) return;
      // What the wallet returned must still be the transaction that was checked.
      if ((await checkPayLinkTx({ ...tx, xdr: signed }, terms, from)).problems.length) {
        return setStage({ at: "failed", problem: "Your wallet signed something else. Nothing was sent, and your money didn't move." });
      }
      writeKept(link.digest, { attemptKey, signed });
      keepUnsettledLink(link);
      await follow({ attemptKey, signed });
    } catch (failure) {
      if (dropped()) return;
      const problem = failure instanceof WalletError ? WALLET_PROBLEM[failure.reason]
        : failure instanceof ApiFailure && failure.code === "REQUEST_PAYING" ? "Another payment of this is under way. Try again in a few minutes."
          : failure instanceof ApiFailure && failure.code === "REQUEST_NOT_PAYABLE" ? "This ask can't be paid any more." : DID_NOT;
      setStage({ at: "failed", problem });
    } finally {
      if (!dropped()) busy.current = false;
    }
  }

  return <GuestView terms={terms} stage={stage} onPay={() => void pay()}
    onCancel={() => { cancelled.current++; busy.current = false; setStage({ at: "open" }); }}
    onCheck={() => { const kept = link && readKept(link.digest); if (kept?.signed) void follow(kept); else setRound((n) => n + 1); }} />;
}
