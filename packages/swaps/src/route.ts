/** Route policy: `swaps` is off by default, explicit, and never silently falls back to another venue or asset. */
import { Refusal } from "@sync-stellar/domain";
import { AQUARIUS_POOL } from "@sync-stellar/plugin-aquarius/pins";

export const SWAPS_FLAG = "swaps" as const;
export const DEFAULT_FLAGS = Object.freeze({ swaps: false } as const);

export interface FlagState {
  readonly swaps?: boolean;
}

export type RouteCode = "ROUTE_DISABLED" | "BLOCKED_PROVIDER";

export interface RouteDecision {
  readonly flag: typeof SWAPS_FLAG;
  readonly enabled: boolean;
  readonly provider: "aquarius";
  readonly venue: string;
  readonly venues: readonly [string];
  readonly fallbacks: readonly [];
  /** A swap is a separate, visible action; no payment or deposit converts an asset in the background. */
  readonly explicitStep: true;
  readonly hiddenConversion: false;
  readonly code?: RouteCode;
  readonly reason?: string;
}

/**
 * The only venue for XLM/USDC is the one pinned pool. A disabled flag or a blocked provider closes the route:
 * no other pool, aggregator, classic path or asset is offered as a substitute.
 */
export function swapRoute(options: { flags?: FlagState; blockedBy?: string | null } = {}): RouteDecision {
  const base = {
    flag: SWAPS_FLAG,
    provider: "aquarius" as const,
    venue: AQUARIUS_POOL,
    venues: [AQUARIUS_POOL] as const,
    fallbacks: [] as const,
    explicitStep: true as const,
    hiddenConversion: false as const,
  };
  if (options.flags?.swaps !== true) {
    return Object.freeze({ ...base, enabled: false, code: "ROUTE_DISABLED" as const, reason: "FEATURE_FLAG_OFF" });
  }
  if (typeof options.blockedBy === "string" && options.blockedBy.length > 0) {
    return Object.freeze({ ...base, enabled: false, code: "BLOCKED_PROVIDER" as const, reason: options.blockedBy });
  }
  return Object.freeze({ ...base, enabled: true });
}

/** Refuses to build any swap terms when the route is off or its provider is blocked. */
export function assertSwapRoute(options: { flags?: FlagState; blockedBy?: string | null } = {}): void {
  const route = swapRoute(options);
  if (!route.enabled) {
    throw new Refusal(route.code ?? "ROUTE_DISABLED", {
      provider: route.provider,
      reason: route.reason ?? "UNKNOWN",
      flag: route.flag,
    });
  }
}
