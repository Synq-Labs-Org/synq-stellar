/**
 * Which of a member's passkeys is asked to sign. On the ledger either passkey alone controls the account: this only
 * chooses which one the device is asked for. It adds no signer and changes nothing about what is signed.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import { signatureInvalid } from "./refuse.ts";
import { readRules, ruleOf, type ContextRule, type RulesReader } from "./rules.ts";
import { listCredentials, type Credential } from "./service.ts";

/** What a request may say about the choice. `sessionHash` comes from the server, the other two from the browser. */
export interface SigningChoice {
  readonly sessionHash?: string | undefined;
  /** A passkey the member named. Refused unless it is usable. */
  readonly credentialId?: string | undefined;
  /** An operation prepared with another passkey, which this one takes the place of. */
  readonly replaces?: string | undefined;
}

export interface SignerChecks {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly webauthnVerifier: string;
  readonly rulesOf?: RulesReader;
}

/**
 * The one definition of a passkey that may sign: the member's own, working, never removed, and holding a rule on their
 * account. `rules` is null while there is no account to hold one.
 */
export const isUsable = (c: Credential, userId: string, rules: readonly ContextRule[] | null, verifier: string): boolean =>
  c.userId === userId && c.active && !c.removed && (rules === null || ruleOf(rules, verifier, c) !== undefined);

/** Of those that may sign: the one the session was opened with, else the oldest owner passkey, else any. */
export const pickSigner = (usable: readonly Credential[], preferred: string | null): Credential | undefined =>
  usable.find((c) => c.credentialId === preferred) ?? usable.find((c) => c.role === "OWNER") ?? usable[0];

export async function sessionPasskey(pool: Pool, userId: string, sessionHash: string | undefined): Promise<string | null> {
  if (sessionHash === undefined) return null;
  return (await pool.query<{ credential_id: string | null }>(
    "SELECT credential_id FROM sessions WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL", [sessionHash, userId])).rows[0]?.credential_id ?? null;
}

const accountOf = async (pool: Pool, userId: string): Promise<string | null> =>
  (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account ?? null;

/**
 * The passkey to prepare an approval for. Undefined when the member has none that works. A named one that is not usable
 * is refused the same way whether it is unknown, another member's, removed or waiting.
 */
export async function chooseSigner(deps: SignerChecks, userId: string, choice: SigningChoice = {}): Promise<Credential | undefined> {
  const account = await accountOf(deps.pool, userId);
  const working = (await listCredentials(deps.pool, userId)).filter((c) => c.active && !c.removed);
  // With one working passkey and none named there is nothing to choose: preparing reads the rules and refuses it if it holds none.
  const rules = account && (choice.credentialId !== undefined || working.length > 1) ? await (deps.rulesOf ?? readRules)(deps.client, account, 0, true) : null;
  const usable = working.filter((c) => isUsable(c, userId, rules, deps.webauthnVerifier));
  if (choice.credentialId !== undefined) {
    const named = usable.find((c) => c.credentialId === choice.credentialId);
    if (!named) throw signatureInvalid("CREDENTIAL_UNKNOWN");
    return named;
  }
  // None usable: one is still handed on, so that preparing says why it cannot be used.
  return pickSigner(usable, await sessionPasskey(deps.pool, userId, choice.sessionHash)) ?? pickSigner(working, null);
}

/**
 * Asked again as a signature is handed in: the passkey must still hold the rule the signature names. That the member
 * still has it in the database is the caller's check. A failed read refuses and uses nothing up. A member with one
 * working passkey had nothing chosen for them, and the checks there have always been stand alone.
 */
export async function requireStillOnLedger(deps: SignerChecks, approval: { userId: string; account: string; credentialId: string; contextRuleId: number }): Promise<void> {
  const working = (await listCredentials(deps.pool, approval.userId)).filter((c) => c.active && !c.removed);
  const credential = working.find((c) => c.credentialId === approval.credentialId);
  // Unknown or removed is refused by the caller, which also ends the request.
  if (!credential || working.length < 2) return;
  const rules = await (deps.rulesOf ?? readRules)(deps.client, approval.account, 0, true).catch(() => null);
  // An account always has a rule, so none at all is a bad read too.
  if (!rules?.length) throw new Refusal("READ_UNAVAILABLE");
  if (ruleOf(rules, deps.webauthnVerifier, credential)?.id !== approval.contextRuleId) throw signatureInvalid("CREDENTIAL_UNKNOWN");
}

/** An approval the member put aside for another passkey can no longer be sent. */
export async function setAside(pool: Pool, userId: string, operationId: string): Promise<void> {
  await pool.query(
    `UPDATE challenges SET consumed_at = now() WHERE id = $2 AND user_id = $1 AND purpose = 'TX' AND consumed_at IS NULL
       AND EXISTS (SELECT 1 FROM operations WHERE id = $2 AND user_id = $1)`, [userId, operationId]);
}
