/**
 * Bills: what one person paid and who is asked for their part of it. A member's part of a public bill is an ordinary
 * payment request, paid, checked and recorded as any other; nothing here moves or pools money. A part for somebody outside
 * Sync is paid through its link (`links.ts`). A private bill's parts are sealed between the two they concern: the server
 * cannot read them, so such a part is paid only when the person owed says their own device found the money.
 */
import { createHash, randomUUID } from "node:crypto";
import { announcing, areContacts, lock, lockPair, notFound, pairOf, requireId, requireUser, type Emit } from "@sync-stellar/conversation";
import { atomsOf, Refusal } from "@sync-stellar/domain";
import { ASSETS } from "@sync-stellar/registry";
import type { BillDto, BillPartDto, BillPartState, BillsCan, NewBillBody } from "@sync-stellar/schemas";
import type { Pool, PoolClient } from "pg";
import {
  cleanText, DEFAULT_TTL_SECONDS, insertRequest, OPEN_PER_CONTACT, type PaymentRequests,
} from "./requests.ts";

export const DAILY_BILLS = 20;
/** A payer who is paying privately keeps the request this long: longer than their spend can stay good for. */
export const CLAIM_SECONDS = 900;
export const REMIND_EVERY_HOURS = 24;
export const REMINDERS_MOST = 3;

export interface SplitRow {
  id: string; creator: string; group_id: string | null; chat_id: string | null; after_seq: string; network_id: string; private: boolean;
  asset_id: string | null; total: string | null; own_atoms: string | null; title: string | null; client_key: string; fingerprint: string; created_at: Date;
}
export const SPLIT = "SELECT *, total::text AS total, own_atoms::text AS own_atoms FROM bill_splits";
export interface PartRow {
  id: string; split_id: string; position: number; debtor: string | null; label: string | null; atoms: string | null; request_id: string | null;
  sealed: string | null; state: "open" | "paying" | "sent" | "paid" | "declined" | "cancelled" | "paid_outside" | "attention";
  expires_at: Date | null; claim: string | null; claim_until: Date | null; reminded_at: Date | null; reminders: number;
}
export const PART = "SELECT *, atoms::text AS atoms FROM bill_parts";

export interface SplitDeps {
  readonly pool: Pool;
  readonly networkId: string;
  readonly requests: PaymentRequests;
  /** `requests`: off stops new bills and new payments. `privateAsks`: private bills, only where private payments are on. */
  /** `guest` and `pay` only say what is offered: the pay link and the payment engine refuse on their own. */
  readonly flags?: { readonly requests?: boolean; readonly privateAsks?: boolean; readonly guest?: boolean; readonly pay?: boolean };
}

const past = (at: Date | null) => at !== null && at.getTime() <= Date.now();

/** A private part being paid, by a hold that still stands. */
const held = (p: PartRow) => p.state === "paying" && !past(p.claim_until);

