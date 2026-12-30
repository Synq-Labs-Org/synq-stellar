/** Small pieces both ways between chains share: the glass with the amount, the chain list, the steps and the waiting line. */
import type { CSSProperties, ReactNode } from "react";
import { grouped } from "../../lib/amount.ts";
import { chainByDomain } from "../../lib/chains.ts";
import { Pill } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Orb } from "../../ui/Orb.tsx";

const MARKS: Record<number, string> = { 26: "ARC", 6: "BASE", 0: "ETH", 3: "ARB", 2: "OP" };
const SHORT: Record<number, string> = { 26: "Arc", 6: "Base", 0: "Ethereum", 3: "Arbitrum", 2: "OP" };
/** The chain's everyday name. Every one here is its test network, which the screens before signing say in full. */
export const shortName = (domain: number | undefined): string => SHORT[domain ?? -1] ?? "the other chain";
export const fullName = (domain: number): string => chainByDomain(domain)?.name.replace("Testnet", "testnet") ?? shortName(domain);

/** "usually 7 s", "usually 16 min". */
export const usually = (seconds: number): string => (seconds < 60 ? `usually ${seconds} s` : `usually ${Math.ceil(seconds / 60)} min`);
export const usuallyFirst = (seconds: number): string => `U${usually(seconds).slice(1)}`;

/** The money in its glass body. The glass turns only while the money is moving. */
export function Amount({ atoms, moving = false }: { atoms: string | null; moving?: boolean }) {
  const said = atoms === null ? "Not known" : grouped(atoms);
  return (
    <div className="chain-orb">
      <Orb look="silver" size={130} spin={moving} live={moving} />
      <p style={{ "--digits": Math.max(5, said.length) } as CSSProperties}><strong>{said}</strong> <span>USDC</span></p>
    </div>
  );
}

export function ChainMark({ domain }: { domain: number }) {
  return <span className="chain-mark" aria-hidden="true">{MARKS[domain] ?? "?"}</span>;
}

/** The order they are listed in; one this page does not know goes last. */
const ORDER = [6, 0, 3, 2, 26];
const place = (domain: number): number => (ORDER.indexOf(domain) + ORDER.length + 1) % (ORDER.length + 1);
export const inOrder = <T,>(list: readonly T[], domainOf: (one: T) => number): T[] => [...list].sort((a, b) => place(domainOf(a)) - place(domainOf(b)));

/** One of several chains, chosen before going on. */
export function ChainList({ title, action, chains, picked, onPick, onGo }: {
  title: string; action: string; chains: readonly { domain: number; says: string }[]; picked: number;
  onPick: (domain: number) => void; onGo: () => void;
}) {
  return (
    <div className="chain-step">
      <h3>{title}</h3>
      <div role="radiogroup" aria-label={title} className="chain-list">
        {inOrder(chains, (c) => c.domain).map((c) => (
          <label key={c.domain} className="chain-pick">
            <input type="radio" name="chain" checked={picked === c.domain} onChange={() => onPick(c.domain)} />
            <ChainMark domain={c.domain} />
            <span className="chain-pick-name">{shortName(c.domain)}</span>
            <span className="muted">{c.says}</span>
          </label>
        ))}
      </div>
      <Pill kind="pri" onClick={onGo}>{action}</Pill>
    </div>
  );
}

export type StepState = "done" | "now" | "late" | "stopped" | "todo";
export interface Stage { label: ReactNode; state: StepState; note?: ReactNode }
const SAID: Record<StepState, string> = { done: "Done", now: "Now", late: "Taking longer", stopped: "Stopped", todo: "Not yet" };

export function Steps({ stages }: { stages: readonly Stage[] }) {
  return (
    <ol className="chain-stages">
      {stages.map((s, i) => (
        <li key={i} data-state={s.state} aria-current={s.state === "now" || s.state === "late" ? "step" : undefined}>
          <i aria-hidden="true">{s.state === "done" ? <Icon name="check" size={14} /> : s.state === "stopped" ? <Icon name="cross" size={14} /> : null}</i>
          <span>{s.label}<span className="sr-only">. {SAID[s.state]}.</span>{s.note && <small>{s.note}</small>}</span>
        </li>
      ))}
    </ol>
  );
}

/** Something is being waited for and the button is not for pressing. */
export function Waiting({ says, button }: { says: string; button: string }) {
  return (
    <>
      <p className="chain-asking" role="status"><i aria-hidden="true" />{says}</p>
      <Pill disabled>{button}</Pill>
    </>
  );
}
