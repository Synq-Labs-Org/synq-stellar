/**
 * The database's own guard: nothing starts money towards a group for somebody who has left it, whatever runs at the same
 * moment, and nothing that takes money out is asked. No ledger here: these groups have no vault, so leaving reads only
 * our records, which is where the race would be.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGroup, joinGroup } from "../../../packages/conversation/src/groups.ts";
import { leaveGroup } from "../../../packages/conversation/src/membership.ts";
import { standingPort } from "../src/adapters/standing.ts";
import { publicError } from "../src/errors.ts";
import { createDatabase, createUser } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeAll(async () => { db = await createDatabase(); });
afterAll(async () => { await db.drop(); });

const hash = () => randomBytes(32).toString("hex");

async function transaction(statements: [string, unknown[]][]): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    for (const [sql, values] of statements) await client.query(sql, values);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function member() {
  const ann = await createUser(db.pool, "Ann");
  const bob = await createUser(db.pool, "Bob");
  const { id: groupId } = await createGroup(db.pool, ann, { name: "Flat" });
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await joinGroup(client, bob, groupId);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  return { bob, groupId };
}
type Member = Awaited<ReturnType<typeof member>>;

const leave = ({ bob, groupId }: Member) => leaveGroup(db.pool, bob, groupId, (client) => standingPort(null).leaving(client, bob, groupId));

/** An approval of theirs on its way to the ledger, as the sponsor route records it. */
async function operation({ bob, groupId }: Member, kind: string): Promise<() => Promise<void>> {
  const id = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'OPERATION', $3, 'o', 'r', now())",
    [id, randomBytes(32), bob]);
  await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1, $2, $3, $4, '{}')", [id, bob, groupId, kind]);
  return () => transaction([["INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, $4, 'SIGNED_PERSISTED', '{}')",
    [randomUUID(), `sponsor:${bob}:${id}`, groupId, kind]]]);
}

/** A payment asked for and not yet approved, and the approval as the engine records it. */
async function payment({ bob }: Member, terms: object): Promise<{ sign: () => Promise<void>; state: () => Promise<string> }> {
  const id = hash();
  await db.pool.query(
    `INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'DRAFT')`, [id, bob, hash(), randomUUID(), JSON.stringify(terms), hash(), hash()]);
  await db.pool.query(
    "UPDATE payment_intents SET state = 'QUOTED', version = 1, intent = 'i', intent_hash = $2, quote = '{}', expires_at = now() + interval '5 minutes' WHERE id = $1",
    [id, hash()]);
  await db.pool.query("UPDATE payment_intents SET state = 'AWAITING_SIGNATURE', version = 2 WHERE id = $1", [id]);
  await db.pool.query("INSERT INTO payment_authorisations (intent_id, unsigned_entries, request_hash) VALUES ($1, '{}', $2)", [id, hash()]);
  return {
    sign: () => transaction([
      ["UPDATE payment_intents SET state = 'SIGNED', version = version + 1 WHERE id = $1 AND state = 'AWAITING_SIGNATURE'", [id]],
      ["UPDATE payment_authorisations SET signed_entries = 'sealed' WHERE intent_id = $1", [id]],
    ]),
    state: async () => (await db.pool.query<{ state: string }>("SELECT state FROM payment_intents WHERE id = $1", [id])).rows[0]!.state,
  };
}
const into = (m: Member) => ({ deposit: { groupId: m.groupId } });

async function bridge({ bob, groupId }: Member, route: "CCTP" | "REFERENCED", id = hash()): Promise<void> {
  await db.pool.query(
    `INSERT INTO deposit_intents (id, group_id, user_id, route, expected_atoms, min_shares, mandate_hash, state, body, expires_at)
     VALUES ($1, $2, $3, $4, 1, 1, $1, 'READY', '{"progress":{}}', now() + interval '1 hour')`, [id, groupId, bob, route]);
}
const progress = (id: string, entry: object) =>
  db.pool.query("UPDATE deposit_intents SET body = jsonb_set(body, '{progress}', (body->'progress') || $2::jsonb) WHERE id = $1", [id, JSON.stringify(entry)]);

/** Each way money starts towards a group. Each answers the one step that does it. */
const WAYS: Record<string, (m: Member) => Promise<() => Promise<unknown>>> = {
  "a group payment being approved": async (m) => (await payment(m, into(m))).sign,
  "a deposit by transfer being asked for": async (m) => () => bridge(m, "REFERENCED"),
  "a bridge deposit being handed its burn": async (m) => {
    const id = hash();
    await bridge(m, "CCTP", id);
    return () => progress(id, { burnIssuedAt: 1 });
  },
  "a signed deposit being sent": async (m) => operation(m, "DEPOSIT"),
  "a signed deposit intent being sent": async (m) => operation(m, "REGISTER_INTENT"),
};

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(Object.entries(WAYS))("%s", (_name, way) => {
  it("does not happen once its owner has left", async () => {
    const m = await member();
    const start = await way(m);
    // What was prepared before they left, and had not started anything.
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [m.groupId, m.bob]);
    const refused = await start().then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ message: "this member has left the group" });
    // Told what a stranger is told, not an internal fault.
    expect(publicError(refused)).toEqual({ code: "GROUP_NOT_FOUND" });
  });

  it("never happens together with leaving, whichever comes first", async () => {
    const seen = new Set<string>();
    // Staggered both ways round, so that each gets to be first.
    for (let round = 0; round < 60; round++) {
      const m = await member();
      const start = await way(m);
      const stagger = (round % 6) * 2;
      const [left, started] = await Promise.all([
        later(round % 2 ? stagger : 0).then(() => leave(m)),
        later(round % 2 ? 0 : stagger).then(start).then(() => true, (error: Error) => {
          expect(error.message).toContain("this member has left the group");
          return false;
        }),
      ]);
      expect([round, left.left && started]).toEqual([round, false]);
      // Exactly one of them wins: money under way holds them in.
      expect([round, left.left || started]).toEqual([round, true]);
      if (!left.left) expect(left.open.length).toBeGreaterThan(0);
      seen.add(left.left ? "left" : "money");
    }
    expect([...seen].sort()).toEqual(["left", "money"]);
  }, 60_000);
});

describe("somebody who has left", () => {
  it("can still do everything that takes money out, or that has nothing to do with the group", async () => {
    const m = await member();
    const arriving = hash();
    await bridge(m, "CCTP", arriving);
    const own = await payment(m, {});
    const exits = ["PAUSE", "AGENT_REVOKE", "REDEEM_REQUEST", "REDEEM_IN_KIND", "REDEEM_CANCEL", "REDEEM_UNWIND", "REPAY", "CANCEL_INTENT", "ASSET_UNWIND", "ASSET_PAY_OUT"];
    const taking = await Promise.all(exits.map((kind) => operation(m, kind)));
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [m.groupId, m.bob]);
    for (const out of taking) await out();
    // Money already sent is still recorded, and can still be taken back.
    await progress(arriving, { sourceTx: "0x1" });
    await progress(arriving, { recoverDueAt: 1 });
    await progress(arriving, { recoveredTx: "0x2" });
    await own.sign();
    expect(await own.state()).toBe("SIGNED");
  });
});
