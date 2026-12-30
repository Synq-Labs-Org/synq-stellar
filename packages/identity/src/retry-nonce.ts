/**
 * A signed authorization entry stays usable by anyone until its expiry ledger, and a failed transaction uses up no nonce.
 * So while an earlier entry for the same operation could still take effect, the next one gets the same nonce and the same
 * expiry ledger: the host accepts that nonce once, so only one of the two can ever take effect. A later expiry would be
 * wrong, because a used nonce is forgotten after the expiry of the entry that used it.
 *
 * The earlier one may also have taken effect already: sent by somebody else, or by an attempt whose answer was lost. Then
 * nothing new of that kind is prepared until the member has been told and has said they want another one.
 */
import { createHash } from "node:crypto";
import { Address, TransactionBuilder, xdr, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";
import { credentialsOf, ledgerMs, pollEvents, type ChainClient, type ChainEvent, type EventCursor } from "@sync-stellar/chain-stellar";
import { ledgersFor, Refusal } from "@sync-stellar/domain";
import { ledgerEntries, withAdvisoryLock, withTransaction, type Pool } from "@sync-stellar/ledger";
import { createChallengeStore, type ChallengeRecord } from "./challenges.ts";

/** The least time, in seconds, in which a passkey can still be asked and the entry still be included. */
const MIN_SECONDS = 60;
/** For exits, pausing, revoking and removing a passkey, which should wait as little as possible. */
const MIN_SECONDS_PROTECTIVE = 30;
const PROTECTIVE = new Set(["take_back", "request_redeem", "redeem_in_kind", "cancel_redeem", "unwind_for_exit", "pause", "revoke_agent", "remove_context_rule"]);
/** Where an argument names what is acted on, so that acting on another one is another operation. The index is where it starts. */
const TARGET_FROM: Readonly<Record<string, number>> = { cancel_redeem: 1, unwind_for_exit: 1, cancel_intent: 1, remove_context_rule: 0 };
/** Where one argument alone names it: a goal's id, so that one goal's approval never ties up another's. */
const TARGET_AT: Readonly<Record<string, number>> = { give: 1, give_from_vault: 1, take_back: 1 };
/** Ledgers can close slower than the network's target, so a wait is stated on the long side: by this factor. */
const WAIT_FACTOR = 1.2;
/**
 * The host keeps a used nonce in temporary storage, which on testnet lives at least 720 ledgers from the ledger that wrote
 * it, even past the entry's own expiry. Within this many ledgers of the first preparation, a missing one was never used.
 */
const NONCE_READABLE_LEDGERS = 700;
/** About a week: no RPC keeps events longer, so nothing about an older entry can be learned. */
const KEPT_LEDGERS = 120_960;
const MAX_EVENT_PAGES = 100;
/**
 * Fewest seconds a ledger is taken to close in, as a share of the network's target: 4 s where the target is 5. The closest
 * of 60,000 testnet ledgers read on 2026-12-20 to 2026-12-23 were the target apart. A node's claim that an entry has
 * expired is not taken before that many ledgers had time to close on our own clock.
 */
const MIN_SHARE_OF_TARGET = 0.8;
const minSecondsPerLedger = (closeMs: number) => (closeMs * MIN_SHARE_OF_TARGET) / 1000;
const CONFIRMED_STATES = "('CONFIRMED','RECONCILED')";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export interface NonceRequest {
  readonly passphrase: string;
  readonly userId: string;
  /** The account whose entry it is. Nonces are counted per account. */
  readonly account: string;
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  /** Under which the execution of this approval would be recorded, if it is sent from here. */
  readonly actionKey: string;
  /** What the entry would use if nothing earlier were outstanding. */
  readonly nonce: bigint;
  readonly expirationLedger: number;
  readonly latestLedger: number;
  /** Our own clock, in milliseconds. */
  readonly now: number;
}

interface Earlier { nonce: string; first_ledger: string; expires_ledger: string; signed: boolean; action_keys: string[]; issued_at: Date }

interface Bound { readonly nonce: bigint; readonly expirationLedger: number; /** Ledgers there are to sign and send it in. */ readonly ledgersLeft: number }

/** What the chain says about who used a nonce. */
type Search =
  | { readonly found: { readonly txHash: string; readonly ledger: number; readonly events: readonly { contract: string; name: string }[] } }
  /** NONE: every event of the contract was read and none was it. GONE: too old to be read. FAILED: could not be read now. */
  | { readonly found: null; readonly outcome: "NONE" | "GONE" | "FAILED" };

/** Whether a transaction that succeeded has used this nonce, and as of which ledger the node says so. */
async function used(client: ChainClient, account: string, nonce: bigint): Promise<{ found: boolean; asOf: number }> {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(account).toScAddress(), key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
    durability: xdr.ContractDataDurability.temporary,
  }));
  try {
    const read = await ledgerEntries(client, key);
    return { found: read.entries.length > 0, asOf: read.latestLedger };
  } catch {
    throw new Refusal("READ_UNAVAILABLE");
  }
}

