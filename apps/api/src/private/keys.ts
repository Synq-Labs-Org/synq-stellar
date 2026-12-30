/**
 * Receiving keys: what a contact pays to. The server keeps a key only under the signature of the member's own account
 * and hands that signature to the payer, whose app checks it against the account on the ledger.
 */
import { createHash } from "node:crypto";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import {
  assertSoleControl, createAccountBindings, listCredentials, readRules, ruleOf, TESTNET_SMART_ACCOUNT, verifyAssertion, verifyWalletProof, type Credential, type RelyingParty,
} from "@sync-stellar/identity";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { receivingKeyMessage as walletMessage } from "@sync-stellar/private-wallet";
import type { PrivateKeyProof, PrivateReceivingKey, PutPrivateReceivingKey } from "@sync-stellar/schemas";
import { requireStrongSession } from "./guard.ts";
import type { Caller } from "./port.ts";
import { raw } from "./xdr.ts";

const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest();
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The bytes the account signs, as the payer's wallet builds them. */
export const receivingKeyMessage = (passphrase: string, account: string, owner: string, viewPublic: string): Uint8Array =>
  walletMessage(passphrase, account, { owner, viewPublic: raw(viewPublic) });

interface Row { account: string; owner: string; view_key: string; proof: PrivateKeyProof }
const shown = (r: Row): PrivateReceivingKey => ({ account: r.account, owner: r.owner, viewPublic: r.view_key, proof: r.proof });

/** What the member's account says on the ledger. */
export interface AccountReads {
  /** The member's smart account, after it is shown to be theirs. */
  verified(userId: string): Promise<string>;
  /** Whether the account holds a rule for this passkey. */
  holds(account: string, credential: Credential): Promise<boolean>;
}

export function accountReads(pool: Pool, client: ChainClient): AccountReads {
  const bindings = createAccountBindings({ pool, client, ...TESTNET_SMART_ACCOUNT });
  return {
    verified: (userId) => bindings.requireVerified(userId),
    holds: async (account, credential) => Boolean(ruleOf(await readRules(client, account), TESTNET_SMART_ACCOUNT.webauthnVerifier, credential)),
  };
}

export function receivingKeys(deps: { pool: Pool; client: ChainClient; relyingParty: RelyingParty; accounts: AccountReads }) {
  const { pool, client, relyingParty, accounts } = deps;
  const accountOf = async (userId: string) =>
    (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account ?? null;
  const signInWallet = async (userId: string, wallet: string) =>
    Boolean((await pool.query("SELECT 1 FROM login_methods WHERE user_id = $1 AND kind = 'WALLET' AND address = $2 AND removed_at IS NULL", [userId, wallet])).rowCount);
  const stored = async (userId: string) =>
    (await pool.query<Row>("SELECT account, owner, view_key, proof FROM private_receiving_keys WHERE user_id = $1", [userId])).rows[0] ?? null;

  /** The account the signature is by, once it is shown to be the member's own and the signature good. */
  async function signer(userId: string, input: PutPrivateReceivingKey): Promise<string> {
    const { proof, owner, viewPublic } = input;
    const smart = await accountOf(userId);
    if (proof.kind === "PASSKEY") {
      if (!smart) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      if (await accounts.verified(userId) !== smart) throw new Refusal("ACCOUNT_NOT_VERIFIED");
      const credential = (await listCredentials(pool, userId)).find((c) => c.credentialId === proof.credentialId && c.active && !c.removed);
      // A payer looks for this passkey's rule on the account, so it must hold one.
      if (!credential || !await accounts.holds(smart, credential)) {
        throw new Refusal("SIGNATURE_INVALID", { field: "CREDENTIAL_UNKNOWN" });
      }
      const challenge = sha(receivingKeyMessage(client.network.passphrase, smart, owner, viewPublic)).toString("base64url");
      await verifyAssertion(proof, challenge, credential.publicKey, relyingParty)
        .catch(() => { throw new Refusal("SIGNATURE_INVALID", { field: "SIGNATURE" }); });
      return smart;
    }
    // Only for a member without a smart account, and only the wallet they sign in with: a wallet linked for funding
    // needs no confirmation to link, so it may not say where this member is paid.
    if (smart || !await signInWallet(userId, proof.address)) throw new Refusal("SIGNATURE_INVALID", { field: "WALLET" });
    await assertSoleControl(client, proof.address);
    const payload = Buffer.from(receivingKeyMessage(client.network.passphrase, proof.address, owner, viewPublic)).toString("base64");
    verifyWalletProof({ method: "SEP53_MESSAGE", address: proof.address, payload }, { signature: proof.signature });
    return proof.address;
  }

  const digestOf = (account: string, owner: string, viewPublic: string) => sha(receivingKeyMessage(client.network.passphrase, account, owner, viewPublic)).toString("hex");

  return {
    async mine(userId: string) {
      const row = await stored(userId);
      return { key: row ? shown(row) : null };
    },
    async put(caller: Caller, input: PutPrivateReceivingKey): Promise<PrivateReceivingKey> {
      await requireStrongSession(pool, caller);
      const { userId } = caller;
      const account = await signer(userId, input);
      const digest = digestOf(account, input.owner, input.viewPublic);
      await withTransaction(pool, async (db) => {
        if (!(await db.query("SELECT 1 FROM users WHERE id = $1 AND closed_at IS NULL FOR UPDATE", [userId])).rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
        // A signature never ends, so a replaced key stays replaced.
        if ((await db.query("SELECT 1 FROM private_retired_keys WHERE user_id = $1 AND digest = $2", [userId, digest])).rowCount) {
          throw new Refusal("SIGNATURE_INVALID", { field: "REPLACED" });
        }
        const old = (await db.query<Row>("SELECT account, owner, view_key, proof FROM private_receiving_keys WHERE user_id = $1", [userId])).rows[0];
        if (old) {
          const before = digestOf(old.account, old.owner, old.view_key);
          if (before !== digest) await db.query("INSERT INTO private_retired_keys (user_id, digest) VALUES ($1, $2) ON CONFLICT DO NOTHING", [userId, before]);
        }
        await db.query(
          `INSERT INTO private_receiving_keys (user_id, account, owner, view_key, proof) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (user_id) DO UPDATE SET account = $2, owner = $3, view_key = $4, proof = $5`,
          [userId, account, input.owner, input.viewPublic, JSON.stringify(input.proof)]);
      });
      return shown({ account, owner: input.owner, view_key: input.viewPublic, proof: input.proof });
    },
    async contact(userId: string, contactId: string): Promise<PrivateReceivingKey> {
      const missing = new Refusal("RESOURCE_NOT_FOUND");
      if (!await isContact(pool, userId, contactId)) throw missing;
      const row = await stored(contactId);
      if (!row) throw missing;
      // A key signed by an account or wallet that is no longer theirs is not handed out.
      const smart = await accountOf(contactId);
      const current = row.proof.kind === "PASSKEY" ? smart === row.account : !smart && await signInWallet(contactId, row.account);
      if (!current) throw missing;
      return shown(row);
    },
  };
}

export async function isContact(pool: Pool, userId: string, other: string): Promise<boolean> {
  if (!UUID.test(other) || other === userId) return false;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, $2::uuid) AND c.b = greatest($1::uuid, $2::uuid)
       AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker = $1 AND x.blocked = $2) OR (x.blocker = $2 AND x.blocked = $1))`, [userId, other]);
  return rowCount === 1;
}
