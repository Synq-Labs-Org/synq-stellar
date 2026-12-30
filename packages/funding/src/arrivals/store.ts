/**
 * ArrivalStore over migration 0025. The claim and credit rules are plugins/cctp's pure ones, run on the rows they
 * concern under a lock on the claim id; the table constraints hold the same rules whatever runs beside this.
 */
import { randomUUID } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import {
  arrivalClaimKey, claimArrival, creditArrival, type ArrivalClaimCandidate, type ArrivalClaimRecord,
  type ArrivalClaimState, type ArrivalCreditRecord, type ArrivalKind, type ArrivalLedger,
} from "@sync-stellar/plugin-cctp";
import { normalizeArrivalRequest, type ArrivalIntent } from "./model.ts";
import type { ArrivalClaimStatus, ArrivalStore } from "./ports.ts";

/** Burns one arrival may name: the first, and a few made by mistake that then have to be recovered. */
export const MAX_SOURCES = 5;
/** Hashes one arrival may have waiting for their receipt at once. */
export const MAX_UNPROVEN = 5;
const MAX_ROWS = 4 * MAX_SOURCES;
/** A hash given up to make room: nothing was found for it, which says nothing about the money. */
export const NOT_FOUND = "SOURCE_TX_NOT_FOUND";

export type SourceState = "SUBMITTED" | "SENT" | "CLAIMED" | "MINTED" | "REJECTED";

/** A member, or a guest known only by the hash of the key their browser holds. */
export type ArrivalOwner = string | { readonly guest: string };
const ownedBy = (owner: ArrivalOwner, at: number) => typeof owner === "string"
  ? { where: `user_id = $${at}`, value: owner } : { where: `guest_key = $${at}`, value: owner.guest };

export interface ArrivalRow {
  readonly intent: ArrivalIntent;
  /** Null for a guest's. */
  readonly userId: string | null;
  /** The hash of a guest's key; null for a member's. */
  readonly guestKey: string | null;
  readonly claimRef: string | null;
  readonly burnIssuedAt: number | null;
  readonly finalizeAttempts: number;
  readonly recoverAttempts: number;
  readonly note: string | null;
  readonly createdAt: Date;
}

export interface ArrivalSource {
  readonly arrivalId: string;
  /** 64 hex characters, without 0x. */
  readonly sourceTx: string;
  readonly state: SourceState;
  readonly sourceMessage: string | null;
  readonly message: string | null;
  readonly attestation: string | null;
  readonly nonce: string | null;
  readonly claimLedger: number | null;
  readonly destinationTx: string | null;
  readonly mintAttempts: number;
  readonly reason: string | null;
}

interface Row {
  id: string; user_id: string | null; guest_key: string | null; claim_ref: string | null; kind: ArrivalKind; source_domain: string; claim_id: string; amount_atoms: string;
  max_fee_atoms: string; fee_cap_atoms: string; min_received_atoms: string; recovery: string; destination_type: "ACCOUNT" | "RECEIVER";
  destination_address: string; payee: string; expires_at: string | null; burn_issued_at: string | null; finalize_attempts: number;
  recover_attempts: number; note: string | null; created_at: Date;
}

interface SourceRow {
  arrival_id: string; source_tx: string; state: SourceState; source_message: string | null; message: string | null; attestation: string | null;
  nonce: string | null; claim_ledger: string | null; destination_tx: string | null; mint_attempts: number; reason: string | null;
}

interface ClaimRow {
  source_domain: string; nonce: string; message_hash: string; source_tx: string; claim_id: string; kind: ArrivalKind; recipient: string;
  amount_atoms: string; recovery: string; state: ArrivalClaimState; reason: string | null; claimed_by: string;
}

interface CreditRow { source_domain: string; nonce: string; message_hash: string; claim_id: string; recipient: string; atoms: string; tx_hash: string; submitted_by: string }

