/** Codes, tries, provider trouble and the daily cap, over HTTP on a real database. Mail is a double: nothing is sent. */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { createEmailOutboxWorker } from "../../../apps/api/src/sign-in/email/outbox.ts";
import { resendAdapter } from "../../../apps/api/src/sign-in/email/provider.ts";
import { RESEND_WEBHOOK_PATH } from "../../../apps/api/src/sign-in/email/webhook.ts";
import { ORIGIN, testServer } from "../../../apps/api/test/support.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { createPool, type Pool } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { LocalChain } from "../identity-api/local-chain.ts";
import { browser, emailSignIn, mailedCode, testEmailKeys, wrongOf } from "./case-support.ts";

type Server = Awaited<ReturnType<typeof testServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const keys = testEmailKeys();
const chain = new LocalChain();
const SECRET = `whsec_${randomBytes(24).toString("base64")}`;
const roomy = { startsPerIp5Min: 1000, startsPerIpDay: 1000, sendsPerAddressHour: 100, sendsPerAddressDay: 100 };
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const apps: Server[] = [];
const pools: Pool[] = [];

/** A server of its own, with its own connections to the shared database. */
async function server(limits: Record<string, number> = {}): Promise<Server> {
  const pool = createPool(db.url);
  pools.push(pool);
  const { ports } = composePorts({ pool, client: chain.client(), publicOrigin: ORIGIN, allowEmulator: true, walletLogin: true, email: { keys, limits: { ...roomy, ...limits } } });
  const app = await testServer(pool, { ports, emailWebhook: { secret: SECRET } });
  apps.push(app);
  return app;
}

beforeAll(async () => { db = await temporaryDatabase(); });
beforeEach(async () => {
  await db.pool.query("TRUNCATE email_outbox, email_challenges, email_webhook_events, login_usage, step_ups, login_method_events, login_methods, sessions, challenges, credentials, users, registration_usage, api_idempotency CASCADE");
});
afterAll(async () => {
  for (const app of apps) await app.close();
  for (const pool of pools) await pool.end();
  await db.drop();
});

const count = async (table: string, where = "true") => (await db.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n as number;

describe("a code that must not sign anyone in", () => {
  it("refuses a malformed code, and a code used for another purpose or from another session (O-A10)", async () => {
    const app = await server();
    const mine = browser(() => app);
    await emailSignIn(mine, db.pool, keys, "codes@example.com");
    const elsewhere = browser(() => app, "198.51.100.2");
    await emailSignIn(elsewhere, db.pool, keys, "codes@example.com");
    const sessions = await count("sessions");
    const refused = async (by: typeof mine, challengeId: string, code: string, status = 400) => {
      const response = await by.send("POST", "/v1/auth/email/verify", { challengeId, code });
      expect([response.statusCode, response.json().error?.code]).toEqual([status, status === 400 ? expect.stringMatching(/^(CODE_INVALID|REQUEST_INVALID)$/) : "UNAUTHENTICATED"]);
      expect(response.headers["set-cookie"] ?? "").not.toMatch(/sync_session=[^;]/);
      expect(await count("sessions")).toBe(sessions);
    };

    const guest = browser(() => app, "198.51.100.3");
    await guest.send("GET", "/v1/auth/options");
    const signIn = (await guest.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "guest@example.com" })).json().challengeId as string;
    const code = await mailedCode(db.pool, keys, signIn);
    for (const bad of [code.slice(0, 5), `${code}0`, `${code.slice(0, 5)}a`, ` ${code.slice(1)}`, "", "１２３４５６"]) await refused(guest, signIn, bad);
    await refused(guest, "not-a-challenge", code);
    await refused(guest, randomUUID(), code);
    // None of that cost a try.
    expect((await db.pool.query("SELECT failed_attempts, status FROM email_challenges WHERE id = $1", [signIn])).rows).toEqual([{ failed_attempts: 0, status: "OPEN" }]);

    // A confirmation code: asked by one session, used by another of the same member, by a browser with none, and as a sign-in.
    const asked = await mine.send("POST", "/v1/auth/email/start", { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: "next@example.com" } });
    expect([asked.statusCode, asked.json().error]).toEqual([200, undefined]);
    const confirm = asked.json().challengeId as string;
    const confirmCode = await mailedCode(db.pool, keys, confirm);
    await refused(elsewhere, confirm, confirmCode);
    await refused(guest, confirm, confirmCode);
    // Neither confirmed the change. The two proofs there are came with the two sign-ins and are for a first passkey only.
    expect((await db.pool.query("SELECT action, count(*)::int AS n FROM step_ups GROUP BY action")).rows).toEqual([{ action: "FIRST_PASSKEY", n: 2 }]);
    // Right session: it confirms, and still makes no session.
    const done = await mine.send("POST", "/v1/auth/email/verify", { challengeId: confirm, code: confirmCode });
    expect(done.json()).toEqual({ result: "CONFIRMED" });
    expect(await count("sessions")).toBe(sessions);

    // A change code: asked by the confirmed session, refused from the other.
    const change = await mine.send("POST", "/v1/auth/email/start", { purpose: "CHANGE", email: "next@example.com" });
    expect([change.statusCode, change.json().error]).toEqual([200, undefined]);
    const changeId = change.json().challengeId as string;
    const changeCode = await mailedCode(db.pool, keys, changeId);
    await refused(elsewhere, changeId, changeCode);
    await refused(guest, changeId, changeCode);
    // A code from one challenge is not the code of another.
    await refused(guest, signIn, changeCode === code ? wrongOf(code) : changeCode);
  });
});

