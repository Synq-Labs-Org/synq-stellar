/** Immutable arrival intent model and canonical receiver configuration for personal/invoice USDC. */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { cctpToStellar, Refusal, stellarToCctp } from "@sync-stellar/domain";
import {
  ARRIVAL_RECEIVER, DEPOSIT_RECEIVER_CODE_HASH, STELLAR, arrivalExpectation, arrivalRouteStatus, personalAccount, verifiedArrivalReceiver, verifiedReceiver,
  type ArrivalExpectation, type ArrivalKind, type ArrivalRecipient,
} from "@sync-stellar/plugin-cctp";

export type ArrivalDestination =
  | { readonly type: "ACCOUNT"; readonly address: string }
  | { readonly type: "RECEIVER"; readonly address: string; readonly recipient: string; readonly expiresAt: number };

export interface ArrivalRequest {
  readonly kind: ArrivalKind;
  readonly sourceDomain: number;
  readonly claimId: string;
  readonly amountAtoms: bigint;
  readonly maxFeeAtoms: bigint;
  readonly feeCapAtoms?: bigint;
  readonly minReceivedAtoms?: bigint;
  readonly recovery: string;
  readonly destination: ArrivalDestination;
}

export interface ArrivalIntent {
  readonly id: string;
  readonly kind: ArrivalKind;
  readonly sourceDomain: number;
  readonly claimId: string;
  readonly amountAtoms: bigint;
  readonly maxFeeAtoms: bigint;
  readonly feeCapAtoms: bigint;
  readonly minReceivedAtoms: bigint;
  readonly recovery: string;
  readonly destination: ArrivalDestination;
}

export interface ArrivalReceiverConfig {
  readonly asset: string;
  readonly recipient: string;
  readonly claimId: string;
  readonly minAmount: bigint;
  readonly maxAmount: bigint;
  readonly recovery: string;
  readonly expiresAt: number;
}

const HEX32 = /^[0-9a-f]{64}$/;

export function validArrivalAddress(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidMed25519PublicKey(address) || StrKey.isValidContract(address);
}

function refuse(code: string, field: string): never {
  throw new Refusal(code, { field });
}

export function normalizeArrivalRequest(request: ArrivalRequest): ArrivalIntent {
  if (!["PERSONAL", "INVOICE", "GROUP"].includes(request.kind)) refuse("CCTP_BAD_RECIPIENT_KIND", "kind");
  arrivalRouteStatus(request.sourceDomain, STELLAR.domain);
  if (!HEX32.test(request.claimId)) refuse("CCTP_BAD_CLAIM_ID", "claimId");
  if (!validArrivalAddress(request.recovery) || StrKey.isValidMuxedContract(request.recovery)) refuse("CCTP_BAD_RECOVERY", "recovery");
  if (request.recovery === STELLAR.usdc) refuse("CCTP_BAD_RECOVERY", "recovery");
  if (request.amountAtoms <= 0n) refuse(request.amountAtoms === 0n ? "ZERO_AMOUNT" : "AMOUNT_OUT_OF_RANGE", "amountAtoms");
  if (request.maxFeeAtoms < 0n) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  const amountCctp = stellarToCctp(request.amountAtoms);
  const maxFeeCctp = stellarToCctp(request.maxFeeAtoms);
  const feeCapAtoms = request.feeCapAtoms ?? request.maxFeeAtoms;
  if (feeCapAtoms < request.maxFeeAtoms) refuse("CCTP_FEE_OVER_CAP", "feeCapAtoms");
  stellarToCctp(feeCapAtoms);
  if (maxFeeCctp >= amountCctp) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  if (request.kind === "INVOICE" && (request.maxFeeAtoms !== 0n || feeCapAtoms !== 0n)) refuse("CCTP_INVOICE_FEE_NOT_ALLOWED", "maxFeeAtoms");
  const floor = request.amountAtoms - cctpToStellar(maxFeeCctp);
  const minReceivedAtoms = request.minReceivedAtoms ?? (request.kind === "INVOICE" ? request.amountAtoms : floor);
  if (request.kind === "INVOICE" && minReceivedAtoms !== request.amountAtoms) refuse("CCTP_INVOICE_EXACT_ONLY", "minReceivedAtoms");
  if (minReceivedAtoms < floor || minReceivedAtoms > request.amountAtoms) refuse("CCTP_MIN_RECEIVED_INVALID", "minReceivedAtoms");

  let destination: ArrivalDestination;
  if (request.destination.type === "ACCOUNT") {
    if (request.kind !== "PERSONAL") refuse(request.kind === "GROUP" ? "CCTP_RECEIVER_NOT_CONTRACT" : "CCTP_INVOICE_REQUIRES_RECEIVER", "destination");
    personalAccount(request.destination.address);
    destination = { type: "ACCOUNT", address: request.destination.address };
  } else if (request.destination.type === "RECEIVER") {
    const { address, recipient, expiresAt } = request.destination;
    if (!StrKey.isValidContract(address) || ([STELLAR.forwarder, STELLAR.tokenMessengerMinter, STELLAR.messageTransmitter, STELLAR.usdc] as readonly string[]).includes(address)) {
      refuse("CCTP_RECEIVER_NOT_CONTRACT", "destination.address");
    }
    if (!validArrivalAddress(recipient) || StrKey.isValidMuxedContract(recipient)) refuse("CCTP_BAD_RECIPIENT", "destination.recipient");
    if (recipient === address || recipient === STELLAR.usdc) refuse("CCTP_RECIPIENT_CONTRACT_FORBIDDEN", "destination.recipient");
    if (request.recovery === address) refuse("CCTP_BAD_RECOVERY", "recovery");
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) refuse("CCTP_BAD_EXPIRY", "destination.expiresAt");
    destination = { type: "RECEIVER", address, recipient, expiresAt };
  } else {
    refuse("CCTP_RECIPIENT_UNKNOWN", "destination");
  }
  const fields = {
    kind: request.kind, sourceDomain: request.sourceDomain, claimId: request.claimId, amountAtoms: request.amountAtoms,
    maxFeeAtoms: request.maxFeeAtoms, feeCapAtoms, minReceivedAtoms, recovery: request.recovery, destination,
  };
  const id = arrivalIntentId(fields);
  return Object.freeze({ ...fields, id });
}

