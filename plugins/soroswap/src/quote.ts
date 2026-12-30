/** A quote with price impact against the oracle, and the typed bounded order built from it. Pure. */
import { Refusal, checkI128 } from "@sync-stellar/domain";
import { BPS, ammOut, enterFloor, exitFloor, mulDivCeil, mulDivFloor, valueOf } from "./math.ts";
import { ENTER, EXIT, MAX_SLIPPAGE_BPS, type Route } from "./pins.ts";
import type { OracleRate, Pool } from "./reads.ts";

export type Side = "ENTER" | "EXIT";

export interface Quote {
  readonly side: Side;
  readonly route: Route["label"];
  /** Base atoms for ENTER, receipt atoms for EXIT. */
  readonly amountIn: bigint;
  /** What the pool would deliver at the reserves read. Untrusted and movable by anyone. */
  readonly expectedOut: bigint;
  /** What the oracle says the input is worth, in output atoms. */
  readonly oracleOut: bigint;
  /** Shortfall of expectedOut against oracleOut, fee included. Negative means better than the oracle. */
  readonly impactVsOracleBps: bigint;
  /** Shortfall against the pool's own marginal price, fee included. */
  readonly impactVsPoolBps: bigint;
  /** The floor the venue enforces on chain. */
  readonly venueMinOut: bigint;
  /** False when the venue would refuse this trade now. */
  readonly executable: boolean;
  readonly ledger: number;
  readonly ledgerTime: bigint;
  readonly rate: OracleRate;
}

export function quote(route: Route, pool: Pool, rate: OracleRate, side: Side, amountIn: bigint): Quote {
  checkI128(amountIn);
  if (amountIn === 0n) throw new Refusal("ZERO_AMOUNT");
  const entering = side === "ENTER";
  const [reserveIn, reserveOut] = entering ? [pool.reserveBase, pool.reserveReceipt] : [pool.reserveReceipt, pool.reserveBase];
  const expectedOut = ammOut(amountIn, reserveIn, reserveOut);
  const oracleOut = entering ? mulDivFloor(amountIn, rate.den, rate.num) : valueOf(amountIn, rate);
  const venueMinOut = entering
    ? enterFloor(amountIn, rate, BigInt(MAX_SLIPPAGE_BPS))
    : exitFloor(amountIn, rate, BigInt(MAX_SLIPPAGE_BPS));
  const marginal = reserveIn > 0n ? (amountIn * reserveOut) / reserveIn : 0n;
  const shortfall = (reference: bigint) => (reference > 0n ? ((reference - expectedOut) * BPS) / reference : BPS);
  return {
    side, route: route.label, amountIn, expectedOut, oracleOut, venueMinOut,
    impactVsOracleBps: shortfall(oracleOut), impactVsPoolBps: shortfall(marginal),
    executable: venueMinOut > 0n && expectedOut >= venueMinOut,
    ledger: pool.ledger, ledgerTime: rate.ledgerTime, rate,
  };
}

export interface SpotOrder {
  readonly side: Side;
  readonly actionBit: typeof ENTER | typeof EXIT;
  /** The venue (the ticket's `pool`). */
  readonly venue: string;
  /** The ticket's `asset`: always the base asset. */
  readonly asset: string;
  /** The ticket's `amount`, base atoms. For EXIT this is the base value to leave. */
  readonly amount: bigint;
  /** What the venue is expected to be called with: base atoms (ENTER) or receipt atoms (EXIT). */
  readonly venueAmount: bigint;
  /** Lowest acceptable output in output-token atoms. Never below the venue's floor. */
  readonly minOut: bigint;
  /** The ticket's `min_effect`, in the unit the vault measures: base atoms. */
  readonly minEffect: bigint;
  readonly deadline: bigint;
  readonly quotedLedger: number;
}

export const MAX_QUOTE_AGE_SECS = 60n;

export interface Bounds {
  /** Caller's tolerance against the quoted output. */
  readonly maxSlippageBps: number;
  /** Largest accepted shortfall against the oracle, fee included. */
  readonly maxImpactBps: number;
  /** Largest base amount this order may spend (ENTER) or leave (EXIT). */
  readonly maxAmount: bigint;
  readonly deadline: bigint;
  /** Wall clock, unix seconds. */
  readonly now: bigint;
}

export function buildOrder(venue: string, route: Route, q: Quote, bounds: Bounds): SpotOrder {
  if (!Number.isInteger(bounds.maxSlippageBps) || bounds.maxSlippageBps < 0 || bounds.maxSlippageBps >= 10_000) {
    throw new Refusal("BAD_SLIPPAGE");
  }
  if (bounds.deadline <= bounds.now) throw new Refusal("EXPIRED");
  if (bounds.now - q.ledgerTime > MAX_QUOTE_AGE_SECS) throw new Refusal("STALE_QUOTE");
  if (!q.executable) throw new Refusal("PRICE_OFF_ORACLE", { impactVsOracleBps: String(q.impactVsOracleBps) });
  if (q.impactVsOracleBps > BigInt(bounds.maxImpactBps)) {
    throw new Refusal("PRICE_IMPACT", { impactVsOracleBps: String(q.impactVsOracleBps) });
  }
  const own = mulDivCeil(q.expectedOut, BPS - BigInt(bounds.maxSlippageBps), BPS);
  const minOut = own > q.venueMinOut ? own : q.venueMinOut;
  const entering = q.side === "ENTER";
  const amount = entering ? q.amountIn : valueOf(q.amountIn, q.rate);
  if (amount > bounds.maxAmount) throw new Refusal("OVER_CAP", { amount: String(amount) });
  return Object.freeze({
    side: q.side, actionBit: entering ? ENTER : EXIT, venue, asset: route.base, amount, venueAmount: q.amountIn, minOut,
    minEffect: entering ? valueOf(minOut, q.rate) : minOut, deadline: bounds.deadline, quotedLedger: q.ledger,
  });
}
