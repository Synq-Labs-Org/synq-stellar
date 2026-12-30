/**
 * Recurring buys as members see them: propose exact terms, approve them with a passkey, follow and stop. Nothing here
 * sends a transaction or holds a key. Approval by every member creates a DCA schedule, which the worker runs.
 *
 * A member's approval is a WebAuthn assertion over a digest of the terms hash, verified here and kept with it. It is not
 * a signature on chain: what the chain enforces stays the mandate, its limits and the ticket's minimum.
 */
import { randomUUID } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { periodIndex, type DcaSchedule } from "@sync-stellar/dca/schedule";
import { committed, createSchedule, endSchedule, readSchedule, readSlots } from "@sync-stellar/dca/store";
import { retried } from "../reads.ts";
import { createChallengeStore, listCredentials, verifyAssertion, type RelyingParty } from "@sync-stellar/identity";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import {
  recurringChallenge, recurringTermsHash, type ApproveRecurringRequest, type ProposeRecurringRequest, type RecurringBuy, type RecurringList,
  type RecurringTerms,
} from "@sync-stellar/schemas";
import type { RecurringPort } from "../ports.ts";
import type { RecurringChain, RecurringView } from "../recurring-venue.ts";

export const MIN_PERIOD_SECS = 600;
const MAX_PERIOD_SECS = 366 * 86_400;
const MAX_WINDOW_SECS = 900;
/** The venue contract's own limit against the oracle. */
const VENUE_MAX_SLIPPAGE_BPS = 100;
const MAX_OPEN = 5;
/** A worker that has not written for this long is taken to be gone. */
const WORKER_STALE_SECS = 90;
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const windowOf = (periodSecs: number): number => Math.min(periodSecs, MAX_WINDOW_SECS);

export interface RecurringDeps {
  readonly pool: Pool;
  readonly chain: RecurringChain;
  readonly agent: string;
  readonly networkId: string;
  readonly relyingParty: RelyingParty;
  /** Unix seconds. */
  readonly now?: () => number;
}

const latestEnd = (view: RecurringView): number => {
  const p = view.mandate!.params;
  return Number(p.agentExpiresAt < p.expiresAt ? p.agentExpiresAt : p.expiresAt);
};

/** Why the mandate cannot carry any recurring buy now, or null. */
function mandateRefusal(view: RecurringView, agent: string, now: number): string | null {
  const m = view.mandate;
  if (!view.venue) return "NO_VENUE";
  if (!m) return "NO_MANDATE";
  if (m.paused) return "MANDATE_PAUSED";
  if (m.agentRevoked) return "AGENT_REVOKED";
  if (m.params.agent !== agent) return "OTHER_AGENT";
  if (now >= latestEnd(view)) return "MANDATE_EXPIRED";
  if (!m.params.pools.some((r) => r.pool === view.venue!.address && r.wasmHash === view.venue!.wasmHash)) return "VENUE_NOT_IN_MANDATE";
  if (m.params.asset !== view.venue.route.base) return "ASSET_MISMATCH";
  return null;
}

const maxSlippage = (view: RecurringView): number => Math.min(VENUE_MAX_SLIPPAGE_BPS, view.mandate!.params.oracleMaxDevBps);

/** Why these exact terms do not fit the mandate and the kernel's limits, or null. `reserved` is what other running buys may still spend. */
export function termsRefusal(terms: RecurringTerms, view: RecurringView, agent: string, reserved: bigint, now: number): string | null {
  const broken = mandateRefusal(view, agent, now);
  if (broken) return broken;
  const m = view.mandate!, p = m.params, venue = view.venue!;
  if (terms.vault !== view.vault || terms.mandateHash !== m.hash || terms.epoch !== m.epoch) return "MANDATE_CHANGED";
  if (terms.venue !== venue.address || terms.venueWasmHash !== venue.wasmHash || terms.token !== venue.route.receipt) return "VENUE_CHANGED";
  const amount = BigInt(terms.amountPerPurchaseAtoms), budget = BigInt(terms.budgetAtoms);
  if (amount <= 0n || budget < amount || budget > amount * BigInt(terms.purchases)) return "BUDGET_RANGE";
  if (amount > p.maxAction) return "OVER_MAX_ACTION";
  if (budget + reserved > p.agentBudget) return "OVER_AGENT_BUDGET";
  if (terms.periodSecs < MIN_PERIOD_SECS || terms.periodSecs > MAX_PERIOD_SECS) return "PERIOD_OUT_OF_RANGE";
  const perWindow = BigInt(Math.min(terms.purchases, Math.ceil(Number(p.periodSecs) / terms.periodSecs)));
  if (amount * perWindow > p.maxPeriodSpend) return "OVER_PERIOD_LIMIT";
  if (terms.maxSlippageBps > maxSlippage(view)) return "SLIP_TOO_WIDE";
  if (terms.endsAt < now + (terms.purchases - 1) * terms.periodSecs + windowOf(terms.periodSecs)) return "END_TOO_SOON";
  if (terms.endsAt > latestEnd(view)) return "END_AFTER_MANDATE";
  return null;
}

