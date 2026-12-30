/** The closing itself. One transaction: all of it happens, or none of it. Nothing is sent on the ledger. */
import type { PoolClient } from "pg";
import { ended, forgetPerson, removedMessages } from "@sync-stellar/assistant/postgres";
import { closeInChat, type Emit } from "@sync-stellar/conversation";
import { endSignIn, sealedEmails, type EmailKeys } from "@sync-stellar/identity";
import { queueCloseNotice } from "./notices.ts";

/**
 * What Sync kept about them goes, by the assistant's own erasing, so that anything it comes to keep is cleared here too.
 * The time and cost of a question stay; its words do not. Call it after their memberships have ended.
 */
async function forgetAssistant(db: PoolClient, userId: string, erasedMessages: boolean): Promise<void> {
  await db.query("DELETE FROM ai_drafts WHERE owner = $1", [userId]);
  await forgetPerson(db, userId);
  // As after leaving: every group of theirs is one they have left.
  await ended(db, null, userId);
  await db.query("DELETE FROM ai_consents WHERE user_id = $1", [userId]);
  await db.query(
    `WITH gone AS (DELETE FROM preferences WHERE user_id = $1 RETURNING user_id)
     INSERT INTO ai_erasures (table_name, row_id, cause) SELECT 'preferences', user_id, 'PERSON' FROM gone`, [userId]);
  await db.query("DELETE FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1", [userId]);
  // Answers and wishes made for others from words that are now erased.
  if (erasedMessages) await removedMessages(db, null);
}

/** Call with the member's row held, inside `announcing`. */
export async function closeAccount(db: PoolClient, emit: Emit, userId: string, options: { eraseMessages: boolean; keys: EmailKeys | null }): Promise<void> {
  const emails = await sealedEmails(db, userId);
  await endSignIn(db, userId, options.keys);
  await closeInChat(db, emit, userId, { eraseMessages: options.eraseMessages });
  await forgetAssistant(db, userId, options.eraseMessages);
  // Leaving each group has cleared their rehearsal results; this leaves none behind.
  await db.query("SELECT exit_check_forget($1, NULL)", [userId]);
  // Nothing new is sealed to them. What they hold in the pool is theirs, by their recovery code, not by this account.
  await db.query("DELETE FROM private_receiving_keys WHERE user_id = $1", [userId]);
  await db.query("DELETE FROM private_retired_keys WHERE user_id = $1", [userId]);
  await db.query("DELETE FROM private_pay_ins WHERE user_id = $1", [userId]);
  // No pay link goes on asking for money on their behalf.
  await db.query(
    "UPDATE bill_links SET revoked_at = now() WHERE revoked_at IS NULL AND part_id IN (SELECT p.id FROM bill_parts p JOIN bill_splits s ON s.id = p.split_id WHERE s.creator = $1)",
    [userId]);
  // Money records stay. The business is theirs no longer, and nothing new is received in their name.
  await db.query(
    "UPDATE businesses SET receiving_kind = NULL, receiving_address = NULL, receiving_binding = NULL, receiving_by = NULL WHERE receiving_by = $1", [userId]);
  // Prepared calls of a private member. None is still in flight, or the closing would have been refused.
  await db.query("DELETE FROM private_operations WHERE user_id = $1", [userId]);
  await db.query("DELETE FROM business_roles WHERE user_id = $1", [userId]);
  // The last mail to an address that is no longer kept: queued after everything else waiting for it was dropped.
  await queueCloseNotice(db, "CLOSE_DONE", emails);
}
