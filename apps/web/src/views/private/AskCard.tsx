/**
 * A private request in a chat, as each of the two sees it, and paying one. What it asks for is opened on this device from
 * the sealed words; "received" is said only after this device found the money.
 */
import { useContext, useEffect, useState, type ReactNode } from "react";
import type { BillDto, BillPartDto } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { paidTwice, amountOnly, dayAndTime } from "../../lib/splits.ts";
import type { PrivateClient } from "../../lib/private/client.ts";
import { ASK_WHO_SEES } from "../../lib/private/requests.ts";
import type { ActionView } from "../../lib/private/types.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { useKeptFocus } from "../split/focus.ts";
import { CardTotal, OrbFigure, Rows, Status } from "../split/parts.tsx";
import { ProofSheet } from "../proof/ProofSheet.tsx";
import { PrivateContext } from "./context.ts";
import { coinName } from "./format.ts";
import { failure } from "./words.ts";

export interface Words { atoms: bigint; asset: 1 | 2; title: string }
export interface AskActions { pay: () => void; decline: () => void; withdraw: () => void; lookAgain: () => void; prove: () => void }

export function AskCardView({ mine, name, state, words, twice, checking, sentAt, canProve, busy, actions, off = false }: {
  /** Whether the one looking made the request. */
  mine: boolean; name: string; state: BillPartDto["state"];
  /** Undefined while they are being opened; null where this device cannot read them. */
  words: Words | null | undefined;
  twice: string | null; checking: boolean; sentAt: string | null; canProve: boolean; busy: boolean; actions: AskActions;
  /** Paying privately is switched off on this server: no button for it. */
  off?: boolean;
}) {
  const open = state === "waiting" || state === "paying";
  const head = mine ? "You asked privately" : <><bdi>{name}</bdi> asks you privately</>;
  let line: ReactNode = null;
  if (mine) {
    if (open) line = <>Waiting for <bdi>{name}</bdi></>;
    else if (state === "sent") line = checking ? <><bdi>{name}</bdi> says sent. Looking for it. Checking on this device.</> : <><bdi>{name}</bdi> says sent. Not found yet.</>;
    else if (state === "paid") line = "Received";
    else if (state === "declined") line = <><bdi>{name}</bdi> said no. Nothing moved.</>;
  } else if (state === "sent") line = <>Sent{sentAt && `, ${dayAndTime(sentAt)}`}. <bdi>{name}</bdi>'s phone checks that it arrived.</>;
  else if (state === "paid") line = <><bdi>{name}</bdi> received it.</>;
  else if (state === "declined") line = "You said no. Nothing moved.";
  if (!line && !open && state !== "attention") line = state === "cancelled" ? "Withdrawn. Nothing moved." : state === "expired" ? "It ran out. Nothing moved." : "Marked paid outside Sync.";
  return (
    <article className="split-card" aria-label="Private request">
      <header>
        <div>
          <h2>{words ? <bdi>{words.title}</bdi> : words === null ? "Can't read this request" : "…"}</h2>
          <p>{head}</p>
        </div>
        <CardTotal amount={words ? amountOnly(words.atoms) : "…"} coin={words ? (words.asset === 2 ? "USDC" : "XLM") : null} />
      </header>
      {words === null && <p className="split-fine">One of you has new private words since. Ask again.</p>}
      {line && <p className="split-head"><span>{line}</span></p>}
      {twice && <Status tone="warn">{twice}</Status>}
      {!mine && open && <p className="split-fine">Hidden from outsiders</p>}
      {!mine && open && words && !off && <button type="button" className="pill pill-pri" disabled={busy} onClick={actions.pay}>Pay privately</button>}
      {!mine && open && off && <p className="split-fine">Paying privately is off on this server.</p>}
      {!mine && open && <button type="button" className="split-quiet" disabled={busy} onClick={actions.decline}>No</button>}
      {mine && open && <button type="button" className="split-quiet" disabled={busy} onClick={actions.withdraw}>Withdraw the ask</button>}
      {mine && state === "sent" && !checking && <button type="button" className="pill" onClick={actions.lookAgain}>Look again</button>}
      {canProve && <button type="button" className="pill" onClick={actions.prove}>Make a proof</button>}
    </article>
  );
}

