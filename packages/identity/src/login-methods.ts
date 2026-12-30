/**
 * Managing how a member signs in, confirming changes by passkey, listing and ending sessions, and finishing a new
 * member's profile once. Reuses the existing WebAuthn ceremony code, username rules and principal logic.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { STEP_ACTIONS, type ChallengeResponse, type CompleteProfileRequest, type LoginMethods, type SessionList, type StepAction, type StepRequest, type StepUpVerifyRequest } from "@sync-stellar/schemas";
import { createChallengeStore, type ChallengeRecord } from "./challenges.ts";
import { passkeysThatMayClose } from "./closing.ts";
import { checkRelyingParty, type RelyingParty } from "./config.ts";
import { ADDRESS_USE, canonicalStep, maskEmail, queueNotice, type EmailKeys } from "./email-address.ts";
import { allowedProofs, confirmations, firstPasskeyProofReady, isBusinessStepAction, recordStepUp, removeMethod } from "./principals.ts";
import { authFailed } from "./refuse.ts";
import { readRules, ruleOf } from "./rules.ts";
import { owned, requireUsername, requireDisplayName } from "./usernames.ts";
import { CHALLENGE_UUID } from "./wallets.ts";
import { verifyAssertion } from "./webauthn.ts";

const STEP_UP_TTL_SECONDS = 300;
const STEP_UP_PURPOSE = new RegExp(`^STEP_UP:(${STEP_ACTIONS.join("|")}):([0-9a-f]{64})$`);

interface MethodRow {
  id: string;
  kind: "EMAIL" | "WALLET";
  sealed_email: string | null;
  address: string | null;
  verified_at: Date;
}

interface SessionRow {
  id: string;
  method: "PASSKEY" | "EMAIL" | "WALLET";
  platform: string | null;
  created_at: Date;
  expires_at: Date;
  current: boolean;
}

interface CredentialRow {
  credential_id: string;
  user_id: string;
  public_key: Buffer;
  authenticator_kind: "PLATFORM" | "EMULATOR";
  role: "OWNER" | "RECOVERY";
  revoked_at: Date | null;
}

interface ChallengeRow {
  id: string;
  challenge: Buffer;
  purpose: string;
  user_id: string | null;
  origin: string;
  rp_id: string;
  bound_hash: string | null;
  expires_at: Date;
  consumed_at: Date | null;
}

/** The member's ways of signing in, with the email masked. Safe to share with the email service. */
export async function viewLoginMethods(pool: Pool, keys: EmailKeys | null, userId: string, sessionHash?: string): Promise<LoginMethods> {
  const [{ rows: methodRows }, { rows: passkeyRows }, confirmWith] = await Promise.all([
    pool.query<MethodRow>(
      "SELECT id, kind, sealed_email, address, verified_at FROM login_methods WHERE user_id = $1 AND removed_at IS NULL ORDER BY verified_at, id",
      [userId],
    ),
    pool.query<{ n: number }>("SELECT count(*)::int AS n FROM credentials WHERE user_id = $1 AND revoked_at IS NULL", [userId]),
    confirmations(pool, userId),
  ]);
  const emailRow = methodRows.find((r) => r.kind === "EMAIL");
  const email = emailRow
    ? {
      id: emailRow.id,
      masked: keys && emailRow.sealed_email ? maskEmail(keys.open(emailRow.sealed_email, ADDRESS_USE)) : "…",
      verifiedAt: emailRow.verified_at.toISOString(),
    }
    : null;
  const wallets = methodRows
    .filter((r) => r.kind === "WALLET")
    .map((r) => ({ id: r.id, address: r.address!, verifiedAt: r.verified_at.toISOString() }));
  const ready = sessionHash === undefined ? {} : { firstPasskeyReady: await firstPasskeyProofReady(pool, userId, sessionHash) };
  return { email, wallets, passkeys: passkeyRows[0]!.n, confirmWith, ...ready };
}