describe("wrong codes sent at once through two servers", () => {
  it("counts exactly three, locks the code, and holds the hourly cap exactly (O-A11)", async () => {
    const two = [await server(), await server()] as const;
    const guest = browser(() => two[0]);
    await guest.send("GET", "/v1/auth/options");
    const flow = guest.jar.get("sync_flow")!;
    const on = (app: Server) => {
      const it = browser(() => app);
      it.jar.set("sync_flow", flow);
      return it;
    };
    const start = async () => {
      const response = await guest.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "guess@example.com" });
      expect(response.statusCode).toBe(200);
      const id = response.json().challengeId as string;
      return { id, code: await mailedCode(db.pool, keys, id) };
    };
    const volley = (ids: readonly { id: string; code: string }[], each: number) => Promise.all(ids.flatMap((c) =>
      Array.from({ length: each }, (_, i) => on(two[i % 2]!).send("POST", "/v1/auth/email/verify", { challengeId: c.id, code: wrongOf(c.code) }))));

    const first = await start();
    const answers = await volley([first], 20);
    expect(answers.map((r) => r.statusCode).filter((s) => s !== 400)).toEqual([]);
    expect((await db.pool.query("SELECT failed_attempts, status FROM email_challenges WHERE id = $1", [first.id])).rows).toEqual([{ failed_attempts: 3, status: "EXHAUSTED" }]);
    expect(await count("login_usage", "bucket = 'email_fail'")).toBe(3);
    expect((await on(two[1]).send("POST", "/v1/auth/email/verify", { challengeId: first.id, code: first.code })).json().error.code).toBe("CODE_INVALID");

    // Four more codes for the address, guessed all at once: ten wrong tries an hour in all, never eleven.
    const more = [await start(), await start(), await start(), await start()];
    await volley(more, 6);
    expect(await count("login_usage", "bucket = 'email_fail'")).toBe(10);
    const late = await start();
    const right = await on(two[1]).send("POST", "/v1/auth/email/verify", { challengeId: late.id, code: late.code });
    expect([right.statusCode, right.json().error.code]).toEqual([429, "RATE_LIMITED"]);
    expect(await count("users")).toBe(0);
  });
});

