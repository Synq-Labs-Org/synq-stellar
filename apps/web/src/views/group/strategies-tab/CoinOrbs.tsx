/** One glass orb for each coin and use: silver for cash, sea for what is lent. Tapped, it says where that money is. */
import { useId, useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { CoinMark } from "../../../ui/Coin.tsx";
import { Orb } from "../../../ui/Orb.tsx";
import { shareWords, type Place } from "./holdings.ts";

const key = (p: Place) => `${p.coin}-${p.use}`;
const figure = (atoms: bigint | null) => (atoms === null ? "Not known" : grouped(atoms));
/** Between 92 and 150 across, by the part of its coin. */
const size = (p: Place) => Math.round(92 + 58 * Math.sqrt((p.thousandths ?? 1000) / 1000));

export function CoinOrbs({ places, beads }: { places: readonly Place[]; /** Whether the agent may still move money to a pool. */ beads: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const id = useId();
  const chosen = places.find((p) => key(p) === open) ?? null;
  const n = places.length;
  return (
    <div className="strategy-map">
      <svg className="strategy-flow" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
        {places.map((p, i) => {
          const x = ((i + .5) / n) * 100;
          const path = `M50 0 C 50 26, ${x} 14, ${x} 40`;
          return (
            <g key={key(p)}>
              <path d={path} data-use={p.use} />
              {p.use === "lent" && beads && <path d={path} className="strategy-beads" />}
            </g>
          );
        })}
      </svg>
      <ul className="strategy-orbs" style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
        {places.map((p) => {
          const text = figure(p.atoms);
          return (
            <li key={key(p)}>
              <button type="button" aria-expanded={open === key(p)} aria-controls={id} onClick={() => setOpen(open === key(p) ? null : key(p))}>
                <span className="strategy-glass" style={{ "--d": `${size(p)}px` } as React.CSSProperties}>
                  <Orb look={p.use === "lent" ? "sea" : "silver"} size={150} spin live />
                  <span className="strategy-words">
                    <span className="strategy-amount" data-long={text.length > 8 || undefined}>{text}</span>
                    <span className="strategy-use">{p.use}</span>
                  </span>
                </span>
                <span className="strategy-coin"><CoinMark coin={p.coin} size={16} />{p.coin}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div id={id} className="strategy-detail" hidden={!chosen}>
        {chosen && (
          <>
            <p>
              <strong>{figure(chosen.atoms)} {chosen.coin}</strong>
              {chosen.thousandths !== null && <span className="muted">{shareWords(chosen.thousandths)} of {chosen.coin}</span>}
              <span className="muted">{chosen.use === "lent" ? "Lending pool" : "Cash"}</span>
            </p>
            {chosen.pools.map((pool) => <code key={pool}>{pool}</code>)}
            {chosen.use === "cash" && chosen.setAside > 0n && <p className="muted">{grouped(chosen.setAside)} {chosen.coin} of it is set aside for withdrawals.</p>}
          </>
        )}
      </div>
    </div>
  );
}
