/**
 * USDC arriving from another chain for a person or an invoice. Additive: the group-vault route in
 * evm.ts / message.ts / hook.ts is unchanged.
 *
 * Circle's Stellar TokenMessengerMinter treats the burn message's `mintRecipient` as a contract address
 * (upstream receive.rs: AddressPayload::ContractIdHash). Account recipients are only reachable through
 * CctpForwarder's hook: bytes 0..23 zero, uint32 version 0, uint32 length, the strkey ASCII, and optional
 * integrator bytes. Preflight showed G, M and C strkeys forward live; a muxed contract (W) burns and then
 * fails the mint, and a bare contract C is credited without being called. Only a verified receiver
 * contract (pinned code hash, checked on chain by the caller) or an account address is accepted here.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { cctpToStellar, Refusal, stellarToCctp } from "@sync-stellar/domain";
import { encodeFunctionData, parseTransaction, recoverTransactionAddress, type TransactionSerialized } from "viem";
import { chainOf } from "./chains.ts";
import { ARC, STANDARD_FINALITY, STELLAR } from "./config.ts";
import { contractBytes32, type Hex } from "./hook.ts";
import { decodeBurnCalldata, encodeBurnCalldata, erc20Abi } from "./evm.ts";
import { decodeMessage, messageHash, type CctpMessage } from "./message.ts";

/** GROUP: into a member's share of a one-coin USDC group, through a deposit receiver. */
export type ArrivalKind = "PERSONAL" | "INVOICE" | "GROUP";

export type ArrivalRecipient =
  | { readonly type: "ACCOUNT"; readonly kind: "PERSONAL"; readonly address: string; readonly accountType: "G" | "M" }
  | { readonly type: "RECEIVER_CONTRACT"; readonly kind: ArrivalKind; readonly address: string; readonly codeHash: string };

const HEX32 = /^[0-9a-f]{64}$/;
const HEX32_ANY = /^[0-9a-fA-F]{64}$/;
/** Pinned code hash of the clean-built contracts/arrival-receiver wasm (see docs/BRIDGE_ARRIVALS.md). */
export const ARRIVAL_RECEIVER = {
  wasmName: "sync_arrival_receiver", codeHash: "09d0fb43f8586f69ad43379b8063cfd1d1ac0ca97e5bd2ae70fdb470f553c30f", wasmSize: 5878,
} as const;
/** Pinned code hash of the deployed contracts/deposit-receiver wasm, the one groups already use. */
export const DEPOSIT_RECEIVER_CODE_HASH = "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf";
const HEADER = 148;
const BODY = 228;
const SYSTEM_CONTRACTS = new Set<string>([
  STELLAR.forwarder, STELLAR.tokenMessengerMinter, STELLAR.messageTransmitter, STELLAR.usdc,
]);
/** Only objects made by verifiedReceiver after a code-hash check may name a contract recipient. */
const VERIFIED_RECEIVERS = new WeakSet<object>();
const KINDS: readonly string[] = ["PERSONAL", "INVOICE", "GROUP"];

function refuse(code: string, fields?: string): never {
  throw new Refusal(code, fields ? { fields } : {});
}

/** A G or M account. A contract C needs the verified receiver route, never a direct mint. */
export function personalAccount(address: string): ArrivalRecipient {
  if (StrKey.isValidEd25519PublicKey(address)) {
    return Object.freeze({ type: "ACCOUNT" as const, kind: "PERSONAL" as const, address, accountType: "G" as const });
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    return Object.freeze({ type: "ACCOUNT" as const, kind: "PERSONAL" as const, address, accountType: "M" as const });
  }
  if (StrKey.isValidContract(address)) {
    // Circle does not call a contract recipient, and a passkey account's execute path was not exercised.
    refuse("CCTP_PASSKEY_ROUTE_BLOCKED", "direct-contract");
  }
  if (StrKey.isValidMuxedContract(address)) refuse("CCTP_RECIPIENT_MUXED_CONTRACT", "recipient");
  refuse("CCTP_RECIPIENT_NOT_ACCOUNT", "recipient");
}

