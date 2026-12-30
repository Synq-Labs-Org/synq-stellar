/** What the agent may do, from the signed bytes, whether it is on, and the way to stop it. */
import type { AssetBalances } from "@sync-stellar/schemas";
import { COINS, coinsOf } from "../../../lib/asset-groups.ts";
import type { AssetParams } from "../../../lib/asset-groups-params.ts";
import { grouped } from "../../../lib/amount.ts";
import { percentOf } from "../../../lib/asset-groups-rules.ts";
import { shortAddress } from "../../../lib/payments.ts";
import { lendable, payable, per } from "../decisions-tab/plain.ts";
import { StopButton } from "../decisions-tab/StopSheet.tsx";

export type AgentState = "On" | "Paused" | "Stopped" | "Ended" | "No rules" | "Not known";

/** Only from balances that were read: rules say what may happen, not where the money is. */
const whereItIs = (balances: AssetBalances | null): string =>
  !balances ? "What is lent is not known." : balances.assets.every((a) => BigInt(a.inPoolsAtoms) === 0n) ? "All of it is cash." : "Some of it is lent.";

function words(state: AgentState, p: AssetParams | null, balances: AssetBalances | null): { line: string; limits: string } {
  if (state === "Stopped") return { line: "It moves nothing now.", limits: "Only new signed rules start it again." };
  if (state === "Paused") return { line: "Nothing goes to pools.", limits: "Only new signed rules start it again." };
  if (state === "Ended") return { line: "Its time is over.", limits: "New rules are needed for it to move anything." };
  if (state === "No rules") return { line: "No rules are in force.", limits: "The agent may do nothing." };
  if (!p) return { line: "What it may do cannot be read.", limits: "Not known" };
  const pools = lendable(p);
  const pays = payable(p);
  const expenses = pays.length
    ? `May pay expenses to ${shortAddress(p.expensePayee[0]!)}: ${pays.map((e) => `up to ${grouped(e.once)} ${e.coin} at once, ${grouped(e.period)} ${e.coin} ${per(p.periodSecs)}`).join("; ")}.`
    : "May pay no expenses.";
  if (!pools.length) return { line: whereItIs(balances), limits: pays.length ? `May not lend. ${expenses}` : "May not lend or pay expenses." };
  const coins = coinsOf(p.mode).filter((c) => pools.some((r) => r.asset === COINS.indexOf(c)));
  const line = `May lend up to ${coins.map((c) => `${pools.filter((r) => r.asset === COINS.indexOf(c)).map((r) => percentOf(r.maxExposureBps)).join(" and ")} of ${c}`).join(", ")}${pays.length ? " and pay expenses" : ""}`;
  const lending = coins.map((c) => {
    const l = p.assets[COINS.indexOf(c)]!;
    return `${grouped(l.maxAction)} ${c} at once · ${grouped(l.maxPeriodSpend)} ${per(p.periodSecs)} · keeps ${percentOf(l.minLiquidBps)} cash`;
  }).join(". ");
  return { line, limits: `${lending}. ${expenses}` };
}

export function AgentCard({ state, params, balances, paused, stopped, onStop, changeHref }: {
  state: AgentState; params: AssetParams | null; balances: AssetBalances | null; paused: boolean; stopped: boolean; onStop: () => void;
  /** Where the rules are changed, when the reader may and there is nothing it can do yet. */
  changeHref: string | null;
}) {
  const { line, limits } = words(state, params, balances);
  return (
    <section className="strategy-agent" aria-label="The agent" data-state={state}>
      <span className="strategy-bot" aria-hidden="true"><i /><i /></span>
      <div>
        <h2>The agent <span className="strategy-pill">{state}</span></h2>
        <p>{line}</p>
        <small>{limits}</small>
      </div>
      <div className="strategy-agent-acts">
        {changeHref && params && !lendable(params).length && !payable(params).length && state === "On" && <a className="decide-link" href={changeHref}>Change what it may do</a>}
        <StopButton paused={paused} stopped={stopped} onOpen={onStop} />
      </div>
    </section>
  );
}
