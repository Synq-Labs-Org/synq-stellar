import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pruneExpired } from "../src/prune.ts";
import { temporaryDatabase } from "./db.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

describe("pruneExpired for sign-in tables", () => {
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  beforeAll(async () => { db = await temporaryDatabase(); });
  afterAll(() => db.drop());

  it("removes old sign-in rows while keeping recent ones and the monthly login_usage window", async () => {
    const pool = db.pool;
    const userId = randomUUID();
    await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'P', $2)", [userId, sha("net")]);
    const now = Date.now();
    const hoursAgo = (h: number) => new Date(now - h * 3600_000);
    const daysAgo = (d: number) => new Date(now - d * 86400_000);

    const oldChallenge = randomUUID();
    const freshChallenge = randomUUID();
    for (const [id, exp] of [[oldChallenge, daysAgo(2)], [freshChallenge, hoursAgo(-1)]] as const) {
      await pool.query(
        `INSERT INTO email_challenges (id, purpose, lookup, asked_by, generation, verifier, key_id, status, sent_at, expires_at)
         VALUES ($1, 'SIGN_IN', $2, $3, 1, $4, 'k1', 'OPEN', $5, $6)`,
        [id, sha(id), sha("flow"), sha("ver"), hoursAgo(1), exp],
      );
    }

    const oldAccepted = randomUUID();
    const oldPendingStillValid = randomUUID();
    const oldPendingExpired = randomUUID();
    const recentAccepted = randomUUID();
    await pool.query(
      "INSERT INTO email_outbox (id, template, sealed, state, expires_at, done_at) VALUES ($1, 'CODE', NULL, 'ACCEPTED', $2, $2)",
      [oldAccepted, daysAgo(8)],
    );
    await pool.query(
      "INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1, 'EMAIL_CHANGED', 'sealed', 'PENDING', $2)",
      [oldPendingStillValid, hoursAgo(-12)],
    );
    await pool.query(
      "INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1, 'CODE', 'sealed', 'UNKNOWN', $2)",
      [oldPendingExpired, daysAgo(9)],
    );
    await pool.query(
      "INSERT INTO email_outbox (id, template, sealed, state, expires_at, done_at) VALUES ($1, 'CODE', NULL, 'ACCEPTED', $2, $2)",
      [recentAccepted, daysAgo(2)],
    );

    await pool.query("INSERT INTO email_webhook_events (id, received_at) VALUES ('evt_old', $1), ('evt_new', $2)", [daysAgo(8), daysAgo(2)]);

    const oldStep = randomUUID();
    const newStep = randomUUID();
    for (const [id, exp] of [[oldStep, daysAgo(2)], [newStep, hoursAgo(-1)]] as const) {
      await pool.query(
        "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1, $2, $3, 'LINK_EMAIL', $4, 'EMAIL', $5)",
        [id, userId, sha("sess"), sha("tgt"), exp],
      );
    }

    const oldWallet = randomUUID();
    const newWallet = randomUUID();
    for (const [id, exp] of [[oldWallet, daysAgo(2)], [newWallet, hoursAgo(-1)]] as const) {
      await pool.query(
        `INSERT INTO wallet_login_challenges (id, purpose, asked_by, origin, network_id, epoch, address, method, payload, expires_at)
         VALUES ($1, 'SIGN_IN', $2, 'http://localhost', $3, '1', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', 'SEP53_MESSAGE', 'msg', $4)`,
        [id, sha("flow"), sha("net"), exp],
      );
    }

    await pool.query(
      "INSERT INTO login_usage (bucket, subject, at) VALUES ('email_service_send', $1, $2), ('email_service_send', $1, $3), ('email_service_send', $1, $4)",
      [sha("global"), daysAgo(40), daysAgo(20), hoursAgo(1)],
    );

    await pruneExpired(pool);

    const ids = async (table: string) =>
      (await pool.query<{ id: string }>(`SELECT id FROM ${table}`)).rows.map((r) => r.id).sort();

    expect(await ids("email_challenges")).toEqual([freshChallenge]);
    expect(await ids("email_outbox")).toEqual([oldPendingStillValid, recentAccepted].sort());
    expect(await ids("email_webhook_events")).toEqual(["evt_new"]);
    expect(await ids("step_ups")).toEqual([newStep]);
    expect(await ids("wallet_login_challenges")).toEqual([newWallet]);
    // Usage inside the 35-day window stays so the UTC monthly cap cannot be bypassed by pruning.
    expect((await pool.query("SELECT count(*)::int AS n FROM login_usage")).rows[0]!.n).toBe(2);
  });
});
