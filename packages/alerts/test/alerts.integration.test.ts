/** LOCAL_INTEGRATION: the real schema and worker, with a push service that is only a function. Nothing leaves the machine. */
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import webpush from "web-push";
import { endSignIn } from "../../identity/src/closing.ts";
import { alertKeysFromEnv } from "../../../apps/api/src/alerts/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { befriend, hex, person, service, XLM } from "../../requests/test/fixtures.ts";
import {
  createAlertsWorker, DEVICE_LIMIT, endpointAllowed, PER_HOUR, SOURCES, unsubscribe, keysAllowed, preferencesOf, raiseAlert, safeName, savePreferences, subscribe, webPushSender,
  type Send, type Sent,
} from "../src/index.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); });
afterAll(async () => { await db.drop(); });

const device = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${hex()}`, p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};

async function signedIn(userId: string) {
  const session = hex();
  await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '12 hours')", [session, userId]);
  return session;
}

/** A member whose device has been waiting a minute, so that what happens now is after it. */
async function member() {
  const userId = await person(db.pool);
  const session = await signedIn(userId);
  const at = device();
  await subscribe(db.pool, userId, session, at);
  await db.pool.query("UPDATE push_subscriptions SET created_at = now() - interval '1 minute' WHERE endpoint = $1", [at.endpoint]);
  await db.pool.query("UPDATE sessions SET created_at = now() - interval '2 minutes' WHERE token_hash = $1", [session]);
  return { userId, session, at };
}

function run(answer: Sent = "SENT") {
  const sent: { endpoint: string; title: string; body: string; path: string; urgent: boolean }[] = [];
  const lines: string[] = [];
  const send: Send = async (to, payload, urgent) => { sent.push({ ...JSON.parse(payload), endpoint: to.endpoint, urgent }); return answer; };
  const worker = createAlertsWorker({ pool: db.pool, send, log: (line) => lines.push(line) });
  return { worker, sent, lines, to: (endpoint: string) => sent.filter((s) => s.endpoint === endpoint).map((s) => s.title) };
}
const count = async (sql: string, ...values: unknown[]) => (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]!.n;

describe("what is told", () => {
  it("reads every source on the real schema without one failing", async () => {
    const { worker, lines } = run();
    await worker.tick();
    expect(lines).toEqual([]);
  });

  it("says once that someone asks to be paid, that a vote is needed, and that a message came if messages are wanted", async () => {
    const asker = await member();
    const payer = await member();
    await befriend(db.pool, asker.userId, payer.userId);
    await db.pool.query("UPDATE users SET display_name = 'Ben' WHERE id = $1", [asker.userId]);
    const { requests } = service(db.pool);
    await requests.create(asker.userId, randomUUID(), { personId: payer.userId, assetId: XLM.id, amountAtoms: "987654321" });
    const group = randomUUID();
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Lisbon trip', $3)", [group, hex(), asker.userId]);
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'CREATOR', 'ACTIVE'), ($1, $3, 'MEMBER', 'ACTIVE')", [group, asker.userId, payer.userId]);
    await db.pool.query("SELECT append_system_event($1, 'MANDATE_PROPOSED', '{}'::jsonb, 'p')", [group]);

    const t = run();
    await t.worker.tick();
    await t.worker.tick();
    expect(t.to(payer.at.endpoint).sort()).toEqual(["Ben asks you to pay", "Your vote is needed"]);
    expect(t.sent.find((s) => s.title === "Your vote is needed")).toMatchObject({ body: "Lisbon trip", path: `#/g/${group}` });
    expect(JSON.stringify(t.sent)).not.toContain("987654321");
  });

  it("warns of a new sign-in and a new passkey on the other devices, whatever was switched off", async () => {
    const m = await member();
    await savePreferences(db.pool, m.userId, { money: false, votes: false, goals: false, messages: false });
    await signedIn(m.userId);
    await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1, $2, '\\x04', 'EMULATOR', 'RECOVERY')", [hex(), m.userId]);
    await raiseAlert(db.pool, { userId: m.userId, event: "money_received", key: "off" });
    const t = run();
    await t.worker.tick();
    expect(t.to(m.at.endpoint).sort()).toEqual(["A passkey was added", "New sign-in to your account"]);
    expect(t.sent.filter((s) => s.endpoint === m.at.endpoint).every((s) => s.urgent)).toBe(true);
  });

  it("never puts an amount, a code or a hidden mark on a lock screen", async () => {
    expect([null, "", "Trip 5 XLM", "$40 for rent", "code 482913", "USDC 12"].map(safeName)).toEqual(Array(6).fill(null));
    expect(safeName("Lisbon\n\u202Etrip")).toBe("Lisbon trip");
    const m = await member();
    await raiseAlert(db.pool, { userId: m.userId, event: "goal_reached", key: "g1", label: "Save 500 EURC" });
    const t = run();
    await t.worker.tick();
    expect(t.sent.filter((s) => s.endpoint === m.at.endpoint)).toEqual([expect.objectContaining({ title: "Goal reached", body: "Open Sync to see it." })]);
  });
});

