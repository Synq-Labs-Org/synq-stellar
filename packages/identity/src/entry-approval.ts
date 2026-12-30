/**
 * Passkey approval of one authorization entry the server already built and checked, such as one signer's entry of a
 * payment. Beside `createApprovals`, which records its own call and is unchanged: here the entry's nonce and expiry are
 * fixed by the caller, a call may have another signer besides this member, and the account may not exist yet.
 *
 * The entry comes from server state, never from a request. Who else signs it, and what it may do, is the caller's check.
 */
import { createHash, randomUUID } from "node:crypto";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { Address, xdr } from "@stellar/stellar-sdk";
import { credentialsOf, outcome, stableJson } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import { contractIdFor } from "@sync-stellar/sponsor";
import { assertSignedEntry, authDigest, authPayload, withSignature, type ApprovalConfig } from "./approval.ts";
import { createChallengeStore, takeChallenge, unconsumed } from "./challenges.ts";
import { checkRelyingParty } from "./config.ts";
import { signatureInvalid } from "./refuse.ts";
import { keyData, readRules, ruleOf, type RulesReader } from "./rules.ts";
import { listCredentials } from "./service.ts";
import { chooseSigner, requireStillOnLedger, type SigningChoice } from "./signing.ts";
import { verifyAssertion, type Assertion } from "./webauthn.ts";

/** The account constructor installs its one passkey as its first rule. Only for an account that does not exist yet. */
const NEW_ACCOUNT_RULE_ID = 0;

export interface EntryApproval {
  readonly challengeId: string;
  readonly userId: string;
  readonly account: string;
  /** Set when the account is not created yet: the factory its address was derived with. */
  readonly newAccountFactory: string | null;
  readonly credentialId: string;
  readonly contextRuleId: number;
  readonly networkPassphrase: string;
  readonly unsignedEntry: string;
  /** Hex. Its base64url form is the WebAuthn challenge. */
  readonly authDigest: string;
  readonly expiresAt: string;
  readonly publicKey: Record<string, unknown>;
}

export interface EntryApprovalRequest {
  readonly userId: string;
  readonly credentialId: string;
  readonly unsignedEntry: string;
  /** For an account still to be created, the pinned factory. Its address is derived here from the member's passkey. */
  readonly newAccountFactory?: string;
}

export interface CheckedEntry {
  readonly signed: string;
  use(db: Queryable): Promise<void>;
}

