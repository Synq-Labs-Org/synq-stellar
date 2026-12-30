/**
 * Closing one's own account: asked with a fresh proof, waited for seven days with a way back, then done once by the
 * worker after everything is checked again. Anything unknown closes nothing.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { announcing, requireUser } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { allowedProofs, passkeysThatMayClose, sealedEmails, spendStepUp, stepTarget, type EmailKeys } from "@sync-stellar/identity";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { CLOSE_AFTER_DAYS, type AskCloseRequest, type AskCloseResponse, type CloseCheck, type CloseLeftover, type ClosingStatus } from "@sync-stellar/schemas";
import { accepted, checkClosing, type GoalMoney } from "./check.ts";
import { closeAccount } from "./close.ts";
import { queueCloseNotice } from "./notices.ts";

export interface ClosingPort {
  status(userId: string): Promise<ClosingStatus>;
  check(userId: string): Promise<CloseCheck>;
  ask(holder: { readonly userId: string; readonly hash: string }, request: AskCloseRequest): Promise<AskCloseResponse>;
  keep(userId: string): Promise<ClosingStatus>;
  /** One pass of the worker: reminds, and closes what is due. Returns what went wrong, without any detail of anybody. */
  tick(): Promise<string[]>;
}

export interface ClosingOptions {
  readonly pool: Pool;
  readonly client: ChainClient | null;
  /** Only to find waiting mail that keeps an address inside sealed text. */
  readonly keys: EmailKeys | null;
  /** Off: nothing can be asked and nothing closes. Keeping an account always works. */
  readonly enabled: boolean;
  /** Money in goals. */
  readonly goals?: GoalMoney;
}

/** When the ledger could not be read, how long until it is tried again. */
const RETRY_MINUTES = 5;
const DAY = "interval '1 day'";

interface Waiting { user_id: string; close_at: Date; asked_at: Date; erase_messages: boolean }

