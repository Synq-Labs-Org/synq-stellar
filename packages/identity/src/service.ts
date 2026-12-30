/** Enrolment and sign-in. Satisfies the API's IdentityPort; the second passkey is added through the extra methods. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateAuthenticationOptions, generateRegistrationOptions } from "@simplewebauthn/server";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { passkeyAdditionText, type ChallengeRequest, type ChallengeResponse, type VerifyRequest } from "@sync-stellar/schemas";
import { createChallengeStore, takeChallenge, type ChallengeRecord } from "./challenges.ts";
import { checkRelyingParty, type IdentityConfig } from "./config.ts";
import { queuePasskeyNotice } from "./email-address.ts";
import { spendStepUp, stepTarget } from "./principals.ts";
import { authFailed } from "./refuse.ts";
import { readRules, ruleOf } from "./rules.ts";
import { createSessions, type SessionView } from "./sessions.ts";
import { claimHeldUsername, holdUsername, releaseHold, requireDisplayName, requireUsername } from "./usernames.ts";
import { verifyAssertion, verifyRegistration, type Assertion, type Attestation } from "./webauthn.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export type CredentialRole = "OWNER" | "RECOVERY";
export interface Credential {
  readonly credentialId: string;
  readonly userId: string;
  readonly publicKey: Buffer;
  readonly kind: "PLATFORM" | "EMULATOR";
  readonly role: CredentialRole;
  /** False for a passkey that has no confirmed on-chain rule (not yet added, or removed). It cannot sign in. */
  readonly active: boolean;
  /** The working passkey that approved adding it, or null. */
  readonly approvedBy: string | null;
  /** Its rule was seen to have gone. */
  readonly removed: boolean;
}

interface Row { credential_id: string; user_id: string; public_key: Buffer; authenticator_kind: "PLATFORM" | "EMULATOR"; role: CredentialRole; revoked_at: Date | null; approved_by: string | null; removed_at: Date | null }
const toCredential = (r: Row): Credential => ({
  credentialId: r.credential_id, userId: r.user_id, publicKey: r.public_key, kind: r.authenticator_kind, role: r.role, active: r.revoked_at === null,
  approvedBy: r.approved_by, removed: r.removed_at !== null,
});

/** May be given a rule: not working, never removed, and approved by a passkey that still works. */
export const mayBeAdded = (c: Credential, works: (credentialId: string) => boolean): boolean =>
  !c.active && !c.removed && c.approvedBy !== null && works(c.approvedBy);

export async function listCredentials(pool: Pool, userId: string): Promise<Credential[]> {
  return (await pool.query<Row>("SELECT * FROM credentials WHERE user_id = $1 ORDER BY created_at", [userId])).rows.map(toCredential);
}

