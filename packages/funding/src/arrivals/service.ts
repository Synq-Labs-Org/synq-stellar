/**
 * Arrival funding service (docs/BRIDGE_ARRIVALS.md §3.3). All persistent state is behind ArrivalStore;
 * all chain reads, nonce checks and sends are behind ArrivalChainPort. The pair gate defaults to
 * assertArrivalRouteEnabled, so every pair stays off until its flag is deliberately enabled in plugins/cctp.
 */
import { Refusal } from "@sync-stellar/domain";
import {
  STELLAR, arrivalClaimKey, arrivalSourceMismatches, assertArrivalRouteEnabled, buildArrivalApproveCall,
  buildArrivalBurnCall, decodeMessage, describeArrivalBurn, findChain, messageHash, mintAndForwardCall, preflightArrivalApprove,
  preflightArrivalBurn, sentMessages, verifyArrivalAttested, type ArrivalBurnDisplay, type ArrivalCall,
  type ArrivalExpectation, type ArrivalClaimOutcome, type ArrivalCreditOutcome, type Hex, type SourceReceipt,
} from "@sync-stellar/plugin-cctp";
import {
  expectationFor, normalizeArrivalRequest, verifiedDestinationFor, arrivalAsset, arrivalForwarder,
  type ArrivalIntent, type ArrivalRequest, type VerifiedDestination,
} from "./model.ts";
import { arrivalFinalized, arrivalForwarded, arrivalRecovered } from "./events.ts";
import type { ArrivalReceiverInfo, ArrivalRouteGate, ArrivalStore, ArrivalVerificationPorts } from "./ports.ts";

const HEX32 = /^[0-9a-f]{64}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const CONFIRMED = ["CONFIRMED", "RECONCILED"];
const groupEvents = (intent: ArrivalIntent, viewed: VerifiedDestination) =>
  intent.kind === "GROUP" && viewed.receiver ? viewed.receiver.config : undefined;

export interface ArrivalQuoteResult {
  readonly canBurn: boolean;
  readonly reason: string | null;
  readonly detail?: Readonly<Record<string, string>>;
  readonly intentId?: string;
  readonly display?: ArrivalBurnDisplay;
  readonly receiver?: VerifiedDestination["receiver"];
  readonly payee?: string;
}

export interface ArrivalBurnPlan {
  readonly intentId: string;
  readonly approve: ArrivalCall;
  readonly burn: ArrivalCall;
  readonly display: ArrivalBurnDisplay;
  readonly receiver: VerifiedDestination["receiver"];
}

export interface AttestedArrival {
  readonly message: Hex;
  readonly attestation: Hex;
}

export interface VerifiedAttestation {
  readonly message: Hex;
  readonly attestation: Hex;
  readonly verification: ReturnType<typeof verifyArrivalAttested>;
}

function defaultGate(): ArrivalRouteGate {
  return { assert: (sourceDomain, destinationDomain) => assertArrivalRouteEnabled(sourceDomain, destinationDomain) };
}

function routeReason(error: unknown): ArrivalQuoteResult | null {
  if (!(error instanceof Refusal)) return null;
  if (["CCTP_ROUTE_DISABLED", "CCTP_BLOCKED_PROVIDER", "CCTP_UNSUPPORTED_CHAIN", "CCTP_UNSUPPORTED_DESTINATION"].includes(error.code)) {
    return { canBurn: false, reason: error.code, detail: error.detail };
  }
  return null;
}