export function createLoginMethodsService(config: {
  pool: Pool;
  client: ChainClient;
  relyingParty: RelyingParty;
  webauthnVerifier: string;
  allowEmulator?: boolean;
  keys?: EmailKeys | null;
  onInvited?: (userId: string, inviteHash: string) => Promise<void>;
  now?: () => number;
}) {
  const { pool, client, relyingParty: rp, webauthnVerifier, keys = null, onInvited } = config;
  checkRelyingParty(rp);
  const now = config.now ?? Date.now;
  const allowEmulator = config.allowEmulator ?? false;
  const store = createChallengeStore(pool);

  const requireOrigin = (origin: string) => {
    if (!rp.origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
  };

  const view = (userId: string, sessionHash?: string): Promise<LoginMethods> => viewLoginMethods(pool, keys, userId, sessionHash);

  const consumeChallenge = (id: string, userId: string, sessionHash: string) =>
    pool.query("UPDATE challenges SET consumed_at = $2 WHERE id = $1 AND user_id = $3 AND bound_hash = $4 AND consumed_at IS NULL",
      [id, new Date(now()), userId, sessionHash]);

  return {
    view,

    async remove(holder: { readonly userId: string; readonly hash: string }, methodId: string): Promise<LoginMethods> {
      await withTransaction(pool, async (db) => {
        const removed = await removeMethod(db, holder.userId, holder.hash, methodId);
        if (!keys) return;
        if (removed.kind === "EMAIL" && removed.sealed) {
          await queueNotice(db, keys, "METHOD_REMOVED", removed.sealed);
          return;
        }
        const email = await db.query<{ sealed_email: string }>(
          "SELECT sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL",
          [holder.userId],
        );
        if (email.rows[0]?.sealed_email) {
          await queueNotice(db, keys, "METHOD_REMOVED", email.rows[0].sealed_email);
        }
      });
      return view(holder.userId);
    },

    async stepUpChallenge(
      holder: { readonly userId: string; readonly hash: string },
      origin: string,
      step: StepRequest,
    ): Promise<ChallengeResponse> {
      requireOrigin(origin);
      const canonical = canonicalStep(keys, step);
      const allowed = await allowedProofs(pool, holder.userId, canonical.action);
      if (!allowed.includes("PASSKEY")) {
        throw new Refusal("CONFIRMATION_REQUIRED", isBusinessStepAction(canonical.action) && !allowed.length ? { field: "PASSKEY_REQUIRED" } : {});
      }
      const { rows } = await pool.query<{ credential_id: string }>(
        "SELECT credential_id FROM credentials WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at",
        [holder.userId],
      );
      if (!rows.length) throw new Refusal("CONFIRMATION_REQUIRED");
      let offered = rows.map((r) => r.credential_id);
      if (canonical.action === "CLOSE_ACCOUNT") {
        offered = await passkeysThatMayClose(pool, holder.userId);
        if (!offered.length) throw new Refusal("CONFIRMATION_REQUIRED", { field: "PASSKEY_TOO_NEW" });
      }
      const record: ChallengeRecord = {
        id: randomUUID(),
        challenge: randomBytes(32),
        purpose: `STEP_UP:${canonical.action}:${canonical.target}`,
        userId: holder.userId,
        origin,
        rpId: rp.rpId,
        boundHash: holder.hash,
        expiresAt: new Date(now() + STEP_UP_TTL_SECONDS * 1000),
      };
      await store.insert(record);
      const publicKey = await generateAuthenticationOptions({
        rpID: rp.rpId,
        challenge: new Uint8Array(record.challenge),
        userVerification: "required",
        allowCredentials: offered.map((id) => ({ id })),
      });
      return {
        challengeId: record.id,
        publicKey: publicKey as unknown as Record<string, unknown>,
        expiresAt: record.expiresAt.toISOString(),
      };
    },

    async stepUpVerify(
      holder: { readonly userId: string; readonly hash: string },
      origin: string,
      input: StepUpVerifyRequest,
    ): Promise<void> {
      requireOrigin(origin);
      if (!CHALLENGE_UUID.test(input.challengeId)) throw authFailed("CHALLENGE_UNKNOWN");
      const { rows } = await pool.query<ChallengeRow>("SELECT * FROM challenges WHERE id = $1", [input.challengeId]);
      const found = rows[0];
      if (!found) throw authFailed("CHALLENGE_UNKNOWN");
      if (found.consumed_at) throw authFailed("CHALLENGE_REUSED");
      // A foreign member or another session cannot burn the owner's challenge.
      if (found.user_id !== holder.userId || found.bound_hash !== holder.hash) throw authFailed("CHALLENGE_UNKNOWN");
      const at = new Date(now());
      if (found.expires_at.getTime() <= at.getTime()) {
        await consumeChallenge(found.id, holder.userId, holder.hash);
        throw authFailed("CHALLENGE_EXPIRED");
      }
      const match = STEP_UP_PURPOSE.exec(found.purpose);
      if (!match) {
        await consumeChallenge(found.id, holder.userId, holder.hash);
        throw authFailed("CHALLENGE_PURPOSE");
      }
      if (found.origin !== origin) {
        await consumeChallenge(found.id, holder.userId, holder.hash);
        throw authFailed("ORIGIN_MISMATCH");
      }
      if (found.rp_id !== rp.rpId) {
        await consumeChallenge(found.id, holder.userId, holder.hash);
        throw authFailed("RP_ID_MISMATCH");
      }
      const action = match[1] as StepAction;
      const target = match[2]!;
      const credRows = await pool.query<CredentialRow>(
        "SELECT credential_id, user_id, public_key, authenticator_kind, role, revoked_at FROM credentials WHERE credential_id = $1 AND user_id = $2",
        [input.credential.credentialId, holder.userId],
      );
      const cred = credRows.rows[0];
      let counter: number;
      try {
        if (!cred || cred.revoked_at !== null) throw authFailed("CREDENTIAL_UNKNOWN");
        if (cred.authenticator_kind === "EMULATOR" && !allowEmulator) throw authFailed("EMULATOR_REFUSED");
        if (action === "CLOSE_ACCOUNT" && !(await passkeysThatMayClose(pool, holder.userId)).includes(cred.credential_id)) {
          throw new Refusal("CONFIRMATION_REQUIRED", { field: "PASSKEY_TOO_NEW" });
        }
        ({ counter } = await verifyAssertion(input.credential, found.challenge.toString("base64url"), cred.public_key, rp));
      } catch (error) {
        await consumeChallenge(found.id, holder.userId, holder.hash);
        throw error;
      }
      // If the member has a deployed smart account, verify the passkey still holds a rule on chain.
      const account = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [holder.userId])).rows[0]?.smart_account;
      if (account) {
        const rules = await readRules(client, account, 0, true).catch(() => null);
        if (!rules?.length) throw new Refusal("READ_UNAVAILABLE");
        const asCred = {
          credentialId: cred.credential_id,
          userId: cred.user_id,
          publicKey: cred.public_key,
          kind: cred.authenticator_kind,
          role: cred.role,
          active: true,
          approvedBy: null,
          removed: false,
        };
        if (!ruleOf(rules, webauthnVerifier, asCred)) throw authFailed("CREDENTIAL_UNKNOWN");
      }
      await withTransaction(pool, async (db) => {
        const consumed = await db.query<ChallengeRow>(
          `UPDATE challenges SET consumed_at = $2
            WHERE id = $1 AND user_id = $3 AND bound_hash = $4 AND consumed_at IS NULL AND expires_at > $2
            RETURNING *`,
          [found.id, new Date(now()), holder.userId, holder.hash],
        );
        if (!consumed.rows[0]) throw authFailed("CHALLENGE_REUSED");
        if (!(await createChallengeStore(db).recordCounter(cred.credential_id, counter))) throw authFailed("COUNTER_REGRESSION");
        await recordStepUp(db, holder.userId, holder.hash, { action, target }, "PASSKEY");
      });
    },

    async sessions(holder: { readonly userId: string; readonly hash: string }): Promise<SessionList> {
      const { rows } = await pool.query<SessionRow>(
        `SELECT id, method, platform, created_at, expires_at, (token_hash = $2) AS current
           FROM sessions
          WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $3
          ORDER BY created_at DESC, id`,
        [holder.userId, holder.hash, new Date(now())],
      );
      return {
        sessions: rows.map((r) => ({
          id: r.id,
          method: r.method,
          platform: r.platform,
          createdAt: r.created_at.toISOString(),
          expiresAt: r.expires_at.toISOString(),
          current: r.current,
        })),
      };
    },

    async endSession(holder: { readonly userId: string; readonly hash: string }, sessionId: string): Promise<void> {
      if (!CHALLENGE_UUID.test(sessionId)) throw new Refusal("RESOURCE_NOT_FOUND");
      const done = await pool.query(
        "UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
        [sessionId, holder.userId],
      );
      if (!done.rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
    },

    async endAllSessions(userId: string): Promise<void> {
      await withTransaction(pool, async (db) => {
        await db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
        await db.query("INSERT INTO login_method_events (user_id, event) VALUES ($1, 'SIGNED_OUT_EVERYWHERE')", [userId]);
      });
    },

    async completeProfile(userId: string, input: CompleteProfileRequest): Promise<void> {
      const name = requireUsername(input.username);
      const displayName = input.displayName.trim();
      if (!displayName || displayName.length > 60) throw new Refusal("REQUEST_INVALID", { field: "displayName" });
      requireDisplayName(displayName);
      await withTransaction(pool, async (db) => {
        // Match the lock order in usernames.ts so concurrent setUsername/completeProfile cannot deadlock.
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`username:${name}`]);
        const current = await db.query<{ username: string | null }>("SELECT username FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
        if (!current.rows[0]) throw new Refusal("UNAUTHENTICATED");
        if (current.rows[0].username !== null) throw new Refusal("USERNAME_ALREADY_SET");
        const held = await db.query("SELECT 1 FROM username_holds WHERE username = $1 AND expires_at > $2 AND NOT released", [name, new Date(now())]);
        if (held.rowCount || (await owned(db, name))) throw new Refusal("USERNAME_TAKEN");
        await db.query("UPDATE users SET username = $2, display_name = $3 WHERE id = $1", [userId, name, displayName]);
      });
      // The name is already saved; a failing invite must never undo it.
      if (input.invite !== undefined) {
        const inviteHash = createHash("sha256").update(input.invite).digest("hex");
        await onInvited?.(userId, inviteHash).catch(() => {});
      }
    },
  };
}

export type LoginMethodsService = ReturnType<typeof createLoginMethodsService>;
