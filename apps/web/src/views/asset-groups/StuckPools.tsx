/**
 * What can be given up when taking money out, so that the rest still moves: the member's part in a lending pool that
 * cannot pay. Nothing here is ever ticked for them. A pool that can pay is offered only after a refused attempt, or when
 * they ask for it.
 */
import type { AssetBalances } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import type { Coin } from "../../lib/asset-groups.ts";
import type { Leg } from "../../lib/asset-groups-check.ts";
import { shortAddress } from "../../lib/payments.ts";

/** Whether a pool can pay, as the server read it. Never a guess: unread, old or for other shares is "unknown". */
export type PoolState = "can" | "cannot" | "unknown";
export type PoolLeg = Leg & { kind: "Pool" };
export type ReadPool = (leg: PoolLeg) => PoolState;

export const legName = (leg: Leg): string => (leg.kind === "Pool" ? `your part of the ${leg.coin} in lending pool ${shortAddress(leg.pool)}`
  : leg.kind === "Free" ? `your part of all the ${leg.coin} cash` : `your part of the ${leg.coin} set aside for queued withdrawals`);
export const legKey = (leg: Leg): string => JSON.stringify(leg);

/**
 * About how much `shares` have in a part. Null where it cannot be told: the balances are unread, or the coin is in
 * several pools and the server sends only their sum.
 */
export function partAtoms(balances: AssetBalances | null, leg: Leg, shares: bigint | null): bigint | null {
  const asset = balances?.assets.find((a) => a.asset === leg.coin);
  const total = balances ? BigInt(balances.totalShares) : 0n;
  if (!balances || !asset || total <= 0n || shares === null) return null;
  if (leg.kind === "Pool" && balances.positions.filter((p) => p.asset === leg.coin).length !== 1) return null;
  return (BigInt(leg.kind === "Pool" ? asset.inPoolsAtoms : leg.kind === "Free" ? asset.cashAtoms : asset.reservedExitAtoms) * shares) / total;
}

const amount = (atoms: bigint | null, coin: Coin): string => (atoms === null ? "amount not known" : `about ${grouped(atoms)} ${coin}`);
/** One warning line for one part given up. `part` is what the server said of a pool, where it did. */
export const givenLine = (balances: AssetBalances | null, leg: Leg, shares: bigint | null, part?: bigint | null): string =>
  `${legName(leg)}: ${amount(part ?? partAtoms(balances, leg, shares), leg.coin)}`;

/** How a pool stands for this take-out: what is read of it, or that the cash covers the member's part anyway. */
export type PoolStanding = PoolState | "covered";
const STATE: Record<PoolStanding, string> = { covered: "The group's cash covers your part of this coin.", can: "Can pay", cannot: "Can't pay all of it now", unknown: "Not known whether it can pay" };

function Tick({ leg, words, label, given, onGive }: { leg: Leg; words: string; label?: string; given: string[]; onGive: (key: string, on: boolean) => void }) {
  const key = legKey(leg);
  return (
    <label className="check">
      <input type="checkbox" aria-label={label} checked={given.includes(key)} onChange={(e) => onGive(key, e.target.checked)} />
      {words}
    </label>
  );
}

export interface StandingPool {
  leg: PoolLeg; state: PoolStanding;
  /** What the member has in it, and what it can let go of now. Null where not known. */
  mine?: bigint | null | undefined; free?: bigint | null | undefined;
}

/**
 * Each pool on its own line. A pool that can pay, or whose part the cash covers, is not offered at once; it never stops
 * being givable: after a failed attempt, or one quiet step away, every pool can be given up, since a pool may say it can
 * pay and then fail. `mine` is all the member's shares.
 */
export function StuckPools({ balances, mine, pools, given, onGive, anyway = false, onAnyway, unread = !balances }: {
  balances: AssetBalances | null; mine: bigint | null; pools: StandingPool[]; given: string[]; onGive: (key: string, on: boolean) => void;
  anyway?: boolean | undefined; onAnyway?: (() => void) | undefined; unread?: boolean | undefined;
}) {
  if (unread) return <p className="money-note">The lending pools cannot be read just now.</p>;
  if (!pools.length) return <p className="money-note">The group has nothing in a lending pool, so there is nothing to give up.</p>;
  const stuck = (state: PoolStanding): boolean => state !== "can" && state !== "covered";
  const offered = (state: PoolStanding): boolean => anyway || stuck(state);
  const any = pools.some((p) => offered(p.state));
  const none = pools.some((p) => p.state === "covered") ? "The group's cash covers your part, so there is nothing to give up." : "No lending pool is stuck, so there is nothing to give up.";
  return (
    <>
      <p className={any ? "money-warn money-note" : "money-note"}>{any ? "What you give up stays with the others. You can't get it back." : none}</p>
      <ul className="money-pools" aria-label="Lending pools">
        {pools.map(({ leg, state, mine: part, free }) => (
          <li key={legKey(leg)}>
            <strong>{leg.coin} in lending pool {shortAddress(leg.pool)}</strong>
            <span>Your part now: {amount(part ?? partAtoms(balances, leg, mine), leg.coin)}</span>
            {state === "cannot" && free !== null && free !== undefined && <span>It can let go of {amount(free, leg.coin)} now</span>}
            <span>{STATE[state]}</span>
            {offered(state) && <Tick leg={leg} words="Give up" label={`Give up ${legName(leg)}`} given={given} onGive={onGive} />}
          </li>
        ))}
      </ul>
      {!pools.every((p) => offered(p.state)) && onAnyway && (
        <button type="button" className="money-link money-stuck" onClick={onAnyway}>It failed, or I want to give up a part anyway</button>
      )}
    </>
  );
}

/** A coin that itself cannot be sent, a frozen one say. The contract lets that be given up too. */
export function StuckCash({ legs, given, onGive }: { legs: Leg[]; given: string[]; onGive: (key: string, on: boolean) => void }) {
  return (
    <details className="money-cash">
      <summary>If a coin itself can't be sent</summary>
      <fieldset className="money-parts">
        <legend className="money-warn">What you give up stays with the others. You can't get it back.</legend>
        {legs.map((leg) => <Tick key={legKey(leg)} leg={leg} words={`Give up ${legName(leg)}`} given={given} onGive={onGive} />)}
      </fieldset>
    </details>
  );
}
