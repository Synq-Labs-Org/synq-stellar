/** Group invitations between contacts, personal invite links, and the one view of all of a member's people. */
import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import { groupNotFound, requireGroupId, requireUser, sha256Hex, transaction } from "./db.ts";
import { joinGroup } from "./groups.ts";
import { announcing, memberCursor, type Emit } from "./member-events.ts";
import { areContacts, card, cards, lock, lockPair, notFound, requestWithin, requireId, type Person } from "./people.ts";
import { lastMessage } from "./preview.ts";

export const LINK_DAYS = 7;
export const LINK_PEOPLE = 20;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Whoever may invite today: the group's creator. */
async function requireInviter(db: Pick<Pool, "query">, userId: string, groupId: string): Promise<void> {
  const found = await db.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE' AND role = 'CREATOR'", [groupId, userId]);
  if (!found.rowCount) throw groupNotFound();
}

export async function inviteToGroup(pool: Pool, userId: string, groupId: string, personId: string): Promise<{ invitationId: string }> {
  requireUser(userId); requireGroupId(groupId);
  const invitee = requireId(personId);
  return announcing(pool, async (client, emit) => {
    await lockPair(client, userId, invitee);
    await requireInviter(client, userId, groupId);
    if (!(await areContacts(client, userId, invitee))) throw notFound();
    const member = await client.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, invitee]);
    if (member.rowCount) throw new Refusal("ALREADY_MEMBER");
    // One that ran out reads as withdrawn, and makes room for a new one.
    await client.query("UPDATE group_invitations SET state = 'WITHDRAWN' WHERE group_id = $1 AND invitee = $2 AND state = 'PENDING' AND expires_at <= now()",
      [groupId, invitee]);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO group_invitations (id, group_id, inviter, invitee, state) VALUES ($1, $2, $3, $4, 'PENDING')
       ON CONFLICT (group_id, invitee) WHERE state = 'PENDING' DO NOTHING RETURNING id`, [randomUUID(), groupId, userId, invitee]);
    if (inserted.rows[0]) emit.changed(userId, invitee);
    const id = inserted.rows[0]?.id ?? (await client.query<{ id: string }>(
      "SELECT id FROM group_invitations WHERE group_id = $1 AND invitee = $2 AND state = 'PENDING'", [groupId, invitee])).rows[0]!.id;
    return { invitationId: id };
  });
}

/** Locks the pair of one invitation and gives the row as it is then. `where` names whose it must be. */
async function lockInvitation(client: PoolClient, id: string, where: "invitee" | "group_id", value: string) {
  const found = await client.query<{ inviter: string; invitee: string }>(`SELECT inviter, invitee FROM group_invitations WHERE id = $1 AND ${where} = $2`, [id, value]);
  if (!found.rows[0]) throw notFound();
  await lockPair(client, found.rows[0].inviter, found.rows[0].invitee);
  const { rows } = await client.query<{ state: string; group_id: string; inviter: string; invitee: string }>(
    `SELECT CASE WHEN state = 'PENDING' AND expires_at <= now() THEN 'WITHDRAWN' ELSE state END AS state, group_id, inviter, invitee
       FROM group_invitations WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0]!;
}

export async function withdrawInvitation(pool: Pool, userId: string, groupId: string, invitationId: string): Promise<void> {
  requireUser(userId); requireGroupId(groupId);
  const id = requireId(invitationId);
  await announcing(pool, async (client, emit) => {
    await requireInviter(client, userId, groupId);
    const invitation = await lockInvitation(client, id, "group_id", groupId);
    if (invitation.state !== "PENDING") throw notFound();
    await client.query("UPDATE group_invitations SET state = 'WITHDRAWN' WHERE id = $1", [id]);
    emit.changed(userId, invitation.invitee);
  });
}

