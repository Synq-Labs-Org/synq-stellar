/**
 * Receipts: one record per confirmed effect, from ledger proof only. This is also the only place a request becomes paid.
 *
 * A receipt is visible to its payer and its recipient. Each sees the amount, asset, ledger, transaction and the other
 * member; each sees their own address. The payer also sees where they paid and the fee. The recipient is not shown the
 * sending address (the public ledger still shows it to anyone who follows the transaction).
 */
import { randomUUID } from "node:crypto";
import { announcing, appendCard, areContacts, lock, lockPair, notFound, requireId, requireUser } from "@sync-stellar/conversation";
import { formatAtoms, parseAtoms, Refusal } from "@sync-stellar/domain";
import { ASSETS, EURC } from "@sync-stellar/registry";
import type { Pool } from "pg";
import { z } from "zod";
import type { ConfirmedEffect } from "./ports.ts";

export const EXPORT_LIMIT = 10_000;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const money = z.strictObject({ assetId: z.string().min(1).max(300), atoms: z.string().max(40) });
const effectSchema = z.strictObject({
  networkId: hex32, intentId: hex32, txHash: hex32.nullable(), ledger: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  landedBy: z.iso.datetime(), payerId: z.uuid(), recipientId: z.uuid().nullable(), payerAddress: z.string().min(1).max(100),
  recipientAddress: z.string().min(1).max(100), assetId: z.string().min(1).max(300), atoms: z.string().max(40), fee: money.nullable(),
  reference: hex32.nullable(),
});

interface Linked {
  id: string; requester: string; payer: string; asset_id: string; atoms: string; state: string; ending: string | null; expires_at: Date;
  attempt: number | null; fixed: { recipient: { address: string } } | null; released_at: Date | null;
}
type Attention = "UNEXPECTED_ATTEMPT" | "WRONG_RECIPIENT" | "WRONG_ASSET" | "WRONG_AMOUNT" | "DOUBLE" | "AFTER_END" | "LATE";

function wrong(effect: ConfirmedEffect, request: Linked, alreadyPaid: boolean): Attention | null {
  if (alreadyPaid) return "DOUBLE";
  if (request.fixed && effect.recipientAddress !== request.fixed.recipient.address) return "WRONG_RECIPIENT";
  if (effect.assetId !== request.asset_id) return "WRONG_ASSET";
  if (effect.atoms !== request.atoms) return "WRONG_AMOUNT";
  if (["declined", "cancelled", "expired"].includes(request.state) || request.ending) return "AFTER_END";
  if (Date.parse(effect.landedBy) > request.expires_at.getTime()) return "LATE";
  return request.attempt === null || request.released_at || request.state !== "paying" ? "UNEXPECTED_ATTEMPT" : null;
}

/**
 * Records a confirmed payment, once. Reporting it again does nothing; reporting the same intent or transaction with other
 * facts is refused. Call it for every confirmed payment, at least once: replays and any order are safe.
 */
