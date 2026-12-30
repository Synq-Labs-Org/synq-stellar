/**
 * Payment requests. A request is between two accepted contacts: the requester, who is paid, and the one payer it names.
 * Nobody else can see it, pay it or change it. A third person may not pay: they would learn the requester's address and
 * the amount without being their contact, and who paid what would no longer be plain from the two ends. They can send
 * money to someone they are a contact of themselves.
 *
 * Every change runs under the pair's lock, so it is ordered with removal and blocking. A request becomes `paid` only in
 * `receipts.ts`, from a confirmed effect.
 */
import { createHash, randomUUID } from "node:crypto";
import { announcing, appendCard, areContacts, lock, lockPair, notFound, requireId, requireUser, type Emit } from "@sync-stellar/conversation";
import { atomsOf, Refusal } from "@sync-stellar/domain";
import { ASSETS } from "@sync-stellar/registry";
import type { Pool, PoolClient } from "pg";
import type { FixedTerms, IntentStatus, PaymentPort, ReceivingPort } from "./ports.ts";
import { record } from "./receipts.ts";

export const DAILY_PAYMENT_REQUESTS = 20;
export const OPEN_PAYMENT_REQUESTS = 30;
export const OPEN_PER_CONTACT = 5;
export const MIN_TTL_SECONDS = 3600;
export const MAX_TTL_SECONDS = 30 * 86400;
export const DEFAULT_TTL_SECONDS = 7 * 86400;
/** An approval is not asked for with less than this left: it could not land in time. */
export const SIGN_MARGIN_SECONDS = 120;
/** Payment intent keys starting like this are the request's own; a client may not choose one. */
export const REQUEST_KEY_PREFIX = "pr.";

export type RequestState = "open" | "paying" | "paid" | "declined" | "cancelled" | "expired" | "attention";
export type Ending = "CONTACT_ENDED" | "REQUESTER_CANCELLED" | "PAYER_DECLINED";

export interface RequestRow {
  id: string; requester: string; payer: string; network_id: string; asset_id: string; atoms: string; note: string | null;
  reference: string; client_key: string; ttl_seconds: number; created_at: Date; expires_at: Date; state: RequestState;
  ending: Ending | null; attention: string | null;
}
interface AttemptRow { request_id: string; attempt: number; intent_id: string | null; fixed: FixedTerms; choices: Record<string, unknown> }

export interface RequestView {
  readonly id: string;
  /** OUTGOING: the viewer asked and is paid. INCOMING: the viewer is asked to pay. */
  readonly direction: "INCOMING" | "OUTGOING";
  readonly personId: string;
  readonly assetId: string;
  readonly amountAtoms: string;
  readonly note: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: RequestState;
  /** Why it ended or, while `paying`, why it will once no payment can land. A block and a removal read alike. */
  readonly ending: Ending | null;
  readonly attention: string | null;
  /** The payment in progress. The payer's view only. */
  readonly intentId: string | null;
  /** Every confirmed payment made against it, with the facts. `toRequester` false: it did not reach the asked address. */
  readonly payments: readonly { receiptId: string; assetId: string; amountAtoms: string; txHash: string | null; toRequester: boolean }[];
}

export interface RequestDeps {
  readonly pool: Pool;
  readonly networkId: string;
  readonly payments: PaymentPort;
  readonly directory: ReceivingPort;
  /** Off unless turned on. Off stops new requests and new payments; reading, ending and reconciling go on. */
  readonly flags?: { readonly requests?: boolean };
}

/** Words a person typed that somebody else will read: no control or direction characters. */
export const cleanText = (text: string, max: number): boolean =>
  text.length > 0 && [...text].length <= max && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text);

export const referenceOf = (requestId: string): string => createHash("sha256").update(`sync-stellar/payment-request/1\n${requestId}`).digest("hex");
const ENDED: Record<Ending, RequestState> = { CONTACT_ENDED: "cancelled", REQUESTER_CANCELLED: "cancelled", PAYER_DECLINED: "declined" };
const UNSIGNED: readonly IntentStatus["state"][] = ["DRAFT", "QUOTED"];
const past = (row: RequestRow) => row.expires_at.getTime() <= Date.now();

