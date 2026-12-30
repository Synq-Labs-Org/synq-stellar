/**
 * What the chain can prove about a worker's withdrawal transaction whose result was never learnt, and the one way to end
 * it: an operator settles it, on complete proof only. docs/EXITS.md, "A withdrawal transaction with no answer", says
 * what counts. Nothing here sends a transaction, and nothing the web server imports reaches it.
 */
import { Keypair, scValToNative, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { chainReads, findGroup } from "@sync-stellar/asset-groups";
import { pollEvents, readContract, unanswered, type ChainClient, type EventCursor, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createExecutionStore, verifiedContracts, withAdvisoryLock, withTransaction, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { nextRequestId, u64 } from "@sync-stellar/redemption";

export type Outcome = "paid" | "cancelled" | "not-landed";
type Action = "pay" | "cancel" | "release" | "unwind";

export interface ProofDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  /** The code the older groups' contracts must run. */
  readonly pins: WasmPins;
  /** This machine's clock in seconds, to tell a node that is behind. */
  readonly now?: () => number;
  /** Fault injection: a throw here behaves like the process dying before anything is committed. */
  readonly checkpoint?: () => void;
}

export interface Held {
  readonly executionId: string;
  readonly kind: "GROUP" | "ASSET";
  readonly action: Action;
  readonly vault: string;
  readonly requestId: string;
  readonly member: string | null;
  readonly state: string;
  readonly txHash: string;
  /** Since when its state has not changed. */
  readonly since: string;
}

/** How a request left the vault. */
interface Ending {
  readonly how: "paid" | "cancelled";
  readonly by: "OWN_TRANSACTION" | "EVENT" | "RECORD";
  readonly txHash: string;
  readonly ledger?: number;
  readonly payout?: readonly string[];
}

export interface Evidence {
  held: Held;
  transaction?: { source: string; sequence: string; minTime: number; maxTime: number };
  node?: { ledger: number; closeTime: number };
  lookup?: string;
  account?: { sequence: string; ledger: number } | null;
  request?: { present: boolean; ledger: number };
  endings?: Ending[];
}

export interface Report {
  readonly evidence: Evidence;
  /** The one outcome the evidence proves, or null. */
  readonly proven: Outcome | null;
  /** What is missing, in words, when nothing is proven. */
  readonly missing: readonly string[];
}

export interface Resolution {
  readonly executionId: string;
  readonly outcome: Outcome;
  readonly operator: string;
  readonly reason: string;
}

/** A node whose newest ledger is older than this is behind, and proves nothing. */
const MAX_LAG_SECONDS = 60;
const UNRESOLVED = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
const WORKER_ACTIONS = "(action_key LIKE 'redeem:%' OR action_key LIKE 'asset-withdrawal:%')";

function parse(actionKey: string): Pick<Held, "kind" | "action" | "vault" | "requestId" | "member"> {
  const part = actionKey.split(":");
  if (part[0] === "redeem" && part.length === 5) {
    return { kind: "GROUP", vault: part[1]!, requestId: part[2]!, member: null, action: part[3]!.split("-")[0] as Action };
  }
  if (part[0] === "asset-withdrawal" && part.length === 6) {
    return { kind: "ASSET", vault: part[1]!, member: part[2]!, requestId: part[3]!, action: part[4] as Action };
  }
  throw new Refusal("REQUEST_INVALID", { field: "NOT_A_WITHDRAWAL_TRANSACTION" });
}

const heldOf = (r: { id: string; action_key: string; state: string; tx_hash: string; updated_at: Date }): Held =>
  ({ executionId: r.id, ...parse(r.action_key), state: r.state, txHash: r.tx_hash, since: r.updated_at.toISOString() });

export async function listHeld(pool: Pool): Promise<Held[]> {
  const { rows } = await pool.query(
    `SELECT id, action_key, state, tx_hash, updated_at FROM executions WHERE state = ANY($1) AND ${WORKER_ACTIONS} ORDER BY updated_at`, [UNRESOLVED]);
  return rows.map(heldOf);
}

async function record(deps: ProofDeps, executionId: string): Promise<{ record: ExecutionRecord; held: Held; groupId: string }> {
  const found = await createExecutionStore(deps.pool).get(executionId);
  const { rows } = await deps.pool.query<{ group_id: string; updated_at: Date }>("SELECT group_id, updated_at FROM executions WHERE id = $1", [executionId]);
  return {
    record: found, groupId: rows[0]!.group_id,
    held: heldOf({ id: found.id, action_key: found.actionKey, state: found.state, tx_hash: found.txHash!, updated_at: rows[0]!.updated_at }),
  };
}

const FUNCTIONS: Record<Held["kind"], Record<Action, string>> = {
  GROUP: { pay: "execute_redeem", cancel: "cancel_redeem", release: "release_excess", unwind: "unwind_for_exit" },
  ASSET: { pay: "process_redemption", cancel: "cancel_redeem", release: "release_excess", unwind: "unwind_for_exit" },
};

/** The stored bytes, only if they are the transaction of this hash on this network, calling what the key says. */
function stored(client: ChainClient, r: ExecutionRecord, held: Held): Transaction {
  const tx = TransactionBuilder.fromXdr(r.signedXdr!, client.network.passphrase) as Transaction;
  const operation = tx.operations[0] as unknown as { func?: xdr.HostFunction };
  const call = operation.func?.value as xdr.InvokeContractArgs | undefined;
  if (Buffer.from(tx.hash()).toString("hex") !== r.txHash || tx.operations.length !== 1
    || call?.functionName?.toString() !== FUNCTIONS[held.kind][held.action]) {
    throw new Refusal("STORED_TRANSACTION_CORRUPT", { executionId: r.id });
  }
  return tx;
}

/** The vault's events about this request, from around the time it was signed for. */
async function eventEnding(deps: ProofDeps, held: Held, node: { ledger: number; closeTime: number }, signedAt: number): Promise<Ending | null> {
  const health = await (await deps.client.rpc()).getHealth();
  let at: { cursor: EventCursor } | { startLedger: number } = {
    startLedger: Math.max(health.oldestLedger, node.ledger - Math.ceil((node.closeTime - signedAt) / 3) - 200),
  };
  for (let page = 0; page < 500; page++) {
    const found = await pollEvents(deps.client, { contracts: [held.vault], ...at });
    for (const event of found.events) {
      const paid = event.kind === (held.kind === "GROUP" ? "redeemed" : "process_redemption");
      if (event.contract !== held.vault || (!paid && event.kind !== (held.kind === "GROUP" ? "redeem_cancelled" : "cancel_redeem"))) continue;
      const data = scValToNative(xdr.ScVal.fromXdr(event.body.value, "base64")) as { id: unknown; payout?: bigint; usdc?: bigint; xlm?: bigint };
      const same = held.kind === "GROUP"
        ? data.id === BigInt(held.requestId)
        : Buffer.from(data.id as Uint8Array).toString("hex") === held.requestId
          && String(scValToNative(xdr.ScVal.fromXdr(event.body.topics[1]!, "base64"))) === held.member;
      if (!same) continue;
      const payout = !paid ? undefined : (held.kind === "GROUP" ? [data.payout!] : [data.usdc!, data.xlm!]).map(String);
      return { how: paid ? "paid" : "cancelled", by: "EVENT", txHash: event.txHash, ledger: event.ledger, ...(payout ? { payout } : {}) };
    }
    if (!found.next || found.next.ledger >= node.ledger || ("cursor" in at && at.cursor.cursor === found.next.cursor)) return null;
    at = { cursor: found.next };
  }
  return null;
}

/** What a worker already recorded from the chain about how the request ended. */
async function recordedEnding(pool: Pool, held: Held): Promise<Ending | null> {
  const { rows } = held.kind === "GROUP"
    ? await pool.query<{ state: string; closing_tx: string | null }>(
      "SELECT state, closing_tx FROM redemption_requests WHERE vault = $1 AND request_id = $2", [held.vault, held.requestId])
    : await pool.query<{ state: string; closing_tx: string | null }>(
      "SELECT state, closing_tx FROM asset_withdrawals WHERE vault = $1 AND member = $2 AND request_id = $3", [held.vault, held.member, held.requestId]);
  const row = rows[0];
  if (!row?.closing_tx || (row.state !== "PAID" && row.state !== "CANCELLED")) return null;
  return { how: row.state === "PAID" ? "paid" : "cancelled", by: "RECORD", txHash: row.closing_tx };
}

async function checkVault(deps: ProofDeps, held: Held, groupId: string): Promise<void> {
  if (held.kind === "GROUP") {
    if ((await verifiedContracts(deps.pool, deps.client, deps.pins, groupId)).vault !== held.vault) throw new Refusal("CAPABILITY_UNAVAILABLE");
    return;
  }
  const group = await findGroup(deps.pool, groupId);
  if (group?.addresses.vault !== held.vault) throw new Refusal("CAPABILITY_UNAVAILABLE");
  await chainReads.verifyCode(deps.client, group, ["vault"]);
}

/** Reads the chain and says what it proves. Changes nothing. */
export async function examine(deps: ProofDeps, executionId: string): Promise<Report> {
  const { record: r, held, groupId } = await record(deps, executionId);
  const evidence: Evidence = { held };
  const unproven = (...missing: string[]): Report => ({ evidence, proven: null, missing });
  if (!UNRESOLVED.includes(r.state)) return unproven(`the transaction is not held: it is ${r.state}`);

  const tx = stored(deps.client, r, held);
  const minTime = Number(tx.timeBounds?.minTime ?? 0), maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  evidence.transaction = { source: tx.source, sequence: tx.sequence, minTime, maxTime };
  if (!maxTime) return unproven("the transaction has no time bound, so it can always still land");

  const server = await deps.client.rpc();
  const latest = await server.getLatestLedger();
  const node = { ledger: latest.sequence, closeTime: Number(latest.closeTime) };
  evidence.node = node;
  const lag = (deps.now?.() ?? Math.floor(Date.now() / 1000)) - node.closeTime;
  if (!(lag <= MAX_LAG_SECONDS)) return unproven(`this node is behind: its newest ledger closed ${lag} seconds ago`);
  if (!(node.closeTime > maxTime)) {
    return unproven(`the time bound has not passed: the last closed ledger is at ${node.closeTime}, the transaction may still land until ${maxTime}`);
  }

  try {
    await checkVault(deps, held, groupId);
  } catch (error) {
    if (!(error instanceof Refusal) || unanswered(error)) throw error;
    return unproven(`the vault could not be checked on this node (${error.code}), so what it says proves nothing`);
  }

  // Everything below is read after the ledger that passed the bound, so it shows the final fate.
  const lookup = await server.getTransaction(r.txHash!);
  evidence.lookup = lookup.status;
  const account = (await server.getLedgerEntries(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(tx.source).xdrPublicKey() }))));
  const entry = account.entries[0]?.val;
  evidence.account = entry?.type === "account" ? { sequence: String(entry.account.seqNum), ledger: account.latestLedger } : null;

  let present: boolean, readAt: number;
  if (held.kind === "GROUP") {
    const found = await readContract(deps.client, held.vault, "request", [u64(BigInt(held.requestId))]);
    present = !!found.value;
    readAt = found.ledger;
    if (!present) {
      const { next, ledger } = await nextRequestId(deps.client, held.vault);
      if (next <= BigInt(held.requestId) || ledger < node.ledger) return unproven("this node does not show that this request id was ever handed out");
    }
  } else {
    const found = await chainReads.readRequest(deps.client, held.vault, held.member!, held.requestId);
    present = !!found.request;
    readAt = found.ledger;
  }
  evidence.request = { present, ledger: readAt };
  if (readAt < node.ledger) return unproven(`the node answered for the request from ledger ${readAt}, older than ledger ${node.ledger}`);

  const ownSuccess = lookup.status === "SUCCESS";
  const endings: Ending[] = [];
  if (ownSuccess && (held.action === "pay" || held.action === "cancel")) {
    const value = lookup.returnValue ? scValToNative(lookup.returnValue) as bigint | bigint[] | null : null;
    endings.push({
      how: held.action === "pay" ? "paid" : "cancelled", by: "OWN_TRANSACTION", txHash: r.txHash!, ledger: lookup.ledger,
      ...(held.action === "pay" && value !== null ? { payout: [value].flat().map(String) } : {}),
    });
  }
  const event = await eventEnding(deps, held, node, minTime);
  if (event) endings.push(event);
  const written = await recordedEnding(deps.pool, held);
  if (written) endings.push(written);
  evidence.endings = endings;

  if (endings.some((e) => e.how !== endings[0]!.how || e.txHash !== endings[0]!.txHash)) {
    return unproven("the sources disagree about how this request ended");
  }
  if (present && endings.length) return unproven("the vault still holds the request, yet something says it ended");
  const proven = (outcome: Outcome): Report => ({ evidence, proven: outcome, missing: [] });

  if (!present) {
    return endings.length ? proven(endings[0]!.how)
      : unproven("the vault no longer holds the request, but no event and no record says whether it was paid or cancelled");
  }
  // Still there. A payment or a cancel that succeeds removes it, and ids are never used again.
  if (held.action === "pay" || held.action === "cancel") {
    return ownSuccess ? unproven("the node says the transaction succeeded, yet the request is still there") : proven("not-landed");
  }
  if (ownSuccess) return unproven("the transaction did land; the worker's own lookup records it");
  if (lookup.status === "FAILED") return proven("not-landed");
  if (evidence.account && evidence.account.ledger >= node.ledger && BigInt(evidence.account.sequence) < BigInt(tx.sequence)) return proven("not-landed");
  return unproven("the worker's account has used this sequence number or could not be read, and nothing on chain says which transaction used it");
}

