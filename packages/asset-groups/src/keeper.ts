/**
 * Follows queued withdrawals and looks up, by hash, every asset group transaction that has no answer. It pays when the
 * vault says it can, cancels expired requests and frees cash held beyond the claim. Its key pays fees and has no
 * authority over any funds: the three calls it sends need nobody's signature.
 */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { createPipeline, readContract, type ChainClient, type EnvelopeSigner, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createExecutionStore, withAdvisoryLock, type Pool } from "@sync-stellar/ledger";
import * as chain from "./chain.ts";
import { listReadyGroups } from "./store.ts";
import type { AssetGroup } from "./types.ts";

export interface KeeperDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly signer: EnvelopeSigner;
  readonly maxFeeStroops: bigint;
  /** Wait before a refused or failed send is tried again. */
  readonly retryAfterSeconds?: number;
  readonly poll?: { attempts: number; intervalMs: number };
  readonly log?: (line: string) => void;
}

const UNRESOLVED = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
const UNSENT = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];
const DONE = ["CONFIRMED", "RECONCILED"];
const ACTIONS_PER_TICK = 16;
/** A transaction with no answer for longer than this is shouted about, and again after as long. */
const UNRESOLVED_ALARM_SECONDS = 600;

interface Row {
  member: string; request_id: string; user_id: string; state: "PREPARED" | "OPEN"; shares: string; deadline: string;
  operation_id: string; cancel_operation_id: string | null;
}
type Action = "pay" | "cancel" | "release";

