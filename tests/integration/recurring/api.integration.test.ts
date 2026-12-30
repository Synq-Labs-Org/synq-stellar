/**
 * Proposing, approving, following and stopping a recurring buy through the real server and database. The chain view,
 * venue and worker heartbeat are FIXTURES and the passkeys are the software authenticator.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recurringPort } from "../../../apps/api/src/adapters/recurring.ts";
import type { RecurringView } from "../../../apps/api/src/recurring-venue.ts";
import { call, createActor, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { NETWORK_ID } from "../../../workers/execution/test/fixtures.ts";
import { createDatabase, closeServer } from "../tenancy/database.ts";
import { addPasskey, AGENT, approval, fixtureView, heartbeat, RP, VENUE, type Passkey } from "./fixtures.ts";

type Person = Actor & { passkey: Passkey };
let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof testServer>>;
let alice: Person, bob: Person, mallory: Person;
let groupId: string;
let view: RecurringView;
let broken = false;

beforeAll(async () => {
  db = await createDatabase();
  const port = recurringPort({ pool: db.pool, chain: { read: async () => { if (broken) throw new Error("fetch failed"); return view; } }, agent: AGENT, networkId: NETWORK_ID, relyingParty: RP });
  app = await testServer(db.pool, { ports: { recurring: port } });
  const person = async (name: string): Promise<Person> => {
    const actor = await createActor(db.pool, name);
    return { ...actor, passkey: await addPasskey(db.pool, actor.id) };
  };
  [alice, bob, mallory] = [await person("Alice"), await person("Bob"), await person("Mallory")];
}, 60_000);
afterAll(async () => {
  await closeServer(app);
  await db.drop();
});

beforeEach(async () => {
  view = fixtureView(NETWORK_ID);
  await heartbeat(db.pool);
  groupId = randomUUID();
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'fixture',$3)",
    [groupId, (randomUUID() + randomUUID()).replaceAll("-", ""), alice.id]);
  for (const [who, role] of [[alice, "CREATOR"], [bob, "MEMBER"]] as const) {
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,$3,'ACTIVE')", [groupId, who.id, role]);
  }
});

const terms = (over: Record<string, unknown> = {}) => ({
  venue: VENUE, amountPerPurchaseAtoms: "10000000", periodSecs: 3600, purchases: 3, budgetAtoms: "30000000", maxSlippageBps: 80,
  endsAt: Math.floor(Date.now() / 1000) + 86_400, ...over,
});
const url = () => `/v1/groups/${groupId}/recurring-buys`;
const propose = (who: Actor, body = terms(), key?: string) => call(app, who, "POST", url(), body, key ? { "idempotency-key": key } : {});
const approve = async (who: Person, buy: { id: string; termsHash: string }, body?: unknown) =>
  call(app, who, "POST", `/v1/recurring-buys/${buy.id}/approval`, body ?? await approval(who.passkey, who.id, buy));
const stop = (who: Actor, id: string) => call(app, who, "POST", `/v1/recurring-buys/${id}/stop`, {});
const list = async (who: Actor) => (await call(app, who, "GET", url())).json();
const schedules = async (id: string) => (await db.pool.query("SELECT * FROM dca_schedules WHERE id = $1", [id])).rows;
const code = (r: { statusCode: number; json(): { error?: { code: string; field?: string } } }) => [r.statusCode, r.json().error?.code, r.json().error?.field];

describe("recurring buys over the API", () => {
  it("starts only when every current member has approved the exact terms", async () => {
    const buy = (await propose(alice)).json();
    expect(buy).toMatchObject({ status: "PROPOSED", approvedBy: [], terms: { liquidity: "developer-controlled", members: [alice.id, bob.id].sort() } });

    const first = (await approve(alice, buy)).json();
    expect(first).toMatchObject({ status: "PROPOSED", approvedBy: [alice.id] });
    expect(await schedules(buy.id)).toHaveLength(0);

    const second = (await approve(bob, buy)).json();
    expect(second).toMatchObject({ status: "ACTIVE" });
    expect(second.approvedBy.sort()).toEqual([alice.id, bob.id].sort());
    const [schedule] = await schedules(buy.id);
    expect(schedule.body).toMatchObject({ venue: VENUE, amountPerSlot: "10000000", budget: "30000000", slots: 3, maxSlippageBps: 80 });
    // Approving again changes nothing.
    expect((await approve(bob, buy)).json()).toMatchObject({ status: "ACTIVE" });
    expect(await schedules(buy.id)).toHaveLength(1);
  });

  it("gives a non-member nothing: not the list, a proposal, an approval or a stop", async () => {
    const buy = (await propose(alice)).json();
    expect(code(await call(app, mallory, "GET", url()))).toEqual([403, "GROUP_NOT_FOUND", undefined]);
    expect(code(await propose(mallory))).toEqual([403, "GROUP_NOT_FOUND", undefined]);
    expect(code(await approve(mallory, buy))).toEqual([404, "RESOURCE_NOT_FOUND", undefined]);
    expect(code(await stop(mallory, buy.id))).toEqual([404, "RESOURCE_NOT_FOUND", undefined]);
    expect((await list(alice)).buys[0]).toMatchObject({ status: "PROPOSED", approvedBy: [] });
  });

  it("refuses a stale or different terms hash, and a signature over one", async () => {
    const buy = (await propose(alice)).json();
    const other = (await propose(alice, terms({ purchases: 2, budgetAtoms: "20000000" }))).json();
    // The hash of another proposal.
    expect(code(await approve(alice, buy, await approval(alice.passkey, alice.id, other)))).toEqual([409, "TERMS_MISMATCH", undefined]);
    // The right hash named, another one signed.
    const forged = { ...(await approval(alice.passkey, alice.id, other)), termsHash: buy.termsHash };
    expect(code(await approve(alice, buy, forged))[1]).toBe("AUTH_FAILED");
    // Bob's challenge signed by Alice.
    expect(code(await approve(alice, buy, await approval(alice.passkey, bob.id, buy)))[1]).toBe("AUTH_FAILED");
    // Another member's passkey.
    expect(code(await approve(alice, buy, await approval(bob.passkey, alice.id, buy)))[1]).toBe("SIGNATURE_INVALID");
    // Terms edited in the database no longer match their hash.
    await db.pool.query(`UPDATE recurring_buys SET terms = jsonb_set(terms, '{amountPerPurchaseAtoms}', '"20000000"') WHERE id = $1`, [buy.id]);
    expect(code(await approve(alice, buy))).toEqual([409, "TERMS_MISMATCH", undefined]);
    expect((await db.pool.query("SELECT * FROM recurring_approvals WHERE buy_id = $1", [buy.id])).rows).toHaveLength(0);
  });

  it("makes one proposal for one idempotency key, and refuses the key for other terms", async () => {
    const body = terms(), key = `buy-${randomUUID()}`;
    const [first, again] = [await propose(alice, body, key), await propose(alice, body, key)];
    expect(again.json().id).toBe(first.json().id);
    expect(code(await propose(alice, terms({ purchases: 2 }), key))[1]).toBe("IDEMPOTENCY_CONFLICT");
    expect((await list(alice)).buys).toHaveLength(1);
  });

  it.each([
    ["OVER_MAX_ACTION", { amountPerPurchaseAtoms: "200000001", budgetAtoms: "200000001", purchases: 1 }],
    ["OVER_AGENT_BUDGET", { amountPerPurchaseAtoms: "200000000", budgetAtoms: "2200000000", purchases: 11, periodSecs: 86_400, endsAt: Math.floor(Date.now() / 1000) + 29 * 86_400 }],
    ["OVER_PERIOD_LIMIT", { amountPerPurchaseAtoms: "200000000", budgetAtoms: "1200000000", purchases: 6 }],
    ["BUDGET_RANGE", { budgetAtoms: "30000001" }],
    ["SLIP_TOO_WIDE", { maxSlippageBps: 101 }],
    ["PERIOD_OUT_OF_RANGE", { periodSecs: 60 }],
    ["END_TOO_SOON", { endsAt: Math.floor(Date.now() / 1000) + 3600 }],
    ["END_AFTER_MANDATE", { endsAt: Math.floor(Date.now() / 1000) + 31 * 86_400 }],
    ["VENUE_CHANGED", { venue: `C${"A".repeat(55)}` }],
  ])("refuses terms outside the mandate: %s", async (field, over) => {
    expect(code(await propose(alice, terms(over)))).toEqual([409, "SCHEDULE_REFUSED", field]);
  });

  it("refuses a paused mandate, when proposing and when approving", async () => {
    const buy = (await propose(alice)).json();
    view = { ...view, mandate: { ...view.mandate!, paused: true } };
    expect(code(await propose(alice))).toEqual([409, "SCHEDULE_REFUSED", "MANDATE_PAUSED"]);
    expect(code(await approve(alice, buy))).toEqual([409, "SCHEDULE_REFUSED", "MANDATE_PAUSED"]);
    expect(await list(alice)).toMatchObject({ offer: null, refused: "MANDATE_PAUSED" });
  });

  it("refuses an approval of terms made under a replaced mandate", async () => {
    const buy = (await propose(alice)).json();
    view = { ...view, mandate: { ...view.mandate!, hash: "9".repeat(64), epoch: 2 } };
    expect(code(await approve(alice, buy))).toEqual([409, "SCHEDULE_REFUSED", "MANDATE_CHANGED"]);
  });

  it("ends a proposal and a running buy when the members change", async () => {
    const running = (await propose(alice)).json();
    await approve(alice, running);
    await approve(bob, running);
    const waiting = (await propose(alice)).json();
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [groupId, mallory.id]);
    expect(code(await approve(alice, waiting))).toEqual([409, "SCHEDULE_CLOSED", "MEMBERS_CHANGED"]);
    for (const b of (await list(alice)).buys) expect(b).toMatchObject({ status: "CANCELLED", reason: "MEMBERS_CHANGED", nextOpensAt: null });
  });

  it("lets any one member stop it at once, and nothing restarts it", async () => {
    const buy = (await propose(alice)).json();
    await approve(alice, buy);
    await approve(bob, buy);
    expect((await stop(bob, buy.id)).json()).toMatchObject({ status: "STOPPED", reason: "STOPPED_BY_MEMBER", nextOpensAt: null });
    expect((await schedules(buy.id))[0]).toMatchObject({ status: "CANCELLED", reason: "STOPPED_BY_MEMBER" });
    expect((await stop(alice, buy.id)).json()).toMatchObject({ status: "STOPPED" });
    expect(code(await approve(alice, buy))[1]).toBe("SCHEDULE_CLOSED");

    const proposed = (await propose(alice)).json();
    await stop(alice, proposed.id);
    expect(code(await approve(bob, proposed))[1]).toBe("SCHEDULE_CLOSED");
    expect(await schedules(proposed.id)).toHaveLength(0);
  });

  it("says unavailable without a worker, and still lets a member stop", async () => {
    const buy = (await propose(alice)).json();
    await db.pool.query("UPDATE recurring_workers SET seen_at = now() - interval '5 minutes'");
    expect(code(await propose(alice))).toEqual([503, "CAPABILITY_UNAVAILABLE", undefined]);
    expect(code(await approve(alice, buy))).toEqual([503, "CAPABILITY_UNAVAILABLE", undefined]);
    expect(await list(alice)).toMatchObject({ offer: null, refused: "NO_WORKER" });
    const capability = async () => (await call(app, alice, "GET", "/v1/capabilities")).json().capabilities
      .find((c: { capability: string }) => c.capability === "recurring_buys").status;
    expect(await capability()).toBe("NOT_RUN");
    expect((await stop(alice, buy.id)).json()).toMatchObject({ status: "STOPPED" });
    await heartbeat(db.pool);
    expect(await capability()).toBe("ENABLED");
  });

  it("keeps serving the buys, so they can be stopped, when the chain cannot be read", async () => {
    const buy = (await propose(alice)).json();
    broken = true;
    expect(await list(alice)).toMatchObject({ offer: null, refused: "READ_UNAVAILABLE", buys: [{ id: buy.id }] });
    broken = false;
  });

  it("is unavailable on a server with no venue configured", async () => {
    const bare = await testServer(db.pool);
    const response = await call(bare, alice, "GET", url());
    expect([response.statusCode, response.json().error.code]).toEqual([503, "CAPABILITY_UNAVAILABLE"]);
    await closeServer(bare);
  });
});
