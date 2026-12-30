/**
 * GET /v1/account/passkeys and the web client's check of real server operations. HTTP on a temporary local database,
 * EMULATOR passkeys (software authenticator) and a LOCAL_UNIT chain fixture.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Assertion, Attestation } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { createPool, MAX_HELD_IF_FREE, withAdvisoryLockIfFree } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { AccountOperation, PasskeyList } from "../../../packages/schemas/src/index.ts";
import { intendedOperation, type PasskeyIntent } from "../../../apps/web/src/lib/passkeys.ts";
import { verifyPrepared } from "../../../apps/web/src/lib/signing.ts";
import { LocalChain } from "./local-chain.ts";
import { addPasskey, approvalOf, ORIGIN, signInRequest, signUp, startServer, type Member } from "./support.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  server = await startServer(db.pool, chain);
  vi.stubGlobal("location", { hostname: "localhost" });
}, 60_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await server.app.close();
  await db.drop();
}, 60_000);

const http = (...args: Parameters<typeof server.http>) => server.http(...args);
const view = async (member: Member): Promise<PasskeyList> => {
  const reply = await http(member.cookie, "GET", "/v1/account/passkeys");
  expect(reply.status).toBe(200);
  return reply.body;
};
const of = (list: PasskeyList, id: string) => list.passkeys.find((p) => p.credentialId === id)!;

async function deployed(name: string): Promise<Member> {
  // This file signs up more members than one address may in a day, which is not what it tests.
  await db.pool.query("DELETE FROM registration_usage");
  const member = await signUp(server.http, name);
  const reply = await http(member.cookie, "POST", "/v1/account/deployment", {}, { "idempotency-key": randomUUID() });
  expect(reply.body.transaction.finality).toBe("CONFIRMED");
  return member;
}

/** What the browser does before it asks the authenticator: the intent comes from the screen, never from the operation. */
async function check(member: Member, operation: AccountOperation, action: PasskeyIntent["action"], signer: string, target: string) {
  const list = await view(member);
  const intent: PasskeyIntent = { action, account: list.smartAccount!, signer: of(list, signer), target: of(list, target) };
  const options = await verifyPrepared(intendedOperation(operation, intent));
  expect(options.allowCredentials).toHaveLength(1);
}
const submit = (member: Member, operation: AccountOperation) =>
  http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`,
    member.device.get(operation.credentialId, operation.signingPayload));
const prepareAdd = async (member: Member, added: string): Promise<AccountOperation> =>
  (await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: added })).body;

describe("the passkeys of an account", () => {
  it("never counts a payment for waking old data as a change to them", async () => {
    const member = await deployed("Wyn");
    const recovery = await addPasskey(server.http, member, "RECOVERY");
    // A payment from the member's own account is in no group. Here it was sent and nothing has answered yet.
    const id = randomUUID();
    const { rows } = await db.pool.query("SELECT user_id FROM credentials WHERE credential_id = $1", [member.passkey]);
    const user = rows[0]!.user_id as string;
    await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'APPROVE', $3, $4, 'localhost', now())",
      [id, Buffer.from(id), user, ORIGIN]);
    await db.pool.query("INSERT INTO operations (id, user_id, kind, approval) VALUES ($1, $2, 'WAKE_PAYMENT', '{}')", [id, user]);
    await db.pool.query(`INSERT INTO executions (id, action_key, kind, state, tx_hash, valid_until, expected) VALUES ($1, $2, 'SPONSORED', 'UNKNOWN', $3, now() + interval '1 hour', '{}')`,
      [randomUUID(), `sponsor:${user}:${id}`, "ab".repeat(32)]);

    expect((await view(member)).change).toBeNull();
    await check(member, await prepareAdd(member, recovery), "ADD", member.passkey, recovery);
    // Nor can it be sent through the route for account changes.
    const sent = await http(member.cookie, "POST", `/v1/account/operations/${id}/signature`, member.device.get(member.passkey, "AAAA"));
    expect(sent.body.error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("needs a session, and says nothing is on chain before the account exists", async () => {
    expect((await http(null, "GET", "/v1/account/passkeys")).status).toBe(401);
    const member = await signUp(server.http, "Ada");
    expect(await view(member)).toMatchObject({ smartAccount: null, change: null, passkeys: [{ credentialId: member.passkey, role: "OWNER", ruleId: null, removed: false, current: false }] });
  });

  it("follows adding and replacing, resumably at each step, and the web client accepts exactly these operations", async () => {
    const member = await deployed("Bea");
    const recovery = await addPasskey(server.http, member, "RECOVERY");
    let list = await view(member);
    expect(of(list, member.passkey)).toMatchObject({ ruleId: 0, current: true });
    expect(of(list, recovery)).toMatchObject({ ruleId: null, removed: false, active: false });
    expect(Buffer.from(of(list, recovery).publicKey, "base64url")).toHaveLength(65);

    const add = await prepareAdd(member, recovery);
    expect((await view(member)).change).toBeNull(); // Prepared is not sent.
    await check(member, add, "ADD", member.passkey, recovery);
    expect((await submit(member, add)).body.transaction.finality).toBe("CONFIRMED");
    list = await view(member);
    expect(of(list, recovery)).toMatchObject({ ruleId: 1, active: true });
    expect(list.change).toMatchObject({ kind: "ADD_PASSKEY", passkeyId: recovery, signerCredentialId: member.passkey, transaction: { finality: "CONFIRMED" } });

    // Replace the first passkey, signed by the second.
    const replacement = await addPasskey(server.http, member, "OWNER");
    const rotate = async () => (await http(member.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: recovery, oldCredentialId: member.passkey, replacementCredentialId: replacement })).body.operation as AccountOperation;
    const first = await rotate();
    await check(member, first, "ADD", recovery, replacement);
    await submit(member, first);
    list = await view(member);
    expect(list.passkeys.filter((p) => p.ruleId !== null)).toHaveLength(3);
    expect(list.change).toMatchObject({ kind: "ADD_PASSKEY", passkeyId: replacement, signerCredentialId: recovery });

    const second = await rotate();
    await check(member, second, "REMOVE", recovery, member.passkey);
    // The same removal is refused by the client if the screen said another passkey was being removed.
    await expect(check(member, second, "REMOVE", recovery, replacement)).rejects.toThrow(/PAYLOAD_MISMATCH/);
    expect((await submit(member, second)).body.transaction.finality).toBe("CONFIRMED");

    // The removal ended the session.
    expect((await http(member.cookie, "GET", "/v1/account/passkeys")).status).toBe(401);
    const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, recovery));
    list = await view({ ...member, cookie: login.cookie! });
    expect(of(list, member.passkey)).toMatchObject({ ruleId: null, removed: true, active: false });
    expect(list.change).toMatchObject({ kind: "REMOVE_PASSKEY", passkeyId: member.passkey });
    // Current is the passkey this session signed in with, which is the one it will be asked for.
    expect([of(list, recovery).current, of(list, replacement)]).toMatchObject([true, { ruleId: 2, current: false }]);
    const owned = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, replacement));
    list = await view({ ...member, cookie: owned.cookie! });
    expect([of(list, replacement).current, of(list, recovery).current]).toEqual([true, false]);
  });

  it("has no request that removes the last passkey, or goes below two once there are two", async () => {
    const member = await deployed("Dee");
    const second = await addPasskey(server.http, member, "RECOVERY");
    const rotate = (signerCredentialId: string, oldCredentialId: string, replacementCredentialId: string) =>
      http(member.cookie, "POST", "/v1/account/rotation", { signerCredentialId, oldCredentialId, replacementCredentialId });
    const sent = chain.sent.length;
    // One passkey on chain: it cannot be replaced or removed, by itself or "signed by" one that is not on the account.
    expect((await rotate(member.passkey, member.passkey, second)).body.error.field).toBe("SELF_REMOVAL_REFUSED");
    expect((await rotate(second, member.passkey, second)).body.error.field).toBe("SELF_REMOVAL_REFUSED");
    expect((await rotate(second, member.passkey, await addPasskey(server.http, member, "OWNER"))).status).toBe(400);
    await submit(member, await prepareAdd(member, second));
    // Two on chain: every combination that could drop to one is refused.
    for (const [signer, old, replacement] of [[member.passkey, second, second], [second, member.passkey, member.passkey], [member.passkey, member.passkey, second]] as const) {
      expect((await rotate(signer, old, replacement)).status).toBe(400);
    }
    expect((await view(member)).passkeys.filter((p) => p.ruleId !== null)).toHaveLength(2);
    expect(chain.sent).toHaveLength(sent + 1);
  });

  it("does not send a change prepared before another one landed", async () => {
    const member = await deployed("Eve");
    const [second, third] = [await addPasskey(server.http, member, "RECOVERY"), await addPasskey(server.http, member, "RECOVERY")];
    const [one, two] = [await prepareAdd(member, second), await prepareAdd(member, third)];
    await submit(member, one);
    const sent = chain.sent.length;
    const late = await submit(member, two);
    expect(late.body.error).toMatchObject({ code: "REQUEST_INVALID", field: "PASSKEY_CHANGE_STALE" });
    expect(chain.sent).toHaveLength(sent);
    expect((await view(member)).passkeys.filter((p) => p.ruleId !== null)).toHaveLength(2);
  });

  it("shows an unknown change until it is settled by hash, without sending again", async () => {
    const member = await deployed("Cai");
    const recovery = await addPasskey(server.http, member, "RECOVERY");
    const operation = await prepareAdd(member, recovery);
    const earlier = await prepareAdd(member, recovery);
    chain.send = "DROP";
    expect((await submit(member, operation)).body.transaction.finality).toBe("UNKNOWN");
    chain.send = "ACCEPT";
    const sent = chain.sent.length;
    expect((await view(member)).change).toMatchObject({ kind: "ADD_PASSKEY", passkeyId: recovery, transaction: { finality: "UNKNOWN" } });
    expect(of(await view(member), recovery).ruleId).toBeNull();
    // Nothing else is prepared or sent while it is unknown.
    for (const reply of [
      await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery }),
      await submit(member, earlier),
    ]) expect(reply.body.error).toMatchObject({ code: "REQUEST_INVALID", field: "PASSKEY_CHANGE_UNRESOLVED" });
    expect(chain.sent).toHaveLength(sent);
    chain.offsetSeconds = 600; // Past the transaction's time bound: proven never included.
    expect((await view(member)).change).toMatchObject({ transaction: { finality: "FAILED" } });
    chain.offsetSeconds = 0;
    expect(chain.sent).toHaveLength(sent);
  });

  /** Holds the next simulation of `fn` until released. */
  function hold(fn: string, mode: string | undefined) {
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const held = new Promise<void>((done) => { reached = done; });
    chain.onSimulate = async (name, how) => {
      if (name !== fn || how !== mode) return;
      chain.onSimulate = null;
      reached();
      await gate;
    };
    return { held, release };
  }
  const onChain = async (member: Member) => (await view(member)).passkeys.filter((p) => p.ruleId !== null).map((p) => p.credentialId);
  const sends = () => chain.sent.length;
  const step = async (member: Member, signer: string, old: string, replacement: string) => (await http(member.cookie, "POST", "/v1/account/rotation",
    { signerCredentialId: signer, oldCredentialId: old, replacementCredentialId: replacement })).body.operation as AccountOperation;
  async function three(name: string) {
    const member = await deployed(name);
    const b = await addPasskey(server.http, member, "RECOVERY");
    await submit(member, await prepareAdd(member, b));
    const c = await addPasskey(server.http, member, "RECOVERY");
    await submit(member, await step(member, b, member.passkey, c));
    return { member, a: member.passkey, b, c };
  }
  const rulesOf = async (member: Member) => chain.contracts.get((await view(member)).smartAccount!)!;

  it("refuses a removal whose chain reads began before another removal landed", async () => {
    const { member, a, b, c } = await three("Fay");
    const first = await step(member, c, a, b); // Removes A.
    const gate = hold("remove_context_rule", "record");
    const second = step(member, c, b, a); // Removes B, read while A was still there.
    await gate.held;
    expect((await submit(member, first)).body.transaction.finality).toBe("CONFIRMED");
    gate.release();
    const late = await second; // Stored after the first had landed.
    // The first removal ended the session.
    const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, c));
    const again = { ...member, cookie: login.cookie! };
    const before = sends();
    expect((await submit(again, late)).body.error).toMatchObject({ field: "PASSKEY_CHANGE_STALE" });
    expect(sends()).toBe(before);
    expect(await onChain(again)).toEqual([b, c]);
  });
  it("refuses to add a passkey twice when the second was read before the first landed, or when its key already has a rule", async () => {
    const member = await deployed("Gil");
    const b = await addPasskey(server.http, member, "RECOVERY");
    const first = await prepareAdd(member, b);
    const gate = hold("add_context_rule", "record");
    const second = prepareAdd(member, b);
    await gate.held;
    await submit(member, first);
    gate.release();
    const before = sends();
    expect((await submit(member, await second)).body.error).toMatchObject({ field: "PASSKEY_CHANGE_STALE" });
    expect(sends()).toBe(before);
    expect((await rulesOf(member)).rules).toHaveLength(2);

    // A rule for the same key that arrived by other means: found by reading the chain again at submission.
    const c = await addPasskey(server.http, member, "RECOVERY");
    const operation = (await http(member.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: b, oldCredentialId: member.passkey, replacementCredentialId: c })).body.operation as AccountOperation;
    const account = await rulesOf(member);
    const key = Buffer.concat([Buffer.from((await view(member)).passkeys.find((p) => p.credentialId === c)!.publicKey, "base64url"), Buffer.from(c, "base64url")]);
    account.rules.push({ id: account.nextId++, name: "recovery", verifier: account.rules[0]!.verifier, keyData: key });
    expect((await submit(member, operation)).body.error).toMatchObject({ field: "CREDENTIAL_ALREADY_ON_CHAIN" });
    expect(sends()).toBe(before);
  });

  it("reads the rules again at submission and will not leave fewer than two", async () => {
    const { member, a, b, c } = await three("Hal");
    const operation = await step(member, b, a, c);
    const account = await rulesOf(member);
    account.rules = account.rules.filter((r) => r.id !== 2); // C's rule goes by other means.
    const before = sends();
    expect((await submit(member, operation)).body.error).toMatchObject({ field: "LAST_RULE_REFUSED" });
    expect(sends()).toBe(before);
    expect(await onChain(member)).toEqual([a, b]);
  });

  it("sends one change at a time across two server processes on one database", async () => {
    const member = await deployed("Ivy");
    const [b, c] = [await addPasskey(server.http, member, "RECOVERY"), await addPasskey(server.http, member, "RECOVERY")];
    const [one, two] = [await prepareAdd(member, b), await prepareAdd(member, c)];
    // Its own pool under another connection string, so nothing held in this process's memory is shared with the first.
    const url = new URL(db.url);
    url.searchParams.set("application_name", "second");
    const pool = createPool(url.href);
    const other = await startServer(pool, chain);
    const before = sends();
    const gate = hold("add_context_rule", "enforce"); // The sponsor's own simulation: checked, not yet journalled.
    const first = submit(member, one);
    await gate.held;
    const second = other.http(member.cookie, "POST", `/v1/account/operations/${two.operationId}/signature`,
      member.device.get(two.credentialId, two.signingPayload));
    await new Promise((done) => setTimeout(done, 500));
    gate.release();
    const replies = await Promise.all([first, second]);
    await other.app.close();
    await pool.end();
    expect(replies.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(sends()).toBe(before + 1);
    expect(await onChain(member)).toHaveLength(2);
  });

  it("puts no key on the list on the strength of a session, and offers only approved ones for adding", async () => {
    const member = await deployed("Jo");
    const attacker = new SoftwareAuthenticator(ORIGIN);
    const register = async (approval?: (challengeId: string, attestation: Attestation) => Assertion) => {
      const challenge = (await http(member.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" })).body;
      const attestation = attacker.register(challenge.publicKey);
      const body = { challengeId: challenge.challengeId, credential: { type: "REGISTRATION", ...attestation },
        ...(approval ? { approval: approval(challenge.challengeId, attestation) } : {}) };
      return { body, reply: await http(member.cookie, "POST", "/v1/account/passkeys", body), id: attestation.credentialId };
    };
    const own = { device: member.device, passkey: member.passkey };
    expect((await register()).reply.status).toBe(401);
    // Signed by the new key itself, or for another registration.
    expect((await register((challengeId, a) => approvalOf({ device: attacker, passkey: a.credentialId }, challengeId, a))).reply.status).toBe(401);
    expect((await register((challengeId, a) => approvalOf(own, challengeId, { ...a, credentialId: member.passkey }))).reply.status).toBe(401);
    expect((await view(member)).passkeys).toHaveLength(1);
    const good = await register((challengeId, a) => approvalOf(own, challengeId, a));
    expect(good.reply.status).toBe(200);
    expect((await http(member.cookie, "POST", "/v1/account/passkeys", good.body)).status).not.toBe(200); // Single use.
    expect(of(await view(member), good.id)).toMatchObject({ addable: true, removed: false });

    // One stored before approval was required.
    await db.pool.query("UPDATE credentials SET approved_by = NULL WHERE credential_id = $1", [good.id]);
    expect(of(await view(member), good.id)).toMatchObject({ addable: false, removed: false });
    const refused = await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: good.id });
    expect(refused.body.error).toMatchObject({ field: "CREDENTIAL_NOT_APPROVED" });
  });

  it("does not take a removed passkey back, and says so only when it knows", async () => {
    const { member, a, b, c } = await three("Kim");
    await submit(member, await step(member, b, a, c));
    const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, b));
    const again = { ...member, cookie: login.cookie!, passkey: b };
    // As when it was removed before the passkey's id was kept with the change.
    await db.pool.query("UPDATE operations SET subject = NULL WHERE user_id = $1", [member.userId]);
    expect(of(await view(again), a)).toMatchObject({ removed: true, addable: false });
    const replace = async () => (await http(again.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: b, oldCredentialId: c, replacementCredentialId: a })).body.error;
    expect(await replace()).toMatchObject({ field: "CREDENTIAL_REMOVED" });
    // With no record at all, as for rows from before this was kept.
    await db.pool.query("UPDATE credentials SET removed_at = NULL, approved_by = NULL WHERE credential_id = $1", [a]);
    expect(of(await view(again), a)).toMatchObject({ removed: false, addable: false });
    expect(await replace()).toMatchObject({ field: "CREDENTIAL_NOT_APPROVED" });
  });

  it.each([
    ["RETENTION_GAP", "APPLIED"], ["RETENTION_GAP", "NOT_APPLIED"], ["SEQUENCE_CONSUMED", "NOT_APPLIED"],
  ] as const)("settles a change stuck at %s from the account's rules (%s)", async (reason, outcome) => {
    const member = await deployed(`${reason} ${outcome}`);
    const b = await addPasskey(server.http, member, "RECOVERY");
    const operation = await prepareAdd(member, b);
    chain.send = "DROP";
    await submit(member, operation);
    chain.send = "ACCEPT";
    const sent = sends();
    if (outcome === "APPLIED") {
      const account = await rulesOf(member);
      const key = Buffer.concat([Buffer.from((await view(member)).passkeys.find((p) => p.credentialId === b)!.publicKey, "base64url"), Buffer.from(b, "base64url")]);
      account.rules.push({ id: account.nextId++, name: "recovery", verifier: account.rules[0]!.verifier, keyData: key });
    }
    // Still inside its time window: blocked, whatever the chain shows.
    expect((await view(member)).change).toMatchObject({ settledFromChain: null, transaction: { finality: "UNKNOWN" } });
    if (reason === "SEQUENCE_CONSUMED") chain.included.add(`another transaction ${member.userId}`);
    // The fixture's clock only moves forward, as the network's does.
    chain.offsetSeconds += reason === "RETENTION_GAP" ? 200_000 : 600;
    const list = await view(member);
    expect(list.change).toMatchObject({ settledFromChain: outcome, transaction: { finality: "UNKNOWN" } });
    expect(of(list, b).active).toBe(outcome === "APPLIED");
    expect((await db.pool.query("SELECT denial_code, state FROM executions WHERE id = $1", [list.change!.executionId])).rows[0]!.state).toBe("UNKNOWN");
    expect(sends()).toBe(sent);
    // No longer blocking: the next change can be prepared.
    const next = outcome === "APPLIED"
      ? await http(member.cookie, "POST", "/v1/account/rotation", { signerCredentialId: b, oldCredentialId: member.passkey, replacementCredentialId: await addPasskey(server.http, member, "OWNER") })
      : await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: b });
    expect(next.status).toBe(200);
  });

  /** A change sent and lost, so it stays unknown. The fixture's clock then moves past its time window. */
  async function stuck(name: string) {
    const member = await deployed(name);
    const b = await addPasskey(server.http, member, "RECOVERY");
    const operation = await prepareAdd(member, b);
    chain.send = "DROP";
    await submit(member, operation);
    chain.send = "ACCEPT";
    // Past what the RPC keeps, so the lookup cannot prove it was never included.
    chain.offsetSeconds += 200_000;
    return { member, b, operationId: operation.operationId };
  }

  it("settles an unknown addition stored without the passkey's id, and says when nothing can settle one", async () => {
    const legacy = await stuck("Lee");
    await db.pool.query("UPDATE operations SET subject = NULL WHERE id = $1", [legacy.operationId]);
    expect((await view(legacy.member)).change).toMatchObject({ settledFromChain: "NOT_APPLIED", cannotSettle: false });
    expect((await prepareAdd(legacy.member, legacy.b)).operationId).toBeTruthy();

    const unreadable = await stuck("Max");
    await db.pool.query("UPDATE operations SET approval = jsonb_set(approval, '{args}', '[]') WHERE id = $1", [unreadable.operationId]);
    expect((await view(unreadable.member)).change).toMatchObject({ settledFromChain: null, cannotSettle: true });
    const refused = await http(unreadable.member.cookie, "POST", "/v1/account/recovery",
      { signerCredentialId: unreadable.member.passkey, addCredentialId: unreadable.b });
    expect(refused.body.error).toMatchObject({ field: "PASSKEY_CHANGE_UNRESOLVED" });
  });

  it("does not settle from a read behind the ledger that passed the window", async () => {
    const { member } = await stuck("Ned");
    chain.readLag = 5;
    try {
      expect((await view(member)).change).toMatchObject({ settledFromChain: null, transaction: { finality: "UNKNOWN" } });
    } finally {
      chain.readLag = 0;
    }
    expect((await view(member)).change).toMatchObject({ settledFromChain: "NOT_APPLIED" });
  });

  it("does not add a passkey whose approver has since been replaced", async () => {
    const member = await deployed("Ola");
    const b = await addPasskey(server.http, member, "RECOVERY");
    await submit(member, await prepareAdd(member, b));
    const pending = await addPasskey(server.http, member, "RECOVERY"); // Approved by the first passkey.
    const c = await addPasskey(server.http, member, "OWNER", member.device, { device: member.device, passkey: b });
    await submit(member, await step(member, b, member.passkey, c));
    await submit(member, await step(member, b, member.passkey, c));
    const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, b));
    const again = { ...member, cookie: login.cookie! };
    expect(of(await view(again), pending)).toMatchObject({ addable: false, removed: false });
    const reply = await http(again.cookie, "POST", "/v1/account/rotation", { signerCredentialId: b, oldCredentialId: c, replacementCredentialId: pending });
    expect(reply.body.error).toMatchObject({ field: "CREDENTIAL_NOT_APPROVED" });
  });

  const registration = async (member: Member, approver: string) => {
    const challenge = (await http(member.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" })).body;
    const attestation = new SoftwareAuthenticator(ORIGIN).register(challenge.publicKey);
    return { challengeId: challenge.challengeId as string, credential: { type: "REGISTRATION" as const, ...attestation },
      approval: approvalOf({ device: member.device, passkey: approver }, challenge.challengeId, attestation) };
  };

  it("takes an approval only from a passkey with a rule now, and refuses when the chain cannot be read", async () => {
    const member = await deployed("Pia");
    const account = await rulesOf(member);
    const unread = await registration(member, member.passkey);
    chain.onSimulate = async (fn) => { if (fn === "get_context_rules_count") throw new Error("FIXTURE rpc down"); };
    try {
      expect((await http(member.cookie, "POST", "/v1/account/passkeys", unread)).status).not.toBe(200);
    } finally {
      chain.onSimulate = null;
    }
    const gone = await registration(member, member.passkey);
    const rules = account.rules;
    account.rules = []; // Removed by other means; the database still says it works.
    expect((await http(member.cookie, "POST", "/v1/account/passkeys", gone)).status).toBe(401);
    account.rules = rules;
    expect((await db.pool.query("SELECT 1 FROM credentials WHERE user_id = $1", [member.userId])).rowCount).toBe(1);
  });

  it("leaves a passkey that can never be added out of the exclusion list, and keeps the others", async () => {
    const member = await deployed("Quin");
    const [legacy, pending] = [await addPasskey(server.http, member, "RECOVERY"), await addPasskey(server.http, member, "RECOVERY")];
    await db.pool.query("UPDATE credentials SET approved_by = NULL WHERE credential_id = $1", [legacy]);
    const challenge = (await http(member.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" })).body;
    expect((challenge.publicKey.excludeCredentials as { id: string }[]).map((c) => c.id).sort()).toEqual([member.passkey, pending].sort());
  });

  it("answers at once while another change holds the lock, checking the signature before asking for it", async () => {
    const member = await deployed("Rae");
    const operation = await prepareAdd(member, await addPasskey(server.http, member, "RECOVERY"));
    const holder = await db.pool.connect();
    const lock = [`sync-stellar:passkey-change:${member.userId}`];
    const before = sends();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", lock);
      const forged = member.device.get(operation.credentialId, "bm90IHRoaXMgb25l");
      expect((await http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`, forged)).status).toBe(401);
      expect((await submit(member, operation)).body.error).toMatchObject({ field: "PASSKEY_CHANGE_UNRESOLVED" });
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", lock);
      holder.release();
    }
    expect(sends()).toBe(before);
    expect((await submit(member, operation)).body.transaction.finality).toBe("CONFIRMED");
  });

  it("says the server is busy, not that another change was sent, when no lock slot is free", async () => {
    const member = await deployed("Sam");
    const operation = await prepareAdd(member, await addPasskey(server.http, member, "RECOVERY"));
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const held = Array.from({ length: MAX_HELD_IF_FREE }, (_, i) => withAdvisoryLockIfFree(db.pool, `test:busy:${i}`, () => gate));
    const before = sends();
    try {
      const reply = await submit(member, operation);
      expect(reply.status).toBe(429);
      expect(reply.body.error).toMatchObject({ code: "RATE_LIMITED", field: "PASSKEY_SERVER_BUSY" });
    } finally {
      release();
      await Promise.all(held);
    }
    expect(sends()).toBe(before);
    expect((await submit(member, operation)).body.transaction.finality).toBe("CONFIRMED");
  });

  it("holds no more than a few lock sessions in one process", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const held = Array.from({ length: MAX_HELD_IF_FREE }, (_, i) => withAdvisoryLockIfFree(db.pool, `test:${i}`, () => gate));
    expect(await withAdvisoryLockIfFree(db.pool, "test:more", async () => 1)).toEqual({ free: false, reason: "SERVER" });
    release();
    await Promise.all(held);
    expect(await withAdvisoryLockIfFree(db.pool, "test:more", async () => 1)).toEqual({ free: true, value: 1 });
  });

  it("never shows one member anything of another's", async () => {
    const [alice, bob] = [await deployed("Alice"), await deployed("Bob")];
    const second = await addPasskey(server.http, alice, "RECOVERY");
    const operation = await prepareAdd(alice, second);
    await submit(alice, operation);
    const mine = await view(bob);
    expect(mine.passkeys.map((p) => p.credentialId)).toEqual([bob.passkey]);
    expect(mine.change).toBeNull();
    expect(mine.smartAccount).not.toBe((await view(alice)).smartAccount);
    expect(JSON.stringify(mine)).not.toContain(second);
    // Nor can one change another's: the operation is not found, and the passkey is not the actor's.
    const waiting = await addPasskey(server.http, alice, "RECOVERY");
    const hers = (await http(alice.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: alice.passkey, oldCredentialId: second, replacementCredentialId: waiting })).body.operation as AccountOperation;
    const sent = chain.sent.length;
    expect((await http(bob.cookie, "POST", `/v1/account/operations/${hers.operationId}/signature`, alice.device.get(alice.passkey, hers.signingPayload))).status).toBe(404);
    expect((await http(bob.cookie, "POST", "/v1/account/recovery", { signerCredentialId: bob.passkey, addCredentialId: waiting })).status).toBe(404);
    expect((await http(bob.cookie, "POST", "/v1/account/rotation", { signerCredentialId: alice.passkey, oldCredentialId: second, replacementCredentialId: waiting })).status).toBe(404);
    expect(chain.sent).toHaveLength(sent);
  });
});
