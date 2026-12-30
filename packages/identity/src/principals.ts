/**
 * Which member a proven email address or wallet belongs to. The one place that finds or makes a member for them, adds
 * and takes away ways to sign in, and spends the fresh proofs those changes need. The callers have verified the code or
 * the signature; everything here runs inside the caller's transaction, so a proof is used up exactly when it takes effect.
 *
 * Nothing here merges two members, reads an address the client merely named, or gives authority over money: a session is
 * never consent to a transaction, and no way of signing in is a signer of an account.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import type { StepAction } from "@sync-stellar/schemas";

/** A proven email address (its keyed hash and its sealed text) or a proven wallet. */
export type ProvenMethod =
  | { readonly kind: "EMAIL"; readonly lookup: string; readonly sealed: string }
  | { readonly kind: "WALLET"; readonly lookup: string; readonly address: string };
export type StepProof = "PASSKEY" | "WALLET" | "EMAIL";

/** Shown until the member has chosen a name. */
export const UNNAMED = "New member";
export const STEP_TTL_SECONDS = 300;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const walletLookup = (networkId: string, epoch: string, address: string): string => sha256(`wallet:${networkId}:${epoch}:${address}`);
/** What a proof is for, never as readable text. The email target is the address's keyed hash. */
export const stepTarget = (action: StepAction, canonical: string): string => sha256(`${action}:${canonical}`);

/** Always taken in this order, the member first, so that two changes cannot wait for each other. */
const lockMember = async (db: PoolClient, userId: string): Promise<void> => {
  if (!(await db.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId])).rowCount) throw new Refusal("UNAUTHENTICATED");
};
const lockMethod = (db: PoolClient, m: Pick<ProvenMethod, "kind" | "lookup">) =>
  db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`login:${m.kind}:${m.lookup}`]);

const holder = async (db: PoolClient, m: Pick<ProvenMethod, "kind" | "lookup">): Promise<{ id: string; user_id: string } | undefined> =>
  (await db.query<{ id: string; user_id: string }>("SELECT id, user_id FROM login_methods WHERE kind = $1 AND lookup = $2 AND removed_at IS NULL", [m.kind, m.lookup])).rows[0];

async function insert(db: PoolClient, userId: string, m: ProvenMethod): Promise<void> {
  const id = randomUUID();
  await db.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email, address) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, userId, m.kind, m.lookup, m.kind === "EMAIL" ? m.sealed : null, m.kind === "WALLET" ? m.address : null]);
  await db.query("INSERT INTO login_method_events (user_id, method_id, event, kind) VALUES ($1,$2,'ADDED',$3)", [userId, id, m.kind]);
}

/**
 * The member this belongs to, or a new one who has only this. `admit` is asked before a member is made and refuses to
 * stop it. No wallet, contract or transaction is made here.
 */
export async function signInWith(db: PoolClient, m: ProvenMethod, networkId: string, admit: (db: PoolClient) => Promise<void>): Promise<{ userId: string; created: boolean }> {
  await lockMethod(db, m);
  const known = await holder(db, m);
  if (known) return { userId: known.user_id, created: false };
  await admit(db);
  const userId = randomUUID();
  await db.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,$2,$3)", [userId, UNNAMED, networkId]);
  await insert(db, userId, m);
  return { userId, created: true };
}

/** The proofs that may confirm a change: a passkey or wallet when the member has one, else the current email. */
export async function confirmations(db: Pick<PoolClient, "query">, userId: string): Promise<StepProof[]> {
  const { rows } = await db.query<{ passkeys: number; account: boolean; wallets: number; emails: number }>(
    `SELECT (SELECT count(*)::int FROM credentials WHERE user_id = u.id AND revoked_at IS NULL) AS passkeys, u.smart_account IS NOT NULL AS account,
        (SELECT count(*)::int FROM login_methods WHERE user_id = u.id AND kind = 'WALLET' AND removed_at IS NULL) AS wallets,
        (SELECT count(*)::int FROM login_methods WHERE user_id = u.id AND kind = 'EMAIL' AND removed_at IS NULL) AS emails
       FROM users u WHERE u.id = $1`, [userId]);
  const has = rows[0];
  if (!has) return [];
  // Someone with an account on the chain is never confirmed by email, whatever the passkey rows say.
  if (has.passkeys || has.account) return has.wallets ? ["PASSKEY", "WALLET"] : ["PASSKEY"];
  if (has.wallets) return ["WALLET"];
  return has.emails ? ["EMAIL"] : [];
}