async function carries(client: ChainClient, passphrase: string, txHash: string, account: string, nonce: bigint): Promise<boolean> {
  const found = await (await client.rpc()).getTransaction(txHash);
  if (found.status !== "SUCCESS") return false;
  const parsed = TransactionBuilder.fromXdr(found.envelopeXdr, passphrase) as Transaction | FeeBumpTransaction;
  const tx = "innerTransaction" in parsed ? parsed.innerTransaction : parsed;
  const [operation] = tx.operations as unknown as { auth?: xdr.SorobanAuthorizationEntry[] }[];
  return (operation?.auth ?? []).some((entry) => {
    const credentials = credentialsOf(entry);
    return !!credentials && credentials.nonce === nonce && Address.fromScAddress(credentials.address).toString() === account;
  });
}

/** The transaction that used the nonce, found among those that made the contract emit an event while the entry lived. */
async function search(client: ChainClient, request: NonceRequest, earlier: Earlier): Promise<Search> {
  const { contract, account, latestLedger, passphrase } = request;
  const through = Math.min(Number(earlier.expires_ledger), latestLedger);
  try {
    const seen = new Map<string, boolean>();
    const events: ChainEvent[] = [];
    let cursor: EventCursor | undefined;
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      const read = await pollEvents(client, { contracts: [contract], ...(cursor ? { cursor } : { startLedger: Number(earlier.first_ledger) }) });
      if (!read.next) return { found: null, outcome: "GONE" };
      for (const event of read.events) {
        if (!seen.has(event.txHash)) seen.set(event.txHash, await carries(client, passphrase, event.txHash, account, BigInt(earlier.nonce)));
        if (seen.get(event.txHash)) events.push(event);
      }
      if (events.length) {
        const { txHash, ledger } = events[0]!;
        return { found: { txHash, ledger, events: events.filter((e) => e.txHash === txHash).map((e) => ({ contract: e.contract, name: e.kind })) } };
      }
      if (read.next.ledger >= through) return { found: null, outcome: "NONE" };
      if (read.next.cursor === cursor?.cursor) break;
      cursor = read.next;
    }
    return { found: null, outcome: "FAILED" };
  } catch {
    return { found: null, outcome: "FAILED" };
  }
}

/** The one field of the public error: the call, and enough of the record's id to name it (`x` marks an effect not found). */
const told = (fn: string, id: string, located: boolean) => `${fn}.${located ? "" : "x"}${id.slice(0, 40)}`;

/** It is only said to have gone through where that is known: its transaction was found, or its nonce was read as used. */
const answerFor = (wentThrough: boolean) => (wentThrough ? "EARLIER_APPROVAL_APPLIED" : "EARLIER_APPROVAL_UNCHECKED");

/**
 * Records that an earlier approval took effect, or may have. Nothing of this kind is prepared until the member has
 * acknowledged it.
 */
async function record(pool: Pool, network: string, slot: string, request: NonceRequest, earlier: Earlier,
  found: Extract<Search, { found: object }>["found"] | null, wentThrough: boolean): Promise<never> {
  const id = found?.txHash ?? sha256(`${slot}:${earlier.nonce}`);
  await pool.query(
    `INSERT INTO landed_approvals (network, slot, id, user_id, fn, tx_hash, ledger, events, went_through) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (network, id) DO NOTHING`,
    [network, slot, id, request.userId, request.fn, found?.txHash ?? null, found?.ledger ?? null, JSON.stringify(found?.events ?? []), wentThrough]);
  await pool.query("DELETE FROM approval_nonces WHERE network = $1 AND slot = $2", [network, slot]);
  throw new Refusal(answerFor(wentThrough), { field: told(request.fn, id, found !== null) });
}

