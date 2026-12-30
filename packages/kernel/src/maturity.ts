/**
 * Fixed-maturity venues (a Spectra principal token): money put in comes back at maturity, or earlier only if somebody
 * buys the position. An ENTER is allowed only if maturity falls inside the liquidity horizon the members signed, or an
 * early exit for the whole position exists now. Anything unknown, unverifiable or old denies. It never allows what
 * another rule denies, and it does not touch EXIT.
 */
import { contentHash } from "./canonical.ts";
import type { ActiveMandate, DecisionSnapshot } from "./types.ts";

/**
 * Code hashes of the Spectra venue builds. A contract running one of these is a fixed-maturity venue whether or not the
 * reader says so; without this an omitted `term` would pass. A new build must be added here (a test checks the current
 * release against contracts/README.md).
 */
export const MATURITY_VENUE_CODE: ReadonlySet<string> = new Set([
  "2833acbc8ffe5894d2782e50cebdb3dbd5f71693047730d72714eff073fb5911",
  "3038870acdd2c8375de6cd6442ae68e010e5d5db614a60350436f536d110dd10",
  "0d8ad32f30a4d835804f8fcf51bcc7e4bf65130b9fc0e517f95f17290ba0ea90",
]);

export type MaturityReason =
  | "LIQUIDITY_HORIZON_UNKNOWN" | "MATURITY_DATA_MISSING" | "MATURITY_DATA_STALE" | "MARKET_MATURED"
  | "NO_EXIT_BEFORE_HORIZON";

const DAY = 86_400n;

/** `maxExitDays` of the terms, only if they are exactly the terms behind the signed `termsHash`. */
function signedExitDays(mandate: ActiveMandate): bigint | null {
  const terms = mandate.terms;
  if (!terms) return null;
  try {
    if (contentHash(terms) !== mandate.params.termsHash) return null;
  } catch {
    return null;
  }
  const days = terms.maxExitDays;
  return Number.isSafeInteger(days) && days >= 1 ? BigInt(days) : null;
}

/** Whether an ENTER of `pool` is subject to this rule. */
export function isMaturityVenue(pinnedHash: string | undefined, observed: DecisionSnapshot["pools"]): boolean {
  return (pinnedHash !== undefined && MATURITY_VENUE_CODE.has(pinnedHash))
    || observed.some((s) => s.term !== undefined || MATURITY_VENUE_CODE.has(s.wasmHash));
}

/** `position` is what the vault would have in this venue after the trade, in base atoms. */
export function maturityReasons(
  mandate: ActiveMandate, observed: DecisionSnapshot["pools"], position: bigint, now: bigint,
): MaturityReason[] {
  const out = new Set<MaturityReason>();
  const days = signedExitDays(mandate);
  if (days === null) out.add("LIQUIDITY_HORIZON_UNKNOWN");
  // The horizon never reaches past the mandate's own expiry.
  const wanted = days === null ? null : now + days * DAY;
  const horizon = wanted === null ? null : wanted < mandate.params.expiresAt ? wanted : mandate.params.expiresAt;
  if (observed.length === 0) out.add("MATURITY_DATA_MISSING");
  for (const { term } of observed) {
    if (!term || typeof term.maturity !== "bigint" || typeof term.exitableValue !== "bigint"
      || typeof term.observedAt !== "bigint") {
      out.add("MATURITY_DATA_MISSING");
      continue;
    }
    // Data from the future is as unusable as old data. The bound is the mandate's own price age.
    if (term.observedAt > now || now - term.observedAt > mandate.params.oracleMaxAge) out.add("MATURITY_DATA_STALE");
    if (term.maturity <= now) out.add("MARKET_MATURED");
    else if (horizon !== null && term.maturity > horizon && term.exitableValue < position) out.add("NO_EXIT_BEFORE_HORIZON");
  }
  return [...out];
}