const lockOf = (held: Held) => `sync-stellar:${held.kind === "GROUP" ? "redemption" : "asset-withdrawals"}:${held.vault}`;

export interface Settlement { readonly outcome: Outcome; readonly operator: string; readonly at: string; readonly already: boolean }

/**
 * Ends a held transaction, only when the chain proves exactly this outcome. It holds the vault's worker lock, and writes
 * the record, the execution and the withdrawal in one database transaction. Settling the same outcome again changes nothing.
 */
export async function settle(deps: ProofDeps, input: Resolution): Promise<Settlement> {
  const { executionId, outcome } = input;
  const operator = input.operator.trim(), reason = input.reason.trim();
  if (!operator || operator.length > 80 || !reason || reason.length > 2000) throw new Refusal("REQUEST_INVALID", { field: "OPERATOR_OR_REASON" });
  const before = await earlier(deps.pool, executionId, outcome);
  if (before) return before;
  const { held } = await record(deps, executionId);

  return withAdvisoryLock(deps.pool, lockOf(held), async () => {
    const again = await earlier(deps.pool, executionId, outcome);
    if (again) return again;
    const { record: r } = await record(deps, executionId);
    const { evidence, proven, missing } = await examine(deps, executionId);
    if (proven !== outcome) {
      throw new Refusal("RESOLUTION_NOT_PROVEN", { missing: missing.join("; ") || `the chain shows ${proven}, not ${outcome}` });
    }
    const ending = evidence.endings?.[0];
    const ours = ending?.txHash === r.txHash && held.action === (outcome === "paid" ? "pay" : "cancel");
    if (ours && r.state === "SIGNED_PERSISTED") throw new Refusal("RESOLUTION_NOT_PROVEN", { missing: "these bytes were never sent, yet the chain says they landed" });
    const code = outcome === "not-landed" ? "SETTLED_NOT_INCLUDED" : outcome === "paid" ? "SETTLED_REQUEST_PAID" : "SETTLED_REQUEST_CANCELLED";

    return withTransaction(deps.pool, async (db) => {
      const at = (await db.query<{ created_at: Date }>(
        "INSERT INTO withdrawal_resolutions (execution_id, operator, outcome, reason, evidence) VALUES ($1,$2,$3,$4,$5) RETURNING created_at",
        [executionId, operator, outcome, reason, JSON.stringify(evidence)])).rows[0]!.created_at;
      const ended = await db.query(
        `UPDATE executions SET state = $3, denial_code = $4, signed_xdr = NULL, version = version + 1, updated_at = now() WHERE id = $1 AND version = $2`,
        [executionId, r.version, ours ? "CONFIRMED" : "FAILED", ours ? null : code]);
      // Someone else moved it while we read: nothing is written.
      if (ended.rowCount !== 1) throw new Refusal("STALE_EXECUTION", { executionId });
      if (outcome !== "not-landed") {
        const paid = ending!.payout ?? [];
        if (held.kind === "GROUP") {
          await db.query(
            `UPDATE redemption_requests SET state = $3, payout_atoms = COALESCE($4, payout_atoms), closing_tx = $5, reason = NULL, shortfall_atoms = NULL,
               unwind_pool = NULL, updated_at = now() WHERE vault = $1 AND request_id = $2 AND state IN ('OPEN','CLOSED')`,
            [held.vault, held.requestId, outcome === "paid" ? "PAID" : "CANCELLED", paid[0] ?? null, ending!.txHash]);
        } else {
          await db.query(
            `UPDATE asset_withdrawals SET state = $4, paid_usdc = COALESCE($5, paid_usdc), paid_xlm = COALESCE($6, paid_xlm), closing_tx = $7, reason = NULL,
               estimate_usdc = NULL, estimate_xlm = NULL, set_aside_usdc = NULL, set_aside_xlm = NULL, updated_at = now()
              WHERE vault = $1 AND member = $2 AND request_id = $3 AND state IN ('PREPARED','OPEN','CLOSED')`,
            [held.vault, held.member, held.requestId, outcome === "paid" ? "PAID" : "CANCELLED", paid[0] ?? null, paid[1] ?? null, ending!.txHash]);
        }
      }
      deps.checkpoint?.();
      return { outcome, operator, at: at.toISOString(), already: false };
    });
  });
}

/** The stored answer, when this execution was already settled; a different outcome is refused. */
async function earlier(pool: Pool, executionId: string, outcome: Outcome): Promise<Settlement | null> {
  const row = (await pool.query<{ outcome: Outcome; operator: string; created_at: Date }>(
    "SELECT outcome, operator, created_at FROM withdrawal_resolutions WHERE execution_id = $1", [executionId])).rows[0];
  if (!row) return null;
  if (row.outcome !== outcome) throw new Refusal("RESOLUTION_CONFLICT", { settledAs: row.outcome, by: row.operator });
  return { outcome, operator: row.operator, at: row.created_at.toISOString(), already: true };
}