/** The earlier nonce and expiry if the next entry must carry them; null if it may start afresh. Refuses otherwise. */
async function outstanding(pool: Pool, client: ChainClient, network: string, slot: string, request: NonceRequest,
  earlier: Earlier, closeMs: number): Promise<Bound | null> {
  const { account, fn, latestLedger } = request;
  const waitSeconds = Math.ceil((closeMs * WAIT_FACTOR) / 1000);
  const expirationLedger = Number(earlier.expires_ledger);
  // The furthest the chain can be by our clock. A clock that reads earlier than the issue says nothing.
  const elapsed = (request.now - earlier.issued_at.getTime()) / 1000;
  const reachable = elapsed < 0 ? latestLedger : Number(earlier.first_ledger) + Math.floor(elapsed / minSecondsPerLedger(closeMs));
  const tooSoon = latestLedger > expirationLedger && reachable <= expirationLedger;
  const live = tooSoon || expirationLedger >= latestLedger;
  /** The ledger to count the remaining life from. */
  const current = tooSoon ? reachable : latestLedger;
  const confirmed = await pool.query(`SELECT 1 FROM executions WHERE action_key = ANY($1) AND state IN ${CONFIRMED_STATES}`, [earlier.action_keys]);
  // Sent from here and seen to succeed: the member has had that answer.
  if (confirmed.rowCount) return null;
  const share = () => {
    const remaining = expirationLedger - current;
    const needed = ledgersFor(PROTECTIVE.has(fn) ? MIN_SECONDS_PROTECTIVE : MIN_SECONDS, closeMs);
    // Where the node and our clock disagree nothing is refused: the old nonce is safe to sign again either way.
    if (remaining < needed && !tooSoon) {
      // The public error shape carries one field, so it is the number of seconds.
      throw new Refusal("EARLIER_APPROVAL_LIVE", { field: String((remaining + 1) * waitSeconds) });
    }
    return { nonce: BigInt(earlier.nonce), expirationLedger, ledgersLeft: Math.max(remaining, needed) };
  };
  // Never signed here, so no entry exists that anybody could send.
  if (!earlier.signed) return live ? share() : null;

  let consumed: boolean | undefined;
  if (live) consumed = (await used(client, account, BigInt(earlier.nonce))).found;
  else if (latestLedger < Number(earlier.first_ledger) + NONCE_READABLE_LEDGERS) {
    const read = await used(client, account, BigInt(earlier.nonce)).catch(() => undefined);
    // "Not used" counts only from a node that has seen the whole life of the entry.
    if (read && !read.found && read.asOf > expirationLedger) return null;
    if (read?.found) consumed = true;
  }
  if (live && !consumed) return share();

  const result = await search(client, request, earlier);
  if (result.found) {
    const ours = await pool.query(`SELECT 1 FROM executions WHERE tx_hash = $1 AND state IN ${CONFIRMED_STATES}`, [result.found.txHash]);
    return ours.rowCount ? null : record(pool, network, slot, request, earlier, result.found, true);
  }
  if (live) {
    throw new Refusal("EARLIER_APPROVAL_UNREADABLE", { field: String((expirationLedger - current + 1) * waitSeconds) });
  }
  if (result.outcome === "NONE") return consumed ? record(pool, network, slot, request, earlier, null, true) : null;
  // It could not be read just now. Exits are not held for that; anything else waits for a read that works.
  if (result.outcome === "FAILED" && !PROTECTIVE.has(fn)) throw new Refusal("READ_UNAVAILABLE");
  return record(pool, network, slot, request, earlier, null, consumed === true);
}

