/**
 * Fee quotes: an exact fixed fee in XLM or USDC, worked out in integers from a measured cost, a margin, a floor, a hard
 * cap and, for USDC, fresh agreeing price observations. The fee covers what the sponsor bids for the transaction, not
 * only what is usually charged, and the envelope is never allowed to bid more than the quote covers. Every number used is recorded in the quote. Nothing is clamped
 * to the cap: a fee that does not fit is refused.
 */
import { createHash } from "node:crypto";
import { stableJson } from "@sync-stellar/chain-stellar";
import { checkI128, parseAtoms, Refusal } from "@sync-stellar/domain";
import { USDC, XLM } from "@sync-stellar/registry";

export const STROOPS_PER_XLM = 10_000_000n;
const BPS = 10_000n;

export interface RouteCost {
  /** What the sponsor was measured to bid for the route, inclusion fee included, and where that figure comes from. */
  readonly bidStroops: bigint;
  readonly measurement: string;
}

export interface FeeConfig {
  readonly version: string;
  /**
   * When set, a quote rests on a simulation of the very payment: the node's figure for the call plus the inclusion fee.
   * The route's written figure is then only the least it can be. The margin is added on top either way. A simulation
   * without signatures does not run their checks, and on testnet prices each signer's nonce far above what it comes to;
   * what is really needed is measured again with the signatures before an approval is kept.
   */
  readonly simulated?: boolean;
  readonly routes: Readonly<Partial<Record<string, RouteCost>>>;
  readonly marginBps: bigint;
  readonly xlm: { readonly floorAtoms: bigint; readonly capAtoms: bigint };
  readonly usdc: { readonly floorAtoms: bigint; readonly capAtoms: bigint };
  readonly maxPriceAgeSeconds: number;
  readonly maxClockSkewSeconds: number;
  readonly maxDivergenceBps: bigint;
  readonly quoteTtlSeconds: number;
  readonly ledgerSeconds: number;
}

/** USDC atoms that one XLM is worth. */
export interface PriceObservation { readonly usdcAtomsPerXlm: bigint; readonly observedAt: number; readonly source: string }

export interface FeeQuote {
  readonly mode: "XLM" | "USDC";
  readonly assetId: string;
  readonly atoms: string;
  readonly routeId: string;
  readonly termsHash: string;
  readonly configVersion: string;
  readonly bidStroops: string;
  readonly measurement: string;
  readonly marginBps: string;
  /** The bid with its margin: what is reserved, and the most the envelope may bid. */
  readonly costStroops: string;
  readonly floorAtoms: string;
  readonly capAtoms: string;
  readonly prices: readonly { usdcAtomsPerXlm: string; observedAt: number; source: string }[];
  readonly quotedAt: number;
  readonly expiresAt: number;
  readonly expiresLedger: number;
}

export const quoteHash = (quote: FeeQuote): string => createHash("sha256").update(`sync-stellar/fee-quote/1\n${stableJson(quote)}`).digest("hex");

export function mulDivCeil(a: bigint, b: bigint, d: bigint): bigint {
  if (a < 0n || b < 0n || d <= 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return checkI128((a * b + d - 1n) / d);
}

/**
 * The rate to convert at: the highest of at least two fresh observations from different sources that agree within the
 * configured spread. Taking the highest charges no less than the cost under any of them.
 */
export function conservativeRate(observations: readonly PriceObservation[], config: FeeConfig, now: number): bigint {
  const refuse = (code: string) => new Refusal(code, { alternatives: "XLM,SELF_XLM" });
  if (new Set(observations.map((o) => o.source)).size < 2) throw refuse("PRICE_UNAVAILABLE");
  if (observations.some((o) => typeof o.usdcAtomsPerXlm !== "bigint" || o.usdcAtomsPerXlm <= 0n || !Number.isSafeInteger(o.observedAt))) throw refuse("PRICE_UNAVAILABLE");
  if (observations.some((o) => now - o.observedAt > config.maxPriceAgeSeconds || o.observedAt - now > config.maxClockSkewSeconds)) throw refuse("PRICE_STALE");
  const rates = observations.map((o) => o.usdcAtomsPerXlm).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const low = rates[0]!;
  const high = rates[rates.length - 1]!;
  if ((high - low) * BPS > low * config.maxDivergenceBps) throw refuse("PRICE_DIVERGENT");
  return high;
}

export function quoteFee(input: {
  config: FeeConfig; routeId: string; mode: "XLM" | "USDC"; termsHash: string; maxFeeAtoms: string;
  now: number; ledger: number; prices: readonly PriceObservation[];
  /** What this payment was simulated to need, before the margin. */
  simulated?: RouteCost;
}): FeeQuote {
  const { config, routeId, mode, now } = input;
  const written = config.routes[routeId];
  if (!written) throw new Refusal("FEE_NOT_MEASURED", { route: routeId });
  const cost = input.simulated && input.simulated.bidStroops > written.bidStroops ? input.simulated : written;
  if (cost.bidStroops <= 0n || config.marginBps < 0n) throw new Refusal("FEE_CONFIG_INVALID", { route: routeId });
  const bounds = mode === "XLM" ? config.xlm : config.usdc;
  const costStroops = mulDivCeil(cost.bidStroops, BPS + config.marginBps, BPS);
  const converted = mode === "XLM" ? costStroops : mulDivCeil(costStroops, conservativeRate(input.prices, config, now), STROOPS_PER_XLM);
  const atoms = converted > bounds.floorAtoms ? converted : bounds.floorAtoms;
  if (atoms <= 0n) throw new Refusal("FEE_CONFIG_INVALID", { route: routeId });
  if (atoms > bounds.capAtoms) throw new Refusal("FEE_CAP_EXCEEDED", { feeAtoms: atoms.toString(), capAtoms: bounds.capAtoms.toString() });
  if (atoms > parseAtoms(input.maxFeeAtoms)) throw new Refusal("FEE_ABOVE_APPROVED_MAXIMUM", { feeAtoms: atoms.toString(), maxFeeAtoms: input.maxFeeAtoms });
  const ttl = config.quoteTtlSeconds;
  return {
    mode, assetId: mode === "XLM" ? XLM.id : USDC.id, atoms: atoms.toString(), routeId, termsHash: input.termsHash,
    configVersion: config.version, bidStroops: cost.bidStroops.toString(), measurement: cost.measurement,
    marginBps: config.marginBps.toString(), costStroops: costStroops.toString(), floorAtoms: bounds.floorAtoms.toString(),
    capAtoms: bounds.capAtoms.toString(),
    prices: mode === "XLM" ? [] : input.prices.map((p) => ({ usdcAtomsPerXlm: p.usdcAtomsPerXlm.toString(), observedAt: p.observedAt, source: p.source })),
    quotedAt: now, expiresAt: now + ttl, expiresLedger: input.ledger + Math.ceil(ttl / config.ledgerSeconds),
  };
}