export function createSplits(deps: SplitDeps) {
  const { pool, networkId, requests } = deps;

  const partsOf = async (splitIds: readonly string[]) =>
    (await pool.query<PartRow>(`${PART} WHERE split_id = ANY($1::uuid[]) ORDER BY position`, [splitIds])).rows;

  /** What each viewer is given of each bill. Rows the viewer may not see at all were left out by the query. */
  async function viewsOf(viewer: string, rows: readonly SplitRow[]): Promise<BillDto[]> {
    if (rows.length === 0) return [];
    const parts = await partsOf(rows.map((r) => r.id));
    const partIds = parts.map((p) => p.id);
    const asked = new Map((await pool.query<{ id: string; state: string; expires_at: Date }>(
      "SELECT id, state, expires_at FROM payment_requests WHERE id = ANY($1::uuid[])", [parts.map((p) => p.request_id).filter(Boolean)])).rows.map((r) => [r.id, r]));
    const sending = new Set((await pool.query<{ part_id: string }>(
      "SELECT part_id FROM bill_attempts WHERE part_id = ANY($1::uuid[]) AND released_at IS NULL AND sent_at IS NOT NULL", [partIds])).rows.map((r) => r.part_id));
    const links = new Map((await pool.query<{ part_id: string; expires_at: Date }>(
      "SELECT part_id, expires_at FROM bill_links WHERE part_id = ANY($1::uuid[]) AND revoked_at IS NULL", [partIds])).rows.map((r) => [r.part_id, r.expires_at]));
    // What the ledger showed: a member's payment from its receipt, a guest's from the link's record.
    const paid = new Map((await pool.query<{ part_id: string; tx_hash: string | null; paid_at: Date }>(
      `SELECT part_id, tx_hash, paid_at FROM (
         SELECT part_id, tx_hash, paid_at, settles FROM bill_payments WHERE part_id = ANY($1::uuid[])
         UNION ALL
         SELECT p.id, t.tx_hash, t.landed_by, true FROM bill_parts p JOIN transfer_receipts t ON t.request_id = p.request_id
          WHERE p.id = ANY($1::uuid[])) found ORDER BY settles, paid_at`, [partIds])).rows.map((r) => [r.part_id, r]));

    function stateOf(p: PartRow): BillPartState {
      const request = p.request_id ? asked.get(p.request_id) : undefined;
      if (request) {
        // What the ledger showed comes before anything a person marked.
        if (request.state === "attention" || request.state === "paid") return request.state;
        if (p.state === "paid_outside") return "paid_outside";
        if (request.state === "open") return past(request.expires_at) ? "expired" : "waiting";
        return request.state as BillPartState;
      }
      if (p.sealed !== null) {
        if (p.state === "open" || (p.state === "paying" && past(p.claim_until))) return past(p.expires_at) ? "expired" : "waiting";
        return p.state;
      }
      if (p.state === "open") return sending.has(p.id) ? "paying" : "waiting";
      return p.state as BillPartState;
    }

    return rows.map((r) => {
      const owed = r.creator === viewer;
      const own = parts.filter((p) => p.split_id === r.id);
      const owes = own.some((p) => p.debtor === viewer);
      // A private bill shows each person their own part and nothing of the others'.
      const seen = own.filter((p) => owed || !r.private || p.debtor === viewer);
      return {
        id: r.id, creatorId: r.creator, direction: owed ? "OWED_TO_ME" as const : owes ? "I_OWE" as const : "SEEN" as const, private: r.private,
        groupId: r.group_id, chatId: r.chat_id, afterSeq: r.after_seq, createdAt: r.created_at.toISOString(),
        assetId: r.asset_id, totalAtoms: r.total, ownAtoms: r.own_atoms, title: r.title,
        parts: seen.map((p): BillPartDto => {
          const mine = p.debtor === viewer;
          let state = stateOf(p);
          // To the others it says only who has paid.
          if (!owed && !mine && state !== "paid" && state !== "paid_outside") {
            state = state === "declined" || state === "cancelled" || state === "expired" ? "cancelled" : "waiting";
          }
          return {
            id: p.id, personId: p.debtor, label: p.label, amountAtoms: p.atoms, state, mine,
            requestId: owed || mine ? p.request_id : null, sealed: owed || mine ? p.sealed : null,
            expiresAt: (p.request_id ? asked.get(p.request_id)?.expires_at : p.expires_at)?.toISOString() ?? null,
            remindedAt: owed || mine ? p.reminded_at?.toISOString() ?? null : null,
            txHash: owed || mine ? paid.get(p.id)?.tx_hash ?? null : null,
            paidAt: owed || mine ? paid.get(p.id)?.paid_at.toISOString() ?? null : null,
            linkExpiresAt: owed ? links.get(p.id)?.toISOString() ?? null : null,
          };
        }),
      };
    });
  }

  /**
   * Who may see a bill: the person owed, those asked, and, for a public bill in a group, those in the group now.
   * `$1` is the viewer and `$2` the network.
   */
  const VISIBLE = `network_id = $2 AND (creator = $1
    OR EXISTS (SELECT 1 FROM bill_parts p WHERE p.split_id = bill_splits.id AND p.debtor = $1)
    OR (NOT private AND group_id IS NOT NULL AND EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = bill_splits.group_id AND m.user_id = $1 AND m.status = 'ACTIVE')))`;

  async function get(userId: string, billId: string): Promise<BillDto> {
    requireUser(userId);
    const { rows } = await pool.query<SplitRow>(`${SPLIT} WHERE ${VISIBLE} AND id = $3`, [userId, networkId, requireId(billId)]);
    if (!rows[0]) throw notFound();
    return (await viewsOf(userId, rows))[0]!;
  }

  /** Newest first. `before` is the ID of the last one seen. `place` narrows it to one chat's cards. */
  async function list(userId: string, options: { before?: string; limit?: number; groupId?: string; chatId?: string } = {}): Promise<{ bills: BillDto[]; can: BillsCan }> {
    requireUser(userId);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
    const before = options.before === undefined ? null : (await get(userId, options.before)).id;
    if (options.chatId !== undefined && !(await pool.query("SELECT 1 FROM direct_chats WHERE id = $1 AND $2 IN (a, b)", [requireId(options.chatId), userId])).rowCount) throw notFound();
    // Without a chat named, only what is the viewer's own to deal with.
    const { rows } = await pool.query<SplitRow>(
      `${SPLIT} WHERE ${VISIBLE}
         AND ($3::uuid IS NULL OR group_id = $3) AND ($4::uuid IS NULL OR chat_id = $4)
         AND ($3::uuid IS NOT NULL OR $4::uuid IS NOT NULL OR creator = $1 OR EXISTS (SELECT 1 FROM bill_parts p WHERE p.split_id = bill_splits.id AND p.debtor = $1))
         AND ($5::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM bill_splits WHERE id = $5))
       ORDER BY bill_splits.created_at DESC, id DESC LIMIT $6`,
      [userId, networkId, options.groupId === undefined ? null : requireId(options.groupId), options.chatId ?? null, before, limit]);
    const on = Boolean(deps.flags?.requests);
    const can = { split: on, link: on && !!deps.flags?.guest, ask: on && !!deps.flags?.privateAsks, pay: on && !!deps.flags?.pay };
    return { bills: await viewsOf(userId, rows), can };
  }

  async function create(userId: string, clientKey: string, input: NewBillBody): Promise<BillDto> {
    if (!deps.flags?.requests || (input.private && !deps.flags.privateAsks)) throw new Refusal("REQUESTS_DISABLED");
    requireUser(userId);
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
    const invalid = (field: string) => new Refusal("REQUEST_INVALID", { field });
    const ttl = input.expiresInSeconds ?? DEFAULT_TTL_SECONDS;
    const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");

    const members = input.parts.flatMap((p) => ("personId" in p ? [requireId(p.personId)] : []));
    if (new Set(members).size !== members.length || members.includes(userId)) throw invalid("parts");
    if (input.context.kind === "direct" && members.some((m) => m !== (input.context as { personId: string }).personId)) throw invalid("parts");

    let total = 0n;
    let title: string | null = null;
    if (!input.private) {
      const asset = ASSETS.find((a) => a.id === input.assetId);
      if (!asset) throw new Refusal("ASSET_UNKNOWN");
      title = input.title.trim();
      if (!cleanText(title, 140)) throw invalid("title");
      total = atomsOf({ assetId: asset.id, atoms: input.totalAtoms }, asset);
      const own = atomsOf({ assetId: asset.id, atoms: input.ownAtoms }, asset);
      let sum = own;
      for (const part of input.parts) {
        const atoms = atomsOf({ assetId: asset.id, atoms: part.amountAtoms }, asset);
        if (atoms === 0n) throw new Refusal("ZERO_AMOUNT");
        if ("label" in part && !cleanText(part.label.trim(), 40)) throw invalid("parts");
        sum += atoms;
      }
      // Exactly: nothing is left over and nothing is asked twice.
      if (sum !== total) throw invalid("totalAtoms");
    }

    const id = await announcing(pool, async (client, emit) => {
      await lock(client, `sender:${userId}`);
      const again = (await client.query<SplitRow>(`${SPLIT} WHERE creator = $1 AND client_key = $2`, [userId, clientKey])).rows[0];
      if (again) {
        if (again.fingerprint !== fingerprint) throw new Refusal("IDEMPOTENCY_CONFLICT");
        return again.id;
      }
      // Always in the same order, so that two bills never wait on each other's pairs.
      for (const other of [...members].sort((a, b) => pairOf(userId, a).join().localeCompare(pairOf(userId, b).join()))) await lockPair(client, userId, other);
      const place = await placeOf(client, userId, input.context, members);
      // A euro group is asked for no dollars. A private ask names no coin here, so only the screen holds that one.
      if (!input.private && place.groupId && ASSETS.find((a) => a.id === input.assetId)?.symbol === "USDC" && (await client.query(
        `SELECT 1 FROM groups g LEFT JOIN asset_groups a ON a.group_id = g.id WHERE g.id = $1 AND COALESCE(a.mode, g.intended_holds) = 'EURC_ONLY'`, [place.groupId])).rowCount) throw new Refusal("REQUEST_INVALID", { field: "EuroGroup" });
      const today = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM bill_splits WHERE creator = $1 AND created_at > now() - interval '1 day'", [userId]);
      if (today.rows[0]!.n >= DAILY_BILLS) throw new Refusal("REQUEST_LIMIT");
      const splitId = randomUUID();
      await client.query(
        `INSERT INTO bill_splits (id, creator, group_id, chat_id, after_seq, network_id, private, asset_id, total, own_atoms, title, client_key, fingerprint)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [splitId, userId, place.groupId, place.chatId, place.afterSeq, networkId, input.private,
          input.private ? null : input.assetId, input.private ? null : total.toString(), input.private ? null : input.ownAtoms, title, clientKey, fingerprint]);
      if (input.private) {
        for (const [position, part] of input.parts.entries()) {
          if (!(await areContacts(client, userId, part.personId))) throw new Refusal("CANNOT_REQUEST");
          const open = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM bill_parts p JOIN bill_splits s ON s.id = p.split_id
              WHERE s.creator = $1 AND p.debtor = $2 AND p.sealed IS NOT NULL AND p.state IN ('open','paying','sent') AND p.expires_at > now()`,
            [userId, part.personId]);
          if (open.rows[0]!.n >= OPEN_PER_CONTACT) throw new Refusal("REQUEST_LIMIT");
          await client.query(
            `INSERT INTO bill_parts (id, split_id, position, debtor, sealed, expires_at)
             VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6::int))`,
            [part.id, splitId, position, part.personId, part.sealed, ttl]).catch((error: unknown) => {
            if ((error as { constraint?: string }).constraint === "bill_parts_pkey") throw new Refusal("IDEMPOTENCY_CONFLICT");
            throw error;
          });
        }
      } else {
        for (const [position, part] of input.parts.entries()) {
          const partId = randomUUID();
          const debtor = "personId" in part ? part.personId : null;
          const requestId = debtor
            ? await insertRequest(client, emit, {
              networkId, requester: userId, payer: debtor, assetId: input.assetId, atoms: part.amountAtoms, note: title, ttl, clientKey: `bill.${partId}`,
            })
            : null;
          await client.query(
            "INSERT INTO bill_parts (id, split_id, position, debtor, label, atoms, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7)",
            [partId, splitId, position, debtor, "label" in part ? part.label.trim() : null, part.amountAtoms, requestId]);
        }
      }
      emit.changed(userId, ...place.watchers);
      return splitId;
    });
    return get(userId, id);
  }

  async function placeOf(client: PoolClient, userId: string, context: NewBillBody["context"], members: readonly string[]) {
    if (context.kind === "direct") {
      const other = requireId(context.personId);
      const chat = (await client.query<{ id: string; after: string }>(
        "SELECT id, (next_seq - 1)::text AS after FROM direct_chats WHERE a = $1 AND b = $2", pairOf(userId, other))).rows[0];
      if (!chat || !(await areContacts(client, userId, other))) throw new Refusal("CANNOT_REQUEST");
      return { groupId: null, chatId: chat.id, afterSeq: chat.after, watchers: [other] };
    }
    const groupId = requireId(context.groupId);
    const active = (await client.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE group_id = $1 AND status = 'ACTIVE'", [groupId])).rows.map((r) => r.user_id);
    if (!active.includes(userId)) throw new Refusal("GROUP_NOT_FOUND");
    if (members.some((m) => !active.includes(m))) throw new Refusal("CANNOT_REQUEST");
    const after = (await client.query<{ after: string }>("SELECT coalesce(max(seq), 0)::text AS after FROM chat_events WHERE group_id = $1", [groupId])).rows[0]!.after;
    return { groupId, chatId: null, afterSeq: after, watchers: active.filter((u) => u !== userId) };
  }

  /** The part and its bill, only for the side named: anybody else's and a missing one answer alike. */
  async function load(userId: string, partId: string, side: "creator" | "debtor"): Promise<{ part: PartRow; split: SplitRow }> {
    requireUser(userId);
    const part = (await pool.query<PartRow>(`${PART} WHERE id = $1`, [requireId(partId)])).rows[0];
    const split = part && (await pool.query<SplitRow>(`${SPLIT} WHERE id = $1 AND network_id = $2`, [part.split_id, networkId])).rows[0];
    if (!part || !split || (side === "creator" ? split.creator : part.debtor) !== userId) throw notFound();
    return { part, split };
  }

  /** `work` on the part as it is while its row is held. Both sides are told when it changed. */
  async function locked(split: SplitRow, part: PartRow, work: (client: PoolClient, part: PartRow, emit: Emit) => Promise<void>): Promise<void> {
    await announcing(pool, async (client, emit) => {
      if (part.debtor) await lockPair(client, split.creator, part.debtor);
      const now = (await client.query<PartRow>(`${PART} WHERE id = $1 FOR UPDATE`, [part.id])).rows[0]!;
      await work(client, now, emit);
      emit.changed(split.creator, ...(part.debtor ? [part.debtor] : []));
    });
  }
  const set = (client: PoolClient, part: PartRow, state: PartRow["state"]) =>
    client.query("UPDATE bill_parts SET state = $2, updated_at = now() WHERE id = $1", [part.id, state]);

  /**
   * The person owed ends a part, as paid elsewhere or taken back. Refused while a payment of it could still land: money
   * on its way is never written off, and nothing is paid twice.
   */
  async function close(userId: string, partId: string, as: "paid_outside" | "cancelled"): Promise<BillDto> {
    const { part, split } = await load(userId, partId, "creator");
    if (part.request_id) {
      const request = await requests.refresh(userId, part.request_id);
      if (request.state === "paid" || request.state === "attention") throw new Refusal("REQUEST_NOT_OPEN", { state: request.state });
      // The request's own rules refuse once an approval was handed out.
      if (request.state === "open" || request.state === "paying") await requests.cancel(userId, part.request_id);
      if (as === "cancelled") return get(userId, split.id);
    }
    await locked(split, part, async (client, now) => {
      if (now.state === as) return;
      // Over already, or money came for it.
      if (now.state === "paid" || now.state === "paid_outside" || now.state === "attention") throw new Refusal("REQUEST_NOT_OPEN", { state: now.state });
      if (now.sealed !== null && (held(now) || (as === "cancelled" && now.state === "sent"))) throw new Refusal("REQUEST_PAYING");
      if ((await client.query("SELECT 1 FROM bill_attempts WHERE part_id = $1 AND released_at IS NULL", [now.id])).rowCount) throw new Refusal("REQUEST_PAYING");
      await client.query("UPDATE bill_links SET revoked_at = now() WHERE part_id = $1 AND revoked_at IS NULL", [now.id]);
      await set(client, now, as);
    });
    return get(userId, split.id);
  }

  return {
    create,
    get,
    list,
    viewsOf,
    paidOutside: (userId: string, partId: string) => close(userId, partId, "paid_outside"),
    cancel: (userId: string, partId: string) => close(userId, partId, "cancelled"),

    async decline(userId: string, partId: string): Promise<BillDto> {
      const { part, split } = await load(userId, partId, "debtor");
      if (part.request_id) await requests.decline(userId, part.request_id);
      else {
        await locked(split, part, async (client, now) => {
          if (now.state === "declined") return;
          if (held(now)) throw new Refusal("REQUEST_PAYING");
          if (now.state !== "open" && now.state !== "paying") throw new Refusal("REQUEST_NOT_OPEN", { state: now.state });
          await set(client, now, "declined");
        });
      }
      return get(userId, split.id);
    },

    /** At most once a day and three times in all, the first a day after asking. */
    async remind(userId: string, partId: string): Promise<BillDto> {
      if (!deps.flags?.requests) throw new Refusal("REQUESTS_DISABLED");
      const { part, split } = await load(userId, partId, "creator");
      if (!part.debtor) throw new Refusal("REQUEST_INVALID", { field: "part" });
      await locked(split, part, async (client, now) => {
        if (!(await areContacts(client, userId, now.debtor!))) throw new Refusal("CANNOT_REQUEST");
        const open = now.request_id
          ? (await client.query("SELECT 1 FROM payment_requests WHERE id = $1 AND state = 'open' AND expires_at > now()", [now.request_id])).rowCount
          : now.state === "open" && !past(now.expires_at);
        if (!open || now.state === "paid_outside") throw new Refusal("REQUEST_NOT_OPEN", { state: now.state });
        const done = await client.query(
          `UPDATE bill_parts p SET reminded_at = now(), reminders = reminders + 1, updated_at = now() FROM bill_splits s
            WHERE p.id = $1 AND s.id = p.split_id AND p.reminders < $2 AND coalesce(p.reminded_at, s.created_at) <= now() - make_interval(hours => $3::int)`,
          [now.id, REMINDERS_MOST, REMIND_EVERY_HOURS]);
        if (!done.rowCount) throw new Refusal("REQUEST_LIMIT", { field: "remind" });
        // The notice that it arrived is shown anew.
        if (now.request_id) {
          await client.query("UPDATE payment_notices SET read_at = NULL, created_at = now() WHERE user_id = $1 AND request_id = $2 AND kind = 'RECEIVED'",
            [now.debtor, now.request_id]);
        }
      });
      return get(userId, split.id);
    },

    // ---- Private parts ----

    /** The payer holds the request while their device pays it. The same claim again keeps it. */
    async claim(userId: string, partId: string, claim: string): Promise<BillDto> {
      const { part, split } = await load(userId, partId, "debtor");
      if (part.sealed === null) throw notFound();
      if (!deps.flags?.requests || !deps.flags.privateAsks) throw new Refusal("REQUESTS_DISABLED");
      await locked(split, part, async (client, now) => {
        if (!(await areContacts(client, split.creator, userId))) throw new Refusal("REQUEST_NOT_PAYABLE");
        const free = now.state === "open" || (now.state === "paying" && (now.claim === claim || past(now.claim_until)));
        if (!free) throw new Refusal(now.state === "paying" ? "REQUEST_PAYING" : "REQUEST_NOT_OPEN", { state: now.state });
        if (now.expires_at!.getTime() - Date.now() < 120_000) throw new Refusal("REQUEST_NOT_PAYABLE");
        await client.query("UPDATE bill_parts SET state = 'paying', claim = $2, claim_until = now() + make_interval(secs => $3::int), updated_at = now() WHERE id = $1",
          [now.id, claim, CLAIM_SECONDS]);
      });
      return get(userId, split.id);
    },

    /** The payer's word that it was sent. It is shown as their word and pays nothing. */
    async sent(userId: string, partId: string, claim: string): Promise<BillDto> {
      const { part, split } = await load(userId, partId, "debtor");
      if (part.sealed === null) throw notFound();
      await locked(split, part, async (client, now) => {
        if (now.state === "paid" || (now.state === "sent" && now.claim === claim)) return;
        if (now.state !== "paying" || now.claim !== claim) throw new Refusal("REQUEST_NOT_OPEN", { state: now.state });
        await set(client, now, "sent");
      });
      return get(userId, split.id);
    },

    /** The person owed found the money on their own device. Only they can say so. `twice` is shown to both. */
    async received(userId: string, partId: string, twice = false): Promise<BillDto> {
      const { part, split } = await load(userId, partId, "creator");
      if (part.sealed === null) throw notFound();
      await locked(split, part, async (client, now) => {
        if (now.state === "attention" || (now.state === "paid" && !twice)) return;
        if (twice) return void await set(client, now, "attention");
        // Already written off as paid elsewhere, and now the money is here too: it was paid twice.
        await set(client, now, now.state === "paid_outside" ? "attention" : "paid");
      });
      return get(userId, split.id);
    },
  };
}
export type Splits = ReturnType<typeof createSplits>;
