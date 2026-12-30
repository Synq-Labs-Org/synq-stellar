/**
 * Edits a copy of the rules, one row at a time. Nothing changes until the proposal is signed by every member listed and put
 * into effect. With rules to start from, only what differs is lit, with the old value beside it. Opened from a card,
 * each filled field has the person's own words beside it, and a figure somebody else wrote is put in only by a press.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import type { AssetTermsDto, DraftRuleChange, DraftRuleField } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal } from "../../lib/amount.ts";
import { coinAmount, coinsOf, type Coin, type Mode } from "../../lib/asset-groups.ts";
import {
  draftFrom, heldValue, limitWarnings, percentOf, readDraft, withChange, type CoinDraft, type Draft, type Edited, type PriceDraft,
} from "../../lib/asset-groups-rules.ts";
import type { RulesAsked, RulesFilled } from "../../lib/draft-rules.ts";
import type { OptionAsked } from "../../lib/option-rules.ts";
import { Notice, Pill } from "../../ui/components.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { FillNote, Missing, Said, Wrote } from "../../ui/Filled.tsx";
import { Icon, type IconName } from "../../ui/icons.tsx";
import "./rules-form.css";

/** A figure moved by whole steps, in atoms so that nothing is rounded. What is not a figure is stepped from nothing. */
function stepped(value: string, by: number, decimals: number, most?: number): string {
  const unit = 10n ** BigInt(decimals);
  let next = (parseDecimal(value.trim() || "0", decimals) ?? 0n) + BigInt(by) * unit;
  if (next < 0n) next = 0n;
  if (most !== undefined && next > BigInt(most) * unit) next = BigInt(most) * unit;
  return formatAtoms(next, decimals);
}

function Field({ label, hint, value, onChange, step, decimals = 7, most, address = false }: {
  label: string; hint?: string; value: string; onChange: (v: string) => void; step?: number; decimals?: number; most?: number; address?: boolean;
}) {
  const id = useId();
  return (
    <div className="rule-field">
      <label htmlFor={id} className={hint ? "sr-only" : undefined}>{label}</label>
      {hint && <span aria-hidden="true">{hint}</span>}
      {step !== undefined && <button type="button" className="rule-step" aria-label={`Less, ${label}`} onClick={() => onChange(stepped(value, -step, decimals, most))}><Icon name="down" size={14} /></button>}
      <input id={id} autoComplete="off" spellCheck={false} inputMode={address ? "text" : "decimal"} value={value} onChange={(e) => onChange(e.target.value)} />
      {step !== undefined && <button type="button" className="rule-step" aria-label={`More, ${label}`} onClick={() => onChange(stepped(value, step, decimals, most))}><Icon name="up" size={14} /></button>}
    </div>
  );
}

function Row({ icon, label, value, was, lit, dim, open, onToggle, note, children }: {
  icon: IconName; label: string; value: string; was?: string | undefined; lit?: boolean; dim?: boolean; open: boolean; onToggle: () => void; note?: ReactNode; children: ReactNode;
}) {
  const id = useId();
  return (
    <li className="rule-row" data-open={open || undefined} data-lit={lit || undefined} data-dim={dim || undefined}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="rule-icon" aria-hidden="true"><Icon name={icon} size={15} /></span>
        <span className="rule-name">{label}</span>
        {lit && was !== undefined && was !== value && <s><span className="sr-only">was </span>{was}</s>}
        <span className="rule-value">{value}</span>
      </button>
      {note && <div className="rule-note">{note}</div>}
      <div id={id} className="rule-fields" hidden={!open}>{children}</div>
    </li>
  );
}

const PRICE: [Exclude<keyof PriceDraft, "on">, string][] = [
  ["opPct", "One addition, at most % of the group"], ["opMost", "One addition, at most USDC"], ["memberPct", "One member in a period, at most %"],
  ["memberMost", "One member in a period, at most USDC"], ["periodPct", "Everyone in a period, at most %"], ["periodMost", "Everyone in a period, at most USDC"],
  ["life", "Over the whole life of the group, at most %"], ["minRate", "Lowest price accepted, USDC for 1 XLM"], ["maxRate", "Highest price accepted, USDC for 1 XLM"],
  ["haircut", "Margin around the price, %"], ["divergence", "Price sources may differ by at most %"], ["xlmMin", "XLM share afterwards, at least %"], ["xlmMax", "XLM share afterwards, at most %"],
];