/** A receiver contract whose code hash was read and matched against the pin. Direct C recipients are refused. */
export function verifiedReceiver(input: {
  readonly address: string;
  readonly kind: ArrivalKind;
  readonly codeHash: string;
  readonly pinnedCodeHash: string;
}): ArrivalRecipient {
  if (!StrKey.isValidContract(input.address)) {
    if (StrKey.isValidMuxedContract(input.address)) refuse("CCTP_RECIPIENT_MUXED_CONTRACT", "recipient");
    refuse("CCTP_RECEIVER_NOT_CONTRACT", "recipient");
  }
  if (SYSTEM_CONTRACTS.has(input.address)) refuse("CCTP_RECIPIENT_CONTRACT_FORBIDDEN", "recipient");
  if (!HEX32_ANY.test(input.codeHash) || !HEX32_ANY.test(input.pinnedCodeHash)) refuse("CCTP_RECEIVER_CODE_MISMATCH", "receiver");
  if (input.codeHash.toLowerCase() !== input.pinnedCodeHash.toLowerCase()) refuse("CCTP_RECEIVER_CODE_MISMATCH", "receiver");
  if (!KINDS.includes(input.kind)) refuse("CCTP_BAD_RECIPIENT_KIND", "kind");
  const recipient = Object.freeze({
    type: "RECEIVER_CONTRACT" as const, kind: input.kind, address: input.address, codeHash: input.codeHash.toLowerCase(),
  });
  VERIFIED_RECEIVERS.add(recipient);
  return recipient;
}

/** A receiver contract accepted only when its code hash equals the pinned clean-build hash. */
export function verifiedArrivalReceiver(input: {
  readonly address: string;
  readonly kind: ArrivalKind;
  readonly codeHash: string;
}): ArrivalRecipient {
  return verifiedReceiver({ ...input, pinnedCodeHash: ARRIVAL_RECEIVER.codeHash });
}

export function assertControlledRecipient(recipient: ArrivalRecipient): void {  if (!KINDS.includes(recipient.kind)) refuse("CCTP_BAD_RECIPIENT_KIND", "kind");
  if (recipient.type === "ACCOUNT") {
    if (recipient.kind !== "PERSONAL") refuse("CCTP_INVOICE_REQUIRES_RECEIVER", "recipient");
    const ok = recipient.accountType === "G" ? StrKey.isValidEd25519PublicKey(recipient.address)
      : recipient.accountType === "M" ? StrKey.isValidMed25519PublicKey(recipient.address)
        : false;
    if (!ok) {
      if (StrKey.isValidContract(recipient.address)) refuse("CCTP_PASSKEY_ROUTE_BLOCKED", "direct-contract");
      if (StrKey.isValidMuxedContract(recipient.address)) refuse("CCTP_RECIPIENT_MUXED_CONTRACT", "recipient");
      refuse("CCTP_RECIPIENT_NOT_ACCOUNT", "recipient");
    }
    return;
  }
  if (recipient.type !== "RECEIVER_CONTRACT") refuse("CCTP_RECIPIENT_UNKNOWN", "recipient");
  if (!VERIFIED_RECEIVERS.has(recipient)) refuse("CCTP_RECEIVER_UNVERIFIED", "receiver");
  if (!StrKey.isValidContract(recipient.address)) refuse("CCTP_RECEIVER_NOT_CONTRACT", "recipient");
  if (SYSTEM_CONTRACTS.has(recipient.address)) refuse("CCTP_RECIPIENT_CONTRACT_FORBIDDEN", "recipient");
  if (!HEX32.test(recipient.codeHash)) refuse("CCTP_RECEIVER_CODE_MISMATCH", "receiver");
}

/**
 * CctpForwarder hook for an arrival. `claimId` is the 32-byte personal intent or invoice commitment;
 * null produces the recorded pre-binding 88-byte vector and is only accepted when verifying one.
 */
export function arrivalHook(recipient: ArrivalRecipient, claimId: string | null): Hex {
  assertControlledRecipient(recipient);
  if (claimId !== null && !HEX32.test(claimId)) refuse("CCTP_BAD_CLAIM_ID", "claimId");
  const ascii = Buffer.from(recipient.address, "ascii");
  // G and C strkeys are 56 bytes; an M account strkey is 69 bytes.
  if (ascii.length !== 56 && ascii.length !== 69) refuse("CCTP_BAD_RECIPIENT", "recipient");
  if (recipient.type === "ACCOUNT" && recipient.accountType === "M" && ascii.length !== 69) refuse("CCTP_BAD_RECIPIENT", "recipient");
  if ((recipient.type === "RECEIVER_CONTRACT" || (recipient.type === "ACCOUNT" && recipient.accountType === "G")) && ascii.length !== 56) {
    refuse("CCTP_BAD_RECIPIENT", "recipient");
  }
  const head = Buffer.alloc(32);
  head.writeUInt32BE(0, 24);
  head.writeUInt32BE(ascii.length, 28);
  return `0x${head.toString("hex")}${ascii.toString("hex")}${claimId ?? ""}`;
}

