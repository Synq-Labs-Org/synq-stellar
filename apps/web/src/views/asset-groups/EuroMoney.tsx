/** The Money tab of a euro group: what the vault holds, the two ways in and out, and each person's part. */
import type { CSSProperties } from "react";
import { Pill } from "../../ui/components.tsx";
import { Avatar } from "../../ui/icons.tsx";
import { Isolated } from "../../ui/Isolated.tsx";
import { issuerPowers } from "../../lib/coins.ts";
import { OrbSlot } from "../group/orb.tsx";
import { euros, type EuroRow } from "./euro-money.ts";
import "./euro.css";

/** `held` null: said as "…" while being read, and "Not known" after. */
export function EuroTop({ held, reading, closed, addHref, onTakeOut }: {
  held: bigint | null; reading: boolean; closed: boolean; addHref: string; onTakeOut: () => void;
}) {
  const figure = held !== null ? euros(held) : reading ? "…" : "Not known";
  return (
    <>
      <OrbSlot size="large">
        <p className="euro-total" style={{ "--chars": figure.length } as CSSProperties}>
          <strong>{figure}</strong><span>EURC<span className="sr-only"> in the vault</span></span>
        </p>
      </OrbSlot>
      <div className="euro-actions" data-closed={closed ? "" : undefined}>
        <Pill kind="pri" href={addHref}>Add money</Pill>
        <Pill kind="sur" onClick={onTakeOut}>Take out</Pill>
      </div>
    </>
  );
}

export function EuroPeople({ rows, reading }: { rows: readonly EuroRow[]; reading: boolean }) {
  return (
    <section className="euro-people" aria-label="Each person's part">
      <ul>
        {rows.map((row) => (
          <li key={row.address || row.userId}>
            <Avatar name={row.name} seed={row.userId ?? row.address} size={34} />
            <span><Isolated>{row.name}</Isolated></span>
            <b>{row.atoms !== null ? euros(row.atoms) : reading ? "…" : "Not known"}</b>
          </li>
        ))}
      </ul>
      <p className="euro-issuer">{issuerPowers("EURC")}</p>
    </section>
  );
}
