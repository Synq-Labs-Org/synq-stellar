/**
 * The pay link: one outside part of a bill, paid from the guest's own Stellar wallet with no Sync account, over the same
 * prepared transaction as invoice checkout.
 *
 * What the page shows is fixed when the link is made and its digest travels in the link itself, so a changed payee,
 * amount or name is seen by the guest's page. The one transaction offered moves exactly that, cannot land after two
 * minutes, and at most one is open per part; a part is paid once, from the ledger alone.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { announcing, notFound, requireId, requireUser } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { decodeLinkTerms, encodeLinkTerms, type GuestStateDto, type LinkTerms, type PayLinkDto } from "@sync-stellar/schemas";
import type { Pool, PoolClient } from "pg";
import type { PayLinkChain, ReceivingPort, SeenTransfer } from "./ports.ts";
import { PART, SPLIT, type PartRow, type SplitRow } from "./splits.ts";

/** How long one prepared transaction holds a part, and no longer can it land. */
export const LINK_HOLD_SECONDS = 120;
export const LINK_HOLDS_PER_CALLER = 2;
export const LINK_PAUSE_SECONDS = 600;
export const LINKS_PER_PART = 20;
const MIN_LINK_SECONDS = 3600, MAX_LINK_SECONDS = 30 * 86400, DEFAULT_LINK_SECONDS = 7 * 86400;

export interface LinkDeps {
  readonly pool: Pool;
  readonly networkId: string;
  readonly chain: PayLinkChain;
  readonly directory: ReceivingPort;
  /** Off unless both are on. Off stops new links and new payments; reading and reconciling go on. */
  readonly flags?: { readonly requests?: boolean; readonly guest?: boolean };
  readonly now?: () => number;
  /** Refuses a member whose account is not in a state to be named as the one paid. */
  readonly mayReceive?: (userId: string) => Promise<void>;
}

