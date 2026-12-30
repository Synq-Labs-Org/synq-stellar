import { StrKey } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";

export type Hex = `0x${string}`;

/** Raw 32 bytes of a contract strkey, as CCTP's bytes32. */
export function contractBytes32(contract: string): Hex {
  if (!StrKey.isValidContract(contract)) throw new Refusal("CCTP_NOT_A_CONTRACT");
  return `0x${Buffer.from(StrKey.decodeContract(contract)).toString("hex")}`;
}

/**
 * The only recipients accepted are C addresses. Preflight proved that a muxed contract (W) recipient lets the burn
 * succeed and then makes the mint fail, which strands the funds.
 */
export function assertReceiver(recipient: string): void {
  if (StrKey.isValidContract(recipient)) return;
  throw new Refusal(StrKey.isValidMuxedContract(recipient) ? "CCTP_RECIPIENT_MUXED_CONTRACT" : "CCTP_RECIPIENT_NOT_CONTRACT");
}

/**
 * CctpForwarder hook: 24 zero bytes, uint32 version 0, uint32 length, the recipient strkey as ASCII, then integrator
 * data. Here the integrator data is the 32-byte intent id, so the attested message names the intent it pays for.
 */
export function forwarderHook(recipient: string, intentId?: string): Hex {
  assertReceiver(recipient);
  if (intentId !== undefined && !/^[0-9a-f]{64}$/.test(intentId)) throw new Refusal("CCTP_BAD_INTENT_ID");
  const ascii = Buffer.from(recipient, "ascii");
  const head = Buffer.alloc(32);
  head.writeUInt32BE(ascii.length, 28);
  return `0x${head.toString("hex")}${ascii.toString("hex")}${intentId ?? ""}`;
}

/** Strict reading of a forwarder hook. `trailer` is hex without 0x. */
export function decodeForwarderHook(hook: Hex): { recipient: string; trailer: string } {
  const bytes = Buffer.from(hook.slice(2), "hex");
  if (bytes.length < 32 || bytes.subarray(0, 28).some((b) => b !== 0)) throw new Refusal("CCTP_BAD_HOOK");
  const length = bytes.readUInt32BE(28);
  if (length === 0 || 32 + length > bytes.length) throw new Refusal("CCTP_BAD_HOOK");
  return { recipient: bytes.subarray(32, 32 + length).toString("latin1"), trailer: bytes.subarray(32 + length).toString("hex") };
}
