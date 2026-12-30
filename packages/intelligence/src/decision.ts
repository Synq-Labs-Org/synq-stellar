import { Refusal } from "@sync-stellar/domain";
import type { DecisionSnapshot, OracleCode, VenueTerm } from "@sync-stellar/kernel";
import { guardPrice, type GuardConfig } from "./oracle.ts";
import type { MarketSnapshot } from "./snapshot.ts";

const SEVERITY: readonly OracleCode[] = ["INVALID_PRICE", "STALE_ORACLE", "MISSING_FEED", "ORACLE_DIVERGENCE", "DEPEG_GUARD", "OK"];

/** A venue contract as the deployment pins it. Never taken from a provider or from the snapshot itself. */
export interface VenuePin { readonly address: string; readonly wasmHash: string }

/**
 * Reduces a snapshot to what the kernel checks. `guards` lists every price the decision depends on; their age and
 * deviation limits must be the mandate's. The snapshot expires `ttl` seconds after its oldest observation.
 * A contract is marked VENUE only when its address and hash are both in `venues`. A pinned address running other code
 * is left out altogether, so the kernel refuses every action on it.
 */
export function decisionSnapshot(
  snapshot: MarketSnapshot, guards: readonly GuardConfig[], ttl: bigint, now: bigint, venues: readonly VenuePin[],
  /** Maturity data of fixed-maturity venues, by address. Without it the kernel refuses to enter them. */
  terms: ReadonlyMap<string, VenueTerm> = new Map(),
): DecisionSnapshot {
  const first = guards[0];
  if (!first || guards.some((g) => g.maxAge !== first.maxAge || g.maxDevBps !== first.maxDevBps)) {
    throw new Refusal("GUARD_CONFIG_INVALID", { field: "guards" });
  }
  const pinned = new Map(venues.map((v) => [v.address, v.wasmHash]));
  if (pinned.size !== venues.length) throw new Refusal("VENUE_PINS_INVALID");
  const results = guards.map((g) => guardPrice(snapshot.observations, g, now));
  const code = SEVERITY.find((c) => results.some((r) => r.code === c)) ?? "INVALID_PRICE";
  const times = results.flatMap((r) => (r.code === "OK" ? [r.oldestFeedTime] : []));
  const oldestObserved = snapshot.observations.reduce((a, o) => (o.observedAt < a ? o.observedAt : a), snapshot.observations[0]!.observedAt);
  const pools = new Map<string, string>();
  for (const o of snapshot.observations) {
    if (o.kind === "CONTRACT" && o.quality === "OK" && o.wasmHash !== null) pools.set(o.contract, o.wasmHash);
  }
  const statuses = snapshot.observations.filter((o) => o.kind === "STATUS");
  const openOf = (pool: string): { open?: boolean } => {
    const found = statuses.filter((o) => o.contract === pool);
    return found.length === 0 ? {} : { open: found.every((o) => o.quality === "OK" && o.value === 1n) };
  };
  return Object.freeze({
    hash: snapshot.hash, networkId: snapshot.networkId, ledgerFrom: snapshot.ledgerFrom, ledgerTo: snapshot.ledgerTo,
    expiresAt: oldestObserved + ttl,
    oracle: {
      code, maxAge: first.maxAge, maxDevBps: first.maxDevBps,
      oldestFeedTime: code === "OK" ? times.reduce((a, b) => (b < a ? b : a)) : null,
    },
    pools: [...pools].flatMap(([pool, wasmHash]) => {
      const pin = pinned.get(pool);
      if (pin === undefined) return [{ pool, wasmHash, ...openOf(pool) }];
      const term = terms.get(pool);
      return pin === wasmHash ? [{ pool, wasmHash, kind: "VENUE" as const, ...openOf(pool), ...(term ? { term } : {}) }] : [];
    }),
  });
}
