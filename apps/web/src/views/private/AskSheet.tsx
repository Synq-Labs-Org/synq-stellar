/** Asking a contact for money, privately or in public. */
import { useRef, useState } from "react";
import { api, ApiFailure } from "../../lib/api.ts";
import { ASSET_IDS } from "../../lib/requests.ts";
import { ASK_WHO_SEES } from "../../lib/private/requests.ts";
import type { PrivateErrorCode } from "../../lib/private/errors.ts";
import { atomsFrom, amountOnly } from "../../lib/splits.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { Status, Toggle } from "../split/parts.tsx";

export type AskState = "ready" | "sealing" | "failed" | "off";

export function AskForm({ name, state, problem = "", onAsk, onPublic }: {
  name: string; state: AskState; problem?: string;
  onAsk: (atoms: bigint, title: string) => void;
  /** Ask in public instead. */
  onPublic: (atoms: bigint, title: string) => void;
}) {
  const [mode, setMode] = useState<"public" | "private">("private");
  const [amount, setAmount] = useState("");
  const [title, setTitle] = useState("");
  const atoms = atomsFrom(amount);
  const ready = !!atoms && !!title.trim() && state !== "sealing";
  return (
    <form className="split-stack" onSubmit={(e) => { e.preventDefault(); if (ready) (mode === "private" ? onAsk : onPublic)(atoms!, title.trim()); }} noValidate>
      <Toggle label="Who can see it" value={mode} options={[["public", "Public"], ["private", "Private"]]} onChange={setMode} disabled={state === "sealing"} />
      <div className="split-big">
        <input inputMode="decimal" aria-label="Amount in XLM" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <span className="split-fine">XLM</span>
      </div>
      <label className="split-field">What for<input value={title} maxLength={140} onChange={(e) => setTitle(e.target.value)} /></label>
      <p className="split-fine">{mode === "private" ? ASK_WHO_SEES : "Anyone can see the payment on the ledger: the amount and both addresses. Sync keeps your words."}</p>
      {state === "sealing" && <Status>Sealing it for {name}.</Status>}
      {state === "failed" && <Status tone="warn">It wasn't sent. {name} saw nothing.{problem && ` ${problem}`}</Status>}
      {state === "off" && mode === "private" && <Status tone="warn">{name} hasn't turned private money on.</Status>}
      {state === "off" && mode === "private"
        ? <button type="button" className="pill pill-pri" disabled={!ready} onClick={() => onPublic(atoms!, title.trim())}>Ask in public</button>
        : <button type="submit" className="pill pill-pri" disabled={!ready}>{mode === "private" ? "Ask privately" : "Ask in public"}</button>}
    </form>
  );
}

const WHY: Partial<Record<PrivateErrorCode, string>> = {
  NOT_TURNED_ON: "Turn private money on yourself first.",
  RECEIVING_KEY_BAD: "Their private key didn't check out.",
  CONTACT_KEY_CHANGED: "Their private key changed. Make sure it's them before asking privately.",
  OFFLINE: "You are offline.",
};

export function AskSheet({ personId, name, ask, onClose, onSent }: {
  personId: string; name: string;
  /** Sends the private request. Answers the reason it did not go. */
  ask: (atoms: bigint, title: string, key: string) => Promise<PrivateErrorCode | null>;
  onClose: () => void; onSent: () => void;
}) {
  const [state, setState] = useState<AskState>("ready");
  const [problem, setProblem] = useState("");
  const key = useRef(crypto.randomUUID());
  const last = useRef("");
  const busy = useRef(false);
  const fresh = (atoms: bigint, title: string) => {
    const words = `${amountOnly(atoms)}\n${title}`;
    if (last.current && last.current !== words) key.current = crypto.randomUUID();
    last.current = words;
  };
  async function run(atoms: bigint, title: string, work: () => Promise<PrivateErrorCode | null>) {
    if (busy.current) return;
    busy.current = true;
    fresh(atoms, title);
    setState("sealing");
    try {
      const failed = await work();
      if (!failed) { onSent(); onClose(); return; }
      setProblem(WHY[failed] ?? "");
      // The one asked has not published a key: nothing private can be sealed to them.
      setState(failed === "NO_RECEIVING_KEY" ? "off" : "failed");
    } catch (failure) {
      setProblem(failure instanceof ApiFailure && failure.code === "CANNOT_REQUEST" ? "They must be your contact." : "");
      setState("failed");
    } finally {
      busy.current = false;
    }
  }
  return (
    <Sheet title={`Ask ${name}`} onClose={onClose} stay={state === "sealing"}>
      <AskForm name={name} state={state} problem={problem}
        onAsk={(atoms, title) => void run(atoms, title, () => ask(atoms, title, key.current))}
        onPublic={(atoms, title) => void run(atoms, title, async () => {
          await api("createPaymentRequest", { params: { userId: personId }, body: { assetId: ASSET_IDS.XLM, amountAtoms: atoms.toString(), note: title, expiresInSeconds: 604800 }, key: key.current });
          return null;
        })} />
    </Sheet>
  );
}
