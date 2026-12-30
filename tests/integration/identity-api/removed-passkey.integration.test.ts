/**
 * A passkey whose rule has left the chain is nobody, however the rule left. Sign-in asks the chain; the worker's
 * follower ends the sessions already open. LOCAL_UNIT chain fixture and EMULATOR passkeys.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountFollower, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { AccountOperation } from "../../../packages/schemas/src/index.ts";
import { LocalChain } from "./local-chain.ts";
import { addPasskey, ORIGIN, signInRequest, signUp, startServer, type Member } from "./support.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  server = await startServer(db.pool, chain);
});
afterAll(async () => {
  await server.app.close();
  await db.drop();
});
beforeEach(async () => {
  // Each test follows only its own member.
  await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL");
  await db.pool.query("UPDATE operations SET synced_at = now() WHERE synced_at IS NULL");
  await db.pool.query("DELETE FROM registration_usage");
});
afterEach(() => {
  chain.send = "ACCEPT";
  chain.onSimulate = null;
  chain.readLag = 0;
  chain.archived.clear();
});

const http = (...args: Parameters<typeof server.http>) => server.http(...args);
const unreadable = () => { chain.onSimulate = () => Promise.reject(new Error("FIXTURE chain unreachable")); };
const follower = (limit?: number) => createAccountFollower({ pool: db.pool, client: chain.client(), webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, ...(limit ? { limit } : {}) });
const signIn = async (device: SoftwareAuthenticator, passkey: string) => http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, device, passkey));
const session = async (cookie: string) => (await http(cookie, "GET", "/v1/auth/session")).status;
const submit = (member: Member, operation: AccountOperation) =>
  http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`, member.device.get(operation.credentialId, operation.signingPayload));
const revoked = async (passkey: string) =>
  (await db.pool.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM credentials WHERE credential_id = $1", [passkey])).rows[0]!.revoked_at;
const unfollowed = async () => Number((await db.pool.query("SELECT count(*) AS n FROM operations WHERE synced_at IS NULL")).rows[0].n);

async function twoDevices(name: string) {
  const a = await signUp(server.http, name);
  await http(a.cookie, "POST", "/v1/account/deployment");
  const phone = new SoftwareAuthenticator(ORIGIN);
  const passkey = await addPasskey(server.http, a, "RECOVERY", phone);
  const add = (await http(a.cookie, "POST", "/v1/account/recovery", { signerCredentialId: a.passkey, addCredentialId: passkey })).body;
  expect((await submit(a, add)).body.transaction.finality).toBe("CONFIRMED");
  const b = await signIn(phone, passkey);
  expect(b.status).toBe(200);
  const account = (await http(a.cookie, "GET", "/v1/account")).body.smartAccount as string;
  /** The rule goes without this server having a part in it. */
  const removeOutside = () => { const found = chain.contracts.get(account)!; found.rules = found.rules.filter((r) => r.id === 0); };
  return { a, b: b.cookie!, phone, passkey, account, removeOutside };
}

describe("a passkey removed outside this server", () => {
  it("cannot sign in, before anything has followed the removal", async () => {
    const m = await twoDevices("Fay");
    m.removeOutside();
    const reply = await signIn(m.phone, m.passkey);
    expect([reply.status, reply.body.error.code, reply.cookie]).toEqual([401, "AUTH_FAILED", null]);
    expect((await signIn(m.a.device, m.a.passkey)).status).toBe(200);
  });

  it("loses its open session when the worker next looks, and only then is it recorded", async () => {
    const m = await twoDevices("Gil");
    await follower()();
    expect(await session(m.b)).toBe(200);
    m.removeOutside();
    await follower()();
    expect(await session(m.b)).toBe(401);
    expect((await http(m.b, "GET", "/v1/people")).status).toBe(401);
    expect(await revoked(m.passkey)).not.toBeNull();
    expect(await revoked(m.a.passkey)).toBeNull();
  });

  it("is followed once when two workers look at the same time", async () => {
    const m = await twoDevices("Hal");
    m.removeOutside();
    // Every statement passes a connection, inside a transaction or not.
    const connection = await db.pool.connect();
    const writes = vi.spyOn(Object.getPrototypeOf(connection) as typeof connection, "query");
    connection.release();
    await Promise.all([follower()(), follower()()]);
    expect(writes.mock.calls.filter(([sql]) => String(sql).startsWith("UPDATE credentials SET revoked_at"))).toHaveLength(1);
    writes.mockRestore();
    expect(await session(m.b)).toBe(401);
  });
});

