/**
 * Contacts, requests and blocks. Everything that changes what two people are to each other runs under the lock of that
 * pair, and so does sending a direct message and inviting a contact to a group.
 *
 * A member is never told that they were declined or blocked: what they may ask for answers the same, and a request that
 * is not delivered (state HIDDEN) looks to its sender like any other.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import { requireUser } from "./db.ts";
import { announcing, type Emit } from "./member-events.ts";

export const DAILY_REQUESTS = 20;
export const OPEN_REQUESTS = 50;
export const DECLINE_DAYS = 30;

export type Relation = "NONE" | "REQUESTED" | "INCOMING" | "CONTACT" | "BLOCKED" | "SELF";
export interface Person {
  readonly userId: string; readonly username: string | null; readonly displayName: string; readonly photo: number | null;
  readonly relation: Relation; readonly requestId: string | null; readonly chatId: string | null;
}

const UUID = z.uuid();
/** One refusal for a missing person, request, chat or invitation, one that is somebody else's and a malformed ID. */
export const notFound = (): Refusal => new Refusal("RESOURCE_NOT_FOUND");
export function requireId(id: string): string {
  if (!UUID.safeParse(id).success) throw notFound();
  return id.toLowerCase();
}

export const pairOf = (x: string, y: string): [string, string] => (x < y ? [x, y] : [y, x]);
export const lock = (client: PoolClient, key: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
export const lockPair = (client: PoolClient, x: string, y: string) => lock(client, `pair:${pairOf(x, y).join(":")}`);

type Db = Pick<Pool, "query">;
export const areContacts = async (db: Db, x: string, y: string): Promise<boolean> =>
  Boolean((await db.query("SELECT 1 FROM contacts WHERE a = $1 AND b = $2", pairOf(x, y))).rowCount);
const hasBlocked = async (db: Db, blocker: string, blocked: string): Promise<boolean> =>
  Boolean((await db.query("SELECT 1 FROM blocks WHERE blocker = $1 AND blocked = $2", [blocker, blocked])).rowCount);

/**
 * Whether `$1` may be shown the photo of `u`. Not from someone who blocked them, and not from a former contact (one with
 * a chat and no contact) who has not asked again, so that a removal and a block answer alike. A shared group shows
 * them to each other anyway.
 */
export const PHOTO_VISIBLE = `((NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker = u.id AND k.blocked = $1)
    AND (NOT EXISTS (SELECT 1 FROM direct_chats d WHERE d.a = least($1::uuid, u.id) AND d.b = greatest($1::uuid, u.id))
      OR EXISTS (SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, u.id) AND c.b = greatest($1::uuid, u.id))
      OR EXISTS (SELECT 1 FROM contact_requests r WHERE r.sender = u.id AND r.recipient = $1 AND r.state = 'PENDING')))
  OR EXISTS (SELECT 1 FROM memberships x JOIN memberships y ON y.group_id = x.group_id AND y.user_id = u.id AND y.status = 'ACTIVE'
             WHERE x.user_id = $1 AND x.status = 'ACTIVE'))`;

/** A card for each of these people as `viewer` sees them, in the order given. Unknown IDs are left out. */
export async function cards(db: Db, viewer: string, ids: readonly string[]): Promise<Map<string, Person>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<{
    id: string; username: string | null; display_name: string; photo: number | null; blocked: boolean; contact: boolean;
    incoming: string | null; outgoing: string | null; chat_id: string | null;
  }>(
    `SELECT u.id, u.username, u.display_name,
       CASE WHEN EXISTS (SELECT 1 FROM user_photos p WHERE p.user_id = u.id) AND ${PHOTO_VISIBLE} THEN u.photo_version END AS photo,
       EXISTS (SELECT 1 FROM blocks k WHERE k.blocker = $1 AND k.blocked = u.id) AS blocked,
       EXISTS (SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, u.id) AND c.b = greatest($1::uuid, u.id)) AS contact,
       (SELECT id FROM contact_requests r WHERE r.sender = u.id AND r.recipient = $1 AND r.state = 'PENDING') AS incoming,
       (SELECT id FROM contact_requests r WHERE r.sender = $1 AND r.recipient = u.id AND r.state IN ('PENDING','HIDDEN')) AS outgoing,
       (SELECT id FROM direct_chats d WHERE d.a = least($1::uuid, u.id) AND d.b = greatest($1::uuid, u.id)) AS chat_id
     FROM users u WHERE u.id = ANY($2::uuid[])`, [viewer, ids]);
  return new Map(rows.map((r) => {
    const relation: Relation = r.id === viewer ? "SELF" : r.blocked ? "BLOCKED" : r.contact ? "CONTACT"
      : r.incoming ? "INCOMING" : r.outgoing ? "REQUESTED" : "NONE";
    return [r.id, {
      userId: r.id, username: r.username, displayName: r.display_name, photo: r.photo, relation,
      requestId: relation === "INCOMING" ? r.incoming : relation === "REQUESTED" ? r.outgoing : null, chatId: r.chat_id,
    }];
  }));
}

