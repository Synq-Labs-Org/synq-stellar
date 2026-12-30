/**
 * P10-T05: a PT bought now is only liquid at maturity unless somebody buys it earlier. A group that needs its
 * money back before maturity must have that exit available now, or the purchase is denied. Pure function.
 */
export interface HorizonInput {
  readonly now: bigint;
  readonly maturity: bigint;
  /** Latest time by which the mandate requires the money back to be obtainable. */
  readonly liquidityHorizon: bigint;
  /** PT the position would hold after the purchase. */
  readonly positionPt: bigint;
  /** PT the venue reports it could exit now (`max_exit`); null when it could not be read. */
  readonly serviceablePt: bigint | null;
}

export type HorizonDecision =
  | { readonly allowed: true; readonly reason: "MATURES_WITHIN_HORIZON" }
  | { readonly allowed: true; readonly reason: "EARLY_EXIT_AVAILABLE"; readonly caveat: string }
  | { readonly allowed: false; readonly reason: "BAD_INPUT" | "MATURED" | "EXIT_UNKNOWN" | "NO_EXIT_BEFORE_HORIZON" };

export function checkHorizon(i: HorizonInput): HorizonDecision {
  if (i.positionPt <= 0n || i.now < 0n || i.liquidityHorizon < i.now) return { allowed: false, reason: "BAD_INPUT" };
  if (i.maturity <= i.now) return { allowed: false, reason: "MATURED" };
  if (i.maturity <= i.liquidityHorizon) return { allowed: true, reason: "MATURES_WITHIN_HORIZON" };
  if (i.serviceablePt === null) return { allowed: false, reason: "EXIT_UNKNOWN" };
  if (i.serviceablePt < i.positionPt) return { allowed: false, reason: "NO_EXIT_BEFORE_HORIZON" };
  return {
    allowed: true,
    reason: "EARLY_EXIT_AVAILABLE",
    caveat: "depends on developer-controlled orders that can be cancelled at any time; not guaranteed",
  };
}