/** The nonce and expiry the next entry for this operation must carry. */
export async function bindNonce(pool: Pool, client: ChainClient, request: NonceRequest): Promise<Bound> {
  const { account, contract, fn, latestLedger } = request;
  const network = sha256(request.passphrase);
  const from = Object.hasOwn(TARGET_FROM, fn) ? TARGET_FROM[fn] : undefined;
  const at = Object.hasOwn(TARGET_AT, fn) ? TARGET_AT[fn] : undefined;
  const named = at !== undefined ? request.args.slice(at, at + 1) : from === undefined ? [] : request.args.slice(from);
  const target = named.map((a) => a.toXdr("base64"));
  const slot = sha256(JSON.stringify([account, contract, fn, ...target]));
  const closeMs = await ledgerMs(client);
  const minSeconds = minSecondsPerLedger(closeMs);
  return withAdvisoryLock(pool, `approval-nonce:${network}:${slot}`, async () => {
    const landed = await pool.query<{ id: string; tx_hash: string | null; went_through: boolean }>(
      "SELECT id, tx_hash, went_through FROM landed_approvals WHERE network = $1 AND slot = $2 AND acknowledged_at IS NULL ORDER BY found_at LIMIT 1", [network, slot]);
    const open = landed.rows[0];
    if (open) throw new Refusal(answerFor(open.went_through), { field: told(fn, open.id, open.tx_hash !== null) });
    // Gone once nothing about them can matter: expired and never signed, expired and confirmed, or too old to be read.
    await pool.query(
      `DELETE FROM approval_nonces n WHERE network = $1 AND expires_ledger < $2
         AND issued_at <= $3::timestamptz - make_interval(secs => (expires_ledger - first_ledger + 1) * $4::numeric)
         AND (NOT signed
           OR (expires_ledger < $2::bigint - ${KEPT_LEDGERS} AND issued_at <= $3::timestamptz - make_interval(secs => ${KEPT_LEDGERS} * $4::numeric))
           OR EXISTS (SELECT 1 FROM executions e WHERE e.action_key = ANY(n.action_keys) AND e.state IN ${CONFIRMED_STATES}))`,
      [network, latestLedger, new Date(request.now), minSeconds]);
    const { rows } = await pool.query<Earlier>(
      "SELECT nonce, first_ledger, expires_ledger, signed, action_keys, issued_at FROM approval_nonces WHERE network = $1 AND slot = $2", [network, slot]);
    const shared = rows[0] ? await outstanding(pool, client, network, slot, request, rows[0], closeMs) : null;
    if (shared) {
      await pool.query("UPDATE approval_nonces SET action_keys = array_append(action_keys, $3) WHERE network = $1 AND slot = $2",
        [network, slot, request.actionKey]);
      return shared;
    }
    await pool.query(
      `INSERT INTO approval_nonces (network, slot, nonce, first_ledger, expires_ledger, action_keys, issued_at) VALUES ($1, $2, $3, $4, $5, ARRAY[$6], $7)
       ON CONFLICT (network, slot) DO UPDATE SET nonce = EXCLUDED.nonce, first_ledger = EXCLUDED.first_ledger,
         expires_ledger = EXCLUDED.expires_ledger, signed = false, action_keys = EXCLUDED.action_keys, issued_at = EXCLUDED.issued_at`,
      [network, slot, request.nonce.toString(), latestLedger, request.expirationLedger, request.actionKey, new Date(request.now)]);
    return { nonce: request.nonce, expirationLedger: request.expirationLedger, ledgersLeft: request.expirationLedger - latestLedger };
  });
}

/** From here an entry exists that could be sent, so what became of it has to be found out. */
export async function markSigned(pool: Pool, actionKey: string): Promise<void> {
  await pool.query("UPDATE approval_nonces SET signed = true WHERE $1 = ANY(action_keys)", [actionKey]);
}

/**
 * The member says they have seen that the earlier approval took effect. `earlier` is what the refusal named. It allows a
 * new approval to be prepared; it approves nothing.
 */
export async function acknowledgeEarlier(pool: Pool, userId: string, earlier: string): Promise<void> {
  const named = /^([a-z_]{1,32})\.x?([0-9a-f]{40})$/.exec(earlier);
  if (!named) throw new Refusal("REQUEST_INVALID", { field: "earlier" });
  const done = await pool.query(
    "UPDATE landed_approvals SET acknowledged_at = now() WHERE user_id = $1 AND fn = $2 AND left(id, 40) = $3 AND acknowledged_at IS NULL",
    [userId, named[1], named[2]]);
  if (!done.rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
}

/**
 * Stores an approval's challenge. The very same call with the same nonce and expiry has the same digest, and a stored
 * challenge is unique: the earlier row gives the value up and stays as usable as it was, since it is used by its id and
 * its digest is bound to its approval. Both steps are one transaction, so tabs asking at once take their turns.
 */
export async function storeApprovalChallenge(pool: Pool, record: ChallengeRecord & { readonly userId: string }): Promise<void> {
  await withTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`approval-digest:${record.challenge.toString("hex")}`]);
    await db.query(
      "UPDATE challenges SET challenge = sha256(convert_to(id::text, 'UTF8') || challenge) WHERE challenge = $1 AND user_id = $2 AND purpose = 'TX'",
      [record.challenge, record.userId]);
    await createChallengeStore(db).insert(record);
  });
}
