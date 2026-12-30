/** Splitting something one person paid: the total and what it was for, then who shares it. */
import { useRef, useState } from "react";
import type { NewBillBody } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { useOnline } from "../../lib/online.ts";
import { useGroupMode } from "../../lib/group-look.ts";
import { ASSET_IDS } from "../../lib/requests.ts";
import { amountOnly, atomsFrom, billBody, draftOf, type Candidate } from "../../lib/splits.ts";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { Letter, Status, Toggle } from "./parts.tsx";

export type Coin = "XLM" | "USDC";
export type BillContext = { kind: "group"; groupId: string } | { kind: "direct"; personId: string };

export function SplitSheet({ context, people, onSend, onClose, start }: {
  context: BillContext;
  people: readonly { userId: string; name: string }[];
  onSend: (body: NewBillBody, key: string) => Promise<unknown>;
  onClose: () => void;
  /** Where to begin, for stories and tests. */
  start?: { step?: "total" | "who"; total?: string; title?: string; mode?: "equal" | "own" };
}) {
  const [step, setStep] = useState(start?.step ?? "total");
  const [total, setTotal] = useState(start?.total ?? "");
  const [coin, setCoin] = useState<Coin>("XLM");
  // A euro group is offered no dollars. A bill cannot be asked for in euros: payments take XLM and USDC.
  const euro = useGroupMode(context.kind === "group" ? context.groupId : "") === "EURC_ONLY";
  const [title, setTitle] = useState(start?.title ?? "");
  const [mode, setMode] = useState<"equal" | "own">(start?.mode ?? "equal");
  const [rows, setRows] = useState<Candidate[]>(() => [
    { key: "you", kind: "you", name: "You", picked: true, typed: "" },
    ...people.map((p): Candidate => ({ key: p.userId, kind: "person", name: p.name, picked: true, typed: "" })),
  ]);
  const [extra, setExtra] = useState("");
  const [state, setState] = useState<"ready" | "sending" | "failed" | "unsure">("ready");
  const [why, setWhy] = useState("");
  const key = useRef(crypto.randomUUID());
  const busy = useRef(false);
  const online = useOnline();
  const atoms = atomsFrom(total);
  const draft = draftOf(atoms ?? 0n, mode, rows);
  const locked = state === "sending" || state === "unsure";
  const change = (at: string, next: Partial<Candidate>) => {
    setRows((all) => all.map((r) => (r.key === at ? { ...r, ...next } : r)));
    // Another bill is another key; only the same words are sent again under the same one.
    key.current = crypto.randomUUID();
    setState("ready");
  };
  const add = () => {
    const name = extra.trim().slice(0, 40);
    if (!name) return;
    setRows((all) => [...all, { key: `outside-${all.length}`, kind: "outside", name, picked: true, typed: "" }]);
    setExtra("");
  };

  async function send() {
    if (busy.current || !draft.ready || !atoms) return;
    busy.current = true;
    setState("sending");
    try {
      await onSend(billBody({ context, assetId: ASSET_IDS[coin], total: atoms, title, candidates: rows, draft }), key.current);
      onClose();
    } catch (failure) {
      // A refusal is certain. Anything else may have arrived: the same key asks again without making a second bill.
      const refused = failure instanceof ApiFailure && failure.refused;
      setWhy(refused && failure instanceof ApiFailure && failure.code === "CANNOT_REQUEST" ? "One of them can't be asked. They must be your contact." : "");
      setState(refused ? "failed" : "unsure");
    } finally {
      busy.current = false;
    }
  }

  if (step === "total") {
    return (
      <Sheet title="Split a bill" onClose={onClose}>
        <form className="split-stack" onSubmit={(e) => { e.preventDefault(); if (atoms && title.trim()) setStep("who"); }} noValidate>
          <div className="split-big">
            <input inputMode="decimal" aria-label="Total paid" placeholder="0" value={total} onChange={(e) => setTotal(e.target.value)} />
            <Toggle label="Coin" value={coin} options={euro ? [["XLM", "XLM"]] : [["XLM", "XLM"], ["USDC", "USDC"]]} onChange={setCoin} />
          </div>
          {euro && <p>Bills can't be split in euros yet.</p>}
          <label className="split-field">What for
            <input value={title} maxLength={140} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <button type="submit" className="pill pill-pri" disabled={!atoms || !title.trim()}>Next</button>
        </form>
      </Sheet>
    );
  }
  return (
    <Sheet title="Who's splitting" onClose={onClose} onBack={() => setStep("total")} stay={state === "sending"}>
      <div className="split-stack">
        <Toggle label="How to split" value={mode} options={[["equal", "Equal"], ["own", "Own amounts"]]} onChange={setMode} disabled={locked} />
        <ul className="split-people">
          {rows.map((r) => (
            <li key={r.key}>
              <button type="button" role="checkbox" aria-checked={r.picked} aria-label={r.name} className="split-check" disabled={locked}
                onClick={() => change(r.key, { picked: !r.picked })}><span>{r.picked && <Icon name="check" size={13} />}</span></button>
              <Letter name={r.name} />
              <span className="split-name"><bdi>{r.name}</bdi>{r.kind === "outside" && <small>No account, gets a link</small>}</span>
              {mode === "own" && r.picked
                ? <input type="text" inputMode="decimal" aria-label={`${r.name}'s part`} value={r.typed} disabled={locked} onChange={(e) => change(r.key, { typed: e.target.value })} />
                : <span>{amountOnly(draft.shares.get(r.key)! > 0n ? draft.shares.get(r.key)! : 0n)}</span>}
            </li>
          ))}
        </ul>
        {!locked && (
          <div className="split-add">
            <input aria-label="Name of somebody without an account" placeholder="Someone without an account" value={extra} maxLength={40}
              onChange={(e) => setExtra(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
            <button type="button" onClick={add} disabled={!extra.trim()}>Add</button>
          </div>
        )}
        {mode === "equal"
          ? <p className="split-sum"><span>{amountOnly(atoms ?? 0n)} {coin}, {draft.people} {draft.people === 1 ? "person" : "people"}</span>
              <span>{amountOnly(draft.shares.get(rows.find((r) => r.picked && r.kind !== "you")?.key ?? "") ?? 0n)} each</span></p>
          : <p className="split-sum" data-short={draft.left !== 0n || undefined}><span>Shared out {amountOnly(draft.sharedOut)} of {amountOnly(atoms ?? 0n)}</span>
              <span>{draft.left < 0n ? `${amountOnly(-draft.left)} too much` : `${amountOnly(draft.left)} left`}</span></p>}
        {state === "sending" && <Status>Sending the bill.</Status>}
        {state === "failed" && <Status tone="warn">It wasn't sent. Nobody was asked.{why && ` ${why}`}</Status>}
        {state === "unsure" && <Status tone="warn">We don't know yet whether it was sent. Trying again won't ask twice.</Status>}
        {!online && <Status tone="warn">You are offline.</Status>}
        <button type="button" className="pill pill-pri" disabled={!draft.ready || state === "sending" || !online} onClick={() => void send()}>
          {state === "sending" ? "Waiting" : state === "ready" ? "Send the bill" : "Try again"}
        </button>
      </div>
    </Sheet>
  );
}