export async function card(db: Db, viewer: string, id: string): Promise<Person> {
  const found = (await cards(db, viewer, [id])).get(id);
  if (!found) throw notFound();
  return found;
}

/** Exactly this username, already normalised. Someone who blocked the caller reads as nobody. */
export async function findPerson(pool: Pool, userId: string, username: string): Promise<Person> {
  requireUser(userId);
  const { rows } = await pool.query<{ id: string }>(
    "SELECT u.id FROM users u WHERE u.username = $2 AND NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker = u.id AND k.blocked = $1)",
    [userId, username]);
  if (!rows[0]) throw notFound();
  return card(pool, userId, rows[0].id);
}

async function withdrawInvitations(client: PoolClient, x: string, y: string): Promise<boolean> {
  const done = await client.query(
    `UPDATE group_invitations SET state = 'WITHDRAWN'
      WHERE state = 'PENDING' AND ((inviter = $1 AND invitee = $2) OR (inviter = $2 AND invitee = $1))`, [x, y]);
  return Boolean(done.rowCount);
}

/** Closes what is open between the two, both ways, and says which senders had one and what the other side could see. */
async function closeRequests(client: PoolClient, x: string, y: string): Promise<{ sender: string; state: string }[]> {
  const { rows } = await client.query<{ sender: string; state: string }>(
    `UPDATE contact_requests r SET state = 'CLOSED' FROM (
       SELECT id, state FROM contact_requests
        WHERE state IN ('PENDING','HIDDEN') AND ((sender = $1 AND recipient = $2) OR (sender = $2 AND recipient = $1)) FOR UPDATE) old
     WHERE r.id = old.id RETURNING r.sender, old.state`, [x, y]);
  return rows;
}

async function makeContacts(client: PoolClient, emit: Emit, x: string, y: string): Promise<string> {
  const pair = pairOf(x, y);
  await client.query("INSERT INTO contacts (a, b) VALUES ($1, $2) ON CONFLICT DO NOTHING", pair);
  await closeRequests(client, x, y);
  await client.query("DELETE FROM contact_declines WHERE (decliner = $1 AND sender = $2) OR (decliner = $2 AND sender = $1)", pair);
  await client.query("INSERT INTO direct_chats (id, a, b) VALUES ($1, $2, $3) ON CONFLICT (a, b) DO NOTHING", [randomUUID(), ...pair]);
  const { rows } = await client.query<{ id: string }>("SELECT id FROM direct_chats WHERE a = $1 AND b = $2", pair);
  emit.changed(x, y);
  return rows[0]!.id;
}

