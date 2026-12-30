/**
 * The same-ledger simulation trap (docs/preflight/blend.md, failed tx f8050dcc...0742).
 *
 * The pool updates a reserve's emission record at most once per ledger timestamp: `update_emission_data` returns early
 * when `ledger.timestamp() == last_time` (pool/src/emissions/distributor.rs). A simulation run against the ledger that
 * last wrote the record therefore omits that entry from the write footprint. The transaction applies a ledger later,
 * does write it, and traps with `storage exceeded_limit ... EmisData`. It costs the fee and changes nothing.
 *
 * Avoidance, both of which the action builders enforce on their snapshot:
 *  1. read `get_reserve_emissions` for the token being changed and refuse while `last_time` is not strictly older than
 *     the simulated ledger. This also catches writes by other users of the shared pool;
 *  2. refuse until two ledgers after the caller's own last write, which also covers a lagging RPC node.
 * A snapshot ages, so call `assertSimulationSafe` again immediately before the execution pipeline simulates. A failed
 * transaction is reconciled by hash and rebuilt, never resubmitted.
 */
import { Refusal } from "@sync-stellar/domain";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { BLEND_POOL, BLEND_RESERVES } from "./pins.ts";

export type PositionKind = "SUPPLY" | "DEBT";

/** Emission ids: dTokens are index * 2, bTokens (supply and collateral) index * 2 + 1. */
export const reserveTokenId = (index: number, kind: PositionKind): number => index * 2 + (kind === "SUPPLY" ? 1 : 0);

export interface SimulationClock {
  /** Ledger the read or simulation ran against. */
  readonly ledger: number;
  /** That ledger's timestamp, unix seconds. */
  readonly ledgerTime: bigint;
}

export function checkSimulationLedger(
  clock: SimulationClock, emissionLastTime: bigint | null, lastWriteLedger: number | null,
): void {
  if (lastWriteLedger !== null && clock.ledger < lastWriteLedger + 2) {
    throw new Refusal("SIMULATION_SAME_LEDGER", { ledger: String(clock.ledger), lastWriteLedger: String(lastWriteLedger) });
  }
  if (emissionLastTime !== null && emissionLastTime >= clock.ledgerTime) {
    throw new Refusal("SIMULATION_SAME_LEDGER", { ledger: String(clock.ledger), emissionLastTime: String(emissionLastTime) });
  }
}

/** Fresh read to run right before simulating a call that changes `asset`'s position. */
export async function assertSimulationSafe(
  client: ChainClient, asset: string, kind: PositionKind, lastWriteLedger: number | null,
): Promise<void> {
  const index = BLEND_RESERVES.findIndex((r) => r.address === asset);
  if (index < 0) throw new Refusal("ASSET_NOT_PINNED", { asset });
  const [reserve, emission] = await Promise.all([
    readContract(client, BLEND_POOL.address, "get_reserve", [nativeToScVal(asset, { type: "address" })]),
    readContract(client, BLEND_POOL.address, "get_reserve_emissions", [nativeToScVal(reserveTokenId(index, kind), { type: "u32" })]),
  ]);
  const data = (reserve.value as { data?: { last_time?: unknown } }).data;
  const record = emission.value as { last_time?: unknown } | null | undefined;
  if (typeof data?.last_time !== "bigint" || (record && typeof record.last_time !== "bigint")) {
    throw new Refusal("READ_FAILED", { contract: BLEND_POOL.address, fn: "get_reserve_emissions", error: "unexpected shape" });
  }
  checkSimulationLedger(
    { ledger: Math.min(reserve.ledger, emission.ledger), ledgerTime: data.last_time },
    record ? (record.last_time as bigint) : null,
    lastWriteLedger,
  );
}
