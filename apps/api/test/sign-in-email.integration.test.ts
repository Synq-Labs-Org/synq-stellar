import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessions, emailKeys, hashToken, outboxUse, parseEmail, recordStepUp, stepTarget, type EmailKeys } from "@sync-stellar/identity";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { LoginMethods } from "@sync-stellar/schemas";
import { buildServer } from "../src/server.ts";
import type { Browser, Holder } from "../src/ports.ts";
import { createEmailOutboxWorker } from "../src/sign-in/email/outbox.ts";
import { stepUpCodeFailed } from "../src/sign-in/methods.ts";
import { emailSignInPort } from "../src/sign-in/email/service.ts";
import { RESEND_WEBHOOK_PATH } from "../src/sign-in/email/webhook.ts";
import type { EmailSendInput, EmailSendResult, TransactionalEmailAdapter } from "../src/sign-in/email/provider.ts";
import { healthy, testIdentity } from "./support.ts";

const NETWORK = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
const ORIGIN = "http://localhost:5173";
const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString("base64")}`;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

function signSvix(id: string, ts: number, raw: Buffer, secret = WEBHOOK_SECRET): string {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const digest = createHmac("sha256", key).update(Buffer.from(`${id}.${ts}.`, "utf8")).update(raw).digest("base64");
  return `v1,${digest}`;
}

function makeKeys(): EmailKeys {
  return emailKeys({
    EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"),
    EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}`,
  })!;
}

function extractCodeFromOutbox(keys: EmailKeys, row: { id: string; sealed: string }): { to: string; code?: string } {
  return JSON.parse(keys.open(row.sealed, outboxUse(row.id))) as { to: string; code?: string };
}

function fakeBrowser(ip = "203.0.113.10", flow = randomBytes(32).toString("base64url")): Browser {
  return { flow: sha(flow), ip, origin: ORIGIN, platform: "Mac" };
}

function fakeView(pool: Awaited<ReturnType<typeof temporaryDatabase>>["pool"]) {
  return async (userId: string): Promise<LoginMethods> => {
    const { rows } = await pool.query<{ id: string; kind: "EMAIL" | "WALLET"; address: string | null; verified_at: Date }>(
      "SELECT id, kind, address, verified_at FROM login_methods WHERE user_id = $1 AND removed_at IS NULL",
      [userId],
    );
    const emailRow = rows.find((r) => r.kind === "EMAIL") ?? null;
    const wallets = rows.filter((r) => r.kind === "WALLET").map((r) => ({ id: r.id, address: r.address!, verifiedAt: r.verified_at.toISOString() }));
    return {
      email: emailRow ? { id: emailRow.id, masked: "m…@example.com", verifiedAt: emailRow.verified_at.toISOString() } : null,
      wallets,
      passkeys: 0,
      confirmWith: wallets.length ? ["WALLET"] : emailRow ? ["EMAIL"] : [],
    };
  };
}

