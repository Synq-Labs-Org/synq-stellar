/**
 * Finds open redemption requests and moves them along: pays when the cash is there, unwinds with the member's stored
 * signature when it is not, cancels expired ones. Its key pays fees and has no authority over any funds.
 *
 * Every send goes through chain-stellar's pipeline (stored before sending, looked up by hash). One keeper at a time
 * works on a vault (database lock), and the vault itself deletes a request when it pays it.
 */
import { createHash } from "node:crypto";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  createPipeline, pollEvents, type ActionRequest, type ChainClient, type Checkpoint, type EnvelopeSigner, type ExecutionRecord, type Invocation,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createExecutionStore, verifiedContracts, withAdvisoryLock, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { addressVal, nextRequestId, readRequest, readVault, u64, type VaultView } from "./chain.ts";
import { unwindInvocation } from "./consent.ts";
import { plan, type Action, type PlanInput, type RequestStatus } from "./plan.ts";

export interface KeeperDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly signer: EnvelopeSigner;
  readonly pins: WasmPins;
  readonly maxFeeStroops: bigint;
  /** Wait before a rejected or failed action is tried again. */
  readonly retryAfterSeconds?: number;
  readonly poll?: { attempts: number; intervalMs: number };
  readonly checkpoint?: (point: Checkpoint, action: Action["kind"]) => void;
  readonly log?: (line: string) => void;
}

/** A transaction with no answer for longer than this is shouted about, and again after as long. */
const UNRESOLVED_ALARM_SECONDS = 600;
/** Signatures that failed this often are given up; the member signs again. */
const MAX_UNWIND_ATTEMPTS = 3;
const ACTIONS_PER_TICK = 16;
/** About a day of ledgers: where event reading starts for a vault seen for the first time. */
const EVENT_LOOKBACK = 17_280;

const prefixOf = (vault: string, id: bigint, name: string) => `redeem:${vault}:${id}:${name}:`;
const actionName = (kind: Action["kind"], authEntry?: string) =>
  kind === "unwind" ? `unwind-${createHash("sha256").update(authEntry!).digest("hex").slice(0, 16)}` : kind;

interface Attempt { action_key: string; state: ExecutionRecord["state"]; denial_code: string | null; id: string; version: number; recent: boolean }