export interface DecodedArrivalHook {
  readonly recipient: string;
  readonly recipientType: "ACCOUNT" | "CONTRACT";
  readonly accountType: "G" | "M" | null;
  readonly claimId: string | null;
}

/** Strict hook reader: only the account/contract form and the claim-bound (+32 byte) form. */
export function decodeArrivalHook(hook: string): DecodedArrivalHook {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(hook)) refuse("CCTP_BAD_HOOK", "hook");
  const bytes = Buffer.from(hook.slice(2), "hex");
  if (bytes.length < 32) refuse("CCTP_BAD_HOOK", "hook");
  if (bytes.subarray(0, 24).some((b) => b !== 0)) refuse("CCTP_BAD_HOOK", "hook");
  if (bytes.readUInt32BE(24) !== 0) refuse("CCTP_BAD_HOOK", "hook");
  const length = bytes.readUInt32BE(28);
  if (length !== 56 && length !== 69) refuse("CCTP_BAD_HOOK", "hook");
  if (bytes.length !== 32 + length && bytes.length !== 32 + length + 32) refuse("CCTP_BAD_HOOK", "hook");
  const raw = bytes.subarray(32, 32 + length);
  if (raw.some((b) => b < 0x21 || b > 0x7e)) refuse("CCTP_BAD_HOOK", "hook");
  const recipient = raw.toString("ascii");
  let recipientType: "ACCOUNT" | "CONTRACT";
  let accountType: "G" | "M" | null;
  if (StrKey.isValidEd25519PublicKey(recipient)) {
    recipientType = "ACCOUNT";
    accountType = "G";
  } else if (StrKey.isValidMed25519PublicKey(recipient)) {
    recipientType = "ACCOUNT";
    accountType = "M";
  } else if (StrKey.isValidContract(recipient)) {
    recipientType = "CONTRACT";
    accountType = null;
  } else if (StrKey.isValidMuxedContract(recipient)) {
    refuse("CCTP_RECIPIENT_MUXED_CONTRACT", "recipient");
  } else {
    refuse("CCTP_BAD_HOOK", "hook");
  }
  if ((accountType === "M" && length !== 69) || (accountType !== "M" && length !== 56)) refuse("CCTP_BAD_HOOK", "hook");
  const trailer = bytes.subarray(32 + length);
  const claimId = trailer.length === 0 ? null : trailer.toString("hex");
  if (claimId !== null && !HEX32.test(claimId)) refuse("CCTP_BAD_HOOK", "claimId");
  return { recipient, recipientType, accountType, claimId };
}

/** What a burn for a person or an invoice is expected to carry. Amounts are Stellar 7-decimal atoms. */
export interface ArrivalExpectation {
  readonly kind: ArrivalKind;
  /** The source chain's domain; Arc where it is not said. */
  readonly sourceDomain?: number;
  readonly recipient: ArrivalRecipient;
  readonly claimId: string | null;
  readonly amountAtoms: bigint;
  readonly maxFeeAtoms: bigint;
  readonly feeCapAtoms: bigint;
  readonly minReceivedAtoms: bigint;
  readonly sender?: string;
}

export interface ArrivalBurnRequest {
  readonly kind: ArrivalKind;
  readonly sourceDomain?: number;
  readonly recipient: ArrivalRecipient;
  readonly claimId: string;
  readonly amountAtoms: bigint;
  readonly maxFeeAtoms: bigint;
  readonly feeCapAtoms?: bigint;
  readonly minReceivedAtoms?: bigint;
  readonly sender?: string;
}

interface NormalizedArrival {
  readonly expectation: ArrivalExpectation;
  readonly amountCctp: bigint;
  readonly maxFeeCctp: bigint;
  readonly feeCapCctp: bigint;
}

