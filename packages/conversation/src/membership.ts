/**
 * Leaving a group chat, and being removed from it. Both end chat membership only: no money moves, and nobody is taken out
 * of a group's signed rules. What a person holds is decided by the caller, which can read the ledger; this decides nothing
 * about money and changes nothing unless the caller's answer says there is nothing left.
 */
import type { Pool, PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import { groupNotFound, requireGroupId, requireUser, transaction } from "./db.ts";
import { insertNotice } from "./events.ts";
import { announcing, type Emit } from "./member-events.ts";
import { notFound, requireId } from "./people.ts";

/** Why a person cannot yet leave: something of theirs is still in the group, or on its way. */
export type StillOpen = "SHARES" | "WITHDRAWAL" | "DEPOSIT" | "PAYMENT" | "SIGNATURE";
/** Why a member cannot be removed. */
export type RemovalRefused = "ONLY_MAKER" | "NOT_IN_RULES" | "NAMED_IN_RULES" | "HOLDS_SOMETHING";

/**
 * IN_FORCE: the signed rules name them, and the others can agree new ones. FIRST: the group is set up but no rules are in
 * force yet, and the contracts take first rules from exactly the people it was set up with, so it cannot start them
 * without this person.
 */
export type NamedIn = "IN_FORCE" | "FIRST";

export interface Standing {
  readonly open: StillOpen[];
  readonly namedInRules: NamedIn | null;
}

export interface Removal extends Standing {
  /** The group has a vault, so chat roles no longer decide who may remove. */
  readonly vault: boolean;
  /** The one asking is named in the rules in force. */
  readonly actorInRules: boolean;
}

export interface Left { readonly left: boolean; readonly open: StillOpen[]; readonly rulesNameYou: NamedIn | null }
/** What leaving would meet, asked without leaving. */
export type LeaveCheck = Omit<Left, "left">;
export interface Removed { readonly removed: boolean; readonly why: RemovalRefused[] }

interface MemberRow { user_id: string; role: "CREATOR" | "MEMBER"; display_name: string }

/** The group's one lock for who is in it. Anything that starts money towards the group shares it (see migration 0035). */
const lockMembers = (client: PoolClient, groupId: string) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended('members:' || $1, 0))", [groupId]);

async function activeMembers(client: PoolClient, groupId: string): Promise<MemberRow[]> {
  const { rows } = await client.query<MemberRow>(
    `SELECT m.user_id, m.role, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.group_id = $1 AND m.status = 'ACTIVE' ORDER BY m.joined_at, m.user_id`, [groupId]);
  return rows;
}

/** Ends one membership and everything in the chat that hung on it. The caller holds the group's membership lock. */
async function end(client: PoolClient, emit: Emit, groupId: string, gone: MemberRow, others: MemberRow[]): Promise<void> {
  // The maker is the only one who can invite, so the longest-standing member takes the role over.
  if (gone.role === "CREATOR" && others[0]) {
    await client.query("UPDATE memberships SET role = 'CREATOR' WHERE group_id = $1 AND user_id = $2", [groupId, others[0].user_id]);
  }
  await client.query("UPDATE memberships SET status = 'LEFT', role = 'MEMBER' WHERE group_id = $1 AND user_id = $2", [groupId, gone.user_id]);
  const invitations = await client.query<{ inviter: string; invitee: string }>(
    `UPDATE group_invitations SET state = 'WITHDRAWN' WHERE group_id = $1 AND state = 'PENDING' AND $2 IN (inviter, invitee)
     RETURNING inviter, invitee`, [groupId, gone.user_id]);
  emit.changed(gone.user_id, ...others.map((m) => m.user_id), ...invitations.rows.flatMap((i) => [i.inviter, i.invitee]));
}

/**
 * The group's row is taken only now, after the slow reads: messages keep flowing while the ledger is asked, and whatever
 * is sent once it is held sees the membership gone.
 */
