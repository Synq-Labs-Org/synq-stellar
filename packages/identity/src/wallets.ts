/**
 * Linking an existing Stellar account (G address) as a funding source. The member proves control of its key by signing
 * either a message (SEP-53, https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0053.md), which cannot
 * be read as a transaction, or, for wallets that only sign transactions, a transaction in the style of SEP-10
 * (https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md) with sequence number 0, which the
 * network never accepts. Its source is also the all-zero account nobody can sign for. Nothing is ever submitted.
 *
 * A challenge is used once, lives five minutes and belongs to the member, the session, the origin, the network, the
 * address and the purpose it was made for. What is signed is what the server stored, never what the client sends back.
 * Removing a wallet ends every challenge made for it before, including one being verified. Challenges, removals and
 * expiry are all timed by the database's clock.
 *
 * A linked wallet can only fund: it signs nobody in, recovers nothing and has no authority over the smart account.
 * Several members may link one address, each with their own proof, and none is told about another: the key holder may
 * share it on purpose, and a refusal would disclose who has it. So a payment is never attributed to a member by its
 * sending address alone.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Account, Keypair, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal, STELLAR_TESTNET_EPOCH, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { behind } from "./binding.ts";

export type LinkMethod = "SEP53_MESSAGE" | "SEP10_TRANSACTION";

export interface LinkChallenge {
  readonly challengeId: string;
  readonly method: LinkMethod;
  /** The message text, or the unsigned transaction envelope in base64. */
  readonly payload: string;
  readonly networkPassphrase: string;
  readonly expiresAt: Date;
}

export interface LinkedWallet {
  readonly id: string;
  readonly address: string;
  readonly status: "VERIFIED" | "NOT_VERIFIED" | "REVOKED";
  readonly method: LinkMethod;
  readonly capabilities: readonly string[];
  readonly verifiedAt: Date;
}

export const WALLET_CHALLENGE_TTL_SECONDS = 300;
const MAX_LINKED = 10;
const PURPOSE = "LINK_FUNDING_SOURCE";
/** The all-zero account. */
export const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const CHALLENGE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const sep53Hash = (message: string): Buffer => createHash("sha256").update(`Stellar Signed Message:\n${message}`, "utf8").digest();

export const refuseWalletProof = (field: "UNKNOWN" | "EXPIRED" | "SESSION" | "ORIGIN" | "NETWORK" | "SIGNATURE" | "PAYLOAD") =>
  new Refusal("WALLET_PROOF_REFUSED", { field });

/** A signature as wallets return it: 64 bytes in base64 or hex. */
function signatureBytes(text: string): Buffer | null {
  const bytes = /^[0-9a-fA-F]{128}$/.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  return bytes.length === 64 ? bytes : null;
}

const verifies = (address: string, hash: Buffer, signature: Buffer): boolean => {
  try {
    return Keypair.fromPublicKey(address).verify(hash, signature);
  } catch {
    return false;
  }
};

export type ControlFailure = "KEY_DISABLED" | "MORE_SIGNERS_NEEDED";
export type ThresholdLevel = "MEDIUM" | "HIGH";

/** What the account's own thresholds say about its master key, and at which ledger. */
export async function readAccountControl(
  client: ChainClient,
  address: string,
  level: ThresholdLevel = "MEDIUM",
): Promise<{ funded: boolean; ledger: number; failure: ControlFailure | null }> {
  const server = await client.rpc();
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
  // A read that failed is a refusal: nothing was linked or sent.
  const response = await server.getLedgerEntries(key).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
  const data = response.entries[0]?.val;
  if (!data) return { funded: false, ledger: response.latestLedger, failure: null };
  if (data.type !== "account") throw new Refusal("READ_UNAVAILABLE");
  const [master = 0, , medium = 0, high = 0] = Buffer.from(data.account.thresholds.toXdr());
  const required = level === "HIGH" ? high : medium;
  const failure = master === 0 ? "KEY_DISABLED" : master < required ? "MORE_SIGNERS_NEEDED" : null;
  return { funded: true, ledger: response.latestLedger, failure };
}

/**
 * Whether this one key may move the account's money on its own. A multi-signature account where it cannot, and an account
 * whose master key is switched off, are not supported. An account that does not exist yet has only its key.
 */
export async function assertSoleControl(client: ChainClient, address: string): Promise<{ funded: boolean; ledger: number }> {
  const { funded, ledger, failure } = await readAccountControl(client, address, "MEDIUM");
  if (failure) throw new Refusal("WALLET_UNSUPPORTED", { field: failure });
  return { funded, ledger };
}