export async function viewsOf(pool: Pick<Pool, "query">, viewer: string, rows: readonly RequestRow[]): Promise<RequestView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const live = await pool.query<{ request_id: string; intent_id: string | null }>(
    "SELECT request_id, intent_id FROM payment_request_attempts WHERE request_id = ANY($1::uuid[]) AND released_at IS NULL", [ids]);
  const paid = await pool.query<{ id: string; request_id: string; asset_id: string; atoms: string; tx_hash: string | null; recipient: string | null }>(
    "SELECT id, request_id, asset_id, atoms::text, tx_hash, recipient FROM transfer_receipts WHERE request_id = ANY($1::uuid[]) ORDER BY confirmed_at, id", [ids]);
  return rows.map((r) => ({
    id: r.id, direction: r.requester === viewer ? "OUTGOING" : "INCOMING", personId: r.requester === viewer ? r.payer : r.requester,
    assetId: r.asset_id, amountAtoms: r.atoms, note: r.note, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
    state: r.state === "open" && past(r) ? "expired" : r.state, ending: r.ending, attention: r.attention,
    intentId: r.payer === viewer && r.state === "paying" ? live.rows.find((a) => a.request_id === r.id)?.intent_id ?? null : null,
    payments: paid.rows.filter((p) => p.request_id === r.id)
      .map((p) => ({ receiptId: p.id, assetId: p.asset_id, amountAtoms: p.atoms, txHash: p.tx_hash, toRequester: p.recipient === r.requester })),
  }));
}

/**
 * Writes one new request with its card. The caller's transaction holds the requester's sender lock and then the pair's, so
 * that the limits hold; the arguments are already checked. Used for a single request and for each part of a bill.
 */
