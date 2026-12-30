/**
 * The one proof a sign-in leaves behind: signing up or in by email code or outside wallet confirms this session's first
 * passkey, and nothing else, for a member who has never had a passkey or an account. Including the ways to abuse it.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, outboxUse, sep53Hash, stepTarget, STEP_TTL_SECONDS } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { composePorts } from "../src/compose.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../tests/integration/identity-api/support.ts";
import { ORIGIN, testServer } from "./support.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"),
  EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}`,
})!;
const TARGET = stepTarget("FIRST_PASSKEY", "");

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: FastifyInstance;
let chain: LocalChain;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  const composed = composePorts({ pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, email: { keys: KEYS }, poll: { attempts: 2, intervalMs: 1 } });
  app = await testServer(db.pool, { ports: composed.ports });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

type Jar = Map<string, string>;
const keep = (jar: Jar, res: { headers: Record<string, unknown> }) => {
  const raw = res.headers["set-cookie"];
  for (const entry of Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []) {
    const [pair] = String(entry).split(";");
    const eq = pair!.indexOf("=");
    if (eq > 0) jar.set(pair!.slice(0, eq), pair!.slice(eq + 1));
  }
};
const req = async (jar: Jar, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) => {
  const res = await app.inject({
    method, url,
    headers: {
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
      ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  keep(jar, res);
  return res;
};

interface Member { jar: Jar; userId: string; session: string }
const signedIn = (jar: Jar, res: { statusCode: number; json: () => { session: { user: { id: string } } } }): Member => {
  expect(res.statusCode).toBe(200);
  return { jar, userId: res.json().session.user.id, session: sha(jar.get("sync_session")!) };
};

const address = () => `first-${randomUUID().slice(0, 12)}@example.com`;
async function byEmail(email = address()): Promise<Member> {
  const jar: Jar = new Map();
  await req(jar, "GET", "/v1/auth/options");
  // One code a minute to one address: the second tab of a test does not wait for it.
  await db.pool.query("TRUNCATE login_usage");
  const started = await req(jar, "POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email });
  expect(started.statusCode).toBe(200);
  const { challengeId } = started.json() as { challengeId: string };
  const { rows } = await db.pool.query<{ id: string; sealed: string }>(
    "SELECT id, sealed FROM email_outbox WHERE challenge_id = $1 AND template = 'CODE' ORDER BY generation DESC LIMIT 1", [challengeId]);
  const { code } = JSON.parse(KEYS.open(rows[0]!.sealed, outboxUse(rows[0]!.id))) as { code: string };
  return signedIn(jar, await req(jar, "POST", "/v1/auth/email/verify", { challengeId, code }));
}

const signature = (kp: Keypair, payload: string) => Buffer.from(kp.sign(sep53Hash(payload))).toString("base64");
async function byWallet(kp = Keypair.random()): Promise<Member> {
  const jar: Jar = new Map();
  await req(jar, "GET", "/v1/auth/options");
  const ch = await req(jar, "POST", "/v1/auth/wallet/challenge", { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
  return signedIn(jar, await req(jar, "POST", "/v1/auth/wallet/verify", { challengeId: ch.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signature(kp, ch.json().payload) }));
}

const proofs = async (userId: string) => (await db.pool.query<{ action: string; target: string; proof: string; session_hash: string; used: boolean; seconds: number }>(
  `SELECT action, target, proof, session_hash, used_at IS NOT NULL AS used, round(extract(epoch FROM expires_at - clock_timestamp()))::int AS seconds
     FROM step_ups WHERE user_id = $1 ORDER BY expires_at`, [userId])).rows;
const passkeys = async (userId: string) => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM credentials WHERE user_id = $1", [userId])).rows[0]!.n;
const ready = async (jar: Jar) => (await req(jar, "GET", "/v1/me/login-methods")).json().firstPasskeyReady as boolean;
const expire = (userId: string) => db.pool.query("UPDATE step_ups SET expires_at = clock_timestamp() - interval '1 second' WHERE user_id = $1", [userId]);
const chainUse = async () => ({
  sent: chain.sent.length,
  executions: (await db.pool.query("SELECT 1 FROM executions")).rowCount,
  grants: (await db.pool.query("SELECT 1 FROM activation_grants")).rowCount,
});

/** A registration made on a device and ready to send, the way the browser does it. */
async function registration(jar: Jar, device = new SoftwareAuthenticator(ORIGIN)) {
  const ch = await req(jar, "POST", "/v1/account/passkeys/challenge", { role: "OWNER" });
  expect(ch.statusCode).toBe(200);
  return { challengeId: ch.json().challengeId as string, credential: { type: "REGISTRATION" as const, ...device.register(ch.json().publicKey) } };
}
const enrol = async (jar: Jar) => req(jar, "POST", "/v1/account/passkeys", await registration(jar));
const refusedForConfirmation = (res: { statusCode: number; json: () => { error: { code: string } } }) => {
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("CONFIRMATION_REQUIRED");
};

