/** Immutable deposit intent with a deterministic id. Amounts are Stellar atoms (7 decimals). */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { checkI128, Refusal, stellarToCctp } from "@sync-stellar/domain";
import { ARC } from "@sync-stellar/plugin-cctp";

export type Route = "NATIVE" | "REFERENCED" | "CCTP";

export interface IntentFields {
  readonly route: Route;
  readonly networkId: string;
  readonly groupId: string;
  readonly userId: string;
  /** The member's smart account (C). Set from the authenticated session, never from a transfer. */
  readonly member: string;
  readonly vault: string;
  /** Per-intent receiver contract; null only for NATIVE. */
  readonly receiver: string | null;
  readonly asset: string;
  readonly amount: bigint;
  readonly mandateHash: string;
  readonly minShares: bigint;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Where the receiver returns funds that can no longer be credited. */
  readonly recovery: string;
  /** CCTP fee cap; 0 on other routes and for the standard transfer. */
  readonly maxFee: bigint;
  /** Caller's idempotency key: the same fields and key give the same intent. */
  readonly clientKey: string;
}

export interface DepositIntent extends IntentFields {
  readonly id: string;
  /** Muxed id for REFERENCED transfers: attribution only, never a balance. */
  readonly muxId: bigint | null;
}

const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function intentId(f: IntentFields): string {
  // A fixed field order; JSON.stringify of an array is canonical.
  const canonical = JSON.stringify(["sync-stellar/deposit-intent/1", f.route, f.networkId, f.groupId, f.userId, f.member, f.vault, f.receiver,
    f.asset, f.amount.toString(), f.mandateHash, f.minShares.toString(), f.expiresAt, f.recovery, f.maxFee.toString(), f.clientKey]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function createIntent(f: IntentFields): DepositIntent {
  const refuse = (field: string) => new Refusal("INTENT_INVALID", { field });
  if (!["NATIVE", "REFERENCED", "CCTP"].includes(f.route)) throw refuse("route");
  if (!HASH.test(f.networkId)) throw refuse("networkId");
  if (!HASH.test(f.mandateHash)) throw refuse("mandateHash");
  if (!UUID.test(f.groupId)) throw refuse("groupId");
  if (!UUID.test(f.userId)) throw refuse("userId");
  if (!StrKey.isValidContract(f.member)) throw refuse("member");
  if (!StrKey.isValidContract(f.vault)) throw refuse("vault");
  if (!StrKey.isValidContract(f.asset)) throw refuse("asset");
  if (f.route === "NATIVE" ? f.receiver !== null : f.receiver === null || !StrKey.isValidContract(f.receiver) || f.receiver === f.vault) throw refuse("receiver");
  if (!StrKey.isValidContract(f.recovery) && !StrKey.isValidEd25519PublicKey(f.recovery)) throw refuse("recovery");
  if (f.recovery === f.receiver || f.recovery === f.vault) throw refuse("recovery");
  if (checkI128(f.amount) === 0n) throw refuse("amount");
  checkI128(f.minShares);
  if (!Number.isSafeInteger(f.expiresAt) || f.expiresAt <= 0) throw refuse("expiresAt");
  if (checkI128(f.maxFee) !== 0n && (f.route !== "CCTP" || f.maxFee >= f.amount)) throw refuse("maxFee");
  if (f.route === "CCTP") { stellarToCctp(f.amount); stellarToCctp(f.maxFee); }
  if (f.clientKey.length < 1 || f.clientKey.length > 100) throw refuse("clientKey");
  const id = intentId(f);
  return Object.freeze({ ...f, id, muxId: f.route === "REFERENCED" ? BigInt(`0x${id.slice(0, 16)}`) : null });
}

export const sourceDomainOf = (intent: DepositIntent): number | null => (intent.route === "CCTP" ? ARC.domain : null);

/** jsonb form: bigint as a decimal string. */
export const intentToJson = (i: DepositIntent) => ({ ...i, amount: i.amount.toString(), minShares: i.minShares.toString(), maxFee: i.maxFee.toString(), muxId: i.muxId?.toString() ?? null });

export function intentFromJson(json: ReturnType<typeof intentToJson>): DepositIntent {
  const { id, ...f } = json;
  const intent = createIntent({ ...f, amount: BigInt(f.amount), minShares: BigInt(f.minShares), maxFee: BigInt(f.maxFee) });
  if (intent.id !== id) throw new Refusal("INTENT_TAMPERED", { id });
  return intent;
}
