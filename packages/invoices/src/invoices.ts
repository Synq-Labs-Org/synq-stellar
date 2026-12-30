/**
 * Invoices: draft, issue under the issuer's passkey, void, revise, checkout links, and the attempts to pay them. An
 * invoice asks; it authorises no debit and gives nobody any power over a payer's money. Making one costs no transaction.
 *
 * At most one attempt at an invoice is open at a time, and it stays open while its payment is uncertain. Nothing here
 * marks an invoice paid: that is `payments.ts`, from a confirmed result on the ledger.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { notFound, requireId, requireUser } from "@sync-stellar/conversation";
import { atomsOf, formatAtoms, Refusal } from "@sync-stellar/domain";
import { signedBytesCipher, withTransaction, type SignedBytesCipher } from "@sync-stellar/ledger";
import { ASSETS, USDC } from "@sync-stellar/registry";
import type { Pool, PoolClient } from "pg";
import { audit, committed, createBusinesses, lockBusiness, receivingOf, requireRole, type BusinessRow, type Db } from "./businesses.ts";
import { billingVault } from "./billing.ts";
import { bridgeLate, bridgeRefunds, bridgeUnderway } from "./bridge.ts";
import { arrive, INVOICE, PAYMENT, transferSchema, type Arrived, type InvoiceRow, type PaymentRow } from "./payments.ts";
import type { ArrivalOffer } from "@sync-stellar/schemas";
import type {
  ConfirmedEffect, FixedTerms, GuestPort, IntentStatus, IssuerPort, LedgerPort, LedgerTransaction, PaymentPort, ReceivingPort,
  VerifiedTransfer,
} from "./ports.ts";
import {
  descriptorSchema, encodeDescriptor, HOLD_SECONDS, paymentIdText, referenceText, termsText,
  type CheckoutDto, type GuestStatusDto, type InvoiceDescriptor, type InvoiceDto, type InvoicePaymentDto, type IssueAssertion,
  type NewInvoiceBody,
} from "./wire.ts";

export const INVOICES_PER_DAY = 200;
export const LINKS_PER_INVOICE = 10;
export const EXPORT_LIMIT = 10_000;
export const MIN_TTL_SECONDS = 3600;
export const MAX_TTL_SECONDS = 90 * 86400;
export const DEFAULT_TTL_SECONDS = 7 * 86400;
/** A draft's signing payload is good for this long. */
export const SIGNING_SECONDS = 600;
/** How long a guest's hold lasts, and no longer can their transaction land. Nobody else can start paying until it cannot. */
export const GUEST_SECONDS = 120;
/** Unfinished holds one caller of one link may have before having to wait, and for how long. */
export const HOLDS_PER_CALLER = 2;
export const HOLD_PAUSE_SECONDS = 600;
/** How often in a row a payer is kept their hold because the fee rose, before it counts like any other. */
export const MAX_REPRICES = 3;
/** The engine's reason for ending an intent whose fee rose starts with this. */
const FEE_ROSE = "FEE_ROSE";
/** Nothing is asked to be approved with less than this left of the invoice. */
export const PAY_MARGIN_SECONDS = 60;
/** Payment intent keys starting like this are invoices' own; a client may not choose one. */
export const INVOICE_KEY_PREFIX = "iv.";

export interface InvoiceDeps {
  readonly pool: Pool;
  readonly networkId: string;
  readonly payments: PaymentPort;
  readonly directory: ReceivingPort;
  readonly issuer: IssuerPort;
  readonly ledger: LedgerPort;
  /** Null until it is built: guest checkout is then refused. */
  readonly guests: GuestPort | null;
  /** How this invoice could be paid from another chain now. Left out, checkout offers nothing. */
  readonly arrivalOffer?: (invoice: { claimId: string; expiresAt: number }) => Promise<ArrivalOffer | null>;
  /**
   * The flags `invoices` and `checkout.guest`, both off unless turned on. Off stops new businesses, invoices, links and
   * payments; reading, voiding, revoking, dealing with money already sent and reconciling go on.
   */
  readonly flags?: { readonly invoices?: boolean; readonly guestCheckout?: boolean };
  readonly now?: () => number;
  /** Seals titles, details and notes. By default SIGNED_BYTES_KEYS; null or no key: invoices are neither written nor read. */
  readonly cipher?: SignedBytesCipher | null;
}