describe("the proof a sign-up leaves for the first passkey", () => {
  it("is one FIRST_PASSKEY proof for that session, five minutes long, and signing up uses nothing on the ledger", async () => {
    const before = await chainUse();
    for (const [member, proof] of [[await byEmail(), "EMAIL"], [await byWallet(), "WALLET"]] as const) {
      const rows = await proofs(member.userId);
      expect(rows).toEqual([{ action: "FIRST_PASSKEY", target: TARGET, proof, session_hash: member.session, used: false, seconds: expect.any(Number) }]);
      expect(rows[0]!.seconds).toBeGreaterThan(STEP_TTL_SECONDS - 10);
      expect(rows[0]!.seconds).toBeLessThanOrEqual(STEP_TTL_SECONDS);
      expect(await ready(member.jar)).toBe(true);
      expect((await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [member.userId])).rows[0]!.smart_account).toBeNull();
    }
    expect(await chainUse()).toEqual(before);
  });

  it("survives choosing a name, adds the first passkey with no second confirmation, and is then used up", async () => {
    const member = await byEmail();
    const session = member.jar.get("sync_session");
    expect((await req(member.jar, "POST", "/v1/me/profile", { username: `ada_${randomUUID().slice(0, 8)}`, displayName: "Ada" })).statusCode).toBe(200);
    expect(member.jar.get("sync_session")).toBe(session);
    const made = await enrol(member.jar);
    expect(made.statusCode).toBe(200);
    expect(made.json()).toMatchObject({ role: "OWNER", active: true });
    expect((await proofs(member.userId)).map((p) => p.used)).toEqual([true]);
    expect(await ready(member.jar)).toBe(false);
    // The session alone puts no second key on the account.
    expect((await enrol(member.jar)).statusCode).toBe(401);
    expect(await passkeys(member.userId)).toBe(1);
  });

  it("confirms nothing but the first passkey", async () => {
    const member = await byEmail();
    const other = Keypair.random();
    const ch = await req(member.jar, "POST", "/v1/auth/wallet/challenge", { purpose: "LINK", address: other.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    refusedForConfirmation(await req(member.jar, "POST", "/v1/auth/wallet/verify", { challengeId: ch.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signature(other, ch.json().payload) }));
    // The same session, asked to change the email address: refused before any code is sent.
    const change = await req(member.jar, "POST", "/v1/auth/email/start", { purpose: "CHANGE", email: address() });
    refusedForConfirmation(change);
    expect((await proofs(member.userId)).map((p) => [p.action, p.used])).toEqual([["FIRST_PASSKEY", false]]);
  });

  it("belongs to the session that signed in: another session of the same member, or another member, gets nothing from it", async () => {
    const email = address();
    const first = await byEmail(email);
    // A session that carries no proof of its own, as a stolen or older one would be.
    const token = randomBytes(32).toString("base64url");
    await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1,$2,now()+interval '1 hour','EMAIL')", [sha(token), first.userId]);
    const bare: Jar = new Map([["sync_session", token]]);
    expect(await ready(bare)).toBe(false);
    refusedForConfirmation(await enrol(bare));
    const stranger = await byEmail();
    await expire(stranger.userId);
    refusedForConfirmation(await enrol(stranger.jar));
    expect(await passkeys(first.userId)).toBe(0);
    expect(await passkeys(stranger.userId)).toBe(0);
  });

  it("is gone after five minutes, and then a new confirmation is needed", async () => {
    const member = await byWallet();
    await expire(member.userId);
    expect(await ready(member.jar)).toBe(false);
    refusedForConfirmation(await enrol(member.jar));
    expect(await passkeys(member.userId)).toBe(0);
  });

  it("gives one passkey when two tabs press at once, whether they share a session or signed in separately", async () => {
    for (const separate of [false, true]) {
      const email = address();
      const a = await byEmail(email);
      const b = separate ? await byEmail(email) : a;
      expect((await proofs(a.userId)).length).toBe(separate ? 2 : 1);
      const [one, two] = [await registration(a.jar), await registration(b.jar)];
      const answers = await Promise.all([req(a.jar, "POST", "/v1/account/passkeys", one), req(b.jar, "POST", "/v1/account/passkeys", two)]);
      expect(answers.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(await passkeys(a.userId)).toBe(1);
      expect((await proofs(a.userId)).filter((p) => p.used)).toHaveLength(1);
    }
  });

  it("is not recorded for a member who has, or ever had, a passkey, and an unused one is worth nothing afterwards", async () => {
    const email = address();
    const first = await byEmail(email);
    const second = await byEmail(email);
    expect((await enrol(first.jar)).statusCode).toBe(200);
    // The other session's proof was never spent.
    expect((await proofs(first.userId)).filter((p) => !p.used)).toHaveLength(1);
    expect(await ready(second.jar)).toBe(false);
    expect((await enrol(second.jar)).statusCode).toBe(401);
    const count = (await proofs(first.userId)).length;
    await byEmail(email);
    expect((await proofs(first.userId)).length).toBe(count);

    // Removed is not the same as never made.
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE user_id = $1", [first.userId]);
    const after = await byEmail(email);
    expect((await proofs(first.userId)).length).toBe(count);
    expect(await ready(after.jar)).toBe(false);
    expect(await ready(second.jar)).toBe(false);
  });

  it("is not recorded for a member with an account, and email cannot confirm anything about its keys", async () => {
    const email = address();
    const member = await byEmail(email);
    await db.pool.query("DELETE FROM step_ups WHERE user_id = $1", [member.userId]);
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [member.userId, `C${"A".repeat(55)}`]);
    const again = await byEmail(email);
    expect(await proofs(member.userId)).toEqual([]);
    expect(await ready(again.jar)).toBe(false);
    const step = await req(again.jar, "POST", "/v1/auth/email/start", { purpose: "STEP_UP", step: { action: "FIRST_PASSKEY", target: "" } });
    expect(step.statusCode).not.toBe(200);
    expect(await passkeys(member.userId)).toBe(0);
  });

  it("loses its worth when a wallet is linked after an email sign-up", async () => {
    const member = await byEmail();
    await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)", [randomUUID(), member.userId, sha(randomUUID()), Keypair.random().publicKey()]);
    expect(await ready(member.jar)).toBe(false);
    refusedForConfirmation(await enrol(member.jar));
  });

  it("does not let an email sign-in stand in for the wallet of a member who has one linked", async () => {
    const email = address();
    const member = await byEmail(email);
    await db.pool.query("DELETE FROM step_ups WHERE user_id = $1", [member.userId]);
    const kp = Keypair.random();
    await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)", [randomUUID(), member.userId, sha(randomUUID()), kp.publicKey()]);
    const again = await byEmail(email);
    expect(await proofs(member.userId)).toEqual([]);
    expect(await ready(again.jar)).toBe(false);
    refusedForConfirmation(await enrol(again.jar));
  });

  it("is not recorded by signing up with a passkey", async () => {
    const jar: Jar = new Map();
    const device = new SoftwareAuthenticator(ORIGIN);
    const ch = await req(jar, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "Key", username: `key_${randomUUID().slice(0, 8)}` });
    const made = await req(jar, "POST", "/v1/auth/verify", { challengeId: ch.json().challengeId, credential: { type: "REGISTRATION", ...device.register(ch.json().publicKey) } });
    expect(made.statusCode).toBe(200);
    expect(await proofs(made.json().user.id)).toEqual([]);
    expect(await ready(jar)).toBe(false);
  });
});
