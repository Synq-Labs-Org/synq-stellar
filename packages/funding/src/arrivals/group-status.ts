/**
 * Whether a group can still take an arrival, or already has. Asked of the vault itself: `intent_live` is true only when
 * a deposit of any amount from the least to the most would be accepted now. Anything else sends the money back to the
 * member's own account, which the receiver contract lets anyone do once the intent can no longer use it.
 */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ledgerEntries, type Pool } from "@sync-stellar/ledger";
import type { ArrivalClaimStatus } from "./ports.ts";
import type { ArrivalRow } from "./store.ts";

export function createGroupStatus({ pool, client }: { pool: Pool; client: ChainClient }) {
  return async function groupStatus(arrival: ArrivalRow): Promise<ArrivalClaimStatus> {
    const { rows } = await pool.query<{ vault: string; status: string | null }>(
      `SELECT d.vault, m.status FROM bridge_group_deposits d
         LEFT JOIN memberships m ON m.group_id = d.group_id AND m.user_id = d.user_id WHERE d.arrival_id = $1`, [arrival.intent.id]);
    const held = rows[0];
    const d = arrival.intent.destination;
    if (!held || d.type !== "RECEIVER") throw new Refusal("INTENT_NOT_FOUND", { id: arrival.intent.id });
    // The receiver has paid once: that was this group taking it.
    const paid = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(d.address).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Finalized")]),
      durability: xdr.ContractDataDurability.persistent,
    }));
    if ((await ledgerEntries(client, paid)).entries.length > 0) return { claimable: true };
    // Someone who has left the group in the meantime gets the money themselves, unless it has already gone in.
    if (held.status !== "ACTIVE") return { claimable: false, reason: "GROUP_LEFT" };
    const live = (await readContract(client, held.vault, "intent_live", [nativeToScVal(Buffer.from(arrival.intent.claimId, "hex"))])).value;
    return live === true ? { claimable: true, expiresAt: d.expiresAt } : { claimable: false, reason: "GROUP_CANNOT_TAKE" };
  };
}
