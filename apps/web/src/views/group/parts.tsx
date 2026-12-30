/**
 * Small pieces of the group's pages that more than one tab uses. The builders of the tabs use them and do not change
 * them: what only one tab needs goes in that tab's own files. Plain figures in, no server shapes.
 */
import { useId, type ReactNode } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import type { Coin } from "../../lib/asset-groups.ts";
import { Isolated } from "../../ui/Isolated.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { Avatar, Icon, type IconName } from "../../ui/icons.tsx";
import { Face } from "../../ui/Person.tsx";
import "./parts.css";

/** One amount with its coin's mark. What cannot be read is "Not known", never nothing. Coins are never added together. */
export function CoinAmount({ coin, atoms, size = "m" }: { coin: Coin; atoms: string | bigint | null; size?: "s" | "m" | "l" }) {
  return (
    <span className={`coin-amount coin-amount-${size}`}>
      <span className="coin-figure">{atoms === null ? "Not known" : grouped(atoms)}</span>
      <CoinMark coin={coin} size={size === "l" ? 24 : size === "m" ? 18 : 16} />
      <span className="sr-only">{coin}</span>
    </span>
  );
}

/** Label on the left, value on the right, a hairline between rows. */
export function AmountRows({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="amount-rows">
      {/* Two rows may carry one name, such as two transfers: the place tells them apart. */}
      {rows.map(([name, value], i) => <div key={`${i}:${name}`} data-long={(typeof value === "string" && value.length > 32) || undefined}>
        <dt>{name}</dt><dd>{typeof value === "string" ? <Isolated>{value}</Isolated> : value}</dd>
      </div>)}
    </dl>
  );
}

/**
 * A person's face with a ring around it: `part` of `whole` of the ring is lit (both whole numbers, such as shares), or all
 * of it when `signed`. The ring is decoration: say the same in words beside it.
 */
export function RingFace({ person, size = 44, part, whole, signed, dim = false }: {
  person: Pick<Profile, "userId" | "displayName"> & { photo?: number | null };
  size?: number;
  part?: bigint | undefined;
  whole?: bigint | undefined;
  signed?: boolean | undefined;
  dim?: boolean;
}) {
  // Thousandths, cut in whole numbers: a drawing only, never an amount.
  const thousandths = signed ? 1000 : part !== undefined && whole !== undefined && whole > 0n ? Number((part * 1000n) / whole) : 0;
  const outer = size + 10;
  const photo = person.photo ?? null;
  return (
    <span className="ring-face" data-dim={dim ? "" : undefined} data-signed={signed ? "" : undefined} style={{ width: outer, height: outer }} aria-hidden="true">
      <svg viewBox="0 0 100 100" width={outer} height={outer}>
        <circle className="ring-track" cx="50" cy="50" r="47" />
        {thousandths > 0 && <circle className="ring-lit" cx="50" cy="50" r="47" pathLength="1000" strokeDasharray={`${thousandths} 1000`} />}
      </svg>
      {photo !== null ? <Face person={{ ...person, photo }} size={size} /> : <Avatar name={person.displayName} seed={person.userId} size={size} />}
    </span>
  );
}

/** A list of one-line things: a mark or face, words, and something at the right. */
export function LineList({ label, children }: { label: string; children: ReactNode }) {
  return <ul className="line-list" aria-label={label}>{children}</ul>;
}

/** `onToggle` makes the line a button that opens `children` under it. */
export function Line({ lead, icon, title, note, end, open, onToggle, children }: {
  lead?: ReactNode; icon?: IconName; title: ReactNode; note?: ReactNode; end?: ReactNode;
  open?: boolean; onToggle?: () => void; children?: ReactNode;
}) {
  const id = useId();
  const inside = (
    <>
      {lead ?? (icon && <span className="line-icon"><Icon name={icon} size={17} /></span>)}
      <span className="line-words"><span>{title}</span>{note && <small>{note}</small>}</span>
      {end !== undefined && <span className="line-end">{end}</span>}
    </>
  );
  return (
    <li className="line">
      {onToggle
        ? <button type="button" className="line-row" aria-expanded={!!open} aria-controls={id} onClick={onToggle}>{inside}</button>
        : <div className="line-row">{inside}</div>}
      {onToggle ? <div id={id} className="line-more" hidden={!open}>{open && children}</div> : children}
    </li>
  );
}

/** Where there is nothing: what it is in a few words, one line, and at most one thing to do. */
export function Empty({ title, line, figure, children }: { title: string; line?: ReactNode; figure?: ReactNode; children?: ReactNode }) {
  return (
    <div className="group-empty">
      {figure}
      <h2>{title}</h2>
      {line && <p>{line}</p>}
      {children}
    </div>
  );
}
