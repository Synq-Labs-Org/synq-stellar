/** Login-methods service, passkey step-up, sessions and completeProfile against real Postgres and WebAuthn. */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient } from "../../chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../domain/src/index.ts";
import { withTransaction, type Pool } from "../../ledger/src/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import {
  createIdentityService, createLoginMethodsService, emailKeys, hashToken, linkMethod,
  parseEmail, recordStepUp, signInWith, stepTarget, TESTNET_SMART_ACCOUNT, walletLookup,
} from "../src/index.ts";
import { Keypair } from "./sdk.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";

const ORIGIN = "http://localhost:5173";
const RP = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: Buffer.alloc(32, 3).toString("base64"),
  EMAIL_KEYS: `k1:${Buffer.alloc(32, 4).toString("base64")}`,
})!;
const client = createChainClient({ rpcUrl: "https://rpc.invalid", server: { getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }) } as never });

describe("login methods service", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let pool: Pool;
  let clock = Date.now();
  let invited: { userId: string; hash: string }[] = [];
  let inviteError: Error | null = null;

  const identity = (allowEmulator = true) => createIdentityService({
    pool, client, relyingParty: RP, ...TESTNET_SMART_ACCOUNT, allowEmulator, now: () => clock,
  });
  const methods = (opts: { allowEmulator?: boolean; keys?: typeof KEYS | null } = {}) => createLoginMethodsService({
    pool, client, relyingParty: RP, webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier,
    allowEmulator: opts.allowEmulator ?? true, keys: opts.keys === undefined ? KEYS : opts.keys,
    onInvited: async (userId, hash) => {
      if (inviteError) throw inviteError;
      invited.push({ userId, hash });
    },
    now: () => clock,
  });

  beforeAll(async () => { db = await temporaryDatabase(); pool = db.pool; });
  afterAll(() => db.drop());

  const makePasskeyUser = async (name = "Ada", withUsername?: string) => {
    const idSvc = identity(true);
    const device = new SoftwareAuthenticator(ORIGIN);
    const ch = await idSvc.challenge({ purpose: "REGISTER", displayName: name, ...(withUsername ? { username: withUsername } : {}) }, ORIGIN);
    const att = device.register(ch.publicKey);
    const session = await idSvc.verify({ challengeId: ch.challengeId, credential: { type: "REGISTRATION", ...att } }, ORIGIN);
    return { userId: session.user.id, token: session.token, holder: { userId: session.user.id, hash: hashToken(session.token) }, device, passkey: att.credentialId };
  };

  const makeEmailUser = async (address = `member-${randomUUID().slice(0, 8)}@example.com`) => {
    const parsed = parseEmail(address);
    const lookup = KEYS.lookup(parsed);
    const sealed = KEYS.seal(parsed.deliver, "address");
    const { userId } = await withTransaction(pool, (c) => signInWith(c, { kind: "EMAIL", lookup, sealed }, client.network.networkId, async () => {}));
    const session = await identity(true).sessions.issue(userId, { method: "EMAIL", platform: "Web" });
    return { userId, token: session.token, holder: { userId, hash: hashToken(session.token) }, address: parsed.deliver, lookup, sealed };
  };

  it("views masked email, wallets, working passkeys and confirmWith, and handles keys=null", async () => {
    const m = methods();
    const user = await makeEmailUser("alice@example.com");
    expect(await m.view(user.userId)).toMatchObject({
      email: { masked: "a…@example.com" },
      wallets: [],
      passkeys: 0,
      confirmWith: ["EMAIL"],
    });
    expect((await methods({ keys: null }).view(user.userId)).email?.masked).toBe("…");

    const kp = Keypair.random();
    await withTransaction(pool, async (c) => {
      await recordStepUp(c, user.userId, user.holder.hash, { action: "LINK_WALLET", target: stepTarget("LINK_WALLET", kp.publicKey()) }, "EMAIL");
      await linkMethod(c, user.userId, user.holder.hash, { kind: "WALLET", lookup: walletLookup(client.network.networkId, "1", kp.publicKey()), address: kp.publicKey() });
    });
    expect(await m.view(user.userId)).toMatchObject({
      email: { masked: "a…@example.com" },
      wallets: [{ address: kp.publicKey() }],
      passkeys: 0,
      confirmWith: ["WALLET"],
    });
  });

  it("removes methods with step-up, queues METHOD_REMOVED notice, refuses last method and foreign ids", async () => {
    const m = methods();
    const user = await makeEmailUser();
    const other = await makeEmailUser();
    const kp = Keypair.random();
    await withTransaction(pool, async (c) => {
      await recordStepUp(c, user.userId, user.holder.hash, { action: "LINK_WALLET", target: stepTarget("LINK_WALLET", kp.publicKey()) }, "EMAIL");
      await linkMethod(c, user.userId, user.holder.hash, { kind: "WALLET", lookup: walletLookup(client.network.networkId, "1", kp.publicKey()), address: kp.publicKey() });
    });
    const view = await m.view(user.userId);
    const walletId = view.wallets[0]!.id;
    const emailId = view.email!.id;

    // Foreign and missing id return identical RESOURCE_NOT_FOUND.
    await expect(m.remove(other.holder, walletId)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(m.remove(other.holder, randomUUID())).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const beforeOutbox = (await pool.query("SELECT count(*)::int n FROM email_outbox WHERE template = 'METHOD_REMOVED'")).rows[0].n;
    await withTransaction(pool, (c) => recordStepUp(c, user.userId, user.holder.hash, { action: "REMOVE_METHOD", target: stepTarget("REMOVE_METHOD", walletId) }, "WALLET"));
    const afterRemove = await m.remove(user.holder, walletId);
    expect(afterRemove.wallets).toHaveLength(0);
    expect((await pool.query("SELECT count(*)::int n FROM email_outbox WHERE template = 'METHOD_REMOVED'")).rows[0].n).toBe(beforeOutbox + 1);

    // Removing last way in is refused.
    await withTransaction(pool, (c) => recordStepUp(c, user.userId, user.holder.hash, { action: "REMOVE_METHOD", target: stepTarget("REMOVE_METHOD", emailId) }, "EMAIL"));
    await expect(m.remove(user.holder, emailId)).rejects.toMatchObject({ code: "LAST_LOGIN_METHOD" });
  });

  it("verifies passkey step-up with user/session/action/target binding, UV, single use, expiry and emulator rules", async () => {
    const m = methods();
    const alice = await makePasskeyUser("Alice");
    const bob = await makePasskeyUser("Bob");
    const emailAddr = `new-${randomUUID().slice(0, 8)}@example.com`;
    const step = { action: "LINK_EMAIL" as const, target: emailAddr };

    const ch = await m.stepUpChallenge(alice.holder, ORIGIN, step);
    const challenge = String(ch.publicKey.challenge);

    // Foreign member and different session cannot consume Alice's challenge.
    await expect(m.stepUpVerify(bob.holder, ORIGIN, { challengeId: ch.challengeId, credential: { type: "ASSERTION", ...bob.device.get(bob.passkey, challenge) } }))
      .rejects.toMatchObject({ detail: { reason: "CHALLENGE_UNKNOWN" } });
    const otherSession = await identity(true).sessions.issue(alice.userId, { method: "PASSKEY" });
    await expect(m.stepUpVerify({ userId: alice.userId, hash: hashToken(otherSession.token) }, ORIGIN, { challengeId: ch.challengeId, credential: { type: "ASSERTION", ...alice.device.get(alice.passkey, challenge) } }))
      .rejects.toMatchObject({ detail: { reason: "CHALLENGE_UNKNOWN" } });

    // Emulator refused when allowEmulator=false.
    const strict = methods({ allowEmulator: false });
    const strictCh = await strict.stepUpChallenge(alice.holder, ORIGIN, step);
    await expect(strict.stepUpVerify(alice.holder, ORIGIN, { challengeId: strictCh.challengeId, credential: { type: "ASSERTION", ...alice.device.get(alice.passkey, String(strictCh.publicKey.challenge)) } }))
      .rejects.toMatchObject({ detail: { reason: "EMULATOR_REFUSED" } });

    // Missing UV refused.
    const uvCh = await m.stepUpChallenge(alice.holder, ORIGIN, step);
    await expect(m.stepUpVerify(alice.holder, ORIGIN, { challengeId: uvCh.challengeId, credential: { type: "ASSERTION", ...alice.device.get(alice.passkey, String(uvCh.publicKey.challenge), { flags: 0x01 }) } }))
      .rejects.toMatchObject({ detail: { reason: "USER_VERIFICATION_MISSING" } });

    // Expired challenge refused.
    const expCh = await m.stepUpChallenge(alice.holder, ORIGIN, step);
    clock += 301_000;
    await expect(m.stepUpVerify(alice.holder, ORIGIN, { challengeId: expCh.challengeId, credential: { type: "ASSERTION", ...alice.device.get(alice.passkey, String(expCh.publicKey.challenge)) } }))
      .rejects.toMatchObject({ detail: { reason: "CHALLENGE_EXPIRED" } });
    clock = Date.now();

    // Inactive passkey refused.
    const inactiveId = `inactive-${randomUUID()}`;
    await pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role, revoked_at) VALUES ($1,$2,$3,'EMULATOR','OWNER',now())", [inactiveId, alice.userId, Buffer.alloc(65, 4)]);
    const inCh = await m.stepUpChallenge(alice.holder, ORIGIN, step);
    await expect(m.stepUpVerify(alice.holder, ORIGIN, { challengeId: inCh.challengeId, credential: { type: "ASSERTION", ...alice.device.get(alice.passkey, String(inCh.publicKey.challenge)), credentialId: inactiveId } }))
      .rejects.toMatchObject({ detail: { reason: "CREDENTIAL_UNKNOWN" } });

    // 20 concurrent valid uses: exactly 1 wins.
    const assertion = alice.device.get(alice.passkey, challenge);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () =>
      m.stepUpVerify(alice.holder, ORIGIN, { challengeId: ch.challengeId, credential: { type: "ASSERTION", ...assertion } })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rows = await pool.query("SELECT action, target, proof FROM step_ups WHERE user_id = $1 AND session_hash = $2", [alice.userId, alice.holder.hash]);
    expect(rows.rows).toEqual([{ action: "LINK_EMAIL", target: stepTarget("LINK_EMAIL", KEYS.lookup(parseEmail(emailAddr))), proof: "PASSKEY" }]);

    // Email-only member cannot request passkey step-up.
    const emailOnly = await makeEmailUser();
    await expect(m.stepUpChallenge(emailOnly.holder, ORIGIN, { action: "FIRST_PASSKEY", target: "" }))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("lists own sessions, ends only own sessions, and records SIGNED_OUT_EVERYWHERE", async () => {
    const m = methods();
    const alice = await makeEmailUser();
    const bob = await makeEmailUser();
    const second = await identity(true).sessions.issue(alice.userId, { method: "EMAIL", platform: "iOS" });
    const list = await m.sessions(alice.holder);
    expect(list.sessions).toHaveLength(2);
    expect(list.sessions.filter((s) => s.current)).toHaveLength(1);
    const otherId = list.sessions.find((s) => !s.current)!.id;

    // Foreign and missing id return identical RESOURCE_NOT_FOUND.
    await expect(m.endSession(bob.holder, otherId)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(m.endSession(bob.holder, randomUUID())).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(m.endSession(bob.holder, "not-a-uuid")).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    await m.endSession(alice.holder, otherId);
    expect(await identity(true).resolveSession(second.token)).toBeNull();
    await expect(m.endSession(alice.holder, otherId)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    await m.endAllSessions(alice.userId);
    expect(await identity(true).resolveSession(alice.token)).toBeNull();
    expect((await pool.query("SELECT event FROM login_method_events WHERE user_id = $1 AND event = 'SIGNED_OUT_EVERYWHERE'", [alice.userId])).rowCount).toBe(1);
  });

  it("completes profile once with username rules, holds, concurrency, and non-fatal invite", async () => {
    const m = methods();
    const user = await makeEmailUser();
    const other = await makeEmailUser();
    const taken = await makePasskeyUser("Taken", "taken_name_1");
    expect(taken.userId).toBeTruthy();

    await expect(m.completeProfile(user.userId, { username: "admin", displayName: "Nope" })).rejects.toMatchObject({ code: "USERNAME_RESERVED" });
    for (const displayName of ["Sync Support", "Ѕync", "  S y n c "]) {
      await expect(m.completeProfile(user.userId, { username: "kept_name_1", displayName })).rejects.toMatchObject({ code: "DISPLAY_NAME_RESERVED" });
    }
    expect((await pool.query("SELECT username, display_name FROM users WHERE id = $1", [user.userId])).rows).toEqual([{ username: null, display_name: "New member" }]);
    await expect(m.completeProfile(user.userId, { username: "x", displayName: "Nope" })).rejects.toMatchObject({ code: "USERNAME_INVALID" });
    await expect(m.completeProfile(user.userId, { username: "taken_name_1", displayName: "Nope" })).rejects.toMatchObject({ code: "USERNAME_TAKEN" });

    // Held username cannot be claimed.
    await pool.query("INSERT INTO username_holds (username, challenge_id, address_hash, expires_at) VALUES ('held_name_9', $1, $2, now() + interval '5 minutes')", [randomUUID(), sha("ip")]);
    await expect(m.completeProfile(user.userId, { username: "held_name_9", displayName: "Nope" })).rejects.toMatchObject({ code: "USERNAME_TAKEN" });

    // Failing invite must not undo username/display name.
    invited = [];
    inviteError = new Error("invite failed");
    const inviteToken = "tok_123456789012345678901234567890";
    await m.completeProfile(user.userId, { username: "fresh_user_1", displayName: "Fresh Name", invite: inviteToken });
    inviteError = null;
    expect((await pool.query("SELECT username, display_name FROM users WHERE id = $1", [user.userId])).rows[0])
      .toEqual({ username: "fresh_user_1", display_name: "Fresh Name" });

    // Repeating is refused with nothing changed.
    await expect(m.completeProfile(user.userId, { username: "another_name", displayName: "Changed" })).rejects.toMatchObject({ code: "USERNAME_ALREADY_SET" });
    expect((await pool.query("SELECT username, display_name FROM users WHERE id = $1", [user.userId])).rows[0])
      .toEqual({ username: "fresh_user_1", display_name: "Fresh Name" });

    // Concurrent calls for the same username: only 1 wins.
    const a = await makeEmailUser();
    const b = await makeEmailUser();
    const race = await Promise.allSettled([
      m.completeProfile(a.userId, { username: "race_name_7", displayName: "A", invite: inviteToken }),
      m.completeProfile(b.userId, { username: "race_name_7", displayName: "B" }),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = race[0]!.status === "fulfilled" ? a.userId : b.userId;
    if (winner === a.userId) expect(invited).toEqual([{ userId: a.userId, hash: sha(inviteToken) }]);
    expect(other.userId).toBeTruthy();
  });
});
