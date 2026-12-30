/**
 * The pool and both price sources as they are now, and whether a swap may be quoted, approved or sent against them.
 * Every answer is a refusal or the exact terms: no other pool, asset or price is ever used instead.
 */
import { frugal, gate, outcome } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { quoteSwap, type AquariusRpc } from "@sync-stellar/plugin-aquarius";
import type { SwapDetail, SwapTermsOf } from "@sync-stellar/payments";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { assertSwapRoute, buildSwapTerms, type Direction, type SwapTerms } from "@sync-stellar/swaps";
import type { SwapPriceSource } from "./prices.ts";

/** Long enough to read the screen and use a passkey; the contract allows five minutes. */
export const TERM_SECONDS = 120n;
/** Refusals that say nothing about the swap, only that something could not be read. */
const UNREAD = ["READ_FAILED", "READ_UNAVAILABLE", "READ_BEHIND", "LEDGER_UNREADABLE", "RESTORE_REQUIRED", "SIMULATION_ERROR", "CONTRACT_NOT_FOUND"];

export interface MarketDeps {
  readonly enabled: boolean;
  readonly rpc: () => Promise<AquariusRpc>;
  readonly prices: SwapPriceSource;
  readonly now?: () => number;
}

export const directionOf = (inputAssetId: string): Direction => (inputAssetId === XLM.id ? "XLM_TO_USDC" : "USDC_TO_XLM");

export function swapMarket(deps: MarketDeps) {
  const seconds = () => BigInt((deps.now ?? (() => Math.floor(Date.now() / 1000)))());

  /** Every reason against is said one way: the market may not be traded against, or it could not be read. */
  const said = (error: unknown): unknown => {
    if (!(error instanceof Refusal) || error.code === "SWAP_NOT_ELIGIBLE") return error;
    if (UNREAD.includes(error.code)) return new Refusal("READ_UNAVAILABLE", { field: error.code });
    return new Refusal("SWAP_NOT_ELIGIBLE", { reasons: error.code });
  };

  /** Fresh terms for this amount, checked against the pinned pool and both sources. */
  async function terms(inputAssetId: string, amountIn: bigint, slippageBps: number): Promise<SwapTerms> {
    return read(inputAssetId, amountIn, slippageBps).catch((error: unknown) => { throw said(error); });
  }

  async function read(inputAssetId: string, amountIn: bigint, slippageBps: number): Promise<SwapTerms> {
    assertSwapRoute({ flags: { swaps: deps.enabled } });
    if (inputAssetId !== XLM.id && inputAssetId !== USDC.id) throw new Refusal("ASSET_NOT_SUPPORTED");
    let quote, prices;
    try {
      // The pool and both price sources do not depend on each other: asked at once, six reads in flight between them.
      const slot = gate(6);
      const [pool, observed] = await Promise.all([
        outcome((async () => quoteSwap(frugal(await deps.rpc(), slot), directionOf(inputAssetId), amountIn, { now: () => Number(seconds()) }))()),
        outcome(deps.prices.observe(slot)),
      ]);
      // A refusal of the pool is said before one of the prices.
      quote = pool();
      prices = observed();
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal("READ_FAILED", { fn: "swap" });
    }
    return buildSwapTerms({ quote, prices, slippageBps, now: seconds(), ttlSeconds: TERM_SECONDS });
  }

  const rate = (r: { num: bigint; den: bigint }) => ({ num: r.num.toString(), den: r.den.toString() });
  const detail = (t: SwapTerms): SwapDetail => ({
    pool: t.pool, codeHash: t.codeHash, quoteDigest: t.quoteDigest, quotedLedger: t.quotedLedger,
    quotedOutputAtoms: t.quotedOutput.toString(), minOutputAtoms: t.minOutput.toString(), maxOutputAtoms: t.maxOutput.toString(),
    slippageBps: t.slippageBps, createdAt: Number(t.createdAt), expiry: Number(t.expiry),
    reflectorRate: rate(t.reflectorRate), chainlinkRate: rate(t.chainlinkRate), lowerBound: rate(t.priceBounds.lower), upperBound: rate(t.priceBounds.upper),
  });

  /**
   * Whether terms already made may still be approved or sent: the flag, the pool and both sources are read again. The
   * pool must still give at least the signed minimum and no more than the signed maximum, and the signed minimum must
   * still be within the price limit of both sources as they are now.
   */
  async function check(signed: SwapTermsOf): Promise<void> {
    try {
      const now = await terms(signed.inputAssetId, BigInt(signed.amountAtoms), signed.swap.slippageBps);
      if (requireAsset(signed.outputAssetId).contract !== now.tokenOut || signed.swap.pool !== now.pool || signed.swap.codeHash !== now.codeHash) {
        throw new Refusal("POOL_MISMATCH");
      }
      const amount = BigInt(signed.amountAtoms);
      const minimum = BigInt(signed.swap.minOutputAtoms);
      if (now.quotedOutput < minimum || now.quotedOutput > BigInt(signed.swap.maxOutputAtoms)) throw new Refusal("QUOTE_MOVED");
      if (minimum * now.priceBounds.lower.den < amount * now.priceBounds.lower.num) throw new Refusal("PRICE_MOVED");
    } catch (error) {
      throw said(error);
    }
  }

  return { terms, detail, check };
}