/** The request itself, inside a caller's transaction (an invite link sends one too). */
export async function requestWithin(client: PoolClient, emit: Emit, userId: string, target: string): Promise<void> {
  // The sender's lock comes first, so that the limits hold under parallel requests.
  await lock(client, `sender:${userId}`);
  await lockPair(client, userId, target);
  const exists = await client.query("SELECT 1 FROM users WHERE id = $1", [target]);
  if (!exists.rowCount || (await hasBlocked(client, target, userId))) throw notFound();
  if (target === userId) throw new Refusal("REQUEST_INVALID", { field: "personId" });
  if (await hasBlocked(client, userId, target)) throw new Refusal("BLOCKED_BY_YOU");
  if (await areContacts(client, userId, target)) return;
  // Two people asking each other are contacts at once, and whoever declined may add at any time.
  const theirs = await client.query("SELECT 1 FROM contact_requests WHERE sender = $1 AND recipient = $2 AND state IN ('PENDING','HIDDEN')", [target, userId]);
  if (theirs.rowCount) { await makeContacts(client, emit, userId, target); return; }

  const declined = Boolean((await client.query(
    "SELECT 1 FROM contact_declines WHERE decliner = $1 AND sender = $2 AND declined_at > now() - make_interval(days => $3)",
    [target, userId, DECLINE_DAYS])).rowCount);
  const mine = await client.query<{ id: string; state: string }>(
    "SELECT id, state FROM contact_requests WHERE sender = $1 AND recipient = $2 AND state IN ('PENDING','HIDDEN') FOR UPDATE", [userId, target]);
  if (mine.rows[0]) {
    if (mine.rows[0].state === "HIDDEN" && !declined) {
      await client.query("UPDATE contact_requests SET state = 'PENDING' WHERE id = $1", [mine.rows[0].id]);
      emit.changed(userId, target);
    }
    return;
  }
  const used = await client.query<{ today: number; open: number }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS today,
            count(*) FILTER (WHERE state IN ('PENDING','HIDDEN'))::int AS open
       FROM contact_requests WHERE sender = $1`, [userId]);
  if (used.rows[0]!.today >= DAILY_REQUESTS || used.rows[0]!.open >= OPEN_REQUESTS) throw new Refusal("REQUEST_LIMIT");
  await client.query("INSERT INTO contact_requests (id, sender, recipient, state) VALUES ($1, $2, $3, $4)",
    [randomUUID(), userId, target, declined ? "HIDDEN" : "PENDING"]);
  emit.changed(userId);
  if (!declined) emit.changed(target);
}

export async function sendRequest(pool: Pool, userId: string, personId: string): Promise<Person> {
  requireUser(userId);
  const target = requireId(personId);
  await announcing(pool, (client, emit) => requestWithin(client, emit, userId, target));
  return card(pool, userId, target);
}

/** Runs `work` on one of the caller's requests, under the pair's lock, with the row as it is then. */
async function onRequest<T>(pool: Pool, userId: string, requestId: string, side: "sender" | "recipient",
  work: (client: PoolClient, emit: Emit, request: { id: string; other: string; state: string }) => Promise<T>): Promise<T> {
  requireUser(userId);
  const id = requireId(requestId);
  const other = side === "sender" ? "recipient" : "sender";
  return announcing(pool, async (client, emit) => {
    const found = await client.query<{ other: string }>(`SELECT ${other} AS other FROM contact_requests WHERE id = $1 AND ${side} = $2`, [id, userId]);
    if (!found.rows[0]) throw notFound();
    await lockPair(client, userId, found.rows[0].other);
    const { rows } = await client.query<{ state: string }>("SELECT state FROM contact_requests WHERE id = $1 FOR UPDATE", [id]);
    return work(client, emit, { id, other: found.rows[0].other, state: rows[0]!.state });
  });
}

export async function acceptRequest(pool: Pool, userId: string, requestId: string): Promise<{ chatId: string }> {
  return onRequest(pool, userId, requestId, "recipient", async (client, emit, request) => {
    if (request.state === "PENDING") return { chatId: await makeContacts(client, emit, userId, request.other) };
    // A second accept, or one that lost to the other side asking: they are contacts, and the answer is the same.
    if (request.state === "CLOSED" && (await areContacts(client, userId, request.other))) {
      const { rows } = await client.query<{ id: string }>("SELECT id FROM direct_chats WHERE a = $1 AND b = $2", pairOf(userId, request.other));
      return { chatId: rows[0]!.id };
    }
    throw notFound();
  });
}

export async function declineRequest(pool: Pool, userId: string, requestId: string): Promise<void> {
  await onRequest(pool, userId, requestId, "recipient", async (client, emit, request) => {
    if (request.state !== "PENDING") throw notFound();
    await client.query("UPDATE contact_requests SET state = 'HIDDEN' WHERE id = $1", [request.id]);
    await client.query(
      `INSERT INTO contact_declines (decliner, sender, declined_at) VALUES ($1, $2, now())
       ON CONFLICT (decliner, sender) DO UPDATE SET declined_at = now()`, [userId, request.other]);
    emit.changed(userId);
  });
}

export async function cancelRequest(pool: Pool, userId: string, requestId: string): Promise<void> {
  await onRequest(pool, userId, requestId, "sender", async (client, emit, request) => {
    if (request.state === "CLOSED") throw notFound();
    await client.query("UPDATE contact_requests SET state = 'CLOSED' WHERE id = $1", [request.id]);
    emit.changed(userId);
    if (request.state === "PENDING") emit.changed(request.other);
  });
}

async function blockWithin(client: PoolClient, emit: Emit, userId: string, target: string): Promise<void> {
  await client.query("INSERT INTO blocks (blocker, blocked) VALUES ($1, $2) ON CONFLICT DO NOTHING", [userId, target]);
  const contact = await client.query("DELETE FROM contacts WHERE a = $1 AND b = $2", pairOf(userId, target));
  const requests = await closeRequests(client, userId, target);
  const invitations = await withdrawInvitations(client, userId, target);
  emit.changed(userId);
  // The other side is woken only when something they can see changed.
  if (contact.rowCount || invitations || requests.some((r) => r.sender === target || r.state === "PENDING")) emit.changed(target);
}

export async function blockRequest(pool: Pool, userId: string, requestId: string): Promise<void> {
  await onRequest(pool, userId, requestId, "recipient", async (client, emit, request) => {
    if (request.state !== "PENDING") throw notFound();
    await blockWithin(client, emit, userId, request.other);
  });
}

/** Runs `work` on another member who exists. Whether they blocked the caller changes nothing here. */
async function onPerson(pool: Pool, userId: string, personId: string, work: (client: PoolClient, emit: Emit, target: string) => Promise<void>): Promise<void> {
  requireUser(userId);
  const target = requireId(personId);
  await announcing(pool, async (client, emit) => {
    await lockPair(client, userId, target);
    if (target === userId || !(await client.query("SELECT 1 FROM users WHERE id = $1", [target])).rowCount) throw notFound();
    await work(client, emit, target);
  });
}

export const blockUser = (pool: Pool, userId: string, personId: string): Promise<void> =>
  onPerson(pool, userId, personId, (client, emit, target) => blockWithin(client, emit, userId, target));

export const unblockUser = (pool: Pool, userId: string, personId: string): Promise<void> =>
  onPerson(pool, userId, personId, async (client, emit, target) => {
    await client.query("DELETE FROM blocks WHERE blocker = $1 AND blocked = $2", [userId, target]);
    emit.changed(userId);
  });

export const removeContact = (pool: Pool, userId: string, personId: string): Promise<void> =>
  onPerson(pool, userId, personId, async (client, emit, target) => {
    if (!(await client.query("DELETE FROM contacts WHERE a = $1 AND b = $2", pairOf(userId, target))).rowCount) throw notFound();
    await withdrawInvitations(client, userId, target);
    emit.changed(userId, target);
  });