describe("devices", () => {
  it("stop being told once signed out, and their rows go", async () => {
    const m = await member();
    await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: "v" });
    await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [m.session]);
    const t = run();
    await t.worker.tick();
    expect(t.to(m.at.endpoint)).toEqual([]);
    expect(await count("push_subscriptions WHERE user_id = $1", m.userId)).toBe(0);
  });

  it("are still told after the session lapses, but not for ever", async () => {
    const m = await member();
    await db.pool.query("UPDATE sessions SET expires_at = now() - interval '1 day' WHERE token_hash = $1", [m.session]);
    await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: "v" });
    const t = run();
    await t.worker.tick();
    expect(t.to(m.at.endpoint)).toEqual(["Your vote is needed"]);
    await db.pool.query("UPDATE sessions SET expires_at = now() - interval '31 days' WHERE token_hash = $1", [m.session]);
    await t.worker.tick();
    expect(await count("push_subscriptions WHERE user_id = $1", m.userId)).toBe(0);
  });

  it("are forgotten when the push service says they are gone", async () => {
    const m = await member();
    await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: "v" });
    await run("GONE").worker.tick();
    expect(await count("push_subscriptions WHERE user_id = $1", m.userId)).toBe(0);
  });

  it("are tried five times with longer waits, then left alone", async () => {
    const m = await member();
    await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: "v" });
    const t = run("RETRY");
    const due = () => db.pool.query("UPDATE alert_deliveries SET next_at = now()");
    await t.worker.tick();
    await t.worker.tick();
    expect(t.to(m.at.endpoint)).toHaveLength(1);
    for (let i = 0; i < 6; i++) { await due(); await t.worker.tick(); }
    expect(t.to(m.at.endpoint)).toHaveLength(5);
  });

  it("move to whoever signs in on them now, and only the newest ten are kept", async () => {
    const [first, second] = [await member(), await member()];
    await subscribe(db.pool, second.userId, second.session, first.at);
    expect(await count("push_subscriptions WHERE user_id = $1", first.userId)).toBe(0);
    for (let i = 0; i < DEVICE_LIMIT + 2; i++) await subscribe(db.pool, second.userId, second.session, device());
    expect(await count("push_subscriptions WHERE user_id = $1", second.userId)).toBe(DEVICE_LIMIT);
  });

  it("starts from the usual choices, with messages off", async () => {
    expect(await preferencesOf(db.pool, await person(db.pool))).toEqual({ money: true, votes: true, goals: true, messages: false });
  });
});

describe("nothing private, and no flood", () => {
  it("reads no private table, and a private notice says only to open Sync", async () => {
    expect(Object.values(SOURCES).filter((sql) => /private/i.test(sql))).toEqual([]);
    const [m, other] = [await member(), await member()];
    await raiseAlert(db.pool, { userId: m.userId, event: "payment_asked", key: "p", actorId: other.userId, label: "Rent", private: true });
    const t = run();
    await t.worker.tick();
    expect(t.sent.filter((s) => s.endpoint === m.at.endpoint)).toEqual([expect.objectContaining({ title: "Sync", body: "Open Sync.", path: "#/" })]);
    expect((await db.pool.query("SELECT event, actor_id, label FROM alerts WHERE user_id = $1", [m.userId])).rows).toEqual([{ event: "private", actor_id: null, label: null }]);
  });

  it("sends one member at most so many an hour, security alerts aside", async () => {
    const m = await member();
    const t = run();
    for (let i = 0; i < PER_HOUR + 5; i++) await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: `v${i}` });
    await t.worker.tick();
    for (let i = 0; i < 3; i++) await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: `w${i}` });
    await raiseAlert(db.pool, { userId: m.userId, event: "passkey_added", key: "k" });
    for (let i = 0; i < 2; i++) await t.worker.tick();
    expect(t.to(m.at.endpoint).filter((title) => title === "Your vote is needed")).toHaveLength(PER_HOUR);
    expect(t.to(m.at.endpoint)).toContain("A passkey was added");
  });
});

