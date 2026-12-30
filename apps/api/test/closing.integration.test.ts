/**
 * Closing an account, against every migration and the real routes. Only what the ledger would answer is stood in for.
 * LOCAL_UNIT: no chain, no mail sent; passkeys here are rows.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { joinGroup } from "../../../packages/conversation/src/groups.ts";
import {
  ADDRESS_USE, createLoginMethodsService, emailKeys, parseEmail, recordStepUp, signInWith, stepTarget, usernameStatus, setUsername, TESTNET_SMART_ACCOUNT,
} from "../../../packages/identity/src/index.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { requireAsset, USDC, XLM } from "../../../packages/registry/src/index.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { standingPort } from "../src/adapters/standing.ts";
import { createClosing, type ClosingPort } from "../src/closing/index.ts";
import { call, createActor, createSession, sha256, testServer, type Actor } from "./support.ts";

/** What the ledger would answer. */
const ledger = vi.hoisted(() => ({
  balances: new Map<string, bigint>(), shares: new Map<string, bigint>(), frozen: new Set<string>(), down: false,
}));
vi.mock("@sync-stellar/chain-stellar", async (original) => ({
  ...(await original<typeof import("@sync-stellar/chain-stellar")>()),
  readBalances: async (_client: unknown, queries: { token: string; holder: string }[]) => {
    if (ledger.down) throw new Error("rpc down");
    return queries.map((q) => ({ ...q, atoms: ledger.balances.get(`${q.token}:${q.holder}`) ?? 0n, ledger: 1 }));
  },
  readContract: async (_client: unknown, token: string, _fn: string, args: unknown[]) => {
    if (ledger.down) throw new Error("rpc down");
    const { Address } = await import("../../../packages/identity/test/sdk.ts");
    return { value: !ledger.frozen.has(`${token}:${Address.fromScVal(args[0] as never).toString()}`), ledger: 1 };
  },
}));
vi.mock("../src/chain-reads.ts", () => ({
  readShares: async (_client: unknown, vault: string, member: string, fn = "shares") => {
    if (ledger.down) throw new Error("rpc down");
    return fn === "shares" ? ledger.shares.get(`${vault}:${member}`) ?? 0n : 0n;
  },
}));