/** The columns must hash back to the id, or the row has been altered. */
function toArrival(r: Row): ArrivalRow {
  const intent = normalizeArrivalRequest({
    kind: r.kind, sourceDomain: Number(r.source_domain), claimId: r.claim_id, amountAtoms: BigInt(r.amount_atoms),
    maxFeeAtoms: BigInt(r.max_fee_atoms), feeCapAtoms: BigInt(r.fee_cap_atoms), minReceivedAtoms: BigInt(r.min_received_atoms),
    recovery: r.recovery,
    destination: r.destination_type === "ACCOUNT"
      ? { type: "ACCOUNT", address: r.destination_address }
      : { type: "RECEIVER", address: r.destination_address, recipient: r.payee, expiresAt: Number(r.expires_at) },
  });
  if (intent.id !== r.id || (r.destination_type === "ACCOUNT" && r.payee !== r.destination_address)) throw new Refusal("INTENT_TAMPERED", { id: r.id });
  return {
    intent, userId: r.user_id, guestKey: r.guest_key, claimRef: r.claim_ref, burnIssuedAt: r.burn_issued_at === null ? null : Number(r.burn_issued_at),
    finalizeAttempts: r.finalize_attempts, recoverAttempts: r.recover_attempts, note: r.note, createdAt: r.created_at,
  };
}

const toSource = (r: SourceRow): ArrivalSource => ({
  arrivalId: r.arrival_id, sourceTx: r.source_tx, state: r.state, sourceMessage: r.source_message, message: r.message,
  attestation: r.attestation, nonce: r.nonce, claimLedger: r.claim_ledger === null ? null : Number(r.claim_ledger),
  destinationTx: r.destination_tx, mintAttempts: r.mint_attempts, reason: r.reason,
});

const toClaim = (r: ClaimRow): ArrivalClaimRecord => ({
  key: arrivalClaimKey(Number(r.source_domain), r.nonce), sourceDomain: Number(r.source_domain), nonce: r.nonce, messageHash: r.message_hash,
  sourceTx: `0x${r.source_tx}`, claimId: r.claim_id, kind: r.kind, recipient: r.recipient, amountAtoms: BigInt(r.amount_atoms),
  recovery: r.recovery, state: r.state, reason: r.reason, claimedBy: r.claimed_by,
});

const toCredit = (r: CreditRow): ArrivalCreditRecord => ({
  key: arrivalClaimKey(Number(r.source_domain), r.nonce), messageHash: r.message_hash, claimId: r.claim_id, recipient: r.recipient,
  atoms: BigInt(r.atoms), txHash: r.tx_hash, submittedBy: r.submitted_by,
});

/** The database's refusal of a second live receiver, as the payer's. */
async function oneReceiver<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "bridge_one_live_receiver") throw new Refusal("INVOICE_PAYING");
    throw error;
  }
}

const ARRIVAL = "SELECT *, amount_atoms::text, max_fee_atoms::text, fee_cap_atoms::text, min_received_atoms::text FROM bridge_arrivals";
const CLAIM = "SELECT *, amount_atoms::text FROM bridge_claims";
const CREDIT = "SELECT *, atoms::text FROM bridge_credits";

export interface ArrivalStoreOptions {
  readonly pool: Pool;
  readonly networkId: string;
  /**
   * Whether an invoice can still be paid, from the invoice service. Without it every invoice question is refused, so
   * nothing is claimed or credited on a guess. A person's arrival is always payable.
   */
  readonly invoiceStatus?: (arrival: ArrivalRow, now: number) => Promise<ArrivalClaimStatus>;
  /**
   * Whether the vault can still take a group arrival, or already has. Without it every group question is refused. Where
   * it says no, the money is given back.
   */
  readonly groupStatus?: (arrival: ArrivalRow) => Promise<ArrivalClaimStatus>;
}

