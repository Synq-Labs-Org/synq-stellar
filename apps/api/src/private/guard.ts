/** A sign-in by emailed code shows a mailbox and no more. It may look, and may move nothing. */
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import type { Caller } from "./port.ts";

export async function requireStrongSession(pool: Pool, caller: Caller): Promise<void> {
  const { rows } = await pool.query<{ method: string | null }>("SELECT method FROM sessions WHERE token_hash = $1 AND user_id = $2", [caller.sessionHash, caller.userId]);
  if (!rows[0] || rows[0].method === "EMAIL") throw new Refusal("CONFIRMATION_REQUIRED");
}
