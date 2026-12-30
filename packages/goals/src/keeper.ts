/**
 * Pays full goals, sends money back from missed and cancelled ones, keeps the contract's records alive and copies the
 * ledger into the database. Its key pays fees and has no authority over any money: `pay` and `send_back` need nobody's
 * signature and can only send where the contract already says. Nobody depends on it (docs/EXITS.md).
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { createPipeline, readContract, type ChainClient, type EnvelopeSigner, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { createExecutionStore, withAdvisoryLock, type Pool } from "@sync-stellar/ledger";
import type { GoalRow, Goals } from "./service.ts";

export interface GoalKeeperDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly signer: EnvelopeSigner;
  readonly goals: Goals;
  readonly maxFeeStroops: bigint;
  /** Wait before a refused or failed send is tried again. */
  readonly retryAfterSeconds?: number;
  readonly keepAliveSeconds?: number;
  readonly poll?: { attempts: number; intervalMs: number };
  readonly log?: (line: string) => void;
  /** A test's own simulation and sending. */
  readonly probe?: (fn: string, args: xdr.ScVal[]) => Promise<unknown>;
  readonly pipeline?: Pick<ReturnType<typeof createPipeline>, "run" | "reconcileById">;
}

const UNRESOLVED = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
const UNSENT = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];
const SENDS_PER_TICK = 16;
const WEEK = 7 * 86_400;

