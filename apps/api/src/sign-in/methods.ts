/** The login-methods port over packages/identity. Exported `view` is shared with the email sign-in service. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { createLoginMethodsService, viewLoginMethods, type EmailKeys, type RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import type { LoginMethodsPort } from "../ports.ts";

export { viewLoginMethods as view };

/**
 * Whether the latest code this session asked for, to confirm a change, was given up on. Only for a signed-in member and
 * their own verified address: the sign-in codes are never reported, so that no answer tells which addresses exist.
 */
export async function stepUpCodeFailed(pool: Pool, userId: string, sessionHash: string, now: Date): Promise<boolean> {
  const { rows } = await pool.query<{ state: string }>(
    `SELECT o.state FROM email_challenges c JOIN email_outbox o ON o.challenge_id = c.id AND o.generation = c.generation
      WHERE c.id = (SELECT id FROM email_challenges WHERE user_id = $1 AND asked_by = $2 AND purpose = 'STEP_UP' ORDER BY created_at DESC LIMIT 1)
        AND c.status = 'OPEN' AND c.expires_at > $3`,
    [userId, sessionHash, now]);
  return rows.some((row) => row.state === "FAILED");
}

export function loginMethodsPort(config: {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly relyingParty: RelyingParty;
  readonly webauthnVerifier: string;
  readonly allowEmulator?: boolean;
  readonly keys: EmailKeys | null;
  readonly onInvited?: (userId: string, inviteHash: string) => Promise<void>;
  readonly now?: () => number;
}): LoginMethodsPort {
  const service = createLoginMethodsService(config);
  return {
    view: async (userId, sessionHash) => ({
      ...await service.view(userId, sessionHash),
      ...(sessionHash && await stepUpCodeFailed(config.pool, userId, sessionHash, new Date(config.now?.() ?? Date.now())) ? { stepUpCodeFailed: true } : {}),
    }),
    remove: (holder, methodId) => service.remove(holder, methodId),
    stepUpChallenge: (holder, origin, step) => service.stepUpChallenge(holder, origin, step),
    stepUpVerify: (holder, origin, input) => service.stepUpVerify(holder, origin, input),
    sessions: (holder) => service.sessions(holder),
    endSession: (holder, sessionId) => service.endSession(holder, sessionId),
    endAllSessions: (userId) => service.endAllSessions(userId),
    completeProfile: (userId, input) => service.completeProfile(userId, input),
  };
}
