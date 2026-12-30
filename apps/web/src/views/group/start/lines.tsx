/** The rules in a few lines, and every one of them behind "Read every rule". */
import { useState } from "react";
import { coinAmount, MODE_NAME, type Mode } from "../../../lib/asset-groups.ts";
import { expenseWords } from "../../../lib/asset-groups-rules.ts";
import { Facts } from "../../../ui/components.tsx";
import { Icon } from "../../../ui/icons.tsx";
import { Sheet } from "../../../ui/Sheet.tsx";
import { isolated } from "./faces.tsx";
import { inDays } from "../decisions-tab/plain.ts";
import type { CodeCheck, KnownPool } from "./pools.ts";
import { ruleLines, shortAddress, type Shown } from "./words.ts";
import { reviewedPools } from "../../../lib/asset-groups-terms.ts";

export function RuleList({ shown }: { shown: Shown }) {
  return (
    <ul className="start-rules" aria-label="The rules">
      {ruleLines(shown).map((l) => <li key={l.text}><span aria-hidden="true"><Icon name={l.icon} size={15} /></span>{l.text}</li>)}
    </ul>
  );
}

const share = (bps: bigint): string => `${bps / 100n}${bps % 100n ? `.${String(bps % 100n).padStart(2, "0")}` : ""}%`;

/** Every rule of what is about to be proposed. Once proposed, the words come from the signed bytes instead. */
export function EveryProposed({ shown, mode, founders }: { shown: Shown; mode: Mode; founders: readonly string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="start-quiet" onClick={() => setOpen(true)}>Read every rule</button>
      {open && (
        <Sheet title="Every rule" onClose={() => setOpen(false)}>
          {shown.coins.map((c) => {
            const l = shown.limits[c];
            return (
              <section key={c}>
                <h3 className="sub">{c}</h3>
                <Facts items={[
                  ["At once, at most", coinAmount(l.action, c)], ["In one period, at most", coinAmount(l.period, c)],
                  ["While these rules last", coinAmount(l.total, c)], ["Always kept in cash", share(l.keepBps)],
                  ["One expense, at most", expenseWords(shown.rules, c, "once")], ["Expenses in one period", expenseWords(shown.rules, c, "period")],
                ]} />
              </section>
            );
          })}
          <section>
            <h3 className="sub">Lending pools</h3>
            {shown.pools.length ? <Facts items={shown.pools.map((p) => [`${p.coin} to ${p.address}`, `at most ${share(p.bps)}`] as const)} /> : <p className="muted">None.</p>}
          </section>
          <section>
            <h3 className="sub">The rest</h3>
            <Facts items={[
              ["Group holds", MODE_NAME[mode]], ["Members", isolated(founders, ", ")], ["Expenses paid to", shown.payee ?? "Nobody"],
              ["Limits start again every", inDays(shown.periodSeconds)], ["Adding one coin at a price", shown.priced ? "On, for testing only" : "Off"],
              ["Written terms", "None"],
              ["Time to sign", "14 days"], ["Rules end", "In a year"],
            ]} />
          </section>
        </Sheet>
      )}
    </>
  );
}

/** What a signer is told where the code could not be read. */
const NOT_KNOWN = "Whether this pool runs the code Sync reviewed is not known: it could not be read just now.";

function PoolNote({ address, known, check, onAgain, signing, otherHash = false }: {
  address: string; known: KnownPool | undefined; check: CodeCheck; onAgain: () => void; signing: boolean; otherHash?: boolean;
}) {
  const [whole, setWhole] = useState(false);
  const listed = reviewedPools().find((p) => p.pool === address);
  return (
    <li>
      <strong>{known?.name ?? listed?.name ?? "Lending pool"}</strong>
      <button type="button" className="start-address" aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? address : shortAddress(address)}</button>
      {otherHash ? <p className="start-amber" role="status">The code hash in these rules is not the code Sync reviewed, so it cannot be {signing ? "signed" : "proposed"}.</p>
        : check === "other" ? <p className="start-amber" role="status">This pool does not run the code Sync reviewed, so it cannot be {signing ? "signed" : "proposed"}.</p>
          : check === "unread" ? <><p className="start-amber" role="status">{signing ? NOT_KNOWN : "The pool's code could not be checked."}</p><button type="button" className="start-quiet" onClick={onAgain}>Check again</button></>
            : check === "reading" ? <small role="status">Checking its code…</small>
              : <small>{signing ? "It runs the code Sync reviewed." : known ? "From Sync's list" : "An address you added"}</small>}
      {listed?.warnings?.map((line) => <p key={line} className="start-amber">{line}</p>)}
    </li>
  );
}

/** The pools these rules would lend to, before they are proposed or, with `signing`, before they are signed. */
export function PoolNotes({ addresses, known, check, onAgain, signing = false, otherHash }: {
  addresses: readonly string[]; known: readonly KnownPool[]; check: (address: string) => CodeCheck; onAgain: () => void; signing?: boolean;
  otherHash?: (address: string) => boolean;
}) {
  if (!addresses.length) return null;
  return (
    <ul className="start-pools" aria-label="Lending pools">
      {addresses.map((a) => <PoolNote key={a} address={a} known={known.find((p) => p.address === a)} check={check(a)} onAgain={onAgain} signing={signing} otherHash={otherHash?.(a) ?? false} />)}
    </ul>
  );
}
