/** What adding a pool changes, row by row, in place of the plain list of changes. */
import { Icon } from "../../../ui/icons.tsx";
import type { PoolChange } from "./words.ts";
import "./pools.css";

export function PoolRows({ change, expired }: { change: PoolChange; expired: boolean }) {
  return (
    <>
      {expired && <p className="pools-nothing">Nothing changed. {change.before === 1 ? "One pool, as before." : "The old rules still apply."}</p>}
      <dl className="pools-rows">
        <div>
          <dt>Lending pools</dt>
          <dd>{change.pools}</dd>
          <dd className="pools-count">
            <span className="sr-only">from </span>{change.before}
            <Icon name="right" size={14} /><span className="sr-only">to </span>{change.after}
          </dd>
        </div>
        <div>
          <dt>Who runs it</dt>
          {change.added.map((a) => (
            <dd key={a.pool}>{a.name}. {a.warnings.length ? a.warnings.join(" ") : "Nothing more is known about it here."}</dd>
          ))}
        </div>
        <div>
          <dt>Most lent</dt>
          {change.most.map((line) => <dd key={line}>{line}</dd>)}
        </div>
        <div>
          <dt>Risk</dt>
          <dd>A pool can lose money or pay back late. Using two does not remove that.</dd>
        </div>
      </dl>
    </>
  );
}