export function createAssetKeeper(deps: KeeperDeps) {
  const { pool, client, signer } = deps;
  const store = createExecutionStore(pool);
  const log = deps.log ?? (() => {});
  const retryAfter = deps.retryAfterSeconds ?? 60;
  const pipeline = createPipeline({ client, store, envelopeSigner: signer, ...(deps.poll ? { poll: deps.poll } : {}) });
  const prefixOf = (vault: string, r: Row) => `asset-withdrawal:${vault}:${r.member}:${r.request_id}:`;
  const alarmed = new Map<string, number>();

  /** Says it loudly. Ending it is an operator's work (docs/EXITS.md); nothing here settles or sends. */
  async function alarm(vault: string) {
    const { rows } = await pool.query<{ id: string; state: string; minutes: number }>(
      `SELECT id, state, floor(extract(epoch FROM now() - updated_at) / 60)::int AS minutes FROM executions
        WHERE action_key LIKE $1 AND state = ANY($2) AND updated_at < now() - make_interval(secs => $3)`,
      [`asset-withdrawal:${vault}:%`, UNRESOLVED, UNRESOLVED_ALARM_SECONDS]);
    for (const row of rows) {
      if (Date.now() - (alarmed.get(row.id) ?? 0) < UNRESOLVED_ALARM_SECONDS * 1000) continue;
      alarmed.set(row.id, Date.now());
      log(`ALARM withdrawal transaction has had no answer for ${row.minutes} minutes execution=${row.id} state=${row.state} see docs/EXITS.md`);
    }
  }

  /** Settles every transaction of the group that has no answer. False while one could still be included. */
  async function reconcile(group: AssetGroup): Promise<boolean> {
    const { rows } = await pool.query<{ id: string; action_key: string; state: string; version: number }>(
      "SELECT id, action_key, state, version FROM executions WHERE group_id = $1 AND state = ANY($2)", [group.groupId, [...UNRESOLVED, ...UNSENT]]);
    let settled = true;
    for (const row of rows) {
      const own = row.action_key.startsWith(`asset-withdrawal:${group.addresses.vault}:`);
      if (UNSENT.includes(row.state)) {
        // Only its own: the vault lock shows nobody is working on it. Nothing was signed.
        if (own) await store.transition(row.id, row.version, "REJECTED", { denialCode: "ABANDONED_UNSENT" });
        continue;
      }
      const found = await pipeline.reconcileById(row.id).catch(() => null);
      if (!found) settled = settled && !own;
      else if (UNRESOLVED.includes(found.state) && own) {
        const { closeTime } = await (await client.rpc()).getLatestLedger();
        if (Number(closeTime) <= found.validUntil!) settled = false;
      }
    }
    return settled;
  }

  const attempts = async (prefix: string) => (await pool.query<{ action_key: string; state: string; tx_hash: string | null; denial_code: string | null; effect: { returnValue?: string } | null; recent: boolean }>(
    "SELECT action_key, state, tx_hash, denial_code, effect, updated_at > now() - make_interval(secs => $2) AS recent FROM executions WHERE action_key LIKE $1",
    [`${prefix}%`, retryAfter])).rows;

  /** The member's own operation, if it was ever sent: signed by passkey, or relayed for a private member. */
  async function operation(userId: string, operationId: string) {
    const { rows } = await pool.query<{ state: string | null; tx_hash: string | null; expired: boolean }>(
      `SELECT e.state, e.tx_hash, (o.approval->>'expiresAt')::timestamptz < now() - interval '1 minute' AS expired
         FROM operations o LEFT JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
        WHERE o.id = $1 AND o.user_id = $2
       UNION ALL SELECT CASE p.state WHEN 'CONFIRMED' THEN 'CONFIRMED' WHEN 'PENDING' THEN 'SUBMITTED' WHEN 'UNKNOWN' THEN 'UNKNOWN' WHEN 'FAILED' THEN 'FAILED' END,
              p.tx_hash, p.expires_at < now() - interval '1 minute' FROM private_operations p WHERE p.id = $1 AND p.user_id = $2`, [operationId, userId]);
    return rows[0] ?? null;
  }

  const update = (vault: string, r: Row, values: Record<string, string | null>) => {
    const names = Object.keys(values);
    return pool.query(
      `UPDATE asset_withdrawals SET ${names.map((n, i) => `${n} = $${i + 4}`).join(", ")}, updated_at = now()
        WHERE vault = $1 AND member = $2 AND request_id = $3 AND state IN ('PREPARED','OPEN')`,
      [vault, r.member, r.request_id, ...names.map((n) => values[n])]);
  };

  /** A request the vault no longer has: say how it ended, from transactions with a known answer only. */
  async function closed(group: AssetGroup, r: Row): Promise<void> {
    const vault = group.addresses.vault;
    const mine = await attempts(prefixOf(vault, r));
    const done = mine.find((a) => DONE.includes(a.state) && !a.action_key.includes(":release:"));
    const none = { reason: null, estimate_usdc: null, estimate_xlm: null, set_aside_usdc: null, set_aside_xlm: null };
    if (done?.action_key.includes(":pay:")) {
      const value = done.effect?.returnValue;
      const paid = value ? scValToNative(xdr.ScVal.fromXdr(value, "base64")) as [bigint, bigint] : null;
      await update(vault, r, paid
        ? { ...none, state: "PAID", paid_usdc: String(paid[0]), paid_xlm: String(paid[1]), closing_tx: done.tx_hash }
        : { ...none, state: "CLOSED", closing_tx: done.tx_hash });
      return;
    }
    const cancelled = r.cancel_operation_id ? await operation(r.user_id, r.cancel_operation_id) : null;
    if (done || (cancelled?.state && DONE.includes(cancelled.state))) {
      await update(vault, r, { ...none, state: "CANCELLED", closing_tx: done?.tx_hash ?? cancelled!.tx_hash });
      return;
    }
    if (mine.some((a) => UNRESOLVED.includes(a.state))) return;
    if (r.state === "OPEN") {
      await update(vault, r, { ...none, state: "CLOSED" });
      return;
    }
    // Never seen open. It is dropped only once its signature can no longer make it.
    const sent = await operation(r.user_id, r.operation_id);
    if (sent?.state && DONE.includes(sent.state)) await update(vault, r, { ...none, state: "CLOSED" });
    else if (sent?.state && UNRESOLVED.includes(sent.state)) await update(vault, r, { reason: "TRANSACTION_UNRESOLVED" });
    else if (!sent || sent.state === "REJECTED" || sent.state === "FAILED" || (!sent.state && sent.expired)) await update(vault, r, { ...none, state: "DROPPED" });
  }

  /** What to do about an open request, asking the vault itself whether a payment would go through. */
  async function look(group: AssetGroup, r: Row, request: chain.ChainRequest, now: bigint): Promise<Action | null> {
    const vault = group.addresses.vault;
    const args = [chain.addressVal(r.member), chain.bytes32Val(r.request_id)];
    const claim = await chain.previewRedeem(client, vault, request.shares).catch(() => null);
    const base = {
      state: "OPEN", set_aside_usdc: String(request.earmark[0]), set_aside_xlm: String(request.earmark[1]),
      estimate_usdc: claim ? String(claim[0]) : null, estimate_xlm: claim ? String(claim[1]) : null,
    };
    if (now > request.deadline) {
      await update(vault, r, { ...base, reason: "EXPIRED" });
      return "cancel";
    }
    try {
      await readContract(client, vault, "process_redemption", args);
      await update(vault, r, { ...base, reason: "READY_TO_PAY" });
      return "pay";
    } catch (error) {
      const name = chain.contractError(error);
      let reason = "UNREADABLE";
      if (name === "MinOut") reason = "BELOW_MINIMUM";
      else if (name === "NothingToPay") reason = "NOTHING_TO_PAY";
      else if (name === "InsufficientLiquidity") {
        const book = await chain.readBook(client, vault);
        const pools = await chain.readPools(client, vault);
        // Short of cash in an asset that also sits in a pool: the member can sign to take it out.
        const short = claim && pools.some((p) => claim[p.asset as 0 | 1] > book.free[p.asset as 0 | 1] - book.earmarked[p.asset as 0 | 1] + request.earmark[p.asset as 0 | 1]);
        reason = short ? "MEMBER_UNWIND_NEEDED" : "WAITING_FOR_LIQUIDITY";
      }
      await update(vault, r, { ...base, reason });
      if (request.earmark[0] === 0n && request.earmark[1] === 0n) return null;
      // Cash held beyond the claim is freed for the others.
      const freed = await readContract(client, vault, "release_excess", args).then((v) => v.value as [bigint, bigint]).catch(() => null);
      return freed && (freed[0] > 0n || freed[1] > 0n) ? "release" : null;
    }
  }

  async function send(group: AssetGroup, r: Row, action: Action): Promise<ExecutionRecord | null> {
    const prefix = `${prefixOf(group.addresses.vault, r)}${action}:`;
    const before = await attempts(prefix);
    if (before.some((a) => UNRESOLVED.includes(a.state) || (a.recent && (a.state === "REJECTED" || a.state === "FAILED") && a.denial_code !== "ABANDONED_UNSENT"))) return null;
    const member = chain.addressVal(r.member);
    const id = chain.bytes32Val(r.request_id);
    const call = action === "pay" ? { fn: "process_redemption", args: [member, id] }
      : action === "release" ? { fn: "release_excess", args: [member, id] }
      // Past its deadline anyone may cancel; the caller argument authorizes nothing then.
      : { fn: "cancel_redeem", args: [member, member, id] };
    const record = await pipeline.run({
      actionKey: `${prefix}${before.length}`, kind: "REDEMPTION", groupId: group.groupId, source: signer.publicKey,
      call: { contract: group.addresses.vault, ...call }, auth: [], maxFeeStroops: deps.maxFeeStroops,
    });
    log(`withdrawal ${r.request_id} ${action} ${record.state} ${record.txHash ?? record.denialCode ?? ""}`);
    return record;
  }

  async function tick(group: AssetGroup): Promise<ExecutionRecord[]> {
    return withAdvisoryLock(pool, `sync-stellar:asset-withdrawals:${group.addresses.vault}`, async () => {
      await alarm(group.addresses.vault);
      let settled = await reconcile(group);
      await chain.verifyCode(client, group, ["vault"]);
      const sent: ExecutionRecord[] = [];
      const { rows } = await pool.query<Row>(
        "SELECT * FROM asset_withdrawals WHERE group_id = $1 AND vault = $2 AND state IN ('PREPARED','OPEN') ORDER BY updated_at",
        [group.groupId, group.addresses.vault]);
      for (const r of rows) {
        const { request } = await chain.readRequest(client, group.addresses.vault, r.member, r.request_id);
        if (!request) {
          await closed(group, r);
          continue;
        }
        const action = await look(group, r, request, await chain.closeTime(client));
        if (!settled || !action || sent.length >= ACTIONS_PER_TICK) continue;
        const record = await send(group, r, action);
        if (!record) continue;
        sent.push(record);
        // An unresolved send holds the sequence number: nothing else goes until it is known.
        if (UNRESOLVED.includes(record.state)) settled = false;
        else if (DONE.includes(record.state) && action !== "release") await closed(group, { ...r, state: "OPEN" });
      }
      return sent;
    });
  }

  return {
    tick,
    /** One pass over every ready group. A group that fails does not stop the others. */
    async tickAll(): Promise<void> {
      for (const group of await listReadyGroups(pool)) {
        try {
          await tick(group);
        } catch (error) {
          log(`group ${group.groupId} ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
        }
      }
    },
  };
}