export async function record(pool: Pool, input: ConfirmedEffect): Promise<{ receiptId: string }> {
  const parsed = effectSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("RECEIPT_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  const effect = parsed.data;
  if (parseAtoms(effect.atoms) === 0n) throw new Refusal("RECEIPT_INVALID", { field: "atoms" });
  if (effect.fee) parseAtoms(effect.fee.atoms);

  return announcing(pool, async (client, emit) => {
    await lock(client, `effect:${effect.networkId}:${effect.intentId}`);
    const same = await client.query<{ id: string; same: boolean }>(
      `SELECT id, (tx_hash IS NOT DISTINCT FROM $3 AND payer = $4 AND recipient_address = $5 AND payer_address = $6 AND asset_id = $7
                   AND atoms = $8::numeric AND ledger = $9) AS same
         FROM transfer_receipts WHERE network_id = $1 AND intent_id = $2`,
      [effect.networkId, effect.intentId, effect.txHash, effect.payerId, effect.recipientAddress, effect.payerAddress, effect.assetId, effect.atoms, effect.ledger]);
    if (same.rows[0]) {
      if (!same.rows[0].same) throw new Refusal("RECEIPT_CONFLICT");
      return { receiptId: same.rows[0].id };
    }

    // The request whose attempt this intent is; failing that, the one whose reference it carries, and only if the one
    // asked to pay made it: nobody else can touch a request.
    const COLUMNS = "r.id, r.requester, r.payer, r.asset_id, r.atoms::text AS atoms, r.state, r.ending, r.expires_at";
    const found = await client.query<{ id: string; requester: string; payer: string }>(
      `SELECT ${COLUMNS} FROM payment_requests r WHERE r.network_id = $1 AND r.payer = $2 AND
         (r.reference = $3 OR EXISTS (SELECT 1 FROM payment_request_attempts a WHERE a.request_id = r.id AND a.intent_id = $4))
       ORDER BY EXISTS (SELECT 1 FROM payment_request_attempts a WHERE a.request_id = r.id AND a.intent_id = $4) DESC LIMIT 1`,
      [effect.networkId, effect.payerId, effect.reference, effect.intentId]);
    let request: Linked | null = null;
    let recipient = effect.recipientId === effect.payerId ? null : effect.recipientId;
    let attention: Attention | null = null;
    if (found.rows[0]) {
      const pair = found.rows[0];
      await lockPair(client, pair.requester, pair.payer);
      const { rows } = await client.query<Linked>(
        `SELECT ${COLUMNS}, a.attempt, a.fixed, a.released_at FROM payment_requests r
           LEFT JOIN payment_request_attempts a ON a.request_id = r.id AND a.intent_id = $2 WHERE r.id = $1 FOR UPDATE OF r`,
        [pair.id, effect.intentId]);
      request = rows[0]!;
      const paid = await client.query("SELECT 1 FROM transfer_receipts WHERE request_id = $1", [request.id]);
      attention = wrong(effect, request, Boolean(paid.rowCount));
      // The requester was paid when the money went to the address the attempt was to pay.
      recipient = request.fixed?.recipient.address === effect.recipientAddress ? request.requester
        : recipient === request.requester ? request.requester : recipient;
    } else if (recipient) {
      await lockPair(client, effect.payerId, recipient);
    }
    if (recipient && !(await client.query("SELECT 1 FROM users WHERE id = $1", [recipient])).rowCount) recipient = null;

    const receiptId = randomUUID();
    await client.query(
      `INSERT INTO transfer_receipts (id, network_id, intent_id, tx_hash, ledger, landed_by, payer, recipient, payer_address,
         recipient_address, asset_id, atoms, fee_asset_id, fee_atoms, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [receiptId, effect.networkId, effect.intentId, effect.txHash, effect.ledger, effect.landedBy, effect.payerId, recipient,
        effect.payerAddress, effect.recipientAddress, effect.assetId, effect.atoms, effect.fee?.assetId ?? null, effect.fee?.atoms ?? null,
        request?.id ?? null]);

    const card = { kind: "PAYMENT" as const, receiptId, requestId: request?.id ?? null, dedupe: `receipt:${receiptId}` };
    if (request) {
      await client.query("UPDATE payment_request_attempts SET released_at = now() WHERE request_id = $1 AND intent_id = $2 AND released_at IS NULL",
        [request.id, effect.intentId]);
      if (request.state !== "attention") {
        await client.query("UPDATE payment_requests SET state = $2, attention = $3, updated_at = now() WHERE id = $1",
          [request.id, attention ? "attention" : "paid", attention]);
      }
      // Somebody else was paid: that is the payer's business, not the requester's card.
      await appendCard(client, request.requester, request.payer, { ...card, onlyUser: recipient === request.requester ? null : request.payer });
      emit.changed(request.requester, request.payer);
    } else {
      emit.changed(effect.payerId);
      // A card reaches a contact only: a small payment must not be a way into the chat of someone who blocked you.
      if (recipient && await areContacts(client, effect.payerId, recipient)) {
        await appendCard(client, effect.payerId, recipient, card);
        emit.changed(recipient);
      }
    }
    return { receiptId };
  }).catch((error: unknown) => {
    // The transaction is already recorded for another intent.
    if ((error as { constraint?: string }).constraint === "transfer_receipts_network_id_tx_hash_key") throw new Refusal("RECEIPT_CONFLICT");
    throw error;
  });
}

/** A direct payment (not for a request) that the ledger showed failed. A card for the payer alone. */
export async function recordFailure(pool: Pool, input: { intentId: string; payerId: string; recipientId: string }): Promise<void> {
  requireUser(input.payerId);
  const recipient = requireId(input.recipientId);
  await announcing(pool, async (client, emit) => {
    await lockPair(client, input.payerId, recipient);
    // A request's own failures are added when its attempt is released.
    const bound = await client.query("SELECT 1 FROM payment_request_attempts WHERE intent_id = $1", [input.intentId]);
    if (!bound.rowCount && await appendCard(client, input.payerId, recipient,
      { kind: "PAYMENT_FAILED", intentId: input.intentId, onlyUser: input.payerId, dedupe: `failed:${input.intentId}` })) emit.changed(input.payerId);
  });
}

export interface ReceiptView {
  readonly id: string;
  readonly direction: "SENT" | "RECEIVED";
  readonly personId: string | null;
  readonly assetId: string;
  readonly amountAtoms: string;
  readonly ownAddress: string;
  /** Where the payer paid. Null for the recipient, whose own address it is. */
  readonly toAddress: string | null;
  readonly fee: { assetId: string; atoms: string } | null;
  readonly txHash: string | null;
  readonly ledger: number;
  readonly confirmedAt: string;
  readonly requestId: string | null;
  /** The payer's own intent. */
  readonly intentId: string | null;
}
export interface ReceiptRow {
  id: string; intent_id: string; tx_hash: string | null; ledger: string; payer: string; recipient: string | null; payer_address: string;
  recipient_address: string; asset_id: string; atoms: string; fee_asset_id: string | null; fee_atoms: string | null; request_id: string | null;
  confirmed_at: Date; username: string | null;
}
export function receiptView(viewer: string, r: ReceiptRow): ReceiptView {
  const sent = r.payer === viewer;
  return {
    id: r.id, direction: sent ? "SENT" : "RECEIVED", personId: sent ? r.recipient : r.payer, assetId: r.asset_id, amountAtoms: r.atoms,
    ownAddress: sent ? r.payer_address : r.recipient_address, toAddress: sent ? r.recipient_address : null,
    fee: sent && r.fee_asset_id ? { assetId: r.fee_asset_id, atoms: r.fee_atoms! } : null, txHash: r.tx_hash, ledger: Number(r.ledger),
    confirmedAt: r.confirmed_at.toISOString(), requestId: r.request_id, intentId: sent ? r.intent_id : null,
  };
}
/** `$1` is the viewer; only receipts they paid or were paid by. */
export const OWN_RECEIPTS = `SELECT t.id, t.intent_id, t.tx_hash, t.ledger, t.payer, t.recipient, t.payer_address, t.recipient_address, t.asset_id,
  t.atoms::text AS atoms, t.fee_asset_id, t.fee_atoms::text AS fee_atoms, t.request_id, t.confirmed_at, u.username
  FROM transfer_receipts t LEFT JOIN users u ON u.id = CASE WHEN t.payer = $1 THEN t.recipient ELSE t.payer END
  WHERE (t.payer = $1 OR t.recipient = $1)`;

export async function getReceipt(pool: Pool, userId: string, receiptId: string): Promise<ReceiptView> {
  const { rows } = await pool.query<ReceiptRow>(`${OWN_RECEIPTS} AND t.id = $2`, [requireUser(userId), requireId(receiptId)]);
  if (!rows[0]) throw notFound();
  return receiptView(userId, rows[0]);
}

/** Newest first. `before` is the ID of the last one seen. */
export async function listReceipts(pool: Pool, userId: string, options: { before?: string; limit?: number } = {}): Promise<{ receipts: ReceiptView[] }> {
  requireUser(userId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const before = options.before === undefined ? null : (await getReceipt(pool, userId, options.before)).id;
  const { rows } = await pool.query<ReceiptRow>(
    `${OWN_RECEIPTS} AND ($2::uuid IS NULL OR (t.confirmed_at, t.id) < (SELECT confirmed_at, id FROM transfer_receipts WHERE id = $2))
      ORDER BY t.confirmed_at DESC, t.id DESC LIMIT $3`, [userId, before, limit]);
  return { receipts: rows.map((r) => receiptView(userId, r)) };
}

/** A cell a spreadsheet would not run as a formula. */
const cell = (value: string): string => {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const amount = (assetId: string, atoms: string): [string, string] => {
  // EURC is not among the coins payments route, and a member may still have sent it.
  const asset = [...ASSETS, EURC].find((a) => a.id === assetId);
  return asset ? [formatAtoms(BigInt(atoms), asset.decimals), asset.symbol] : [`${atoms} atoms`, assetId];
};
export const CSV_HEADER = "confirmed_at,direction,amount,asset,fee,fee_asset,with_username,your_address,paid_to_address,transaction,ledger,receipt_id";

/**
 * The member's own receipts. No notes, names, other people's sending addresses or internal IDs of others. More than the
 * limit is refused rather than cut short.
 */
export async function exportReceipts(pool: Pool, userId: string, options: { from?: string; to?: string } = {}): Promise<string> {
  requireUser(userId);
  for (const time of [options.from, options.to]) if (time !== undefined && !z.iso.datetime().safeParse(time).success) throw new Refusal("REQUEST_INVALID", { field: "from" });
  const { rows } = await pool.query<ReceiptRow>(
    `${OWN_RECEIPTS} AND ($2::timestamptz IS NULL OR t.confirmed_at >= $2) AND ($3::timestamptz IS NULL OR t.confirmed_at < $3)
      ORDER BY t.confirmed_at, t.id LIMIT $4`, [userId, options.from ?? null, options.to ?? null, EXPORT_LIMIT + 1]);
  if (rows.length > EXPORT_LIMIT) throw new Refusal("EXPORT_TOO_LARGE");
  const lines = rows.map((r) => {
    const v = receiptView(userId, r);
    const [value, symbol] = amount(v.assetId, v.amountAtoms);
    const [fee, feeSymbol] = v.fee ? amount(v.fee.assetId, v.fee.atoms) : ["", ""];
    return [v.confirmedAt, v.direction, value, symbol, fee, feeSymbol, r.username ?? "", v.ownAddress, v.toAddress ?? "", v.txHash ?? "",
      String(v.ledger), v.id].map(cell).join(",");
  });
  return [CSV_HEADER, ...lines].join("\r\n") + "\r\n";
}
