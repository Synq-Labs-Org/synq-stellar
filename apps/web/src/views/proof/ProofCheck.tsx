/** The page a proof is checked on. No account is needed; the check runs here, against the network. */
import { useEffect, useState } from "react";
import { readProof, type PaymentProof } from "@sync-stellar/private-wallet/proof";
import { api, ApiFailure } from "../../lib/api.ts";
import { explorerTx } from "../../lib/network.ts";
import { shortAddress } from "../../lib/payments.ts";
import { checkPaymentProof, proofText, takeProof, type ProofResult } from "../../lib/payment-proof.ts";
import { amountOnly, dayAndTime } from "../../lib/splits.ts";
import { coinName } from "../private/format.ts";
import { OrbFigure, Rows, Status } from "../split/parts.tsx";
import "../split/split.css";
import "./proof.css";

export type CheckStage =
  | { at: "paste"; problem?: string }
  | { at: "checking" }
  | { at: "found"; proof: PaymentProof }
  | { at: "not-found" | "other-pool" | "offline" | "off" };

export function CheckView({ stage, onOpen, onAgain, onClear }: { stage: CheckStage; onOpen: (text: string) => void; onAgain: () => void; onClear: () => void }) {
  const [text, setText] = useState("");
  const proof = stage.at === "found" ? stage.proof : null;
  const amount = proof ? amountOnly(proof.amount) : "";
  const coin = proof ? coinName(proof.asset === 2 ? 2 : 1) : "";
  return (
    <main className="split-guest" id="main">
      <header><strong>Sync</strong><span className="badge">Testnet</span></header>
      <div className="split-mid">
        {stage.at === "paste" && (
          <form className="split-stack proof-paste" onSubmit={(e) => { e.preventDefault(); onOpen(text); }}>
            <h1>Check a payment proof</h1>
            <label className="split-field">Paste the link or the code<textarea value={text} onChange={(e) => setText(e.target.value)} /></label>
            <label className="split-field">Or open the file<input type="file" accept="application/json,.json" onChange={(e) => void e.target.files?.[0]?.text().then(onOpen)} /></label>
            {stage.problem && <Status tone="warn">{stage.problem}</Status>}
            <button type="submit" className="pill pill-pri" disabled={!text.trim()}>Check it</button>
          </form>
        )}
        {stage.at === "checking" && (
          <>
            <h1>Checking</h1>
            <Status>Looking on the network. The check runs in this browser.</Status>
          </>
        )}
        {proof && (
          <>
            <h1>This money is on the network</h1>
            <OrbFigure amount={amount} unit={coin} size={172} />
            <Rows items={[
              ["Sent to, the sender says", <bdi>{proof.said.madeBy === "PAYEE" ? "the person who made this proof" : proof.said.other ?? "Not named"}</bdi>],
              ["When, the sender says", proof.said.at ? dayAndTime(proof.said.at) : "Not known"],
              ["Made for", <bdi>{proof.said.reader || "Not named"}</bdi>],
              ["Receiver number", (
                <details className="proof-owner">
                  <summary><code>{shortAddress(proof.owner)}</code><span className="sr-only">, show all of it</span></summary>
                  <code>{proof.owner}</code>
                </details>
              )],
              ["Network", `Found, place ${proof.position} in the pool`],
            ]} />
            <p className="split-fine">It doesn't show who paid, or who the receiver is. Names and time are the sender's word.</p>
            {proof.said.txHash && explorerTx(proof.said.txHash) && <a className="pill" href={explorerTx(proof.said.txHash)!} target="_blank" rel="noreferrer">See the transaction the sender names</a>}
          </>
        )}
        {stage.at === "not-found" && <><h1>Not on the network</h1><Status tone="warn">No money like this is at that place in the pool. Don't rely on it.</Status></>}
        {stage.at === "other-pool" && <><h1>Not checked</h1><Status tone="warn">This proof names another pool than the one this app uses. Don't rely on it.</Status></>}
        {stage.at === "off" && <><h1>Not checked</h1><Status tone="warn">This server can't check payment proofs: private payments are off. This says nothing about the proof.</Status></>}
        {stage.at === "offline" && <><h1>Not checked</h1><Status tone="warn">The network didn't answer. This says nothing about the proof.</Status></>}
      </div>
      {stage.at === "offline" && <button type="button" className="pill pill-pri" onClick={onAgain}>Try again</button>}
      {stage.at !== "paste" && stage.at !== "checking" && <button type="button" className="pill" onClick={onClear}>Open another</button>}
    </main>
  );
}

class Off extends Error {}

/** Loaded only when a proof is checked: the prover is large. */
async function check(input: string): Promise<ProofResult> {
  const [{ startEngine }, { testnetChain }, { pinnedFile }, { ARTIFACTS, ARTIFACTS_PATH }] = await Promise.all([
    import("../../lib/private/engine.ts"), import("../../lib/private/chain.ts"), import("../../lib/private/engine-load.ts"), import("../../lib/private/pins.ts"),
  ]);
  const { pool } = await api("proofPool");
  if (!pool) throw new Off();
  const chain = testnetChain();
  await chain.checkPool(pool, await pinnedFile(ARTIFACTS_PATH, ARTIFACTS.verifyingKey));
  return checkPaymentProof(input, { prover: startEngine(() => {}), chain, pool });
}

export function ProofCheck() {
  const [input, setInput] = useState<string | null>(() => takeProof());
  const [stage, setStage] = useState<CheckStage>({ at: "paste" });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (input === null) return setStage({ at: "paste" });
    const code = proofText(input);
    if (!code || !readProof(code)) return setStage({ at: "paste", problem: "That isn't a payment proof." });
    let live = true;
    setStage({ at: "checking" });
    void check(input).then(
      (result) => {
        if (!live) return;
        setStage(result.status === "ON_LEDGER" ? { at: "found", proof: result.proof } : result.status === "OTHER_POOL" ? { at: "other-pool" }
          : result.status === "NOT_ON_LEDGER" ? { at: "not-found" } : { at: "paste", problem: "That isn't a payment proof." });
      },
      (failure: unknown) => { if (live) setStage({ at: failure instanceof Off || (failure instanceof ApiFailure && failure.code === "CAPABILITY_UNAVAILABLE") ? "off" : "offline" }); },
    );
    return () => { live = false; };
  }, [input, round]);
  return <CheckView stage={stage} onOpen={setInput} onAgain={() => setRound((n) => n + 1)} onClear={() => setInput(null)} />;
}
