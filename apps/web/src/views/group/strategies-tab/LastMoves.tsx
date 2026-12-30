/**
 * The agent's moves, as the group's events have them. No amount is sent for these, so none is shown; with none sent,
 * nothing is said rather than "none".
 */
import type { ChatEvent } from "@sync-stellar/schemas";
import { eventAction, eventTransaction, latestPerTransaction } from "../../../lib/events.ts";
import { dateTime } from "../../../lib/network.ts";
import { TRANSACTION_DETAIL, transactionStatus } from "../../../lib/status.ts";
import { StatusTag, TxLink } from "../../../ui/components.tsx";

/**
 * The kinds of an agent's move: ASSET_AGENT for a group that holds coins, AGENT_EXECUTE for the earlier kind. LEASE_OPEN
 * is left out on purpose: it opens the agent's permission before its first move of a coin and moves no money.
 */
const AGENT = new Set(["ASSET_AGENT", "AGENT_EXECUTE"]);

export function LastMoves({ events }: { events: readonly ChatEvent[] }) {
  const moves = latestPerTransaction(events)
    .filter((e) => e.kind === "TX_STATE" && AGENT.has(String(eventAction(e))) && eventTransaction(e))
    .slice(-3).reverse();
  if (!moves.length) return null;
  return (
    <section className="strategy-moves" aria-labelledby="last-moves">
      <h2 id="last-moves">Last moves</h2>
      <ul>
        {moves.map((e) => {
          const t = eventTransaction(e)!;
          return (
            <li key={e.seq}>
              <StatusTag status={transactionStatus(t)} />
              <span>The agent&apos;s move: {TRANSACTION_DETAIL[t.state].toLowerCase()}</span>
              <time dateTime={e.occurredAt}>{dateTime(e.occurredAt)}</time>
              {t.txHash && <TxLink hash={t.txHash} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