describe("email sign-in service, outbox, webhook, and HTTP", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let keys: EmailKeys;
  let clockMs: number;
  let logs: string[];
  let sessions: ReturnType<typeof createSessions>;

  beforeAll(async () => {
    db = await temporaryDatabase();
    keys = makeKeys();
  });
  afterAll(() => db.drop());

  beforeEach(async () => {
    clockMs = Date.now();
    logs = [];
    sessions = createSessions(db.pool, { ttlSeconds: 3600, now: () => clockMs });
    await db.pool.query("TRUNCATE email_outbox, email_challenges, email_webhook_events, login_usage, step_ups, login_method_events, login_methods, sessions, users, registration_usage, api_idempotency CASCADE");
  });

  const makePort = (overrides: Partial<Parameters<typeof emailSignInPort>[0]> = {}) =>
    emailSignInPort({
      pool: db.pool,
      keys,
      networkId: NETWORK,
      sessions,
      registrationsPerIpPerDay: 200,
      view: fakeView(db.pool),
      now: () => clockMs,
      log: (line) => logs.push(line),
      ...overrides,
    });

  const latestCode = async (challengeId: string): Promise<string> => {
    const { rows } = await db.pool.query<{ id: string; sealed: string }>(
      "SELECT id, sealed FROM email_outbox WHERE challenge_id = $1 AND template = 'CODE' ORDER BY generation DESC LIMIT 1",
      [challengeId],
    );
    return extractCodeFromOutbox(keys, rows[0]!).code!;
  };

  const wrongCode = (code: string) => (code === "000000" ? "000001" : "000000");

  it("creates one profile with no account or executions, and signs in again on a new browser (O-A01, O-A02)", async () => {
    const port = makePort();
    const b1 = fakeBrowser("198.51.100.1");
    const email = "Alice.Test@Example.COM";

    const s1 = await port.start(b1, null, { purpose: "SIGN_IN", email });
    const c1 = await latestCode(s1.challengeId);
    const r1 = await port.verify(b1, null, { challengeId: s1.challengeId, code: c1 });
    expect(r1.result).toBe("SIGNED_IN");
    if (r1.result !== "SIGNED_IN") throw new Error("expected SIGNED_IN");

    const userId = r1.session.user.id;
    expect((await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]!.smart_account).toBeNull();
    expect((await db.pool.query("SELECT 1 FROM executions")).rowCount).toBe(0);
    expect((await db.pool.query("SELECT 1 FROM activation_grants")).rowCount).toBe(0);
    expect((await db.pool.query("SELECT method, platform FROM sessions WHERE token_hash = $1", [hashToken(r1.session.token)])).rows[0])
      .toEqual({ method: "EMAIL", platform: "Mac" });

    // Second browser, lowercase email -> same UUID.
    const b2 = fakeBrowser("198.51.100.2");
    const s2 = await port.start(b2, null, { purpose: "SIGN_IN", email: "alice.test@example.com" });
    const c2 = await latestCode(s2.challengeId);
    const r2 = await port.verify(b2, null, { challengeId: s2.challengeId, code: c2 });
    expect(r2.result).toBe("SIGNED_IN");
    if (r2.result !== "SIGNED_IN") throw new Error("expected SIGNED_IN");
    expect(r2.session.user.id).toBe(userId);
  });

  it("treats SIGN_IN with an active session as an ordinary sign-in and gives identical answers for known/unknown (O-A09)", async () => {
    const port = makePort();
    const b = fakeBrowser();
    const known = await port.start(b, null, { purpose: "SIGN_IN", email: "known@example.com" });
    const kCode = await latestCode(known.challengeId);
    const signed = await port.verify(b, null, { challengeId: known.challengeId, code: kCode });
    if (signed.result !== "SIGNED_IN") throw new Error("expected SIGNED_IN");
    const holder: Holder = { userId: signed.session.user.id, hash: hashToken(signed.session.token) };

    clockMs += 61_000;
    const knownAgain = await port.start(b, holder, { purpose: "SIGN_IN", email: "known@example.com" });
    const unknown = await port.start(b, null, { purpose: "SIGN_IN", email: "stranger@example.com" });
    expect(Object.keys(knownAgain).sort()).toEqual(Object.keys(unknown).sort());
    expect(knownAgain.expiresInSeconds).toBe(unknown.expiresInSeconds);
    expect(knownAgain.resendAfterSeconds).toBe(unknown.resendAfterSeconds);
  });

  it("refuses expired-by-1s, wrong browser/session without spending owner tries, and persists wrong tries (O-A10, O-A11)", async () => {
    const port = makePort();
    const owner = fakeBrowser("198.51.100.1");
    const thief = fakeBrowser("198.51.100.2");

    // Expired by 1 second.
    const exp = await port.start(owner, null, { purpose: "SIGN_IN", email: "exp@example.com" });
    const expCode = await latestCode(exp.challengeId);
    clockMs += 301_000;
    await expect(port.verify(owner, null, { challengeId: exp.challengeId, code: expCode })).rejects.toMatchObject({ code: "CODE_INVALID" });

    // Wrong browser does NOT use up owner's tries.
    const ch = await port.start(owner, null, { purpose: "SIGN_IN", email: "try@example.com" });
    const code = await latestCode(ch.challengeId);
    for (let i = 0; i < 5; i++) {
      await expect(port.verify(thief, null, { challengeId: ch.challengeId, code })).rejects.toMatchObject({ code: "CODE_INVALID" });
    }
    expect((await db.pool.query<{ failed_attempts: number; status: string }>("SELECT failed_attempts, status FROM email_challenges WHERE id = $1", [ch.challengeId])).rows[0])
      .toEqual({ failed_attempts: 0, status: "OPEN" });

    // Owner's 3 wrong tries persist even though each call throws; 3rd exhausts and clears sealed content.
    const bad = wrongCode(code);
    for (let i = 1; i <= 3; i++) {
      await expect(port.verify(owner, null, { challengeId: ch.challengeId, code: bad })).rejects.toMatchObject({ code: "CODE_INVALID" });
      const row = (await db.pool.query<{ failed_attempts: number; status: string; sealed_email: string | null }>(
        "SELECT failed_attempts, status, sealed_email FROM email_challenges WHERE id = $1", [ch.challengeId],
      )).rows[0]!;
      expect(row.failed_attempts).toBe(i);
      if (i === 3) {
        expect(row.status).toBe("EXHAUSTED");
        expect(row.sealed_email).toBeNull();
      }
    }
    await expect(port.verify(owner, null, { challengeId: ch.challengeId, code })).rejects.toMatchObject({ code: "CODE_INVALID" });
  });

  it("enforces resend cooldown, rotates generation, drops unsent old email, and keeps rolling wrong-try cap (O-A11, O-A12)", async () => {
    const port = makePort();
    const b = fakeBrowser();
    const started = await port.start(b, null, { purpose: "SIGN_IN", email: "resend@example.com" });
    const code1 = await latestCode(started.challengeId);

    // Too soon.
    await expect(port.resend(b, null, started.challengeId)).rejects.toMatchObject({ code: "RATE_LIMITED" });

    // Use 2 wrong tries before resend.
    await expect(port.verify(b, null, { challengeId: started.challengeId, code: wrongCode(code1) })).rejects.toMatchObject({ code: "CODE_INVALID" });
    await expect(port.verify(b, null, { challengeId: started.challengeId, code: wrongCode(code1) })).rejects.toMatchObject({ code: "CODE_INVALID" });

    // Resend after 60s.
    clockMs += 60_000;
    const resent = await port.resend(b, null, started.challengeId);
    expect(resent.challengeId).toBe(started.challengeId);
    expect(resent.expiresInSeconds).toBe(300);
    // The time the email promises is the time the code has.
    expect((await db.pool.query<{ expires_at: Date }>("SELECT expires_at FROM email_challenges WHERE id = $1", [started.challengeId])).rows[0]!.expires_at.getTime()).toBe(clockMs + 300_000);

    const outboxRows = (await db.pool.query<{ generation: number; state: string; sealed: string | null }>(
      "SELECT generation, state, sealed FROM email_outbox WHERE challenge_id = $1 ORDER BY generation", [started.challengeId],
    )).rows;
    expect(outboxRows[0]).toMatchObject({ generation: 1, state: "DROPPED", sealed: null });
    expect(outboxRows[1]).toMatchObject({ generation: 2, state: "PENDING" });

    const code2 = await latestCode(started.challengeId);
    // Old code must fail (and consumes the 3rd and final try on this challenge, exhausting it).
    if (code1 !== code2) {
      await expect(port.verify(b, null, { challengeId: started.challengeId, code: code1 })).rejects.toMatchObject({ code: "CODE_INVALID" });
    }
    // 10 wrong codes per rolling hour cap cannot be bypassed by starting a new challenge.
    const lookup = keys.lookup(parseEmail("resend@example.com"));
    await db.pool.query(
      "INSERT INTO login_usage (bucket, subject, at) SELECT 'email_fail', $1, $2 FROM generate_series(1, 7)",
      [lookup, new Date(clockMs)],
    );
    const freshBrowser = fakeBrowser("198.51.100.88");
    const fresh = await port.start(freshBrowser, null, { purpose: "SIGN_IN", email: "resend@example.com" });
    const freshCode = await latestCode(fresh.challengeId);
    await expect(port.verify(freshBrowser, null, { challengeId: fresh.challengeId, code: freshCode })).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("never lets two tabs of one address, a resend among them, wait for each other", async () => {
    for (let round = 0; round < 15; round++) {
      const port = makePort({ limits: { startsPerIpDay: 1000, startsPerIp5Min: 1000 } });
      const email = `tabs${round}@example.com`;
      const tabs = await Promise.all([1, 2].map(async (n) => {
        const b = fakeBrowser(`198.51.100.${n}`);
        const { challengeId } = await port.start(b, null, { purpose: "SIGN_IN", email });
        return { b, challengeId, code: await latestCode(challengeId) };
      }));
      clockMs += 61_000;
      const done = await Promise.allSettled([
        ...tabs.map((x) => port.verify(x.b, null, { challengeId: x.challengeId, code: x.code })),
        ...tabs.map((x) => port.resend(x.b, null, x.challengeId)),
      ]);
      // Whatever is refused is refused in words: a deadlock would show as a database error.
      for (const r of done) if (r.status === "rejected") expect(["CODE_INVALID", "RATE_LIMITED"]).toContain((r.reason as { code?: string }).code);
    }
  });

  it("keeps one network address from using up everybody's emails for the day", async () => {
    const port = makePort();
    let sent = 0;
    for (let i = 0; i < 40; i++) {
      clockMs += 5 * 60_000;
      await port.start(fakeBrowser("203.0.113.77"), null, { purpose: "SIGN_IN", email: `drain${i}@example.com` }).then(() => sent++, (e: { code: string }) => expect(e.code).toBe("RATE_LIMITED"));
    }
    expect(sent).toBe(20);
    await port.start(fakeBrowser("203.0.114.1"), null, { purpose: "SIGN_IN", email: "someone@example.com" });
  });

  it("enforces 10 starts per 5 minutes per IP prefix and keeps disabled mode returning 503 (O-A19, O-A54)", async () => {
    const port = makePort({ limits: { serviceSendsPerUtcDay: 80, startsPerIp5Min: 10 } });
    const ip = "203.0.113.42";
    for (let i = 0; i < 10; i++) {
      await port.start(fakeBrowser(ip), null, { purpose: "SIGN_IN", email: `ip${i}@example.com` });
    }
    await expect(port.start(fakeBrowser(ip), null, { purpose: "SIGN_IN", email: "ip10@example.com" })).rejects.toMatchObject({ code: "RATE_LIMITED" });

    // Disabled server keeps email sign-in unavailable with 503.
    const offApp = await buildServer({ publicOrigin: ORIGIN, pool: db.pool, health: healthy, logger: false });
    try {
      const opts = await offApp.inject({ method: "GET", url: "/v1/auth/options" });
      expect(opts.json()).toEqual({ email: false, wallet: false });
      const refused = await offApp.inject({
        method: "POST", url: "/v1/auth/email/start",
        headers: { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" },
        payload: JSON.stringify({ purpose: "SIGN_IN", email: "off@example.com" }),
      });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.code).toBe("CAPABILITY_UNAVAILABLE");
    } finally {
      await offApp.close();
    }
  });

  it("handles 20 concurrent correct verifies with exactly one winner, and resend during verify (O-A13, O-A14)", async () => {
    const port = makePort();
    const b = fakeBrowser();
    const started = await port.start(b, null, { purpose: "SIGN_IN", email: "race@example.com" });
    const code = await latestCode(started.challengeId);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => port.verify(b, null, { challengeId: started.challengeId, code })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(19);
    expect((await db.pool.query("SELECT 1 FROM sessions")).rowCount).toBe(1);

    // Resend racing verify on the same challenge.
    const b2 = fakeBrowser("198.51.100.9");
    const s2 = await port.start(b2, null, { purpose: "SIGN_IN", email: "race2@example.com" });
    const c2 = await latestCode(s2.challengeId);
    clockMs += 61_000;
    const [rVerify, rResend] = await Promise.allSettled([
      port.verify(b2, null, { challengeId: s2.challengeId, code: c2 }),
      port.resend(b2, null, s2.challengeId),
    ]);
    expect([rVerify.status, rResend.status].filter((s) => s === "fulfilled")).toHaveLength(1);

    // Concurrent signups for the same normalized email from different browsers make one UUID.
    const b3 = fakeBrowser("198.51.100.3");
    const b4 = fakeBrowser("198.51.100.4");
    const s3 = await port.start(b3, null, { purpose: "SIGN_IN", email: "Same@Example.com" });
    const s4 = await port.start(b4, null, { purpose: "SIGN_IN", email: "same@example.com" });
    const [c3, c4] = [await latestCode(s3.challengeId), await latestCode(s4.challengeId)];
    const [v3, v4] = await Promise.allSettled([
      port.verify(b3, null, { challengeId: s3.challengeId, code: c3 }),
      port.verify(b4, null, { challengeId: s4.challengeId, code: c4 }),
    ]);
    const wins = [v3, v4].filter((r) => r.status === "fulfilled");
    expect(wins.length).toBeGreaterThanOrEqual(1);
    expect((await db.pool.query("SELECT 1 FROM users")).rowCount).toBeLessThanOrEqual(3);
    expect((await db.pool.query("SELECT count(DISTINCT user_id)::int AS n FROM login_methods WHERE lookup = $1", [keys.lookup(parseEmail("same@example.com"))])).rows[0]!.n).toBe(1);
  });

  it("shares limits across two service instances, enforces 100 concurrent starts, and keeps verify working at global cap (O-A19, O-A20, O-A36, O-A56)", async () => {
    const a = makePort({ limits: { serviceSendsPerUtcDay: 80, startsPerIp5Min: 1000, startsPerIpDay: 1000, sendsPerAddressHour: 3, sendsPerAddressDay: 5 } });
    const b = makePort({ limits: { serviceSendsPerUtcDay: 80, startsPerIp5Min: 1000, startsPerIpDay: 1000, sendsPerAddressHour: 3, sendsPerAddressDay: 5 } });

    // Per-address 3/hour shared across instances.
    await a.start(fakeBrowser("10.0.0.1"), null, { purpose: "SIGN_IN", email: "lim@example.com" });
    await b.start(fakeBrowser("10.0.0.2"), null, { purpose: "SIGN_IN", email: "lim@example.com" });
    const browserForThird = fakeBrowser("10.0.0.3");
    const third = await a.start(browserForThird, null, { purpose: "SIGN_IN", email: "lim@example.com" });
    await expect(b.start(fakeBrowser("10.0.0.4"), null, { purpose: "SIGN_IN", email: "lim@example.com" })).rejects.toMatchObject({ code: "RATE_LIMITED" });

    // 100 concurrent starts across both instances against the remaining 77 daily global slots.
    const starts = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? a : b).start(fakeBrowser(`198.51.100.${i}`), null, { purpose: "SIGN_IN", email: `u${i}@example.com` })),
    );
    const ok = starts.filter((r) => r.status === "fulfilled").length;
    const quotaRefused = starts.filter((r) => r.status === "rejected" && r.reason?.code === "QUOTA_EXCEEDED").length;
    expect(ok).toBe(77);
    expect(quotaRefused).toBe(23);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM email_outbox")).rows[0]!.n).toBe(80);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM users")).rows[0]!.n).toBe(0);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM executions")).rows[0]!.n).toBe(0);

    // Verification of an already-sent code STILL works even when the global cap is hit.
    const code = await latestCode(third.challengeId);
    const verified = await a.verify(browserForThird, null, { challengeId: third.challengeId, code });
    expect(verified.result).toBe("SIGNED_IN");

    // Monthly cap also blocks issuance cleanly.
    const monthly = makePort({ limits: { serviceSendsPerUtcDay: 1000, serviceSendsPerUtcMonth: 80, startsPerIp5Min: 1000, startsPerIpDay: 1000 } });
    await expect(monthly.start(fakeBrowser("10.0.0.9"), null, { purpose: "SIGN_IN", email: "m@example.com" })).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  it("tells only the session that asked when its own confirmation code could not be sent", async () => {
    const port = makePort();
    const b = fakeBrowser();
    const signIn = await port.start(b, null, { purpose: "SIGN_IN", email: "old@example.com" });
    const verified = await port.verify(b, null, { challengeId: signIn.challengeId, code: await latestCode(signIn.challengeId) });
    if (verified.result !== "SIGNED_IN") throw new Error("expected SIGNED_IN");
    const holder: Holder = { userId: verified.session.user.id, hash: hashToken(verified.session.token) };
    const elsewhere: Holder = { userId: holder.userId, hash: hashToken("another session") };
    const failed = (of: Holder) => stepUpCodeFailed(db.pool, of.userId, of.hash, new Date(clockMs));
    const refusing = createEmailOutboxWorker({ pool: db.pool, keys, now: () => clockMs, adapter: { send: async () => ({ state: "TERMINAL", reasonCode: "REJECTED" }) } });
    // The sign-in code's own row is finished with first.
    await db.pool.query("DELETE FROM email_outbox");

    const started = await port.start(b, holder, { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: "new@example.com" } });
    expect(await failed(holder)).toBe(false);
    await refusing.tick();
    expect(await failed(holder)).toBe(true);
    expect(await failed(elsewhere)).toBe(false);

    // A new code is a new send, whose end is not yet known.
    clockMs += 61_000;
    await port.resend(b, holder, started.challengeId);
    expect(await failed(holder)).toBe(false);
  });

  it("handles LINK, CHANGE (with notice to old address), STEP_UP, and taken-email conflicts", async () => {
    const port = makePort();
    const b = fakeBrowser();
    // Create email-only user A.
    const sA = await port.start(b, null, { purpose: "SIGN_IN", email: "old@example.com" });
    const vA = await port.verify(b, null, { challengeId: sA.challengeId, code: await latestCode(sA.challengeId) });
    if (vA.result !== "SIGNED_IN") throw new Error("expected SIGNED_IN");
    const holderA: Holder = { userId: vA.session.user.id, hash: hashToken(vA.session.token) };

    // Unauthenticated LINK/CHANGE/STEP_UP refused.
    await expect(port.start(b, null, { purpose: "LINK", email: "x@example.com" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(port.start(b, null, { purpose: "CHANGE", email: "new@example.com" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(port.start(b, null, { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: "new@example.com" } })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

    // CHANGE without step-up refused early.
    await expect(port.start(b, holderA, { purpose: "CHANGE", email: "new@example.com" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    // STEP_UP sends to member's own verified address and confirms CHANGE_EMAIL.
    const su = await port.start(b, holderA, { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: "new@example.com" } });
    const suOutbox = (await db.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE challenge_id = $1", [su.challengeId])).rows[0]!;
    expect(extractCodeFromOutbox(keys, suOutbox).to).toBe("old@example.com");
    expect(await port.verify(b, holderA, { challengeId: su.challengeId, code: suOutbox.sealed ? extractCodeFromOutbox(keys, suOutbox).code! : "" })).toEqual({ result: "CONFIRMED" });

    // CHANGE start succeeds without spending step-up yet.
    const ch = await port.start(b, holderA, { purpose: "CHANGE", email: "new@example.com" });
    expect((await db.pool.query("SELECT 1 FROM step_ups WHERE user_id = $1 AND action = 'CHANGE_EMAIL' AND used_at IS NULL", [holderA.userId])).rowCount).toBe(1);

    // Verify CHANGE replaces email, returns LINKED view, queues EMAIL_CHANGED notice to old address.
    const changed = await port.verify(b, holderA, { challengeId: ch.challengeId, code: await latestCode(ch.challengeId) });
    expect(changed.result).toBe("LINKED");
    if (changed.result === "LINKED") expect(changed.methods.email).not.toBeNull();
    const notices = (await db.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE template = 'EMAIL_CHANGED'")).rows;
    expect(notices).toHaveLength(1);
    expect(extractCodeFromOutbox(keys, notices[0]!).to).toBe("old@example.com");

    // Passkey user cannot use email STEP_UP.
    await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
      [randomUUID(), holderA.userId, Buffer.from("04", "hex")]);
    await expect(port.start(b, holderA, { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: "another@example.com" } })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    // Taken email conflict on LINK consumes challenge without merging.
    const bB = fakeBrowser("198.51.100.55");
    const userB = randomUUID();
    await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'B', $2)", [userB, NETWORK]);
    const sessB = await sessions.issue(userB, { method: "PASSKEY" });
    const holderB: Holder = { userId: userB, hash: hashToken(sessB.token) };
    const takenLookup = keys.lookup(parseEmail("new@example.com"));
    const client = await db.pool.connect();
    try {
      await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
        [randomUUID(), userB, Buffer.from("04", "hex")]);
      await recordStepUp(client, userB, holderB.hash, { action: "LINK_EMAIL", target: stepTarget("LINK_EMAIL", takenLookup) }, "PASSKEY");
    } finally {
      client.release();
    }
    const linkCh = await port.start(bB, holderB, { purpose: "LINK", email: "new@example.com" });
    await expect(port.verify(bB, holderB, { challengeId: linkCh.challengeId, code: await latestCode(linkCh.challengeId) })).rejects.toMatchObject({ code: "LOGIN_METHOD_TAKEN" });
    expect((await db.pool.query<{ status: string }>("SELECT status FROM email_challenges WHERE id = $1", [linkCh.challengeId])).rows[0]!.status).toBe("CONSUMED");
  });

  it("outbox worker keeps idempotency key across crash, drops expired/superseded, and erases sealed content (O-A16, O-A17)", async () => {
    const port = makePort();
    const b = fakeBrowser();
    const s1 = await port.start(b, null, { purpose: "SIGN_IN", email: "worker@example.com" });
    const outboxRow = (await db.pool.query<{ id: string }>("SELECT id FROM email_outbox WHERE challenge_id = $1", [s1.challengeId])).rows[0]!;

    // Simulate a crash after the provider accepted: row stuck in SENDING with expired lease.
    await db.pool.query("UPDATE email_outbox SET state = 'SENDING', next_at = $2 WHERE id = $1", [outboxRow.id, new Date(clockMs - 1000)]);

    const seenKeys: string[] = [];
    const seenBodies: EmailSendInput[] = [];
    const results: EmailSendResult[] = [
      { state: "RETRYABLE", retryAfterSeconds: 1 },
      { state: "ACCEPTED", providerMessageId: "re_ok_1" },
    ];
    const adapter: TransactionalEmailAdapter = {
      async send(input: EmailSendInput) {
        seenKeys.push(input.idempotencyKey);
        seenBodies.push(input);
        return results.shift() ?? { state: "ACCEPTED", providerMessageId: "re_ok_2" };
      },
    };
    const worker = createEmailOutboxWorker({ pool: db.pool, keys, adapter, now: () => clockMs, log: (l) => logs.push(l) });
    await worker.tick();
    expect(seenKeys).toEqual([`otp/${outboxRow.id}`]);
    clockMs += 5000;
    await worker.tick();
    expect(seenKeys).toEqual([`otp/${outboxRow.id}`, `otp/${outboxRow.id}`]);
    // The repeat is the same email, picture included, or the provider would refuse it under the same key.
    expect(seenBodies[0]!.images).toHaveLength(1);
    expect(seenBodies[1]).toEqual(seenBodies[0]);
    expect((await db.pool.query("SELECT state, provider_id, sealed FROM email_outbox WHERE id = $1", [outboxRow.id])).rows[0])
      .toEqual({ state: "ACCEPTED", provider_id: "re_ok_1", sealed: null });

    // Expired challenge is dropped, not sent.
    const s2 = await port.start(fakeBrowser("198.51.100.77"), null, { purpose: "SIGN_IN", email: "expired-mail@example.com" });
    const countBefore = seenKeys.length;
    clockMs += 301_000;
    await worker.tick();
    expect(seenKeys).toHaveLength(countBefore);
    expect((await db.pool.query("SELECT state, sealed FROM email_outbox WHERE challenge_id = $1", [s2.challengeId])).rows[0])
      .toEqual({ state: "DROPPED", sealed: null });

    // Notice uses notice/<id> idempotency key; two concurrent workers claim each row once.
    const noticeId = randomUUID();
    await db.pool.query(
      "INSERT INTO email_outbox (id, template, sealed, state, next_at, expires_at) VALUES ($1, 'EMAIL_CHANGED', $2, 'PENDING', $3, $4)",
      [noticeId, keys.seal(JSON.stringify({ to: "old@example.com" }), outboxUse(noticeId)), new Date(clockMs - 1000), new Date(clockMs + 3600_000)],
    );
    const noticeKeys: string[] = [];
    const w1 = createEmailOutboxWorker({ pool: db.pool, keys, adapter: { async send(i) { noticeKeys.push(i.idempotencyKey); return { state: "ACCEPTED", providerMessageId: "re_notice_1" }; } }, now: () => clockMs });
    const w2 = createEmailOutboxWorker({ pool: db.pool, keys, adapter: { async send(i) { noticeKeys.push(i.idempotencyKey); return { state: "ACCEPTED", providerMessageId: "re_notice_2" }; } }, now: () => clockMs });
    await Promise.all([w1.tick(), w2.tick()]);
    expect(noticeKeys).toEqual([`notice/${noticeId}`]);
  });

  it("verifies Resend webhook raw bytes, ignores forged/stale/duplicate, never regresses delivery, and never logs secrets (O-A15, O-A18, O-A57)", async () => {
    const emailLogs: string[] = [];
    const port = makePort({ log: (l) => emailLogs.push(l) });
    let app: FastifyInstance | null = null;
    try {
      app = await buildServer({
        publicOrigin: ORIGIN,
        pool: db.pool,
        health: healthy,
        logger: { level: "trace", stream: { write: (line) => emailLogs.push(line) } },
        ports: { identity: testIdentity(db.pool), emailSignIn: port },
        emailWebhook: { secret: WEBHOOK_SECRET, now: () => clockMs },
      });

      const opts = await app.inject({ method: "GET", url: "/v1/auth/options" });
      expect(opts.json()).toEqual({ email: true, wallet: false });
      const flowCookie = String(opts.headers["set-cookie"]).split(";")[0]!;

      // Origin check enforced on email mutations.
      const badOrigin = await app.inject({
        method: "POST", url: "/v1/auth/email/start",
        headers: { origin: "https://evil.example", "idempotency-key": randomUUID(), "content-type": "application/json", cookie: flowCookie },
        payload: JSON.stringify({ purpose: "SIGN_IN", email: "http@example.com" }),
      });
      expect(badOrigin.statusCode).toBe(403);
      expect(badOrigin.json().error.code).toBe("ORIGIN_REFUSED");

      const startRes = await app.inject({
        method: "POST", url: "/v1/auth/email/start",
        headers: { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json", cookie: flowCookie },
        payload: JSON.stringify({ purpose: "SIGN_IN", email: "http@example.com" }),
      });
      expect(startRes.statusCode).toBe(200);
      const { challengeId } = startRes.json() as { challengeId: string };
      const code = await latestCode(challengeId);

      // Mark outbox row as accepted with provider_id.
      await db.pool.query("UPDATE email_outbox SET state = 'ACCEPTED', provider_id = 're_wh_1', sealed = NULL, done_at = now() WHERE challenge_id = $1", [challengeId]);

      const ts = Math.floor(clockMs / 1000);
      const deliveredRaw = Buffer.from('{\n  "type": "email.delivered",\n  "data": { "email_id": "re_wh_1" }\n}', "utf8");

      // Forged webhook changes nothing.
      const forged = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_1", "svix-timestamp": String(ts), "svix-signature": "v1,AAAA" },
        payload: deliveredRaw,
      });
      expect(forged.statusCode).toBe(401);

      // Stale webhook (>5 min) changes nothing.
      const staleTs = ts - 301;
      const stale = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_stale", "svix-timestamp": String(staleTs), "svix-signature": signSvix("evt_stale", staleTs, deliveredRaw) },
        payload: deliveredRaw,
      });
      expect(stale.statusCode).toBe(401);

      // Oversized webhook body (>64 KB) is refused.
      const huge = Buffer.from(JSON.stringify({ type: "email.delivered", pad: "x".repeat(70_000) }), "utf8");
      const tooBig = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_big", "svix-timestamp": String(ts), "svix-signature": signSvix("evt_big", ts, huge) },
        payload: huge,
      });
      expect(tooBig.statusCode).toBe(413);

      // Valid webhook without Origin succeeds on exact raw bytes.
      const good = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_1", "svix-timestamp": String(ts), "svix-signature": signSvix("evt_1", ts, deliveredRaw) },
        payload: deliveredRaw,
      });
      expect(good.statusCode).toBe(200);
      expect((await db.pool.query("SELECT delivery FROM email_outbox WHERE provider_id = 're_wh_1'")).rows[0]!.delivery).toBe("DELIVERED");

      // Repeated event id changes nothing.
      const bouncedDup = Buffer.from(JSON.stringify({ type: "email.bounced", data: { email_id: "re_wh_1" } }), "utf8");
      const dup = await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_1", "svix-timestamp": String(ts), "svix-signature": signSvix("evt_1", ts, bouncedDup) },
        payload: bouncedDup,
      });
      expect(dup.statusCode).toBe(200);
      expect((await db.pool.query("SELECT delivery FROM email_outbox WHERE provider_id = 're_wh_1'")).rows[0]!.delivery).toBe("DELIVERED");

      // Webhook never signed anyone in or consumed the challenge.
      expect((await db.pool.query("SELECT 1 FROM users")).rowCount).toBe(0);
      expect((await db.pool.query("SELECT status FROM email_challenges WHERE id = $1", [challengeId])).rows[0]!.status).toBe("OPEN");

      // Delayed event after DELIVERED does not regress state; duplicate event id is ignored.
      const delayedRaw = Buffer.from(JSON.stringify({ type: "email.delivery_delayed", data: { email_id: "re_wh_1" } }), "utf8");
      await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_2", "svix-timestamp": String(ts), "svix-signature": signSvix("evt_2", ts, delayedRaw) },
        payload: delayedRaw,
      });
      expect((await db.pool.query("SELECT delivery FROM email_outbox WHERE provider_id = 're_wh_1'")).rows[0]!.delivery).toBe("DELIVERED");

      // Bounced updates from DELIVERED.
      const bouncedRaw = Buffer.from(JSON.stringify({ type: "email.bounced", data: { email_id: "re_wh_1" } }), "utf8");
      await app.inject({
        method: "POST", url: RESEND_WEBHOOK_PATH,
        headers: { "content-type": "application/json", "svix-id": "evt_3", "svix-timestamp": String(ts), "svix-signature": signSvix("evt_3", ts, bouncedRaw) },
        payload: bouncedRaw,
      });
      expect((await db.pool.query("SELECT delivery FROM email_outbox WHERE provider_id = 're_wh_1'")).rows[0]!.delivery).toBe("BOUNCED");

      // Verify over HTTP rotates flow cookie and sets HttpOnly SameSite=Strict session cookie.
      const verifyRes = await app.inject({
        method: "POST", url: "/v1/auth/email/verify",
        headers: { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json", cookie: flowCookie },
        payload: JSON.stringify({ challengeId, code }),
      });
      expect(verifyRes.statusCode).toBe(200);
      const cookies = verifyRes.headers["set-cookie"] as string[];
      expect(cookies.some((c) => /^sync_session=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/.test(c))).toBe(true);
      const newFlowCookie = cookies.find((c) => c.startsWith("sync_flow="))!.split(";")[0]!;
      expect(newFlowCookie).not.toBe(flowCookie);

      // Scan logs and ordinary columns for no plaintext code or full email address.
      const joinedLogs = emailLogs.join("\n");
      expect(joinedLogs).not.toContain(code);
      expect(joinedLogs).not.toContain("http@example.com");
      const ordinary = JSON.stringify([
        (await db.pool.query("SELECT id, purpose, lookup, user_id, asked_by, step_action, step_target, generation, verifier, key_id, failed_attempts, status FROM email_challenges")).rows,
        (await db.pool.query("SELECT id, challenge_id, generation, template, state, attempts, provider_id, delivery FROM email_outbox")).rows,
        (await db.pool.query("SELECT bucket, subject FROM login_usage")).rows,
        (await db.pool.query("SELECT event, kind FROM login_method_events")).rows,
      ]);
      expect(ordinary).not.toContain(code);
      expect(ordinary).not.toContain("http@example.com");

      // HTTPS origin sets Secure + __Host- cookies.
      const httpsApp = await buildServer({
        publicOrigin: "https://app.example",
        pool: db.pool,
        health: healthy,
        logger: false,
        ports: { identity: testIdentity(db.pool), emailSignIn: port },
      });
      try {
        const httpsOpts = await httpsApp.inject({ method: "GET", url: "/v1/auth/options" });
        const httpsFlow = String(httpsOpts.headers["set-cookie"]);
        expect(httpsFlow).toMatch(/^__Host-sync_flow=.*; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
      } finally {
        await httpsApp.close();
      }
    } finally {
      if (app) await app.close();
    }
  });
});