const keys = emailKeys({ EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}` })!;
const NETWORK = createHash("sha256").update("net").digest("hex");

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let closing: ClosingPort;
const port = (enabled = true) => createClosing({ pool: db.pool, client: {} as ChainClient, keys, enabled });

beforeAll(async () => {
  db = await createDatabase();
  closing = port();
  app = await testServer(db.pool, { ports: { closing, standing: standingPort({} as ChainClient) } });
}, 120_000);
afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
  await db.drop();
}, 60_000);
beforeEach(async () => {
  ledger.down = false;
  // Each test owns its own closures: the worker is global.
  await db.pool.query("UPDATE account_closures SET state = 'CANCELLED', ended_at = now() WHERE state = 'WAITING'");
});

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> => (await db.pool.query(sql, values)).rows as T[];
const count = async (sql: string, values: unknown[] = []): Promise<number> => (await db.pool.query(sql, values)).rowCount!;

interface Person extends Actor { account: string; email: string; address: string }
/** A member with a wallet, a passkey a month old and a confirmed email address. */
async function person(name = "Ann", options: { passkey?: boolean; email?: boolean } = {}): Promise<Person> {
  const { StrKey } = await import("../../../packages/identity/test/sdk.ts");
  const account = StrKey.encodeContract(randomBytes(32));
  const actor = await createActor(db.pool, name, account);
  if (options.passkey !== false) await passkey(actor, 30);
  const address = `${name.toLowerCase()}-${randomBytes(4).toString("hex")}@example.com`;
  if (options.email !== false) {
    await q("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES ($1,$2,'EMAIL',$3,$4)",
      [randomUUID(), actor.id, keys.lookup(parseEmail(address)), keys.seal(address, ADDRESS_USE)]);
  }
  return { ...actor, account, email: address, address };
}
async function passkey(actor: Actor, daysOld: number): Promise<string> {
  const id = randomBytes(16).toString("base64url");
  await q(`INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role, created_at)
           VALUES ($1,$2,$3,'PLATFORM','OWNER', now() - make_interval(days => $4))`, [id, actor.id, randomBytes(65), daysOld]);
  // The record of when it was switched on is written by the database, with the present time.
  await q("ALTER TABLE credential_events DISABLE TRIGGER credential_events_immutable");
  await q("UPDATE credential_events SET occurred_at = now() - make_interval(days => $2) WHERE credential_id = $1", [id, daysOld]);
  await q("ALTER TABLE credential_events ENABLE TRIGGER credential_events_immutable");
  return id;
}

const xlm = () => requireAsset(XLM.id).contract;
const usdc = () => requireAsset(USDC.id).contract;
const hold = (who: Person, token: string, atoms: bigint) => ledger.balances.set(`${token}:${who.account}`, atoms);

/** A proof made now for this session, as the passkey step would record it. */
const approve = (who: Actor, choice: "ERASE" | "KEEP" = "KEEP", proof: "PASSKEY" | "WALLET" | "EMAIL" = "PASSKEY") =>
  withTransaction(db.pool, (c) => recordStepUp(c, who.id, sha256(who.token), { action: "CLOSE_ACCOUNT", target: stepTarget("CLOSE_ACCOUNT", choice) }, proof));

const ask = (who: Actor, body: Record<string, unknown> = {}) =>
  call(app, who, "POST", "/v1/me/closing", { eraseMessages: false, understood: true, leftovers: [], ...body });
async function asked(who: Actor, eraseMessages = false, leftovers: unknown[] = []) {
  await approve(who, eraseMessages ? "ERASE" : "KEEP");
  const answer = await ask(who, { eraseMessages, leftovers });
  expect([answer.statusCode, answer.json().check]).toEqual([200, null]);
  return answer.json().status;
}
const later = (who: Actor, days: number) => q(
  `UPDATE account_closures SET asked_at = asked_at - make_interval(days => $2), close_at = close_at - make_interval(days => $2),
          next_at = next_at - make_interval(days => $2), reminded_at = reminded_at - make_interval(days => $2)
    WHERE user_id = $1 AND state = 'WAITING'`, [who.id, days]);
/** The whole week: the day-before notice, then the closing. */
async function week(who: Actor, worker: ClosingPort = closing) {
  await later(who, 6);
  expect(await worker.tick()).toEqual([]);
  await later(who, 1);
  return worker.tick();
}
const stateOf = async (who: Actor) => (await q<{ state: string }>("SELECT state FROM account_closures WHERE user_id = $1 ORDER BY asked_at DESC LIMIT 1", [who.id]))[0]?.state;
const user = async (who: Actor) => (await q<{ display_name: string; username: string | null; closed_at: Date | null }>("SELECT display_name, username, closed_at FROM users WHERE id = $1", [who.id]))[0]!;
const mail = async (address: string) => (await q<{ template: string; sealed: string }>("SELECT template, sealed FROM email_outbox WHERE sealed IS NOT NULL ORDER BY created_at"))
  .filter((r) => { try { return keys.open(r.sealed, ADDRESS_USE) === address; } catch { return false; } }).map((r) => r.template);

async function join(who: Actor, groupId: string) {
  await withTransaction(db.pool, (c) => joinGroup(c, who.id, groupId));
}
async function group(owner: Actor, name = "Flat") {
  const made = await call(app, owner, "POST", "/v1/groups", { name });
  expect(made.statusCode).toBe(200);
  return made.json().id as string;
}
const contacts = (a: Actor, b: Actor) => q("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [a.id, b.id]);
const request = (from: Actor, payer: Actor, state = "open") => q(
  `INSERT INTO payment_requests (id, requester, payer, network_id, asset_id, atoms, reference, client_key, ttl_seconds, expires_at, state)
   VALUES ($1,$2,$3,$4,$5,1,$6,$7,3600, now() + interval '30 days', $8)`,
  [randomUUID(), from.id, payer.id, NETWORK, XLM.id, sha256(randomUUID()), randomUUID(), state]);

describe("who can ask", () => {
  it("is not moved by a session alone", async () => {
    const ann = await person();
    const answer = await ask(ann);
    expect([answer.statusCode, answer.json().error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);
    expect(await stateOf(ann)).toBeUndefined();
  });

  it("takes no emailed code and no wallet from somebody with a passkey or an account", async () => {
    const ann = await person();
    await expect(approve(ann, "KEEP", "EMAIL")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await q("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)",
      [randomUUID(), ann.id, sha256(randomUUID()), `G${"A".repeat(55)}`]);
    await expect(approve(ann, "KEEP", "WALLET")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await closing.status(ann.id)).confirmWith).toEqual(["PASSKEY"]);
  });

  it("takes an emailed code from somebody who has nothing else", async () => {
    const id = await withTransaction(db.pool, async (c) => (await signInWith(c,
      { kind: "EMAIL", lookup: sha256(randomUUID()), sealed: keys.seal("only@example.com", ADDRESS_USE) }, NETWORK, async () => {})).userId);
    const who = { id, token: (await createSession(db.pool, id)).token };
    await approve(who, "KEEP", "EMAIL");
    const answer = await ask(who);
    expect([answer.statusCode, answer.json().check]).toEqual([200, null]);
    expect(await mail("only@example.com")).toEqual(["CLOSE_ASKED"]);
  });

  it("does not let a passkey added in the last days approve", async () => {
    const ann = await person("Ann", { passkey: false });
    const service = createLoginMethodsService({
      pool: db.pool, client: {} as ChainClient, relyingParty: { rpId: "localhost", rpName: "Sync", origins: ["http://localhost:5173"] },
      webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keys,
    });
    const challenge = () => service.stepUpChallenge({ userId: ann.id, hash: sha256(ann.token) }, "http://localhost:5173", { action: "CLOSE_ACCOUNT", target: "KEEP" });
    await passkey(ann, 1);
    await expect(challenge()).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED", detail: { field: "PASSKEY_TOO_NEW" } });
    expect((await closing.status(ann.id)).passkeyTooNew).toBe(true);
    const old = await passkey(ann, 4);
    expect((await challenge()).publicKey.allowCredentials).toEqual([expect.objectContaining({ id: old })]);
    expect((await closing.status(ann.id)).passkeyTooNew).toBe(false);
  });

  it("cannot use an approval for keeping messages to erase them", async () => {
    const ann = await person();
    await approve(ann, "KEEP");
    expect((await ask(ann, { eraseMessages: true })).statusCode).toBe(403);
    expect((await ask(ann)).statusCode).toBe(200);
  });

  it("makes one closing of two tabs asking at once", async () => {
    const ann = await person();
    await approve(ann);
    const [one, two] = await Promise.all([ask(ann), ask(ann)]);
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    expect(await count("SELECT 1 FROM account_closures WHERE user_id = $1", [ann.id])).toBe(1);
    expect(await mail(ann.email)).toEqual(["CLOSE_ASKED"]);
  });
});

describe("what has to be finished first", () => {
  const open = async (who: Actor) => (await call(app, who, "GET", "/v1/me/closing/check")).json();
  const what = async (who: Actor) => (await open(who)).open.map((i: { what: string }) => i.what);
  /** Refused with the list, and the approval is still there to use. */
  async function refused(who: Person, expected: string[]) {
    expect(await what(who)).toEqual(expected);
    await approve(who);
    const answer = await ask(who);
    expect(answer.json().check.open.map((i: { what: string }) => i.what)).toEqual(expected);
    expect(await stateOf(who)).toBeUndefined();
    expect(await count("SELECT 1 FROM step_ups WHERE user_id = $1 AND used_at IS NULL", [who.id])).toBe(1);
  }

  it("is nothing for an empty account", async () => {
    expect(await open(await person())).toEqual({ open: [], leftovers: [] });
  });

  it("is money in the wallet", async () => {
    const ann = await person();
    hold(ann, usdc(), 5_000_000n);
    await refused(ann, ["MONEY"]);
    expect((await open(ann)).open[0]).toEqual({ what: "MONEY", asset: "USDC", amountAtoms: "5000000" });
  });

  it("lets dust and frozen money stay only when each amount was named", async () => {
    const ann = await person();
    hold(ann, xlm(), 100_000n);
    hold(ann, usdc(), 9_000_000n);
    ledger.frozen.add(`${usdc()}:${ann.account}`);
    const { leftovers } = await open(ann);
    expect(leftovers).toEqual([
      { asset: "XLM", address: ann.account, amountAtoms: "100000" }, { asset: "USDC", address: ann.account, amountAtoms: "9000000" }]);
    await approve(ann);
    expect((await ask(ann)).json().check.leftovers).toHaveLength(2);
    expect(await stateOf(ann)).toBeUndefined();
    expect((await ask(ann, { leftovers })).json().check).toBeNull();
    expect(await week(ann)).toEqual([]);
    expect(await stateOf(ann)).toBe("CLOSED");
  });

  it("is a group they are still in", async () => {
    const ann = await person();
    await group(ann);
    await refused(ann, ["GROUP"]);
  });

  it("is what a group left long ago still holds for them", async () => {
    const [ann, bo] = [await person(), await person("Bo")];
    const id = await group(bo);
    await join(ann, id);
    await q("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [id, ann.id]);
    const vault = `vault-${randomUUID()}`;
    await q("UPDATE groups SET vault = $2 WHERE id = $1", [id, vault]);
    ledger.shares.set(`${vault}:${ann.account}`, 7n);
    await refused(ann, ["GROUP_MONEY"]);
  });

  it("is money of theirs, or towards them, that has not finished", async () => {
    const [ann, bo] = [await person(), await person("Bo")];
    const id = await group(bo);
    await q("INSERT INTO redemption_requests (vault, request_id, group_id, member, state) VALUES ('v', 1, $1, $2, 'OPEN')", [id, ann.account]);
    await refused(ann, ["MOVING"]);
    const cy = await person("Cy");
    // Somebody else's payment to them, signed and not yet seen to have landed.
    const send = sha256(randomUUID());
    await q(`INSERT INTO wallet_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, wallet_id, source, destination, person_id,
               asset, atoms, operation, unsigned_xdr, tx_hash, sequence, min_time, max_time, max_fee_stroops, state)
             VALUES ($1,$2,$3,'key-12345678',$3,$3,$4,'s','d',$5,'XLM',1,'PAYMENT','x',$6,1,0,1,1,'BUILT')`,
      [send, bo.id, NETWORK, randomUUID(), cy.id, sha256(randomUUID())]);
    await q("UPDATE wallet_sends SET state = 'SIGNED', signed_xdr = 'y' WHERE id = $1", [send]);
    expect(await what(cy)).toEqual(["MOVING"]);
  });

  it("is money on its way from another chain, for as long as it can still be coming", async () => {
    const now = Math.floor(Date.now() / 1000), DAY = 86_400;
    /** What a check says of somebody with one transfer: when its burn data was given out, and the hashes named for it. */
    async function transfer(issued: number | null, hashes: readonly { state: string; reason?: string; days?: number }[]) {
      const ann = await person(), id = sha256(randomUUID());
      await q(`INSERT INTO bridge_arrivals (id, user_id, network_id, request_key, kind, source_domain, claim_id, amount_atoms, max_fee_atoms, fee_cap_atoms,
                 min_received_atoms, recovery, destination_type, destination_address, payee, burn_issued_at)
               VALUES ($1,$2,$3,$4,'PERSONAL',26,$5,10,0,0,10,$6,'ACCOUNT',$6,$6,$7)`,
        [id, ann.id, NETWORK, randomUUID(), sha256(randomUUID()), ann.account, issued]);
      for (const h of hashes) {
        await q(`INSERT INTO bridge_sources (arrival_id, source_tx, state, reason, source_message, message, attestation, nonce, claim_ledger, updated_at)
                 VALUES ($1,$2,$3,$4,'0x','0x','0x',$5,1, now() - make_interval(days => $6))`,
          [id, sha256(randomUUID()), h.state, h.reason ?? null, sha256(randomUUID()), h.days ?? 0]);
      }
      return what(ann);
    }
    const lost = { state: "REJECTED", reason: "SOURCE_TX_NOT_FOUND" };
    expect(await transfer(null, [])).toEqual([]);
    expect(await transfer(now, [])).toEqual(["MOVING"]);
    for (const state of ["SUBMITTED", "SENT", "CLAIMED"]) expect(await transfer(now, [{ state }]), state).toEqual(["MOVING"]);
    // Only wrong hashes were named: the money may have gone all the same.
    expect(await transfer(now, [lost])).toEqual(["MOVING"]);
    expect(await transfer(now, [lost, { state: "REJECTED", reason: "SOURCE_TX_DOES_NOT_MATCH_INTENT" }])).toEqual(["MOVING"]);
    // A burn that was proven waits however long it takes; a hash nothing was found for in a week does not.
    expect(await transfer(now - 30 * DAY, [{ state: "SENT", days: 30 }])).toEqual(["MOVING"]);
    expect(await transfer(now - 30 * DAY, [{ state: "SUBMITTED", days: 1 }])).toEqual(["MOVING"]);
    expect(await transfer(now - 30 * DAY, [{ state: "SUBMITTED", days: 8 }])).toEqual([]);
    expect(await transfer(now - 8 * DAY, [lost])).toEqual([]);
    expect(await transfer(now, [{ state: "MINTED" }])).toEqual([]);
  });

  it("is a payment request either way", async () => {
    const [ann, bo] = [await person(), await person("Bo")];
    await contacts(ann, bo);
    await request(ann, bo);
    await refused(ann, ["REQUEST"]);
    expect(await what(bo)).toEqual(["REQUEST"]);
  });

  it("is a business other people are in that they alone own", async () => {
    const [ann, bo] = [await person(), await person("Bo")];
    const business = randomUUID();
    await q("INSERT INTO businesses (id, name, created_by, client_key) VALUES ($1,'Shop',$2,$3)", [business, ann.id, randomUUID()]);
    await q("INSERT INTO business_roles (business_id, user_id, role) VALUES ($1,$2,'OWNER'), ($1,$3,'VIEWER')", [business, ann.id, bo.id]);
    await refused(ann, ["BUSINESS"]);
    await q("INSERT INTO business_roles (business_id, user_id, role) VALUES ($1,$2,'OWNER')", [business, bo.id]);
    expect(await what(ann)).toEqual([]);
  });

  it("is unknown when the ledger cannot be read, and then nothing is asked for", async () => {
    const ann = await person();
    await approve(ann);
    ledger.down = true;
    for (const answer of [await ask(ann), await call(app, ann, "GET", "/v1/me/closing/check")]) {
      expect([answer.statusCode, answer.json().error.code]).toEqual([503, "READ_UNAVAILABLE"]);
    }
    expect(await stateOf(ann)).toBeUndefined();
  });
});

describe("the week", () => {
  it("tells them when asked and a day before, and closes nothing sooner", async () => {
    const ann = await person();
    const status = await asked(ann);
    expect(Math.round((Date.parse(status.closure.closesAt) - Date.parse(status.closure.askedAt)) / 86_400_000)).toBe(7);
    await later(ann, 5);
    await closing.tick();
    expect(await mail(ann.email)).toEqual(["CLOSE_ASKED"]);
    await later(ann, 1);
    await closing.tick();
    await closing.tick();
    expect(await mail(ann.email)).toEqual(["CLOSE_ASKED", "CLOSE_TOMORROW"]);
    expect(await stateOf(ann)).toBe("WAITING");
    expect((await user(ann)).closed_at).toBeNull();
  });

  it("gives a day's notice even when the worker was not running", async () => {
    const ann = await person();
    await asked(ann);
    await later(ann, 30);
    await closing.tick();
    await closing.tick();
    expect(await stateOf(ann)).toBe("WAITING");
    await later(ann, 1);
    await closing.tick();
    expect(await stateOf(ann)).toBe("CLOSED");
  });

  it("is cancelled by any sign-in", async () => {
    const ann = await person();
    await asked(ann);
    const other = { id: ann.id, token: (await createSession(db.pool, ann.id)).token };
    const kept = await call(app, other, "DELETE", "/v1/me/closing", {});
    expect([kept.statusCode, kept.json().closure]).toEqual([200, null]);
    expect(await mail(ann.email)).toEqual(["CLOSE_ASKED", "CLOSE_CANCELLED"]);
    await later(ann, 30);
    await closing.tick();
    expect((await user(ann)).closed_at).toBeNull();
  });

  it.each([
    ["money arrived", async (who: Person) => { hold(who, xlm(), 50_000_000n); }],
    ["they joined a group", async (who: Person) => { await join(who, await group(await person("Bo"))); }],
    ["a payment request arrived", async (who: Person) => { const bo = await person("Bo"); await contacts(who, bo); await request(bo, who); }],
  ])("closes nothing when %s during it", async (_, happen) => {
    const ann = await person();
    await asked(ann);
    await happen(ann);
    expect(await week(ann)).toEqual([]);
    expect(await stateOf(ann)).toBe("REFUSED");
    expect((await user(ann)).closed_at).toBeNull();
    expect((await mail(ann.email)).at(-1)).toBe("CLOSE_REFUSED");
    expect((await closing.status(ann.id)).refused).toBe(true);
    expect((await call(app, ann, "GET", "/v1/account")).statusCode).not.toBe(401);
  });

  it("waits, and closes nothing, while the ledger cannot be read", async () => {
    const ann = await person();
    await asked(ann);
    await later(ann, 6);
    await closing.tick();
    await later(ann, 1);
    ledger.down = true;
    expect(await closing.tick()).toEqual(["READ_UNAVAILABLE"]);
    expect(await stateOf(ann)).toBe("WAITING");
    ledger.down = false;
    await later(ann, 1);
    expect(await closing.tick()).toEqual([]);
    expect(await stateOf(ann)).toBe("CLOSED");
  });

  it("closes once when two workers come at once", async () => {
    const ann = await person();
    await asked(ann);
    await later(ann, 6);
    await Promise.all([closing.tick(), port().tick()]);
    await later(ann, 1);
    await Promise.all([closing.tick(), port().tick()]);
    expect(await stateOf(ann)).toBe("CLOSED");
    // One day-before notice was queued and then dropped with the address; one last notice says it is done.
    expect(await mail(ann.email)).toEqual(["CLOSE_DONE"]);
  });

  it("leaves everything as it was when it fails halfway, and finishes on the next pass", async () => {
    const ann = await person();
    await asked(ann);
    await q(`CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$`);
    await q("CREATE TRIGGER crash BEFORE DELETE ON business_roles FOR EACH STATEMENT EXECUTE FUNCTION crash()");
    expect(await week(ann)).toEqual(["INTERNAL"]);
    expect([await stateOf(ann), (await user(ann)).display_name]).toEqual(["WAITING", "Ann"]);
    expect(await count("SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL", [ann.id])).toBe(1);
    await q("DROP TRIGGER crash ON business_roles; DROP FUNCTION crash()");
    await later(ann, 1);
    expect(await closing.tick()).toEqual([]);
    expect(await stateOf(ann)).toBe("CLOSED");
  });

  it("does nothing while switched off, but still lets an account be kept", async () => {
    const ann = await person();
    await asked(ann);
    const off = port(false);
    await later(ann, 30);
    expect(await off.tick()).toEqual([]);
    await expect(off.check(ann.id)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(off.ask({ userId: ann.id, hash: sha256(ann.token) }, { eraseMessages: false, understood: true, leftovers: [] })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect((await off.keep(ann.id)).closure).toBeNull();
    expect(await stateOf(ann)).toBe("CANCELLED");
  });
});

describe("once closed", () => {
  /** A member with something in every place the closing has to deal with. */
  async function lived(erase: boolean) {
    const [ann, bo, cy] = [await person("Ann"), await person("Bo"), await person("Cy")];
    await q("UPDATE users SET username = $2 WHERE id = $1", [ann.id, `ann_${randomBytes(4).toString("hex")}`]);
    const username = (await user(ann)).username!;
    await q("INSERT INTO user_photos (user_id, type, bytes) VALUES ($1, 'image/png', $2)", [ann.id, randomBytes(8)]);
    const groupId = await group(bo);
    await join(ann, groupId);
    const said = await call(app, ann, "POST", `/v1/groups/${groupId}/messages`, { text: "my words" });
    expect(said.statusCode).toBe(200);
    expect((await call(app, ann, "POST", `/v1/groups/${groupId}/leave`, {})).statusCode).toBe(200);
    await contacts(ann, bo);
    const chat = randomUUID();
    await q("INSERT INTO direct_chats (id, a, b) VALUES ($1, least($2::uuid,$3::uuid), greatest($2::uuid,$3::uuid))", [chat, ann.id, bo.id]);
    const direct = await call(app, ann, "POST", `/v1/chats/${chat}/messages`, { text: "only for you" });
    expect(direct.statusCode).toBe(200);
    await q("INSERT INTO blocks (blocker, blocked) VALUES ($1,$2), ($3,$1)", [ann.id, cy.id, cy.id]);
    await q("INSERT INTO invite_links (id, owner, token_hash, expires_at) VALUES ($1,$2,$3, now() + interval '1 day')", [randomUUID(), ann.id, sha256(randomUUID())]);
    await q("INSERT INTO preferences (group_id, user_id, revision, body, source_event_ids, confirmed_at) VALUES ($1,$2,1,'{}','{}', now())", [groupId, ann.id]);
    await q(`INSERT INTO ai_wishes (audience, owner_user_id, topic, state, written_by, body, expires_at)
             VALUES ('PERSON',$1,'GOAL','SUGGESTED','PERSON','enc1:x', now() + interval '1 day')`, [ann.id]);
    await q("INSERT INTO ai_consents (group_id, user_id, notice_version) VALUES ($1,$2,1)", [groupId, ann.id]);
    await q(`INSERT INTO ai_turns (kind, asker, client_key, question, answer, state) VALUES ('PRIVATE',$1,'k','enc1:q','enc1:a','DONE')`, [ann.id]);
    const words = "FROM chat_events e WHERE e.actor = $1 AND e.kind = 'MESSAGE' AND e.group_id = $2 LIMIT 1";
    await q(`INSERT INTO ai_marks (group_id, user_id, coin, bps, source_event, set_at) SELECT e.group_id, e.actor::uuid, 'USDC', 2000, e.id, now() ${words}`, [ann.id, groupId]);
    await q(`INSERT INTO ai_turn_wishes (turn_id, message_id, start, stop, topic)
             SELECT (SELECT id FROM ai_turns WHERE asker::text = $1 LIMIT 1), e.id, 0, 2, 'GOAL' ${words}`, [ann.id, groupId]);
    expect(await count("SELECT 1 FROM ai_marks WHERE user_id = $1", [ann.id])).toBe(1);
    await q("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)",
      [randomUUID(), ann.id, sha256(randomUUID()), `G${"A".repeat(55)}`]);
    const business = randomUUID();
    await q("INSERT INTO businesses (id, name, created_by, client_key, receiving_kind, receiving_address, receiving_binding, receiving_by) VALUES ($1,'Shop',$2,$3,'CONTRACT_C',$4,1,$2)",
      [business, ann.id, randomUUID(), ann.account]);
    await q("INSERT INTO business_roles (business_id, user_id, role) VALUES ($1,$2,'OWNER')", [business, ann.id]);
    // A bill of theirs: somebody outside Sync, still to pay by link, and a member whose request was taken back.
    const [bill, theirs, outside] = [randomUUID(), randomUUID(), randomUUID()];
    await q(`INSERT INTO payment_requests (id, requester, payer, network_id, asset_id, atoms, note, reference, client_key, ttl_seconds, expires_at, state)
             VALUES ($1,$2,$3,$4,$5,1,'Dinner for Noor',$6,$7,3600, now() + interval '1 day','open')`,
      [theirs, ann.id, bo.id, NETWORK, XLM.id, sha256(randomUUID()), randomUUID()]);
    await q("UPDATE payment_requests SET state = 'cancelled', ending = 'REQUESTER_CANCELLED' WHERE id = $1", [theirs]);
    await q(`INSERT INTO bill_splits (id, creator, chat_id, after_seq, network_id, private, asset_id, total, own_atoms, title, client_key, fingerprint)
             VALUES ($1,$2,$3,0,$4,false,$5,2,0,'Dinner for Noor',$6,$7)`, [bill, ann.id, chat, NETWORK, XLM.id, randomUUID(), sha256(randomUUID())]);
    await q("INSERT INTO bill_parts (id, split_id, position, label, atoms) VALUES ($1,$2,0,'Noor',1)", [outside, bill]);
    await q("INSERT INTO bill_parts (id, split_id, position, debtor, atoms, request_id) VALUES ($1,$2,1,$3,1,$4)", [randomUUID(), bill, bo.id, theirs]);
    await q("INSERT INTO bill_links (id, part_id, token_hash, terms, expires_at) VALUES ($1,$2,$3,'words', now() + interval '1 day')",
      [randomUUID(), outside, sha256(randomUUID())]);
    await asked(ann, erase);
    expect(await week(ann)).toEqual([]);
    expect(await stateOf(ann)).toBe("CLOSED");
    return { ann, bo, cy, groupId, chat, username, business, bill, theirs };
  }

  it("has dealt with every row, erasing messages when that was chosen", async () => {
    const { ann, bo, cy, groupId, chat, username, business, bill, theirs } = await lived(true);
    const none = async (sql: string) => expect([sql, await count(sql, [ann.id])]).toEqual([sql, 0]);
    await none("SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL");
    await none("SELECT 1 FROM credentials WHERE user_id = $1 AND revoked_at IS NULL");
    await none("SELECT 1 FROM login_methods WHERE user_id = $1 AND (removed_at IS NULL OR sealed_email IS NOT NULL)");
    await none("SELECT 1 FROM user_photos WHERE user_id = $1");
    await none("SELECT 1 FROM contacts WHERE $1 IN (a, b)");
    await none("SELECT 1 FROM blocks WHERE blocker = $1");
    await none("SELECT 1 FROM invite_links WHERE owner = $1 AND revoked_at IS NULL");
    await none("SELECT 1 FROM preferences WHERE user_id = $1");
    await none("SELECT 1 FROM ai_wishes WHERE owner_user_id = $1");
    await none("SELECT 1 FROM ai_consents WHERE user_id = $1");
    await none("SELECT 1 FROM ai_marks WHERE user_id = $1");
    await none("SELECT 1 FROM ai_turn_wishes w JOIN chat_events e ON e.id = w.message_id WHERE e.actor = $1::text");
    await none("SELECT 1 FROM ai_turns WHERE asker = $1 AND (question IS NOT NULL OR answer IS NOT NULL OR erased_at IS NULL)");
    await none("SELECT 1 FROM business_roles WHERE user_id = $1");
    await none("SELECT 1 FROM businesses WHERE receiving_by = $1");
    await none("SELECT 1 FROM chat_events WHERE actor = $1::text AND payload->>'text' <> 'Message removed'");
    await none("SELECT 1 FROM direct_messages WHERE sender = $1 AND body <> 'Message removed'");
    // The block somebody made against them stays; money and security records and the stub stay.
    expect(await count("SELECT 1 FROM blocks WHERE blocker = $1 AND blocked = $2", [cy.id, ann.id])).toBe(1);
    expect(await count("SELECT 1 FROM login_method_events WHERE user_id = $1", [ann.id])).toBeGreaterThan(0);
    expect(await count("SELECT 1 FROM credential_events WHERE user_id = $1", [ann.id])).toBeGreaterThan(0);
    expect(await count("SELECT 1 FROM businesses WHERE id = $1", [business])).toBe(1);
    expect(await user(ann)).toMatchObject({ display_name: "Closed account", username: null, closed_at: expect.any(Date) });
    // A bill is a money record, kept as a request's note is: its title and a typed name stay, and no link asks on.
    expect(await q("SELECT s.title, p.label FROM bill_splits s JOIN bill_parts p ON p.split_id = s.id WHERE s.id = $1 AND p.label IS NOT NULL", [bill]))
      .toEqual([{ title: "Dinner for Noor", label: "Noor" }]);
    expect(await q("SELECT note FROM payment_requests WHERE id = $1", [theirs])).toEqual([{ note: "Dinner for Noor" }]);
    expect(await count("SELECT 1 FROM bill_links l JOIN bill_parts p ON p.id = l.part_id WHERE p.split_id = $1 AND l.revoked_at IS NULL", [bill])).toBe(0);
    // What Bo sees: the line that said who left, and the direct chat.
    const lines = (await call(app, bo, "GET", `/v1/groups/${groupId}/messages`)).json().events.map((e: { payload: { text: string } }) => e.payload.text);
    expect(lines).toEqual(["Message removed", "Closed account left."]);
    const seen = await call(app, bo, "GET", `/v1/chats/${chat}/messages`);
    expect(seen.body).not.toContain("only for you");
    // Nothing answers to the old name.
    const found = await call(app, bo, "GET", `/v1/people/find?username=${username}`);
    expect(found.body).not.toContain(ann.id);
    expect(await usernameStatus(db.pool, username, sha256("there"))).toBe("TAKEN");
    await expect(setUsername(db.pool, (await person("Dee")).id, username)).rejects.toMatchObject({ code: "USERNAME_TAKEN" });
    await expect(q("UPDATE users SET username = $2 WHERE id = $1", [cy.id, username])).rejects.toThrow("not given out again");
    // The session is gone.
    expect((await call(app, ann, "GET", "/v1/me/closing")).statusCode).toBe(401);
    // The old email address starts a new account with no tie to this one.
    const fresh = await withTransaction(db.pool, (c) => signInWith(c,
      { kind: "EMAIL", lookup: keys.lookup(parseEmail(ann.email)), sealed: keys.seal(ann.email, ADDRESS_USE) }, NETWORK, async () => {}));
    expect([fresh.created, fresh.userId === ann.id]).toEqual([true, false]);
    // Nothing new can be made for it, and the chain cannot switch its passkey on again.
    await expect(createSession(db.pool, ann.id)).rejects.toMatchObject({ code: "SL002" });
    await expect(contacts(ann, bo)).rejects.toMatchObject({ code: "SL002" });
    await expect(request(bo, ann)).rejects.toMatchObject({ code: "SL002" });
    await expect(join(ann, groupId)).rejects.toMatchObject({ code: "SL002" });
    await q("UPDATE credentials SET revoked_at = NULL WHERE user_id = $1", [ann.id]);
    await none("SELECT 1 FROM credentials WHERE user_id = $1 AND revoked_at IS NULL");
  });

  it("leaves their messages where the choice was to leave them", async () => {
    const { bo, groupId } = await lived(false);
    const lines = (await call(app, bo, "GET", `/v1/groups/${groupId}/messages`)).json().events.map((e: { payload: { text: string } }) => e.payload.text);
    expect(lines).toEqual(["my words", "Closed account left."]);
  });
});

/**
 * Every column that names a member, and what closing does with its rows. A new one fails here until somebody decides:
 * "cleared" in the closing (and checked above), or "kept" because it is a money, security or shared record, or because
 * it must be empty before a closing can happen.
 */
const NAMES_A_MEMBER: Record<string, "cleared" | "kept"> = {
  "private_pay_ins.user_id": "cleared", "private_receiving_keys.user_id": "cleared", "private_retired_keys.user_id": "cleared",
  "account_closures.user_id": "kept", "account_sends.person_id": "kept", "account_sends.user_id": "kept", "bill_parts.debtor": "kept", "bill_splits.creator": "kept", "activation_grants.granted_by": "kept", "activation_grants.user_id": "kept",
  "agent_runs.requested_by": "kept", "ai_calls.asker": "kept", "ai_consents.user_id": "cleared",
  "ai_drafts.owner": "cleared", "ai_drafts.person": "kept", "ai_marks.user_id": "cleared", "ai_switches.changed_by": "kept",
  "ai_turns.asker": "cleared", "ai_turns.wrong_by": "kept", "ai_wishes.confirmed_by": "cleared",
  "ai_wishes.owner_user_id": "cleared", "asset_groups.created_by": "kept", "asset_withdrawals.user_id": "kept",
  "blocks.blocked": "kept", "blocks.blocker": "cleared", "bridge_arrivals.user_id": "kept", "bridge_group_deposits.user_id": "kept",
  "business_audit.actor": "kept", "business_roles.user_id": "cleared", "businesses.created_by": "kept",
  "businesses.receiving_by": "cleared", "challenges.user_id": "cleared", "completed_entry_approvals.user_id": "kept",
  "contact_declines.decliner": "cleared", "contact_declines.sender": "cleared", "contact_requests.recipient": "cleared",
  "contact_requests.sender": "cleared", "contacts.a": "cleared", "contacts.b": "cleared",
  "credential_events.user_id": "kept", "credentials.user_id": "cleared", "departures.user_id": "kept", "deposit_intents.user_id": "kept",
  "direct_cards.only_user": "kept", "direct_chats.a": "kept", "direct_chats.b": "kept",
  "direct_messages.sender": "cleared", "email_challenges.user_id": "cleared", "exit_check_results.user_id": "cleared", "goal_operations.user_id": "kept", "goals.creator_id": "kept", "goals.payee_user": "kept", "group_invitations.invitee": "cleared",
  "group_invitations.inviter": "cleared", "groups.created_by": "kept", "invite_link_uses.user_id": "kept",
  "invite_links.owner": "cleared", "invites.created_by": "kept", "invites.used_by": "kept",
  "alert_preferences.user_id": "cleared", "wake_sends.user_id": "cleared", "alerts.actor_id": "kept", "alerts.user_id": "cleared", "push_subscriptions.user_id": "cleared",
  "invoice_access_log.actor": "kept", "invoice_attempts.payer": "kept", "invoice_payments.payer": "kept",
  "invoice_payments.resolved_by": "kept", "invoices.issued_by": "kept", "landed_approvals.user_id": "kept",
  "login_method_events.user_id": "kept", "login_methods.user_id": "cleared", "member_events.user_id": "cleared",
  "member_streams.user_id": "kept", "memberships.member_address": "kept", "memberships.user_id": "kept", "operations.user_id": "kept",
  "payment_intents.user_id": "kept", "payment_new_accounts.user_id": "kept", "payment_notices.user_id": "kept",
  "payment_requests.payer": "kept", "payment_requests.requester": "kept", "preferences.user_id": "cleared", "private_operations.user_id": "cleared",
  "recurring_approvals.user_id": "kept", "recurring_buys.proposed_by": "kept", "recurring_buys.stopped_by": "kept",
  "sessions.user_id": "cleared", "step_ups.user_id": "cleared", "transfer_receipts.payer": "kept",
  "transfer_receipts.recipient": "kept", "user_photos.user_id": "cleared", "votes.user_id": "kept",
  "wallet_binding_events.user_id": "kept", "wallet_bindings.user_id": "cleared", "wallet_challenges.user_id": "cleared",
  "wallet_login_challenges.user_id": "cleared", "wallet_sends.person_id": "kept", "wallet_sends.user_id": "kept",
};

describe("tables that name a member", () => {
  it("are all accounted for by the closing", async () => {
    const found = await q<{ name: string }>(
      `SELECT c.conrelid::regclass::text || '.' || a.attname AS name FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
       UNION SELECT table_name || '.' || column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name IN ('user_id', 'member_address')
          AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')
       ORDER BY 1`);
    expect(found.map((r) => r.name).sort((a, b) => a.localeCompare(b, "en")), "a new column names a member: say in NAMES_A_MEMBER what closing does with it").toEqual(Object.keys(NAMES_A_MEMBER).sort((a, b) => a.localeCompare(b, "en")));
  });
});