function validateArrival(e: ArrivalExpectation): NormalizedArrival {
  if (!KINDS.includes(e.kind)) refuse("CCTP_BAD_RECIPIENT_KIND", "kind");
  assertControlledRecipient(e.recipient);
  if (e.recipient.kind !== e.kind) refuse("CCTP_RECIPIENT_KIND_MISMATCH", "kind");
  if (e.kind !== "PERSONAL" && e.claimId === null) refuse("CCTP_BAD_CLAIM_ID", "claimId");
  if (e.claimId !== null && !HEX32.test(e.claimId)) refuse("CCTP_BAD_CLAIM_ID", "claimId");
  if (e.amountAtoms === 0n) refuse("ZERO_AMOUNT", "amountAtoms");
  if (e.maxFeeAtoms < 0n || e.feeCapAtoms < 0n) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  if (e.maxFeeAtoms > e.feeCapAtoms) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  if (e.kind === "INVOICE" && (e.maxFeeAtoms !== 0n || e.feeCapAtoms !== 0n)) refuse("CCTP_INVOICE_FEE_NOT_ALLOWED", "maxFeeAtoms");
  const amountCctp = stellarToCctp(e.amountAtoms);
  const maxFeeCctp = stellarToCctp(e.maxFeeAtoms);
  const feeCapCctp = stellarToCctp(e.feeCapAtoms);
  if (maxFeeCctp >= amountCctp) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  if (e.kind === "INVOICE" && e.minReceivedAtoms !== e.amountAtoms) refuse("CCTP_INVOICE_EXACT_ONLY", "minReceivedAtoms");
  const floor = e.amountAtoms - cctpToStellar(maxFeeCctp);
  if (e.minReceivedAtoms < floor || e.minReceivedAtoms > e.amountAtoms) refuse("CCTP_MIN_RECEIVED_INVALID", "minReceivedAtoms");
  return { expectation: e, amountCctp, maxFeeCctp, feeCapCctp };
}

export function arrivalExpectation(request: ArrivalBurnRequest): ArrivalExpectation {
  if (typeof request.claimId !== "string" || !HEX32.test(request.claimId)) refuse("CCTP_BAD_CLAIM_ID", "claimId");
  if (request.amountAtoms <= 0n) refuse(request.amountAtoms === 0n ? "ZERO_AMOUNT" : "AMOUNT_OUT_OF_RANGE", "amountAtoms");
  if (request.maxFeeAtoms < 0n) refuse("CCTP_FEE_OVER_CAP", "maxFeeAtoms");
  const maxFeeCctp = stellarToCctp(request.maxFeeAtoms);
  const feeCapAtoms = request.feeCapAtoms ?? request.maxFeeAtoms;
  stellarToCctp(feeCapAtoms);
  const floor = request.amountAtoms - cctpToStellar(maxFeeCctp);
  const minReceivedAtoms = request.minReceivedAtoms ?? (request.kind === "INVOICE" ? request.amountAtoms : floor);
  const base: ArrivalExpectation = {
    kind: request.kind, recipient: request.recipient, claimId: request.claimId, amountAtoms: request.amountAtoms,
    maxFeeAtoms: request.maxFeeAtoms, feeCapAtoms, minReceivedAtoms,
    ...(request.sender === undefined ? {} : { sender: request.sender }),
    ...(request.sourceDomain === undefined ? {} : { sourceDomain: request.sourceDomain }),
  };
  validateArrival(base);
  return base;
}

export interface ArrivalCall {
  readonly chainId: number;
  readonly to: Hex;
  readonly value: bigint;
  readonly data: Hex;
}

const sourceOf = (e: { sourceDomain?: number }) => chainOf(e.sourceDomain ?? ARC.domain);

/** Builds the exact source chain burn for a person or an invoice. Gate it with assertArrivalRouteEnabled first. */
export function buildArrivalBurnCall(request: ArrivalBurnRequest): ArrivalCall {
  const expected = arrivalExpectation(request);
  const n = validateArrival(expected);
  const source = sourceOf(expected);
  return {
    chainId: source.chainId, to: source.tokenMessenger, value: 0n,
    data: encodeBurnCalldata({
      amount: n.amountCctp, destinationDomain: STELLAR.domain,
      mintRecipient: contractBytes32(STELLAR.forwarder), burnToken: source.usdc,
      destinationCaller: contractBytes32(STELLAR.forwarder), maxFee: n.maxFeeCctp,
      minFinalityThreshold: STANDARD_FINALITY, hookData: arrivalHook(expected.recipient, expected.claimId),
    }),
  };
}