export function createGoalKeeper(deps: GoalKeeperDeps) {
  const { pool, client, signer, goals } = deps;
  const { contract } = goals;
  const store = createExecutionStore(pool);
  const log = deps.log ?? (() => {});
  const retryAfter = deps.retryAfterSeconds ?? 60;
  const keepAlive = deps.keepAliveSeconds ?? WEEK;
  const pipeline = deps.pipeline ?? createPipeline({ client, store, envelopeSigner: signer, ...(deps.poll ? { poll: deps.poll } : {}) });
  const probe = deps.probe ?? ((fn: string, args: xdr.ScVal[]) => readContract(client, contract, fn, args));

  /** Looks up by hash every send of this worker that has no answer. It never sends again. */
  async function reconcile(): Promise<void> {
    const { rows } = await pool.query<{ id: string; state: string; version: number }>(
      "SELECT id, state, version FROM executions WHERE action_key LIKE 'goal:%' AND state = ANY($1)", [[...UNRESOLVED, ...UNSENT]]);
    for (const row of rows) {
      // The lock shows nobody is working on an unsigned one. Nothing was sent.
      if (UNSENT.includes(row.state)) await store.transition(row.id, row.version, "REJECTED", { denialCode: "ABANDONED_UNSENT" });
      else await pipeline.reconcileById(row.id).catch(() => null);
    }
  }

  /** A goal prepared and never seen on the ledger is dropped once its signature can no longer make it. */
  async function drop(goal: GoalRow): Promise<void> {
    const { rows } = await pool.query<{ state: string | null; expired: boolean }>(
      `SELECT e.state, (o.approval->>'expiresAt')::timestamptz < now() - interval '2 minutes' AS expired
         FROM operations o LEFT JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id WHERE o.id = $1`, [goal.operation_id]);
    const sent = rows[0];
    if (sent && !(sent.state === "REJECTED" || sent.state === "FAILED" || (!sent.state && sent.expired))) return;
    await pool.query("UPDATE goals SET state = 'DROPPED', updated_at = now() WHERE id = $1 AND state = 'PREPARED'", [goal.id]);
  }

  /** One call, unless an earlier one like it still has no answer, or only just failed, or it would fail now. */
  async function send(goal: GoalRow, action: "pay" | "send_back" | "keep_alive", member?: string): Promise<ExecutionRecord | null> {
    const prefix = `goal:${goal.id}:${action}:${member ? `${member}:` : ""}`;
    const { rows: before } = await pool.query<{ state: string; denial_code: string | null; age: number }>(
      "SELECT state, denial_code, extract(epoch FROM now() - updated_at)::float8 AS age FROM executions WHERE action_key LIKE $1", [`${prefix}%`]);
    if (before.some((a) => UNRESOLVED.includes(a.state))) return null;
    // Each failure doubles the wait, up to a day, so that one stuck goal does not eat the fees.
    const failed = before.filter((a) => (a.state === "REJECTED" || a.state === "FAILED") && a.denial_code !== "ABANDONED_UNSENT");
    if (failed.length && Math.min(...failed.map((a) => a.age)) < Math.min(retryAfter * 2 ** (failed.length - 1), 86_400)) return null;
    const args = [xdr.ScVal.scvBytes(Buffer.from(goal.id, "hex")), ...(member ? [Address.fromString(member).toScVal()] : [])];
    try {
      // The ledger is asked first: what another caller has already done, or a payee that cannot receive, stops here.
      await probe(action, args);
    } catch (error) {
      log(`goal ${goal.id} ${action} would fail now: ${(error as { detail?: { error?: string } }).detail?.error ?? (error as Error).message}`);
      return null;
    }
    const record = await pipeline.run({
      actionKey: `${prefix}${before.length}`, kind: `GOAL_${action.toUpperCase()}`,
      // Keeping records alive moves nothing and is not the group's news.
      ...(action === "keep_alive" ? {} : { groupId: goal.group_id }),
      source: signer.publicKey, call: { contract, fn: action, args }, auth: [], maxFeeStroops: deps.maxFeeStroops,
    });
    log(`goal ${goal.id} ${action} ${member ?? ""} ${record.state} ${record.txHash ?? record.denialCode ?? ""}`);
    return record;
  }

  async function keep(goal: GoalRow): Promise<ExecutionRecord | null> {
    const { rows } = await pool.query(
      `SELECT 1 FROM executions WHERE action_key LIKE $1 AND state IN ('CONFIRMED','RECONCILED') AND updated_at > now() - make_interval(secs => $2)
       UNION ALL SELECT 1 WHERE $3::timestamptz > now() - make_interval(secs => $2)`,
      [`goal:${goal.id}:keep_alive:%`, keepAlive, goal.created_at]);
    return rows.length ? null : send(goal, "keep_alive");
  }

  return {
    async tick(): Promise<ExecutionRecord[]> {
      return withAdvisoryLock(pool, `sync-stellar:goals:${contract}`, async () => {
        await reconcile();
        await goals.verifyCode();
        const now = await goals.now();
        const sent: ExecutionRecord[] = [];
        // Finished: paid, or nothing left in a goal nobody can put money into any more.
        const { rows } = await pool.query<GoalRow>(
          `SELECT * FROM goals WHERE contract = $1 AND (state = 'PREPARED'
              OR (state = 'OPEN' AND (raised > 0 OR (terms->>'deadline')::bigint > $2))
              OR (state = 'CANCELLED' AND raised > 0)) ORDER BY updated_at`,
          [contract, now - 600]);
        for (const row of rows) {
          if (sent.length >= SENDS_PER_TICK) break;
          try {
            const goal = await goals.sync(row);
            if (goal.state === "PREPARED") {
              await drop(goal);
              continue;
            }
            const push = (r: ExecutionRecord | null) => { if (r) sent.push(r); };
            if (goal.state === "OPEN" && goal.raised === goal.terms.target) push(await send(goal, "pay"));
            else if (goal.state === "CANCELLED" || (goal.state === "OPEN" && now > Number(goal.terms.deadline))) {
              for (const member of Object.keys(goal.givers)) push(await send(goal, "send_back", member));
            }
            if (goal.state !== "PAID") push(await keep(goal));
            if (sent.length) await goals.sync(goal);
          } catch (error) {
            // One goal that cannot be read holds nothing back from the others.
            log(`goal ${row.id} could not be worked on: ${(error as Error).message}`);
            await pool.query("UPDATE goals SET updated_at = now() WHERE id = $1", [row.id]);
          }
        }
        return sent;
      });
    },
  };
}
