/** One pass over one deposit. All truth is in the funding row and on chain; the workflow only decides when to look again. */
import { Refusal } from "@sync-stellar/domain";
import type { Funding } from "@sync-stellar/funding";

export type FundingOutcome = "CREDITED" | "RECOVERED" | "QUARANTINED" | "EXPIRED";

export interface FundingStep {
  /** null while the deposit is still open. */
  readonly outcome: FundingOutcome | null;
  readonly state: string;
  readonly retryAfterSeconds?: number;
  /** A refusal that stopped this pass; it is retried. */
  readonly refusal?: string;
}

/** A NATIVE or REFERENCED transfer can be observed late; nothing is closed until this long after expiry. */
export const EXPIRY_GRACE_SECONDS = 86_400;

export type FundingSteps = Pick<Funding, "markReady" | "confirmSource" | "pollAttestation" | "relayMint" | "finalize" | "recover" | "confirmCredit" | "depositedOnChain">
  & { store: Pick<Funding["store"], "get"> };

export async function fundingStep(funding: FundingSteps, intentId: string, now: number): Promise<FundingStep> {
  let retryAfterSeconds: number | undefined;
  let refusal: string | undefined;
  let d = await funding.store.get(intentId);
  const { route, receiver, expiresAt } = d.intent;
  try {
    if (!d.credit) {
      if (d.state === "CREATED") {
        if (now < expiresAt) d = await funding.markReady(intentId);
      } else if (route === "NATIVE") {
        d = await funding.confirmCredit(intentId);
      } else if (route === "CCTP") {
        await funding.confirmSource(intentId);
        retryAfterSeconds = (await funding.pollAttestation(intentId)).retryAfterSeconds;
        await funding.relayMint(intentId);
        d = await funding.finalize(intentId);
      } else {
        d = await funding.finalize(intentId);
      }
    }
    // Excess over a credited amount, or a deposit that can no longer be credited, goes to the fixed recovery address.
    if (receiver !== null && (d.credit || now >= expiresAt)) d = await funding.recover(intentId);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refusal = error.code;
    d = await funding.store.get(intentId);
  }

  // A CCTP burn that may exist is followed for as long as it takes.
  const mayHaveBurned = route === "CCTP" && !d.flags.includes("FAILED_PRE_BURN") && (d.progress.burnIssuedAt !== undefined || d.progress.sourceTx !== undefined);
  const outcome: FundingOutcome | null = d.credit ? (refusal ? null : "CREDITED")
    : d.progress.recoveredTx ? "RECOVERED"
    // A CCTP quarantine is usually a wrong source hash, which the member may still correct.
    : d.flags.includes("QUARANTINED") && (route !== "CCTP" || now >= expiresAt + EXPIRY_GRACE_SECONDS) ? "QUARANTINED"
    : now >= expiresAt + EXPIRY_GRACE_SECONDS && !mayHaveBurned && !refusal ? "EXPIRED"
    : null;
  // Never "expired" or merely "recovered" while contract state shows the money reached the vault.
  if (outcome === "EXPIRED" || outcome === "RECOVERED") {
    try {
      if (await funding.depositedOnChain(intentId)) {
        d = await funding.store.get(intentId);
        return { outcome: d.credit ? "CREDITED" : null, state: d.state, ...(d.credit ? {} : { refusal: "CREDIT_UNPROVEN" }) };
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { outcome: null, state: d.state, refusal: error.code };
    }
  }
  return { outcome, state: d.state, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), ...(refusal ? { refusal } : {}) };
}