describe("a mail provider in trouble", () => {
  const row = async (challengeId: string) =>
    (await db.pool.query("SELECT state, delivery, attempts, sealed IS NULL AS erased FROM email_outbox WHERE challenge_id = $1", [challengeId])).rows[0];
  const startFrom = async (app: Server, email: string) => {
    const guest = browser(() => app);
    await guest.send("GET", "/v1/auth/options");
    const response = await guest.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email });
    return { guest, response, id: response.json().challengeId as string };
  };

  it("never calls an outage, a timeout, a refusal, a bounce or a complaint a delivery, verifies nothing, and counts each send once (O-A17)", async () => {
    const app = await server({ serviceSendsPerUtcDay: 5 });
    let clock = Date.now();
    let answer: () => Promise<Response> = async () => new Response("{}", { status: 500 });
    let calls = 0;
    const adapter = resendAdapter({ apiKey: "test-key", from: "Sync <no-reply@example.com>", timeoutMs: 50, fetchImpl: (async () => { calls++; return answer(); }) as typeof fetch });
    const worker = createEmailOutboxWorker({ pool: db.pool, keys, adapter, now: () => clock });
    const tries = async (n: number) => { for (let i = 0; i < n; i++) { await worker.tick(); clock += 61_000; } };

    const outage = await startFrom(app, "outage@example.com");
    clock = Date.now();
    await tries(2);
    expect(await row(outage.id)).toMatchObject({ state: "PENDING", delivery: null, attempts: 2 });
    answer = () => Promise.reject(new DOMException("FIXTURE timeout", "TimeoutError"));
    await tries(1);
    expect(await row(outage.id)).toMatchObject({ state: "UNKNOWN", delivery: null, attempts: 3 });
    // By now the code has expired: it is dropped, not sent late and not marked as sent.
    clock += 300_000;
    await tries(1);
    expect(await row(outage.id)).toEqual({ state: "DROPPED", delivery: null, attempts: 3, erased: true });
    answer = async () => new Response("{}", { status: 422 });
    const refused = await startFrom(app, "refused@example.com");
    clock = Date.now();
    await tries(1);
    expect(await row(refused.id)).toEqual({ state: "FAILED", delivery: null, attempts: 1, erased: true });

    const hook = async (type: string, providerId: string) => {
      const raw = JSON.stringify({ type, data: { email_id: providerId } });
      const id = `evt_${randomUUID()}`;
      const at = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${id}.${at}.${raw}`).digest("base64");
      const response = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH, payload: raw,
        headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": String(at), "svix-signature": `v1,${signature}` },
      });
      expect(response.statusCode).toBe(200);
    };
    const reported: { guest: ReturnType<typeof browser>; id: string }[] = [];
    for (const [type, delivery] of [["email.bounced", "BOUNCED"], ["email.complained", "COMPLAINED"]] as const) {
      answer = async () => Response.json({ id: `re_${delivery}` });
      const sent = await startFrom(app, `${delivery.toLowerCase()}@example.com`);
      clock = Date.now();
      await tries(1);
      expect(await row(sent.id)).toMatchObject({ state: "ACCEPTED", delivery: null });
      await hook(type, `re_${delivery}`);
      expect(await row(sent.id)).toMatchObject({ state: "ACCEPTED", delivery });
      reported.push(sent);
    }

    // Nothing the provider did verified an address or made anyone.
    expect([await count("users"), await count("sessions"), await count("login_methods"), await count("email_challenges", "status = 'CONSUMED'")]).toEqual([0, 0, 0, 0]);
    // One send counted for each code asked for, whatever became of it and however often it was tried.
    expect(calls).toBeGreaterThan(4);
    expect(await count("login_usage", "bucket = 'email_service_send'")).toBe(4);
    expect(await count("login_usage", "bucket = 'email_send'")).toBe(4);
    expect((await startFrom(app, "fifth@example.com")).response.statusCode).toBe(200);
    const sixth = await startFrom(app, "sixth@example.com");
    expect([sixth.response.statusCode, sixth.response.json().error.code]).toEqual([429, "QUOTA_EXCEEDED"]);
  });
});

describe("the daily cap reached", () => {
  it("stops new codes while passkey and wallet sign-in, old and new, still work (O-A20)", async () => {
    const app = await server({ serviceSendsPerUtcDay: 1 });
    const device = new SoftwareAuthenticator(ORIGIN);
    const passkeyMember = browser(() => app);
    const ask = (await passkeyMember.send("POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "Priya" })).json();
    const made = device.register(ask.publicKey);
    const registered = await passkeyMember.send("POST", "/v1/auth/verify", { challengeId: ask.challengeId, credential: { type: "REGISTRATION", ...made } });
    expect(registered.statusCode).toBe(200);

    await emailSignIn(browser(() => app, "198.51.100.1"), db.pool, keys, "only@example.com");
    const blocked = browser(() => app, "198.51.100.2");
    await blocked.send("GET", "/v1/auth/options");
    const refused = await blocked.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "late@example.com" });
    expect([refused.statusCode, refused.json().error.code]).toEqual([429, "QUOTA_EXCEEDED"]);
    expect([await count("email_outbox"), await count("email_challenges")]).toEqual([1, 1]);

    const again = browser(() => app, "198.51.100.3");
    const login = (await again.send("POST", "/v1/auth/challenge", { purpose: "LOGIN" })).json();
    const signed = await again.send("POST", "/v1/auth/verify", { challengeId: login.challengeId, credential: { type: "ASSERTION", ...device.get(made.credentialId, login.publicKey.challenge) } });
    expect([signed.statusCode, signed.json().user.id]).toEqual([200, registered.json().user.id]);
    expect((await again.send("GET", "/v1/me")).statusCode).toBe(200);

    const wallet = Keypair.random();
    const outside = browser(() => app, "198.51.100.4");
    await outside.send("GET", "/v1/auth/options");
    const text = (await outside.send("POST", "/v1/auth/wallet/challenge", { purpose: "SIGN_IN", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE })).json();
    const proved = await outside.send("POST", "/v1/auth/wallet/verify", { challengeId: text.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: Buffer.from(wallet.sign(sep53Hash(text.payload))).toString("base64") });
    expect([proved.statusCode, proved.json().result]).toEqual([200, "SIGNED_IN"]);
  });
});