export async function acceptGroupInvitation(pool: Pool, userId: string, invitationId: string): Promise<{ groupId: string }> {
  requireUser(userId);
  const id = requireId(invitationId);
  return announcing(pool, async (client, emit) => {
    const invitation = await lockInvitation(client, id, "invitee", userId);
    if (invitation.state === "ACCEPTED") {
      // A second accept, while the membership it gave still stands.
      const member = await client.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [invitation.group_id, userId]);
      if (member.rowCount) return { groupId: invitation.group_id };
    }
    if (invitation.state !== "PENDING" || !(await areContacts(client, userId, invitation.inviter))) throw notFound();
    const inviter = await client.query(
      "SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE' AND role = 'CREATOR'", [invitation.group_id, invitation.inviter]);
    if (!inviter.rowCount) throw notFound();
    await joinGroup(client, userId, invitation.group_id);
    await client.query("UPDATE group_invitations SET state = 'ACCEPTED' WHERE id = $1", [id]);
    emit.changed(userId, invitation.inviter);
    return { groupId: invitation.group_id };
  });
}

export async function declineGroupInvitation(pool: Pool, userId: string, invitationId: string): Promise<void> {
  requireUser(userId);
  const id = requireId(invitationId);
  await announcing(pool, async (client, emit) => {
    const invitation = await lockInvitation(client, id, "invitee", userId);
    if (invitation.state !== "PENDING") throw notFound();
    await client.query("UPDATE group_invitations SET state = 'DECLINED' WHERE id = $1", [id]);
    emit.changed(userId, invitation.inviter);
  });
}

export interface InviteLink { readonly expiresAt: string; readonly used: number; readonly maxUses: number }

export async function getInviteLink(pool: Pool, userId: string): Promise<{ link: InviteLink | null }> {
  const { rows } = await pool.query<{ expires_at: Date; used: number }>(
    `SELECT l.expires_at, (SELECT count(*)::int FROM invite_link_uses u WHERE u.link_id = l.id) AS used
       FROM invite_links l WHERE l.owner = $1 AND l.revoked_at IS NULL AND l.expires_at > now()`, [requireUser(userId)]);
  const row = rows[0];
  return { link: row ? { expiresAt: row.expires_at.toISOString(), used: row.used, maxUses: LINK_PEOPLE } : null };
}

const revoke = (db: Pick<Pool, "query">, userId: string) =>
  db.query("UPDATE invite_links SET revoked_at = now() WHERE owner = $1 AND revoked_at IS NULL", [userId]);

/** One live link per person: a new one ends the old. The token is returned once; only its hash is stored. */
export async function createInviteLink(pool: Pool, userId: string): Promise<InviteLink & { token: string }> {
  requireUser(userId);
  const token = randomBytes(32).toString("base64url");
  return transaction(pool, async (client) => {
    await lock(client, `link:${userId}`);
    await revoke(client, userId);
    const { rows } = await client.query<{ expires_at: Date }>(
      "INSERT INTO invite_links (id, owner, token_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING expires_at",
      [randomUUID(), userId, sha256Hex(token), LINK_DAYS]);
    return { token, expiresAt: rows[0]!.expires_at.toISOString(), used: 0, maxUses: LINK_PEOPLE };
  });
}

/** Under the lock a new link is made under, so that one being made at this moment is ended too. */
export async function revokeInviteLink(pool: Pool, userId: string): Promise<void> {
  requireUser(userId);
  await transaction(pool, async (client) => {
    await lock(client, `link:${userId}`);
    await revoke(client, userId);
  });
}

/**
 * The live link with this hash, as `viewer` may use it. Unknown, expired, revoked, used up and an owner who blocked
 * the viewer are one answer.
 */
async function liveLink(db: Pick<Pool, "query">, viewer: string | null, hash: string, forUpdate = false): Promise<{ id: string; owner: string }> {
  const { rows } = await db.query<{ id: string; owner: string }>(
    `SELECT id, owner FROM invite_links WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()${forUpdate ? " FOR UPDATE" : ""}`, [hash]);
  const link = rows[0];
  if (!link) throw notFound();
  if (viewer === link.owner) return link;
  const state = await db.query<{ used: number; mine: boolean; blocked: boolean }>(
    `SELECT count(*)::int AS used, coalesce(bool_or(user_id = $2::uuid), false) AS mine,
            EXISTS (SELECT 1 FROM blocks WHERE blocker = $3 AND blocked = $2::uuid) AS blocked
       FROM invite_link_uses WHERE link_id = $1`, [link.id, viewer, link.owner]);
  const { used, mine, blocked } = state.rows[0]!;
  if (blocked || (!mine && used >= LINK_PEOPLE)) throw notFound();
  return link;
}