export function buildArrivalApproveCall(request: ArrivalBurnRequest): ArrivalCall {
  const expected = arrivalExpectation(request);
  const n = validateArrival(expected);
  const source = sourceOf(expected);
  return {
    chainId: source.chainId, to: source.usdc, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [source.tokenMessenger, n.amountCctp] }),
  };
}

/** Strict preflight of the calldata; refuses any difference between the call and the verified intent. */
export function preflightArrivalBurn(call: ArrivalCall, expected: ArrivalExpectation) {
  const n = validateArrival(expected);
  const got = decodeBurnCalldata(call.data);
  const forwarder = contractBytes32(STELLAR.forwarder);
  const source = sourceOf(expected);
  const wrong = Object.entries({
    chain: call.chainId === source.chainId,
    contract: call.to.toLowerCase() === source.tokenMessenger.toLowerCase(),
    value: call.value === 0n,
    token: got.burnToken === source.usdc.toLowerCase(),
    amount: got.amount === n.amountCctp,
    domain: got.destinationDomain === STELLAR.domain,
    recipient: got.mintRecipient === forwarder,
    caller: got.destinationCaller === forwarder,
    hook: got.hookData === arrivalHook(expected.recipient, expected.claimId),
    feeCap: got.maxFee === n.maxFeeCctp && got.maxFee <= n.feeCapCctp,
    finality: got.minFinalityThreshold === STANDARD_FINALITY,
  }).filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Refusal("CCTP_PREFLIGHT", { fields: wrong.join(",") });
  return got;
}

export function preflightArrivalApprove(call: ArrivalCall, expected: ArrivalExpectation): void {
  const n = validateArrival(expected);
  const selector = "095ea7b3";
  const source = sourceOf(expected);
  const want = `0x${selector}${source.tokenMessenger.slice(2).toLowerCase().padStart(64, "0")}${n.amountCctp.toString(16).padStart(64, "0")}`;
  if (call.chainId !== source.chainId || call.to.toLowerCase() !== source.usdc.toLowerCase() || call.value !== 0n || call.data.toLowerCase() !== want) {
    throw new Refusal("CCTP_PREFLIGHT", { fields: "approve" });
  }
}

export async function preflightSignedArrivalBurn(raw: Hex, expected: ArrivalExpectation): Promise<void> {
  validateArrival(expected);
  const tx = parseTransaction(raw);
  preflightArrivalBurn(
    { chainId: tx.chainId ?? 0, to: (tx.to ?? "0x") as Hex, value: tx.value ?? 0n, data: tx.data ?? "0x" },
    expected,
  );
  if (expected.sender !== undefined) {
    const from = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized });
    if (from.toLowerCase() !== expected.sender.toLowerCase()) throw new Refusal("CCTP_PREFLIGHT", { fields: "sender" });
  }
}

export interface ArrivalBurnDisplay {
  readonly sourceChainId: number;
  readonly sourceDomain: number;
  readonly destinationDomain: number;
  readonly sourceTokenAddress: string;
  readonly destinationTokenAddress: string;
  readonly recipientType: "ACCOUNT" | "RECEIVER_CONTRACT";
  readonly recipientAddress: string;
  readonly recipientKind: ArrivalKind;
  readonly claimId: string;
  readonly burnAmountAtoms: bigint;
  readonly burnAmountCctp: bigint;
  readonly maxFeeAtoms: bigint;
  readonly maxFeeCctp: bigint;
  readonly feeCapAtoms: bigint;
  readonly minReceivedAtoms: bigint;
  readonly finality: "standard";
  readonly minFinalityThreshold: number;
  readonly destinationForwarder: string;
  readonly irreversible: true;
  readonly lines: readonly string[];
}