export function createKeeper(deps: KeeperDeps) {
  const { pool, client, signer } = deps;
  const store = createExecutionStore(pool);
  const log = deps.log ?? (() => {});
  const retryAfter = deps.retryAfterSeconds ?? 60;
  const alarmed = new Map<string, number>();

  /** Says it loudly. Ending it is an operator's work (docs/EXITS.md); nothing here settles or sends. */
  async function alarm(vault: string) {
    const { rows } = await pool.query<{ id: string; state: string; minutes: number }>(
      `SELECT id, state, floor(extract(epoch FROM now() - updated_at) / 60)::int AS minutes FROM executions
        WHERE action_key LIKE $1 AND state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN') AND updated_at < now() - make_interval(secs => $2)`,
      [`redeem:${vault}:%`, UNRESOLVED_ALARM_SECONDS]);
    for (const row of rows) {
      if (Date.now() - (alarmed.get(row.id) ?? 0) < UNRESOLVED_ALARM_SECONDS * 1000) continue;
      alarmed.set(row.id, Date.now());
      log(`ALARM withdrawal transaction has had no answer for ${row.minutes} minutes execution=${row.id} state=${row.state} see docs/EXITS.md`);
    }
  }

  function pipelineFor(vault: string, kind: Action["kind"]) {
    return createPipeline({
      client, store, envelopeSigner: signer,
      ...(deps.poll ? { poll: deps.poll } : {}),
      ...(deps.checkpoint ? { checkpoint: (point: Checkpoint) => deps.checkpoint!(point, kind) } : {}),
      verifyEffect: async (record) => {
        const [, , id, name] = record.actionKey.split(":");
        const found = await readRequest(client, vault, BigInt(id!));
        return name === "pay" || name === "cancel"
          ? { ok: found === null, effect: { requestClosed: found === null } }
          : { ok: true, effect: { earmarkedAtoms: String(found?.earmarked ?? 0n) } };
      },
    });
  }

  const attempts = async (vault: string): Promise<Attempt[]> => (await pool.query<Attempt>(
    `SELECT id, action_key, state, denial_code, version,
            updated_at > now() - make_interval(secs => $2) AS recent
       FROM executions WHERE action_key LIKE $1 ORDER BY updated_at`, [`redeem:${vault}:%`, retryAfter])).rows;

  /** Settles what an earlier run left. Returns false while an unexpired transaction is still unresolved. */
  async function recover(vault: string): Promise<boolean> {
    for (const a of await attempts(vault)) {
      if (["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"].includes(a.state)) {
        // Nothing was signed, and the vault lock shows nobody is working on it.
        await store.transition(a.id, a.version, "REJECTED", { denialCode: "ABANDONED_UNSENT" });
      } else if (["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"].includes(a.state)) {
        const found = await pipelineFor(vault, "pay").reconcileById(a.id);
        const open = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"].includes(found.state);
        const latest = await (await client.rpc()).getLatestLedger();
        if (open && Number(latest.closeTime) <= found.validUntil!) return false;
      }
    }
    return true;
  }

  async function consentsOf(vault: string, history: readonly Attempt[]) {
    const { rows } = await pool.query<{ request_id: string; pool: string; auth_entry: string }>(
      "SELECT request_id, pool, auth_entry FROM redemption_consents WHERE vault = $1 ORDER BY id", [vault]);
    const usable = rows.filter((c) => {
      const mine = history.filter((a) => a.action_key.startsWith(prefixOf(vault, BigInt(c.request_id), actionName("unwind", c.auth_entry))));
      return !mine.some((a) => a.state === "CONFIRMED" || a.state === "RECONCILED")
        && mine.filter((a) => a.denial_code !== "ABANDONED_UNSENT").length < MAX_UNWIND_ATTEMPTS;
    });
    const pools = new Map<bigint, string[]>();
    for (const c of usable) pools.set(BigInt(c.request_id), [...(pools.get(BigInt(c.request_id)) ?? []), c.pool]);
    return { pools, entry: (id: bigint, at: string) => usable.find((c) => BigInt(c.request_id) === id && c.pool === at)!.auth_entry };
  }

  function holds(history: readonly Attempt[]): PlanInput["held"] {
    const held = new Map<string, "TRANSACTION_UNRESOLVED" | "LAST_ATTEMPT_FAILED">();
    for (const a of history) {
      const [, , id, name] = a.action_key.split(":");
      const key = `${id}:${name!.split("-")[0]}`;
      // Past its time bound and still unknown (the RPC no longer covers it): only an operator may decide.
      if (["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"].includes(a.state)) held.set(key, "TRANSACTION_UNRESOLVED");
      else if ((a.state === "REJECTED" || a.state === "FAILED") && a.recent && a.denial_code !== "ABANDONED_UNSENT") held.set(key, "LAST_ATTEMPT_FAILED");
    }
    return held;
  }

  async function send(groupId: string, vault: string, action: Action, authEntry: string | undefined, history: readonly Attempt[]): Promise<ExecutionRecord> {
    const { request } = action;
    const prefix = prefixOf(vault, request.id, actionName(action.kind, authEntry));
    const call: Invocation = action.kind === "pay" ? { contract: vault, fn: "execute_redeem", args: [u64(request.id)] }
      : action.kind === "cancel" ? { contract: vault, fn: "cancel_redeem", args: [addressVal(request.member), u64(request.id)] }
      : action.kind === "release" ? { contract: vault, fn: "release_excess", args: [u64(request.id)] }
      : unwindInvocation(vault, request.member, request.id, action.pool);
    const input: ActionRequest = {
      actionKey: `${prefix}${history.filter((a) => a.action_key.startsWith(prefix)).length}`, kind: "REDEMPTION", groupId,
      source: signer.publicKey, call, maxFeeStroops: deps.maxFeeStroops,
      // Paying, releasing and cancelling an expired request need nobody's authorization.
      auth: action.kind === "unwind" ? [{ address: request.member, invocation: call }] : [],
      ...(action.kind === "unwind" ? { presignedAuth: [authEntry!] } : {}),
    };
    const record = await pipelineFor(vault, action.kind).run(input);
    log(`request ${request.id} ${action.kind} ${record.state} ${record.txHash ?? record.denialCode ?? ""}`);
    return record;
  }

  async function save(groupId: string, vault: string, statuses: readonly RequestStatus[]) {
    for (const s of statuses) {
      const r = s.request;
      await pool.query(
        `INSERT INTO redemption_requests (vault, request_id, group_id, member, shares, min_out, deadline, earmarked, state, reason, estimated_atoms, shortfall_atoms, unwind_pool)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'OPEN',$9,$10,$11,$12)
         ON CONFLICT (vault, request_id) DO UPDATE SET earmarked = excluded.earmarked, reason = excluded.reason, estimated_atoms = excluded.estimated_atoms,
           shortfall_atoms = excluded.shortfall_atoms, unwind_pool = excluded.unwind_pool, updated_at = now() WHERE redemption_requests.state = 'OPEN'`,
        [vault, r.id.toString(), groupId, r.member, r.shares.toString(), r.minOut.toString(), r.deadline.toString(), r.earmarked.toString(),
          s.reason, s.estimate?.toString() ?? null, s.shortfall.toString(), s.pool]);
    }
  }

  async function close(vault: string, id: bigint, state: "PAID" | "CANCELLED" | "CLOSED", payout: bigint | null, tx: string | null, member: string | null = null) {
    await pool.query(
      `UPDATE redemption_requests SET state = $3, payout_atoms = $4, closing_tx = $5, reason = NULL, shortfall_atoms = NULL, unwind_pool = NULL, member = COALESCE(member, $6), updated_at = now()
        WHERE vault = $1 AND request_id = $2 AND state IN ('OPEN','CLOSED')`, [vault, id.toString(), state, payout?.toString() ?? null, tx, member]);
  }

  /** How requests ended: the vault's events, whoever sent the transaction. */
  async function readEvents(vault: string) {
    const name = `redemption:${vault}`;
    const server = await client.rpc();
    for (let page = 0; page < 5; page++) {
      const saved = (await pool.query<{ cursor: string; ledger: string }>("SELECT cursor, ledger FROM cursors WHERE name = $1", [name])).rows[0];
      const health = await server.getHealth();
      const latest = (await server.getLatestLedger()).sequence;
      const from = saved && Number(saved.ledger) >= health.oldestLedger
        ? { cursor: { cursor: saved.cursor, ledger: Number(saved.ledger) } }
        : { startLedger: Math.max(health.oldestLedger, latest - EVENT_LOOKBACK) };
      const found = await pollEvents(client, { contracts: [vault], ...from });
      for (const event of found.events) {
        if (event.kind !== "redeemed" && event.kind !== "redeem_cancelled") continue;
        const data = scValToNative(xdr.ScVal.fromXdr(event.body.value, "base64")) as { id: bigint; payout?: bigint };
        await close(vault, data.id, event.kind === "redeemed" ? "PAID" : "CANCELLED", data.payout ?? null, event.txHash,
          String(scValToNative(xdr.ScVal.fromXdr(event.body.topics[1]!, "base64"))));
      }
      if (!found.next) return;
      await pool.query(
        `INSERT INTO cursors (name, cursor, ledger) VALUES ($1,$2,$3) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, ledger = excluded.ledger, updated_at = now()`,
        [name, found.next.cursor, found.next.ledger]);
      if (!found.events.length) return;
    }
  }

  /** A row whose request is gone and whose event was not seen: our own transaction says how it ended. */
  async function closeGone(vault: string, gone: readonly bigint[]) {
    const { rows } = await pool.query<{ request_id: string }>("SELECT request_id FROM redemption_requests WHERE vault = $1 AND state = 'OPEN'", [vault]);
    for (const row of rows) {
      const id = BigInt(row.request_id);
      if (!gone.includes(id)) continue;
      const done = (await pool.query<{ action_key: string; tx_hash: string; effect: { returnValue?: string } | null }>(
        `SELECT action_key, tx_hash, effect FROM executions WHERE (action_key LIKE $1 OR action_key LIKE $2) AND state IN ('CONFIRMED','RECONCILED') LIMIT 1`,
        [`${prefixOf(vault, id, "pay")}%`, `${prefixOf(vault, id, "cancel")}%`])).rows[0];
      if (!done) await close(vault, id, "CLOSED", null, null);
      else if (done.action_key.includes(":cancel:")) await close(vault, id, "CANCELLED", null, done.tx_hash);
      else {
        const value = done.effect?.returnValue;
        await close(vault, id, "PAID", value ? BigInt(scValToNative(xdr.ScVal.fromXdr(value, "base64")) as bigint) : null, done.tx_hash);
      }
    }
  }

  /** Every request that can still be open. Ids found gone are remembered, so they are read only once. */
  async function look(groupId: string, vault: string, asset: string): Promise<VaultView> {
    const { next, ledger } = await nextRequestId(client, vault);
    const { rows } = await pool.query<{ request_id: string }>("SELECT request_id FROM redemption_requests WHERE vault = $1 AND state <> 'OPEN'", [vault]);
    const closed = new Set(rows.map((r) => r.request_id));
    const ids: bigint[] = [];
    for (let id = 1n; id < next; id++) if (!closed.has(id.toString())) ids.push(id);
    const view = await readVault(client, vault, asset, ids, ledger);
    for (const id of view.gone) {
      await pool.query("INSERT INTO redemption_requests (vault, request_id, group_id, state) VALUES ($1,$2,$3,'CLOSED') ON CONFLICT DO NOTHING", [vault, id.toString(), groupId]);
    }
    return view;
  }

  async function tick(groupId: string): Promise<{ sent: ExecutionRecord[]; waiting: RequestStatus[] }> {
    const { vault, asset } = await verifiedContracts(pool, client, deps.pins, groupId);
    return withAdvisoryLock(pool, `sync-stellar:redemption:${vault}`, async () => {
      const sent: ExecutionRecord[] = [];
      await alarm(vault);
      const settled = await recover(vault);
      for (;;) {
        const view = await look(groupId, vault, asset);
        const history = await attempts(vault);
        const consents = await consentsOf(vault, history);
        const { statuses, action } = plan({ view, consents: consents.pools, held: holds(history) });
        await save(groupId, vault, statuses);
        await readEvents(vault);
        await closeGone(vault, view.gone);
        if (!settled || !action || sent.length >= ACTIONS_PER_TICK) return { sent, waiting: statuses };
        const record = await send(groupId, vault, action, action.kind === "unwind" ? consents.entry(action.request.id, action.pool) : undefined, history);
        sent.push(record);
        // An unresolved send holds the sequence number: nothing else goes until it is known.
        if (["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"].includes(record.state)) return { sent, waiting: statuses };
      }
    });
  }

  return {
    tick,
    /** One pass over every deployed group. A group that fails does not stop the others. */
    async tickAll(): Promise<void> {
      const { rows } = await pool.query<{ group_id: string }>("SELECT group_id FROM group_contracts ORDER BY created_at");
      for (const row of rows) {
        try {
          await tick(row.group_id);
        } catch (error) {
          log(`group ${row.group_id} ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
        }
      }
    },
  };
}

export interface RedemptionRow {
  readonly requestId: string; readonly member: string | null; readonly shares: string | null; readonly state: "OPEN" | "PAID" | "CANCELLED" | "CLOSED";
  readonly reason: string | null; readonly estimatedAtoms: string | null; readonly shortfallAtoms: string | null; readonly unwindPool: string | null;
  readonly earmarkedAtoms: string | null; readonly payoutAtoms: string | null; readonly closingTx: string | null; readonly deadline: string | null; readonly updatedAt: Date;
}

/** For a read route. The caller must check that the actor is a member of the group. */
export async function listRedemptions(pool: Pool, groupId: string): Promise<RedemptionRow[]> {
  return (await pool.query<RedemptionRow>(
    `SELECT request_id AS "requestId", member, shares, state, reason, estimated_atoms AS "estimatedAtoms", shortfall_atoms AS "shortfallAtoms",
            unwind_pool AS "unwindPool", earmarked AS "earmarkedAtoms", payout_atoms AS "payoutAtoms", closing_tx AS "closingTx", deadline, updated_at AS "updatedAt"
       FROM redemption_requests WHERE group_id = $1 AND member IS NOT NULL ORDER BY request_id LIMIT 500`, [groupId])).rows;
}