export function createClosing(options: ClosingOptions): ClosingPort {
  const { pool, client, keys, enabled, goals } = options;
  const off = () => new Refusal("CAPABILITY_UNAVAILABLE", { capability: "account.closing" });

  async function status(userId: string): Promise<ClosingStatus> {
    requireUser(userId);
    const { rows } = await pool.query<Waiting & { state: string }>(
      "SELECT state, asked_at, close_at, erase_messages, user_id FROM account_closures WHERE user_id = $1 ORDER BY asked_at DESC, (state = 'WAITING') DESC LIMIT 1", [userId]);
    const last = rows[0];
    const confirmWith = await allowedProofs(pool, userId, "CLOSE_ACCOUNT");
    return {
      enabled,
      closure: last?.state === "WAITING" ? { askedAt: last.asked_at.toISOString(), closesAt: last.close_at.toISOString(), eraseMessages: last.erase_messages } : null,
      refused: last?.state === "REFUSED",
      confirmWith,
      passkeyTooNew: confirmWith.includes("PASSKEY") && !(await passkeysThatMayClose(pool, userId)).length,
    };
  }

  /** The member's row, held until the transaction ends, so that nothing new is made for them meanwhile. */
  async function hold(db: PoolClient, userId: string): Promise<boolean> {
    return Boolean((await db.query("SELECT 1 FROM users WHERE id = $1 AND closed_at IS NULL FOR UPDATE", [userId])).rowCount);
  }

  const end = (db: PoolClient, id: string, state: "REFUSED" | "CLOSED") =>
    db.query("UPDATE account_closures SET state = $2, ended_at = clock_timestamp() WHERE id = $1", [id, state]);

  async function advance(id: string): Promise<void> {
    await announcing(pool, async (db, emit) => {
      // Held by another worker, cancelled or done already: nothing to do.
      const { rows } = await db.query<Waiting & { due: boolean; soon: boolean; told: boolean; waited: boolean; leftovers: CloseLeftover[]; reminded: boolean }>(
        `SELECT user_id, close_at, asked_at, erase_messages, leftovers, close_at <= now() AS due, close_at - ${DAY} <= now() AS soon,
                reminded_at IS NOT NULL AS reminded, reminded_at <= now() - ${DAY} AS waited
           FROM account_closures WHERE id = $1 AND state = 'WAITING' FOR UPDATE SKIP LOCKED`, [id]);
      const closure = rows[0];
      if (!closure || !(await hold(db, closure.user_id))) return;
      if (!closure.reminded) {
        if (!closure.soon) return;
        await queueCloseNotice(db, "CLOSE_TOMORROW", await sealedEmails(db, closure.user_id));
        await db.query(`UPDATE account_closures SET reminded_at = now(), next_at = greatest(close_at, now() + ${DAY}) WHERE id = $1`, [id]);
        return;
      }
      if (!closure.due || !closure.waited) {
        await db.query(`UPDATE account_closures SET next_at = greatest(close_at, reminded_at + ${DAY}) WHERE id = $1`, [id]);
        return;
      }
      const found = await checkClosing(db, client, closure.user_id, goals);
      if (found.open.length || !accepted(found.leftovers, closure.leftovers)) {
        await end(db, id, "REFUSED");
        await queueCloseNotice(db, "CLOSE_REFUSED", await sealedEmails(db, closure.user_id));
        return;
      }
      await closeAccount(db, emit, closure.user_id, { eraseMessages: closure.erase_messages, keys });
      await end(db, id, "CLOSED");
    });
  }

  return {
    status,

    async check(userId) {
      if (!enabled) throw off();
      requireUser(userId);
      return withTransaction(pool, (db) => checkClosing(db, client, userId, goals));
    },

    async ask(holder, request) {
      if (!enabled) throw off();
      requireUser(holder.userId);
      const check = await withTransaction(pool, async (db) => {
        if (!(await hold(db, holder.userId))) throw new Refusal("UNAUTHENTICATED");
        // Asked from two places at once: the second finds it asked.
        if ((await db.query("SELECT 1 FROM account_closures WHERE user_id = $1 AND state = 'WAITING'", [holder.userId])).rowCount) return null;
        // The approval first, so that nothing is read for somebody who has none. It is given back if something is open.
        await db.query("SAVEPOINT approval");
        await spendStepUp(db, holder.userId, holder.hash, "CLOSE_ACCOUNT", stepTarget("CLOSE_ACCOUNT", request.eraseMessages ? "ERASE" : "KEEP"));
        const found = await checkClosing(db, client, holder.userId, goals);
        if (found.open.length || !accepted(found.leftovers, request.leftovers)) {
          await db.query("ROLLBACK TO SAVEPOINT approval");
          return found;
        }
        await db.query(
          `INSERT INTO account_closures (id, user_id, state, close_at, next_at, erase_messages, leftovers)
           VALUES ($1, $2, 'WAITING', now() + make_interval(days => $3), now() + make_interval(days => $3 - 1), $4, $5::jsonb)`,
          [randomUUID(), holder.userId, CLOSE_AFTER_DAYS, request.eraseMessages, JSON.stringify(found.leftovers)]);
        await queueCloseNotice(db, "CLOSE_ASKED", await sealedEmails(db, holder.userId));
        return null;
      });
      return { status: await status(holder.userId), check };
    },

    async keep(userId) {
      requireUser(userId);
      await withTransaction(pool, async (db) => {
        const { rowCount } = await db.query(
          "UPDATE account_closures SET state = 'CANCELLED', ended_at = clock_timestamp() WHERE user_id = $1 AND state = 'WAITING'", [userId]);
        if (rowCount) await queueCloseNotice(db, "CLOSE_CANCELLED", await sealedEmails(db, userId));
      });
      return status(userId);
    },

    async tick() {
      if (!enabled) return [];
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM account_closures WHERE state = 'WAITING' AND next_at <= now() ORDER BY next_at LIMIT 20");
      const problems: string[] = [];
      for (const { id } of rows) {
        try {
          await advance(id);
        } catch (error) {
          problems.push(error instanceof Refusal ? error.code : "INTERNAL");
          await pool.query("UPDATE account_closures SET next_at = now() + make_interval(mins => $2) WHERE id = $1 AND state = 'WAITING'", [id, RETRY_MINUTES]);
        }
      }
      return problems;
    },
  };
}
