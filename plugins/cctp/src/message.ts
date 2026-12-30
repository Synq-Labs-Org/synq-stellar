/** CCTP V2 message: 148-byte header, then the burn body. Layout checked against a recorded testnet message. */
import { Refusal } from "@sync-stellar/domain";
import { keccak256 } from "viem";
import { ARC, STANDARD_FINALITY, STELLAR } from "./config.ts";
import { contractBytes32, forwarderHook, type Hex } from "./hook.ts";

export interface CctpMessage {
  version: number; sourceDomain: number; destinationDomain: number; nonce: string; sender: Hex; recipient: Hex;
  destinationCaller: Hex; minFinalityThreshold: number; finalityThresholdExecuted: number;
  body: { version: number; burnToken: Hex; mintRecipient: Hex; amount: bigint; messageSender: Hex; maxFee: bigint; feeExecuted: bigint; expirationBlock: bigint; hookData: Hex };
}

const HEADER = 148;
const BODY = 228;
const SENT_TOPIC = "0x8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036"; // MessageSent(bytes)

function bytesOf(hex: string): Buffer {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(hex)) throw new Refusal("CCTP_BAD_MESSAGE");
  const bytes = Buffer.from(hex.slice(2), "hex");
  if (bytes.length < HEADER + BODY) throw new Refusal("CCTP_BAD_MESSAGE");
  return bytes;
}

/** `nonce` is 64 hex characters without 0x, the form stored in the database. */
export function decodeMessage(hex: string): CctpMessage {
  const b = bytesOf(hex);
  const u32 = (o: number) => b.readUInt32BE(o);
  const raw = (o: number, n = 32): Hex => `0x${b.subarray(o, o + n).toString("hex")}`;
  const u256 = (o: number) => BigInt(raw(o));
  const x = HEADER;
  return {
    version: u32(0), sourceDomain: u32(4), destinationDomain: u32(8), nonce: raw(12).slice(2), sender: raw(44), recipient: raw(76),
    destinationCaller: raw(108), minFinalityThreshold: u32(140), finalityThresholdExecuted: u32(144),
    body: {
      version: u32(x), burnToken: raw(x + 4), mintRecipient: raw(x + 36), amount: u256(x + 68), messageSender: raw(x + 100),
      maxFee: u256(x + 132), feeExecuted: u256(x + 164), expirationBlock: u256(x + 196), hookData: raw(x + BODY, b.length - x - BODY),
    },
  };
}

export function messageHash(hex: string): string {
  return keccak256(`0x${bytesOf(hex).toString("hex")}`).slice(2);
}

export interface SourceReceipt {
  readonly status: "success" | "reverted";
  readonly logs: readonly { address: string; topics: readonly string[]; data: string }[];
}

/** The messages the pinned MessageTransmitter emitted in this transaction. */
export function sentMessages(receipt: SourceReceipt): Hex[] {
  return receipt.logs
    .filter((l) => l.address.toLowerCase() === ARC.messageTransmitter.toLowerCase() && l.topics[0]?.toLowerCase() === SENT_TOPIC)
    .map((l) => {
      const data = l.data.slice(2);
      const offset = Number(BigInt(`0x${data.slice(0, 64)}`)) * 2;
      const length = Number(BigInt(`0x${data.slice(offset, offset + 64)}`)) * 2;
      return `0x${data.slice(offset + 64, offset + 64 + length)}` as Hex;
    });
}

const addressWord = (a: string): Hex => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

export interface MessageExpectation { readonly amount: bigint; readonly receiver: string; readonly intentId: string; readonly maxFee: bigint }

/** Names every field that differs from the burn the intent asked for. Works on source and attested messages. */
export function messageMismatches(m: CctpMessage, e: MessageExpectation): string[] {
  const forwarder = contractBytes32(STELLAR.forwarder);
  return Object.entries({
    version: m.version === 1 && m.body.version === 1,
    sourceDomain: m.sourceDomain === ARC.domain,
    destinationDomain: m.destinationDomain === STELLAR.domain,
    sender: m.sender === addressWord(ARC.tokenMessenger),
    recipient: m.recipient === contractBytes32(STELLAR.tokenMessengerMinter),
    destinationCaller: m.destinationCaller === forwarder,
    mintRecipient: m.body.mintRecipient === forwarder,
    burnToken: m.body.burnToken === addressWord(ARC.usdc),
    amount: m.body.amount === e.amount,
    maxFee: m.body.maxFee === e.maxFee,
    finality: m.minFinalityThreshold === STANDARD_FINALITY,
    hook: m.body.hookData === forwarderHook(e.receiver, e.intentId),
  }).filter(([, ok]) => !ok).map(([name]) => name);
}

/** Zeroes the fields the attester fills in: nonce, executed finality, executed fee and expiration. */
function asEmitted(hex: string): string {
  const b = Buffer.from(bytesOf(hex));
  b.fill(0, 12, 44);
  b.fill(0, 144, 148);
  b.fill(0, HEADER + 164, HEADER + 228);
  return b.toString("hex");
}

/**
 * The attested message must be the one the source transaction emitted, apart from what the attester fills in, and
 * those fields must be acceptable. An API response alone is never trusted.
 */
export function verifyAttested(attested: string, emitted: string, expected: MessageExpectation): CctpMessage {
  if (asEmitted(attested) !== asEmitted(emitted)) throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: "source" });
  const m = decodeMessage(attested);
  const wrong = messageMismatches(m, expected);
  if (/^0+$/.test(m.nonce)) wrong.push("nonce");
  if (m.finalityThresholdExecuted < STANDARD_FINALITY) wrong.push("finalityExecuted");
  if (m.body.feeExecuted > m.body.maxFee) wrong.push("feeExecuted");
  if (wrong.length) throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: wrong.join(",") });
  return m;
}