export function arrivalRequestOfIntent(intent: ArrivalIntent): ArrivalRequest {
  return {
    kind: intent.kind, sourceDomain: intent.sourceDomain, claimId: intent.claimId, amountAtoms: intent.amountAtoms,
    maxFeeAtoms: intent.maxFeeAtoms, feeCapAtoms: intent.feeCapAtoms, minReceivedAtoms: intent.minReceivedAtoms,
    recovery: intent.recovery, destination: intent.destination,
  };
}

export function arrivalIntentId(request: Omit<ArrivalIntent, "id"> | ArrivalRequest): string {
  const d = request.destination;
  const feeCap = "feeCapAtoms" in request && request.feeCapAtoms !== undefined ? request.feeCapAtoms : request.maxFeeAtoms;
  const canonical = JSON.stringify([
    "sync-stellar/arrival-intent/1", request.kind, request.sourceDomain, request.claimId, request.amountAtoms.toString(),
    request.maxFeeAtoms.toString(), feeCap.toString(),
    request.minReceivedAtoms === undefined ? null : request.minReceivedAtoms.toString(), request.recovery, d.type,
    d.address, d.type === "RECEIVER" ? d.recipient : null, d.type === "RECEIVER" ? d.expiresAt : null,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The receiver configuration this intent requires, verified on chain before a burn. For a group, `recipient` is the
 * vault, `claimId` the vault intent's id and `recovery` the member's own account.
 */
export function expectedReceiverConfig(intent: ArrivalIntent): ArrivalReceiverConfig {
  if (intent.destination.type !== "RECEIVER") throw new Refusal("INTENT_HAS_NO_RECEIVER", { id: intent.id });
  return {
    asset: STELLAR.usdc, recipient: intent.destination.recipient, claimId: intent.claimId,
    minAmount: intent.minReceivedAtoms, maxAmount: intent.amountAtoms, recovery: intent.recovery, expiresAt: intent.destination.expiresAt,
  };
}

export function checkReceiverConfig(intent: ArrivalIntent, actual: ArrivalReceiverConfig): void {
  const expected = expectedReceiverConfig(intent);
  const wrong = Object.entries({
    asset: actual.asset === expected.asset, recipient: actual.recipient === expected.recipient, claimId: actual.claimId === expected.claimId,
    minAmount: actual.minAmount === expected.minAmount, maxAmount: actual.maxAmount === expected.maxAmount,
    recovery: actual.recovery === expected.recovery, expiresAt: actual.expiresAt === expected.expiresAt,
  }).filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Refusal("RECEIVER_CONFIG_MISMATCH", { fields: wrong.join(",") });
}

export interface VerifiedDestination {
  readonly recipient: ArrivalRecipient;
  readonly hookRecipient: string;
  readonly payee: string;
  readonly receiver: { readonly address: string; readonly config: ArrivalReceiverConfig; readonly codeHash: string } | null;
}

/** What a deposit receiver and its vault hold on the chain for a group arrival. */
export interface GroupReceiverFacts {
  readonly vault: string;
  readonly asset: string;
  readonly intentId: string;
  readonly member: string;
  readonly recovery: string;
  /** The intent the member registered in the vault; null until they have. */
  readonly registered: { readonly member: string; readonly receiver: string; readonly maxAmount: bigint; readonly expiresAt: number } | null;
}

/** The deployed receiver and the member's registration against the arrival's terms. */
function checkGroupReceiver(intent: ArrivalIntent, facts: GroupReceiverFacts): void {
  const d = intent.destination as Extract<ArrivalDestination, { type: "RECEIVER" }>;
  const r = facts.registered;
  if (!r) throw new Refusal("RECEIVER_NOT_READY", { field: "registered" });
  const wrong = Object.entries({
    asset: facts.asset === STELLAR.usdc, vault: facts.vault === d.recipient, intentId: facts.intentId === intent.claimId,
    member: facts.member === intent.recovery, recovery: facts.recovery === intent.recovery, registeredMember: r.member === intent.recovery,
    registeredReceiver: r.receiver === d.address, maxAmount: r.maxAmount === intent.amountAtoms, expiresAt: r.expiresAt === d.expiresAt,
  }).filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Refusal("RECEIVER_CONFIG_MISMATCH", { fields: wrong.join(",") });
}

export function verifiedDestinationFor(
  intent: ArrivalIntent,
  receiver: {
    readonly exists: boolean; readonly codeHash: string | null; readonly config: ArrivalReceiverConfig | null; readonly group?: GroupReceiverFacts;
  } | null,
): VerifiedDestination {
  if (intent.destination.type === "ACCOUNT") {
    const recipient = personalAccount(intent.destination.address);
    return { recipient, hookRecipient: intent.destination.address, payee: intent.destination.address, receiver: null };
  }
  if (intent.kind === "GROUP") {
    if (!receiver?.exists || !receiver.group) throw new Refusal("RECEIVER_NOT_READY", { field: "deployed" });
    if (receiver.codeHash !== DEPOSIT_RECEIVER_CODE_HASH) throw new Refusal("RECEIVER_CODE_MISMATCH", { field: "codeHash" });
    checkGroupReceiver(intent, receiver.group);
    const config = expectedReceiverConfig(intent);
    return {
      recipient: verifiedReceiver({
        address: intent.destination.address, kind: "GROUP", codeHash: receiver.codeHash, pinnedCodeHash: DEPOSIT_RECEIVER_CODE_HASH,
      }),
      hookRecipient: intent.destination.address, payee: intent.destination.recipient,
      receiver: { address: intent.destination.address, config, codeHash: receiver.codeHash },
    };
  }
  if (!receiver || !receiver.exists || receiver.codeHash === null || receiver.config === null) {
    throw new Refusal("RECEIVER_NOT_READY", { field: "deployed" });
  }
  if (receiver.codeHash !== ARRIVAL_RECEIVER.codeHash) throw new Refusal("RECEIVER_CODE_MISMATCH", { field: "codeHash" });
  checkReceiverConfig(intent, receiver.config);
  const recipient = verifiedArrivalReceiver({
    address: intent.destination.address, kind: intent.kind, codeHash: receiver.codeHash,
  });
  return {
    recipient, hookRecipient: intent.destination.address, payee: intent.destination.recipient,
    receiver: { address: intent.destination.address, config: receiver.config, codeHash: receiver.codeHash },
  };
}

export function expectationFor(intent: ArrivalIntent, viewed: VerifiedDestination): ArrivalExpectation {
  return arrivalExpectation({
    kind: intent.kind, sourceDomain: intent.sourceDomain, recipient: viewed.recipient, claimId: intent.claimId, amountAtoms: intent.amountAtoms,
    maxFeeAtoms: intent.maxFeeAtoms, feeCapAtoms: intent.feeCapAtoms, minReceivedAtoms: intent.minReceivedAtoms,
  });
}

export const arrivalAsset = STELLAR.usdc;
export const arrivalForwarder = STELLAR.forwarder;
