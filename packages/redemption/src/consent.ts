/** The member's signature for one unwind of their own request. It is stored, never created, by this package. */
import { xdr } from "@stellar/stellar-sdk";
import { credentialsOf, decodeAuth, stableJson, toWire, type Invocation } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Queryable } from "@sync-stellar/ledger";
import { addressVal, u64 } from "./chain.ts";

/** Exactly what the member is asked to sign. The vault computes the amount itself, so none appears here. */
export const unwindInvocation = (vault: string, member: string, id: bigint, pool: string): Invocation =>
  ({ contract: vault, fn: "unwind_for_exit", args: [addressVal(member), u64(id), addressVal(pool)] });

/** Refuses anything but the open request's own member authorizing exactly this unwind, with nothing nested. */
export async function addUnwindConsent(db: Queryable, input: { vault: string; requestId: bigint; pool: string; authEntry: string }): Promise<void> {
  const { rows } = await db.query<{ member: string }>(
    "SELECT member FROM redemption_requests WHERE vault = $1 AND request_id = $2 AND state = 'OPEN'", [input.vault, input.requestId.toString()]);
  if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(input.authEntry, "base64");
  const wanted = { address: rows[0].member, invocation: toWire(unwindInvocation(input.vault, rows[0].member, input.requestId, input.pool)) };
  if (!credentialsOf(entry) || stableJson(decodeAuth(entry, "")) !== stableJson(wanted)) throw new Refusal("AUTH_MISMATCH");
  await db.query("INSERT INTO redemption_consents (vault, request_id, pool, auth_entry) VALUES ($1,$2,$3,$4) ON CONFLICT (auth_entry) DO NOTHING",
    [input.vault, input.requestId.toString(), input.pool, input.authEntry]);
}