export type PayStage = "review" | "short" | "proving" | "sending" | "sent" | "failed" | "unsure";
/** Where the wallet's "pay" action is, in the words of the sheet. */
export function payStage(action: ActionView | undefined, started: boolean, balance: bigint | null, atoms: bigint): PayStage {
  if (action && started) {
    if (action.step === "DONE") return "sent";
    if (action.step === "FAILED") return action.error?.code === "NOT_ENOUGH" ? "short" : "failed";
    if (action.error) return "unsure";
    return action.step === "PREPARING" || action.step === "PROVING" ? "proving" : "sending";
  }
  return balance !== null && balance < atoms ? "short" : "review";
}

export function PrivatePayView({ name, words, balance, stage, why, onPay, onCheck, onClose }: {
  name: string; words: Words; balance: bigint | null; stage: PayStage; why: string; onPay: () => void; onCheck: () => void; onClose: () => void;
}) {
  const amount = amountOnly(words.atoms);
  const coin = coinName(words.asset);
  const have = balance === null ? "…" : `${amountOnly(balance)} ${coin}`;
  const steps = [["Making the proof", "proving"], ["Sending", "sending"], ["Sent", "sent"]] as const;
  const at = stage === "proving" ? 0 : stage === "sending" ? 1 : 2;
  return (
    <div className="split-stack">
      <p className="split-to">To <bdi>{name}</bdi></p>
      <OrbFigure amount={amount} unit={coin} />
      {(stage === "review" || stage === "failed") && <Rows items={[["For", <bdi>{words.title}</bdi>], ["From", `Private money · ${have}`], ["Fee", "None"]]} />}
      {stage === "short" && (
        <>
          <Rows items={[["Private money", have], ["Needed", `${amount} ${coin}`]]} />
          <Status tone="warn">Not enough. Putting money in is public.</Status>
          <a className="pill pill-pri" href="#/wallet/private/put-in" onClick={onClose}>Put money in</a>
        </>
      )}
      {(stage === "proving" || stage === "sending" || stage === "sent") && (
        <>
          <Status tone={stage === "sent" ? "good" : "wait"}>{stage === "sent" ? "Sent." : "Keep this open."}</Status>
          <ol className="split-people">
            {steps.map(([words_], i) => <li key={words_}><span className="split-name">{words_}{i === 0 && <small>On your device</small>}</span><span>{i < at || stage === "sent" ? "✓" : i === at ? "…" : ""}</span></li>)}
          </ol>
          {stage === "sent" && <button type="button" className="pill pill-pri" onClick={onClose}>Done</button>}
        </>
      )}
      {stage === "failed" && <Status tone="warn">{why || "The proof didn't finish. Nothing was sent."}</Status>}
      {stage === "unsure" && <><Status tone="warn">We don't know yet. Don't pay again.</Status><button type="button" className="pill" onClick={onCheck}>Check again</button></>}
      {(stage === "review" || stage === "failed") && (
        <>
          <p className="split-fine">{ASK_WHO_SEES}</p>
          <button type="button" className="pill pill-pri" onClick={onPay}>{stage === "failed" ? "Try again" : "Pay privately"}</button>
        </>
      )}
    </div>
  );
}

export function PrivatePaySheet({ billId, partId, name, words, onClose }: { billId: string; partId: string; name: string; words: Words; onClose: () => void }) {
  const wallet = useContext(PrivateContext);
  const [started, setStarted] = useState(false);
  const client = wallet?.client;
  const snapshot = wallet?.snapshot;
  const action = snapshot?.actions.pay;
  const balance = snapshot?.balances.find((b) => b.asset === words.asset)?.available ?? null;
  const stage = payStage(action, started, balance, words.atoms);
  useEffect(() => { void client?.sync(); }, [client]);
  const pay = async () => {
    if (!client || stage === "proving" || stage === "sending") return;
    await client.dismiss("pay");
    setStarted(true);
    await client.payRequest({ billId, partId });
  };
  // A payment of something else is still going on in the one slot there is.
  const other = !started && action && action.step !== "DONE" && action.step !== "FAILED";
  const why = action?.error ? failure(action.error) : snapshot?.error ? failure(snapshot.error) : null;
  return (
    <Sheet title="Pay privately" onClose={onClose}>
      {!client || snapshot?.status !== "ON"
        ? <div className="split-stack"><Status tone="warn">Private money is not on, on this device.</Status><a className="pill pill-pri" href="#/wallet/private" onClick={onClose}>Open private money</a></div>
        : other ? <div className="split-stack"><Status tone="warn">Another private payment is still under way. Finish it first.</Status><a className="pill" href="#/wallet/private" onClick={onClose}>See it</a></div>
          : <PrivatePayView name={name} words={words} balance={balance} stage={started && !action && snapshot.error ? "failed" : stage}
              why={why ? `${why.title}. ${why.line}` : ""} onPay={() => void pay()} onCheck={() => void client.tick()} onClose={onClose} />}
    </Sheet>
  );
}

