/**
 * The exit check through the real server, database and rehearsal. LOCAL_UNIT: the chain is a fixture that runs no
 * contract code, so this shows who is told what and when the node is asked, not what the contracts do.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExitCheck, offExitCheck, type ExitCheckService } from "../src/exit-check/index.ts";
import { contractId, FixtureNode, group, passkey, PAYER, VERIFIER } from "../../../packages/exit-check/test/node-fixture.ts";
import { exitCheckSchema, type ExitCheck } from "../../../packages/schemas/src/index.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { call, createActor, testServer, type Actor } from "./support.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const A = group(1), B = group(2);
const accounts = { ana: contractId(101), bo: contractId(102), cleo: contractId(103), finn: contractId(104), olly: contractId(105) };

let db: Awaited<ReturnType<typeof createDatabase>>;
let ana: Actor, bo: Actor, cleo: Actor, finn: Actor, iris: Actor, stranger: Actor, olly: Actor;
let node: FixtureNode;
const servers: { close(): Promise<unknown> }[] = [];

const q = async <T extends object = Record<string, unknown>>(text: string, values: unknown[] = []) => (await db.pool.query<T>(text, values)).rows;

async function actor(name: string, account: string | null, key: number): Promise<Actor> {
  const made = await createActor(db.pool, name, account);
  const p = passkey(key);
  await q("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
    [p.credentialId, made.id, Buffer.from(p.publicKey)]);
  return made;
}
async function chatGroup(id: string, members: [Actor, "ACTIVE" | "LEFT"][]): Promise<void> {
  await q("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'Trip',$3)", [id, createHash("sha256").update(id).digest("hex"), members[0]![0].id]);
  for (const [n, [who, status]] of members.entries()) {
    await q("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,$3,$4)", [id, who.id, n ? "MEMBER" : "CREATOR", status]);
  }
}
async function vaultFor(g: typeof A, maker: Actor): Promise<void> {
  await q(
    `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
       mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, ready_at, created_by)
     VALUES ($1,'MIXED','USDC',1,1,$2,$3,$4,false,$5,$6,$7,$8,$9,$10,now(),$11)`,
    [g.groupId, g.usdc, g.xlm, [accounts.ana], g.addresses.mandate, g.addresses.authority, g.addresses.vault, g.hashes.mandate, g.hashes.authority, g.hashes.vault, maker.id]);
}

function service(options: { enabled?: boolean; rehearse?: Parameters<typeof createExitCheck>[0]["rehearse"] } = {}): ExitCheckService {
  return createExitCheck({
    enabled: options.enabled ?? true, pool: db.pool, work: db.pool, client: node.client(), webauthnVerifier: VERIFIER, payer: PAYER, maxFeeStroops: 5_000_000n,
    ...(options.rehearse ? { rehearse: options.rehearse } : {}),
  });
}
async function server(exitCheck = service()) {
  const app = await testServer(db.pool, { ports: { exitCheck } });
  servers.push(app);
  return { app, exitCheck };
}
type Server = Awaited<ReturnType<typeof server>>;
const path = (g: typeof A) => `/v1/groups/${g.groupId}/exit-check`;
async function read(s: Server, by: Actor, g = A): Promise<ExitCheck> {
  const response = await call(s.app, by, "GET", path(g));
  expect(response.statusCode).toBe(200);
  return exitCheckSchema.parse(response.json());
}
async function ask(s: Server, by: Actor, g = A): Promise<ExitCheck> {
  const response = await call(s.app, by, "POST", path(g), {});
  expect(response.statusCode).toBe(200);
  return exitCheckSchema.parse(response.json());
}
const age = (interval: string) => q(`UPDATE exit_check_runs SET started_at = started_at - interval '${interval}'`);
const runs = async () => Number((await q<{ n: string }>("SELECT count(*) AS n FROM exit_check_runs"))[0]!.n);
const stateOf = (view: ExitCheck, who: Actor) => view.result!.members.find((m) => m.userId === who.id)?.state;

beforeAll(async () => {
  db = await createDatabase();
  ana = await actor("Ana", accounts.ana, 1);
  bo = await actor("Bo", accounts.bo, 2);
  cleo = await actor("Cleo", accounts.cleo, 3);
  finn = await actor("Finn", accounts.finn, 4);
  olly = await actor("Olly", accounts.olly, 5);
  iris = await actor("Iris", null, 6);
  stranger = await actor("Sam", null, 7);
  // Finn has left and still holds shares. Iris is invited and has not joined.
  await chatGroup(A.groupId, [[ana, "ACTIVE"], [bo, "ACTIVE"], [cleo, "ACTIVE"], [finn, "LEFT"]]);
  await chatGroup(B.groupId, [[olly, "ACTIVE"]]);
  await q("INSERT INTO group_invitations (id, group_id, inviter, invitee, state) VALUES ($1,$2,$3,$4,'PENDING')", [randomUUID(), A.groupId, ana.id, iris.id]);
  await vaultFor(A, ana);
  await vaultFor(B, olly);
});
afterAll(async () => {
  for (const s of servers) await s.close();
  await db?.drop();
});
beforeEach(async () => {
  await q("DELETE FROM exit_check_runs");
  await q("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = ANY($2)", [A.groupId, [ana.id, bo.id, cleo.id]]);
  node = new FixtureNode();
  node.add(A, accounts.ana, { shares: 500n, pays: [4111111n, 222n] }, passkey(1));
  node.add(A, accounts.bo, { shares: 300n, refuses: 831 }, passkey(2));
  node.add(A, accounts.finn, { shares: 100n, pays: [999999n, 0n] }, passkey(4));
  node.add(B, accounts.olly, { shares: 7n }, passkey(5));
});

describe("who is told", () => {
  it("tells each member their own figures and only the state of the others", async () => {
    const s = await server();
    expect((await read(s, ana)).result).toBeNull();
    expect((await ask(s, ana)).status).toBe("ON");
    await s.exitCheck.idle();
    const mine = await read(s, ana);
    expect(mine.result!.mine).toMatchObject({ state: "CAN_LEAVE", amounts: { usdcAtoms: "4111111", xlmAtoms: "222" }, sharesAtoms: "500", lockedSharesAtoms: "0" });
    expect([stateOf(mine, ana), stateOf(mine, bo), stateOf(mine, cleo)]).toEqual(["CAN_LEAVE", "CANNOT_LEAVE", "NOTHING_IN"]);
    // Finn has left the chat: still a holder, and not named.
    expect(mine.result!.members.filter((m) => m.userId === null)).toEqual([{ userId: null, me: false, state: "CAN_LEAVE" }]);
    expect(mine.notProven).toContain("PASSKEY_IN_HAND");
    const theirs = (await call(s.app, bo, "GET", path(A))).body;
    expect(theirs).not.toContain("4111111");
    expect(theirs).not.toContain("999999");
    expect(theirs).not.toContain(finn.id);
    expect((await read(s, bo)).result!.mine).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["POOL_CANNOT_PAY"] });
  });

  it("is a group that does not exist to a stranger, a former member and an invited person", async () => {
    const s = await server();
    await ask(s, ana);
    await s.exitCheck.idle();
    const before = node.seen.length;
    for (const who of [stranger, finn, iris, olly]) {
      for (const method of ["GET", "POST"] as const) {
        const response = await call(s.app, who, method, path(A), method === "POST" ? {} : undefined);
        expect([who.id, response.statusCode, response.json().error.code]).toEqual([who.id, 403, "GROUP_NOT_FOUND"]);
      }
    }
    expect((await call(s.app, null, "GET", path(A))).statusCode).toBe(401);
    expect(node.seen.length).toBe(before);
  });

  it("shows a group only its own result", async () => {
    const s = await server();
    await ask(s, olly, B);
    await s.exitCheck.idle();
    expect((await read(s, ana)).result).toBeNull();
    expect((await read(s, olly, B)).result!.members).toEqual([{ userId: olly.id, me: true, state: "CAN_LEAVE" }]);
  });

  it("says it is off, and asks the node nothing", async () => {
    for (const exitCheck of [service({ enabled: false }), offExitCheck as ExitCheckService]) {
      const s = await server(exitCheck);
      for (const view of [await read(s, ana), await ask(s, ana)]) expect(view).toEqual({ status: "OFF", checking: false, canAskAt: null, result: null, notProven: [] });
    }
    expect(node.seen).toHaveLength(0);
    expect(await runs()).toBe(0);
  });

  it("says why a group without an asset vault is not rehearsed", async () => {
    const s = await server();
    const [plain, older] = [randomUUID(), randomUUID()];
    await chatGroup(plain, [[ana, "ACTIVE"]]);
    await chatGroup(older, [[ana, "ACTIVE"]]);
    await q("UPDATE groups SET vault = $2 WHERE id = $1", [older, contractId(90)]);
    for (const [id, status] of [[plain, "NO_VAULT"], [older, "OLDER_VAULT"]] as const) {
      expect(await ask(s, ana, { ...A, groupId: id })).toMatchObject({ status, result: null });
    }
    expect(node.seen).toHaveLength(0);
  });
});

describe("when it runs", () => {
  it("shares one rehearsal between two who ask at once, also across two copies of the API", async () => {
    const [one, two] = [await server(), await server()];
    await Promise.all([ask(one, ana), ask(one, bo), ask(two, cleo)]);
    await Promise.all([one.exitCheck.idle(), two.exitCheck.idle()]);
    expect(await runs()).toBe(1);
    const calls = node.seen.length;
    const again = await ask(two, ana);
    await two.exitCheck.idle();
    expect(node.seen.length).toBe(calls);
    expect(again.canAskAt).not.toBeNull();
    expect(again.result!.mine!.state).toBe("CAN_LEAVE");
    await age("6 minutes");
    expect((await read(two, ana)).canAskAt).toBeNull();
    await ask(two, ana);
    await two.exitCheck.idle();
    expect(await runs()).toBe(2);
  });

  it("may begin again after a minute, not five, once money has gone in or out since the last one", async () => {
    const s = await server();
    const again = async () => { await ask(s, ana); await s.exitCheck.idle(); return runs(); };
    const byPasskey = async () => {
      const id = randomUUID();
      await q("INSERT INTO challenges (id, challenge, purpose, origin, rp_id, expires_at) VALUES ($1,$2,'OPERATION','o','r',now())", [id, Buffer.from(id)]);
      await q("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1,$2,$3,'DEPOSIT','{}')", [id, bo.id, A.groupId]);
      await q("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1,$2,$3,'SPONSORED','CONFIRMED','{}')",
        [randomUUID(), `sponsor:${bo.id}:${id}`, A.groupId]);
    };
    const byPrivateAddress = () => q(
      `INSERT INTO private_operations (id, user_id, group_id, kind, address, call, expires_at, state, tx_hash, settled_at)
       VALUES ($1,$2,$3,'DEPOSIT','G','{}',now(),'CONFIRMED',$4,clock_timestamp())`,
      [randomUUID(), cleo.id, A.groupId, createHash("sha256").update(randomUUID()).digest("hex")]);

    const stale = async () => {
      await q("UPDATE executions SET updated_at = now() - interval '1 hour' WHERE action_key LIKE 'sponsor:%'");
      await q("UPDATE private_operations SET settled_at = now() - interval '1 hour'");
    };
    const takenOut = () => q(
      `INSERT INTO private_operations (id, user_id, group_id, kind, address, call, expires_at, state, tx_hash, settled_at)
       VALUES ($1,$2,$3,'REDEEM_IN_KIND','G','{}',now(),'CONFIRMED',$4,clock_timestamp())`,
      [randomUUID(), cleo.id, A.groupId, createHash("sha256").update(randomUUID()).digest("hex")]);
    let made = 0;
    for (const deposit of [byPasskey, byPrivateAddress, takenOut]) {
      await age("6 minutes");
      expect(await again()).toBe(++made);
      await deposit();
      // Too soon even so: at most one a minute.
      expect((await read(s, ana)).canAskAt).not.toBeNull();
      expect(await again()).toBe(made);
      await age("61 seconds");
      // As if confirmed a moment after the last rehearsal began.
      await q("UPDATE exit_check_runs SET started_at = started_at - interval '1 second'");
      expect((await read(s, ana)).canAskAt).toBeNull();
      expect(await again()).toBe(++made);
      // Nothing has gone in since that one: five minutes again.
      await stale();
      await age("2 minutes");
      expect((await read(s, ana)).canAskAt).not.toBeNull();
      expect(await again()).toBe(made);
    }
  });

  it("is left unfinished by a restart, writes nothing of it, and runs again", async () => {
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    node.before = (what) => (what === "holders" ? held : undefined);
    const first = await server();
    expect((await ask(first, ana)).checking).toBe(true);
    await first.exitCheck.stop();
    release();
    await first.exitCheck.idle();
    node.before = () => {};
    const second = await server();
    expect(await read(second, ana)).toMatchObject({ checking: true, result: null });
    expect(await q("SELECT 1 FROM exit_check_results")).toHaveLength(0);
    await age("6 minutes");
    expect((await read(second, ana)).checking).toBe(false);
    await ask(second, ana);
    await second.exitCheck.idle();
    expect((await read(second, ana)).result!.mine!.state).toBe("CAN_LEAVE");
  });

  it("says nobody was checked when the node is down, and reads an old result as old", async () => {
    node.downAfter = 0;
    const s = await server();
    await ask(s, ana);
    await s.exitCheck.idle();
    const view = await read(s, ana);
    expect(view.result).toMatchObject({ failed: "NODE_UNAVAILABLE", old: false, mine: { state: "NOT_CHECKED", why: "NODE_UNAVAILABLE", amounts: null } });
    expect(view.result!.members.every((m) => m.state === "NOT_CHECKED")).toBe(true);
    await age("27 hours");
    expect((await read(s, ana)).result!.old).toBe(true);
  });

  it("goes once a day through the groups, one each pass", async () => {
    const s = await server();
    await s.exitCheck.tick();
    expect(await runs()).toBe(1);
    await s.exitCheck.tick();
    await s.exitCheck.tick();
    expect(await runs()).toBe(2);
    await age("23 hours");
    await s.exitCheck.tick();
    expect(await runs()).toBe(2);
    await age("2 hours");
    await s.exitCheck.tick();
    await s.exitCheck.tick();
    expect(await runs()).toBe(4);
  });

  it("tries a group that did not get through again after an hour, and keeps thirty days", async () => {
    node.downAfter = 0;
    const s = await server();
    await s.exitCheck.tick();
    await s.exitCheck.tick();
    await age("61 minutes");
    await s.exitCheck.tick();
    expect(await runs()).toBe(3);
    await age("31 days");
    await s.exitCheck.tick();
    expect(await runs()).toBe(1);
  });

  it("does not pass by itself where it is off", async () => {
    const off = service({ enabled: false });
    await off.tick();
    expect(await runs()).toBe(0);
  });
});

describe("what is kept about a person", () => {
  it("is taken off their results when they leave the group", async () => {
    const s = await server();
    await ask(s, ana);
    await s.exitCheck.idle();
    await q("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = ANY($2)", [A.groupId, [bo.id, cleo.id]]);
    expect(await q("SELECT 1 FROM exit_check_results WHERE user_id = ANY($1)", [[bo.id, cleo.id]])).toHaveLength(0);
    // What is left of Bo says only that some holder could not leave. Cleo held nothing, so nothing is left.
    expect(await q("SELECT state, reasons, shares, usdc, xlm FROM exit_check_results WHERE user_id IS NULL ORDER BY state")).toEqual([
      { state: "CANNOT_LEAVE", reasons: [], shares: null, usdc: null, xlm: null },
      { state: "CAN_LEAVE", reasons: [], shares: null, usdc: null, xlm: null },
    ]);
  });

  it("is not written for someone who left while the rehearsal ran", async () => {
    node.before = async (what) => {
      if (what === "redeem_in_kind") await q("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [A.groupId, bo.id]);
    };
    const s = await server();
    await ask(s, ana);
    await s.exitCheck.idle();
    expect(await q("SELECT 1 FROM exit_check_results WHERE user_id = $1", [bo.id])).toHaveLength(0);
  });

  it("shows a member who joined since as not yet checked", async () => {
    await q("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [A.groupId, cleo.id]);
    const s = await server();
    await ask(s, ana);
    await s.exitCheck.idle();
    await q("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = $2", [A.groupId, cleo.id]);
    expect((await read(s, cleo)).result!.mine).toMatchObject({ state: "NOT_CHECKED", why: "NOT_YET", amounts: null });
  });
});
