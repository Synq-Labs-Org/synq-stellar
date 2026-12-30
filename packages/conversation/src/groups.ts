import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import { groupNotFound, requireGroupId, requireUser, transaction } from "./db.ts";
import { insertEvent } from "./events.ts";
import { lastMessage, type LastMessage } from "./preview.ts";

export interface Group {
  readonly id: string;
  /** 32 bytes, hex: the group_id the contracts are deployed with. */
  readonly chainGroupId: string;
  readonly name: string;
  readonly createdBy: string;
  /** What its maker intends it to hold, for its colour. Null for a group made without saying. */
  readonly holds: IntendedHolds | null;
}

export interface Member {
  readonly userId: string;
  readonly displayName: string;
  readonly role: "CREATOR" | "MEMBER";
  readonly smartAccount: string | null;
  /** Left out for somebody from before usernames. */
  readonly username?: string;
}

/** The founding contracts pin at most this many members. */
export const MAX_MEMBERS = 16;

const nameSchema = z.string().trim().min(1).max(80);
const holdsSchema = z.enum(["USDC_ONLY", "XLM_ONLY", "MIXED", "EURC_ONLY"]);
export type IntendedHolds = z.infer<typeof holdsSchema>;

interface GroupRow { id: string; chain_group_id: string; name: string; created_by: string; intended_holds: IntendedHolds | null }
const toGroup = (row: GroupRow): Group => ({ id: row.id, chainGroupId: row.chain_group_id, name: row.name, createdBy: row.created_by, holds: row.intended_holds });

export async function createGroup(pool: Pool, userId: string, input: { name: string; holds?: IntendedHolds | undefined }): Promise<Group> {
  requireUser(userId);
  const name = nameSchema.safeParse(input.name);
  if (!name.success) throw new Refusal("GROUP_NAME_INVALID");
  const holds = holdsSchema.optional().safeParse(input.holds);
  if (!holds.success) throw new Refusal("REQUEST_INVALID");
  return transaction(pool, async (client) => {
    const id = randomUUID();
    const inserted = await client.query<GroupRow>(
      `INSERT INTO groups (id, chain_group_id, name, created_by, intended_holds) SELECT $1, $2, $3, u.id, $5 FROM users u WHERE u.id = $4
       RETURNING id, chain_group_id, name, created_by, intended_holds`,
      [id, randomBytes(32).toString("hex"), name.data, userId, holds.data ?? null],
    );
    const row = inserted.rows[0];
    if (!row) throw new Refusal("UNAUTHENTICATED");
    await client.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'CREATOR', 'ACTIVE')", [id, userId]);
    await insertEvent(client, userId, id, { kind: "MEMBER_JOINED", payload: { userId, role: "CREATOR" } });
    return toGroup(row);
  });
}

/**
 * The maker's changed mind about what a group is to hold, while nothing has been set up. Only a group made with a choice
 * has one to change. It gives the group its colour and nothing else.
 */
export async function setGroupHolds(pool: Pool, userId: string, groupId: string, input: IntendedHolds): Promise<Group> {
  requireUser(userId); requireGroupId(groupId);
  const holds = holdsSchema.safeParse(input);
  if (!holds.success) throw new Refusal("REQUEST_INVALID");
  return transaction(pool, async (client) => {
    // The lock stands against the foreign key of a set-up being recorded, so one is either seen here or waits for this.
    const found = await client.query<GroupRow & { role: string }>(
      `SELECT g.id, g.chain_group_id, g.name, g.created_by, g.intended_holds, m.role FROM groups g
         JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE g.id = $1 FOR UPDATE OF g`,
      [groupId, userId],
    );
    const row = found.rows[0];
    if (!row) throw groupNotFound();
    if (row.role !== "CREATOR") throw new Refusal("SCHEDULE_REFUSED", { field: "maker_only" });
    const setUp = await client.query(
      `SELECT 1 FROM asset_groups WHERE group_id = $1 UNION ALL SELECT 1 FROM group_contracts WHERE group_id = $1
       UNION ALL SELECT 1 FROM groups WHERE id = $1 AND vault IS NOT NULL`, [groupId]);
    if (setUp.rowCount || !row.intended_holds) throw new Refusal("SCHEDULE_REFUSED", { field: "already_set_up" });
    await client.query("UPDATE groups SET intended_holds = $2 WHERE id = $1", [groupId, holds.data]);
    return toGroup({ ...row, intended_holds: holds.data });
  });
}

/** Once a set-up is recorded, its mode is what the group holds, for every member's colour. */
export async function matchGroupHolds(pool: Pool, groupId: string): Promise<void> {
  requireGroupId(groupId);
  await pool.query("UPDATE groups g SET intended_holds = a.mode FROM asset_groups a WHERE a.group_id = g.id AND g.id = $1 AND g.intended_holds IS NOT NULL", [groupId]);
}