describe("a removal whose reply was lost", () => {
  it("shuts the passkey out and is followed by the worker", async () => {
    const m = await twoDevices("Ida");
    const next = new SoftwareAuthenticator(ORIGIN);
    const replacement = await addPasskey(server.http, m.a, "RECOVERY", next);
    const step = async () => (await http(m.a.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: m.a.passkey, oldCredentialId: m.passkey, replacementCredentialId: replacement })).body.operation as AccountOperation;
    expect((await submit(m.a, await step())).body.transaction.finality).toBe("CONFIRMED");
    const removal = await step();
    chain.send = "LOSE_RESPONSE";
    // The reply to the send is lost and the account cannot be read right after, so the server does not follow.
    const before = chain.sent.length;
    chain.onSimulate = async () => { if (chain.sent.length > before) throw new Error("FIXTURE chain unreachable"); };
    await submit(m.a, removal);
    chain.onSimulate = null;
    expect(await revoked(m.passkey)).toBeNull();
    expect((await signIn(m.phone, m.passkey)).status).toBe(401);
    await follower()();
    expect(await session(m.b)).toBe(401);
    expect(await revoked(m.passkey)).not.toBeNull();
  });
});

describe("a chain that cannot be read", () => {
  it("refuses a sign-in as something to try again, not as an unknown passkey", async () => {
    const m = await twoDevices("Jo");
    unreadable();
    const reply = await signIn(m.phone, m.passkey);
    expect([reply.status, reply.body.error.code, reply.cookie]).toEqual([503, "READ_UNAVAILABLE", null]);
    chain.onSimulate = null;
    expect((await signIn(m.phone, m.passkey)).status).toBe(200);
  });

  it("revokes nothing and marks nothing done", async () => {
    const m = await twoDevices("Kit");
    await db.pool.query("UPDATE operations SET synced_at = NULL WHERE user_id = $1", [m.a.userId]);
    m.removeOutside();
    unreadable();
    await follower()();
    expect([await session(m.b), await revoked(m.passkey), await unfollowed()]).toEqual([200, null, 1]);
    chain.onSimulate = null;
    await follower()();
    expect([await session(m.b), await unfollowed()]).toEqual([401, 0]);
  });

  it("is not believed when it shows an account with no passkey at all", async () => {
    const m = await twoDevices("Lu");
    const found = chain.contracts.get(m.account)!;
    const rules = found.rules;
    found.rules = [];
    await follower()();
    expect([await session(m.b), await revoked(m.passkey), await revoked(m.a.passkey)]).toEqual([200, null, null]);
    expect((await signIn(m.phone, m.passkey)).status).toBe(503);
    found.rules = rules;
  });

  it("is not believed when it answers from behind the latest ledger", async () => {
    const m = await twoDevices("Mim");
    m.removeOutside();
    chain.readLag = 5;
    await follower()();
    expect([await session(m.b), await revoked(m.passkey)]).toEqual([200, null]);
  });

  it("does not stop a sign-in to an account that is not deployed yet", async () => {
    const a = await signUp(server.http, "Mo");
    unreadable();
    expect((await signIn(a.device, a.passkey)).status).toBe(200);
  });
});

describe("an archived account", () => {
  it("still lets its passkeys in, and still shuts out one whose rule is gone", async () => {
    const m = await twoDevices("Nia");
    chain.archived.add(m.account);
    expect((await signIn(m.phone, m.passkey)).status).toBe(200);
    await follower()();
    expect(await revoked(m.passkey)).toBeNull();
    m.removeOutside();
    expect((await signIn(m.phone, m.passkey)).status).toBe(401);
    await follower()();
    expect(await session(m.b)).toBe(401);
  });
});

describe("the last passkey left", () => {
  it("keeps working after every other one is removed", async () => {
    const m = await twoDevices("Ola");
    m.removeOutside();
    await follower()();
    const reply = await signIn(m.a.device, m.a.passkey);
    expect(reply.status).toBe(200);
    await follower()();
    expect([await session(reply.cookie!), await revoked(m.a.passkey)]).toEqual([200, null]);
  });
});

describe("the worker's reads", () => {
  it("are bounded per run, and reach everybody in turn", async () => {
    const members = [await twoDevices("Pia"), await twoDevices("Qu"), await twoDevices("Ro")];
    for (const m of members) m.removeOutside();
    const open = async () => (await Promise.all(members.map((m) => session(m.b)))).filter((s) => s === 200).length;
    const run = follower(1);
    await run();
    expect(await open()).toBe(2);
    await run();
    await run();
    expect(await open()).toBe(0);
  });
});
