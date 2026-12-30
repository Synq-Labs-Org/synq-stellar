/** Small pieces of the Money tab's page and sheets. */
import { useEffect, useId, type ReactNode } from "react";
import type { Coin } from "../../../lib/asset-groups.ts";
import { CoinAmount } from "../parts.tsx";
import "./sheets.css";

/** A choice of two or three, drawn as one pill. Real radio buttons, so the arrow keys move between them. */
export function Choice<T extends string>({ label, value, options, onChange, quiet = false }: {
  label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; quiet?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className={quiet ? "money-choice quiet" : "money-choice"}>
      <legend className="sr-only">{label}</legend>
      {options.map(([key, text]) => (
        <label key={key}><input type="radio" name={name} checked={value === key} onChange={() => onChange(key)} />{text}</label>
      ))}
    </fieldset>
  );
}

/** One chip per coin. What cannot be told is "Not known", never 0. */
export function Coins({ figures }: { figures: readonly (readonly [Coin, bigint | string | null])[] }) {
  return <p className="money-chips">{figures.map(([coin, atoms]) => <span key={coin}><CoinAmount coin={coin} atoms={atoms} /></span>)}</p>;
}

/** A step of a sheet that goes on in another panel does not slide in a second time. */
export function useStillSheet(still: boolean): void {
  useEffect(() => {
    if (!still) return;
    document.documentElement.dataset.sheetStill = "";
    return () => { delete document.documentElement.dataset.sheetStill; };
  }, [still]);
}

export function Big({ children, note }: { children: ReactNode; note: string }) {
  return <p className="money-big"><strong>{children}</strong><span>{note}</span></p>;
}
