import { createHash } from "node:crypto";
import pg from "pg";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";

export function createPool(connectionString: string, max = 10): Pool {
  const pool = new pg.Pool({ connectionString, max });
  // pg discards a broken idle client itself; without a listener the event would end the process.
  pool.on("error", () => {});
  return pool;
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    client.release(broken);
  }
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** One refusal for "no such group", "not a member" and a malformed ID, so existence is never revealed. */
export const groupNotFound = (): Refusal => new Refusal("GROUP_NOT_FOUND");

const UUID = z.uuid();

export function requireUser(userId: string): string {
  if (!UUID.safeParse(userId).success) throw new Refusal("UNAUTHENTICATED");
  return userId;
}

export function requireGroupId(groupId: string): string {
  if (!UUID.safeParse(groupId).success) throw groupNotFound();
  return groupId;
}
