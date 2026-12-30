/** What a swap's approval may contain, and whether a transaction that succeeded did exactly what was approved. */
import { stableJson } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH } from "@sync-stellar/plugin-aquarius/pins";
import { requireAsset } from "@sync-stellar/registry";
import { verifyFinishedSwap, type Direction, type SwapTerms } from "@sync-stellar/swaps";
import type { Authorisation, Observation, RouterPort } from "./authorisation.ts";
import type { PaymentIntent } from "./intent.ts";
import { describeSwap, swapSpends, swapTermsOf, tokenIndex } from "./swap-contract.ts";

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

/** Refuses a description that is not exactly this intent's call to the pinned contract, through the pinned pool. */
export function checkSwapAuthorisation(intent: PaymentIntent, description: Authorisation, port: Pick<RouterPort, "contract" | "feeRecipient" | "feeCeilings">): void {
  const bad = (reason: string) => new Refusal("AUTHORISATION_INVALID", { reason });
  const terms = swapTermsOf(intent);
  if (intent.route.id !== "ASSET_SWAP" || intent.route.contract !== port.contract || intent.fee.recipient !== port.feeRecipient) throw bad("ROUTER");
  if (BigInt(intent.fee.atoms) > port.feeCeilings[intent.fee.mode]) throw bad("FEE_ABOVE_CEILING");
  if (terms.swap.pool !== AQUARIUS_POOL || terms.swap.codeHash !== CONCENTRATED_RELEASE_HASH) throw bad("POOL");
  if (terms.payer.kind !== "CONTRACT_C" || terms.recipient.address !== terms.payer.address) throw bad("RECIPIENT");
  if (terms.inputAssetId === terms.outputAssetId) throw bad("ASSETS");
  if (!same(description, describeSwap(port.contract, intent))) throw bad("ARGUMENTS");
}

export function withinSwapBounds(intent: PaymentIntent, received: bigint): boolean {
  const { swap } = swapTermsOf(intent);
  return received >= BigInt(swap.minOutputAtoms) && received <= BigInt(swap.maxOutputAtoms);
}

const rate = (r: { num: string; den: string }) => ({ num: BigInt(r.num), den: BigInt(r.den) });

/** The signed terms in the form {@link verifyFinishedSwap} takes. */
function signedTerms(intent: PaymentIntent): SwapTerms {
  const terms = swapTermsOf(intent);
  const s = terms.swap;
  const inIndex = tokenIndex(terms.inputAssetId);
  const direction: Direction = inIndex === 1 ? "XLM_TO_USDC" : "USDC_TO_XLM";
  return {
    version: 1, kind: "SWAP", visible: true, pool: s.pool, codeHash: s.codeHash, direction,
    tokenIn: requireAsset(terms.inputAssetId).contract, tokenOut: requireAsset(terms.outputAssetId).contract,
    inIndex, outIndex: inIndex === 1 ? 0 : 1, exactInput: BigInt(terms.amountAtoms), minOutput: BigInt(s.minOutputAtoms),
    maxOutput: BigInt(s.maxOutputAtoms), priceBounds: { lower: rate(s.lowerBound), upper: rate(s.upperBound) },
    reflectorRate: rate(s.reflectorRate), chainlinkRate: rate(s.chainlinkRate), quotedOutput: BigInt(s.quotedOutputAtoms),
    quoteDigest: s.quoteDigest, quotedLedger: s.quotedLedger, slippageBps: s.slippageBps, createdAt: BigInt(s.createdAt),
    expiry: BigInt(s.expiry), maxFeedDivergenceBps: 200, maxPriceDeviationBps: 200,
  };
}

/**
 * A successful swap: the member spent exactly what was signed, the swap contract sent exactly the input to the pinned
 * pool, the member received once what the contract says it returned, and that passes {@link verifyFinishedSwap}.
 */
export function swapEffectsMatch(intent: PaymentIntent, observed: Observation): boolean {
  const terms = signedTerms(intent);
  const member = swapTermsOf(intent).payer.address;
  const contract = intent.route.contract;
  const line = (t: { token: string; from: string; to: string; atoms: string }) => stableJson({ token: t.token, from: t.from, to: t.to, atoms: t.atoms });
  const sorted = (list: Observation["transfers"]) => list.map(line).sort();
  if (!same(sorted(observed.transfers.filter((t) => t.from === member)), sorted(swapSpends(intent)))) return false;
  const toPool = observed.transfers.filter((t) => t.from === contract && t.token === terms.tokenIn && t.to === terms.pool);
  const received = observed.transfers.filter((t) => t.to === member);
  if (toPool.length !== 1 || received.length !== 1 || received[0]!.from !== contract || received[0]!.token !== terms.tokenOut) return false;
  if (observed.returnedAtoms !== received[0]!.atoms || observed.closeTime === undefined) return false;
  try {
    verifyFinishedSwap(terms, {
      pool: toPool[0]!.to, codeHash: terms.codeHash, direction: terms.direction, tokenIn: terms.tokenIn, tokenOut: terms.tokenOut,
      inIndex: terms.inIndex, outIndex: terms.outIndex, inputAmount: BigInt(toPool[0]!.atoms), outputAmount: BigInt(received[0]!.atoms),
      ledger: 0, closeTime: BigInt(observed.closeTime),
    });
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
}