interface Row {
  id: string; group_id: string; proposed_by: string; terms: RecurringTerms; terms_hash: string;
  status: "PROPOSED" | "ACTIVE" | "STOPPED" | "CANCELLED"; reason: string | null; created_at: Date;
}

const refused = (field: string): Refusal => new Refusal("SCHEDULE_REFUSED", { field });
const closed = (field: string): Refusal => new Refusal("SCHEDULE_CLOSED", { field });

export function recurringPort(deps: RecurringDeps): RecurringPort {
  const { pool, chain, agent } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const challenges = createChallengeStore(pool);

  async function members(db: Queryable, groupId: string): Promise<string[]> {
    const { rows } = await db.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE group_id = $1 AND status = 'ACTIVE' ORDER BY user_id", [groupId]);
    return rows.map((r) => r.user_id);
  }

  async function member(userId: string, groupId: string): Promise<string[]> {
    const found = UUID.test(groupId) ? await members(pool, groupId) : [];
    if (!found.includes(userId)) throw new Refusal("GROUP_NOT_FOUND");
    return found;
  }

  /** Not found for a buy of a group the actor does not belong to. */
  async function owned(userId: string, id: string): Promise<Row> {
    const { rows } = UUID.test(id) ? await pool.query<Row>(
      `SELECT b.* FROM recurring_buys b JOIN memberships m ON m.group_id = b.group_id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE b.id = $1`,
      [id, userId]) : { rows: [] };
    if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
    return rows[0];
  }

  const workerLive = async (venue: string): Promise<boolean> => ((await pool.query(
    "SELECT 1 FROM recurring_workers WHERE venue = $1 AND agent = $2 AND seen_at > now() - make_interval(secs => $3)",
    [venue, agent, WORKER_STALE_SECS])).rowCount ?? 0) > 0;

  /** The chain's view, only when a worker can run what is proposed there. */
  async function usable(groupId: string): Promise<RecurringView> {
    const view = await chain.read(groupId);
    if (!view.venue || !(await workerLive(view.venue.address))) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "recurring_buys" });
    return view;
  }

  /** Budgets of the group's other running buys under the same mandate. */
  async function reserved(db: Queryable, groupId: string, mandateHash: string, except: string): Promise<bigint> {
    const { rows } = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM((b.terms->>'budgetAtoms')::numeric), 0)::text AS total FROM recurring_buys b JOIN dca_schedules s ON s.id = b.id::text
        WHERE b.group_id = $1 AND b.id <> $2 AND b.terms->>'mandateHash' = $3 AND b.status = 'ACTIVE' AND s.status = 'ACTIVE'`,
      [groupId, except, mandateHash]);
    return BigInt(rows[0]!.total);
  }

  async function show(row: Row, current: readonly string[]): Promise<RecurringBuy> {
    const approvals = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM recurring_approvals WHERE buy_id = $1 AND terms_hash = $2 ORDER BY user_id", [row.id, row.terms_hash]);
    const found = (await pool.query("SELECT 1 FROM dca_schedules WHERE id = $1", [row.id])).rowCount ? await readSchedule(pool, row.id) : null;
    const slots = found ? await readSlots(pool, row.id) : [];
    const changed = current.join() !== row.terms.members.join();
    let status: RecurringBuy["status"] = row.status;
    let reason = row.reason;
    if (row.status === "ACTIVE" && found && found.status !== "ACTIVE") [status, reason] = [found.status, found.reason];
    if (status === "ACTIVE" && changed) [status, reason] = ["CANCELLED", "MEMBERS_CHANGED"];
    if (status === "PROPOSED" && changed) [status, reason] = ["CANCELLED", "MEMBERS_CHANGED"];
    if (status === "PROPOSED" && now() >= row.terms.endsAt) status = "EXPIRED";
    let nextOpensAt: number | null = null;
    if (status === "ACTIVE" && found) {
      const s = found.schedule;
      let slot = Math.max(0, periodIndex(s, now()));
      while (slots.some((r) => r.slot === slot)) slot++;
      // A window already over is missed, not next.
      if (now() >= s.startAt + slot * s.periodSecs + s.windowSecs) slot++;
      nextOpensAt = slot < s.slots ? s.startAt + slot * s.periodSecs : null;
    }
    return {
      id: row.id, groupId: row.group_id, termsHash: row.terms_hash, terms: row.terms, status, reason, proposedBy: row.proposed_by,
      createdAt: row.created_at.toISOString(), approvedBy: approvals.rows.map((a) => a.user_id),
      spentAtoms: String(found ? await committed(pool, row.id) : 0n), nextOpensAt,
      history: slots.map((r) => ({ slot: r.slot, state: r.state, receivedAtoms: r.received?.toString() ?? null, reason: r.reason, txHash: r.txHash })),
    };
  }

  const reload = async (id: string, current: readonly string[]) =>
    show((await pool.query<Row>("SELECT * FROM recurring_buys WHERE id = $1", [id])).rows[0]!, current);

  async function offer(groupId: string): Promise<Pick<RecurringList, "offer" | "refused">> {
    // A failed read takes away the offer only: the buys and their stop button must still be served.
    const view = await retried(() => chain.read(groupId)).catch((error: unknown) => {
      if (error instanceof Refusal && (error.code === "NOT_DEPLOYED" || error.code === "READ_UNAVAILABLE")) return error.code;
      throw error;
    });
    if (typeof view === "string") return { offer: null, refused: view };
    const why = mandateRefusal(view, agent, now()) ?? (await workerLive(view.venue!.address) ? null : "NO_WORKER");
    if (why) return { offer: null, refused: why };
    const p = view.mandate!.params, venue = view.venue!;
    return {
      refused: null,
      offer: {
        venue: venue.address, tokenSymbol: venue.symbol, tokenDecimals: venue.decimals, liquidity: venue.route.label,
        maxAmountAtoms: String(p.maxAction), maxBudgetAtoms: String(p.agentBudget), maxSlippageBps: maxSlippage(view),
        minPeriodSecs: MIN_PERIOD_SECS, latestEndsAt: latestEnd(view),
      },
    };
  }

  return {
    async list(userId, groupId) {
      const current = await member(userId, groupId);
      const { rows } = await pool.query<Row>("SELECT * FROM recurring_buys WHERE group_id = $1 ORDER BY created_at DESC LIMIT 20", [groupId]);
      const buys: RecurringBuy[] = [];
      for (const row of rows) buys.push(await show(row, current));
      return { buys, ...(await offer(groupId)) };
    },

    async propose(userId, groupId, input: ProposeRecurringRequest) {
      const current = await member(userId, groupId);
      const view = await usable(groupId);
      const broken = mandateRefusal(view, agent, now());
      if (broken) throw refused(broken);
      if (input.venue !== view.venue!.address) throw refused("VENUE_CHANGED");
      const open = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM recurring_buys b LEFT JOIN dca_schedules s ON s.id = b.id::text
          WHERE b.group_id = $1 AND (b.status = 'PROPOSED' AND (b.terms->>'endsAt')::bigint > $2 OR b.status = 'ACTIVE' AND s.status = 'ACTIVE')`,
        [groupId, now()]);
      if (open.rows[0]!.n >= MAX_OPEN) throw refused("TOO_MANY");
      const venue = view.venue!;
      const terms: RecurringTerms = {
        version: 1, id: randomUUID(), groupId, networkId: deps.networkId, vault: view.vault, mandateHash: view.mandate!.hash,
        epoch: view.mandate!.epoch, venue: venue.address, venueWasmHash: venue.wasmHash, token: venue.route.receipt, tokenSymbol: venue.symbol,
        tokenDecimals: venue.decimals, liquidity: venue.route.label, amountPerPurchaseAtoms: input.amountPerPurchaseAtoms, periodSecs: input.periodSecs,
        purchases: input.purchases, budgetAtoms: input.budgetAtoms, maxSlippageBps: input.maxSlippageBps, endsAt: input.endsAt, members: current,
      };
      const why = termsRefusal(terms, view, agent, await reserved(pool, groupId, terms.mandateHash, terms.id), now());
      if (why) throw refused(why);
      await pool.query("INSERT INTO recurring_buys (id, group_id, proposed_by, terms, terms_hash) VALUES ($1,$2,$3,$4,$5)",
        [terms.id, groupId, userId, JSON.stringify(terms), await recurringTermsHash(terms)]);
      return reload(terms.id, current);
    },

    async approve(userId, id, input: ApproveRecurringRequest) {
      const row = await owned(userId, id);
      if (input.termsHash !== row.terms_hash || (await recurringTermsHash(row.terms)) !== row.terms_hash) throw new Refusal("TERMS_MISMATCH");
      const current = await members(pool, row.group_id);
      if (row.status === "STOPPED" || row.status === "CANCELLED") throw closed(row.reason ?? "STOPPED_BY_MEMBER");
      if (current.join() !== row.terms.members.join()) throw closed("MEMBERS_CHANGED");
      if (row.status === "ACTIVE") return reload(id, current);
      if (now() >= row.terms.endsAt) throw closed("EXPIRED");
      const view = await usable(row.group_id);
      const why = termsRefusal(row.terms, view, agent, await reserved(pool, row.group_id, row.terms.mandateHash, id), now());
      if (why) throw refused(why);

      const credential = (await listCredentials(pool, userId)).find((c) => c.credentialId === input.credentialId);
      if (!credential?.active) throw new Refusal("SIGNATURE_INVALID");
      const { credentialId, clientDataJSON, authenticatorData, signature } = input;
      const assertion = { credentialId, clientDataJSON, authenticatorData, signature };
      const verified = await verifyAssertion(assertion, await recurringChallenge(userId, row.terms_hash), credential.publicKey, deps.relyingParty);
      if (!(await challenges.recordCounter(credential.credentialId, verified.counter))) throw new Refusal("SIGNATURE_INVALID");

      await withTransaction(pool, async (db) => {
        const locked = (await db.query<Row>("SELECT * FROM recurring_buys WHERE id = $1 FOR UPDATE", [id])).rows[0]!;
        // Another approval, or a stop, may have got here first.
        if (locked.status === "ACTIVE") return;
        if (locked.status !== "PROPOSED") throw closed(locked.reason ?? "STOPPED_BY_MEMBER");
        await db.query(
          `INSERT INTO recurring_approvals (buy_id, user_id, terms_hash, credential_id, assertion) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (buy_id, user_id) DO NOTHING`, [id, userId, row.terms_hash, credential.credentialId, JSON.stringify(assertion)]);
        const { rows } = await db.query<{ user_id: string }>(
          "SELECT user_id FROM recurring_approvals WHERE buy_id = $1 AND terms_hash = $2", [id, row.terms_hash]);
        const approved = new Set(rows.map((r) => r.user_id));
        if (!(await members(db, row.group_id)).every((m) => approved.has(m))) return;
        const t = locked.terms, startAt = now(), windowSecs = windowOf(t.periodSecs);
        // Approvals that came late leave fewer windows before the end date. Those are not added elsewhere.
        const slots = Math.min(t.purchases, Math.floor((t.endsAt - startAt - windowSecs) / t.periodSecs) + 1);
        if (slots < 1) throw closed("EXPIRED");
        const schedule: DcaSchedule = {
          id, groupId: t.groupId, networkId: t.networkId, vault: t.vault, venue: t.venue, mandateHash: t.mandateHash, epoch: t.epoch,
          startAt, periodSecs: t.periodSecs, windowSecs, slots, amountPerSlot: BigInt(t.amountPerPurchaseAtoms), budget: BigInt(t.budgetAtoms),
          maxSlippageBps: t.maxSlippageBps, maxImpactBps: t.maxSlippageBps,
        };
        await createSchedule(db as unknown as Pool, schedule);
        await db.query("UPDATE recurring_buys SET status = 'ACTIVE' WHERE id = $1", [id]);
      });
      return reload(id, current);
    },

    async stop(userId, id) {
      const row = await owned(userId, id);
      await withTransaction(pool, async (db) => {
        const stopped = await db.query(
          "UPDATE recurring_buys SET status = 'STOPPED', reason = 'STOPPED_BY_MEMBER', stopped_by = $2 WHERE id = $1 AND status IN ('PROPOSED','ACTIVE')",
          [id, userId]);
        // Locks the schedule row, so a slot being claimed now sees the stop.
        if (stopped.rowCount) await endSchedule(db, id, "CANCELLED", "STOPPED_BY_MEMBER");
      });
      return reload(id, await members(pool, row.group_id));
    },

    async capabilities() {
      const live = (await pool.query("SELECT 1 FROM recurring_workers WHERE agent = $1 AND seen_at > now() - make_interval(secs => $2) LIMIT 1",
        [agent, WORKER_STALE_SECS])).rowCount;
      return [{ capability: "recurring_buys", status: live ? "ENABLED" as const : "NOT_RUN" as const }];
    },
  };
}