export function createArrivalStore({ pool, networkId, invoiceStatus, groupStatus }: ArrivalStoreOptions) {
  const arrivals = async (db: Queryable, where: string, values: unknown[]) =>
    (await db.query<Row>(`${ARRIVAL} WHERE network_id = $1 AND ${where}`, [networkId, ...values])).rows.map(toArrival);
  const byId = async (id: string): Promise<ArrivalRow | null> => (await arrivals(pool, "id = $2", [id]))[0] ?? null;
  const lockClaim = (db: Queryable, claimId: string) => db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 25))", [claimId]);

  const store = {
    /** The row is written by `insert` before the service is asked for a burn: this only confirms it is that row. */
    async createIntent(intent: ArrivalIntent) {
      const found = await byId(intent.id);
      if (!found) throw new Refusal("INTENT_NOT_FOUND", { id: intent.id });
      return { created: false, existing: found.intent };
    },
    getIntent: async (id: string) => (await byId(id))?.intent ?? null,

    async markBurnIssued(id: string, at: number) {
      // From now on there may be money on its way, so there is something to look at once the receiver's deadline passes.
      // An invoice's burn also holds its one live receiver, if nothing held it before.
      const done = await oneReceiver(pool.query(
        `UPDATE bridge_arrivals SET burn_issued_at = $2, updated_at = now(),
           receiver_at = CASE WHEN kind = 'INVOICE' THEN coalesce(receiver_at, $2) ELSE receiver_at END,
           next_check_at = CASE WHEN expires_at IS NULL THEN next_check_at ELSE to_timestamp(expires_at) END
         WHERE id = $1 AND burn_issued_at IS NULL`, [id, at]));
      return done.rowCount === 1;
    },

    /**
     * A hash a payer named. It is only a name until the follower has read its receipt and matched it with the intent, so
     * a mistyped, replaced or sped-up one must never keep the right one out: several may be unproven at once, and room is
     * made for another by giving up the oldest that nothing was ever found for. "CONFLICT": not taken now.
     */
    async recordSourceTx(id: string, txHash: string): Promise<"RECORDED" | "EXISTS" | "CONFLICT"> {
      const tx = txHash.slice(2).toLowerCase();
      return withTransaction(pool, async (client) => {
        await client.query("SELECT 1 FROM bridge_arrivals WHERE id = $1 FOR UPDATE", [id]);
        const { rows } = await client.query<{ source_tx: string; state: SourceState; reason: string | null; stale: boolean }>(
          `SELECT source_tx, state, reason, updated_at < now() - interval '1 hour' AS stale FROM bridge_sources
            WHERE arrival_id = $1 ORDER BY updated_at, source_tx`, [id]);
        const known = rows.find((r) => r.source_tx === tx);
        // Given up as not found is not a finding against it: named again, it is looked for again. Any other answer stays.
        if (known && !(known.state === "REJECTED" && known.reason === NOT_FOUND)) return "EXISTS";
        const unproven = rows.filter((r) => r.state === "SUBMITTED");
        if (rows.filter((r) => r.state !== "SUBMITTED" && r.state !== "REJECTED").length >= MAX_SOURCES) return "CONFLICT";
        // Only a proven burn belongs to an arrival: naming someone else's first cannot lock them out.
        const proven = await client.query("SELECT 1 FROM bridge_sources WHERE source_tx = $1 AND state IN ('SENT','CLAIMED','MINTED')", [tx]);
        if (proven.rowCount) return "CONFLICT";
        if (unproven.length >= MAX_UNPROVEN) {
          const oldest = unproven.find((r) => r.stale);
          if (!oldest) return "CONFLICT";
          await client.query("UPDATE bridge_sources SET state = 'REJECTED', reason = $3, updated_at = now() WHERE arrival_id = $1 AND source_tx = $2",
            [id, oldest.source_tx, NOT_FOUND]);
        }
        if (known) {
          await client.query("UPDATE bridge_sources SET state = 'SUBMITTED', reason = NULL, updated_at = now() WHERE arrival_id = $1 AND source_tx = $2", [id, tx]);
        } else {
          // A full arrival gives up a row that holds nothing: a hash never found first, then one found wrong. Never a proven one.
          if (rows.length >= MAX_ROWS) {
            await client.query(
              `DELETE FROM bridge_sources WHERE arrival_id = $1 AND source_tx = (SELECT source_tx FROM bridge_sources
                 WHERE arrival_id = $1 AND state = 'REJECTED' ORDER BY (reason = $2) DESC, updated_at, source_tx LIMIT 1)`, [id, NOT_FOUND]);
          }
          await client.query("INSERT INTO bridge_sources (arrival_id, source_tx) VALUES ($1, $2)", [id, tx]);
        }
        await client.query("UPDATE bridge_arrivals SET next_check_at = now(), updated_at = now() WHERE id = $1", [id]);
        return "RECORDED";
      });
    },

    async claimStatus(intent: ArrivalIntent, now: number): Promise<ArrivalClaimStatus> {
      if (intent.kind === "PERSONAL") return { claimable: true };
      const arrival = await byId(intent.id);
      if (intent.kind === "GROUP") {
        if (!groupStatus || !arrival) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "funding.group" });
        return groupStatus(arrival);
      }
      if (!invoiceStatus || !arrival) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "invoices" });
      return invoiceStatus(arrival, now);
    },

    async saveClaim(candidate: ArrivalClaimCandidate) {
      const sourceTx = candidate.sourceTx.slice(2).toLowerCase();
      return withTransaction(pool, async (client) => {
        await lockClaim(client, candidate.claimId);
        const claims = (await client.query<ClaimRow>(
          `${CLAIM} WHERE claim_id = $1 OR message_hash = $2 OR (source_domain = $3 AND nonce = $4)`,
          [candidate.claimId, candidate.messageHash, candidate.sourceDomain, candidate.nonce])).rows.map(toClaim);
        const credits = (await client.query<CreditRow>(`${CREDIT} WHERE claim_id = $1`, [candidate.claimId])).rows.map(toCredit);
        const ledger: ArrivalLedger = {
          claims: Object.fromEntries(claims.map((c) => [c.key, c])), credits: Object.fromEntries(credits.map((c) => [c.key, c])),
        };
        const outcome = claimArrival(ledger, candidate);
        if (outcome.action === "CLAIMED" || outcome.action === "RECOVERY") {
          const c = outcome.claim;
          // The burn names one arrival: the one whose recipient, recovery and claim id this message carries.
          const owner = (await client.query<{ id: string }>(
            `SELECT a.id FROM bridge_sources s JOIN bridge_arrivals a ON a.id = s.arrival_id
              WHERE s.source_tx = $1 AND s.state IN ('SENT','CLAIMED','MINTED') AND a.claim_id = $2 AND a.recovery = $3 AND a.payee = $4
              ORDER BY a.created_at LIMIT 1`, [sourceTx, c.claimId, c.recovery, c.recipient])).rows[0];
          if (!owner) throw new Refusal("CLAIM_REQUIRED", { key: c.key });
          await client.query(
            `INSERT INTO bridge_claims (arrival_id, source_domain, nonce, message_hash, source_tx, claim_id, kind, recipient,
               amount_atoms, recovery, state, reason, claimed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [owner.id, c.sourceDomain, c.nonce, c.messageHash, sourceTx, c.claimId, c.kind, c.recipient, c.amountAtoms.toString(),
              c.recovery, c.state, c.reason, c.claimedBy ?? "unknown"]);
        }
        return outcome;
      });
    },

    async saveCredit(candidate: Parameters<ArrivalStore["saveCredit"]>[0]) {
      return withTransaction(pool, async (client) => {
        await lockClaim(client, candidate.claimId);
        const claims = (await client.query<ClaimRow>(`${CLAIM} WHERE source_domain = $1 AND nonce = $2`,
          [candidate.sourceDomain, candidate.nonce])).rows.map(toClaim);
        const credits = (await client.query<CreditRow>(`${CREDIT} WHERE claim_id = $1 OR message_hash = $2`,
          [candidate.claimId, candidate.messageHash])).rows.map(toCredit);
        // A claim already credited answers for itself: the pure rules see it as claimed and find its credit.
        const ledger: ArrivalLedger = {
          claims: Object.fromEntries(claims.map((c) => [c.key, c.state === "CREDITED" ? { ...c, state: "CLAIMED" as const } : c])),
          credits: Object.fromEntries(credits.map((c) => [c.key, c])),
        };
        const outcome = creditArrival(ledger, candidate);
        if (outcome.action === "CREDITED") {
          const c = outcome.credit;
          await client.query(
            `INSERT INTO bridge_credits (claim_id, source_domain, nonce, message_hash, recipient, atoms, tx_hash, submitted_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [c.claimId, candidate.sourceDomain, candidate.nonce, c.messageHash, c.recipient, c.atoms.toString(), c.txHash, c.submittedBy ?? "unknown"]);
          await client.query("UPDATE bridge_claims SET state = 'CREDITED', updated_at = now() WHERE source_domain = $1 AND nonce = $2",
            [candidate.sourceDomain, candidate.nonce]);
        }
        return outcome;
      });
    },

    async getClaim(sourceDomain: number, nonce: string) {
      const row = (await pool.query<ClaimRow>(`${CLAIM} WHERE source_domain = $1 AND nonce = $2`, [sourceDomain, nonce])).rows[0];
      return row ? toClaim(row) : null;
    },
    async getCredit(claimId: string) {
      const row = (await pool.query<CreditRow>(`${CREDIT} WHERE claim_id = $1`, [claimId])).rows[0];
      return row ? toCredit(row) : null;
    },

    async getDestinationTx(sourceDomain: number, nonce: string) {
      const { rows } = await pool.query<{ destination_tx: string }>(
        `SELECT s.destination_tx FROM bridge_sources s JOIN bridge_arrivals a ON a.id = s.arrival_id
          WHERE a.source_domain = $1 AND s.nonce = $2 AND s.destination_tx IS NOT NULL LIMIT 1`, [sourceDomain, nonce]);
      return rows[0]?.destination_tx ?? null;
    },
    async recordDestination(sourceDomain: number, nonce: string, txHash: string) {
      await pool.query(
        `UPDATE bridge_sources s SET destination_tx = coalesce(s.destination_tx, $3), state = 'MINTED', updated_at = now()
           FROM bridge_arrivals a WHERE a.id = s.arrival_id AND a.source_domain = $1 AND s.nonce = $2 AND s.state IN ('CLAIMED','MINTED')`,
        [sourceDomain, nonce, txHash.toLowerCase()]);
    },
    async recordRecovery(sourceDomain: number, nonce: string, txHash: string, atoms: bigint) {
      await pool.query(
        `INSERT INTO bridge_recoveries (arrival_id, tx_hash, atoms, recovery)
         SELECT arrival_id, $3, $4, recovery FROM bridge_claims WHERE source_domain = $1 AND nonce = $2 ON CONFLICT DO NOTHING`,
        [sourceDomain, nonce, txHash.toLowerCase(), atoms.toString()]);
    },
    async recoveryCount(arrivalId: string) {
      return (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM bridge_recoveries WHERE arrival_id = $1", [arrivalId])).rows[0]!.n;
    },
    async quarantine(networkRef: string, reason: string, trace: Record<string, unknown>) {
      await pool.query("INSERT INTO quarantine (id, reason, trace, network_ref) VALUES ($1,$2,$3,$4) ON CONFLICT (network_ref) DO NOTHING",
        [randomUUID(), reason, JSON.stringify(trace), networkRef]);
    },
  } satisfies ArrivalStore;

  return {
    ...store,
    byId,

    /** Holds the invoice's one live receiver for this arrival, before it is created. The database refuses a second. */
    async holdReceiver(id: string, at: number): Promise<void> {
      await oneReceiver(pool.query("UPDATE bridge_arrivals SET receiver_at = $2, updated_at = now() WHERE id = $1 AND receiver_at IS NULL", [id, at]));
    },
    /** Whether any message was claimed for this claim ID. A later one could only be recovered. */
    async claimUsed(claimId: string): Promise<boolean> {
      return Boolean((await pool.query("SELECT 1 FROM bridge_claims WHERE claim_id = $1 LIMIT 1", [claimId])).rowCount);
    },
    /** The member's latest arrival of an invoice, or with "guests" the latest a guest was given a burn for. */
    async latest(claimRef: string, of: string | "guests"): Promise<ArrivalRow | null> {
      const [where, values] = of === "guests"
        ? ["guest_key IS NOT NULL AND burn_issued_at IS NOT NULL ORDER BY burn_issued_at DESC, created_at DESC", []] as const
        : ["user_id = $3 ORDER BY created_at DESC", [of]] as const;
      return (await arrivals(pool, `claim_ref = $2 AND ${where} LIMIT 1`, [claimRef, ...values]))[0] ?? null;
    },
    /** A member's own arrivals whose calls were given out, into their account or a group, newest first. */
    async issuedPersonal(userId: string): Promise<ArrivalRow[]> {
      return arrivals(pool, "user_id = $2 AND kind IN ('PERSONAL','GROUP') AND burn_issued_at IS NOT NULL ORDER BY burn_issued_at DESC, created_at DESC LIMIT 20", [userId]);
    },
    /** Whether another arrival holds this invoice's receiver now. For an early answer only: `holdReceiver` decides. */
    async receiverHeld(claimId: string, now: number): Promise<boolean> {
      return Boolean((await pool.query(
        `SELECT 1 FROM bridge_arrivals a WHERE a.kind = 'INVOICE' AND a.claim_id = $1 AND a.receiver_at IS NOT NULL AND a.expires_at > $2
           AND NOT EXISTS (SELECT 1 FROM bridge_recoveries r WHERE r.arrival_id = a.id)`, [claimId, now])).rowCount);
    },

    /** A receiver emptied to its recovery address with no claim to hang it on. */
    async orphanRecovery(arrivalId: string, txHash: string, atoms: bigint, recovery: string) {
      await pool.query("INSERT INTO bridge_recoveries (arrival_id, tx_hash, atoms, recovery) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [arrivalId, txHash.toLowerCase(), atoms.toString(), recovery]);
    },

    /** The arrival of one request. The same key with other terms is refused. */
    async insert(intent: ArrivalIntent, owner: ArrivalOwner, requestKey: string, claimRef: string | null): Promise<ArrivalRow> {
      const d = intent.destination;
      await pool.query(
        `INSERT INTO bridge_arrivals (id, user_id, guest_key, network_id, request_key, kind, source_domain, claim_id, claim_ref, amount_atoms,
           max_fee_atoms, fee_cap_atoms, min_received_atoms, recovery, destination_type, destination_address, payee, expires_at)
         VALUES ($1,$2,$18,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT DO NOTHING`,
        [intent.id, typeof owner === "string" ? owner : null, networkId, requestKey, intent.kind, intent.sourceDomain, intent.claimId, claimRef, intent.amountAtoms.toString(),
          intent.maxFeeAtoms.toString(), intent.feeCapAtoms.toString(), intent.minReceivedAtoms.toString(), intent.recovery, d.type, d.address,
          d.type === "ACCOUNT" ? d.address : d.recipient, d.type === "ACCOUNT" ? null : d.expiresAt,
          typeof owner === "string" ? null : owner.guest]);
      const by = ownedBy(owner, 2);
      const found = (await arrivals(pool, `${by.where} AND request_key = $3`, [by.value, requestKey]))[0];
      if (!found || found.intent.id !== intent.id) throw new Refusal("INTENT_CONFLICT", { id: intent.id });
      return found;
    },

    /** Only whoever made it: anybody else is told there is nothing there. */
    async owned(owner: ArrivalOwner, id: string): Promise<ArrivalRow | null> {
      const by = ownedBy(owner, 2);
      return (await arrivals(pool, `${by.where} AND id = $3`, [by.value, id]))[0] ?? null;
    },
    async ownedByKey(owner: ArrivalOwner, requestKey: string): Promise<ArrivalRow | null> {
      const by = ownedBy(owner, 2);
      return (await arrivals(pool, `${by.where} AND request_key = $3`, [by.value, requestKey]))[0] ?? null;
    },

    async sources(arrivalId: string): Promise<ArrivalSource[]> {
      return (await pool.query<SourceRow>("SELECT * FROM bridge_sources WHERE arrival_id = $1 ORDER BY created_at, source_tx", [arrivalId])).rows.map(toSource);
    },
    async claims(arrivalId: string) {
      return (await pool.query<ClaimRow>(`${CLAIM} WHERE arrival_id = $1 ORDER BY created_at, nonce`, [arrivalId])).rows.map(toClaim);
    },
    async recoveries(arrivalId: string) {
      return (await pool.query<{ tx_hash: string; atoms: string }>(
        "SELECT tx_hash, atoms::text FROM bridge_recoveries WHERE arrival_id = $1 ORDER BY created_at, tx_hash", [arrivalId])).rows
        .map((r) => ({ txHash: r.tx_hash, atoms: BigInt(r.atoms) }));
    },

    /**
     * The receipt proved it. Forward only: a step another worker already took is not taken back. A burn found is proven
     * even if it was given up as not found while it was being read.
     */
    async sent(arrivalId: string, sourceTx: string, sourceMessage: string): Promise<boolean> {
      return (await pool.query(
        `UPDATE bridge_sources SET state = 'SENT', source_message = $3, reason = NULL, updated_at = now()
          WHERE arrival_id = $1 AND source_tx = $2 AND (state = 'SUBMITTED' OR (state = 'REJECTED' AND reason = $4))`,
        [arrivalId, sourceTx, sourceMessage, NOT_FOUND])).rowCount === 1;
    },
    async claimed(arrivalId: string, sourceTx: string, message: string, attestation: string, nonce: string, ledger: number) {
      await pool.query(
        `UPDATE bridge_sources SET state = 'CLAIMED', message = $3, attestation = $4, nonce = $5, claim_ledger = $6, reason = NULL, updated_at = now()
          WHERE arrival_id = $1 AND source_tx = $2 AND state = 'SENT'`, [arrivalId, sourceTx, message, attestation, nonce, ledger]);
    },
    async minted(arrivalId: string, sourceTx: string, destinationTx: string | null) {
      await pool.query(
        `UPDATE bridge_sources SET state = 'MINTED', destination_tx = coalesce(destination_tx, $3), updated_at = now()
          WHERE arrival_id = $1 AND source_tx = $2 AND state IN ('CLAIMED','MINTED')`, [arrivalId, sourceTx, destinationTx]);
    },
    async rejected(arrivalId: string, sourceTx: string, reason: string) {
      await pool.query(
        "UPDATE bridge_sources SET state = 'REJECTED', reason = $3, updated_at = now() WHERE arrival_id = $1 AND source_tx = $2 AND state IN ('SUBMITTED','SENT')",
        [arrivalId, sourceTx, reason]);
    },
    async mintFailed(arrivalId: string, sourceTx: string, from: number, reason: string) {
      await pool.query(
        "UPDATE bridge_sources SET mint_attempts = $3 + 1, reason = $4, updated_at = now() WHERE arrival_id = $1 AND source_tx = $2 AND mint_attempts = $3",
        [arrivalId, sourceTx, from, reason]);
    },
    async attemptFailed(arrivalId: string, which: "finalize" | "recover", from: number) {
      const column = which === "finalize" ? "finalize_attempts" : "recover_attempts";
      await pool.query(`UPDATE bridge_arrivals SET ${column} = $2 + 1, updated_at = now() WHERE id = $1 AND ${column} = $2`, [arrivalId, from]);
    },

    /** Arrivals there is something to do for, the longest waiting first. */
    async due(limit: number, now: number): Promise<string[]> {
      return (await pool.query<{ id: string }>(
        "SELECT id FROM bridge_arrivals WHERE network_id = $1 AND next_check_at <= to_timestamp($2) ORDER BY next_check_at LIMIT $3",
        [networkId, now, limit])).rows.map((r) => r.id);
    },
    /** `at` in Unix seconds, or null to stop looking. A hash named since `seen` were read keeps the arrival due. */
    async schedule(id: string, at: number | null, note: string | null, seen: readonly string[]) {
      await pool.query(
        `UPDATE bridge_arrivals SET next_check_at = to_timestamp($2), note = CASE WHEN note = 'PAID_WITHOUT_CLAIM' THEN note ELSE $3 END, updated_at = now()
          WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM bridge_sources WHERE arrival_id = $1 AND state = 'SUBMITTED' AND source_tx <> ALL($4::text[]))`,
        [id, at, note, seen]);
    },
  };
}

export type ArrivalDatabaseStore = ReturnType<typeof createArrivalStore>;
