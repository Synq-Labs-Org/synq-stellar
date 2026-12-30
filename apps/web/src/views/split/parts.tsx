/** Small pieces shared by the split, private ask and proof screens. */
import type { ReactNode } from "react";
import { CoinMark } from "../../ui/Coin.tsx";
import { Orb } from "../../ui/Orb.tsx";
import "./split.css";

export function Rows({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return <dl className="split-rows">{items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

/** A card's total: the figure and the coin's mark, with the coin's name for a screen reader. */
export function CardTotal({ amount, coin }: { amount: string; coin: "XLM" | "USDC" | null }) {
  return <span className="split-total">{amount}{coin && <><CoinMark coin={coin} size={18} /><span className="sr-only">{coin}</span></>}</span>;
}

export function OrbFigure({ amount, unit, size = 112, dim = false }: { amount: string; unit: string; size?: number; dim?: boolean }) {
  return (
    <figure className="split-orb" data-dim={dim || undefined} style={{ width: size, height: size, margin: "0 auto" }}>
      <Orb look="silver" size={size} />
      <figcaption><strong>{amount}</strong><span>{unit}</span></figcaption>
    </figure>
  );
}

export function Status({ tone = "wait", children }: { tone?: "wait" | "warn" | "good"; children: ReactNode }) {
  return <p className="split-status" data-tone={tone} role={tone === "warn" ? "alert" : "status"}>{children}</p>;
}

export function Toggle<T extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; disabled?: boolean;
}) {
  return (
    <div className="split-toggle" role="group" aria-label={label}>
      {options.map(([key, words]) => (
        <button key={key} type="button" aria-pressed={key === value} disabled={disabled} onClick={() => onChange(key)}>{words}</button>
      ))}
    </div>
  );
}

export const Letter = ({ name }: { name: string }) => <span className="split-letter" aria-hidden="true">{[...name.trim()][0]?.toUpperCase() ?? "?"}</span>;