const nodes = (node: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizedInvocation[] => [node, ...node.subInvocations.flatMap(nodes)];
const hashOf = (approval: EntryApproval) => createHash("sha256").update(stableJson(approval)).digest("hex");

/**
 * Keeps the approval a payment is completed against, but only while its challenge is still the current one. Of several
 * tabs asking at once, the one whose challenge replaced the others' is the one kept, whichever writes last; the passkey
 * signs the same digest in all of them. The challenge row is held until the write is done.
 */
export async function keepEntryApproval(pool: Pool, intentId: string, signer: string, approval: EntryApproval): Promise<void> {
  await pool.query(
    `INSERT INTO payment_entry_approvals (intent_id, signer, approval)
     SELECT $1, $2, $3::jsonb FROM challenges WHERE id = $4 FOR UPDATE
     ON CONFLICT (intent_id, signer) DO UPDATE SET approval = EXCLUDED.approval, created_at = now()`,
    [intentId, signer, JSON.stringify(approval), approval.challengeId]);
}

export function createEntryApprovals(config: Omit<ApprovalConfig, "sponsorAddress"> & { readonly rulesOf?: RulesReader }) {
  const { pool, client, relyingParty: rp } = config;
  checkRelyingParty(rp);
  const now = config.now ?? Date.now;
  const store = createChallengeStore(pool);
  const passphrase = client.network.passphrase;

  async function member(userId: string, credentialId: string) {
    const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId]);
    const credential = (await listCredentials(pool, userId)).find((c) => c.credentialId === credentialId);
    if (!credential?.active) throw signatureInvalid("CREDENTIAL_UNKNOWN");
    return { existing: rows[0]?.smart_account ?? null, credential };
  }

  /**
   * Checks the answer and builds the signed entry, using nothing up. `use` does that, in the transaction that stores the
   * entry, so that a failure in between leaves the same answer good for another try. An answer that fails a check ends
   * the request there and then.
   */
  async function check(approval: EntryApproval, assertion: Assertion, actor: { userId: string; origin: string }): Promise<CheckedEntry> {
    if (new Date(approval.expiresAt).getTime() <= now()) throw new Refusal("OPERATION_EXPIRED");
    const at = new Date(now());
    const bound = { purpose: (p: string) => p === "TX", origin: actor.origin, rpId: rp.rpId };
    const digest = Buffer.from(approval.authDigest, "hex");
    try {
      const record = await takeChallenge(unconsumed(pool), approval.challengeId, at, bound);
      if (record.boundHash !== hashOf(approval)) throw signatureInvalid("APPROVAL_CHANGED");
      if (actor.userId !== approval.userId || record.userId !== actor.userId) throw signatureInvalid("CREDENTIAL_UNKNOWN");
      if (assertion.credentialId !== approval.credentialId) throw signatureInvalid("CREDENTIAL_MISMATCH");
      const { credential } = await member(actor.userId, approval.credentialId);
      // An account still to be created has no rules yet: its address is that of the passkey asked for.
      if (!approval.newAccountFactory) await requireStillOnLedger(config, approval);
      const verified = await verifyAssertion(assertion, record.challenge.toString("base64url"), credential.publicKey, rp);
      const counted = await pool.query(
        "SELECT 1 FROM credentials WHERE credential_id = $1 AND (sign_count < $2::bigint OR (sign_count = 0 AND $2::bigint = 0))",
        [credential.credentialId, verified.counter]);
      if (!counted.rowCount) throw signatureInvalid("COUNTER_REGRESSION");
      const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(approval.unsignedEntry, "base64");
      const ruleIds = Array<number>(nodes(unsigned.rootInvocation).length).fill(approval.contextRuleId);
      const expiry = credentialsOf(unsigned)!.signatureExpirationLedger;
      const signed = withSignature(unsigned, expiry, authPayload(config.webauthnVerifier, credential, ruleIds, verified)).toXdr("base64");
      assertSignedEntry(approval, signed);
      return {
        signed,
        // `db` is a transaction: all three are kept with the entry or none is.
        async use(db) {
          // Taken once, whoever else holds the same answer: the second waits for the first and then finds it used.
          await takeChallenge(createChallengeStore(db), approval.challengeId, at, bound);
          if (!(await createChallengeStore(db).recordCounter(credential.credentialId, verified.counter))) throw signatureInvalid("COUNTER_REGRESSION");
          const first = await db.query("INSERT INTO completed_entry_approvals (digest, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [digest, actor.userId]);
          if (first.rowCount !== 1) throw new Refusal("ENTRY_ALREADY_APPROVED");
        },
      };
    } catch (error) {
      // A ledger that could not be read says nothing about the answer, which stays good for another try.
      if (error instanceof Refusal && error.code !== "READ_UNAVAILABLE") await store.consume(approval.challengeId, at);
      throw error;
    }
  }

  return {
    /** The passkey to prepare an approval for. */
    choose: (userId: string, choice?: SigningChoice) => chooseSigner(config, userId, choice),

    async prepare(request: EntryApprovalRequest, origin: string): Promise<EntryApproval> {
      if (!rp.origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
      const { existing, credential } = await member(request.userId, request.credentialId);
      const factory = request.newAccountFactory ?? null;
      if (factory && existing) throw new Refusal("ACCOUNT_EXISTS");
      const account = factory ? contractIdFor(passphrase, factory, createHash("sha256").update(keyData(credential)).digest()) : existing;
      if (!account) throw new Refusal("MEMBER_ACCOUNT_MISSING");

      const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(request.unsignedEntry, "base64");
      const credentials = credentialsOf(unsigned);
      if (!credentials || credentials.signature.type !== "scvVoid") throw signatureInvalid("ENTRY_MALFORMED");
      if (Address.fromScAddress(credentials.address).toString() !== account) throw signatureInvalid("ENTRY_CHANGED");
      const tree = nodes(unsigned.rootInvocation);
      for (const { function: called } of tree) {
        if (called.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Refusal("AUTH_UNEXPECTED_FUNCTION_TYPE");
        // A payment never changes the account that approves it.
        if (Address.fromScAddress(called.contractFn.contractAddress).toString() === account) throw new Refusal("ACCOUNT_MUTATION_REFUSED");
      }
      // The ledger and the account's rules are read at once; an expired entry is still said before anything about rules.
      const [latest, rules] = await Promise.all([
        outcome((async () => (await client.rpc()).getLatestLedger())()),
        factory ? Promise.resolve(null) : outcome((config.rulesOf ?? readRules)(client, account)),
      ]);
      if (credentials.signatureExpirationLedger <= latest().sequence) throw new Refusal("AUTH_EXPIRED");

      let ruleId = NEW_ACCOUNT_RULE_ID;
      if (rules) {
        const rule = ruleOf(rules(), config.webauthnVerifier, credential);
        if (!rule) throw signatureInvalid("CREDENTIAL_NOT_ON_CHAIN");
        ruleId = rule.id;
      }
      const digest = authDigest(unsigned, Array<number>(tree.length).fill(ruleId), passphrase);
      const ttl = config.approvalTtlSeconds ?? 120;
      const approval: EntryApproval = {
        challengeId: randomUUID(), userId: request.userId, account, newAccountFactory: factory, credentialId: credential.credentialId,
        contextRuleId: ruleId, networkPassphrase: passphrase, unsignedEntry: request.unsignedEntry, authDigest: digest.toString("hex"),
        expiresAt: new Date(now() + ttl * 1000).toISOString(),
        publicKey: { ...(await generateAuthenticationOptions({
          rpID: rp.rpId, challenge: new Uint8Array(digest), userVerification: "required", allowCredentials: [{ id: credential.credentialId }],
        })) },
      };
      // The digest follows from the entry. One that was approved is never asked again; otherwise the new challenge replaces the old.
      if ((await pool.query("SELECT 1 FROM completed_entry_approvals WHERE digest = $1", [digest])).rowCount) throw new Refusal("ENTRY_ALREADY_APPROVED");
      // In one statement: tabs that ask at the same moment would otherwise collide between removing the old and adding the new.
      const kept = await pool.query(
        `INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, bound_hash, expires_at) VALUES ($1, $2, 'TX', $3, $4, $5, $6, $7)
         ON CONFLICT (challenge) DO UPDATE SET id = EXCLUDED.id, origin = EXCLUDED.origin, rp_id = EXCLUDED.rp_id,
           bound_hash = EXCLUDED.bound_hash, expires_at = EXCLUDED.expires_at, consumed_at = NULL
           WHERE challenges.user_id = EXCLUDED.user_id AND challenges.purpose = 'TX'`,
        [approval.challengeId, digest, request.userId, origin, rp.rpId, hashOf(approval), new Date(approval.expiresAt)]);
      if (kept.rowCount !== 1) throw signatureInvalid("CHALLENGE_UNKNOWN");
      return approval;
    },

    check,

    /** The signed entry, used up at once. `userId` and `origin` come from the session and the request; the approval from server storage. */
    async complete(approval: EntryApproval, assertion: Assertion, actor: { userId: string; origin: string }): Promise<string> {
      const checked = await check(approval, assertion, actor);
      await withTransaction(pool, (db) => checked.use(db));
      return checked.signed;
    },
  };
}
