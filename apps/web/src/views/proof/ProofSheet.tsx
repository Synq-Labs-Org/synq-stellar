/** Making a proof of one private payment, on this device. What the reader learns is said before it is made. */
import { useContext, useRef, useState } from "react";
import { proofCode } from "@sync-stellar/private-wallet/proof";
import { proofLink, proofTells } from "../../lib/payment-proof.ts";
import { amountOnly, dayAndTime } from "../../lib/splits.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { PrivateContext } from "../private/context.ts";
import { coinName } from "../private/format.ts";
import { Status } from "../split/parts.tsx";
import "./proof.css";

export type MakeStage = { at: "ask" | "making" } | { at: "failed"; why: string } | { at: "ready"; code: string; link: string };

export function ProofMakeView({ stage, amount, other, when, madeBy, reader, copied, onReader, onMake, onCopy, onSave }: {
  stage: MakeStage; amount: string; other: string; when: string | null; madeBy: "PAYER" | "PAYEE"; reader: string; copied: boolean;
  onReader: (value: string) => void; onMake: () => void; onCopy: () => void; onSave: () => void;
}) {
  const tells = proofTells(amount, other, when, madeBy);
  if (stage.at === "ready") {
    return (
      <div className="split-stack">
        <Status tone="good">The proof is ready.</Status>
        <p>Give it to one person. Anyone holding it can read it.</p>
        <p className="proof-code"><code>{stage.link}</code></p>
        <button type="button" className="pill pill-pri" onClick={onCopy}>{copied ? "Copied" : "Copy the link"}</button>
        <button type="button" className="pill" onClick={onSave}>Save as a file</button>
      </div>
    );
  }
  return (
    <form className="split-stack" onSubmit={(e) => { e.preventDefault(); if (reader.trim() && stage.at !== "making") onMake(); }}>
      <p className="split-fine proof-head">They learn</p>
      <ul className="proof-list">{tells.learns.map((line) => <li key={line}>{line}</li>)}</ul>
      <p className="split-fine proof-head">They don't learn</p>
      <ul className="proof-list">{tells.not.map((line) => <li key={line}>{line}</li>)}</ul>
      <p className="split-fine">{tells.footnote}</p>
      <label className="split-field">Who is it for<input value={reader} maxLength={80} disabled={stage.at === "making"} onChange={(e) => onReader(e.target.value)} /></label>
      {stage.at === "making" && <Status>Reading the ledger.</Status>}
      {stage.at === "failed" && <Status tone="warn">{stage.why}</Status>}
      <button type="submit" className="pill pill-pri" disabled={!reader.trim() || stage.at === "making"}>{stage.at === "failed" ? "Try again" : "Make the proof"}</button>
    </form>
  );
}

export function saveFile(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ProofSheet({ entryId, other, onClose }: { entryId: string; other: string | null; onClose: () => void }) {
  const wallet = useContext(PrivateContext);
  const entry = wallet?.snapshot.history.find((e) => e.id === entryId);
  const [stage, setStage] = useState<MakeStage>({ at: "ask" });
  const [reader, setReader] = useState("");
  const [copied, setCopied] = useState(false);
  const file = useRef("");
  const make = async () => {
    const client = wallet?.client;
    if (!client) return;
    setStage({ at: "making" });
    const proof = await client.proveOne({ entryId, reader, other });
    if (!proof) {
      const code = client.snapshot().error?.code;
      setStage({ at: "failed", why: code === "NO_OPENING" ? "This device doesn't hold what a proof of this payment needs." : "The network didn't answer. No proof was made." });
      return;
    }
    file.current = JSON.stringify(proof, null, 2);
    const code = proofCode(proof);
    setStage({ at: "ready", code, link: proofLink(code) });
  };
  return (
    <Sheet title="Make a proof" onClose={onClose}>
      {!entry ? <Status tone="warn">This payment isn't read on this device yet.</Status>
        : <ProofMakeView stage={stage} reader={reader} copied={copied} other={other ?? "them"} madeBy={entry.type === "RECEIVED" ? "PAYEE" : "PAYER"}
            amount={`${amountOnly(entry.amount)} ${coinName(entry.asset)}`} when={entry.at === null ? null : dayAndTime(new Date(entry.at * 1000).toISOString())}
            onReader={setReader} onMake={() => void make()} onSave={() => saveFile("sync-payment-proof.json", file.current, "application/json")}
            onCopy={() => { if (stage.at === "ready") void navigator.clipboard.writeText(stage.link).then(() => setCopied(true), () => {}); }} />}
    </Sheet>
  );
}
