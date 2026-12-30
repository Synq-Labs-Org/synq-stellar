/** HTTP tests for login methods, passkey step-up, sessions, logout-all and completeProfile. */
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailKeys, parseEmail, recordStepUp, signInWith, stepTarget } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { composePorts } from "../src/compose.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { ORIGIN, testServer } from "./support.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: Buffer.alloc(32, 9).toString("base64"),
  EMAIL_KEYS: `k1:${Buffer.alloc(32, 10).toString("base64")}`,
})!;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: FastifyInstance;
let chain: LocalChain;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  const composed = composePorts({ pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, allowEmulator: true, email: { keys: KEYS }, walletLogin: true });
  app = await testServer(db.pool, { ports: composed.ports });
});

afterAll(async () => {
  await app.close();
  await db.drop();
});

const req = (method: "GET" | "POST" | "DELETE", url: string, token: string | null, body?: unknown) =>
  app.inject({
    method, url,
    headers: {
      ...(token ? { cookie: `sync_session=${token}` } : {}),
      ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

const newEmailSession = async (emailText: string) => {
  const email = parseEmail(emailText);
  const { userId } = await withTransaction(db.pool, (c) => signInWith(c, { kind: "EMAIL", lookup: KEYS.lookup(email), sealed: KEYS.seal(email.deliver, "address") }, chain.client().network.networkId, async () => {}));
  const token = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
  await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method, platform) VALUES ($1,$2,now()+interval '1 hour','EMAIL','Web')", [sha(token), userId]);
  return { userId, token, hash: sha(token) };
};

const newPasskeyMember = async (name: string) => {
  const device = new SoftwareAuthenticator(ORIGIN);
  const ch = await req("POST", "/v1/auth/challenge", null, { purpose: "REGISTER", displayName: name });
  const att = device.register(ch.json().publicKey);
  const v = await req("POST", "/v1/auth/verify", null, { challengeId: ch.json().challengeId, credential: { type: "REGISTRATION", ...att } });
  const cookie = String(v.headers["set-cookie"]).split(";")[0]!;
  const token = cookie.slice(cookie.indexOf("=") + 1);
  return { userId: v.json().user.id as string, token, hash: sha(token), device, passkey: att.credentialId };
};

describe("login methods HTTP routes", () => {
  it("lists methods, enforces IDOR identically on removeLoginMethod and endSession, and blocks removing last method", async () => {
    const alice = await newEmailSession("alice.methods@example.com");
    const bob = await newEmailSession("bob.methods@example.com");

    const view = await req("GET", "/v1/me/login-methods", alice.token);
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ email: { masked: "a…@example.com" }, wallets: [], passkeys: 0, confirmWith: ["EMAIL"] });
    const emailId = view.json().email.id as string;

    // IDOR: foreign id and missing id return identical 404 RESOURCE_NOT_FOUND.
    const foreignDel = await req("DELETE", `/v1/me/login-methods/${emailId}`, bob.token, {});
    const missingDel = await req("DELETE", `/v1/me/login-methods/${randomUUID()}`, bob.token, {});
    expect([foreignDel.statusCode, foreignDel.json().error.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
    expect([missingDel.statusCode, missingDel.json().error.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);

    // Last way in cannot be removed.
    await withTransaction(db.pool, (c) => recordStepUp(c, alice.userId, alice.hash, { action: "REMOVE_METHOD", target: stepTarget("REMOVE_METHOD", emailId) }, "EMAIL"));
    const last = await req("DELETE", `/v1/me/login-methods/${emailId}`, alice.token, {});
    expect([last.statusCode, last.json().error.code]).toEqual([409, "LAST_LOGIN_METHOD"]);

    // Sessions list and endSession IDOR.
    const sList = await req("GET", "/v1/me/sessions", alice.token);
    expect(sList.statusCode).toBe(200);
    expect(sList.json().sessions).toHaveLength(1);
    const aliceSessionId = sList.json().sessions[0].id as string;
    const fEnd = await req("DELETE", `/v1/me/sessions/${aliceSessionId}`, bob.token, {});
    const mEnd = await req("DELETE", `/v1/me/sessions/${randomUUID()}`, bob.token, {});
    expect([fEnd.statusCode, fEnd.json().error.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
    expect([mEnd.statusCode, mEnd.json().error.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);

    // Logout everywhere ends all sessions and records SIGNED_OUT_EVERYWHERE.
    const out = await req("POST", "/v1/auth/logout-all", alice.token, {});
    expect(out.statusCode).toBe(200);
    expect((await req("GET", "/v1/me/sessions", alice.token)).statusCode).toBe(401);
    expect((await db.pool.query("SELECT event FROM login_method_events WHERE user_id = $1 AND event = 'SIGNED_OUT_EVERYWHERE'", [alice.userId])).rowCount).toBe(1);
  });

  it("supports passkey step-up over HTTP and rejects stale email step-up after passkey exists", async () => {
    const member = await newPasskeyMember("Priya");
    const targetEmail = `linked-${randomUUID().slice(0, 8)}@example.com`;
    const ch = await req("POST", "/v1/auth/step-up/challenge", member.token, { step: { action: "LINK_EMAIL", target: targetEmail } });
    expect(ch.statusCode).toBe(200);
    const assertion = member.device.get(member.passkey, String(ch.json().publicKey.challenge));
    const v = await req("POST", "/v1/auth/step-up/verify", member.token, { challengeId: ch.json().challengeId, credential: { type: "ASSERTION", ...assertion } });
    expect(v.statusCode).toBe(200);
    // Replay fails.
    const replay = await req("POST", "/v1/auth/step-up/verify", member.token, { challengeId: ch.json().challengeId, credential: { type: "ASSERTION", ...assertion } });
    expect(replay.statusCode).toBe(401);

    // Give member an email row and insert an EMAIL step-up; verify REMOVE_METHOD refuses the EMAIL proof because member has a passkey!
    const email = parseEmail(`priya-${randomUUID().slice(0, 8)}@example.com`);
    const emailMethodId = randomUUID();
    await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES ($1,$2,'EMAIL',$3,$4)",
      [emailMethodId, member.userId, KEYS.lookup(email), KEYS.seal(email.deliver, "address")]);
    await db.pool.query("INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'REMOVE_METHOD',$4,'EMAIL',now()+interval '5 minutes')",
      [randomUUID(), member.userId, member.hash, stepTarget("REMOVE_METHOD", emailMethodId)]);
    const denied = await req("DELETE", `/v1/me/login-methods/${emailMethodId}`, member.token, {});
    expect([denied.statusCode, denied.json().error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);
  });

  it("completes profile once over HTTP and sends invite contact request without undoing the name on invite failure", async () => {
    const inviter = await newPasskeyMember("Inviter");
    const link = await req("POST", "/v1/me/invite-link", inviter.token, {});
    expect(link.statusCode).toBe(200);
    const inviteToken = link.json().token as string;

    const newcomer = await newEmailSession("newcomer.profile@example.com");
    const done = await req("POST", "/v1/me/profile", newcomer.token, { username: "newcomer_01", displayName: "Newcomer", invite: inviteToken });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ username: "newcomer_01", displayName: "Newcomer" });
    expect((await db.pool.query("SELECT 1 FROM contact_requests WHERE sender = $1 AND recipient = $2", [newcomer.userId, inviter.userId])).rowCount).toBe(1);

    // Repeating is refused.
    const again = await req("POST", "/v1/me/profile", newcomer.token, { username: "newcomer_02", displayName: "Changed" });
    expect([again.statusCode, again.json().error.code]).toEqual([409, "USERNAME_ALREADY_SET"]);

    // Bad invite token still saves username and display name.
    const other = await newEmailSession("other.profile@example.com");
    const badInvite = await req("POST", "/v1/me/profile", other.token, { username: "other_user_01", displayName: "Other", invite: "A".repeat(43) });
    expect(badInvite.statusCode).toBe(200);
    expect(badInvite.json()).toMatchObject({ username: "other_user_01", displayName: "Other" });
  });
});
