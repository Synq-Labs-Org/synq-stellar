/**
 * The relayer. It sends one transaction at a time from its own account: records the digest, nullifiers, hash and signed
 * bytes, sends those bytes once, and afterwards only looks them up. Nothing here is told who asked.
 */
import { randomUUID } from "node:crypto";
import { rpc, type Transaction } from "@stellar/stellar-sdk";
import type { ChainClient, EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { signedBytesCipher, withTransaction, type Pool } from "@sync-stellar/ledger";
import type { PrivateSend, PrivateSendState } from "@sync-stellar/schemas";
import { walletChain } from "../wallet-send/chain.ts";
import type { PoolReader } from "./chain.ts";

export const SEND_WINDOW_SECONDS = 60;
/** Below this there is no time for a ledger to take it. */
const LEAST_SECONDS = 10;
const QUEUE = 16;

export interface Budget { readonly maxSends: number; readonly maxStroops: bigint; readonly maxFeeStroops: bigint }
/** 100 XLM and 500 sends a day; 3 XLM at most for one. */
export const BUDGET: Budget = { maxSends: 500, maxStroops: 1_000_000_000n, maxFeeStroops: 30_000_000n };
/** The last fifth of the day's budget is kept for ways out. */
const FOR_OTHERS = 80n;

export interface SendRequest {
  readonly kind: "TRANSACT" | "OPEN_EXIT" | "SWAP" | "ADDRESS" | "ADDRESS_CALL" | "ADDRESS_EXIT" | "MEMBER" | "MEMBER_EXIT";
  readonly effect: string;
  readonly nullifiers: readonly string[];
  /** The contract's own deadline, in unix seconds of ledger time. */
  readonly deadline: number | null;
  /** Stroops of the relayer's own that the transaction locks up besides its fee. */
  readonly reserve?: bigint;
  /** The finished transaction with the relayer as its source and time bounds, not yet signed by it. Throws a Refusal for what would not succeed. */
  build(at: { sequence: bigint; minTime: number; maxTime: number }): Promise<Transaction>;
  /** Counts it against the person; the returned function takes that back. Not called for a repeat. */
  admit(): () => void;
}

interface Row { id: string; effect: string; nullifiers: string[]; tx_hash: string; state: PrivateSendState; signed_xdr: string | null; min_time: string | null; max_time: string | null }
const answer = (r: Row): PrivateSend => ({ state: r.state, txHash: r.tx_hash });

export function createSender(deps: {
  pool: Pool; client: ChainClient; signer: EnvelopeSigner; reader: PoolReader; budget: Budget; poll: { attempts: number; intervalMs: number };
}) {
  const { pool, client, signer, reader, budget, poll } = deps;
  const relayer = signer.publicKey;
  const chain = walletChain(client);
  const cipher = signedBytesCipher();
  if (!cipher) throw new Refusal("ENV_INVALID", { invalid: "SIGNED_BYTES_KEYS" });

  let lane: Promise<unknown> = Promise.resolve();
  let queued = 0;
  function inLane<T>(run: () => Promise<T>): Promise<T> {
    if (queued >= QUEUE) return Promise.reject(new Refusal("RATE_LIMITED", { field: "RELAYER_BUSY" }));
    queued++;
    const next = lane.then(run).finally(() => { queued--; });
    lane = next.catch(() => {});
    return next;
  }

  const byEffect = async (effect: string): Promise<Row | null> =>
    (await pool.query<Row>("SELECT * FROM private_sends WHERE effect = $1 AND state IN ('PENDING','CONFIRMED','SPENT')", [effect])).rows[0] ?? null;

  const spentAny = async (nullifiers: readonly string[]): Promise<boolean> => (await Promise.all(nullifiers.map((n) => reader.isSpent(n)))).some(Boolean);

  async function settle(row: Row, state: PrivateSendState): Promise<Row> {
    await pool.query("UPDATE private_sends SET state = $2, signed_xdr = NULL, min_time = NULL, max_time = NULL WHERE id = $1 AND state = 'PENDING'", [row.id, state]);
    return { ...row, state, signed_xdr: null, min_time: null, max_time: null };
  }

  /** Looks the transaction up and records what that proves. Never sends. */
  async function refresh(row: Row): Promise<Row> {
    if (row.state !== "PENDING") return row;
    const node = await client.rpc() as rpc.Server;
    const found = await node.getTransaction(row.tx_hash).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) return settle(row, "CONFIRMED");
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) return settle(row, "FAILED");
    if (Number(found.latestLedgerCloseTime) <= Number(row.max_time)) return row;
    // Every ledger it could have been in is still held, and none holds it.
    if (Number(found.oldestLedgerCloseTime) <= Number(row.min_time)) return settle(row, "EXPIRED");
    if (!row.nullifiers.length) return settle(row, "UNKNOWN");
    return settle(row, await spentAny(row.nullifiers) ? "SPENT" : "EXPIRED");
  }

  /** The recorded answer to this very request, if it has one that may stand. */
  async function lookup(effect: string): Promise<PrivateSend | null> {
    let row = await byEffect(effect);
    if (!row) return null;
    row = await refresh(row).catch(() => row!);
    return row.state === "FAILED" || row.state === "EXPIRED" || row.state === "UNKNOWN" ? null : answer(row);
  }

  /** What became of a request, one that failed or ran out included. Null where it was never recorded. */
  async function outcome(effect: string): Promise<PrivateSend | null> {
    const row = await byEffect(effect) ?? (await pool.query<Row>("SELECT * FROM private_sends WHERE effect = $1 LIMIT 1", [effect])).rows[0];
    return row ? answer(await refresh(row).catch(() => row)) : null;
  }

  /** Takes a send and the stroops out of the day's budget, with the row that accounts for them, or neither. */
  async function record(request: SendRequest, row: Row, cost: bigint): Promise<void> {
    const share = ["OPEN_EXIT", "ADDRESS_EXIT", "MEMBER_EXIT"].includes(request.kind) ? 100n : FOR_OTHERS;
    await withTransaction(pool, async (db) => {
      const day = (await db.query<{ day: string }>("SELECT (now() AT TIME ZONE 'UTC')::date::text AS day")).rows[0]!.day;
      await db.query("INSERT INTO private_budget (day) VALUES ($1) ON CONFLICT DO NOTHING", [day]);
      const taken = await db.query(
        "UPDATE private_budget SET sends = sends + 1, stroops = stroops + $2 WHERE day = $1 AND sends < $3 AND stroops + $2 <= $4",
        [day, cost.toString(), Number(BigInt(budget.maxSends) * share / 100n), (budget.maxStroops * share / 100n).toString()]);
      if (!taken.rowCount) throw new Refusal("QUOTA_EXCEEDED");
      await db.query(
        `INSERT INTO private_sends (id, relayer, kind, effect, nullifiers, tx_hash, state, signed_xdr, min_time, max_time)
         VALUES ($1,$2,$3,$4,$5,$6,'PENDING',$7,$8,$9)`,
        [row.id, relayer, request.kind, row.effect, row.nullifiers, row.tx_hash, row.signed_xdr, row.min_time, row.max_time]);
    }).catch((error: unknown) => {
      // Another copy of the server has the lane, or the very same request.
      if ((error as { code?: unknown }).code === "23505") throw new Refusal("PAYMENT_PENDING");
      throw error;
    });
  }

  async function sendNow(request: SendRequest): Promise<PrivateSend> {
    const repeated = await lookup(request.effect);
    if (repeated) return repeated;
    const nullifiers = [...request.nullifiers];
    const overlap = await pool.query<Row>("SELECT * FROM private_sends WHERE nullifiers && $1::text[] AND state IN ('PENDING','CONFIRMED')", [nullifiers]);
    for (const other of overlap.rows) {
      const now = await refresh(other);
      if (now.state === "PENDING") throw new Refusal("PAYMENT_PENDING");
      if (now.state === "CONFIRMED") throw new Refusal("PAYMENT_ALREADY_MADE");
    }
    const open = (await pool.query<Row>("SELECT * FROM private_sends WHERE relayer = $1 AND state = 'PENDING'", [relayer])).rows[0];
    if (open && (await refresh(open)).state === "PENDING") throw new Refusal("RATE_LIMITED", { field: "RELAYER_BUSY" });

    const now = await chain.now();
    if (request.deadline !== null && request.deadline < now + LEAST_SECONDS) throw new Refusal("PAYMENT_EXPIRED");
    const maxTime = Math.min(now + SEND_WINDOW_SECONDS, request.deadline ?? Number.MAX_SAFE_INTEGER);
    const source = await chain.account(relayer);
    if (!source) throw new Refusal("SPONSOR_LOW");

    const giveBack = request.admit();
    let tx: Transaction, row: Row;
    try {
      tx = await request.build({ sequence: source.sequence, minTime: now, maxTime }).catch(async (error: unknown) => {
        if (error instanceof Refusal && error.code === "PAYMENT_REFUSED" && await spentAny(nullifiers)) throw new Refusal("PAYMENT_ALREADY_MADE");
        throw error;
      });
      const bounds = tx.timeBounds;
      if (tx.source !== relayer || !bounds) throw new Refusal("PAYMENT_REFUSED");
      if (BigInt(tx.fee) > budget.maxFeeStroops) throw new Refusal("FEE_ABOVE_MAXIMUM");
      const signature = await signer.signEnvelope(tx.toXdr(), client.network.passphrase);
      tx.addSignature(relayer, Buffer.from(signature).toString("base64"));
      const hash = Buffer.from(tx.hash()).toString("hex");
      const id = randomUUID();
      row = {
        id, effect: request.effect, nullifiers, tx_hash: hash, state: "PENDING", signed_xdr: cipher!.seal(tx.toXdr(), id, hash),
        min_time: String(bounds.minTime), max_time: String(bounds.maxTime),
      };
      await record(request, row, BigInt(tx.fee) + (request.reserve ?? 0n));
    } catch (error) {
      giveBack();
      throw error;
    }

    // The one send. The row already says it may have happened.
    try {
      const sent = await (await client.rpc() as rpc.Server).sendTransaction(tx);
      // Refused at the door, for instance for a fee or a sequence: it is in no queue. Only the time bound proves it.
      if (sent.status === "ERROR") return answer(await refresh(row).catch(() => row));
    } catch {
      // No answer says nothing about whether it was taken.
    }
    for (let attempt = 0; attempt < poll.attempts && row.state === "PENDING"; attempt++) {
      if (attempt) await new Promise((done) => setTimeout(done, poll.intervalMs));
      row = await refresh(row).catch(() => row);
    }
    return answer(row);
  }

  return {
    relayer,
    lookup, outcome,
    send: (request: SendRequest): Promise<PrivateSend> => inLane(() => sendNow(request)),
    /** Settles what is still open, so that signed bytes and their times do not stay. */
    async tick(): Promise<string[]> {
      const open = await pool.query<Row>("SELECT * FROM private_sends WHERE relayer = $1 AND state = 'PENDING'", [relayer]);
      const problems: string[] = [];
      for (const row of open.rows) await refresh(row).catch(() => problems.push("private send: UNAVAILABLE"));
      return problems;
    },
  };
}
export type Sender = ReturnType<typeof createSender>;