describe("stopping", () => {
  /** An alert already waiting for a second try when the member stops. */
  async function waiting() {
    const m = await member();
    await raiseAlert(db.pool, { userId: m.userId, event: "approval_needed", key: "v" });
    const t = run("RETRY");
    await t.worker.tick();
    expect(t.to(m.at.endpoint)).toHaveLength(1);
    const again = async () => {
      await db.pool.query("UPDATE alert_deliveries SET next_at = now()");
      await raiseAlert(db.pool, { userId: m.userId, event: "new_sign_in", key: "after" });
      await t.worker.tick();
      expect(t.to(m.at.endpoint)).toHaveLength(1);
      expect(await count("push_subscriptions WHERE user_id = $1", m.userId)).toBe(0);
    };
    return { ...m, again };
  }

  it("is at once on signing out", async () => {
    const m = await waiting();
    await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [m.session]);
    await m.again();
  });

  it("is at once on removing the device", async () => {
    const m = await waiting();
    await unsubscribe(db.pool, m.userId, m.at.endpoint);
    await m.again();
  });

  it("is at once on closing the account, and every address goes", async () => {
    const m = await waiting();
    await savePreferences(db.pool, m.userId, { money: true, votes: true, goals: true, messages: true });
    const client = await db.pool.connect();
    try { await endSignIn(client, m.userId, null); } finally { client.release(); }
    expect([await count("alerts WHERE user_id = $1", m.userId), await count("alert_preferences WHERE user_id = $1", m.userId)]).toEqual([0, 0]);
    await m.again();
  });
});

describe("who the push services are told is sending", () => {
  const keys = { PUSH_PUBLIC_KEY: "a", PUSH_PRIVATE_KEY: "b" };

  it("comes from settings and is a web address, never a person's", () => {
    expect(alertKeysFromEnv({})).toBeNull();
    expect(alertKeysFromEnv({ ...keys, PUSH_SUBJECT: "https://synqlabs.world" })!.subject).toBe("https://synqlabs.world");
    for (const subject of [undefined, "", "mailto:someone@example.com", "someone@example.com", "https://me@synqlabs.world", "http://synqlabs.world", "https://localhost"]) {
      expect(() => alertKeysFromEnv({ ...keys, ...(subject === undefined ? {} : { PUSH_SUBJECT: subject }) }), String(subject)).toThrow("PUSH_SUBJECT");
    }
  });

  it("has no email address written anywhere in the alert code", () => {
    const root = new URL("../../../", import.meta.url);
    const files = ["packages/alerts/src", "apps/api/src/alerts", "scripts/alerts"].flatMap((dir) => {
      const at = new URL(`${dir}/`, root);
      return existsSync(at) ? readdirSync(at).map((name) => new URL(name, at)) : [];
    });
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) expect(readFileSync(file, "utf8"), file.pathname).not.toMatch(/mailto:|[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z]{2,}/i);
  });
});

describe("the push address", () => {
  it("is called only where it is a push service's own, over https", () => {
    for (const good of ["https://fcm.googleapis.com/fcm/send/a", "https://web.push.apple.com/QQ", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://wns2-par02p.notify.windows.com/w/?token=a"]) {
      expect(endpointAllowed(good), good).toBe(true);
    }
    for (const bad of [
      "http://fcm.googleapis.com/a", "https://127.0.0.1/a", "https://[::1]/a", "https://localhost/a", "https://169.254.169.254/latest", "https://2130706433/a",
      "https://fcm.googleapis.com:8443/a", "https://user@fcm.googleapis.com/a", "https://fcm.googleapis.com.evil.example/a", "https://evilpush.apple.com.example/a",
      "https://fcm.googleapis.com@10.0.0.1/a", "https://notify.windows.com.internal/a", "file:///etc/passwd", "not a url",
    ]) expect(endpointAllowed(bad), bad).toBe(false);
    expect(keysAllowed("AAAA", "AAAA")).toBe(false);
    const d = device();
    expect(keysAllowed(d.p256dh, d.auth)).toBe(true);
  });

  it("carries only the encrypted words, and a refused address is never called", async () => {
    const keys = { ...webpush.generateVAPIDKeys(), subject: "https://synqlabs.world" };
    const calls: Buffer[] = [];
    const send = webPushSender(keys, async (subscription, payload, options) => {
      const request = webpush.generateRequestDetails(subscription, payload!, options);
      calls.push(request.body!);
      expect(Object.keys(request.headers).map((h) => h.toLowerCase()).sort()).toEqual(["authorization", "content-encoding", "content-length", "content-type", "ttl", "urgency"]);
      return { statusCode: 201, body: "", headers: {} };
    });
    expect(await send(device(), JSON.stringify({ title: "Your vote is needed" }), false)).toBe("SENT");
    expect(calls[0]!.toString("latin1")).not.toContain("vote");
    expect(await send({ ...device(), endpoint: "https://10.0.0.1/a" }, "x", false)).toBe("GONE");
    expect(calls).toHaveLength(1);
    const answering = (statusCode?: number) => webPushSender(keys, async () => { throw Object.assign(new Error("x"), { statusCode }); })(device(), "x", false);
    expect([await answering(410), await answering(404), await answering(429), await answering(503), await answering(), await answering(400)])
      .toEqual(["GONE", "GONE", "RETRY", "RETRY", "RETRY", "FAILED"]);
  });
});