// A private address takes the member's seat in a group, so it needs what a business change needs.
const BUSINESS_STEP_ACTIONS: ReadonlySet<StepAction> = new Set(["BUSINESS_ROLES", "BUSINESS_RECEIVING", "PRIVATE_MEMBER"]);
/** True for actions that never accept an email proof and prefer a passkey over a wallet. */
export const isBusinessStepAction = (action: StepAction): boolean => BUSINESS_STEP_ACTIONS.has(action);

/** The proofs that may confirm this action: business changes accept only a passkey, or a wallet when there is no passkey or account. */
export async function allowedProofs(db: Pick<PoolClient, "query">, userId: string, action?: StepAction): Promise<StepProof[]> {
  const allowed = await confirmations(db, userId);
  // Closing cannot be undone: somebody with a passkey or an account closes with a passkey and nothing else.
  if (action === "CLOSE_ACCOUNT") return allowed.includes("PASSKEY") ? ["PASSKEY"] : allowed;
  if (!action || !BUSINESS_STEP_ACTIONS.has(action)) return allowed;
  const noEmail = allowed.filter((p) => p !== "EMAIL");
  return noEmail.includes("PASSKEY") ? ["PASSKEY"] : noEmail;
}

/** Records a fresh proof, if its kind may confirm changes for this member and action. */
export async function recordStepUp(db: PoolClient, userId: string, sessionHash: string, step: { action: StepAction; target: string }, proof: StepProof): Promise<void> {
  await lockMember(db, userId);
  const allowed = await allowedProofs(db, userId, step.action);
  if (!allowed.includes(proof)) {
    throw new Refusal("CONFIRMATION_REQUIRED", isBusinessStepAction(step.action) && !allowed.length ? { field: "PASSKEY_REQUIRED" } : {});
  }
  await db.query(
    "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(secs => $7))",
    [randomUUID(), userId, sessionHash, step.action, step.target, proof, STEP_TTL_SECONDS]);
}

/** Uses the proof for exactly this change. Its kind is judged again: a passkey added since makes an email or wallet proof worthless. */
export async function spendStepUp(db: PoolClient, userId: string, sessionHash: string, action: StepAction, target: string): Promise<StepProof> {
  await lockMember(db, userId);
  const allowed = await allowedProofs(db, userId, action);
  if (!allowed.length) {
    throw new Refusal("CONFIRMATION_REQUIRED", isBusinessStepAction(action) ? { field: "PASSKEY_REQUIRED" } : {});
  }
  const { rows } = await db.query<{ proof: StepProof }>(
    `UPDATE step_ups SET used_at = clock_timestamp() WHERE id = (SELECT id FROM step_ups WHERE user_id = $1 AND session_hash = $2 AND action = $3 AND target = $4
        AND used_at IS NULL AND expires_at > clock_timestamp() AND proof = ANY($5::text[]) ORDER BY expires_at DESC LIMIT 1) RETURNING proof`,
    [userId, sessionHash, action, target, allowed]);
  if (!rows[0]) throw new Refusal("CONFIRMATION_REQUIRED");
  return rows[0].proof;
}

/** No passkey row ever, revoked ones included, and no account on the chain. */
const neverHadPasskeyOrAccount = `u.smart_account IS NULL AND NOT EXISTS (SELECT 1 FROM credentials WHERE user_id = u.id)`;

/**
 * Signing up or in by email code or outside wallet is itself the fresh proof for this session's first passkey, so that it
 * is not asked for twice. Only for a member who has never had a passkey or an account, only FIRST_PASSKEY, with the life
 * and the rules of any other proof. Anyone else gets nothing, and the sign-in goes on.
 */
export async function recordFirstPasskeyProof(db: PoolClient, userId: string, sessionHash: string, proof: "EMAIL" | "WALLET"): Promise<boolean> {
  // Skipped rather than waited for: a sign-in holds its method's lock, and a change that holds the member takes that one next.
  const fresh = await db.query(`SELECT 1 FROM users u WHERE u.id = $1 AND ${neverHadPasskeyOrAccount} FOR NO KEY UPDATE SKIP LOCKED`, [userId]);
  if (!fresh.rowCount || !(await allowedProofs(db, userId, "FIRST_PASSKEY")).includes(proof)) return false;
  await recordStepUp(db, userId, sessionHash, { action: "FIRST_PASSKEY", target: stepTarget("FIRST_PASSKEY", "") }, proof);
  return true;
}

