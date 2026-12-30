/** Figures with their coin's mark, and the rows of what was agreed. The coin is said to a screen reader too. */
import { CoinMark } from "../../../ui/Coin.tsx";
import type { Agreed, Figure } from "./plain.ts";

const GLYPHS: Record<Agreed["key"], string> = {
  once: "M8 2.5 13.5 8 8 13.5 2.5 8z", day: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5",
  keep: "M3.5 7.5h9v6h-9zM5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2", lend: "M3 11l4-4 2 2 4-5M9.5 4H13v3.5", pay: "M2.5 4.5h11v7h-11zM2.5 7h11",
  price: "M8 2.5v11M2.5 8h11", words: "M4 2.5h8v11H4zM6 6h4M6 8.5h4M6 11h2",
};

export const Glyph = ({ d, size = 17 }: { d: string; size?: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function Figures({ figures }: { figures: readonly Figure[] }) {
  return (
    <>
      {figures.map((f, i) => (
        <span className="decide-figure" key={i}>
          {f.text}
          {f.coin && <><CoinMark coin={f.coin} size={16} />{!f.named && <span className="sr-only">{f.coin}</span>}</>}
        </span>
      ))}
    </>
  );
}

/**
 * `rows` null: it cannot be read, which is said and never shown as nothing. `reading`: the answer has not come yet, and
 * "Not known" would be said too early.
 */
export function AgreedRows({ rows, reading = false }: { rows: readonly Agreed[] | null; reading?: boolean }) {
  const shown: readonly Agreed[] = rows ?? (["once", "day", "keep", "lend", "pay", "price", "words"] as const).map((key) => ({
    key, label: { once: "Moves at once, at most", day: "Moves in a day, at most", keep: "Always keeps in cash", lend: "Lends", pay: "Pays expenses", price: "Adding one coin at a price", words: "Written terms" }[key],
    figures: [{ text: reading ? "…" : "Not known" }],
  }));
  return (
    <dl className="decide-rows" aria-busy={reading && !rows}>
      {shown.map((r) => (
        <div key={r.key}>
          <span className="decide-glyph" aria-hidden="true"><Glyph d={GLYPHS[r.key]} /></span>
          <dt>{r.label}{r.note && <small>{r.note}</small>}</dt>
          <dd><Figures figures={r.figures} /></dd>
        </div>
      ))}
    </dl>
  );
}