const hashOf = (token: string): string => {
  if (!TOKEN.test(token)) throw notFound();
  return sha256Hex(token);
};

/** Who sent the link. Without a session: a name and username only. */
export async function openInviteLink(pool: Pool, viewer: string | null, token: string): Promise<Person> {
  const { owner } = await liveLink(pool, viewer, hashOf(token));
  if (viewer !== null) return card(pool, viewer, owner);
  const { rows } = await pool.query<{ username: string | null; display_name: string }>("SELECT username, display_name FROM users WHERE id = $1", [owner]);
  return { userId: owner, username: rows[0]!.username, displayName: rows[0]!.display_name, photo: null, relation: "NONE", requestId: null, chatId: null };
}

/** A contact request from `userId` to the link's owner, inside the transaction that counts the use. */
async function requestByHash(client: PoolClient, emit: Emit, userId: string, hash: string): Promise<string> {
  // The link's row is locked, so that the number of people holds under parallel requests.
  const link = await liveLink(client, userId, hash, true);
  if (link.owner === userId) throw new Refusal("REQUEST_INVALID");
  await client.query("INSERT INTO invite_link_uses (link_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [link.id, userId]);
  await requestWithin(client, emit, userId, link.owner);
  return link.owner;
}

export async function requestByInviteLink(pool: Pool, userId: string, token: string): Promise<Person> {
  requireUser(userId);
  const hash = hashOf(token);
  const owner = await announcing(pool, (client, emit) => requestByHash(client, emit, userId, hash));
  return card(pool, userId, owner);
}

/** After a sign-up from a link. */
export async function requestByInviteHash(pool: Pool, userId: string, hash: string): Promise<void> {
  z.string().regex(/^[0-9a-f]{64}$/).parse(hash);
  await announcing(pool, (client, emit) => requestByHash(client, emit, requireUser(userId), hash));
}

/** Everything about the caller's people. The cursor is read first, so that nothing after it is missed. */
export async function listPeople(pool: Pool, userId: string) {
  requireUser(userId);
  const cursor = await memberCursor(pool, userId);
  const q = async <T extends object>(sql: string): Promise<T[]> => (await pool.query<T>(sql, [userId])).rows;
  const [contacts, requests, invitations, blocked, chats, shared] = await Promise.all([
    q<{ id: string; since: Date }>(`SELECT u.id, c.since FROM contacts c JOIN users u ON u.id = CASE WHEN c.a = $1 THEN c.b ELSE c.a END
      WHERE $1 IN (c.a, c.b) ORDER BY lower(u.display_name), u.id`),
    q<{ id: string; sender: string; recipient: string; state: string; created_at: Date }>(
      `SELECT id, sender, recipient, state, created_at FROM contact_requests
        WHERE (recipient = $1 AND state = 'PENDING') OR (sender = $1 AND state IN ('PENDING','HIDDEN')) ORDER BY created_at DESC, id`),
    q<{ id: string; group_id: string; name: string; inviter: string; invitee: string; created_at: Date; expires_at: Date; euro: boolean }>(
      `SELECT i.id, i.group_id, g.name, i.inviter, i.invitee, i.created_at, i.expires_at,
          g.intended_holds IS NOT DISTINCT FROM 'EURC_ONLY' AS euro
        FROM group_invitations i JOIN groups g ON g.id = i.group_id
        WHERE i.state = 'PENDING' AND i.expires_at > now() AND $1 IN (i.inviter, i.invitee) ORDER BY i.created_at DESC, i.id`),
    q<{ id: string }>("SELECT blocked AS id FROM blocks WHERE blocker = $1 ORDER BY created_at DESC, blocked"),
    // The caller's own chats, which they can read whether open or closed, as in `readDirectMessages`.
    q<{ id: string; other: string; unread: number; last_seq: string; last_at: Date | null; last_text: string | null; last_sender: string | null }>(
      `SELECT d.id, CASE WHEN d.a = $1 THEN d.b ELSE d.a END AS other, d.next_seq - 1 AS last_seq,
          (SELECT count(*)::int FROM direct_messages m WHERE m.chat_id = d.id AND m.sender <> $1
             AND m.seq > CASE WHEN d.a = $1 THEN d.read_a ELSE d.read_b END) AS unread,
          l.sent_at AS last_at, l.body AS last_text, u.display_name AS last_sender
         FROM direct_chats d
         LEFT JOIN LATERAL (SELECT sender, body, sent_at FROM direct_messages m WHERE m.chat_id = d.id ORDER BY seq DESC LIMIT 1) l ON true
         LEFT JOIN users u ON u.id = l.sender
        WHERE $1 IN (d.a, d.b) ORDER BY l.sent_at DESC NULLS LAST, d.created_at DESC`),
    // Both memberships must be active now, and one of them is the caller's own: no other group can appear.
    q<{ other: string; group_id: string; name: string }>(
      `SELECT theirs.user_id AS other, g.id AS group_id, g.name FROM memberships mine
         JOIN memberships theirs ON theirs.group_id = mine.group_id AND theirs.user_id <> $1 AND theirs.status = 'ACTIVE'
         JOIN contacts c ON c.a = least($1::uuid, theirs.user_id) AND c.b = greatest($1::uuid, theirs.user_id)
         JOIN groups g ON g.id = mine.group_id
        WHERE mine.user_id = $1 AND mine.status = 'ACTIVE' ORDER BY lower(g.name), g.id`),
  ]);
  const together = new Map<string, { id: string; name: string }[]>();
  for (const row of shared) together.set(row.other, [...(together.get(row.other) ?? []), { id: row.group_id, name: row.name }]);
  const people = await cards(pool, userId, [...new Set([
    ...contacts.map((c) => c.id), ...blocked.map((b) => b.id), ...chats.map((c) => c.other),
    ...requests.map((r) => (r.sender === userId ? r.recipient : r.sender)), ...invitations.map((i) => (i.inviter === userId ? i.invitee : i.inviter)),
  ])]);
  const person = (id: string): Person => people.get(id)!;
  const request = (r: (typeof requests)[number], other: string) => ({ requestId: r.id, person: person(other), createdAt: r.created_at.toISOString() });
  const invitation = (i: (typeof invitations)[number], other: string) =>
    ({ invitationId: i.id, groupId: i.group_id, groupName: i.name, person: person(other), createdAt: i.created_at.toISOString(), expiresAt: i.expires_at.toISOString(),
      ...(i.euro ? { holds: "EURC_ONLY" as const } : {}) });
  const open = new Set(contacts.map((c) => c.id));
  const incoming = requests.filter((r) => r.recipient === userId).map((r) => request(r, r.sender));
  const received = invitations.filter((i) => i.invitee === userId).map((i) => invitation(i, i.inviter));
  const chatList = chats.map((c) => ({
    chatId: c.id, open: open.has(c.other), unread: c.unread, lastSeq: c.last_seq, lastAt: c.last_at?.toISOString() ?? null,
    lastMessage: lastMessage(c.last_text, c.last_sender, c.last_at, ""),
    // A closed chat shows no photo, whether a contact was removed or blocked: the two must read alike.
    person: open.has(c.other) ? person(c.other) : { ...person(c.other), photo: null },
  }));
  return {
    contacts: contacts.map((c) => ({ ...person(c.id), since: c.since.toISOString(), sharedGroups: together.get(c.id) ?? [] })),
    incoming,
    outgoing: requests.filter((r) => r.sender === userId).map((r) => request(r, r.recipient)),
    invitations: received,
    sentInvitations: invitations.filter((i) => i.inviter === userId).map((i) => invitation(i, i.invitee)),
    blocked: blocked.map((b) => person(b.id)),
    chats: chatList,
    unread: { messages: chatList.reduce((n, c) => n + c.unread, 0), requests: incoming.length + received.length },
    cursor,
  };
}
