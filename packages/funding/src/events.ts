/** Strict decoding of confirmed contract events (chain-stellar `ChainEvent`, as RPC getEvents returns them). */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import type { DepositIntent } from "./intent.ts";
import type { Credit } from "./machine.ts";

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
const field = (d: Decoded, name: string): bigint | null => (d.value && typeof d.value === "object" ? int(d.value[name]) : null);
const bytesHex = (v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : null);

export function vaultDeposited(e: ChainEvent, vault: string) {
  const d = decode(e);
  if (e.contract !== vault || d?.topics[0] !== "deposited") return null;
  const member = d.topics[1], amount = field(d, "amount"), shares = field(d, "shares");
  return typeof member === "string" && amount !== null && shares !== null ? { member, amount, shares } : null;
}

export function receiverFinalized(e: ChainEvent, receiver: string) {
  const d = decode(e);
  if (e.contract !== receiver || d?.topics[0] !== "finalized") return null;
  const intentId = bytesHex(d.topics[1]), amount = field(d, "amount"), shares = field(d, "shares");
  return intentId !== null && amount !== null && shares !== null ? { intentId, amount, shares } : null;
}

export function receiverRecovered(e: ChainEvent, receiver: string) {
  const d = decode(e);
  if (e.contract !== receiver || d?.topics[0] !== "recovered") return null;
  const intentId = bytesHex(d.topics[1]), amount = field(d, "amount");
  return intentId !== null && amount !== null ? { intentId, amount } : null;
}

/** SAC transfer. With a muxed destination the value is a map with `to_muxed_id`, otherwise a bare amount. */
export function sacTransfer(e: ChainEvent, asset: string) {
  const d = decode(e);
  if (e.contract !== asset || d?.topics[0] !== "transfer") return null;
  const from = d.topics[1], to = d.topics[2];
  const amount = int(d.value) ?? field(d, "amount");
  if (typeof from !== "string" || typeof to !== "string" || amount === null) return null;
  const mux = d.value && typeof d.value === "object" ? d.value.to_muxed_id : undefined;
  return { from, to, amount, muxId: typeof mux === "bigint" ? mux : null };
}

/**
 * The only source of credit. For a receiver route the vault's Deposited event must sit in the same transaction as
 * this intent's receiver Finalized event with equal amounts. For NATIVE it must be in the recorded deposit transaction.
 * The vault is the witness: a receiver event alone, or any API answer, credits nothing.
 */
export function creditFromEvents(intent: DepositIntent, events: readonly ChainEvent[], depositTx?: string): Credit | null {
  for (const e of events) {
    const vault = vaultDeposited(e, intent.vault);
    if (!vault || vault.member !== intent.member) continue;
    const credit = { txHash: e.txHash, atoms: vault.amount, shares: vault.shares, ledger: e.ledger };
    if (intent.receiver === null) {
      if (e.txHash === depositTx && vault.amount === intent.amount) return credit;
      continue;
    }
    const proven = events.some((other) => {
      const f = other.txHash === e.txHash ? receiverFinalized(other, intent.receiver!) : null;
      return f !== null && f.intentId === intent.id && f.amount === vault.amount && f.shares === vault.shares;
    });
    if (proven) return credit;
  }
  return null;
}
