/** "What may the agent do?": nothing, lend a little with three dials and a pool, or every limit one by one. */
import { NO_EURO_POOL } from "../../../lib/coins.ts";
import { useState } from "react";
import { coinsOf, type Mode } from "../../../lib/asset-groups.ts";
import { isAddress } from "../../../lib/asset-groups-params.ts";
import { draftFrom, readDraft, type Draft, type Edited } from "../../../lib/asset-groups-rules.ts";
import { Pill } from "../../../ui/components.tsx";
import { Icon, type IconName } from "../../../ui/icons.tsx";
import { Sheet } from "../../../ui/Sheet.tsx";
import { StartOrb, Title } from "./flow.tsx";
import type { KnownPool } from "./pools.ts";
import { shortAddress, LEND_TOTAL } from "./words.ts";

export type Choice = "nothing" | "lend" | "custom";
export interface Lend { pct: number; once: number; day: number; pool: string }
export const LEND: Lend = { pct: 30, once: 50, day: 100, pool: "" };

/** "Lend a little" fills in the rest by itself: what is not lent stays in cash, and there is a most for the whole of the rules. */
export function lendTerms(lend: Lend, mode: Mode): { terms: Edited; problems: string[] } {
  const draft: Draft = draftFrom(null);
  draft.coins.USDC = { maxAction: String(lend.once), period: String(lend.day), budget: LEND_TOTAL, keep: String(100 - lend.pct), expenseOp: "0", expensePeriod: "0" };
  draft.coins.XLM = { maxAction: "0", period: "0", budget: "0", keep: "100", expenseOp: "0", expensePeriod: "0" };
  draft.pools = [{ pool: lend.pool, coin: "USDC", most: String(lend.pct) }];
  return readDraft(draft, mode);
}

const CHOICES: [Choice, IconName, string, string][] = [
  ["nothing", "key", "Nothing", "It only holds the money."],
  ["lend", "swap", "Lend a little", "It may lend part of the USDC. You set how much."],
  ["custom", "business", "Let me set it", "Every limit and pool, one by one."],
];

function Dial({ label, out, min, max, step, value, onChange }: {
  label: string; out: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void;
}) {
  return (
    <label className="start-dial">
      <span>{label}<b aria-hidden="true">{out}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} aria-valuetext={out} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

export function AgentStep({ groupId, mode, choice, lend, pools, onChoice, onLend, onContinue }: {
  groupId: string; mode: Mode; choice: Choice; lend: Lend; pools: readonly KnownPool[];
  onChoice: (c: Choice) => void; onLend: (l: Lend) => void; onContinue: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState("");
  const canLend = coinsOf(mode).includes("USDC");
  const chosen = choice === "lend" && !canLend ? "nothing" : choice;
  // The reviewed pool stands filled in until another is pasted.
  const pool = lend.pool || pools[0]?.address || "";
  const named = pools.find((p) => p.address === pool);
  const bad = !(isAddress(draft.trim()) && draft.trim().startsWith("C"));
  const set = (part: Partial<Lend>) => onLend({ ...lend, pool, ...part });
  return (
    <>
      {chosen === "lend"
        ? <StartOrb groupId={groupId} mode={mode} size="s"><span className="start-orb-figure">{lend.pct}%</span></StartOrb>
        : <StartOrb groupId={groupId} mode={mode} size="s" />}
      <Title>What may the agent do?</Title>
      <fieldset className={chosen === "lend" ? "start-choices slim" : "start-choices"}>
        <legend className="sr-only">What may the agent do?</legend>
        {CHOICES.map(([id, icon, title, line]) => (
          <label key={id}>
            <input type="radio" name="agent" checked={chosen === id} disabled={id === "lend" && !canLend} onChange={() => { onChoice(id); if (id === "lend" && !lend.pool) onLend({ ...lend, pool: "" }); }} />
            <span className="start-choice-icon" aria-hidden="true"><Icon name={icon} size={18} /></span>
            <strong>{title}</strong>
            <small>{id === "lend" && mode === "EURC_ONLY" ? "Not for euros yet." : line}</small>
          </label>
        ))}
      </fieldset>
      {!canLend && <p className="start-line">{mode === "EURC_ONLY" ? NO_EURO_POOL : "Lending a little is for USDC."}</p>}
      {chosen === "lend" && (
        <div className="start-dials">
          <Dial label="Of the USDC, may be lent" out={`${lend.pct}%`} min={5} max={50} step={5} value={lend.pct} onChange={(pct) => set({ pct })} />
          <Dial label="At once, at most" out={`${lend.once} USDC`} min={10} max={200} step={10} value={lend.once}
            onChange={(once) => set({ once, day: Math.max(lend.day, Math.ceil(once / 25) * 25) })} />
          <Dial label="In a day, at most" out={`${lend.day} USDC`} min={25} max={500} step={25} value={lend.day}
            onChange={(day) => set({ day, once: Math.min(lend.once, day - (day % 10)) })} />
          <p className="start-pool">
            <span className="start-choice-icon" aria-hidden="true"><Icon name="save" size={16} /></span>
            <span><span>{named?.name ?? "Lending pool"}</span><small>{pool ? shortAddress(pool) : "No address yet"}</small></span>
            <button type="button" onClick={() => { setDraft(pool); setPicking(true); }}>{pool ? "Change" : "Add"}</button>
          </p>
          <p className="start-line">What is not lent stays in cash: at least {100 - lend.pct}%. At most {LEND_TOTAL.replace("1000", "1,000")} USDC in all while these rules last.</p>
        </div>
      )}
      <Pill kind="pri" disabled={chosen === "lend" && !pool} onClick={() => { if (chosen === "lend") onLend({ ...lend, pool }); onContinue(); }}>Continue</Pill>
      {chosen === "lend" && !pool && <p className="start-line">Add the pool's address to continue.</p>}
      {picking && (
        <Sheet title="Lending pool" onClose={() => setPicking(false)}>
          <p className="start-line">The agent lends only to this address.</p>
          {pools.map((p) => <button type="button" key={p.address} className="start-known" onClick={() => { set({ pool: p.address }); setPicking(false); }}>{p.name}<small>{p.address}</small></button>)}
          <label className="field">Pool address
            <input autoComplete="off" spellCheck={false} value={draft} onChange={(e) => setDraft(e.target.value)} />
          </label>
          <Pill kind="pri" disabled={bad} onClick={() => { set({ pool: draft.trim() }); setPicking(false); }}>Use this pool</Pill>
        </Sheet>
      )}
    </>
  );
}
