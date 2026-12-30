/** One transfer from another chain in the wallet's activity. It counts as money in only where the ledger has it. */
import { TxLink } from "../../ui/components.tsx";
import { Avatar } from "../../ui/icons.tsx";
import { dateTime } from "../../lib/network.ts";
import { grouped } from "../../lib/amount.ts";
import type { Arrival } from "./useFromChain.ts";
import { fullName } from "./parts.tsx";

/** Only ones the server saw leave: a transfer that may never have been sent is not listed. */
export const chainSeen = (a: Arrival): boolean => a.sources.some((s) => s.state !== "REJECTED") || a.state === "CREDITED" || a.state === "RECOVERED";

const STATUS: Partial<Record<Arrival["state"], string>> = {
  CREDITED: "Arrived", PAID_WITHOUT_CREDIT: "Arrived", RECOVERED: "Came back", RECOVERY_NEEDED: "Coming back",
};

export function ChainRow({ arrival, open, onToggle }: { arrival: Arrival; open: boolean; onToggle: () => void }) {
  // Into a group: it never passed through the account, so it is not shown as money received there.
  const joined = arrival.kind === "GROUP" && arrival.state === "CREDITED";
  const status = joined ? "Added" : STATUS[arrival.state] ?? "On its way";
  const inside = !joined && (arrival.state === "CREDITED" || arrival.state === "PAID_WITHOUT_CREDIT");
  const atoms = arrival.state === "CREDITED" ? arrival.creditedAtoms : arrival.amountAtoms;
  const amount = atoms === null ? "Not known" : `${grouped(atoms)} USDC`;
  const chain = arrival.sourceDomain === undefined ? "the other chain" : fullName(arrival.sourceDomain);
  return (
    <li className="activity-row" data-open={open || undefined}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        <Avatar name={chain} size={36} />
        <span className="grow"><bdi>{arrival.kind === "GROUP" ? "To a group, from another chain" : "From another chain"}</bdi><span className="muted">{status}, {dateTime(arrival.createdAt)}</span></span>
        <span className={inside ? "activity-amount in" : "activity-amount"}>{inside && atoms !== null ? "+" : ""}{amount}</span>
      </button>
      {open && (
        <dl className="activity-facts">
          <div><dt>Status</dt><dd>{inside || joined ? "Confirmed on the ledger." : `${status}.`}</dd></div>
          {arrival.creditTxHash && <div><dt>Receipt</dt><dd><TxLink hash={arrival.creditTxHash} label="On the ledger" /></dd></div>}
          {arrival.recoveries.map((r) => <div key={r.txHash}><dt>Came back</dt><dd><TxLink hash={r.txHash} label="On the ledger" /></dd></div>)}
          {arrival.sources.map((s) => <div key={s.txHash}><dt>Sent on {chain}</dt><dd><code className="hash">{s.txHash}</code></dd></div>)}
        </dl>
      )}
    </li>
  );
}
