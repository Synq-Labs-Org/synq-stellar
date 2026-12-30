/**
 * The issuer's approval as a passkey assertion over the descriptor hash, checked against the passkeys the service holds.
 * A new signature is taken only from a passkey that is active now; an old one still checks after its passkey was removed.
 */
import { verifyAssertion, type RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "pg";
import type { IssuerPort } from "../ports.ts";

export function passkeyIssuer(pool: Pool, relyingParty: RelyingParty): IssuerPort {
  const challengeOf = (digest: string) => Buffer.from(digest, "hex").toString("base64url");
  const keyOf = async (userId: string, credentialId: string, activeOnly: boolean) => (await pool.query<{ public_key: Buffer }>(
    `SELECT public_key FROM credentials WHERE credential_id = $1 AND user_id = $2 ${activeOnly ? "AND revoked_at IS NULL AND removed_at IS NULL" : ""}`,
    [credentialId, userId])).rows[0]?.public_key;

  return {
    async verify(userId, digest, assertion) {
      const key = await keyOf(userId, assertion.credentialId, true);
      if (!key) throw new Error("no active passkey");
      await verifyAssertion(assertion, challengeOf(digest), key, relyingParty);
      return { ...assertion, publicKey: key.toString("base64url"), rpId: relyingParty.rpId };
    },
    async check(userId, digest, proof) {
      const { credentialId, authenticatorData, clientDataJSON, signature, publicKey } = proof;
      if (!credentialId || !authenticatorData || !clientDataJSON || !signature) return false;
      const key = await keyOf(userId, credentialId, false);
      if (!key || key.toString("base64url") !== publicKey) return false;
      try {
        await verifyAssertion({ credentialId, authenticatorData, clientDataJSON, signature }, challengeOf(digest), key, relyingParty);
        return true;
      } catch {
        return false;
      }
    },
    publish: (proof) => ({
      publicKey: proof.publicKey!, authenticatorData: proof.authenticatorData!, clientDataJSON: proof.clientDataJSON!,
      signature: proof.signature!, tie: "SERVER_ASSERTED",
    }),
  };
}