const keyOf = (of: { rule: string; coin: string | null; pool: string | null }): string => `${of.rule} ${of.coin ?? ""} ${of.pool ?? ""}`;
const daysWords = (days: string): string => (days ? `${days} ${days === "1" ? "day" : "days"}` : "As long as the rules");
const figureOf = (offer: DraftRuleChange): string =>
  "bps" in offer ? percentOf(offer.bps) : "atoms" in offer ? coinAmount(offer.atoms, offer.coin) : `${offer.days} days`;

/** Beside one field: the words it was filled from, or why it was left alone and what was written about it. */
function Spoken({ field, held, filled, onUse }: { field: DraftRuleField; held: Draft; filled: RulesFilled; onUse: (offer: DraftRuleChange) => void }) {
  if (field.filled) {
    // The words stand only while the field holds what they were read as.
    if (heldValue(held, field) !== heldValue(filled.values, field)) return null;
    const mine = field.said.find((s) => s.who === "YOU" && s.same) ?? field.said.find((s) => s.who === "YOU");
    const also = [...new Set(field.said.filter((s) => s.who === "MEMBER" && s.same).map((s) => s.name))];
    return mine ? <Wrote words={mine.words} {...(also.length ? { more: `Also in ${also.join(", ")}'s message` } : {})} /> : null;
  }
  return (
    <>
      {field.sentence && <Missing sentence={field.sentence} />}
      {field.said.map((said, i) => {
        const offer = said.offer;
        // A button only for a figure of this very field.
        const fits = offer !== null && keyOf({ rule: offer.rule, coin: "coin" in offer ? offer.coin : null, pool: "pool" in offer ? offer.pool : null }) === keyOf(field);
        return <Said key={i} said={said} {...(fits ? { figure: figureOf(offer), onUse: () => onUse(offer) } : {})} />;
      })}
    </>
  );
}

/** How many things differ between two drafts, counted as the rows that would be lit. */
function changes(a: Draft, b: Draft, coins: readonly Coin[], days: boolean): number {
  let n = days && a.agentDays !== b.agentDays ? 1 : 0;
  for (const c of coins) for (const k of Object.keys(a.coins[c]) as (keyof CoinDraft)[]) if (a.coins[c][k] !== b.coins[c][k]) n++;
  for (let i = 0; i < Math.max(a.pools.length, b.pools.length); i++) if (JSON.stringify(a.pools[i]) !== JSON.stringify(b.pools[i])) n++;
  if (a.payee !== b.payee) n++;
  if (a.days !== b.days) n++;
  if (JSON.stringify(a.price) !== JSON.stringify(b.price)) n++;
  return n;
}

