/** Strict decoders for arrival receiver and forwarder events. */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import { STELLAR } from "@sync-stellar/plugin-cctp";

interface Decoded { topics: unknown[]; value: Record<string, unknown> | bigint | null }

function decode(event: ChainEvent): Decoded | null {
  try {
    const native = (x: string) => scValToNative(xdr.ScVal.fromXdr(x, "base64")) as unknown;
    return { topics: event.body.topics.map(native), value: native(event.body.value) as Decoded["value"] };
  } catch {
    return null;
  }
}

const int = (v: unknown): bigint | null => (typeof v === "bigint" ? v : null);
const field = (d: Decoded, name: string): unknown => (d.value && typeof d.value === "object" ? d.value[name] : undefined);
const bytesHex = (v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : null);

export interface ArrivalFinalizedEvent {
  readonly claimId: string;
  readonly amount: bigint;
  readonly recipient: string;
}

/** `group` is given for a deposit receiver, whose events name neither vault nor recovery: they are fixed at construction. */
export function arrivalFinalized(e: ChainEvent, receiver: string, group?: { recipient: string }): ArrivalFinalizedEvent | null {
  const d = decode(e);
  if (e.contract !== receiver || d?.topics[0] !== "finalized") return null;
  const claimId = bytesHex(d.topics[1]);
  const amount = int(field(d, "amount"));
  const recipient = group ? (int(field(d, "shares")) === null ? null : group.recipient) : field(d, "recipient");
  return claimId !== null && amount !== null && typeof recipient === "string" ? { claimId, amount, recipient } : null;
}

export interface ArrivalRecoveredEvent {
  readonly claimId: string;
  readonly amount: bigint;
  readonly recovery: string;
}

export function arrivalRecovered(e: ChainEvent, receiver: string, group?: { recovery: string }): ArrivalRecoveredEvent | null {
  const d = decode(e);
  if (e.contract !== receiver || d?.topics[0] !== "recovered") return null;
  const claimId = bytesHex(d.topics[1]);
  const amount = int(field(d, "amount"));
  const recovery = group ? group.recovery : field(d, "recovery");
  return claimId !== null && amount !== null && typeof recovery === "string" ? { claimId, amount, recovery } : null;
}

export interface ArrivalForwardedEvent {
  readonly recipient: string;
  readonly amount: bigint;
  readonly token: string;
}

/** The forwarder's `mint_and_forward` event: exact recipient, token and amount for a direct account. */
export function arrivalForwarded(e: ChainEvent): ArrivalForwardedEvent | null {
  const d = decode(e);
  if (e.contract !== STELLAR.forwarder || d?.topics[0] !== "mint_and_forward") return null;
  const recipient = field(d, "forward_recipient");
  const amount = int(field(d, "amount"));
  const token = field(d, "token");
  return typeof recipient === "string" && amount !== null && typeof token === "string" ? { recipient, amount, token } : null;
}