/**
 * Whether the account's master key alone reaches the high threshold. An account whose master key is off, or below high,
 * is refused. An account that does not exist yet is accepted as the plain key it is.
 */
export async function assertHighControl(client: ChainClient, address: string): Promise<{ funded: boolean; ledger: number }> {
  const { funded, ledger, failure } = await readAccountControl(client, address, "HIGH");
  if (failure) throw new Refusal("WALLET_UNSUPPORTED", { field: failure });
  return { funded, ledger };
}

/** Builds an unsigned SEP-10-style transaction challenge with sequence 0 so the network never accepts it. */
export function buildSep10Challenge(x: {
  origin: string;
  address: string;
  nonce: Buffer;
  issuedMs: number;
  expiresAt: Date;
  entries: readonly (readonly [string, string])[];
}): string {
  const data = (name: string, value: string) => Operation.manageData({ name, value, source: x.address });
  // Sequence 0: no account's next sequence number, so the network refuses it whoever signs.
  let builder = new TransactionBuilder(new Account(NOBODY, "-1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(data(`${new URL(x.origin).hostname} auth`.slice(0, 64), x.nonce.toString("base64")));
  for (const [name, value] of x.entries) {
    builder = builder.addOperation(data(name, value));
  }
  return builder
    .setTimebounds(Math.floor(x.issuedMs / 1000) - 60, Math.floor(x.expiresAt.getTime() / 1000))
    .build().toXDR();
}

/** Checks a SEP-53 signature or SEP-10-style signed envelope against the exact challenge payload the server stored. */
export function verifyWalletProof(
  row: { method: LinkMethod; address: string; payload: string },
  proof: { signature?: string | undefined; transaction?: string | undefined },
): Buffer {
  if (row.method === "SEP53_MESSAGE") {
    const signature = proof.transaction === undefined ? signatureBytes(proof.signature ?? "") : null;
    if (!signature || !verifies(row.address, sep53Hash(row.payload), signature)) throw refuseWalletProof("SIGNATURE");
    return signature;
  }
  if (proof.transaction === undefined || proof.signature !== undefined) throw refuseWalletProof("PAYLOAD");
  const expected = Buffer.from(TransactionBuilder.fromXDR(row.payload, TESTNET_PASSPHRASE).hash());
  let signed: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    signed = TransactionBuilder.fromXDR(proof.transaction, TESTNET_PASSPHRASE);
  } catch {
    throw refuseWalletProof("PAYLOAD");
  }
  if (!("source" in signed) || !expected.equals(signed.hash())) throw refuseWalletProof("PAYLOAD");
  const found = signed.signatures
    // Past the four bytes that give the length.
    .map((s) => Buffer.from(s.signature.toXdr()).subarray(4)).find((s) => s.length === 64 && verifies(row.address, expected, s));
  if (!found) throw refuseWalletProof("SIGNATURE");
  return found;
}

interface ChallengeRow {
  id: string; session_hash: string; origin: string; network_id: string; epoch: string; address: string; purpose: string; method: LinkMethod; payload: string;
  /** `created_at` as text, which keeps its microseconds. */
  made: string; expired: boolean;
}
interface WalletRow {
  id: string; address: string; status: LinkedWallet["status"]; proof_type: LinkMethod; capabilities: string[]; checked_at: Date;
  reason: ControlFailure | null; checked_ledger: string;
}
const toWallet = (r: WalletRow): LinkedWallet =>
  ({ id: r.id, address: r.address, status: r.status, method: r.proof_type, capabilities: r.capabilities, verifiedAt: r.checked_at });

export function createWalletLinks(config: { pool: Pool; client: ChainClient; origins: readonly string[] }) {
  const { pool, client, origins } = config;

  /** One member's links and removals happen one after another, until the transaction ends. */
  const inTurn = <T>(userId: string, work: (db: Parameters<Parameters<typeof withTransaction>[1]>[0]) => Promise<T>): Promise<T> =>
    withTransaction(pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`wallets:${userId}`]);
      return work(db);
    });

  const requireOrigin = (origin: string) => {
    if (!origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
  };
  const requireNetwork = (passphrase: string) => {
    if (passphrase !== TESTNET_PASSPHRASE) throw refuseWalletProof("NETWORK");
  };

  function payloadFor(
    method: LinkMethod, x: { userId: string; username: string | null; id: string; origin: string; address: string; nonce: Buffer; issued: number; expiresAt: Date },
  ): string {
    if (method === "SEP53_MESSAGE") {
      return [
        `${x.origin} asks you to link this Stellar account to your Sync profile as a source of funds.`,
        "This signs no transaction, moves no money and gives no access to your Sync account.",
        "",
        "App: Sync",
        `Username: ${x.username ?? "(none yet)"}`,
        `Address: ${x.address}`,
        `Network: ${TESTNET_PASSPHRASE}`,
        `Network epoch: ${STELLAR_TESTNET_EPOCH}`,
        `Purpose: ${PURPOSE}`,
        `Profile: ${x.userId}`,
        `Challenge: ${x.id}`,
        `Nonce: ${x.nonce.toString("base64url")}`,
        `Expires: ${x.expiresAt.toISOString()}`,
      ].join("\n");
    }
    return buildSep10Challenge({
      origin: x.origin, address: x.address, nonce: x.nonce, issuedMs: x.issued, expiresAt: x.expiresAt,
      entries: [
        ["sync app", "Sync"],
        ["sync network", TESTNET_PASSPHRASE],
        ["sync purpose", PURPOSE],
        ["sync username", x.username ?? "(none yet)"],
        ["sync profile", x.userId],
        ["sync challenge", x.id],
        ["sync expires", x.expiresAt.toISOString()],
        ["sync moves money", "no"],
      ],
    });
  }

  /** Marks the member's challenge used, whatever becomes of the attempt. Another member's is neither used up nor told apart from none. */
  async function take(userId: string, challengeId: string): Promise<ChallengeRow> {
    if (!CHALLENGE_UUID.test(challengeId)) throw refuseWalletProof("UNKNOWN");
    const { rows } = await pool.query<ChallengeRow>(
      `UPDATE wallet_challenges SET consumed_at = clock_timestamp() WHERE id = $1 AND user_id = $2 AND consumed_at IS NULL
       RETURNING *, created_at::text AS made, expires_at <= clock_timestamp() AS expired`, [challengeId, userId]);
    if (!rows[0]) throw refuseWalletProof("UNKNOWN");
    return rows[0];
  }

  const proven = (row: ChallengeRow, proof: { signature?: string | undefined; transaction?: string | undefined }): Buffer =>
    verifyWalletProof(row, proof);

  const list = async (userId: string): Promise<LinkedWallet[]> => (await rowsOf(userId)).map(toWallet);
  const rowsOf = async (userId: string): Promise<WalletRow[]> => (await pool.query<WalletRow>(
    `SELECT * FROM wallet_bindings WHERE user_id = $1 AND kind = 'CLASSIC_G' AND network_id = $2 AND epoch = $3 AND status <> 'REVOKED' ORDER BY created_at, id`,
    [userId, client.network.networkId, STELLAR_TESTNET_EPOCH])).rows;

  return {
    list,

    async challenge(userId: string, sessionHash: string, origin: string, input: { address: string; method: LinkMethod; networkPassphrase: string }): Promise<LinkChallenge> {
      requireOrigin(origin);
      requireNetwork(input.networkPassphrase);
      if (!StrKey.isValidEd25519PublicKey(input.address) || input.address === NOBODY) throw new Refusal("REQUEST_INVALID", { field: "address" });
      await pool.query("DELETE FROM wallet_challenges WHERE expires_at <= clock_timestamp()");
      const { rows } = await pool.query<{ username: string | null; issued: Date }>("SELECT username, clock_timestamp() AS issued FROM users WHERE id = $1", [userId]);
      const id = randomUUID();
      const issued = rows[0]!.issued.getTime();
      const expiresAt = new Date((Math.floor(issued / 1000) + WALLET_CHALLENGE_TTL_SECONDS) * 1000);
      const payload = payloadFor(input.method, { userId, username: rows[0]!.username, id, origin, address: input.address, nonce: randomBytes(48), issued, expiresAt });
      await pool.query(
        `INSERT INTO wallet_challenges (id, user_id, session_hash, origin, network_id, epoch, address, purpose, method, payload, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, userId, sessionHash, origin, client.network.networkId, STELLAR_TESTNET_EPOCH, input.address, PURPOSE, input.method, payload, expiresAt]);
      return { challengeId: id, method: input.method, payload, networkPassphrase: TESTNET_PASSPHRASE, expiresAt };
    },

    async verify(
      userId: string, sessionHash: string, origin: string,
      input: { challengeId: string; networkPassphrase: string; signature?: string | undefined; transaction?: string | undefined },
    ): Promise<LinkedWallet> {
      requireOrigin(origin);
      const row = await take(userId, input.challengeId);
      if (row.expired) throw refuseWalletProof("EXPIRED");
      if (row.session_hash !== sessionHash) throw refuseWalletProof("SESSION");
      if (row.origin !== origin) throw refuseWalletProof("ORIGIN");
      requireNetwork(input.networkPassphrase);
      if (row.network_id !== client.network.networkId || row.epoch !== STELLAR_TESTNET_EPOCH) throw refuseWalletProof("NETWORK");
      if (row.purpose !== PURPOSE) throw refuseWalletProof("UNKNOWN");
      const signature = proven(row, input);
      const { ledger } = await assertSoleControl(client, row.address);
      const proofHash = createHash("sha256").update(row.payload).update(signature).digest("hex");
      return inTurn(userId, async (db) => {
        const removed = await db.query(
          "SELECT 1 FROM wallet_binding_events WHERE user_id = $1 AND address = $2 AND event = 'REVOKED' AND occurred_at >= $3::timestamptz",
          [userId, row.address, row.made]);
        if (removed.rowCount) throw refuseWalletProof("UNKNOWN");
        const { rows: held } = await db.query<{ address: string; checked_ledger: string; status: string }>(
          "SELECT address, checked_ledger, status FROM wallet_bindings WHERE user_id = $1 AND kind = 'CLASSIC_G' AND network_id = $2 AND epoch = $3",
          [userId, row.network_id, row.epoch]);
        const same = held.find((w) => w.address === row.address);
        if (same && Number(same.checked_ledger) > ledger) throw behind();
        if (held.filter((w) => w.status !== "REVOKED" && w !== same).length >= MAX_LINKED) throw new Refusal("REQUEST_LIMIT");
        const stored = await db.query<WalletRow>(
          `INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, capabilities, checked_ledger, checked_at)
           VALUES ($1,$2,$3,$4,$5,'CLASSIC_G',$6,$7,'VERIFIED',ARRAY['FUNDING_SOURCE'],$8,clock_timestamp())
           ON CONFLICT (user_id, network_id, epoch, address) DO UPDATE SET proof_type = excluded.proof_type, proof_hash = excluded.proof_hash,
             status = 'VERIFIED', reason = NULL, capabilities = excluded.capabilities, checked_ledger = excluded.checked_ledger,
             checked_at = excluded.checked_at, revoked_at = NULL
           RETURNING *`,
          [randomUUID(), userId, row.network_id, row.epoch, row.address, row.method, proofHash, ledger]);
        return toWallet(stored.rows[0]!);
      });
    },

    /** Removing only takes authority away. Linking again needs a new proof. */
    async remove(userId: string, walletId: string): Promise<void> {
      if (!CHALLENGE_UUID.test(walletId)) throw new Refusal("RESOURCE_NOT_FOUND");
      await inTurn(userId, async (db) => {
        const { rows } = await db.query<{ address: string }>(
          `UPDATE wallet_bindings SET status = 'REVOKED', reason = NULL, capabilities = '{}', revoked_at = clock_timestamp()
            WHERE id = $1 AND user_id = $2 AND kind = 'CLASSIC_G' AND status <> 'REVOKED' RETURNING address`, [walletId, userId]);
        if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
        await db.query("UPDATE wallet_challenges SET consumed_at = clock_timestamp() WHERE user_id = $1 AND address = $2 AND consumed_at IS NULL",
          [userId, rows[0].address]);
      });
    },

    /**
     * Before a payment from a linked wallet is prepared: still linked, and its key still enough on chain. A key found to
     * be no longer enough marks the wallet, which then needs a new proof.
     */
    async requireFundingSource(userId: string, address: string): Promise<LinkedWallet> {
      const wallet = (await rowsOf(userId)).find((w) => w.address === address);
      if (!wallet) throw new Refusal("RESOURCE_NOT_FOUND");
      if (wallet.status !== "VERIFIED") throw new Refusal("WALLET_UNSUPPORTED", { field: wallet.reason! });
      const { ledger, failure } = await readAccountControl(client, address, "MEDIUM");
      const stored = await pool.query<WalletRow>(
        `UPDATE wallet_bindings SET status = $3, reason = $4, capabilities = $5, checked_ledger = $2, checked_at = clock_timestamp()
          WHERE id = $1 AND status = 'VERIFIED' AND checked_ledger <= $2 RETURNING *`,
        [wallet.id, ledger, failure ? "NOT_VERIFIED" : "VERIFIED", failure, failure ? [] : ["FUNDING_SOURCE"]]);
      if (failure) throw new Refusal("WALLET_UNSUPPORTED", { field: failure });
      // Removed, marked or checked at a later ledger while this read was under way.
      if (!stored.rows[0]) throw behind();
      return toWallet(stored.rows[0]);
    },
  };
}

export type WalletLinks = ReturnType<typeof createWalletLinks>;