function OptionBanner({ asked }: { asked: OptionAsked }) {
  const { note, filled } = asked;
  return (
    <>
      {note.state === "reading" && <p className="filled-note" role="status">Reading this option…</p>}
      {note.state === "refused" && <Notice tone="warn"><p role="status">{note.sentence}</p></Notice>}
      {note.state === "mismatch" && <Notice tone="warn"><p role="status">This has changed, look again.</p></Notice>}
      {note.state === "failed" && <Notice tone="warn"><p role="status">This form could not be filled. Nothing is filled in.</p></Notice>}
      {note.state === "changed" && <Notice tone="warn"><p role="status">The group&apos;s rules have changed since this was made. Nothing is filled in.</p></Notice>}
      {note.state === "moved" && <Notice tone="warn"><p role="status">The group&apos;s rules have changed since this was filled. Check every figure.</p></Notice>}
      {note.state === "ask" && (
        <Notice tone="warn">
          <p role="status">You have already started changing this form. Replace what you typed with {note.option.name}, or keep what you have?</p>
          <div className="rules-option-ask">
            <button type="button" onClick={note.onReplace}>Replace with this option</button>
            <button type="button" onClick={note.onKeep}>Keep what I typed</button>
          </div>
        </Notice>
      )}
      {filled && (note.state === "filled" || note.state === "moved") && (
        <div className="rules-option-head" role="status">
          <p className="rules-option-name">{filled.name}</p>
          <p className="rules-option-worst">{filled.worst}</p>
          {filled.morePower && (
            <p className="rules-option-power">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
                <path d="M8 1.5 14.5 8 8 14.5 1.5 8Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
              </svg>
              <span>More power for the agent than today&apos;s rules</span>
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function RulesForm({ mode, from, pricedDeployed, onPropose, onCancel, title = "Change the rules", cancel = true, moved = false, draft: kept, onDraft, asked, optionAsked }: {
  mode: Mode; from: AssetTermsDto | null; pricedDeployed: boolean; onCancel: () => void;
  /** A member's address is new since `from`: the rules can be proposed again with nothing else changed. */
  moved?: boolean;
  /** `filled` says that a figure in them is as it was written in a message. */
  onPropose: (terms: Edited, filled?: boolean) => void;
  /** Where the form was opened from a card: what it was filled from. Its values come in through `draft`. */
  asked?: RulesAsked;
  /** Where the form was opened from an options card: what option it was filled from. */
  optionAsked?: OptionAsked;
  /** Empty where the page around it names it. */
  title?: string; cancel?: boolean;
  /** For an editor that is left and come back to: what it holds, and where to keep it. */
  draft?: Draft; onDraft?: (draft: Draft) => void;
}) {
  const [own, setOwn] = useState(() => kept ?? draftFrom(from));
  const draft = onDraft && kept ? kept : own;
  const setDraft = (next: (d: Draft) => Draft) => {
    const value = next(draft);
    setOwn(value);
    onDraft?.(value);
  };
  const [problems, setProblems] = useState<string[]>([]);
  const coins = coinsOf(mode);
  // Under the page's own name the columns are one level down.
  const Head = title ? "h3" : "h2";
  const [coin, setCoin] = useState<Coin>(coins[0]!);
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (row: string) => setOpen((now) => (now === row ? null : row));
  const base = draftFrom(from);
  const changed = from !== null;
  const filled = asked?.filled ?? null;
  const fields = filled?.draft.fields ?? [];
  const fieldAt = new Map(fields.map((f) => [keyOf(f), f]));
  const option = optionAsked?.filled ?? null;
  // The agent's own end has a row only where a card sets it, and an option always does: nothing filled is out of sight.
  const days = option !== null || fields.some((f) => f.rule === "agentDays");
  const spoken = [...new Set(fields.flatMap((f) => (f.coin ? [f.coin] : [])))];
  // Figures for both coins: both are shown, so that nothing filled is out of sight.
  const both = coins.length > 1 && spoken.length > 1;
  useEffect(() => { if (spoken.length === 1) setCoin(spoken[0]!); }, [filled]);
  useEffect(() => { if (option) setCoin(option.coin); }, [option]);
  const count = changes(draft, base, coins, days);
  const warnings = limitWarnings(draft, mode);
  const standing = !!filled && fields.some((f) => f.filled && heldValue(draft, f) === heldValue(filled.values, f) && heldValue(draft, f) !== heldValue(base, f));
  const use = (offer: DraftRuleChange) => {
    try {
      const next = withChange(draft, offer, mode);
      setDraft(() => next);
    } catch {
      setProblems(["That figure cannot be put in the form."]);
    }
  };
  const speak = (rule: DraftRuleField["rule"], c: Coin | null, pool: string | null = null): ReactNode => {
    const field = fieldAt.get(keyOf({ rule, coin: c, pool }));
    return field && filled ? <Spoken field={field} held={draft} filled={filled} onUse={use} /> : null;
  };
  /** Fields of a pool the form does not list yet, or of no pool at all: said under the pools. */
  const unplaced = fields.filter((f) => f.rule === "poolShareBps" && !draft.pools.some((p) => p.pool === f.pool && p.coin === f.coin));
  // Rules that have ended, or are about to, are proposed again unchanged.
  const renew = changed && Date.parse(from.expiresAt) - Date.now() <= 7 * 86_400_000;
  const set = (c: Coin, key: keyof CoinDraft, v: string) => setDraft((d) => ({ ...d, coins: { ...d.coins, [c]: { ...d.coins[c], [key]: v } } }));
  const setPool = (i: number, part: Partial<Draft["pools"][number]>) => setDraft((d) => ({ ...d, pools: d.pools.map((p, j) => (j === i ? { ...p, ...part } : p)) }));
  const setPrice = (part: Partial<PriceDraft>) => setDraft((d) => ({ ...d, price: { ...d.price, ...part } }));
  const amount = (v: string, c: Coin) => (/^0*(\.0*)?$/.test(v.trim()) ? "Nothing" : `${v} ${c}`);
  const day = draft.days === "1" ? "In a day" : `In ${draft.days} days`;
  const short = (a: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "No address yet");

  const addPool = () => {
    setDraft((d) => ({ ...d, pools: [...d.pools, { pool: "", coin, most: "" }] }));
    setOpen(`pool-${draft.pools.length}`);
  };

  return (
    <form className="rules-form" data-changing={changed || undefined} onSubmit={(e) => {
      e.preventDefault();
      const read = readDraft(draft, mode);
      setProblems(read.problems);
      if (read.problems.length) return;
      if (standing) onPropose(read.terms, true);
      else onPropose(read.terms);
    }}>
      {title && <h2>{title}</h2>}
      {asked && <FillNote note={asked.note} />}
      {optionAsked && <OptionBanner asked={optionAsked} />}
      {filled?.draft.byHand.map((sentence) => <Missing key={sentence} sentence={sentence} />)}
      <div className="rules-columns">
        <div>
          <div className="rules-head">
            <Head>The agent's limits</Head>
            {coins.length > 1 && !both && (
              <span className="rules-coins" role="group" aria-label="Coin">
                {coins.map((c) => <button type="button" key={c} aria-pressed={coin === c} onClick={() => { setCoin(c); setOpen(null); }}><CoinMark coin={c} size={16} />{c}</button>)}
              </span>
            )}
          </div>
          {coins.map((c) => {
            const d = draft.coins[c], b = base.coins[c];
            const lit = (k: keyof CoinDraft) => changed && d[k] !== b[k];
            const rules = { maxAction: "maxAction", period: "maxPeriodSpend", budget: "agentBudget" } as const;
            const simple = (key: "maxAction" | "period" | "budget", icon: IconName, label: string, field: string, step: number) => (
              <Row icon={icon} label={label} value={amount(d[key], c)} was={amount(b[key], c)} lit={lit(key)} dim={changed && !lit(key)} open={open === `${c}-${key}`} onToggle={() => toggle(`${c}-${key}`)} note={speak(rules[key], c)}>
                <Field label={field} hint={c} value={d[key]} step={step} onChange={(v) => set(c, key, v)} />
              </Row>
            );
            const expenses = lit("expenseOp") || lit("expensePeriod");
            const list = (
              <ul key={c} className="rule-rows" aria-label={`What the agent may do with ${c}`} hidden={!both && c !== coin}>
                {simple("maxAction", "up", "At once", `Most in one action, ${c}`, 10)}
                {simple("period", "refresh", day, `Most spent in one period, ${c}`, 25)}
                {simple("budget", "save", "In total", `Most spent while the rules last, ${c}`, 100)}
                <Row icon="wallet" label="Always keep in cash" value={`${d.keep || 0}%`} was={`${b.keep || 0}%`} lit={lit("keep")} dim={changed && !lit("keep")} open={open === `${c}-keep`} onToggle={() => toggle(`${c}-keep`)} note={speak("minLiquidBps", c)}>
                  <Field label={`${c} kept as cash, at least %`} hint="At least, %" value={d.keep} step={5} decimals={2} most={100} onChange={(v) => set(c, "keep", v)} />
                </Row>
                <Row icon="business" label="Expenses" value={amount(d.expenseOp, c) === "Nothing" ? "None" : `${d.expenseOp} at once`} lit={expenses} dim={changed && !expenses} open={open === `${c}-expense`} onToggle={() => toggle(`${c}-expense`)}>
                  <Field label={`Largest single expense, ${c}`} hint="Largest one" value={d.expenseOp} step={10} onChange={(v) => set(c, "expenseOp", v)} />
                  <Field label={`Most for expenses in one period, ${c}`} hint={day} value={d.expensePeriod} step={25} onChange={(v) => set(c, "expensePeriod", v)} />
                </Row>
              </ul>
            );
            return both ? <div key={c}><p className="rules-note"><CoinMark coin={c} size={16} /> {c}</p>{list}</div> : list;
          })}
          {days && (
            <ul className="rule-rows" aria-label="How long the agent may act">
              <Row icon="refresh" label="The agent may act for" value={daysWords(draft.agentDays)} was={daysWords(base.agentDays)} lit={changed && draft.agentDays !== base.agentDays} dim={changed && draft.agentDays === base.agentDays} open={open === "days"} onToggle={() => toggle("days")} note={speak("agentDays", null)}>
                <Field label="The agent acts for this many days (empty: as long as the rules)" value={draft.agentDays} step={1} decimals={0} most={365} onChange={(agentDays) => setDraft((d) => ({ ...d, agentDays }))} />
              </Row>
            </ul>
          )}
        </div>
        <div>
          <div className="rules-head">
            <Head>Lending pools</Head>
            {draft.pools.length < 2 * coins.length && <button type="button" className="rules-add" onClick={addPool}><Icon name="plus" size={14} />Add a lending pool</button>}
          </div>
          <ul className="rule-rows" aria-label="Lending pools">
            {draft.pools.map((p, i) => {
              const was = base.pools[i];
              const lit = changed && JSON.stringify(p) !== JSON.stringify(was);
              return (
                <Row key={i} icon="swap" label={`${draft.pools.length > 1 ? `Pool ${i + 1}` : "Lending pool"} · ${p.coin} · ${short(p.pool)}`} value={`up to ${p.most || 0}%`}
                  was={was ? `up to ${was.most}%` : "not there"} lit={lit} dim={changed && !lit} open={open === `pool-${i}`} onToggle={() => toggle(`pool-${i}`)} note={speak("poolShareBps", p.coin, p.pool)}>
                  <Field address label={`Contract address of pool ${i + 1}`} value={p.pool} onChange={(pool) => setPool(i, { pool })} />
                  {coins.length > 1 && (
                    <label className="rule-field">Coin lent to pool {i + 1}
                      <select value={p.coin} onChange={(e) => setPool(i, { coin: e.target.value as Coin })}>{coins.map((c) => <option key={c}>{c}</option>)}</select>
                    </label>
                  )}
                  <Field label={`Most lent to pool ${i + 1}, % of the group's coin`} value={p.most} step={5} decimals={2} most={100} onChange={(most) => setPool(i, { most })} />
                  <button type="button" className="rules-add" onClick={() => { setDraft((d) => ({ ...d, pools: d.pools.filter((_, j) => j !== i) })); setOpen(null); }}>Remove pool {i + 1}</button>
                </Row>
              );
            })}
          </ul>
          <p className="rules-note">{draft.pools.length ? "The agent lends only to a pool listed here." : "No pool. Nothing can be lent."}</p>
          {filled && unplaced.map((f) => (
            <div className="rule-note" key={keyOf(f)}>
              <p className="rules-note">Lending pool · {f.coin}</p>
              <Spoken field={f} held={draft} filled={filled} onUse={use} />
            </div>
          ))}
          <ul className="rule-rows" aria-label="Expenses and more">
            <Row icon="right" label="Expenses go to" value={draft.payee ? short(draft.payee) : "Nobody"} was={base.payee ? short(base.payee) : "Nobody"} lit={changed && draft.payee !== base.payee} dim={changed && draft.payee === base.payee} open={open === "payee"} onToggle={() => toggle("payee")}>
              <Field address label="Expenses may be paid only to this address (empty: no expenses)" value={draft.payee} onChange={(payee) => setDraft((d) => ({ ...d, payee }))} />
            </Row>
            <Row icon="chevron" label="More" value={mode === "MIXED" ? "How long a day is, price limits" : "How long a day is"}
              lit={changed && (draft.days !== base.days || JSON.stringify(draft.price) !== JSON.stringify(base.price))}
              dim={changed && draft.days === base.days && JSON.stringify(draft.price) === JSON.stringify(base.price)} open={open === "more"} onToggle={() => toggle("more")}>
              <Field label="Spending limits start again every this many days" value={draft.days} step={1} decimals={0} most={365} onChange={(days) => setDraft((d) => ({ ...d, days }))} />
              {mode === "MIXED" && (
                <>
                  <p className="rules-note">Adding one coin at a price is for testing only. A wrong price can move value between members, within these limits. Adding both coins never needs a price.</p>
                  {pricedDeployed || draft.price.on
                    ? <label className="check"><input type="checkbox" checked={draft.price.on} onChange={(e) => setPrice({ on: e.target.checked })} />Let members add one coin alone, at a price</label>
                    : <p>This group was set up without it, so it cannot be turned on.</p>}
                  <details>
                    <summary>Price limits</summary>
                    {PRICE.map(([key, label]) => <Field key={key} label={label} value={draft.price[key]} onChange={(v) => setPrice({ [key]: v })} />)}
                  </details>
                </>
              )}
            </Row>
          </ul>
        </div>
      </div>
      {warnings.length > 0 && <Notice tone="warn"><ul>{warnings.map((w) => <li key={w}>{w}</li>)}</ul></Notice>}
      {problems.length > 0 && <Notice tone="error"><strong>These rules cannot be proposed.</strong><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      <div className="rules-actions">
        <Pill kind="pri" type="submit" disabled={changed && count === 0 && !renew && !moved}>
          {!changed ? "Review" : count ? `${count} ${count === 1 ? "change" : "changes"}` : moved ? "Name the new address" : renew ? "Review the same rules" : "No changes"}
        </Pill>
        {cancel && <button type="button" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}
