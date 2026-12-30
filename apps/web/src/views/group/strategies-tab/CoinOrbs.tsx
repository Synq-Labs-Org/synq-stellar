/** One glass orb for each coin and use: silver for cash, sea for what is lent. Tapped, it says where that money is. */
import { useId, useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { CoinMark } from "../../../ui/Coin.tsx";
import { Orb } from "../../../ui/Orb.tsx";
import { shareWords, type Place } from "./holdings.ts";

const key = (p: Place) => `${p.coin}-${p.use}`;
const figure = (atoms: bigint | null) => (atoms === null ? "Not known" : grouped(atoms));
/** What fits inside an orb: cut to two places, then to whole coins, then to millions and up. Never rounded up. */
function inside(atoms: bigint | null): string {
  const full = figure(atoms);
  if (atoms === null) return full;
  const two = full.replace(/(\.\d\d)\d+$/, "$1");
  if (atoms > 0n && /^0(\.0+)?$/.test(two)) return "<0.01";
  if (two.length <= 8) return two;
  const whole = atoms / 10_000_000n;
  for (const [unit, letters] of [[10n ** 12n, "tn"], [10n ** 9n, "bn"], [10n ** 6n, "m"]] as const) if (whole >= unit) return `${whole / unit}${letters}`;
  return full.split(".")[0]!;
}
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
          const text = inside(p.atoms), full = figure(p.atoms);
          return (
            <li key={key(p)}>
              <button type="button" title={p.atoms === null ? undefined : `${full} ${p.coin} ${p.use}`} aria-expanded={open === key(p)} aria-controls={id} onClick={() => setOpen(open === key(p) ? null : key(p))}>
                <span className="strategy-glass" style={{ "--d": `${size(p)}px` } as React.CSSProperties}>
                  <Orb look={p.use === "lent" ? "sea" : "silver"} size={150} spin live />
                  <span className="strategy-words">
                    <span className="strategy-amount" data-long={text.length > 6 || undefined} aria-hidden={text !== full || undefined}>{text}</span>
                    {text !== full && <span className="sr-only">{full}</span>}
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