interface LinkRow { id: string; part_id: string; terms: string; expires_at: Date; revoked_at: Date | null }
interface AttemptRow {
  part_id: string; attempt: number; link_id: string; from_address: string; key_hash: string; tx_hash: string; xdr: string; valid_until: Date;
  sent_at: Date | null; released_at: Date | null; outcome: "PAID" | "FAILED" | "EXPIRED" | null;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const partReference = (partId: string): string => sha256(`sync-stellar/bill-part/1\n${partId}`);

export function createPayLinks(deps: LinkDeps) {
  const { pool, networkId, chain, directory } = deps;
  const now = deps.now ?? Date.now;
  const allowed = () => Boolean(deps.flags?.requests && deps.flags.guest);

  const liveAttempt = async (db: Pick<Pool, "query">, partId: string) =>
    (await db.query<AttemptRow>("SELECT * FROM bill_attempts WHERE part_id = $1 AND released_at IS NULL", [partId])).rows[0] ?? null;

  async function byToken(token: string) {
    if (!TOKEN.test(token)) throw notFound();
    const link = (await pool.query<LinkRow>("SELECT * FROM bill_links WHERE token_hash = $1", [sha256(token)])).rows[0];
    // A link switched off says nothing, as a wrong one.
    if (!link || link.revoked_at) throw notFound();
    const part = (await pool.query<PartRow>(`${PART} WHERE id = $1`, [link.part_id])).rows[0]!;
    const split = (await pool.query<SplitRow>(`${SPLIT} WHERE id = $1 AND network_id = $2`, [part.split_id, networkId])).rows[0];
    if (!split) throw notFound();
    const terms = decodeLinkTerms(link.terms);
    // The stored words must still be what is owed.
    if (terms.partId !== part.id || terms.amountAtoms !== part.atoms || terms.assetId !== split.asset_id || terms.networkId !== networkId
      || terms.reference !== partReference(part.id) || encodeLinkTerms(terms) !== link.terms) throw new Refusal("INVOICE_TAMPERED");
    return { link, part, split, terms };
  }

  /** Whether the address the link pays is still the one the person owed receives at. */
  async function payable(split: SplitRow, terms: LinkTerms): Promise<void> {
    const theirs = await directory.receiving(split.creator);
    if (theirs?.address !== terms.to) throw new Refusal("INVOICE_ADDRESS_CHANGED");
  }

  /** Writes one confirmed transfer, once. Only the exact asset and amount to the signed address pays the part. */
  async function arrive(client: PoolClient, part: PartRow, terms: LinkTerms, t: SeenTransfer): Promise<void> {
    if ((await client.query("SELECT 1 FROM bill_payments WHERE network_id = $1 AND tx_hash = $2 AND op_index = $3", [networkId, t.txHash, t.opIndex])).rowCount) return;
    const settled = Boolean((await client.query("SELECT 1 FROM bill_payments WHERE part_id = $1 AND settles", [part.id])).rowCount);
    const exception = t.to !== terms.to ? "WRONG_RECIPIENT" : t.assetId !== terms.assetId ? "WRONG_ASSET" : t.atoms !== terms.amountAtoms ? "WRONG_AMOUNT"
      : settled ? "DUPLICATE" : part.state !== "open" ? "AFTER_END" : null;
    await client.query(
      `INSERT INTO bill_payments (id, part_id, network_id, tx_hash, op_index, ledger, paid_at, from_address, to_address, asset_id, atoms, settles, exception)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [randomUUID(), part.id, networkId, t.txHash, t.opIndex, t.ledger, t.closedAt, t.from, t.to, t.assetId, t.atoms, exception === null, exception]);
    const state = exception === null ? "paid" : "attention";
    if (part.state !== "attention") await client.query("UPDATE bill_parts SET state = $2, updated_at = now() WHERE id = $1", [part.id, state]);
    part.state = state;
  }

  /** Brings the open attempt in line with the ledger. Sends nothing. */
  async function reconcile(partId: string): Promise<void> {
    const attempt = await liveAttempt(pool, partId);
    if (!attempt) return;
    let found: Awaited<ReturnType<PayLinkChain["lookup"]>>;
    try {
      found = await chain.lookup(attempt.tx_hash, attempt.valid_until.toISOString());
    } catch {
      throw new Refusal("READ_UNAVAILABLE");
    }
    if (found.state === "NOT_FOUND" && !(found.closed && attempt.valid_until.getTime() < now())) return;
    if (found.state === "CONFIRMED" && (!found.transfers.length || !found.transfers.every((t) => t.networkId === networkId && t.txHash === attempt.tx_hash))) {
      // It was built to move money: a reading that shows none is not believed.
      throw new Refusal("READ_UNAVAILABLE");
    }
    const terms = decodeLinkTerms((await pool.query<LinkRow>("SELECT * FROM bill_links WHERE id = $1", [attempt.link_id])).rows[0]!.terms);
    await announcing(pool, async (client, emit) => {
      const part = (await client.query<PartRow>(`${PART} WHERE id = $1 FOR UPDATE`, [partId])).rows[0]!;
      if (found.state === "CONFIRMED") for (const t of found.transfers) await arrive(client, part, terms, t);
      const outcome = found.state === "CONFIRMED" ? "PAID" : found.state === "FAILED" ? "FAILED" : "EXPIRED";
      await client.query("UPDATE bill_attempts SET released_at = $3, outcome = $4 WHERE part_id = $1 AND attempt = $2 AND released_at IS NULL",
        [partId, attempt.attempt, new Date(now()), outcome]);
      const { rows } = await client.query<{ creator: string }>("SELECT creator FROM bill_splits WHERE id = $1", [part.split_id]);
      emit.changed(rows[0]!.creator);
    });
  }
  const tryReconcile = (partId: string) => reconcile(partId).catch((error: unknown) => {
    if (!(error instanceof Refusal && error.code === "READ_UNAVAILABLE")) throw error;
  });

  async function stateOf(partId: string, attemptNumber: number): Promise<GuestStateDto> {
    const a = (await pool.query<AttemptRow>("SELECT * FROM bill_attempts WHERE part_id = $1 AND attempt = $2", [partId, attemptNumber])).rows[0]!;
    const paid = (await pool.query<{ settles: boolean }>("SELECT settles FROM bill_payments WHERE part_id = $1 AND tx_hash = $2", [partId, a.tx_hash])).rows;
    const state = !a.released_at ? "WAITING" : a.outcome === "PAID" ? (paid.some((p) => p.settles) ? "PAID" : "NEEDS_A_LOOK")
      : a.outcome === "FAILED" ? "FAILED" : "EXPIRED";
    return { state, txHash: a.tx_hash };
  }
  const attemptByKey = async (linkId: string, attemptKey: string) => (await pool.query<AttemptRow>(
    "SELECT * FROM bill_attempts WHERE link_id = $1 AND key_hash = $2 ORDER BY attempt DESC LIMIT 1", [linkId, sha256(attemptKey)])).rows[0];

  return {
    /** A new link for one outside part. The token is returned once; any earlier link of the part stops working. */
    async create(userId: string, partId: string, input: { expiresInSeconds?: number } = {}): Promise<{ token: string; terms: string; expiresAt: string }> {
      if (!allowed()) throw new Refusal("CHECKOUT_DISABLED");
      requireUser(userId);
      const found = (await pool.query<PartRow & { creator: string; asset_id: string | null; title: string | null; name: string; username: string | null }>(
        `SELECT p.*, p.atoms::text AS atoms, s.creator, s.asset_id, s.title, u.display_name AS name, u.username
           FROM bill_parts p JOIN bill_splits s ON s.id = p.split_id JOIN users u ON u.id = s.creator
          WHERE p.id = $1 AND s.creator = $2 AND s.network_id = $3`, [requireId(partId), userId, networkId])).rows[0];
      if (!found) throw notFound();
      // Somebody in Sync pays their request; two ways to pay one part would be two chances to pay it.
      if (found.label === null) throw new Refusal("REQUEST_INVALID", { field: "part" });
      const ttl = input.expiresInSeconds ?? DEFAULT_LINK_SECONDS;
      if (!Number.isInteger(ttl) || ttl < MIN_LINK_SECONDS || ttl > MAX_LINK_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "expiresInSeconds" });
      await deps.mayReceive?.(userId);
      const to = await directory.receiving(userId);
      if (!to) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      const expiresAt = new Date(Math.floor(now() / 1000) * 1000 + ttl * 1000).toISOString();
      const token = randomBytes(32).toString("base64url");
      const terms = encodeLinkTerms({
        version: 1, networkId, partId: found.id, assetId: found.asset_id!, amountAtoms: found.atoms!, to: to.address,
        reference: partReference(found.id), title: found.title!, askedBy: { name: found.name, username: found.username }, expiresAt,
      });
      await announcing(pool, async (client, emit) => {
        const part = (await client.query<PartRow>(`${PART} WHERE id = $1 FOR UPDATE`, [found.id])).rows[0]!;
        if (part.state !== "open") throw new Refusal("REQUEST_NOT_OPEN", { state: part.state });
        const made = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM bill_links WHERE part_id = $1", [part.id]);
        if (made.rows[0]!.n >= LINKS_PER_PART) throw new Refusal("LINK_LIMIT");
        await client.query("UPDATE bill_links SET revoked_at = now() WHERE part_id = $1 AND revoked_at IS NULL", [part.id]);
        await client.query("INSERT INTO bill_links (id, part_id, token_hash, terms, expires_at) VALUES ($1,$2,$3,$4,$5)",
          [randomUUID(), part.id, sha256(token), terms, expiresAt]);
        emit.changed(userId);
      });
      return { token, terms, expiresAt };
    },

    /** Stops new payments. What was already signed can still land, and is then recorded. */
    async revoke(userId: string, partId: string): Promise<string> {
      requireUser(userId);
      const own = await pool.query<{ split_id: string }>(
        "SELECT p.split_id FROM bill_parts p JOIN bill_splits s ON s.id = p.split_id WHERE p.id = $1 AND s.creator = $2", [requireId(partId), userId]);
      if (!own.rows[0]) throw notFound();
      await announcing(pool, async (client, emit) => {
        await client.query(`${PART} WHERE id = $1 FOR UPDATE`, [partId]);
        await client.query("UPDATE bill_links SET revoked_at = now() WHERE part_id = $1 AND revoked_at IS NULL", [partId]);
        emit.changed(userId);
      });
      return own.rows[0].split_id;
    },

    async view(token: string): Promise<PayLinkDto> {
      await tryReconcile((await byToken(token)).part.id);
      const { link, part } = await byToken(token);
      const attempt = await liveAttempt(pool, part.id);
      const paid = (await pool.query<{ tx_hash: string; ledger: string; paid_at: Date }>(
        "SELECT tx_hash, ledger, paid_at FROM bill_payments WHERE part_id = $1 AND settles", [part.id])).rows[0];
      const status = part.state === "paid" ? "PAID" : part.state !== "open" ? "CLOSED" : attempt ? "HELD"
        : link.expires_at.getTime() <= now() ? "EXPIRED" : allowed() ? "OPEN" : "OFF";
      return {
        terms: link.terms, status, heldUntil: status === "HELD" ? attempt!.valid_until.toISOString() : null,
        receipt: status === "PAID" && paid ? { txHash: paid.tx_hash, ledger: Number(paid.ledger), paidAt: paid.paid_at.toISOString() } : null,
      };
    },

    /** One unsigned transaction for this wallet. The same key and address get the same one while it can land. */
    async prepare(token: string, input: { from: string; attemptKey: string }, caller: string): Promise<{ xdr: string; txHash: string; validUntil: string }> {
      if (!allowed()) throw new Refusal("CHECKOUT_DISABLED");
      if (!TOKEN.test(input.attemptKey) || !/^G[A-Z2-7]{55}$/.test(input.from)) throw new Refusal("REQUEST_INVALID", { field: "from" });
      await tryReconcile((await byToken(token)).part.id);
      const { link, part, split, terms } = await byToken(token);
      if (part.state !== "open" || link.expires_at.getTime() - now() < 30_000) throw new Refusal("REQUEST_NOT_PAYABLE");
      await payable(split, terms);
      if (input.from === terms.to) throw new Refusal("REQUEST_INVALID", { field: "from" });
      const answer = (a: AttemptRow) => {
        if (a.link_id !== link.id || a.key_hash !== sha256(input.attemptKey) || a.from_address !== input.from || a.valid_until.getTime() <= now()) {
          throw new Refusal("REQUEST_PAYING");
        }
        return { xdr: a.xdr, txHash: a.tx_hash, validUntil: a.valid_until.toISOString() };
      };
      const open = await liveAttempt(pool, part.id);
      if (open) return answer(open);
      const validUntil = new Date(Math.floor(Math.min(now() + LINK_HOLD_SECONDS * 1000, link.expires_at.getTime()) / 1000) * 1000).toISOString();
      const built = await chain.build({
        networkId, from: input.from, to: terms.to, assetId: terms.assetId, atoms: terms.amountAtoms, reference: terms.reference, validUntil,
      });
      const callerHash = sha256(`${link.id}\n${caller}`);
      const attempt = await announcing(pool, async (client): Promise<AttemptRow> => {
        const current = (await client.query<PartRow>(`${PART} WHERE id = $1 FOR UPDATE`, [part.id])).rows[0]!;
        const stands = (await client.query("SELECT 1 FROM bill_links WHERE id = $1 AND revoked_at IS NULL", [link.id])).rowCount;
        if (current.state !== "open" || !stands) throw new Refusal("REQUEST_NOT_PAYABLE");
        const live = await liveAttempt(client, part.id);
        if (live) return live;
        const spent = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM bill_attempts WHERE part_id = $1 AND caller_hash = $2 AND outcome = 'EXPIRED' AND released_at > $3",
          [part.id, callerHash, new Date(now() - LINK_PAUSE_SECONDS * 1000)]);
        if (spent.rows[0]!.n >= LINK_HOLDS_PER_CALLER) throw new Refusal("HOLD_LIMIT");
        const { rows } = await client.query<AttemptRow>(
          `INSERT INTO bill_attempts (part_id, attempt, link_id, from_address, key_hash, tx_hash, xdr, valid_until, caller_hash, created_at)
           SELECT $1, coalesce(max(attempt), 0) + 1, $2,$3,$4,$5,$6,$7,$8,$9 FROM bill_attempts WHERE part_id = $1 RETURNING *`,
          [part.id, link.id, input.from, sha256(input.attemptKey), built.txHash, built.xdr, validUntil, callerHash, new Date(now())]);
        return rows[0]!;
      });
      return answer(attempt);
    },

    /** Takes the signed transaction, which must be exactly the one prepared, looks for it, and only then sends it. */
    async submit(token: string, input: { attemptKey: string; signedXdr: string }): Promise<GuestStateDto> {
      if (!allowed()) throw new Refusal("CHECKOUT_DISABLED");
      if (!TOKEN.test(input.attemptKey)) throw notFound();
      const { link, part, split, terms } = await byToken(token);
      const attempt = await attemptByKey(link.id, input.attemptKey);
      if (!attempt) throw notFound();
      if (!chain.isPrepared(networkId, input.signedXdr, attempt.tx_hash)) throw new Refusal("GUEST_TRANSACTION_CHANGED");
      if (!attempt.released_at && attempt.valid_until.getTime() > now()) {
        await payable(split, terms);
        const marked = await pool.query(
          "UPDATE bill_attempts SET sent_at = coalesce(sent_at, $3) WHERE part_id = $1 AND attempt = $2 AND released_at IS NULL",
          [part.id, attempt.attempt, new Date(now())]);
        // One that has landed, or can no longer land, is not sent.
        if (marked.rowCount) await tryReconcile(part.id);
        const open = await liveAttempt(pool, part.id);
        // A failure to send says nothing about whether it arrived: the hash does.
        if (marked.rowCount && open?.attempt === attempt.attempt) await chain.send(input.signedXdr).catch(() => {});
      }
      await tryReconcile(part.id);
      return stateOf(part.id, attempt.attempt);
    },

    /** The guest's own payment, by the key only their browser holds. It answers after the link was switched off too. */
    async status(token: string, attemptKey: string): Promise<GuestStateDto> {
      if (!TOKEN.test(token) || !TOKEN.test(attemptKey)) throw notFound();
      const attempt = (await pool.query<AttemptRow>(
        "SELECT a.* FROM bill_attempts a JOIN bill_links l ON l.id = a.link_id WHERE l.token_hash = $1 AND a.key_hash = $2 ORDER BY a.attempt DESC LIMIT 1",
        [sha256(token), sha256(attemptKey)])).rows[0];
      if (!attempt) throw notFound();
      if (!attempt.released_at) await tryReconcile(attempt.part_id);
      return stateOf(attempt.part_id, attempt.attempt);
    },

    /** For a worker: follows every prepared transaction that is not settled yet. */
    async sweep(): Promise<{ id: string; error: string }[]> {
      const { rows } = await pool.query<{ part_id: string }>("SELECT part_id FROM bill_attempts WHERE released_at IS NULL ORDER BY valid_until LIMIT 200");
      const failed: { id: string; error: string }[] = [];
      for (const { part_id } of rows) {
        await reconcile(part_id).catch((error: unknown) => { failed.push({ id: part_id, error: error instanceof Refusal ? error.code : "UNAVAILABLE" }); });
      }
      return failed;
    },
  };
}
export type PayLinks = ReturnType<typeof createPayLinks>;