interface AttemptRow {
  invoice_id: string; attempt: number; kind: "MEMBER" | "GUEST"; payer: string | null; intent_id: string | null; fixed: FixedTerms | null;
  choices: Record<string, unknown> | null; from_address: string | null; key_hash: string | null; tx_hash: string | null; xdr: string | null;
  valid_until: Date | null; sent_at: Date | null; repriced_at: Date | null; caller_hash: string; created_at: Date; released_at: Date | null; outcome: "PAID" | "FAILED" | "EXPIRED" | "REPRICED" | null;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HEX32 = /^[0-9a-f]{64}$/;
/** Held by the payer only: nothing was handed out to sign. */
const UNSIGNED: readonly IntentStatus["state"][] = ["DRAFT", "QUOTED"];

export function createInvoices(deps: InvoiceDeps) {
  const { pool, networkId, payments, directory, issuer, ledger } = deps;
  const now = deps.now ?? Date.now;
  const writable = () => {
    if (!deps.flags?.invoices) throw new Refusal("INVOICES_DISABLED");
  };
  const guestsAllowed = () => Boolean(deps.flags?.invoices && deps.flags.guestCheckout && deps.guests);
  const businesses = createBusinesses({ pool, directory, writable });
  const vault = billingVault(deps.cipher === undefined ? signedBytesCipher() : deps.cipher);
  const placeOf = (i: InvoiceRow) => ({ businessId: i.business_id, invoiceId: i.id });
  /** The invoice's text, opened. Throws rather than give anything else. */
  const textOf = (i: InvoiceRow) => ({
    title: vault.open(i.title, placeOf(i), "title"),
    details: i.details === null ? null : vault.open(i.details, placeOf(i), "details"),
  });
  const noteOf = (i: InvoiceRow, p: { id: string; note: string | null }) => p.note === null ? null : vault.open(p.note, placeOf(i), `note:${p.id}`);
  const accessed = (businessId: string, action: "READ" | "LIST" | "EXPORT" | "CHECKOUT", invoiceId: string | null, actor: string | null, linkId: string | null = null) =>
    pool.query("INSERT INTO invoice_access_log (business_id, invoice_id, actor, link_id, action) VALUES ($1,$2,$3,$4,$5)",
      [businessId, invoiceId, actor, linkId, action]);

  const row = async (db: Db, id: string) => (await db.query<InvoiceRow>(`${INVOICE} WHERE id = $1`, [id])).rows[0]!;
  /** The one query that decides who sees an invoice. */
  async function load(userId: string, invoiceId: string, allowed?: Parameters<typeof requireRole>[3]): Promise<InvoiceRow> {
    requireUser(userId);
    const { rows } = await pool.query<InvoiceRow>(`${INVOICE} WHERE id = $1 AND network_id = $2`, [requireId(invoiceId), networkId]);
    if (!rows[0]) throw notFound();
    await requireRole(pool, userId, rows[0].business_id, allowed);
    return rows[0];
  }
  /** `work` on the invoice as it is while its business is locked. */
  const locked = <T>(found: InvoiceRow, work: (client: PoolClient, invoice: InvoiceRow, business: BusinessRow) => Promise<T>): Promise<T> =>
    withTransaction(pool, async (client) => {
      const business = await lockBusiness(client, found.business_id);
      const invoice = (await client.query<InvoiceRow>(`${INVOICE} WHERE id = $1 FOR UPDATE`, [found.id])).rows[0]!;
      return work(client, invoice, business);
    });

  const liveAttempt = async (db: Db, invoiceId: string) =>
    (await db.query<AttemptRow>("SELECT * FROM invoice_attempts WHERE invoice_id = $1 AND released_at IS NULL", [invoiceId])).rows[0] ?? null;

  const statusOf = (invoice: InvoiceRow, paying: boolean): InvoiceDto["status"] =>
    invoice.state !== "ISSUED" ? invoice.state : paying ? "PAYMENT_PENDING" : invoice.expires_at!.getTime() <= now() ? "EXPIRED" : "ISSUED";

  const paymentView = (p: PaymentRow, note: string | null = null, refundTo: string = p.from_address): InvoicePaymentDto => ({
    refundTo,
    id: p.id, assetId: p.asset_id, amountAtoms: p.atoms, fromAddress: p.from_address, toAddress: p.to_address, txHash: p.tx_hash,
    ledger: Number(p.ledger), paidAt: p.paid_at.toISOString(), settles: p.settles, exception: p.exception, resolution: p.resolution,
    refundTxHash: p.refund_tx_hash, note,
  });
  const paymentsOf = async (invoiceId: string) =>
    (await pool.query<PaymentRow>(`${PAYMENT} WHERE invoice_id = $1 ORDER BY paid_at, id`, [invoiceId])).rows;

  const parsedDescriptor = (text: string): InvoiceDescriptor =>
    descriptorSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));

  async function viewOf(invoice: InvoiceRow): Promise<InvoiceDto> {
    const [paid, live, bridged, links] = await Promise.all([
      paymentsOf(invoice.id), liveAttempt(pool, invoice.id), bridgeUnderway(pool, invoice, now()),
      pool.query<{ id: string; created_at: Date; revoked_at: Date | null }>(
        "SELECT id, created_at, revoked_at FROM invoice_links WHERE invoice_id = $1 ORDER BY created_at, id", [invoice.id]),
    ]);
    const refunds = await bridgeRefunds(pool, paid.flatMap((p) => (p.tx_hash ? [p.tx_hash] : [])));
    const late = await bridgeLate(pool, invoice.reference, now());
    return {
      bridgeLateUntil: late,
      notice: invoice.state !== "VOID" || !late ? null : `Money already on its way from another chain may still arrive at your account until ${late}. It will not mark this invoice paid; return it if you receive it.`,
      id: invoice.id, businessId: invoice.business_id, number: invoice.number, revision: invoice.revision, replaces: invoice.replaces,
      ...textOf(invoice), expiresInSeconds: invoice.ttl_seconds, assetId: invoice.asset_id, amountAtoms: invoice.atoms,
      createdAt: invoice.created_at.toISOString(), issuedAt: invoice.issued_at?.toISOString() ?? null,
      expiresAt: invoice.expires_at?.toISOString() ?? null, status: statusOf(invoice, Boolean(live || bridged)),
      descriptor: invoice.descriptor ? parsedDescriptor(invoice.descriptor) : null, descriptorHash: invoice.descriptor_hash,
      reference: invoice.reference,
      payments: paid.map((p) => paymentView(p, noteOf(invoice, p), refunds.get(p.tx_hash?.trim() ?? "") ?? p.from_address)),
      openExceptions: paid.filter((p) => p.exception && !p.resolution).length,
      links: links.rows.map((l) => ({ id: l.id, createdAt: l.created_at.toISOString(), revoked: l.revoked_at !== null })),
    };
  }
  const view = async (id: string) => viewOf(await row(pool, id));
  /** The answer to a change that is made. */
  const changed = (id: string) => committed({ invoiceId: id }, () => view(id));

  /**
   * Refuses unless the stored bytes hash to the recorded digest and say exactly what the columns that decide a payment
   * say. It needs no key, so the processes that only read the ledger can ask it before they mark an invoice paid.
   */
  function intact(invoice: InvoiceRow): InvoiceDescriptor {
    const bad = () => new Refusal("INVOICE_TAMPERED");
    let d: InvoiceDescriptor;
    try {
      d = parsedDescriptor(invoice.descriptor!);
      if (encodeDescriptor(d) !== invoice.descriptor) throw bad();
    } catch {
      throw bad();
    }
    const hash = sha256(invoice.descriptor!);
    const same = hash === invoice.descriptor_hash && invoice.reference === sha256(referenceText(hash)) && d.invoiceId === invoice.id
      && d.businessId === invoice.business_id && d.revision === invoice.revision && d.number === invoice.number
      && d.networkId === invoice.network_id && d.networkId === networkId && d.assetId === invoice.asset_id && d.amountAtoms === invoice.atoms
      && d.recipient.address === invoice.recipient_address && d.expiresAt === invoice.expires_at!.toISOString()
      && d.issuedAt === invoice.issued_at!.toISOString();
    if (!same) throw bad();
    return d;
  }

  /**
   * Refuses unless what is stored is what the issuer signed: {@link intact}, the sealed text is the text signed for, and
   * the passkey signature over that digest still holds.
   */
  async function authentic(invoice: InvoiceRow): Promise<InvoiceDescriptor> {
    const d = intact(invoice);
    const text = textOf(invoice);
    if (d.termsHash !== sha256(termsText(d.salt, text.title, text.details))
      || !(await issuer.check(invoice.issued_by!, invoice.descriptor_hash!, invoice.proof!))) throw new Refusal("INVOICE_TAMPERED");
    return d;
  }

  /**
   * Whether a new payment of this invoice may be started or approved: still open, still what was signed, and the address
   * it names still the one the business receives at, under the same controller.
   */
  async function payable(invoice: InvoiceRow, margin = PAY_MARGIN_SECONDS): Promise<{ descriptor: InvoiceDescriptor; fixed: FixedTerms }> {
    if (invoice.state !== "ISSUED" || invoice.expires_at!.getTime() - now() <= margin * 1000) {
      throw new Refusal("INVOICE_NOT_PAYABLE", { state: statusOf(invoice, false) });
    }
    const descriptor = await authentic(invoice);
    // Money already on its way from another chain is an open payment like any other.
    if (await bridgeUnderway(pool, invoice, now())) throw new Refusal("INVOICE_PAYING");
    const business = (await pool.query<BusinessRow>("SELECT * FROM businesses WHERE id = $1", [invoice.business_id])).rows[0]!;
    const theirs = business.receiving_by ? await directory.receiving(business.receiving_by) : null;
    if (business.receiving_address !== descriptor.recipient.address || theirs?.address !== descriptor.recipient.address) {
      throw new Refusal("INVOICE_ADDRESS_CHANGED");
    }
    return {
      descriptor,
      fixed: { networkId, recipient: descriptor.recipient, assetId: descriptor.assetId, amountAtoms: descriptor.amountAtoms, reference: invoice.reference! },
    };
  }

  // ---- What the ledger says ----

  async function onLedger(txHash: string, validUntil: string | null): Promise<LedgerTransaction> {
    let found: LedgerTransaction;
    try {
      found = await ledger.lookup(txHash, validUntil);
    } catch {
      throw new Refusal("READ_UNAVAILABLE");
    }
    // Anything that is not exactly a transfer of this network and this transaction is not evidence.
    if (found.state === "CONFIRMED" && !found.transfers.every((t) => transferSchema.safeParse(t).success && t.networkId === networkId && t.txHash === txHash)) {
      throw new Refusal("READ_UNAVAILABLE");
    }
    return found;
  }
  const arrivedOf = (t: VerifiedTransfer): Arrived => ({
    networkId: t.networkId, txHash: t.txHash, opIndex: t.opIndex, intentId: null, ledger: t.ledger, paidAt: t.closedAt, payer: null,
    from: t.from, to: t.to, assetId: t.assetId, atoms: t.atoms,
  });

  /**
   * A confirmed payment of the engine. Call it for every one, at least once: it answers null when no invoice is
   * concerned. It is matched by the attempt that made the intent; failing that, by the invoice's reference and address.
   */
  async function record(effect: ConfirmedEffect): Promise<{ invoiceId: string; paymentId: string } | null> {
    if (effect.networkId !== networkId || !HEX32.test(effect.intentId) || (effect.txHash !== null && !HEX32.test(effect.txHash))
      || !/^[1-9][0-9]{0,38}$/.test(effect.atoms) || !Number.isFinite(Date.parse(effect.landedBy))) {
      throw new Refusal("REQUEST_INVALID", { field: "effect" });
    }
    // An attempt's row is believed only if the intent's ID is the one its invoice and number give.
    const bound = (await pool.query<{ id: string; attempt: number; hash: string }>(
      `SELECT a.invoice_id AS id, a.attempt, i.descriptor_hash AS hash FROM invoice_attempts a JOIN invoices i ON i.id = a.invoice_id
        WHERE a.intent_id = $1`, [effect.intentId])).rows.filter((a) => effect.intentId === intentIdOf(a.hash, a.attempt));
    const rows = bound.length ? bound : (await pool.query<{ id: string }>(
      "SELECT id FROM invoices WHERE reference = $1 AND network_id = $2 AND recipient_address = $3",
      [effect.reference, networkId, effect.recipientAddress])).rows;
    if (!rows[0]) return null;
    const { paymentId } = await arrive(pool, rows[0].id, {
      networkId, txHash: effect.txHash, opIndex: 0, intentId: effect.intentId, ledger: effect.ledger, paidAt: effect.landedBy,
      payer: effect.payerId, from: effect.payerAddress, to: effect.recipientAddress, assetId: effect.assetId, atoms: effect.atoms,
    }, true, intact);
    return { invoiceId: rows[0].id, paymentId };
  }

  /**
   * A transfer an indexer or a lookup saw, from a payment made outside Sync. Matched by a guest attempt's transaction;
   * failing that, by memo hash and address. Null when it names no invoice.
   */
  async function observe(transfer: VerifiedTransfer): Promise<{ invoiceId: string; paymentId: string } | null> {
    const t = transferSchema.safeParse(transfer);
    if (!t.success || t.data.networkId !== networkId) throw new Refusal("REQUEST_INVALID", { field: "transfer" });
    const { rows } = await pool.query<{ id: string }>(
      `SELECT invoice_id AS id FROM invoice_attempts WHERE tx_hash = $1
       UNION ALL SELECT id FROM invoices WHERE reference = $2 AND network_id = $3 AND recipient_address = $4 LIMIT 1`,
      [t.data.txHash, t.data.memoHash, networkId, t.data.to]);
    if (!rows[0]) return null;
    const { paymentId } = await arrive(pool, rows[0].id, arrivedOf(t.data), true, intact);
    return { invoiceId: rows[0].id, paymentId };
  }

  async function release(attempt: AttemptRow, outcome: "FAILED" | "EXPIRED" | "REPRICED", onlyUnbound = false): Promise<void> {
    await pool.query(
      // Holds are timed by one clock, the service's own.
      `UPDATE invoice_attempts SET released_at = $5, outcome = $3
        WHERE invoice_id = $1 AND attempt = $2 AND released_at IS NULL AND (NOT $4 OR intent_id IS NULL)`,
      [attempt.invoice_id, attempt.attempt, outcome, onlyUnbound, new Date(now())]);
  }

  const intentIdOf = (descriptorHash: string, attempt: number) => sha256(paymentIdText(descriptorHash, attempt));

  /** Makes the member attempt's intent, or finds it again after a crash: the key and the ID are the attempt's own. */
  async function bind(attempt: AttemptRow): Promise<string> {
    let intentId: string;
    try {
      const wanted = intentIdOf((await row(pool, attempt.invoice_id)).descriptor_hash!, attempt.attempt);
      intentId = await payments.create(attempt.payer!, `${INVOICE_KEY_PREFIX}${attempt.invoice_id}.${attempt.attempt}`, attempt.fixed!, attempt.choices!, wanted);
      // Anything else is not bound, so `assertMayApprove` lets nothing of it be approved.
      if (intentId !== wanted) throw new Refusal("INVOICE_TAMPERED");
    } catch (error) {
      // A refusal made no intent that could be approved: `assertMayApprove` passes only a bound one.
      if (error instanceof Refusal) await release(attempt, "FAILED", true);
      throw error;
    }
    await pool.query("UPDATE invoice_attempts SET intent_id = $3 WHERE invoice_id = $1 AND attempt = $2 AND intent_id IS NULL",
      [attempt.invoice_id, attempt.attempt, intentId]);
    return intentId;
  }

  /**
   * Brings the open attempt in line with the ledger: recorded from a confirmed result, released once it can no longer
   * land, else left as it is. Sends nothing.
   */
  async function reconcileInvoice(invoiceId: string): Promise<void> {
    const attempt = await liveAttempt(pool, invoiceId);
    if (!attempt) return;
    if (attempt.kind === "GUEST") {
      const found = await onLedger(attempt.tx_hash!, attempt.valid_until!.toISOString());
      if (found.state === "CONFIRMED") {
        for (const transfer of found.transfers) await arrive(pool, invoiceId, arrivedOf(transfer), true, intact);
        // It was built to move money. A reading that shows none is not believed, and the attempt stays open.
        if (!found.transfers.length) throw new Refusal("READ_UNAVAILABLE");
      } else if (found.state === "FAILED") {
        await release(attempt, "FAILED");
      } else if (found.closed && attempt.valid_until!.getTime() < now()) {
        await release(attempt, "EXPIRED");
      }
      return;
    }
    let intentId = attempt.intent_id;
    if (!intentId) {
      try {
        intentId = await bind(attempt);
      } catch (error) {
        if (error instanceof Refusal) return;
        throw error;
      }
    }
    const payer = attempt.payer!;
    let status = await payments.status(payer, intentId);
    const invoice = await row(pool, invoiceId);
    const stale = invoice.state !== "ISSUED" || invoice.expires_at!.getTime() <= now() || now() - attempt.created_at.getTime() > HOLD_SECONDS * 1000;
    if (UNSIGNED.includes(status.state) && stale) {
      await payments.cancel(payer, intentId).catch((error: unknown) => { if (!(error instanceof Refusal)) throw error; });
      status = await payments.status(payer, intentId);
    }
    if (status.state === "CONFIRMED") {
      const effect = await payments.confirmed(payer, intentId);
      if (effect) await record(effect);
    } else if (status.closed) {
      const rose = status.state === "CANCELLED" && Boolean(status.reason?.startsWith(FEE_ROSE))
        && (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM invoice_attempts WHERE invoice_id = $1 AND caller_hash = $2 AND outcome = 'REPRICED'",
          [invoiceId, attempt.caller_hash])).rows[0]!.n < MAX_REPRICES;
      if (!rose) return release(attempt, status.state === "FAILED" ? "FAILED" : "EXPIRED");
      // The same payer keeps the invoice while they agree to the higher fee, for as long as a fresh hold lasts.
      const since = attempt.repriced_at?.getTime() ?? now();
      if (!attempt.repriced_at) {
        await pool.query("UPDATE invoice_attempts SET repriced_at = $3 WHERE invoice_id = $1 AND attempt = $2 AND repriced_at IS NULL",
          [invoiceId, attempt.attempt, new Date(since)]);
      }
      const open = invoice.state === "ISSUED" && invoice.expires_at!.getTime() > now();
      if (!open || now() - since > HOLD_SECONDS * 1000) await release(attempt, "REPRICED");
    }
  }

  /** As {@link reconcileInvoice}, where an unreadable ledger must not stop the business closing an invoice. */
  const tryReconcile = (invoiceId: string) => reconcileInvoice(invoiceId).catch((error: unknown) => { if (!(error instanceof Refusal)) throw error; });

  /**
   * Refuses a new hold to a caller of a link whose last {@link HOLDS_PER_CALLER} came to nothing, until the pause after
   * the last of them is over. A hold that is open is never started again, so nobody lengthens their own.
   */
  async function mayHold(client: PoolClient, invoiceId: string, callerHash: string): Promise<void> {
    const { rows } = await client.query<{ n: number; last: Date | null }>(
      `SELECT count(*)::int AS n, max(released_at) AS last FROM invoice_attempts
        WHERE invoice_id = $1 AND caller_hash = $2 AND outcome IS DISTINCT FROM 'PAID' AND outcome IS DISTINCT FROM 'REPRICED'
          AND NOT (kind = 'MEMBER' AND intent_id IS NULL AND outcome IS NOT DISTINCT FROM 'FAILED')`, [invoiceId, callerHash]);
    const { n, last } = rows[0]!;
    if (n > 0 && n % HOLDS_PER_CALLER === 0 && last && now() - last.getTime() < HOLD_PAUSE_SECONDS * 1000) throw new Refusal("HOLD_LIMIT");
  }
  const callerHash = (linkId: string, caller: string) => sha256(`${linkId}\n${caller}`);

  async function nextAttempt(client: PoolClient, invoiceId: string): Promise<number> {
    const { rows } = await client.query<{ n: number }>("SELECT coalesce(max(attempt), 0)::int + 1 AS n FROM invoice_attempts WHERE invoice_id = $1", [invoiceId]);
    return rows[0]!.n;
  }

  // ---- Paid from another chain ----

  /**
   * Writes each confirmed bridge credit against its invoice, from the ledger, once: PAID only if it is exactly what was
   * asked, in time and first; anything else is flagged for the business. Safe to repeat, so it is also how a process
   * that stopped between the credit and this catches up.
   */
  async function recordArrivals(claimId?: string): Promise<{ id: string; error: string }[]> {
    const { rows } = await pool.query<InvoiceRow & { credit_tx: string; credit_atoms: string }>(
      `SELECT i.*, i.atoms::text AS atoms, c.tx_hash AS credit_tx, c.atoms::text AS credit_atoms FROM bridge_credits c
         JOIN invoices i ON i.reference = c.claim_id AND i.network_id = $1
        WHERE ($2::text IS NULL OR c.claim_id = $2)
          AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.id AND p.tx_hash = c.tx_hash)
        ORDER BY c.created_at LIMIT 200`, [networkId, claimId ?? null]);
    const failed: { id: string; error: string }[] = [];
    for (const row of rows) {
      try {
        const txHash = row.credit_tx.trim();
        const read = await onLedger(txHash, null);
        const transfer = read.state === "CONFIRMED" ? read.transfers.find((t) => t.to === row.recipient_address && t.atoms === row.credit_atoms) : undefined;
        // Not readable yet: asked again. The credit stays and the invoice takes no other payment meanwhile.
        if (!transfer) throw new Refusal("READ_UNAVAILABLE");
        await arrive(pool, row.id, arrivedOf(transfer), true, intact);
      } catch (error) {
        failed.push({ id: row.id, error: error instanceof Refusal ? error.code : "UNAVAILABLE" });
      }
    }
    return failed;
  }

  /**
   * A receiver paid the business although the payment from another chain could not count. The money is flagged on the
   * invoice for the business to deal with; it never pays it by itself.
   */
  async function recordUncredited(ref: string, txHash: string): Promise<void> {
    const invoice = await row(pool, requireId(ref));
    const read = await onLedger(txHash, null);
    const transfer = read.state === "CONFIRMED" ? read.transfers.find((t) => t.to === invoice.recipient_address) : undefined;
    if (!transfer) throw new Refusal("READ_UNAVAILABLE");
    await arrive(pool, invoice.id, arrivedOf(transfer), false, intact);
  }

  /** Refuses while anyone else's payment of the invoice may still land. */
  async function freeToBridge(invoice: InvoiceRow): Promise<FixedTerms> {
    await reconcileInvoice(invoice.id);
    const current = await row(pool, invoice.id);
    if (await liveAttempt(pool, current.id)) throw new Refusal("INVOICE_PAYING");
    return (await payable(current)).fixed;
  }

  const bridge = {
    recordArrivals,
    recordUncredited,

    /** What a receiver for this checkout link's invoice must hold, and when the invoice expires. The claim ID is its reference. */
    async terms(token: string, guest: boolean): Promise<{ ref: string; claimId: string; recipient: string; amountAtoms: bigint; expiresAt: number }> {
      writable();
      if (guest && !guestsAllowed()) throw new Refusal("CHECKOUT_DISABLED");
      const found = await byToken(token);
      if (found.asset_id !== USDC.id) throw new Refusal("PAYMENT_NOT_POSSIBLE");
      const fixed = await freeToBridge(found);
      const expiresAt = Math.floor(found.expires_at!.getTime() / 1000);
      return { ref: found.id, claimId: fixed.reference, recipient: fixed.recipient.address, amountAtoms: BigInt(fixed.amountAtoms), expiresAt };
    },

    /** Again as the burn is given out. */
    async open(ref: string, guest: boolean): Promise<void> {
      writable();
      if (guest && !guestsAllowed()) throw new Refusal("CHECKOUT_DISABLED");
      await freeToBridge(await row(pool, requireId(ref)));
    },

    /** The invoice a checkout link names, for the arrival of a guest. */
    async refOf(token: string): Promise<string> {
      return (await byToken(token)).id;
    },

    /**
     * Whether money that is on Stellar for this invoice may pay it. False is for good: it then goes back to the payer.
     * While a payment made here may still land, neither is true yet, and this refuses so that it is asked again.
     */
    async status(ref: string): Promise<{ claimable: boolean; reason?: string }> {
      const invoice = await row(pool, requireId(ref));
      if (!invoice || invoice.network_id !== networkId) return { claimable: false, reason: "UNKNOWN_INVOICE" };
      if (invoice.state !== "ISSUED") return { claimable: false, reason: invoice.state };
      if (invoice.expires_at!.getTime() <= now()) return { claimable: false, reason: "EXPIRED" };
      const business = (await pool.query<BusinessRow>("SELECT * FROM businesses WHERE id = $1", [invoice.business_id])).rows[0]!;
      if (business.receiving_address !== invoice.recipient_address) return { claimable: false, reason: "ADDRESS_CHANGED" };
      if (await liveAttempt(pool, invoice.id)) throw new Refusal("INVOICE_PAYING");
      return { claimable: true };
    },

    /** What the invoice made of a credit: whether it paid it, or why the business has to deal with it. */
    async outcome(ref: string, txHash: string): Promise<{ settles: boolean; exception: string | null } | null> {
      const { rows } = await pool.query<PaymentRow>(`${PAYMENT} WHERE invoice_id = $1 AND tx_hash = $2 LIMIT 1`, [requireId(ref), txHash]);
      return rows[0] ? { settles: rows[0].settles, exception: rows[0].exception } : null;
    },
  };

  // ---- Checkout links ----

  /** A revoked link, a wrong token and a malformed one answer alike. */
  async function byToken(token: string): Promise<InvoiceRow & { link_id: string }> {
    if (!TOKEN.test(token)) throw notFound();
    const { rows } = await pool.query<InvoiceRow & { link_id: string }>(
      `SELECT i.*, i.atoms::text AS atoms, l.id AS link_id FROM invoice_links l JOIN invoices i ON i.id = l.invoice_id
        WHERE l.token_hash = $1 AND l.revoked_at IS NULL AND i.network_id = $2`, [sha256(token), networkId]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  const guestAttempt = async (invoiceId: string, attemptKey: string) => (await pool.query<AttemptRow>(
    "SELECT * FROM invoice_attempts WHERE invoice_id = $1 AND key_hash = $2 ORDER BY attempt DESC LIMIT 1", [invoiceId, sha256(attemptKey)])).rows[0];

  async function guestStatusOf(invoiceId: string, attempt: AttemptRow): Promise<GuestStatusDto> {
    const paid = (await pool.query<PaymentRow>(`${PAYMENT} WHERE invoice_id = $1 AND tx_hash = $2 ORDER BY op_index LIMIT 1`, [invoiceId, attempt.tx_hash])).rows[0];
    const p = paid ? paymentView(paid) : null;
    return {
      status: paid ? "CONFIRMED" : attempt.outcome === "FAILED" ? "FAILED" : attempt.outcome === "EXPIRED" ? "EXPIRED" : "AWAITING_PAYMENT",
      txHash: attempt.tx_hash!,
      sent: attempt.sent_at !== null,
      receipt: p ? { assetId: p.assetId, amountAtoms: p.amountAtoms, fromAddress: p.fromAddress, toAddress: p.toAddress, txHash: p.txHash,
        ledger: p.ledger, paidAt: p.paidAt, settles: p.settles, exception: p.exception } : null,
    };
  }

  // ---- Drafting and issuing ----

  function fields(input: NewInvoiceBody) {
    const asset = ASSETS.find((a) => a.id === input.assetId);
    if (!asset) throw new Refusal("ASSET_UNKNOWN");
    const atoms = atomsOf({ assetId: input.assetId, atoms: input.amountAtoms }, asset);
    if (atoms === 0n) throw new Refusal("ZERO_AMOUNT");
    const title = input.title.trim();
    if (!title || [...title].length > 120 || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(title)) throw new Refusal("REQUEST_INVALID", { field: "title" });
    const details = input.details?.trim() || null;
    if (details !== null && ([...details].length > 2000 || /[\p{Cs}\u0000\u202a-\u202e\u2066-\u2069]/u.test(details))) throw new Refusal("REQUEST_INVALID", { field: "details" });
    const ttl = input.expiresInSeconds ?? DEFAULT_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "expiresInSeconds" });
    return { assetId: asset.id, atoms: atoms.toString(), title, details, ttl };
  }

  async function insertDraft(client: PoolClient, userId: string, businessId: string, clientKey: string, f: ReturnType<typeof fields>,
    previous: InvoiceRow | null): Promise<string> {
    const today = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM invoices WHERE business_id = $1 AND created_at > now() - interval '1 day'", [businessId]);
    if (today.rows[0]!.n >= INVOICES_PER_DAY) throw new Refusal("INVOICE_LIMIT");
    const number = previous?.number ?? (await client.query<{ n: number }>(
      "UPDATE businesses SET invoice_seq = invoice_seq + 1 WHERE id = $1 RETURNING invoice_seq AS n", [businessId])).rows[0]!.n;
    const id = randomUUID();
    await client.query(
      `INSERT INTO invoices (id, business_id, number, revision, replaces, client_key, network_id, asset_id, atoms, title, details, ttl_seconds, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'DRAFT')`,
      [id, businessId, number, (previous?.revision ?? 0) + 1, previous?.id ?? null, clientKey, networkId, f.assetId, f.atoms,
        vault.seal(f.title, { businessId, invoiceId: id }, "title"),
        f.details === null ? null : vault.seal(f.details, { businessId, invoiceId: id }, "details"), f.ttl]);
    await audit(client, businessId, userId, "INVOICE_DRAFTED", id);
    return id;
  }

  return {
    businesses,
    bridge,
    record,
    observe,

    async create(userId: string, businessId: string, clientKey: string, input: NewInvoiceBody): Promise<InvoiceDto> {
      writable();
      await requireRole(pool, userId, businessId, ["BILLING"]);
      // "revision." is what `revise` keys its drafts with.
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey) || clientKey.startsWith("revision.")) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
      const f = fields(input);
      vault.seal("", { businessId, invoiceId: "" }, "probe");
      const id = await withTransaction(pool, async (client) => {
        const business = await lockBusiness(client, businessId);
        const old = (await client.query<InvoiceRow>(`${INVOICE} WHERE business_id = $1 AND client_key = $2`, [business.id, clientKey])).rows[0];
        if (old) {
          const had = textOf(old);
          if (old.asset_id !== f.assetId || old.atoms !== f.atoms || had.title !== f.title || had.details !== f.details || old.ttl_seconds !== f.ttl) {
            throw new Refusal("IDEMPOTENCY_CONFLICT");
          }
          return old.id;
        }
        return insertDraft(client, userId, business.id, clientKey, f, null);
      });
      return changed(id);
    },

    /** The descriptor the issuer is to sign, and its hash. Asking again makes a new one; only the last can be issued. */
    async prepareIssue(userId: string, invoiceId: string): Promise<{ descriptor: InvoiceDescriptor; digest: string }> {
      writable();
      const found = await load(userId, invoiceId, ["BILLING"]);
      return locked(found, async (client, invoice, business) => {
        if (invoice.state !== "DRAFT") throw new Refusal("INVOICE_STATE", { state: invoice.state });
        const recipient = receivingOf(business);
        if (!recipient) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
        const at = now();
        const salt = randomBytes(32).toString("hex");
        const descriptor: InvoiceDescriptor = {
          version: 1, invoiceId: invoice.id, revision: invoice.revision, businessId: business.id, businessName: business.name,
          number: invoice.number, networkId, recipient, assetId: invoice.asset_id, amountAtoms: invoice.atoms,
          issuedAt: new Date(at).toISOString(), expiresAt: new Date(at + invoice.ttl_seconds * 1000).toISOString(), salt,
          termsHash: sha256(termsText(salt, textOf(invoice).title, textOf(invoice).details)),
        };
        const text = encodeDescriptor(descriptor);
        await client.query("UPDATE invoices SET pending = $2 WHERE id = $1", [invoice.id, text]);
        return { descriptor, digest: sha256(text) };
      });
    },

    /** The payload `prepareIssue` answered with this digest, while it is still the last one. Makes nothing. */
    async preparedIssue(userId: string, invoiceId: string, digest: string): Promise<{ descriptor: InvoiceDescriptor; digest: string }> {
      const found = await load(userId, invoiceId, ["BILLING"]);
      if (found.state !== "DRAFT" || !found.pending || sha256(found.pending) !== digest) throw new Refusal("INVOICE_CHANGED");
      return { descriptor: parsedDescriptor(found.pending), digest };
    },

    async issue(userId: string, invoiceId: string, input: { digest: string; assertion: IssueAssertion }): Promise<InvoiceDto> {
      writable();
      const found = await load(userId, invoiceId, ["BILLING"]);
      if (found.descriptor_hash === input.digest && found.issued_by === userId) return viewOf(found);
      if (found.state !== "DRAFT") throw new Refusal("INVOICE_STATE", { state: found.state });
      if (!found.pending || sha256(found.pending) !== input.digest) throw new Refusal("INVOICE_CHANGED");
      let proof: Record<string, string>;
      try {
        proof = await issuer.verify(userId, input.digest, input.assertion);
      } catch {
        throw new Refusal("ISSUE_PROOF_REFUSED");
      }
      await locked(found, async (client, invoice, business) => {
        await requireRole(client, userId, business.id, ["BILLING"]);
        if (invoice.state !== "DRAFT" || invoice.pending !== found.pending) throw new Refusal("INVOICE_CHANGED");
        const d = parsedDescriptor(invoice.pending!);
        // The address or name moved since it was shown, or it was shown too long ago.
        if (d.recipient.address !== business.receiving_address || d.businessName !== business.name
          || now() - Date.parse(d.issuedAt) > SIGNING_SECONDS * 1000) throw new Refusal("INVOICE_CHANGED");
        await client.query(
          `UPDATE invoices SET state = 'ISSUED', descriptor = pending, pending = NULL, descriptor_hash = $2, reference = $3, issued_by = $4,
             proof = $5, recipient_address = $6, issued_at = $7, expires_at = $8 WHERE id = $1`,
          [invoice.id, input.digest, sha256(referenceText(input.digest)), userId, JSON.stringify(proof), d.recipient.address, d.issuedAt, d.expiresAt]);
        await audit(client, business.id, userId, "INVOICE_ISSUED", invoice.id, { hash: input.digest });
      });
      return changed(found.id);
    },

    /**
     * Stops new payments. It calls back no money: what was already handed out to sign can still land, and is then
     * recorded as AFTER_VOID.
     */
    async void(userId: string, invoiceId: string): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId, ["BILLING"]);
      await tryReconcile(found.id);
      await locked(found, async (client, invoice, business) => {
        await requireRole(client, userId, business.id, ["BILLING"]);
        if (invoice.state === "VOID") return;
        if (invoice.state === "PAID") throw new Refusal("INVOICE_STATE", { state: invoice.state });
        await client.query("UPDATE invoices SET state = 'VOID', pending = NULL WHERE id = $1", [invoice.id]);
        await audit(client, business.id, userId, "INVOICE_VOIDED", invoice.id);
      });
      // Gives up an unsigned payment of it.
      await tryReconcile(found.id);
      return changed(found.id);
    },

    /** A change is a new revision: the old one is voided and its links show so. What was paid is never rewritten. */
    async revise(userId: string, invoiceId: string, input: NewInvoiceBody): Promise<InvoiceDto> {
      writable();
      const found = await load(userId, invoiceId, ["BILLING"]);
      const f = fields(input);
      await tryReconcile(found.id);
      const id = await locked(found, async (client, invoice, business) => {
        await requireRole(client, userId, business.id, ["BILLING"]);
        if (invoice.state === "PAID") throw new Refusal("INVOICE_STATE", { state: invoice.state });
        const next = (await client.query<{ id: string }>("SELECT id FROM invoices WHERE replaces = $1", [invoice.id])).rows[0];
        if (next) throw new Refusal("INVOICE_CHANGED");
        if (invoice.state !== "VOID") {
          await client.query("UPDATE invoices SET state = 'VOID', pending = NULL WHERE id = $1", [invoice.id]);
          await audit(client, business.id, userId, "INVOICE_VOIDED", invoice.id);
        }
        return insertDraft(client, userId, business.id, `revision.${invoice.id}`, f, invoice);
      });
      return changed(id);
    },

    async get(userId: string, invoiceId: string): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId);
      await accessed(found.business_id, "READ", found.id, userId);
      return viewOf(found);
    },

    /** Reads what became of an open payment, then the invoice. */
    async refresh(userId: string, invoiceId: string): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId);
      await reconcileInvoice(found.id);
      await accessed(found.business_id, "READ", found.id, userId);
      return view(found.id);
    },

    /** Newest first. `before` is the ID of the last one seen. */
    async list(userId: string, businessId: string, options: { before?: string | undefined; limit?: number | undefined } = {}): Promise<{ invoices: InvoiceDto[] }> {
      await requireRole(pool, userId, businessId);
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
      const before = options.before === undefined ? null : requireId(options.before);
      const { rows } = await pool.query<InvoiceRow>(
        `${INVOICE} WHERE business_id = $1 AND network_id = $2 AND ($3::uuid IS NULL
            OR (created_at, id) < (SELECT created_at, id FROM invoices WHERE id = $3 AND business_id = $1))
          ORDER BY invoices.created_at DESC, id DESC LIMIT $4`, [businessId, networkId, before, limit]);
      await accessed(businessId, "LIST", null, userId);
      return { invoices: await Promise.all(rows.map(viewOf)) };
    },

    /** The token is returned once and kept only as its hash. */
    async createLink(userId: string, invoiceId: string): Promise<{ linkId: string; token: string }> {
      writable();
      const found = await load(userId, invoiceId, ["BILLING"]);
      const linkId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      await locked(found, async (client, invoice, business) => {
        await requireRole(client, userId, business.id, ["BILLING"]);
        if (invoice.state !== "ISSUED") throw new Refusal("INVOICE_STATE", { state: invoice.state });
        const live = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM invoice_links WHERE invoice_id = $1 AND revoked_at IS NULL", [invoice.id]);
        if (live.rows[0]!.n >= LINKS_PER_INVOICE) throw new Refusal("LINK_LIMIT");
        await client.query("INSERT INTO invoice_links (id, invoice_id, token_hash) VALUES ($1,$2,$3)", [linkId, invoice.id, sha256(token)]);
        await audit(client, business.id, userId, "LINK_CREATED", linkId, { invoiceId: invoice.id });
      });
      return { linkId, token };
    },

    async revokeLink(userId: string, invoiceId: string, linkId: string): Promise<{ ok: true }> {
      const found = await load(userId, invoiceId, ["BILLING", "OWNER"]);
      const link = requireId(linkId);
      const done = await pool.query("UPDATE invoice_links SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 AND invoice_id = $2", [link, found.id]);
      if (!done.rowCount) throw notFound();
      await audit(pool, found.business_id, userId, "LINK_REVOKED", link, { invoiceId: found.id });
      return { ok: true };
    },

    /**
     * Gives back an invoice held by a payment that nothing was handed out to sign for. A guest's transaction, and
     * anything already asked to be signed, could still land: those are refused and end by themselves.
     */
    async releaseHold(userId: string, invoiceId: string): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId, ["BILLING"]);
      await reconcileInvoice(found.id);
      const attempt = await liveAttempt(pool, found.id);
      if (attempt?.repriced_at) {
        await release(attempt, "REPRICED");
        await audit(pool, found.business_id, userId, "HOLD_RELEASED", found.id);
      } else if (attempt) {
        if (attempt.kind === "GUEST" || !attempt.intent_id || !UNSIGNED.includes((await payments.status(attempt.payer!, attempt.intent_id)).state)) {
          throw new Refusal("INVOICE_PAYING");
        }
        await payments.cancel(attempt.payer!, attempt.intent_id).catch((error: unknown) => { if (!(error instanceof Refusal)) throw error; });
        await reconcileInvoice(found.id);
        // It was asked to be signed while being given back: it stays.
        if (await liveAttempt(pool, found.id)) throw new Refusal("INVOICE_PAYING");
        await audit(pool, found.business_id, userId, "HOLD_RELEASED", found.id);
      }
      return changed(found.id);
    },

    // ---- The payer ----

    async checkout(token: string): Promise<CheckoutDto> {
      if (!deps.flags?.invoices && !deps.flags?.guestCheckout) throw new Refusal("CHECKOUT_DISABLED");
      const found = await byToken(token);
      const d = await authentic(found);
      await accessed(found.business_id, "CHECKOUT", found.id, null, found.link_id);
      const live = await liveAttempt(pool, found.id);
      const bridged = await bridgeUnderway(pool, found, now());
      const status = statusOf(found, Boolean(live || bridged));
      const heldUntil = status !== "PAYMENT_PENDING" ? null
        : bridged ?? (live!.valid_until ?? new Date(live!.created_at.getTime() + HOLD_SECONDS * 1000)).toISOString();
      const paid = found.state === "PAID" ? (await paymentsOf(found.id)).find((p) => p.settles) : undefined;
      const p = paid ? paymentView(paid) : null;
      // Offered only where a quote would be answered: USDC, open to pay, still paid to the business's own address.
      const business = (await pool.query<BusinessRow>("SELECT * FROM businesses WHERE id = $1", [found.business_id])).rows[0]!;
      const arrivals = deps.flags?.invoices && status === "ISSUED" && found.asset_id === USDC.id && business.receiving_address === found.recipient_address
        ? await deps.arrivalOffer?.({ claimId: found.reference!, expiresAt: Math.floor(found.expires_at!.getTime() / 1000) }) ?? null : null;
      return {
        arrivals,
        issue: issuer.publish(found.proof!),
        receipt: p ? { assetId: p.assetId, amountAtoms: p.amountAtoms, toAddress: p.toAddress, txHash: p.txHash, ledger: p.ledger, paidAt: p.paidAt, exception: p.exception } : null,
        businessName: d.businessName, verified: false, number: d.number, ...textOf(found), networkId: d.networkId,
        assetId: d.assetId, amountAtoms: d.amountAtoms, recipient: d.recipient, expiresAt: d.expiresAt,
        status: status as CheckoutDto["status"], descriptor: d, descriptorHash: found.descriptor_hash!, reference: found.reference!,
        guestCheckout: guestsAllowed(), heldUntil,
      };
    },

    /**
     * A member pays through the engine. Binds one intent to the invoice and returns it; approving and sending are the
     * engine's. The same member with the same choices gets the same intent.
     */
    async pay(userId: string, token: string, choices: Readonly<Record<string, unknown>>):
      Promise<{ intentId: string; invoiceId: string; number: number; reference: string; attempt: number }> {
      writable();
      requireUser(userId);
      const found = await byToken(token);
      await reconcileInvoice(found.id);
      const { fixed } = await payable(await row(pool, found.id));
      // The caller may hand over the whole request body: the token is never kept or passed on.
      const rest = Object.fromEntries(Object.entries(choices).filter(([name]) => name !== "checkoutToken"));
      const chosen = JSON.stringify(rest);
      const attempt = await locked(found, async (client, invoice): Promise<AttemptRow> => {
        if (invoice.state !== "ISSUED") throw new Refusal("INVOICE_NOT_PAYABLE", { state: invoice.state });
        const live = await liveAttempt(client, invoice.id);
        const again = live?.payer === userId && live.repriced_at !== null;
        if (live && !again) {
          const same = live.payer === userId
            && (await client.query("SELECT 1 FROM invoice_attempts WHERE invoice_id = $1 AND attempt = $2 AND choices = $3::jsonb", [invoice.id, live.attempt, chosen])).rowCount;
          if (!same) throw new Refusal("INVOICE_PAYING");
          return live;
        }
        const caller = callerHash(found.link_id, userId);
        // After a fee rose, the hold passes to the payer's next try within this one transaction: nobody gets between.
        if (again) {
          await client.query("UPDATE invoice_attempts SET released_at = $3, outcome = 'REPRICED' WHERE invoice_id = $1 AND attempt = $2",
            [invoice.id, live.attempt, new Date(now())]);
        } else {
          await mayHold(client, invoice.id, caller);
        }
        // The number counts every attempt at this invoice, whoever's, and is taken under the lock that takes the hold.
        const { rows } = await client.query<AttemptRow>(
          `INSERT INTO invoice_attempts (invoice_id, attempt, kind, payer, fixed, choices, link_id, caller_hash, created_at)
           VALUES ($1,$2,'MEMBER',$3,$4,$5,$6,$7,$8) RETURNING *`,
          [invoice.id, await nextAttempt(client, invoice.id), userId, JSON.stringify(fixed), chosen, found.link_id, caller, new Date(now())]);
        return rows[0]!;
      });
      const intentId = attempt.intent_id ?? await bind({ ...attempt, choices: rest });
      return { intentId, invoiceId: found.id, number: found.number, reference: fixed.reference, attempt: attempt.attempt };
    },

    /**
     * Called before the engine asks for an approval of any intent and again before it sends one. Refuses an intent that
     * carries an invoice's reference but is not the one bound to it, and a bound one whose invoice may no longer be paid.
     */
    async assertMayApprove(userId: string, intentId: string, reference: string | null): Promise<void> {
      requireUser(userId);
      const bound = (await pool.query<{ invoice_id: string; attempt: number; payer: string; released_at: Date | null }>(
        "SELECT invoice_id, attempt, payer, released_at FROM invoice_attempts WHERE intent_id = $1", [intentId])).rows[0];
      if (!bound) {
        if (reference && (await pool.query("SELECT 1 FROM invoices WHERE reference = $1", [reference])).rowCount) throw new Refusal("REQUEST_NOT_PAYABLE");
        return;
      }
      // The engine knows one refusal for this hook.
      if (!deps.flags?.invoices || bound.payer !== userId || bound.released_at) throw new Refusal("REQUEST_NOT_PAYABLE");
      try {
        const { descriptor } = await payable(await row(pool, bound.invoice_id));
        // The record is checked against the ID, which is what gets signed.
        if (intentId !== intentIdOf(sha256(encodeDescriptor(descriptor)), bound.attempt)) throw new Refusal("INVOICE_TAMPERED");
      } catch (error) {
        if (error instanceof Refusal) throw new Refusal("REQUEST_NOT_PAYABLE", { reason: error.code });
        throw error;
      }
    },

    /**
     * A guest pays from their own wallet; no account is made for them. Returns one unsigned transaction and remembers
     * its hash, which is what finds it again. The same key and address get the same transaction while it can land.
     */
    async guestPay(token: string, input: { from: string; attemptKey: string }, caller: string): Promise<{ xdr: string; txHash: string; validUntil: string }> {
      if (!guestsAllowed()) throw new Refusal("CHECKOUT_DISABLED");
      if (!TOKEN.test(input.attemptKey) || !/^G[A-Z2-7]{55}$/.test(input.from)) throw new Refusal("REQUEST_INVALID", { field: "attemptKey or from" });
      const found = await byToken(token);
      await reconcileInvoice(found.id);
      const invoice = await row(pool, found.id);
      const { fixed } = await payable(invoice);
      const keyHash = sha256(input.attemptKey);
      const answer = (a: AttemptRow) => {
        if (a.kind !== "GUEST" || a.key_hash !== keyHash || a.from_address !== input.from || a.valid_until!.getTime() <= now()) {
          throw new Refusal("INVOICE_PAYING");
        }
        return { xdr: a.xdr!, txHash: a.tx_hash!, validUntil: a.valid_until!.toISOString() };
      };
      const open = await liveAttempt(pool, invoice.id);
      if (open) return answer(open);
      if (input.from === fixed.recipient.address) throw new Refusal("REQUEST_INVALID", { field: "from" });
      // Whole seconds, as a transaction's time bound is.
      const validUntil = new Date(Math.floor(Math.min(now() + GUEST_SECONDS * 1000, invoice.expires_at!.getTime()) / 1000) * 1000).toISOString();
      const built = await deps.guests!.build({
        networkId, from: input.from, to: fixed.recipient.address, assetId: fixed.assetId, atoms: fixed.amountAtoms, reference: fixed.reference, validUntil,
      });
      if (!HEX32.test(built.txHash)) throw new Refusal("READ_UNAVAILABLE");
      const attempt = await locked(found, async (client, current): Promise<AttemptRow> => {
        if (current.state !== "ISSUED") throw new Refusal("INVOICE_NOT_PAYABLE", { state: current.state });
        const live = await liveAttempt(client, current.id);
        if (live) return live;
        const hash = callerHash(found.link_id, caller);
        await mayHold(client, current.id, hash);
        const { rows } = await client.query<AttemptRow>(
          `INSERT INTO invoice_attempts (invoice_id, attempt, kind, from_address, key_hash, tx_hash, xdr, valid_until, link_id, caller_hash, created_at)
           VALUES ($1,$2,'GUEST',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [current.id, await nextAttempt(client, current.id), input.from, keyHash, built.txHash, built.xdr, validUntil, found.link_id, hash, new Date(now())]);
        return rows[0]!;
      });
      return answer(attempt);
    },

    /** What `guestPay` prepared, again, while it can still be signed and paid. Makes nothing. */
    async guestPrepared(token: string, input: { from: string; attemptKey: string }, txHash: string): Promise<{ xdr: string; txHash: string; validUntil: string }> {
      if (!guestsAllowed()) throw new Refusal("CHECKOUT_DISABLED");
      const found = await byToken(token);
      const a = await guestAttempt(found.id, input.attemptKey);
      if (!a || a.tx_hash !== txHash || a.from_address !== input.from || a.released_at || a.valid_until!.getTime() <= now()) {
        throw new Refusal("INVOICE_PAYING");
      }
      await payable(await row(pool, found.id));
      return { xdr: a.xdr!, txHash: a.tx_hash, validUntil: a.valid_until!.toISOString() };
    },

    /**
     * Takes the guest's signed transaction, which must be exactly the one prepared for them, records that it was handed
     * over, and only then sends it. Its hash is looked up first. Sending the same one again is
     * harmless; nothing is sent after its time bound, or for an invoice that may no longer be paid.
     */
    async guestSubmit(token: string, input: { attemptKey: string; signedXdr: string }): Promise<GuestStatusDto> {
      if (!guestsAllowed()) throw new Refusal("CHECKOUT_DISABLED");
      if (!TOKEN.test(input.attemptKey)) throw notFound();
      const found = await byToken(token);
      const attempt = await guestAttempt(found.id, input.attemptKey);
      if (!attempt) throw notFound();
      if (!deps.guests!.isPrepared(networkId, input.signedXdr, attempt.tx_hash!)) throw new Refusal("GUEST_TRANSACTION_CHANGED");
      if (!attempt.released_at && attempt.valid_until!.getTime() > now()) {
        await payable(await row(pool, found.id), 0);
        const marked = await pool.query(
          "UPDATE invoice_attempts SET sent_at = coalesce(sent_at, $3) WHERE invoice_id = $1 AND attempt = $2 AND released_at IS NULL",
          [found.id, attempt.attempt, new Date(now())]);
        // Its hash is looked up first: one that has landed, or can no longer land, is not sent.
        if (marked.rowCount) await tryReconcile(found.id);
        const open = await guestAttempt(found.id, input.attemptKey);
        // A failure to send says nothing about whether it arrived: the hash does.
        if (marked.rowCount && !open!.released_at) await deps.guests!.send(input.signedXdr).catch(() => {});
      }
      await tryReconcile(found.id);
      return guestStatusOf(found.id, (await guestAttempt(found.id, input.attemptKey))!);
    },

    /** The guest's own payment, by the key only their browser holds. */
    async guestStatus(token: string, attemptKey: string): Promise<GuestStatusDto> {
      if (!TOKEN.test(attemptKey)) throw notFound();
      const found = await byToken(token);
      let attempt = await guestAttempt(found.id, attemptKey);
      if (!attempt) throw notFound();
      if (!attempt.released_at) {
        await reconcileInvoice(found.id);
        attempt = (await guestAttempt(found.id, attemptKey))!;
      }
      return guestStatusOf(found.id, attempt);
    },

    // ---- Money that needs a decision ----

    /**
     * The business says a payment it received was meant for this invoice (no memo, or a wallet that could not carry
     * one). It is read from the ledger and recorded as an exception; it pays nothing until accepted.
     */
    async attach(userId: string, invoiceId: string, input: { txHash: string; opIndex?: number | undefined }): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId, ["BILLING", "WALLET"]);
      if (!found.descriptor) throw new Refusal("INVOICE_STATE", { state: found.state });
      if (!HEX32.test(input.txHash)) throw new Refusal("REQUEST_INVALID", { field: "txHash" });
      const read = await onLedger(input.txHash, null);
      const there = read.state === "CONFIRMED"
        ? read.transfers.filter((t) => t.to === found.recipient_address && (input.opIndex === undefined || t.opIndex === input.opIndex)) : [];
      if (there.length !== 1) throw new Refusal("PAYMENT_NOT_FOUND");
      const t = there[0]!;
      const other = await pool.query(
        `SELECT 1 FROM invoice_attempts WHERE tx_hash = $1 AND invoice_id <> $2
         UNION ALL SELECT 1 FROM invoices WHERE reference = $3 AND id <> $2`, [t.txHash, found.id, t.memoHash]);
      // Money that names another invoice, or that moved before this one existed, was not meant for it.
      if (other.rowCount || Date.parse(t.closedAt) < found.issued_at!.getTime()) throw new Refusal("PAYMENT_NOT_FOR_INVOICE");
      // A payment the engine proved without naming its transaction is already on record: it is not counted again.
      const unnamed = await pool.query(
        `SELECT 1 FROM invoice_payments WHERE network_id = $1 AND tx_hash IS NULL AND from_address = $2 AND to_address = $3
            AND asset_id = $4 AND atoms = $5::numeric`, [networkId, t.from, t.to, t.assetId, t.atoms]);
      if (unnamed.rowCount) throw new Refusal("PAYMENT_CONFLICT");
      const bound = t.memoHash === found.reference
        // The receiver of a payment from another chain was made for one invoice.
        || Boolean((await pool.query("SELECT 1 FROM bridge_credits WHERE claim_id = $1 AND tx_hash = $2", [found.reference, t.txHash])).rowCount)
        || Boolean((await pool.query("SELECT 1 FROM invoice_attempts WHERE tx_hash = $1 AND invoice_id = $2", [t.txHash, found.id])).rowCount);
      const { paymentId } = await arrive(pool, found.id, arrivedOf(t), bound, intact);
      await audit(pool, found.business_id, userId, "PAYMENT_ATTACHED", paymentId, { invoiceId: found.id, txHash: t.txHash });
      return changed(found.id);
    },

    /** The wallet controller's one decision on a payment that did not pay. */
    async resolve(userId: string, invoiceId: string, paymentId: string, input:
      { action: "ACCEPT" | "KEEP"; note?: string | undefined } | { action: "REFUND"; refundTxHash: string; note?: string | undefined }): Promise<InvoiceDto> {
      const found = await load(userId, invoiceId, ["WALLET"]);
      const id = requireId(paymentId);
      const note = input.note?.trim() || null;
      if (note !== null && ([...note].length > 280 || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(note))) throw new Refusal("REQUEST_INVALID", { field: "note" });
      const read = (await pool.query<PaymentRow>(`${PAYMENT} WHERE id = $1 AND invoice_id = $2`, [id, found.id])).rows[0];
      if (!read) throw notFound();

      // A refund counts only when the ledger shows it: from where the money arrived, back to who sent it.
      let refund: { txHash: string; atoms: string } | null = null;
      if (input.action === "REFUND") {
        if (read.exception === "WRONG_RECIPIENT") throw new Refusal("RESOLUTION_REFUSED", { reason: "NEVER_RECEIVED" });
        if (!HEX32.test(input.refundTxHash)) throw new Refusal("REQUEST_INVALID", { field: "refundTxHash" });
        const sent = await onLedger(input.refundTxHash, null);
        // All of it, or, of too much, at least what was too much.
        const least = read.exception === "OVER" ? BigInt(read.atoms) - BigInt(found.atoms) : BigInt(read.atoms);
        // A payment from another chain came out of a receiver contract: what goes back goes to the payer's own address.
        const payer = (read.tx_hash ? (await bridgeRefunds(pool, [read.tx_hash])).get(read.tx_hash.trim()) : undefined) ?? read.from_address;
        const back = sent.state === "CONFIRMED" ? sent.transfers.find((t) => t.from === read.to_address && t.to === payer
          && t.assetId === read.asset_id && BigInt(t.atoms) >= least && BigInt(t.atoms) <= BigInt(read.atoms)
          && Date.parse(t.closedAt) >= read.paid_at.getTime()) : undefined;
        const used = await pool.query("SELECT 1 FROM invoice_payments WHERE network_id = $1 AND tx_hash = $2", [networkId, input.refundTxHash]);
        if (!back || used.rowCount) throw new Refusal("REFUND_NOT_PROVEN");
        refund = { txHash: back.txHash, atoms: back.atoms };
      }
      const resolution = input.action === "ACCEPT" ? "ACCEPTED" : input.action === "REFUND" ? "REFUNDED" : "KEPT";
      await locked(found, async (client, invoice, business) => {
        await requireRole(client, userId, business.id, ["WALLET"]);
        const p = (await client.query<PaymentRow>(`${PAYMENT} WHERE id = $1 FOR UPDATE`, [id])).rows[0]!;
        if (p.resolution === resolution && p.refund_tx_hash === (refund?.txHash ?? null)) return;
        if (!p.exception || p.resolution) throw new Refusal("RESOLUTION_REFUSED", { reason: "ALREADY_DECIDED" });
        if (input.action === "ACCEPT") {
          const settled = await client.query("SELECT 1 FROM invoice_payments WHERE invoice_id = $1 AND settles", [invoice.id]);
          // Only money that is exactly what was asked can be counted as paying it.
          if (invoice.state !== "ISSUED" || settled.rowCount || p.to_address !== invoice.recipient_address || p.asset_id !== invoice.asset_id
            || p.atoms !== invoice.atoms) throw new Refusal("RESOLUTION_REFUSED", { reason: "NOT_EXACT_OR_NOT_OPEN" });
          await authentic(invoice);
        }
        await client.query(
          `UPDATE invoice_payments SET resolution = $2, settles = $3, resolved_by = $4, resolved_at = now(), note = $5, refund_tx_hash = $6,
             refund_atoms = $7 WHERE id = $1`,
          [id, resolution, input.action === "ACCEPT", userId, note === null ? null : vault.seal(note, placeOf(invoice), `note:${id}`), refund?.txHash ?? null, refund?.atoms ?? null]);
        if (input.action === "ACCEPT") await client.query("UPDATE invoices SET state = 'PAID' WHERE id = $1", [invoice.id]);
        await audit(client, business.id, userId, `PAYMENT_${resolution}`, id, { invoiceId: invoice.id });
      }).catch((error: unknown) => {
        if ((error as { constraint?: string }).constraint === "invoice_payments_network_id_refund_tx_hash_key") throw new Refusal("REFUND_NOT_PROVEN");
        throw error;
      });
      return changed(found.id);
    },

    /** One line per payment, or one for an invoice with none. More than the limit is refused rather than cut short. */
    async exportCsv(userId: string, businessId: string): Promise<string> {
      await requireRole(pool, userId, businessId);
      const { rows } = await pool.query<InvoiceRow & Partial<PaymentRow> & { payment_id: string | null; invoice_atoms: string; invoice_asset: string }>(
        `SELECT i.id, i.business_id, i.number, i.revision, i.state, i.title, i.asset_id AS invoice_asset, i.atoms::text AS invoice_atoms, i.issued_at, i.expires_at,
            p.id AS payment_id, p.asset_id, p.atoms::text AS atoms, p.paid_at, p.from_address, p.to_address, p.tx_hash, p.ledger, p.settles,
            p.exception, p.resolution, p.refund_tx_hash
           FROM invoices i LEFT JOIN invoice_payments p ON p.invoice_id = i.id
          WHERE i.business_id = $1 AND i.network_id = $2 ORDER BY i.created_at, i.id, p.paid_at, p.id LIMIT $3`,
        [requireId(businessId), networkId, EXPORT_LIMIT + 1]);
      if (rows.length > EXPORT_LIMIT) throw new Refusal("EXPORT_TOO_LARGE");
      const lines = rows.map((r) => [
        String(r.number), String(r.revision), r.state, vault.open(r.title, placeOf(r), "title"), ...amount(r.invoice_asset, r.invoice_atoms),
        r.issued_at?.toISOString() ?? "", r.expires_at?.toISOString() ?? "",
        ...(r.payment_id ? amount(r.asset_id!, r.atoms!) : ["", ""]), r.paid_at?.toISOString() ?? "", r.from_address ?? "", r.to_address ?? "",
        r.tx_hash ?? "", r.ledger ?? "", r.payment_id ? String(r.settles) : "", r.exception ?? "", r.resolution ?? "", r.refund_tx_hash ?? "",
        r.id, r.payment_id ?? "",
      ].map(cell).join(","));
      await accessed(businessId, "EXPORT", null, userId);
      return [CSV_HEADER, ...lines].join("\r\n") + "\r\n";
    },

    /**
     * For a timer, and after a restart: follows every open attempt. A process without the payment engine asks for the
     * guests' only.
     */
    async sweep(only?: "GUEST"): Promise<{ id: string; error: string }[]> {
      const { rows } = await pool.query<{ invoice_id: string }>(
        `SELECT a.invoice_id FROM invoice_attempts a JOIN invoices i ON i.id = a.invoice_id
          WHERE a.released_at IS NULL AND i.network_id = $1 AND ($2::text IS NULL OR a.kind = $2) ORDER BY random() LIMIT 500`,
        [networkId, only ?? null]);
      const failed: { id: string; error: string }[] = await recordArrivals();
      for (const { invoice_id: id } of rows) {
        try {
          await reconcileInvoice(id);
        } catch (error) {
          failed.push({ id, error: error instanceof Refusal ? error.code : "UNAVAILABLE" });
        }
      }
      return failed;
    },
  };
}
export type Invoices = ReturnType<typeof createInvoices>;

export const CSV_HEADER = "number,revision,state,title,amount,asset,issued_at,expires_at,paid_amount,paid_asset,paid_at,from_address,to_address,transaction,ledger,pays_invoice,exception,resolution,refund_transaction,invoice_id,payment_id";
/** A cell a spreadsheet would not run as a formula. */
const cell = (value: string): string => {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const amount = (assetId: string, atoms: string): [string, string] => {
  const asset = ASSETS.find((a) => a.id === assetId);
  return asset ? [formatAtoms(BigInt(atoms), asset.decimals), asset.symbol] : [`${atoms} atoms`, assetId];
};
