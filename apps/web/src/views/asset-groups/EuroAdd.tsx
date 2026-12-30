/**
 * The Add money form of a euro group. It only draws: the figures of the deposit, the request and the approval that
 * follows are `AddMoney`'s, so what is signed is read from the request itself, as for every other group.
 */
import type { CSSProperties, ReactNode } from "react";
import { api } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import { amountProblem, typedAtoms } from "../../lib/asset-groups.ts";
import { Notice, Pill } from "../../ui/components.tsx";
import { Isolated } from "../../ui/Isolated.tsx";
import { Orb } from "../../ui/Orb.tsx";
import { euros } from "./euro-money.ts";
import "./euro.css";

export const FROZEN = "Circle has frozen this vault's EURC. It can't move for now.";

/** The member's own account's EURC. Null while it is not known: an account not read is never "none". */
function useOwnEuros(): { have: bigint | null; reading: boolean } {
  const read = useResource("balances", (signal) => api("myBalances", { signal }), 15_000);
  const list = read.data?.account?.balances;
  return { have: list ? BigInt(list.find((b) => b.asset === "EURC")?.atoms ?? "0") : null, reading: read.loading && !read.data };
}

export function EuroAdd({ name, value, onChange, held, note, closed, frozen, ready, onSubmit }: {
  name: string | undefined; value: string; onChange: (text: string) => void;
  /** What the vault holds now; null when not known. */
  held: bigint | null;
  /** What is said of a filled field, a failed look and the like. */
  note?: ReactNode;
  /** Why nothing can be added to this group now. */
  closed: ReactNode | null;
  frozen: boolean; ready: boolean; onSubmit: () => void;
}) {
  const { have, reading } = useOwnEuros();
  const typed = typedAtoms(value) ?? 0n;
  const problem = amountProblem(value) ?? (have !== null && typed > have ? "You have less than that." : null);
  const said = (atoms: bigint | null) => (atoms !== null ? euros(atoms) : reading ? "…" : "Not known");
  const heading = <h3 className="euro-to">To <Isolated>{name ?? "this vault"}</Isolated></h3>;

  if (frozen) {
    return (
      <div className="euro-add">
        {heading}
        <Notice tone="warn">{FROZEN}</Notice>
        <Pill kind="sur" className="euro-main" disabled>Add money</Pill>
      </div>
    );
  }
  if (closed) return <div className="euro-add">{heading}<Notice tone="warn">{closed}</Notice></div>;
  if (have === 0n) {
    return (
      <div className="euro-add">
        {heading}
        <Notice tone="warn">You have no EURC.</Notice>
        <p className="euro-source">
          This is the test network. Test EURC comes from Circle's test faucet, faucet.circle.com. Someone who has EURC can also send it to you in Sync.
        </p>
      </div>
    );
  }
  return (
    <form className="euro-add" aria-label="Add money" onSubmit={(e) => { e.preventDefault(); if (ready && !problem) onSubmit(); }}>
      {heading}
      <div className="euro-orb">
        <Orb look="silver" size={136} />
        <label style={{ "--chars": Math.max(1, value.length) } as CSSProperties}>
          <span className="euro-amount"><span aria-hidden="true">€</span>
            <input inputMode="decimal" autoComplete="off" placeholder="0" aria-label="Amount in EURC" value={value} onChange={(e) => onChange(e.target.value)}
              aria-invalid={problem ? true : undefined} />
          </span>
          <span aria-hidden="true">EURC</span>
        </label>
      </div>
      {problem && <p className="bad" role="alert">{problem}</p>}
      {note}
      <dl className="euro-facts">
        <div><dt>You have</dt><dd>{said(have)}</dd></div>
        <div><dt>Vault after</dt><dd>{said(held === null ? null : held + typed)}</dd></div>
        <div><dt>Network fee</dt><dd>Paid by Sync</dd></div>
      </dl>
      <Pill kind="pri" type="submit" className="euro-main" disabled={!ready || !!problem}>{typed > 0n ? `Add ${euros(typed)}` : "Add money"}</Pill>
    </form>
  );
}