/** Whether this session could make the first passkey now without confirming again. Reads only; spending it judges again. */
export async function firstPasskeyProofReady(db: Pick<PoolClient, "query">, userId: string, sessionHash: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM users u JOIN step_ups s ON s.user_id = u.id WHERE u.id = $1 AND ${neverHadPasskeyOrAccount} AND s.session_hash = $2
        AND s.action = 'FIRST_PASSKEY' AND s.target = $3 AND s.used_at IS NULL AND s.expires_at > clock_timestamp() AND s.proof = ANY($4::text[]) LIMIT 1`,
    [userId, sessionHash, stepTarget("FIRST_PASSKEY", ""), await allowedProofs(db, userId, "FIRST_PASSKEY")]);
  return rows.length > 0;
}

/**
 * Adds a proven method to a signed-in member, or with `replace` puts a new email in the old one's place. The step-up is
 * spent in the same transaction. One that belongs to somebody else is refused and nothing of theirs changes.
 */
export async function linkMethod(db: PoolClient, userId: string, sessionHash: string, m: ProvenMethod, replace = false): Promise<{ replaced: string | null }> {
  if (replace && m.kind !== "EMAIL") throw new Error("only an email address is replaced");
  const action = m.kind === "WALLET" ? "LINK_WALLET" : replace ? "CHANGE_EMAIL" : "LINK_EMAIL";
  await spendStepUp(db, userId, sessionHash, action, stepTarget(action, m.kind === "WALLET" ? m.address : m.lookup));
  await lockMethod(db, m);
  const known = await holder(db, m);
  if (known && known.user_id !== userId) throw new Refusal("LOGIN_METHOD_TAKEN");
  if (known) return { replaced: null };
  let replaced: string | null = null;
  if (m.kind === "EMAIL") {
    const { rows } = await db.query<{ id: string; sealed_email: string }>(
      "SELECT id, sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL", [userId]);
    if (Boolean(rows[0]) !== replace) throw new Refusal("LOGIN_METHOD_STATE");
    if (rows[0]) { replaced = rows[0].sealed_email; await take(db, userId, rows[0].id, "EMAIL"); }
  } else {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM login_methods WHERE user_id = $1 AND kind = 'WALLET' AND removed_at IS NULL", [userId]);
    if (rows[0]!.n >= 5) throw new Refusal("REQUEST_LIMIT");
  }
  await insert(db, userId, m);
  return { replaced };
}

const take = async (db: PoolClient, userId: string, id: string, kind: "EMAIL" | "WALLET"): Promise<void> => {
  await db.query("UPDATE login_methods SET removed_at = clock_timestamp(), sealed_email = NULL WHERE id = $1", [id]);
  await db.query("INSERT INTO login_method_events (user_id, method_id, event, kind) VALUES ($1,$2,'REMOVED',$3)", [userId, id, kind]);
};

/** Never the last way in. Every other session of the member ends, since one of them may have come in this way. */
export async function removeMethod(db: PoolClient, userId: string, sessionHash: string, methodId: string): Promise<{ kind: "EMAIL" | "WALLET"; sealed: string | null }> {
  await lockMember(db, userId);
  const { rows } = await db.query<{ id: string; kind: "EMAIL" | "WALLET"; sealed_email: string | null }>(
    "SELECT id, kind, sealed_email FROM login_methods WHERE id::text = $1 AND user_id = $2 AND removed_at IS NULL", [methodId, userId]);
  const found = rows[0];
  if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
  const left = await db.query<{ n: number }>(
    `SELECT (SELECT count(*) FROM login_methods WHERE user_id = $1 AND removed_at IS NULL AND id <> $2)::int
          + (SELECT count(*) FROM credentials WHERE user_id = $1 AND revoked_at IS NULL)::int AS n`, [userId, found.id]);
  if (!left.rows[0]!.n) throw new Refusal("LAST_LOGIN_METHOD");
  await spendStepUp(db, userId, sessionHash, "REMOVE_METHOD", stepTarget("REMOVE_METHOD", found.id));
  await take(db, userId, found.id, found.kind);
  await db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL", [userId, sessionHash]);
  return { kind: found.kind, sealed: found.sealed_email };
}