/** A private request's bill: one card per part that is the viewer's to see. */
export function AskBill({ bill, me, nameOf, canPay = true, onChange }: { bill: BillDto; me: string; nameOf: (id: string) => string; canPay?: boolean; onChange: () => void }) {
  return <>{bill.parts.filter((p) => bill.creatorId === me || p.personId === me).map((part) => <Part key={part.id} bill={bill} part={part} me={me} nameOf={nameOf} canPay={canPay} onChange={onChange} />)}</>;
}

function Part({ bill, part, me, nameOf, canPay, onChange }: { bill: BillDto; part: BillPartDto; me: string; nameOf: (id: string) => string; canPay: boolean; onChange: () => void }) {
  const wallet = useContext(PrivateContext);
  const client: PrivateClient | null = wallet?.client ?? null;
  const on = wallet?.snapshot.status === "ON";
  const mine = bill.creatorId === me;
  const name = nameOf(mine ? part.personId! : bill.creatorId);
  const [words, setWords] = useState<Words | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [round, setRound] = useState(0);
  const [proof, setProof] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const focus = useKeptFocus(busy || paying || proof !== null);

  useEffect(() => {
    if (!on || !client) return;
    let live = true;
    void client.openRequest(bill, part.id).then((found) => { if (live) setWords(found ? { atoms: found.amount, asset: found.asset, title: found.title } : null); });
    return () => { live = false; };
  }, [on, client, bill.id, part.id]);
  // The payer's word is only a reason to look: this device finds the money, or says it has not.
  useEffect(() => {
    if (!on || !client || !mine || (part.state !== "sent" && part.state !== "paid")) return;
    let live = true;
    setChecking(true);
    void client.findArrivals([bill]).then((found) => {
      if (!live) return;
      setChecking(false);
      if (found && (found.received.length || found.twice.length)) onChange();
      if (found?.wrong.includes(part.id)) setProblem("Money came for this, but not the amount asked.");
    });
    return () => { live = false; };
  }, [on, client, part.state, round]);
  const [provable, setProvable] = useState<string | null>(null);
  useEffect(() => {
    if (!on || !client || (part.state !== "paid" && part.state !== "sent" && part.state !== "attention")) return setProvable(null);
    void client.proofEntryFor(part.id).then(setProvable);
  }, [on, client, part.state, checking]);

  const act = async (route: "cancelBillPart" | "declineBillPart") => {
    focus.arm();
    setBusy(true);
    setProblem(null);
    try {
      await api(route, { params: { id: part.id }, body: {} });
    } catch (caught) {
      setProblem(caught instanceof ApiFailure && caught.code === "REQUEST_PAYING" ? "A payment of it is on its way." : "That didn't happen. Try again.");
    } finally {
      setBusy(false);
      onChange();
    }
  };
  if (!on) {
    return (
      <article className="split-card" aria-label="Private request">
        <header><div><h2>A private request</h2><p>{mine ? <>You asked <bdi>{name}</bdi></> : <><bdi>{name}</bdi> asks you</>}</p></div></header>
        <p className="split-fine">Turn private money on, on this device, to read it.</p>
        <a className="pill" href="#/wallet/private">Open private money</a>
      </article>
    );
  }
  return (
    <>
      <div ref={focus.box} tabIndex={-1}>
      <AskCardView off={!canPay} mine={mine} name={name} state={part.state} words={words} busy={busy} checking={checking} canProve={provable !== null}
        twice={paidTwice(part, bill.creatorId, me, nameOf)} sentAt={part.paidAt}
        actions={{
          pay: () => { focus.arm(); setPaying(true); }, decline: () => void act("declineBillPart"), withdraw: () => void act("cancelBillPart"),
          lookAgain: () => { focus.arm(); setRound((n) => n + 1); }, prove: () => setProof(provable),
        }} />
      </div>
      {problem && <p className="split-status" data-tone="warn" role="alert">{problem}</p>}
      {paying && words && <PrivatePaySheet billId={bill.id} partId={part.id} name={name} words={words} onClose={() => { setPaying(false); onChange(); }} />}
      {proof && <ProofSheet entryId={proof} other={name} onClose={() => setProof(null)} />}
    </>
  );
}