export async function getGroup(pool: Pool, userId: string, groupId: string): Promise<Group> {
  requireUser(userId); requireGroupId(groupId);
  const result = await pool.query<GroupRow>(
    `SELECT g.id, g.chain_group_id, g.name, g.created_by, g.intended_holds FROM groups g
       JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE g.id = $1`,
    [groupId, userId],
  );
  if (!result.rows[0]) throw groupNotFound();
  return toGroup(result.rows[0]);
}

/** A group in the caller's list, with the newest thing a member wrote in it. */
export type ListedGroup = Group & { readonly lastMessage: LastMessage | null; readonly private?: true };

/** What the app calls a sender who is not on the member list. */
const FORMER_MEMBER = "Former or unknown member";

/**
 * One statement for the whole list. The caller's ACTIVE membership decides which groups there are, and so which messages
 * can be read, as in `readEvents`: a member reads the whole history. A sender who is no longer a member is not named,
 * as the member list does not name them.
 */
export async function listGroups(pool: Pool, userId: string): Promise<ListedGroup[]> {
  requireUser(userId);
  const result = await pool.query<GroupRow & { text: string | null; sender_name: string | null; sent_at: Date | null; private: boolean }>(
    `SELECT g.id, g.chain_group_id, g.name, g.created_by, g.intended_holds, m.member_address IS NOT NULL AS private, e.text, u.display_name AS sender_name, e.occurred_at AS sent_at FROM groups g
       JOIN memberships m ON m.group_id = g.id AND m.user_id = $1 AND m.status = 'ACTIVE'
       LEFT JOIN LATERAL (SELECT actor, payload->>'text' AS text, occurred_at FROM chat_events
          WHERE group_id = g.id AND kind = 'MESSAGE' AND actor <> 'system' ORDER BY seq DESC LIMIT 1) e ON true
       LEFT JOIN memberships s ON s.group_id = g.id AND s.user_id::text = e.actor AND s.status = 'ACTIVE'
       LEFT JOIN users u ON u.id = s.user_id
      ORDER BY g.created_at, g.id`,
    [userId],
  );
  return result.rows.map((row) => ({ ...toGroup(row), lastMessage: lastMessage(row.text, row.sender_name, row.sent_at, FORMER_MEMBER), ...(row.private ? { private: true as const } : {}) }));
}

export async function listMembers(pool: Pool, userId: string, groupId: string): Promise<Member[]> {
  requireUser(userId); requireGroupId(groupId);
  // The address this group knows each member by. Only its members read this.
  const result = await pool.query<{ user_id: string; display_name: string; role: "CREATOR" | "MEMBER"; smart_account: string | null; username: string | null; private: boolean }>(
    `SELECT m.user_id, u.display_name, u.username, m.role, COALESCE(m.member_address, u.smart_account) AS smart_account, m.member_address IS NOT NULL AS private FROM memberships me
       JOIN memberships m ON m.group_id = me.group_id AND m.status = 'ACTIVE'
       JOIN users u ON u.id = m.user_id
      WHERE me.group_id = $1 AND me.user_id = $2 AND me.status = 'ACTIVE' ORDER BY m.joined_at, m.user_id`,
    [groupId, userId],
  );
  if (result.rows.length === 0) throw groupNotFound();
  return result.rows.map((row) => ({ userId: row.user_id, displayName: row.display_name, role: row.role, smartAccount: row.smart_account, ...(row.username === null ? {} : { username: row.username }), ...(row.private ? { private: true } : {}) }));
}

/** Adds an ACTIVE member inside the caller's transaction. Chat membership only. */
export async function joinGroup(client: PoolClient, userId: string, groupId: string): Promise<void> {
  // Serializes joins per group so the member limit holds under concurrency.
  await client.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [groupId]);
  const joined = await client.query(
    `INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'MEMBER', 'ACTIVE')
     ON CONFLICT (group_id, user_id) DO UPDATE SET status = 'ACTIVE', joined_at = now() WHERE memberships.status = 'LEFT'`,
    [groupId, userId],
  );
  // Throwing rolls back, so what let them in stays unused.
  if (joined.rowCount !== 1) throw new Refusal("ALREADY_MEMBER");
  const count = await client.query<{ n: string }>("SELECT count(*) AS n FROM memberships WHERE group_id = $1 AND status = 'ACTIVE'", [groupId]);
  if (Number(count.rows[0]!.n) > MAX_MEMBERS) throw new Refusal("GROUP_FULL");
  await insertEvent(client, userId, groupId, { kind: "MEMBER_JOINED", payload: { userId, role: "MEMBER" } });
}
