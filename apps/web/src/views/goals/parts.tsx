/** Small pieces of the goal screens. */
import { useId, type CSSProperties, type ReactNode } from "react";
import type { Goal } from "@sync-stellar/schemas";
import { grouped, parseDecimal } from "../../lib/amount.ts";
import { people, progress, quickAmounts } from "../../lib/goals.ts";
import { shortAddress } from "../../lib/payments.ts";
import type { Member, Names } from "../../types.ts";
import { Avatar } from "../../ui/icons.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { Orb, orbLook } from "../../ui/Orb.tsx";
import "./goals.css";

export const amountOf = (atoms: string | bigint, asset: string): string => `${grouped(atoms)} ${asset}`;
export const firstName = (name: string): string => name.split(" ")[0] ?? name;

export const nameOf = (names: Names, personId: string | null, address: string): string =>
  (personId ? names(personId) : shortAddress(address));
export const payeeName = (goal: Goal, names: Names): string => nameOf(names, goal.payeeId, goal.terms.payee);

export const dayOf = (seconds: string | number): string =>
  new Date(Number(seconds) * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
export const momentOf = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export type Tone = "open" | "good" | "warn" | "off";

/** The ring around an orb: how much of the target is in. */
export function Ring({ part, size, tone = "open" }: { part: number; size: number; tone?: Tone }) {
  const r = size / 2 - 3;
  const round = 2 * Math.PI * r;
  return (
    <svg className={`goal-ring goal-ring-${tone}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} />
      {part > 0 && <circle className="goal-ring-part" cx={size / 2} cy={size / 2} r={r} strokeDasharray={`${part * round} ${round}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
    </svg>
  );
}

/** The goal's orb with its ring, and its people standing around it. */
export function GoalOrbit({ goal, names, now, tone, children, label }: {
  goal: Goal; names: Names; now: number; tone: Tone; children: ReactNode; label: (person: ReturnType<typeof people>[number]) => ReactNode;
}) {
  const everyone = people(goal, now);
  return (
    <div className="goal-orbit" data-many={everyone.length > 8 ? "" : undefined}>
      <div className="goal-middle">
        <Orb look={orbLook(goal.id)} size={180} />
        <Ring part={progress(goal)} size={214} tone={tone} />
        <div className="goal-over">{children}</div>
      </div>
      <ul className="goal-people" aria-label="Who is in it">
        {everyone.map((person, i) => {
          const angle = (i / everyone.length) * 2 * Math.PI - Math.PI / 2;
          const name = person.me ? "You" : firstName(nameOf(names, person.personId, person.address));
          return (
            <li key={person.address} data-mark={person.mark} style={{ "--x": Math.cos(angle).toFixed(3), "--y": Math.sin(angle).toFixed(3) } as CSSProperties}>
              <Avatar name={nameOf(names, person.personId, person.address)} seed={person.personId ?? person.address} size={34} />
              <span>{name}</span>
              <small>{label(person)}</small>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A typed amount inside an orb, with one-tap figures under it. The text is what is kept, so nothing typed is rewritten. */
export function Amount({ value, onChange, most, asset, look, disabled, label }: {
  value: string; onChange: (value: string) => void; most: bigint | null; asset: "USDC" | "XLM"; look: string; disabled: boolean; label: string;
}) {
  const id = useId();
  const chips = most === null ? [] : quickAmounts(most);
  return (
    <>
      <div className="goal-amount">
        <Orb look={orbLook(look)} size={150} />
        <div>
          <label htmlFor={id} className="sr-only">{label}</label>
          <input id={id} inputMode="decimal" autoComplete="off" placeholder="0" value={value} disabled={disabled}
            style={{ "--chars": Math.max(3, value.length) } as CSSProperties} onChange={(e) => onChange(e.target.value.replace(",", "."))} />
          <span><CoinMark coin={asset} size={14} /> {asset}</span>
        </div>
      </div>
      {chips.length > 0 && (
        <div className="goal-chips">
          {chips.map((n) => (
            <button type="button" key={String(n)} disabled={disabled} aria-pressed={parseDecimal(value, 7) === n} onClick={() => onChange(grouped(n).replace(/,/g, ""))}>
              {n === most ? `All ${grouped(n)}` : grouped(n)}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export function Lines({ lines }: { lines: readonly (readonly [string, ReactNode])[] }) {
  return <dl className="goal-lines">{lines.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>;
}

export const membersById = (members: readonly Member[]) => new Map(members.map((m) => [m.userId, m]));