const holdGroup = (client: PoolClient, groupId: string) => client.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [groupId]);

/**
 * Somebody who is not in the group, including somebody who has already left, is told what a stranger is told. `standing`
 * runs inside the transaction, under the lock: whatever it refuses to read, nothing changes.
 */
export async function leaveGroup(pool: Pool, userId: string, groupId: string,
  standing: (client: PoolClient) => Promise<Standing>): Promise<Left> {
  requireUser(userId); requireGroupId(groupId);
  return announcing(pool, async (client, emit) => {
    await lockMembers(client, groupId);
    if (!(await activeMembers(client, groupId)).some((m) => m.user_id === userId)) throw groupNotFound();
    const found = await standing(client);
    if (found.open.length) return { left: false, open: found.open, rulesNameYou: found.namedInRules };
    await holdGroup(client, groupId);
    const members = await activeMembers(client, groupId);
    const me = members.find((m) => m.user_id === userId)!;
    const others = members.filter((m) => m.user_id !== userId);
    await end(client, emit, groupId, me, others);
    const named = found.namedInRules === "IN_FORCE" ? ` The group's rules still name ${me.display_name}, so the others need new rules.`
      : found.namedInRules === "FIRST" ? ` This group can no longer start its rules without ${me.display_name}, so the others can make a new group.`
      : "";
    await insertNotice(client, groupId, { text: `${me.display_name} left.${named}`, notice: "LEFT", userId });
    return { left: true, open: [], rulesNameYou: found.namedInRules };
  });
}

/** What a member would be told on leaving, so that a page can say it first. Nothing is locked or changed. */
export async function checkLeave(pool: Pool, userId: string, groupId: string,
  standing: (client: PoolClient) => Promise<Standing>): Promise<LeaveCheck> {
  requireUser(userId); requireGroupId(groupId);
  return transaction(pool, async (client) => {
    if (!(await activeMembers(client, groupId)).some((m) => m.user_id === userId)) throw groupNotFound();
    const found = await standing(client);
    return { open: found.open, rulesNameYou: found.namedInRules };
  });
}

/**
 * Before a group has a vault, its maker decides who is in the chat. After that, only somebody the rules in force no
 * longer name, who holds nothing, can be removed, by anybody those rules do name. It is never a way around a person's
 * signature or money.
 */
export async function removeMember(pool: Pool, userId: string, groupId: string, targetId: string,
  standing: (client: PoolClient) => Promise<Removal>): Promise<Removed> {
  requireUser(userId); requireGroupId(groupId);
  const target = requireId(targetId);
  // Leaving is its own request, with its own checks and its own line.
  if (target === userId) throw new Refusal("REQUEST_INVALID");
  return announcing(pool, async (client, emit) => {
    await lockMembers(client, groupId);
    const before = await activeMembers(client, groupId);
    const actor = before.find((m) => m.user_id === userId);
    if (!actor) throw groupNotFound();
    if (!before.some((m) => m.user_id === target)) throw notFound();
    const found = await standing(client);
    const why: RemovalRefused[] = [];
    if (!found.vault && actor.role !== "CREATOR") why.push("ONLY_MAKER");
    if (found.vault && !found.actorInRules) why.push("NOT_IN_RULES");
    if (found.vault && found.namedInRules) why.push("NAMED_IN_RULES");
    if (found.open.length) why.push("HOLDS_SOMETHING");
    if (why.length) return { removed: false, why };
    await holdGroup(client, groupId);
    const members = await activeMembers(client, groupId);
    const gone = members.find((m) => m.user_id === target)!;
    const others = members.filter((m) => m.user_id !== target);
    await end(client, emit, groupId, gone, others);
    await insertNotice(client, groupId, { text: `${actor.display_name} removed ${gone.display_name}.`, notice: "REMOVED", userId: target, byUserId: userId });
    return { removed: true, why: [] };
  });
}