export async function insertRequest(client: PoolClient, emit: Emit, input: {
  networkId: string; requester: string; payer: string; assetId: string; atoms: string; note: string | null; ttl: number; clientKey: string;
}): Promise<string> {
  const { requester, payer } = input;
  // Nobody, a stranger, yourself, and someone who blocked or removed you all read the same.
  if (!(await areContacts(client, requester, payer))) throw new Refusal("CANNOT_REQUEST");
  const used = await client.query<{ today: number; open: number; here: number }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS today,
            count(*) FILTER (WHERE state IN ('open','paying') AND expires_at > now())::int AS open,
            count(*) FILTER (WHERE state IN ('open','paying') AND expires_at > now() AND payer = $2)::int AS here
       FROM payment_requests WHERE requester = $1`, [requester, payer]);
  const u = used.rows[0]!;
  if (u.today >= DAILY_PAYMENT_REQUESTS || u.open >= OPEN_PAYMENT_REQUESTS || u.here >= OPEN_PER_CONTACT) throw new Refusal("REQUEST_LIMIT");
  const next = randomUUID();
  await client.query(
    `INSERT INTO payment_requests (id, requester, payer, network_id, asset_id, atoms, note, reference, client_key, ttl_seconds, expires_at, state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(secs => $10::int), 'open')`,
    [next, requester, payer, input.networkId, input.assetId, input.atoms, input.note, referenceOf(next), input.clientKey, input.ttl]);
  await appendCard(client, requester, payer, { kind: "REQUEST", requestId: next, dedupe: `request:${next}` });
  emit.changed(requester, payer);
  return next;
}

export function createPaymentRequests(deps: RequestDeps) {
  const { pool, networkId, payments, directory } = deps;
  const writable = () => {
    if (!deps.flags?.requests) throw new Refusal("REQUESTS_DISABLED");
  };

  /** The one query that decides who sees a request: somebody else's, a missing and a malformed one answer alike. */
  async function load(userId: string, requestId: string, side: "either" | "requester" | "payer" = "either"): Promise<RequestRow> {
    requireUser(userId);
    const id = requireId(requestId);
    const who = side === "either" ? "$2 IN (requester, payer)" : `${side} = $2`;
    const { rows } = await pool.query<RequestRow>(`SELECT *, atoms::text AS atoms FROM payment_requests WHERE id = $1 AND ${who} AND network_id = $3`, [id, userId, networkId]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }
  const view = async (userId: string, row: RequestRow) => (await viewsOf(pool, userId, [row]))[0]!;

  /** `work` with the request as it is under the pair's lock. */
  async function locked<T>(row: Pick<RequestRow, "id" | "requester" | "payer">, work: (client: PoolClient, emit: Emit, row: RequestRow) => Promise<T>): Promise<T> {
    return announcing(pool, async (client, emit) => {
      await lockPair(client, row.requester, row.payer);
      const { rows } = await client.query<RequestRow>("SELECT *, atoms::text AS atoms FROM payment_requests WHERE id = $1 FOR UPDATE", [row.id]);
      return work(client, emit, rows[0]!);
    });
  }

  async function set(client: PoolClient, emit: Emit, row: RequestRow, state: RequestState, ending: Ending | null = row.ending) {
    await client.query("UPDATE payment_requests SET state = $2, ending = $3, updated_at = now() WHERE id = $1", [row.id, state, ending]);
    emit.changed(row.requester, row.payer);
  }

  const liveAttempt = async (db: Pick<Pool, "query">, requestId: string): Promise<AttemptRow | null> =>
    (await db.query<AttemptRow>("SELECT * FROM payment_request_attempts WHERE request_id = $1 AND released_at IS NULL", [requestId])).rows[0] ?? null;

  async function create(userId: string, clientKey: string, input: {
    personId: string; assetId: string; amountAtoms: string; note?: string | null; expiresInSeconds?: number;
  }): Promise<RequestView> {
    writable();
    requireUser(userId);
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
    const payer = requireId(input.personId);
    const asset = ASSETS.find((a) => a.id === input.assetId);
    if (!asset) throw new Refusal("ASSET_UNKNOWN");
    const atoms = atomsOf({ assetId: input.assetId, atoms: input.amountAtoms }, asset);
    if (atoms === 0n) throw new Refusal("ZERO_AMOUNT");
    const note = input.note?.trim() || null;
    if (note !== null && !cleanText(note, 140)) throw new Refusal("REQUEST_INVALID", { field: "note" });
    const ttl = input.expiresInSeconds ?? DEFAULT_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "expiresInSeconds" });

    const id = await announcing(pool, async (client, emit) => {
      // The sender's lock comes first, so that the limits hold under parallel requests.
      await lock(client, `sender:${userId}`);
      await lockPair(client, userId, payer);
      const again = await client.query<RequestRow>("SELECT *, atoms::text AS atoms FROM payment_requests WHERE requester = $1 AND client_key = $2", [userId, clientKey]);
      const old = again.rows[0];
      if (old) {
        if (old.payer !== payer || old.asset_id !== asset.id || old.atoms !== atoms.toString() || old.note !== note || old.ttl_seconds !== ttl) {
          throw new Refusal("IDEMPOTENCY_CONFLICT");
        }
        return old.id;
      }
      return insertRequest(client, emit, { networkId, requester: userId, payer, assetId: asset.id, atoms: atoms.toString(), note, ttl, clientKey });
    });
    return view(userId, await load(userId, id));
  }

  /**
   * Gives up an attempt that can no longer land, and says where that leaves the request. `failed` adds a card: the ledger
   * or the engine showed that the payment the payer approved did not happen.
   */
  async function release(row: RequestRow, attempt: number, failed: boolean, onlyUnbound = false): Promise<void> {
    await locked(row, async (client, emit, now) => {
      const done = await client.query<{ intent_id: string | null }>(
        "UPDATE payment_request_attempts SET released_at = now() WHERE request_id = $1 AND attempt = $2 AND released_at IS NULL AND (NOT $3 OR intent_id IS NULL) RETURNING intent_id",
        [now.id, attempt, onlyUnbound]);
      if (!done.rows[0]) return;
      const intentId = done.rows[0].intent_id;
      if (failed && intentId) {
        await appendCard(client, now.requester, now.payer, { kind: "PAYMENT_FAILED", requestId: now.id, intentId, dedupe: `failed:${intentId}` });
      }
      if (now.state !== "paying") { emit.changed(now.requester, now.payer); return; }
      await set(client, emit, now, now.ending ? ENDED[now.ending] : past(now) ? "expired" : "open");
    });
  }

  /**
   * Brings a request being paid in line with the engine: paid from its confirmed effect, open again (or ended) once the
   * intent is closed unpaid, else unchanged. Sends nothing.
   */
  async function reconcileRow(row: RequestRow): Promise<void> {
    const attempt = await liveAttempt(pool, row.id);
    if (row.state !== "paying" || !attempt) return;
    let intentId = attempt.intent_id;
    if (!intentId) {
      try {
        intentId = await bind(row, attempt);
      } catch (error) {
        if (error instanceof Refusal) return;
        throw error;
      }
    }
    let status = await payments.status(row.payer, intentId);
    const current = (await load(row.payer, row.id));
    if (UNSIGNED.includes(status.state) && (current.ending || past(current))) {
      await payments.cancel(row.payer, intentId).catch((error: unknown) => { if (!(error instanceof Refusal)) throw error; });
      status = await payments.status(row.payer, intentId);
    }
    if (status.state === "CONFIRMED") {
      const effect = await payments.confirmed(row.payer, intentId);
      if (effect) await record(pool, effect);
    } else if (status.closed) {
      await release(row, attempt.attempt, status.state === "FAILED" || (status.state === "EXPIRED" && status.reason !== "QUOTE_EXPIRED"));
    }
  }

  /** Makes the attempt's intent, or finds it again after a crash: the key is the attempt's own. */
  async function bind(row: RequestRow, attempt: AttemptRow): Promise<string> {
    let intentId: string;
    try {
      intentId = await payments.create(row.payer, `${REQUEST_KEY_PREFIX}${row.id}.${attempt.attempt}`, attempt.fixed, attempt.choices);
    } catch (error) {
      // A refusal made no intent that could be approved: `assertMayApprove` passes only a bound one.
      if (error instanceof Refusal) await release(row, attempt.attempt, false, true);
      throw error;
    }
    await pool.query("UPDATE payment_request_attempts SET intent_id = $3 WHERE request_id = $1 AND attempt = $2 AND intent_id IS NULL",
      [row.id, attempt.attempt, intentId]);
    return intentId;
  }

  /**
   * Binds one payment intent to the request and returns its ID; approving and sending it are the engine's. Calling again,
   * from this device or another, returns the same intent. Other choices are refused until it is abandoned.
   */
  async function pay(userId: string, requestId: string, choices: Readonly<Record<string, unknown>>): Promise<{ intentId: string; request: RequestView }> {
    writable();
    // A payment that has since failed for good is let go first, so that this is a new one.
    await reconcileRow(await load(userId, requestId, "payer"));
    const found = await load(userId, requestId, "payer");
    const recipient = found.state === "open" ? await directory.receiving(found.requester) : null;
    const chosen = JSON.stringify(choices);
    const attempt = await locked(found, async (client, emit, row): Promise<AttemptRow | RequestState> => {
      if (row.state === "paying") {
        const same = await client.query<AttemptRow>(
          "SELECT * FROM payment_request_attempts WHERE request_id = $1 AND released_at IS NULL AND choices = $2::jsonb", [row.id, chosen]);
        if (!same.rows[0] || row.ending) throw new Refusal("REQUEST_PAYING");
        return same.rows[0];
      }
      if (row.state !== "open") return row.state;
      // Written down here and reported after the commit.
      if (past(row)) { await set(client, emit, row, "expired"); return "expired"; }
      if (!(await areContacts(client, row.requester, row.payer))) { await set(client, emit, row, "cancelled", "CONTACT_ENDED"); return "cancelled"; }
      if (!recipient) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      const fixed: FixedTerms = { networkId, recipient, assetId: row.asset_id, amountAtoms: row.atoms, reference: row.reference };
      const { rows } = await client.query<AttemptRow>(
        `INSERT INTO payment_request_attempts (request_id, attempt, fixed, choices)
         SELECT $1, coalesce(max(attempt), 0) + 1, $2::jsonb, $3::jsonb FROM payment_request_attempts WHERE request_id = $1 RETURNING *`,
        [row.id, JSON.stringify(fixed), chosen]);
      await set(client, emit, row, "paying");
      return rows[0]!;
    });
    if (typeof attempt === "string") throw new Refusal("REQUEST_NOT_OPEN", { state: attempt });
    const intentId = attempt.intent_id ?? await bind(found, attempt);
    return { intentId, request: await view(userId, await load(userId, requestId)) };
  }

  /**
   * Called before the engine asks for an approval of any intent and again before it sends one. Refuses an intent that
   * carries a request's reference but is not the one bound to it, and a bound one whose request may no longer be paid.
   */
  async function assertMayApprove(userId: string, intentId: string, reference: string | null): Promise<void> {
    requireUser(userId);
    const bound = await pool.query<RequestRow & { released_at: Date | null }>(
      `SELECT r.*, a.released_at FROM payment_request_attempts a JOIN payment_requests r ON r.id = a.request_id WHERE a.intent_id = $1`, [intentId]);
    const row = bound.rows[0];
    if (!row) {
      if (reference && (await pool.query("SELECT 1 FROM payment_requests WHERE reference = $1", [reference])).rowCount) throw new Refusal("REQUEST_NOT_PAYABLE");
      return;
    }
    if (!deps.flags?.requests || row.payer !== userId || row.released_at || row.state !== "paying" || row.ending
      || row.expires_at.getTime() - Date.now() < SIGN_MARGIN_SECONDS * 1000 || !(await areContacts(pool, row.requester, row.payer))) {
      throw new Refusal("REQUEST_NOT_PAYABLE");
    }
  }

  /** The requester takes it back, or the payer says no. Refused once an approval was handed out: money may still move. */
  async function end(userId: string, requestId: string, side: "requester" | "payer", ending: Ending): Promise<RequestView> {
    await reconcileRow(await load(userId, requestId, side));
    const found = await load(userId, requestId, side);
    const attempt = found.state === "paying" ? await liveAttempt(pool, found.id) : null;
    if (attempt?.intent_id && !UNSIGNED.includes((await payments.status(found.payer, attempt.intent_id)).state)) throw new Refusal("REQUEST_PAYING");
    await locked(found, async (client, emit, row) => {
      if (row.state === ENDED[ending] && row.ending === ending) return;
      if (row.state === "open") return set(client, emit, row, past(row) ? "expired" : ENDED[ending], past(row) ? null : ending);
      if (row.state !== "paying") throw new Refusal("REQUEST_NOT_OPEN", { state: row.state });
      if (!row.ending) await set(client, emit, row, "paying", ending);
    });
    await reconcileRow(await load(userId, requestId));
    const after = await load(userId, requestId);
    if (after.state === "paying") throw new Refusal("REQUEST_PAYING");
    return view(userId, after);
  }

  return {
    create,
    pay,
    assertMayApprove,
    cancel: (userId: string, requestId: string) => end(userId, requestId, "requester", "REQUESTER_CANCELLED"),
    decline: (userId: string, requestId: string) => end(userId, requestId, "payer", "PAYER_DECLINED"),

    /** The payer gives up the payment in progress. It stays `paying` while an approval of it could still land. */
    async abandon(userId: string, requestId: string): Promise<RequestView> {
      const found = await load(userId, requestId, "payer");
      const attempt = found.state === "paying" ? await liveAttempt(pool, found.id) : null;
      if (attempt?.intent_id) {
        await payments.cancel(userId, attempt.intent_id).catch((error: unknown) => { if (!(error instanceof Refusal)) throw error; });
      }
      await reconcileRow(found);
      return view(userId, await load(userId, requestId));
    },

    async get(userId: string, requestId: string): Promise<RequestView> {
      return view(userId, await load(userId, requestId));
    },

    /** Newest first. `before` is the ID of the last one seen. */
    async list(userId: string, options: { before?: string; limit?: number } = {}): Promise<{ requests: RequestView[] }> {
      requireUser(userId);
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
      const before = options.before === undefined ? null : (await load(userId, options.before)).id;
      const { rows } = await pool.query<RequestRow>(
        `SELECT *, atoms::text AS atoms FROM payment_requests WHERE $1 IN (requester, payer) AND network_id = $2
            AND ($3::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM payment_requests WHERE id = $3))
          ORDER BY payment_requests.created_at DESC, id DESC LIMIT $4`, [userId, networkId, before, limit]);
      return { requests: await viewsOf(pool, userId, rows) };
    },

    /** For the member's own screen after a payment, and for the worker. */
    async refresh(userId: string, requestId: string): Promise<RequestView> {
      await reconcileRow(await load(userId, requestId));
      return view(userId, await load(userId, requestId));
    },

    /** For a worker, on a timer and after a restart: expires what is over and follows what is being paid. */
    async sweep(): Promise<{ id: string; error: string }[]> {
      const { rows } = await pool.query<RequestRow>(
        `SELECT *, atoms::text AS atoms FROM payment_requests WHERE network_id = $1
            AND (state = 'paying' OR (state = 'open' AND expires_at <= now())) ORDER BY updated_at LIMIT 500`, [networkId]);
      const failed: { id: string; error: string }[] = [];
      for (const row of rows) {
        try {
          if (row.state === "paying") await reconcileRow(row);
          else await locked(row, async (client, emit, now) => { if (now.state === "open") await set(client, emit, now, "expired"); });
        } catch (error) {
          failed.push({ id: row.id, error: error instanceof Refusal ? error.code : "UNAVAILABLE" });
        }
        // To the back of the queue, so that one waiting long does not keep others from being looked at.
        await pool.query("UPDATE payment_requests SET updated_at = now() WHERE id = $1", [row.id]);
      }
      return failed;
    },
  };
}
export type PaymentRequests = ReturnType<typeof createPaymentRequests>;