/** Every parameter the person must see before signing; a burn cannot be undone. */
export function describeArrivalBurn(request: ArrivalBurnRequest): ArrivalBurnDisplay {
  const expected = arrivalExpectation(request);
  const n = validateArrival(expected);
  const recipientType = expected.recipient.type;
  const source = sourceOf(expected);
  const lines = [
    `Source: ${source.name} (chain ${source.chainId}, Circle domain ${source.domain}); token USDC ${source.usdc}`,
    `Destination: Stellar testnet (Circle domain ${STELLAR.domain}); token ${STELLAR.usdc}`,
    `Recipient: ${expected.kind} ${recipientType} ${expected.recipient.address}`,
    `Claim: ${expected.claimId}`,
    `Burn: ${expected.amountAtoms} Stellar atoms (${n.amountCctp} CCTP units, 6 decimals)`,
    `Max bridge fee: ${expected.maxFeeAtoms} atoms; fee cap: ${expected.feeCapAtoms} atoms`,
    `Minimum received: ${expected.minReceivedAtoms} Stellar atoms`,
    `Finality: standard (${STANDARD_FINALITY}); forwarder ${STELLAR.forwarder}`,
    "The source burn cannot be undone or cancelled.",
  ];
  return Object.freeze({
    sourceChainId: source.chainId, sourceDomain: source.domain, destinationDomain: STELLAR.domain,
    sourceTokenAddress: source.usdc, destinationTokenAddress: STELLAR.usdc,
    recipientType, recipientAddress: expected.recipient.address, recipientKind: expected.kind, claimId: expected.claimId!,
    burnAmountAtoms: expected.amountAtoms, burnAmountCctp: n.amountCctp,
    maxFeeAtoms: expected.maxFeeAtoms, maxFeeCctp: n.maxFeeCctp, feeCapAtoms: expected.feeCapAtoms,
    minReceivedAtoms: expected.minReceivedAtoms, finality: "standard", minFinalityThreshold: STANDARD_FINALITY,
    destinationForwarder: STELLAR.forwarder, irreversible: true, lines,
  });
}

