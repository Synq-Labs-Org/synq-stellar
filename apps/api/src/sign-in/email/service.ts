/**
 * Email sign-in service implementing EmailSignInPort.
 * One proof, one effect: challenge verification, consumption, principal resolution, link or step-up,
 * and session issuance all happen in a single database transaction.
 * Known and unknown addresses do the same work and produce the same response shape, status and errors.
 * Neither the code nor the full email address is ever logged or placed in an ordinary column or error.
 */
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import {
  ADDRESS_USE, admitFrom, allowedProofs, canonicalStep, confirmations, createSessions, hashToken, isBusinessStepAction, linkMethod, outboxUse, parseEmail, queueNotice,
  recordFirstPasskeyProof, recordStepUp, signInWith, stepTarget, type EmailKeys, type OutboxContent, type ProvenMethod,
} from "@sync-stellar/identity";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import type { EmailStarted, EmailStartRequest, LoginMethods, StepAction } from "@sync-stellar/schemas";
import type { Browser, EmailSignInPort, Holder, SignInOutcome } from "../../ports.ts";
import { checkWrongCodeLimit, DEFAULT_EMAIL_LIMITS, lockAddressLimit, lockSendLimits, recordWrongCode, reserveSend, type EmailLimits } from "./limits.ts";

type EmailPurpose = EmailStartRequest["purpose"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE_RE = /^[0-9]{6}$/;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function verifierInput(fields: {
  id: string;
  generation: number;
  purpose: EmailPurpose;
  lookup: string;
  askedBy: string;
  stepAction: string | null;
  stepTarget: string | null;
  code: string;
}): string {
  const parts = [
    "email-otp-v1",
    fields.id,
    String(fields.generation),
    fields.purpose,
    fields.lookup,
    fields.askedBy,
    fields.stepAction ?? "",
    fields.stepTarget ?? "",
    fields.code,
  ];
  return parts.map((p) => `${Buffer.byteLength(p, "utf8")}:${p}`).join("|");
}

interface ChallengeRow {
  id: string;
  purpose: EmailPurpose;
  lookup: string;
  sealed_email: string | null;
  user_id: string | null;
  asked_by: string;
  step_action: string | null;
  step_target: string | null;
  generation: number;
  verifier: string;
  key_id: string;
  failed_attempts: number;
  status: "OPEN" | "CONSUMED" | "SUPERSEDED" | "EXHAUSTED";
  sent_at: Date;
  expires_at: Date;
}

export interface EmailSignInPortOptions {
  readonly pool: Pool;
  readonly keys: EmailKeys;
  readonly networkId: string;
  readonly sessions: ReturnType<typeof createSessions>;
  readonly registrationsPerIpPerDay?: number;
  readonly limits?: Partial<EmailLimits>;
  readonly view: (userId: string) => Promise<LoginMethods>;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

/**
 * The challenge, locked after the limits of its address. Every path takes the limits first and rows second: a sign-in
 * also closes the address's other challenges, so two of them locking rows first would wait for each other.
 */
async function lockChallenge(db: PoolClient, id: string, lockLimits: (lookup: string) => Promise<void>): Promise<ChallengeRow | undefined> {
  const found = await db.query<{ lookup: string }>("SELECT lookup FROM email_challenges WHERE id = $1", [id]);
  if (!found.rows[0]) return undefined;
  await lockLimits(found.rows[0].lookup);
  return (await db.query<ChallengeRow>("SELECT * FROM email_challenges WHERE id = $1 FOR UPDATE", [id])).rows[0];
}

async function hasFreshStepUp(
  db: PoolClient,
  userId: string,
  sessionHash: string,
  action: StepAction,
  target: string,
): Promise<boolean> {
  const { rows } = await db.query<{ proof: "PASSKEY" | "WALLET" | "EMAIL" }>(
    `SELECT proof FROM step_ups
      WHERE user_id = $1 AND session_hash = $2 AND action = $3 AND target = $4
        AND used_at IS NULL AND expires_at > clock_timestamp()
      ORDER BY expires_at DESC LIMIT 1`,
    [userId, sessionHash, action, target],
  );
  if (!rows[0]) return false;
  return (await confirmations(db, userId)).includes(rows[0].proof);
}

async function queueCodeOutbox(
  db: PoolClient,
  keys: EmailKeys,
  challengeId: string,
  generation: number,
  deliverTo: string,
  code: string,
  expiresAt: Date,
  nowDate: Date,
): Promise<void> {
  const outboxId = randomUUID();
  const content: OutboxContent = { to: deliverTo, code };
  const sealed = keys.seal(JSON.stringify(content), outboxUse(outboxId));
  await db.query(
    `INSERT INTO email_outbox (id, challenge_id, generation, template, sealed, state, next_at, expires_at)
     VALUES ($1, $2, $3, 'CODE', $4, 'PENDING', $5, $6)`,
    [outboxId, challengeId, generation, sealed, nowDate, expiresAt],
  );
}

async function dropUnsentOutbox(db: PoolClient, challengeId: string, nowDate: Date, beforeGeneration?: number): Promise<void> {
  if (beforeGeneration !== undefined) {
    await db.query(
      `UPDATE email_outbox SET state = 'DROPPED', sealed = NULL, done_at = $2
        WHERE challenge_id = $1 AND generation < $3 AND state IN ('PENDING','UNKNOWN')`,
      [challengeId, nowDate, beforeGeneration],
    );
    return;
  }
  await db.query(
    `UPDATE email_outbox SET state = 'DROPPED', sealed = NULL, done_at = $2
      WHERE challenge_id = $1 AND state IN ('PENDING','UNKNOWN')`,
    [challengeId, nowDate],
  );
}

export function emailSignInPort(options: EmailSignInPortOptions): EmailSignInPort {
  const { pool, keys, networkId, sessions, view } = options;
  const registrationsPerIpPerDay = options.registrationsPerIpPerDay ?? 20;
  const limits: EmailLimits = { ...DEFAULT_EMAIL_LIMITS, ...options.limits };
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;

  return {
    enabled: true,

    async start(browser: Browser, holder: Holder | null, input: EmailStartRequest): Promise<EmailStarted> {
      const purpose = input.purpose;
      if (purpose !== "SIGN_IN" && !holder) throw new Refusal("UNAUTHENTICATED");

      let parsedDeliver: string | undefined;
      let parsedLookup: string | undefined;
      let step: { action: StepAction; target: string } | null = null;

      if (purpose === "STEP_UP") {
        step = canonicalStep(keys, input.step);
        if (isBusinessStepAction(step.action)) {
          const allowed = await allowedProofs(pool, holder!.userId, step.action);
          throw new Refusal("CONFIRMATION_REQUIRED", allowed.length ? {} : { field: "PASSKEY_REQUIRED" });
        }
      } else {
        const addr = parseEmail(input.email);
        parsedDeliver = addr.deliver;
        parsedLookup = keys.lookup(addr);
      }

      const nowMs = now();
      const nowDate = new Date(nowMs);
      const expiresAt = new Date(nowMs + limits.challengeTtlSeconds * 1000);
      const ipHash = sha256(browser.ip);
      const challengeId = randomUUID();
      const code = generateCode();

      const started = await withTransaction(pool, async (db): Promise<EmailStarted> => {
        let lookup: string;
        let deliverTo: string;
        let sealedEmail: string;
        let userId: string | null = null;
        let askedBy: string;

        if (purpose === "SIGN_IN") {
          // Even if a session is present, SIGN_IN is an ordinary sign-in bound to the browser flow cookie.
          lookup = parsedLookup!;
          deliverTo = parsedDeliver!;
          sealedEmail = keys.seal(deliverTo, ADDRESS_USE);
          askedBy = browser.flow;
        } else if (purpose === "STEP_UP") {
          userId = holder!.userId;
          askedBy = holder!.hash;
          if (!(await confirmations(db, userId)).includes("EMAIL")) {
            throw new Refusal("CONFIRMATION_REQUIRED");
          }
          const { rows } = await db.query<{ lookup: string; sealed_email: string }>(
            "SELECT lookup, sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL",
            [userId],
          );
          if (!rows[0] || !rows[0].sealed_email) throw new Refusal("CONFIRMATION_REQUIRED");
          lookup = rows[0].lookup;
          sealedEmail = rows[0].sealed_email;
          deliverTo = keys.open(sealedEmail, ADDRESS_USE);
        } else {
          userId = holder!.userId;
          askedBy = holder!.hash;
          lookup = parsedLookup!;
          deliverTo = parsedDeliver!;
          sealedEmail = keys.seal(deliverTo, ADDRESS_USE);
          const action: StepAction = purpose === "LINK" ? "LINK_EMAIL" : "CHANGE_EMAIL";
          const target = stepTarget(action, lookup);
          // Refuse early if no unspent matching step-up exists, without spending it yet.
          if (!(await hasFreshStepUp(db, userId, askedBy, action, target))) {
            throw new Refusal("CONFIRMATION_REQUIRED");
          }
          const existing = await db.query(
            "SELECT 1 FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL",
            [userId],
          );
          if (Boolean(existing.rowCount) !== (purpose === "CHANGE")) {
            throw new Refusal("LOGIN_METHOD_STATE");
          }
        }

        await reserveSend(db, { ipHash, lookup, now: nowDate, limits });

        const signed = keys.sign(verifierInput({
          id: challengeId,
          generation: 1,
          purpose,
          lookup,
          askedBy,
          stepAction: step?.action ?? null,
          stepTarget: step?.target ?? null,
          code,
        }));

        await db.query(
          `INSERT INTO email_challenges (
             id, purpose, lookup, sealed_email, user_id, asked_by, step_action, step_target,
             generation, verifier, key_id, failed_attempts, status, sent_at, expires_at, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,0,'OPEN',$11,$12,$11)`,
          [
            challengeId, purpose, lookup, sealedEmail, userId, askedBy,
            step?.action ?? null, step?.target ?? null,
            signed.digest, signed.keyId, nowDate, expiresAt,
          ],
        );

        await queueCodeOutbox(db, keys, challengeId, 1, deliverTo, code, expiresAt, nowDate);
        return {
          challengeId,
          expiresInSeconds: limits.challengeTtlSeconds,
          resendAfterSeconds: limits.resendCooldownSeconds,
        };
      });

      log(`email challenge started id=${challengeId} purpose=${purpose}`);
      return started;
    },

    async resend(browser: Browser, holder: Holder | null, challengeId: string): Promise<EmailStarted> {
      if (!UUID_RE.test(challengeId)) throw new Refusal("CODE_INVALID");
      const nowMs = now();
      const nowDate = new Date(nowMs);
      const code = generateCode();

      const result = await withTransaction(pool, async (db): Promise<EmailStarted> => {
        const row = await lockChallenge(db, challengeId, (lookup) => lockSendLimits(db, lookup));
        if (!row) throw new Refusal("CODE_INVALID");

        const expectedAskedBy = row.purpose === "SIGN_IN"
          ? browser.flow
          : (holder && holder.userId === row.user_id ? holder.hash : null);
        if (!expectedAskedBy || !equalHex(row.asked_by, expectedAskedBy)) {
          throw new Refusal("CODE_INVALID");
        }
        if (row.status !== "OPEN" || row.expires_at.getTime() <= nowMs || !row.sealed_email) {
          throw new Refusal("CODE_INVALID");
        }
        if (nowMs - row.sent_at.getTime() < limits.resendCooldownSeconds * 1000) {
          throw new Refusal("RATE_LIMITED");
        }

        await reserveSend(db, { lookup: row.lookup, now: nowDate, limits });

        const nextGeneration = row.generation + 1;
        // A new code gets the whole time its email promises. Wrong tries carry over, and sends are counted per address.
        const expiresAt = new Date(nowMs + limits.challengeTtlSeconds * 1000);
        const deliverTo = keys.open(row.sealed_email, ADDRESS_USE);
        const signed = keys.sign(verifierInput({
          id: row.id,
          generation: nextGeneration,
          purpose: row.purpose,
          lookup: row.lookup,
          askedBy: row.asked_by,
          stepAction: row.step_action,
          stepTarget: row.step_target,
          code,
        }));

        await db.query(
          "UPDATE email_challenges SET generation = $2, verifier = $3, key_id = $4, sent_at = $5, expires_at = $6 WHERE id = $1",
          [row.id, nextGeneration, signed.digest, signed.keyId, nowDate, expiresAt],
        );
        await dropUnsentOutbox(db, row.id, nowDate, nextGeneration);
        await queueCodeOutbox(db, keys, row.id, nextGeneration, deliverTo, code, expiresAt, nowDate);

        return {
          challengeId: row.id,
          expiresInSeconds: limits.challengeTtlSeconds,
          resendAfterSeconds: limits.resendCooldownSeconds,
        };
      });

      log(`email challenge resent id=${challengeId}`);
      return result;
    },

    async verify(browser: Browser, holder: Holder | null, input: { challengeId: string; code: string }): Promise<SignInOutcome> {
      if (!UUID_RE.test(input.challengeId) || !CODE_RE.test(input.code)) {
        throw new Refusal("CODE_INVALID");
      }
      const nowMs = now();
      const nowDate = new Date(nowMs);
      const ipHash = sha256(browser.ip);

      type TxOutcome =
        | { readonly ok: false; readonly error: Refusal }
        | { readonly ok: true; readonly outcome: SignInOutcome }
        | { readonly ok: true; readonly linkedUserId: string };

      const txResult = await withTransaction(pool, async (db): Promise<TxOutcome> => {
        const row = await lockChallenge(db, input.challengeId, (lookup) => lockAddressLimit(db, lookup));
        if (!row) return { ok: false, error: new Refusal("CODE_INVALID") };

        if (row.status !== "OPEN" || row.expires_at.getTime() <= nowMs) {
          return { ok: false, error: new Refusal("CODE_INVALID") };
        }

        // Wrong browser or session: refuse like a wrong code without burning the rightful owner's tries.
        const expectedAskedBy = row.purpose === "SIGN_IN"
          ? browser.flow
          : (holder && holder.userId === row.user_id ? holder.hash : null);
        if (!expectedAskedBy || !equalHex(row.asked_by, expectedAskedBy)) {
          return { ok: false, error: new Refusal("CODE_INVALID") };
        }

        if (row.failed_attempts >= limits.maxAttempts) {
          await db.query("UPDATE email_challenges SET status = 'EXHAUSTED', sealed_email = NULL WHERE id = $1", [row.id]);
          await dropUnsentOutbox(db, row.id, nowDate);
          return { ok: false, error: new Refusal("CODE_INVALID") };
        }

        if (!(await checkWrongCodeLimit(db, row.lookup, nowDate, limits))) {
          return { ok: false, error: new Refusal("RATE_LIMITED") };
        }

        let expectedDigest: string;
        try {
          expectedDigest = keys.sign(verifierInput({
            id: row.id,
            generation: row.generation,
            purpose: row.purpose,
            lookup: row.lookup,
            askedBy: row.asked_by,
            stepAction: row.step_action,
            stepTarget: row.step_target,
            code: input.code,
          }), row.key_id).digest;
        } catch {
          return { ok: false, error: new Refusal("CODE_INVALID") };
        }

        if (!equalHex(row.verifier, expectedDigest)) {
          const nextAttempts = row.failed_attempts + 1;
          const exhausted = nextAttempts >= limits.maxAttempts;
          await db.query(
            `UPDATE email_challenges
                SET failed_attempts = $2,
                    status = CASE WHEN $3 THEN 'EXHAUSTED' ELSE status END,
                    sealed_email = CASE WHEN $3 THEN NULL ELSE sealed_email END
              WHERE id = $1`,
            [row.id, nextAttempts, exhausted],
          );
          if (exhausted) await dropUnsentOutbox(db, row.id, nowDate);
          await recordWrongCode(db, row.lookup, nowDate);
          // Return so the transaction commits the recorded failed attempt before refusing.
          return { ok: false, error: new Refusal("CODE_INVALID") };
        }

        if (!row.sealed_email) return { ok: false, error: new Refusal("CODE_INVALID") };

        await db.query(
          "UPDATE email_challenges SET status = 'CONSUMED', consumed_at = $2, sealed_email = NULL WHERE id = $1",
          [row.id, nowDate],
        );
        await dropUnsentOutbox(db, row.id, nowDate);

        if (row.purpose === "SIGN_IN") {
          // Supersede any other open sign-in challenges for the same recipient.
          const others = await db.query<{ id: string }>(
            `UPDATE email_challenges SET status = 'SUPERSEDED', sealed_email = NULL
              WHERE lookup = $1 AND purpose = 'SIGN_IN' AND status = 'OPEN' AND id <> $2
              RETURNING id`,
            [row.lookup, row.id],
          );
          for (const other of others.rows) await dropUnsentOutbox(db, other.id, nowDate);

          const proven: ProvenMethod = { kind: "EMAIL", lookup: row.lookup, sealed: row.sealed_email };
          const { userId } = await signInWith(db, proven, networkId, admitFrom(ipHash, registrationsPerIpPerDay));
          const issued = await sessions.issue(userId, { method: "EMAIL", platform: browser.platform }, db);
          await recordFirstPasskeyProof(db, userId, hashToken(issued.token), "EMAIL");
          return {
            ok: true,
            outcome: { result: "SIGNED_IN", session: { user: issued.user, expiresAt: issued.expiresAt, token: issued.token } },
          };
        }

        if (row.purpose === "STEP_UP") {
          await recordStepUp(
            db,
            holder!.userId,
            holder!.hash,
            { action: row.step_action as StepAction, target: row.step_target! },
            "EMAIL",
          );
          return { ok: true, outcome: { result: "CONFIRMED" } };
        }

        // LINK or CHANGE: keep the challenge consumed even if linkMethod refuses (one proof, one effect).
        const replace = row.purpose === "CHANGE";
        const proven: ProvenMethod = { kind: "EMAIL", lookup: row.lookup, sealed: row.sealed_email };
        await db.query("SAVEPOINT link_effect");
        try {
          const { replaced } = await linkMethod(db, holder!.userId, holder!.hash, proven, replace);
          if (replace && replaced) await queueNotice(db, keys, "EMAIL_CHANGED", replaced);
          await db.query("RELEASE SAVEPOINT link_effect");
          return { ok: true, linkedUserId: holder!.userId };
        } catch (error) {
          await db.query("ROLLBACK TO SAVEPOINT link_effect");
          if (error instanceof Refusal) return { ok: false, error };
          throw error;
        }
      });

      if (!txResult.ok) {
        log(`email verify refused id=${input.challengeId} code=${txResult.error.code}`);
        throw txResult.error;
      }
      if ("linkedUserId" in txResult) {
        log(`email verify linked id=${input.challengeId}`);
        return { result: "LINKED", methods: await view(txResult.linkedUserId) };
      }
      log(`email verify ok id=${input.challengeId} result=${txResult.outcome.result}`);
      return txResult.outcome;
    },
  };
}