export function createArrivalFundingService(ports: ArrivalVerificationPorts) {
  const gate = ports.gate ?? defaultGate();
  const now = () => (ports.now ? ports.now() : ports.chain.now());

  /**
   * The destination as the chain has it now. Before a burn the recipient's account and trustline are proven too. After
   * one they are not: a recipient who has since lost a trustline must not stop the mint, or the way back.
   */
  async function resolve(intent: ArrivalIntent, account = true): Promise<{
    viewed: VerifiedDestination; expectation: ArrivalExpectation; receiver: ArrivalReceiverInfo | null;
  }> {
    let receiver: ArrivalReceiverInfo | null = null;
    if (intent.destination.type === "RECEIVER") receiver = await ports.chain.receiverInfo(intent.destination.address);
    const viewed = verifiedDestinationFor(intent, receiver);
    if (account && intent.destination.type === "ACCOUNT") await ports.chain.verifyAccount(intent.destination.address, "ACCOUNT");
    // A group's receiver pays its vault, which is proven from the receiver's own configuration and is nobody's account.
    else if (account && intent.destination.type === "RECEIVER" && intent.kind !== "GROUP") await ports.chain.verifyAccount(intent.destination.recipient, "RECEIVER_PAYEE");
    return { viewed, expectation: expectationFor(intent, viewed), receiver };
  }

  async function intentOf(id: string): Promise<ArrivalIntent> {
    const intent = await ports.store.getIntent(id);
    if (!intent) throw new Refusal("INTENT_NOT_FOUND", { id });
    return intent;
  }

  async function refreshReceiver(intent: ArrivalIntent): Promise<ArrivalReceiverInfo> {
    if (intent.destination.type !== "RECEIVER") throw new Refusal("INTENT_HAS_NO_RECEIVER", { id: intent.id });
    return ports.chain.receiverInfo(intent.destination.address);
  }

  async function quoteArrival(request: ArrivalRequest): Promise<ArrivalQuoteResult> {
    const intent = normalizeArrivalRequest(request);
    try {
      gate.assert(intent.sourceDomain, STELLAR.domain);
    } catch (error) {
      const route = routeReason(error);
      if (route) return route;
      throw error;
    }
    let resolved: { viewed: VerifiedDestination; expectation: ArrivalExpectation };
    try {
      resolved = await resolve(intent);
    } catch (error) {
      if (error instanceof Refusal) return { canBurn: false, reason: error.code, detail: error.detail };
      throw error;
    }
    if (intent.destination.type === "RECEIVER" && now() >= intent.destination.expiresAt) {
      return { canBurn: false, reason: "CCTP_CLAIM_EXPIRED" };
    }
    const display = describeArrivalBurn({
      kind: intent.kind, sourceDomain: intent.sourceDomain, recipient: resolved.viewed.recipient, claimId: intent.claimId, amountAtoms: intent.amountAtoms,
      maxFeeAtoms: intent.maxFeeAtoms, feeCapAtoms: intent.feeCapAtoms, minReceivedAtoms: intent.minReceivedAtoms,
    });
    return {
      canBurn: true, reason: null, intentId: intent.id, display, receiver: resolved.viewed.receiver, payee: resolved.viewed.payee,
    };
  }

  async function prepareBurn(request: ArrivalRequest): Promise<ArrivalBurnPlan> {
    const intent = normalizeArrivalRequest(request);
    gate.assert(intent.sourceDomain, STELLAR.domain);
    // The calls built below are only for a chain whose contracts are pinned, whatever a gate lets through.
    if (!findChain(intent.sourceDomain)) throw new Refusal("CCTP_BLOCKED_PROVIDER", { sourceDomain: String(intent.sourceDomain) });
    const resolved = await resolve(intent);
    if (intent.destination.type === "RECEIVER" && now() >= intent.destination.expiresAt) {
      throw new Refusal("INTENT_EXPIRING", { id: intent.id });
    }
    // A receiver that has already paid once cannot pay again: a burn towards it could only come back.
    if (intent.destination.type === "RECEIVER" && resolved.receiver?.finalized !== false) {
      throw new Refusal("RECEIVER_ALREADY_FINALIZED", { id: intent.id });
    }
    const burnRequest = {
      kind: intent.kind, sourceDomain: intent.sourceDomain, recipient: resolved.viewed.recipient, claimId: intent.claimId, amountAtoms: intent.amountAtoms,
      maxFeeAtoms: intent.maxFeeAtoms, feeCapAtoms: intent.feeCapAtoms, minReceivedAtoms: intent.minReceivedAtoms,
    };
    const display = describeArrivalBurn(burnRequest);
    const approve = buildArrivalApproveCall(burnRequest);
    const burn = buildArrivalBurnCall(burnRequest);
    preflightArrivalApprove(approve, resolved.expectation);
    preflightArrivalBurn(burn, resolved.expectation);
    const saved = await ports.store.createIntent(intent);
    if (saved.existing.id !== intent.id || saved.existing.claimId !== intent.claimId || saved.existing.kind !== intent.kind) {
      throw new Refusal("INTENT_CONFLICT", { id: intent.id });
    }
    const issued = await ports.store.markBurnIssued(intent.id, now());
    if (!issued) throw new Refusal("BURN_ALREADY_ISSUED", { id: intent.id });
    return { intentId: intent.id, approve, burn, display, receiver: resolved.viewed.receiver };
  }

  async function recordSource(intentId: string, txHash: string): Promise<"RECORDED" | "EXISTS"> {
    await intentOf(intentId);
    if (!TX_HASH.test(txHash)) throw new Refusal("CCTP_BAD_TX_HASH", { field: "txHash" });
    const result = await ports.store.recordSourceTx(intentId, txHash.toLowerCase());
    if (result === "CONFLICT") throw new Refusal("SOURCE_TX_CONFLICT", { id: intentId });
    return result;
  }

  async function confirmSource(intentId: string, receipt: SourceReceipt): Promise<{ sourceMessage: Hex; nonce: string }> {
    const intent = await intentOf(intentId);
    const { expectation } = await resolve(intent, false);
    if (receipt.status !== "success") throw new Refusal("FAILED_PRE_BURN", { id: intentId });
    const messages = sentMessages(receipt);
    let bad: string[] = [];
    for (const message of messages) {
      const decoded = decodeMessage(message);
      const wrong = arrivalSourceMismatches(decoded, expectation);
      if (wrong.length === 0) return { sourceMessage: message, nonce: decoded.nonce };
      bad = wrong;
    }
    await ports.store.quarantine(`arc:${intentId}:source`, "SOURCE_TX_DOES_NOT_MATCH_INTENT", {
      intentId, messages, mismatches: bad, sourceTx: null,
    });
    if (messages.length === 0) throw new Refusal("SOURCE_TX_HAS_NO_MESSAGE", { id: intentId });
    throw new Refusal("SOURCE_TX_DOES_NOT_MATCH_INTENT", { id: intentId, fields: bad.join(",") });
  }

  async function verifyAttestations(
    intentId: string, sourceMessage: Hex, attested: readonly AttestedArrival[], ledger: number,
  ): Promise<VerifiedAttestation> {
    const intent = await intentOf(intentId);
    const { expectation } = await resolve(intent, false);
    const failures: string[] = [];
    for (const candidate of attested) {
      try {
        const verification = verifyArrivalAttested(candidate.message, sourceMessage, expectation, { ledger });
        return { message: candidate.message, attestation: candidate.attestation, verification };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        failures.push(`${error.code}:${error.detail.fields ?? ""}`);
      }
    }
    throw new Refusal("CCTP_MESSAGE_MISMATCH", { id: intentId, failures: failures.join("|") });
  }

  async function claimArrival(
    intentId: string, sourceMessage: Hex, attested: AttestedArrival, ledger: number, sourceTx: string, submittedBy: string,
  ): Promise<{ outcome: ArrivalClaimOutcome; verified: VerifiedAttestation; sourceMessage: Hex }> {
    const intent = await intentOf(intentId);
    const { viewed, expectation } = await resolve(intent, false);
    const verified = verifyAttestationWithExpectation(attested, sourceMessage, expectation, ledger);
    if (!HEX32.test(verified.verification.claimId ?? "")) throw new Refusal("CCTP_BAD_CLAIM_ID", { field: "claimId" });
    if (!TX_HASH.test(sourceTx)) throw new Refusal("CCTP_BAD_TX_HASH", { field: "sourceTx" });
    const current = now();
    const status = await ports.store.claimStatus(intent, current);
    const expectedAmountAtoms = intent.kind === "INVOICE" ? intent.amountAtoms : intent.minReceivedAtoms;
    const expiresAt = status.expiresAt ?? (intent.destination.type === "RECEIVER" ? intent.destination.expiresAt : undefined);
    const candidate = {
      sourceDomain: intent.sourceDomain, nonce: verified.verification.message.nonce, messageHash: verified.verification.messageHash,
      sourceTx, claimId: intent.claimId, kind: intent.kind, recipient: viewed.payee, expectedRecipient: viewed.payee,
      amountAtoms: verified.verification.receivedAtoms, expectedAmountAtoms, recovery: intent.recovery,
      claimable: status.claimable, submittedBy, now: current,
      ...(status.reason === undefined ? {} : { payableReason: status.reason }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
    const outcome = await ports.store.saveClaim(candidate);
    return { outcome, verified, sourceMessage };
  }

  function verifyAttestationWithExpectation(
    attested: AttestedArrival, sourceMessage: Hex, expectation: ArrivalExpectation, ledger: number,
  ): VerifiedAttestation {
    const verification = verifyArrivalAttested(attested.message, sourceMessage, expectation, { ledger });
    return { message: attested.message, attestation: attested.attestation, verification };
  }

  /**
   * Also for a claim that is recovery only: until the message is minted the money exists nowhere, so there would be
   * nothing to give back. A mint only ever reaches the destination fixed before the burn.
   */
  async function relayMint(
    intentId: string, message: Hex, attestation: Hex, attempt = 0,
  ): Promise<{ status: string; txHash: string | null }> {
    const intent = await intentOf(intentId);
    const decoded = decodeMessage(message);
    const key = arrivalClaimKey(intent.sourceDomain, decoded.nonce);
    const claim = await ports.store.getClaim(intent.sourceDomain, decoded.nonce);
    if (!claim) throw new Refusal("CLAIM_REQUIRED", { key });
    if (claim.messageHash !== messageHash(message)) throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: "source" });
    if (claim.claimId !== intent.claimId) throw new Refusal("CLAIM_MISMATCH", { key });
    // One key per try: a refused or failed send is final under its own key.
    const actionKey = `cctp-mint:${intent.sourceDomain}:${decoded.nonce}${attempt > 0 ? `:${attempt}` : ""}`;
    if (await ports.chain.isNonceUsed(decoded.nonce)) {
      const recorded = (await ports.store.getDestinationTx(intent.sourceDomain, decoded.nonce)) ?? (await ports.chain.confirmedTx(actionKey));
      if (!recorded) throw new Refusal("RECONCILIATION_REQUIRED", { nonce: decoded.nonce });
      await ports.store.recordDestination(intent.sourceDomain, decoded.nonce, recorded);
      return { status: "DEST_CONFIRMED", txHash: recorded };
    }
    const result = await ports.chain.execute({ ...mintAndForwardCall(message, attestation), actionKey, kind: "CCTP_MINT", groupId: null });
    if (CONFIRMED.includes(result.state) && result.txHash) {
      await ports.store.recordDestination(intent.sourceDomain, decoded.nonce, result.txHash);
      return { status: "DEST_CONFIRMED", txHash: result.txHash };
    }
    return { status: result.state, txHash: result.txHash };
  }

  async function creditCandidate(
    intent: ArrivalIntent, viewed: VerifiedDestination, claim: NonNullable<Awaited<ReturnType<ArrivalStore["getClaim"]>>>,
    txHash: string, submittedBy: string,
  ) {
    return {
      sourceDomain: intent.sourceDomain, nonce: claim.nonce, messageHash: claim.messageHash, claimId: claim.claimId,
      recipient: viewed.payee, atoms: claim.amountAtoms, txHash, submittedBy,
    };
  }

  type Claim = NonNullable<Awaited<ReturnType<ArrivalStore["getClaim"]>>>;

  async function recoverBalance(
    intent: ArrivalIntent, viewed: VerifiedDestination, claim: Claim, attempt: number, fromLedger: number | undefined,
  ): Promise<{ status: string; atoms: bigint; txHash: string | null }> {
    if (intent.destination.type !== "RECEIVER" || !viewed.receiver) throw new Refusal("INTENT_HAS_NO_RECEIVER", { id: intent.id });
    const receiver = intent.destination.address;
    // A receiver can be filled and emptied again: the key counts the recoveries already made as well as the failed tries.
    const actionKey = `arrival-recover:${intent.id}:${await ports.store.recoveryCount(intent.id)}:${attempt}`;
    const result = await ports.chain.execute({ contract: receiver, fn: "recover", args: [], actionKey, kind: "RECEIVER_RECOVER", groupId: null });
    if (!CONFIRMED.includes(result.state) || !result.txHash) return { status: result.state, atoms: 0n, txHash: result.txHash };
    const events = await ports.chain.events([receiver], fromLedger);
    let atoms: bigint | null = null;
    for (const e of events) {
      if (e.txHash.toLowerCase() !== result.txHash.toLowerCase()) continue;
      const r = arrivalRecovered(e, receiver, groupEvents(intent, viewed));
      if (r && r.claimId === claim.claimId && r.recovery === viewed.receiver.config.recovery) atoms = r.amount;
    }
    if (atoms === null) throw new Refusal("RECOVER_EVENT_NOT_FOUND", { id: intent.id, txHash: result.txHash });
    await ports.store.recordRecovery(intent.sourceDomain, claim.nonce, result.txHash, atoms);
    return { status: "RECOVERED", atoms, txHash: result.txHash };
  }

  /**
   * What the receiver has already done, read from its events: finalize and recover are permissionless, and this service
   * may have stopped between sending and writing it down.
   */
  async function reconcileReceiver(
    intent: ArrivalIntent, viewed: VerifiedDestination, claim: Claim, submittedBy: string, fromLedger: number | undefined,
  ): Promise<ArrivalCreditOutcome | null> {
    if (intent.destination.type !== "RECEIVER" || !viewed.receiver) return null;
    const receiver = intent.destination.address;
    let credited: ArrivalCreditOutcome | null = null;
    for (const e of await ports.chain.events([receiver], fromLedger)) {
      const recovered = arrivalRecovered(e, receiver, groupEvents(intent, viewed));
      if (recovered && recovered.claimId === claim.claimId && recovered.recovery === viewed.receiver.config.recovery) {
        await ports.store.recordRecovery(intent.sourceDomain, claim.nonce, e.txHash.toLowerCase(), recovered.amount);
        continue;
      }
      const paid = arrivalFinalized(e, receiver, groupEvents(intent, viewed));
      if (!paid || paid.claimId !== claim.claimId || paid.recipient !== viewed.receiver.config.recipient || paid.amount < viewed.receiver.config.minAmount) continue;
      // A claim that is recovery only is never credited, whoever made the receiver pay.
      if (claim.state !== "CLAIMED" || (await ports.store.getCredit(claim.claimId))) continue;
      credited = await ports.store.saveCredit(await creditCandidate(intent, viewed, claim, e.txHash.toLowerCase(), submittedBy));
    }
    return credited;
  }

  async function settleDestination(
    intentId: string, nonce: string, txHash: string, submittedBy: string, recoverAttempt = 0, finalizeAttempt = 0, fromLedger?: number,
  ): Promise<
    | { status: "CREDITED" | "DUPLICATE"; outcome: ArrivalCreditOutcome; txHash: string }
    | { status: "AWAITING_FUNDS"; balance: bigint }
    | { status: "RECOVERED"; atoms: bigint; txHash: string }
    | { status: "RECOVERY_PENDING_EXPIRY"; expiresAt: number }
    | { status: string; txHash: string | null }
  > {
    const intent = await intentOf(intentId);
    if (!HEX32.test(nonce)) throw new Refusal("CCTP_BAD_NONCE", { field: "nonce" });
    if (!HEX32.test(txHash)) throw new Refusal("CCTP_BAD_TX_HASH", { field: "txHash" });
    const claim = await ports.store.getClaim(intent.sourceDomain, nonce);
    if (!claim) throw new Refusal("CLAIM_REQUIRED", { key: arrivalClaimKey(intent.sourceDomain, nonce) });
    if (claim.claimId !== intent.claimId) throw new Refusal("CLAIM_MISMATCH", { id: intentId });
    const { viewed } = await resolve(intent, false);
    if (intent.destination.type === "ACCOUNT") {
      const existing = await ports.store.getCredit(claim.claimId);
      if (existing) {
        return { status: "DUPLICATE", outcome: { action: "DUPLICATE", ledger: { claims: {}, credits: {} }, credit: existing }, txHash: existing.txHash };
      }
      if (claim.state !== "CLAIMED") throw new Refusal("RECOVERY_ONLY", { key: claim.messageHash });
      const events = await ports.chain.events([arrivalForwarder], fromLedger);
      const found = events.some((e) => {
        if (e.txHash.toLowerCase() !== txHash || e.contract !== arrivalForwarder) return false;
        const f = arrivalForwarded(e);
        return f !== null && f.recipient === viewed.payee && f.amount === claim.amountAtoms && f.token === arrivalAsset;
      });
      if (!found) throw new Refusal("CREDIT_EVENT_NOT_FOUND", { txHash });
      const outcome = await ports.store.saveCredit(await creditCandidate(intent, viewed, claim, txHash, submittedBy));
      return { status: outcome.action === "CREDITED" ? "CREDITED" : outcome.action === "DUPLICATE" ? "DUPLICATE" : outcome.action, outcome, txHash };
    }
    const receiver = intent.destination.address;
    const info = await refreshReceiver(intent);
    // A group's receiver keeps no such terms of its own: they were read from it and the vault as the destination was proven.
    const config = intent.kind === "GROUP" ? viewed.receiver?.config ?? null : info.config;
    if (!info.exists || config === null || info.codeHash !== (viewed.receiver?.codeHash ?? null)) {
      throw new Refusal("RECEIVER_NOT_READY", { field: "receiver" });
    }
    const finalized = info.finalized === true;
    const balance = await ports.chain.balance(arrivalAsset, receiver);
    // Before anything is sent: what it already paid or gave back, by anyone's transaction.
    const outcome = await reconcileReceiver(intent, viewed, claim, submittedBy, fromLedger);
    if (outcome?.action === "CREDITED" && balance <= 0n) return { status: "CREDITED", outcome, txHash: outcome.credit.txHash };
    const current = now();
    const status = await ports.store.claimStatus(intent, current);
    const expiresAt = intent.destination.expiresAt;
    const existingCredit = await ports.store.getCredit(claim.claimId);
    if (existingCredit && balance <= 0n) {
      return { status: "DUPLICATE", outcome: { action: "DUPLICATE", ledger: { claims: {}, credits: {} }, credit: existingCredit }, txHash: existingCredit.txHash };
    }
    const recovering = claim.state === "RECOVERY_REQUIRED" || !status.claimable || current >= expiresAt;
    if (finalized) {
      // It has paid once and cannot again: anything left, or arriving later, can only go to the recovery address.
      if (balance > 0n) return recoverBalance(intent, viewed, claim, recoverAttempt, fromLedger);
      if (recovering) return { status: "AWAITING_FUNDS", balance };
      throw new Refusal("RECEIVER_ALREADY_FINALIZED", { id: intentId });
    }
    if (recovering) {
      // A deposit receiver gives the money back as soon as the vault cannot take it; the others only after their deadline.
      if (current < expiresAt && intent.kind !== "GROUP") return { status: "RECOVERY_PENDING_EXPIRY", expiresAt };
      if (balance <= 0n) return { status: "AWAITING_FUNDS", balance };
      return recoverBalance(intent, viewed, claim, recoverAttempt, fromLedger);
    }
    if (balance < config.minAmount) return { status: "AWAITING_FUNDS", balance };
    const actionKey = `arrival-finalize:${intent.id}${finalizeAttempt > 0 ? `:${finalizeAttempt}` : ""}`;
    const result = await ports.chain.execute({ contract: receiver, fn: "finalize", args: [], actionKey, kind: "RECEIVER_FINALIZE", groupId: null });
    if (!CONFIRMED.includes(result.state) || !result.txHash) return { status: result.state, txHash: result.txHash };
    const events = await ports.chain.events([receiver], fromLedger);
    const found = events.some((e) => {
      if (e.txHash.toLowerCase() !== result.txHash!.toLowerCase()) return false;
      const f = arrivalFinalized(e, receiver, groupEvents(intent, viewed));
      return f !== null && f.claimId === claim.claimId && f.amount >= config.minAmount && f.recipient === config.recipient;
    });
    if (!found) throw new Refusal("FINALIZE_EVENT_NOT_FOUND", { id: intentId, txHash: result.txHash });
    const saved = await ports.store.saveCredit(await creditCandidate(intent, viewed, claim, result.txHash.toLowerCase(), submittedBy));
    return { status: saved.action === "CREDITED" ? "CREDITED" : saved.action === "DUPLICATE" ? "DUPLICATE" : saved.action, outcome: saved, txHash: result.txHash };
  }

  return {
    quoteArrival, prepareBurn, recordSource, confirmSource, verifyAttestations, claimArrival, relayMint, settleDestination,
  };
}

export type ArrivalFundingService = ReturnType<typeof createArrivalFundingService>;