function addressWord(a: string): Hex {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) refuse("CCTP_BAD_ADDRESS", "address");
  return `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
}

function messageBytes(hex: string): Buffer {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(hex)) refuse("CCTP_BAD_MESSAGE", "message");
  const b = Buffer.from(hex.slice(2), "hex");
  if (b.length < HEADER + BODY) refuse("CCTP_BAD_MESSAGE", "message");
  return b;
}

/** The message as emitted before the attester filled nonce, executed finality, fee and expiration. */
function emittedForm(hex: string): string {
  const b = Buffer.from(messageBytes(hex));
  b.fill(0, 12, 44);
  b.fill(0, 144, 148);
  b.fill(0, HEADER + 164, HEADER + 228);
  return b.toString("hex");
}

function mismatchFields(m: CctpMessage, expected: ArrivalExpectation, n: NormalizedArrival): string[] {
  const forwarder = contractBytes32(STELLAR.forwarder);
  const wrong: string[] = [];
  const check = (name: string, ok: boolean) => { if (!ok) wrong.push(name); };
  check("version", m.version === 1 && m.body.version === 1);
  const source = sourceOf(expected);
  check("sourceDomain", m.sourceDomain === source.domain);
  check("destinationDomain", m.destinationDomain === STELLAR.domain);
  check("sender", m.sender === addressWord(source.tokenMessenger));
  check("recipient", m.recipient === contractBytes32(STELLAR.tokenMessengerMinter));
  check("destinationCaller", m.destinationCaller === forwarder);
  check("mintRecipient", m.body.mintRecipient === forwarder);
  check("burnToken", m.body.burnToken === addressWord(source.usdc));
  check("amount", m.body.amount === n.amountCctp);
  check("maxFee", m.body.maxFee === n.maxFeeCctp && m.body.maxFee <= n.feeCapCctp);
  check("feeExecuted", m.body.feeExecuted <= m.body.maxFee && m.body.feeExecuted < m.body.amount);
  check("minFinality", m.minFinalityThreshold === STANDARD_FINALITY);
  check("finalityExecuted", m.finalityThresholdExecuted >= STANDARD_FINALITY);
  check("nonce", !/^0+$/.test(m.nonce));
  check("hook", m.body.hookData === arrivalHook(expected.recipient, expected.claimId));
  check("expiration", m.body.expirationBlock <= 0xffffffffn);
  if (m.body.feeExecuted <= m.body.maxFee && m.body.feeExecuted < m.body.amount) {
    try {
      const received = cctpToStellar(m.body.amount - m.body.feeExecuted);
      check("minReceived", received >= expected.minReceivedAtoms);
      if (expected.kind === "INVOICE") check("invoiceExact", received === expected.amountAtoms);
    } catch {
      wrong.push("amount");
    }
  }
  return wrong;
}

export interface VerifiedArrival {
  readonly message: CctpMessage;
  readonly messageHash: string;
  readonly claimId: string | null;
  readonly recipient: string;
  readonly amountCctp: bigint;
  readonly grossAtoms: bigint;
  readonly feeAtoms: bigint;
  readonly receivedAtoms: bigint;
}

/** Fields of a source-emitted arrival message that differ from the verified intent (attester fields ignored). */
export function arrivalSourceMismatches(m: CctpMessage, expected: ArrivalExpectation): string[] {
  const n = validateArrival(expected);
  const forwarder = contractBytes32(STELLAR.forwarder);
  const wrong: string[] = [];
  const check = (name: string, ok: boolean) => { if (!ok) wrong.push(name); };
  check("version", m.version === 1 && m.body.version === 1);
  const source = sourceOf(expected);
  check("sourceDomain", m.sourceDomain === source.domain);
  check("destinationDomain", m.destinationDomain === STELLAR.domain);
  check("sender", m.sender === addressWord(source.tokenMessenger));
  check("recipient", m.recipient === contractBytes32(STELLAR.tokenMessengerMinter));
  check("destinationCaller", m.destinationCaller === forwarder);
  check("mintRecipient", m.body.mintRecipient === forwarder);
  check("burnToken", m.body.burnToken === addressWord(source.usdc));
  check("amount", m.body.amount === n.amountCctp);
  check("maxFee", m.body.maxFee === n.maxFeeCctp && m.body.maxFee <= n.feeCapCctp);
  check("minFinality", m.minFinalityThreshold === STANDARD_FINALITY);
  check("hook", m.body.hookData === arrivalHook(expected.recipient, expected.claimId));
  return wrong;
}

/**
 * Binds the attested message to the source transaction's emitted message and to the verified intent,
 * then checks domain, sender, recipient, amount, fee, nonce, finality and expiry. `ledger` is the latest
 * destination ledger the relayer read; a non-zero expirationBlock at or below it is expired.
 */
export function verifyArrivalAttested(
  attested: string, emitted: string, expected: ArrivalExpectation, options: { readonly ledger: number },
): VerifiedArrival {
  if (!Number.isSafeInteger(options.ledger) || options.ledger < 0) refuse("CCTP_LEDGER_INVALID", "ledger");
  const n = validateArrival(expected);
  // Length and attester-filled fields differ between emitted and attested; everything else must match.
  const attestedBytes = messageBytes(attested);
  const emittedBytes = messageBytes(emitted);
  if (attestedBytes.length !== emittedBytes.length || emittedForm(attested) !== emittedForm(emitted)) {
    throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: "source" });
  }
  const m = decodeMessage(attested);
  const wrong = mismatchFields(m, expected, n);
  if (wrong.length) throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: wrong.join(",") });
  if (m.body.expirationBlock !== 0n && m.body.expirationBlock <= BigInt(options.ledger)) {
    throw new Refusal("CCTP_MESSAGE_EXPIRED", { expirationBlock: m.body.expirationBlock.toString(), ledger: String(options.ledger) });
  }
  const grossAtoms = cctpToStellar(m.body.amount);
  const feeAtoms = cctpToStellar(m.body.feeExecuted);
  const receivedAtoms = grossAtoms - feeAtoms;
  return {
    message: m, messageHash: messageHash(attested), claimId: expected.claimId,
    recipient: expected.recipient.address, amountCctp: m.body.amount, grossAtoms, feeAtoms, receivedAtoms,
  };
}

export const arrivalClaimKey = (sourceDomain: number, nonce: string): string => {
  if (!Number.isInteger(sourceDomain) || sourceDomain < 0 || sourceDomain > 0xffffffff) refuse("CCTP_BAD_DOMAIN", "sourceDomain");
  if (!HEX32.test(nonce)) refuse("CCTP_BAD_NONCE", "nonce");
  return `${sourceDomain}:${nonce}`;
};
