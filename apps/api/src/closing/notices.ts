/** Mail about closing, one to each confirmed address, sealed as the profile keeps it. No code, no amount, no name. */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { CloseNotice } from "../sign-in/email/templates.ts";

export async function queueCloseNotice(db: PoolClient, template: CloseNotice, sealed: readonly string[]): Promise<void> {
  for (const address of sealed) {
    await db.query("INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1,$2,$3,'PENDING', clock_timestamp() + interval '1 day')",
      [randomUUID(), template, address]);
  }
}