export function createIdentityService(config: IdentityConfig & {
  pool: Pool;
  /** A new member who signed up from an invite link; `inviteHash` is the SHA-256 of its token. */
  onInvited?: (userId: string, inviteHash: string) => Promise<void>;
}) {
  const { pool, relyingParty: rp } = config;
  checkRelyingParty(rp);
  const now = config.now ?? Date.now;
  const challengeTtl = config.challengeTtlSeconds ?? 300;
  const allowEmulator = config.allowEmulator ?? false;
  const store = createChallengeStore(pool);
  const sessions = createSessions(pool, { ttlSeconds: config.sessionTtlSeconds ?? 12 * 3600, now });

  const requireOrigin = (origin: string) => {
    if (!rp.origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
  };

  async function newChallenge(origin: string, purpose: string, userId: string | null, id: string = randomUUID(), boundHash: string | null = null) {
    requireOrigin(origin);
    const record: ChallengeRecord = {
      id, challenge: randomBytes(32), purpose, userId, origin, rpId: rp.rpId, boundHash, expiresAt: new Date(now() + challengeTtl * 1000),
    };
    await store.insert(record);
    return record;
  }

  const creationOptions = (record: ChallengeRecord, userId: string, name: string, exclude: string[]) => generateRegistrationOptions({
    rpName: rp.rpName, rpID: rp.rpId, userName: name, userDisplayName: name, userID: new Uint8Array(Buffer.from(userId)),
    challenge: new Uint8Array(record.challenge), attestationType: "none", supportedAlgorithmIDs: [-7],
    authenticatorSelection: { residentKey: "required", userVerification: "required" }, excludeCredentials: exclude.map((id) => ({ id })),
  });

  const respond = (record: ChallengeRecord, publicKey: object): ChallengeResponse =>
    ({ challengeId: record.id, publicKey: publicKey as Record<string, unknown>, expiresAt: record.expiresAt.toISOString() });

  /** The member's passkeys, and which hold a rule on the account: before there is an account, the active ones. */
  async function passkeysOf(userId: string) {
    const account = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account ?? null;
    const credentials = await listCredentials(pool, userId);
    // A chain that cannot be read throws here, which refuses.
    const rules = account ? await readRules(config.client, account) : null;
    const onAccount = (c: Credential) => (rules ? ruleOf(rules, config.webauthnVerifier, c) !== undefined : c.active);
    return { account, credentials, onAccount };
  }

  /**
   * The database can be behind the chain about a removal, so a deployed account is asked. Not being able to ask is its
   * own answer, to be tried again: it says nothing about the passkey.
   */
  async function requireOnAccount(passkey: Credential): Promise<void> {
    const account = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [passkey.userId])).rows[0]?.smart_account;
    if (!account) return;
    const rules = await readRules(config.client, account, 0, true).catch(() => null);
    // An account always has a rule, so none at all is a bad read too.
    if (!rules?.length) throw new Refusal("READ_UNAVAILABLE");
    if (!ruleOf(rules, config.webauthnVerifier, passkey)) throw authFailed("CREDENTIAL_UNKNOWN");
  }

  const take = (id: string, origin: string, purpose: (p: string) => boolean) =>
    takeChallenge(store, id, new Date(now()), { purpose, origin, rpId: rp.rpId });

  async function insertCredential(db: Pick<Pool, "query">, userId: string, c: Awaited<ReturnType<typeof verifyRegistration>>, role: CredentialRole, active: boolean, approvedBy: string | null = null) {
    const done = await db.query(
      `INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role, revoked_at, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (credential_id) DO NOTHING`,
      [c.credentialId, userId, c.publicKey, c.kind, role, active ? null : new Date(now()), approvedBy]);
    if (done.rowCount !== 1) throw authFailed("CREDENTIAL_EXISTS");
  }

  return {
    sessions,

    /** `address` is a hash of the caller's address, against which held usernames are counted. */
    async challenge(input: ChallengeRequest, origin: string, address: string = sha256("")): Promise<ChallengeResponse> {
      if (input.purpose === "LOGIN") {
        const record = await newChallenge(origin, "LOGIN", null);
        return respond(record, await generateAuthenticationOptions({ rpID: rp.rpId, challenge: new Uint8Array(record.challenge), userVerification: "required" }));
      }
      // The user row is created only after verification; until then the challenge ID is the future user ID.
      const id = randomUUID();
      requireOrigin(origin);
      // Refused before a name is held or a passkey is asked for.
      requireDisplayName(input.displayName);
      const username = input.username === undefined ? null : requireUsername(input.username);
      if (username !== null) {
        await holdUsername(pool, username, { challengeId: id, addressHash: address, now: new Date(now()), expiresAt: new Date(now() + challengeTtl * 1000) });
      }
      // A username holds no colon, so the display name is whatever follows the first one.
      const purpose = `${username === null ? "REGISTER" : `REGISTER@${username}`}:${input.displayName}`;
      const record = await newChallenge(origin, purpose, null, id, input.invite === undefined ? null : sha256(input.invite))
        // Nothing is left held by a sign-up that could not be started.
        .catch(async (error: unknown) => { await releaseHold(pool, id); throw error; });
      return respond(record, await creationOptions(record, id, username ?? input.displayName, []));
    },

    async verify(input: VerifyRequest, origin: string): Promise<SessionView & { token: string }> {
      requireOrigin(origin);
      const credential = input.credential;
      if (credential.type === "REGISTRATION") {
        const record = await take(input.challengeId, origin, (p) => /^REGISTER[:@]/.test(p));
        const [, username = null, displayName = ""] = /^REGISTER(?:@([a-z0-9_]+))?:([\s\S]*)$/.exec(record.purpose) ?? [];
        let verified: Awaited<ReturnType<typeof verifyRegistration>>;
        try {
          verified = await verifyRegistration(credential, record.challenge.toString("base64url"), rp, allowEmulator);
          await withTransaction(pool, async (client) => {
            await client.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, $2, $3)",
              [record.id, displayName, config.client.network.networkId]);
            await insertCredential(client, record.id, verified, "OWNER", true);
            if (username !== null) await claimHeldUsername(client, record.id, username, record.expiresAt, new Date(now()));
          });
        } catch (error) {
          // A failed ceremony gives the name back at once.
          await releaseHold(pool, record.id);
          throw error;
        }
        await store.recordCounter(verified.credentialId, verified.counter);
        // The account exists; a request that cannot be sent must not undo the sign-up.
        if (record.boundHash !== null) await config.onInvited?.(record.id, record.boundHash).catch(() => {});
        return sessions.issue(record.id, { method: "PASSKEY", credentialId: verified.credentialId });
      }
      const record = await take(input.challengeId, origin, (p) => p === "LOGIN");
      const { rows } = await pool.query<Row>("SELECT * FROM credentials WHERE credential_id = $1", [credential.credentialId]);
      const stored = rows[0] && toCredential(rows[0]);
      if (!stored?.active) throw authFailed("CREDENTIAL_UNKNOWN");
      const { counter } = await verifyAssertion(credential as Assertion, record.challenge.toString("base64url"), stored.publicKey, rp);
      await requireOnAccount(stored);
      if (!(await store.recordCounter(stored.credentialId, counter))) throw authFailed("COUNTER_REGRESSION");
      return sessions.issue(stored.userId, { method: "PASSKEY", credentialId: stored.credentialId });
    },

    resolveSession: (token: string) => sessions.resolve(token),
    revokeSession: (token: string) => sessions.revoke(token),

    /** `userId` comes from the session. The new passkey stays inactive until its on-chain rule is confirmed (syncCredentials). */
    async addPasskeyChallenge(userId: string, role: CredentialRole, origin: string): Promise<ChallengeResponse> {
      const { rows } = await pool.query<{ display_name: string }>("SELECT display_name FROM users WHERE id = $1", [userId]);
      if (!rows[0]) throw authFailed("USER_UNKNOWN");
      const { account, credentials, onAccount } = await passkeysOf(userId);
      if (!account && credentials.length === 0 && role !== "OWNER") throw new Refusal("REQUEST_INVALID", { field: "role" });
      const record = await newChallenge(origin, `ADD_PASSKEY:${role}`, userId);
      // A device holding an excluded passkey makes no other, so one that can never be added is left out. Every working one stays.
      const works = (id: string) => credentials.some((c) => c.credentialId === id && onAccount(c));
      const existing = credentials.filter((c) => c.active || onAccount(c) || mayBeAdded(c, works)).map((c) => c.credentialId);
      return respond(record, await creationOptions(record, userId, rows[0].display_name, existing));
    },

    /**
     * While the member has a working passkey, one of them must approve this very registration, so that a session alone
     * never puts a key on the account's list. Single use and short-lived with the registration challenge it names.
     * A member with no passkey row and no smart account may enrol their first OWNER passkey by spending a FIRST_PASSKEY
     * step-up in the same transaction under the member's lock.
     */
    async addPasskeyVerify(userId: string, challengeId: string, attestation: Attestation, origin: string, approval?: Assertion, sessionHash?: string): Promise<Credential> {
      requireOrigin(origin);
      const record = await take(challengeId, origin, (p) => p.startsWith("ADD_PASSKEY:"));
      if (record.userId !== userId) throw authFailed("CHALLENGE_UNKNOWN");
      const verified = await verifyRegistration(attestation, record.challenge.toString("base64url"), rp, allowEmulator);
      const role = record.purpose.slice("ADD_PASSKEY:".length) as CredentialRole;
      const { account, credentials, onAccount } = await passkeysOf(userId);
      if (!account && credentials.length === 0) {
        if (role !== "OWNER") throw new Refusal("REQUEST_INVALID", { field: "role" });
        if (!sessionHash) throw new Refusal("CONFIRMATION_REQUIRED");
        await withTransaction(pool, async (client) => {
          const user = await client.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
          if (!user.rows[0]) throw authFailed("USER_UNKNOWN");
          const existing = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM credentials WHERE user_id = $1", [userId]);
          if (user.rows[0].smart_account !== null || existing.rows[0]!.n > 0) throw authFailed("PASSKEY_APPROVAL_REQUIRED");
          await spendStepUp(client, userId, sessionHash, "FIRST_PASSKEY", stepTarget("FIRST_PASSKEY", ""));
          await insertCredential(client, userId, verified, "OWNER", true, null);
          await createChallengeStore(client).recordCounter(verified.credentialId, verified.counter);
          // The passkey works from here on. Sign-up by passkey sends none: that member has no email address yet.
          await queuePasskeyNotice(client, userId, "PASSKEY_FIRST");
        });
        return (await listCredentials(pool, userId)).find((c) => c.credentialId === verified.credentialId)!;
      }
      const active = credentials.filter((c) => c.active);
      let approver: Credential | undefined;
      if (account || active.length) {
        if (!approval) throw authFailed("PASSKEY_APPROVAL_REQUIRED");
        approver = active.find((c) => c.credentialId === approval.credentialId);
        if (!approver) throw authFailed("CREDENTIAL_UNKNOWN");
        const challenge = createHash("sha256").update(passkeyAdditionText(challengeId, attestation)).digest("base64url");
        const { counter } = await verifyAssertion(approval, challenge, approver.publicKey, rp);
        // The database can be behind the chain: the approver must hold a rule now.
        if (!onAccount(approver)) throw authFailed("CREDENTIAL_UNKNOWN");
        if (!(await store.recordCounter(approver.credentialId, counter))) throw authFailed("COUNTER_REGRESSION");
      }
      await insertCredential(pool, userId, verified, role, false, approver?.credentialId ?? null);
      await store.recordCounter(verified.credentialId, verified.counter);
      return (await listCredentials(pool, userId)).find((c) => c.credentialId === verified.credentialId)!;
    },
  };
}

export type IdentityService = ReturnType<typeof createIdentityService>;
