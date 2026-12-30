/**
 * The direct payment from a linked wallet. The server builds the exact unsigned transaction, the wallet signs and pays
 * for it, and the server sends those bytes once: stored, with their hash, before the send, and only ever looked up by
 * that hash afterwards. No relayer, no router, no fee of the app's and nothing held on the way.
 *
 * "Nothing moved" is said only of a payment that can never move anything: `mayStillLand` false and not CONFIRMED.
 */
import { createHash, randomBytes } from "node:crypto";
import { rpc, type Transaction } from "@stellar/stellar-sdk";
import { ledgerFailureCode, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createAccountBindings, createWalletLinks, TESTNET_SMART_ACCOUNT } from "@sync-stellar/identity";
import { signedBytesCipher, withTransaction, type Pool } from "@sync-stellar/ledger";
import { record } from "@sync-stellar/requests";
import type { CreateWalletSendRequest, WalletSendDto } from "@sync-stellar/schemas";
import type { Directory } from "../payments/directory.ts";
import { assetOf, CLASSIC_FEE_STROOPS, MINIMUM_NEW_ACCOUNT_STROOPS, SEND_WINDOW_SECONDS, walletChain, type SendAsset } from "./chain.ts";
import type { WalletSendPort } from "./port.ts";

export interface WalletSendDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly origins: readonly string[];
  readonly directory: Pick<Directory, "accountOf" | "memberAt" | "isContact">;
  readonly enabled: boolean;
  readonly poll?: { attempts: number; intervalMs: number };
}

type State = WalletSendDto["state"];
interface Row {
  id: string; user_id: string; network_id: string; request_hash: string; effect_hash: string; wallet_id: string; source: string; destination: string;
  person_id: string | null; asset: SendAsset; atoms: string; operation: WalletSendDto["operation"]; unsigned_xdr: string; tx_hash: string;
  sequence: string; min_time: string; max_time: string; max_fee_stroops: string; signed_xdr: string | null; state: State; reason: string | null;
  ledger: string | null; charged_stroops: string | null; landed_at: Date | null; closed_at: Date | null;
}
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function createWalletSends(deps: WalletSendDeps) {
  const { pool, client } = deps;
  const networkId = client.network.networkId;
  const chain = walletChain(client);
  const wallets = createWalletLinks({ pool, client, origins: [...deps.origins] });
  const bindings = createAccountBindings({ pool, client, ...TESTNET_SMART_ACCOUNT });
  const cipher = signedBytesCipher();
  const poll = deps.poll ?? { attempts: 10, intervalMs: 2000 };

  const on = () => {
    if (!deps.enabled) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "payments.wallet" });
  };
  const dto = (r: Row): WalletSendDto => ({
    id: r.id, state: r.state, reason: r.reason, source: r.source, destination: r.destination, personId: r.person_id, asset: r.asset,
    amountAtoms: r.atoms, operation: r.operation, maxFeeStroops: r.max_fee_stroops, chargedStroops: r.charged_stroops,
    expiresAt: new Date(Number(r.max_time) * 1000).toISOString(), txHash: r.tx_hash,
    unsignedXdr: r.state === "BUILT" ? r.unsigned_xdr : null, mayStillLand: r.closed_at === null,
  });

  async function load(id: string, userId?: string): Promise<Row> {
    const { rows } = await pool.query<Row>("SELECT * FROM wallet_sends WHERE id = $1 AND network_id = $2", [id, networkId]);
    // Somebody else's does not exist for this caller.
    if (!rows[0] || (userId !== undefined && rows[0].user_id !== userId)) throw new Refusal("RESOURCE_NOT_FOUND");
    return rows[0];
  }

  /** Changes a row that has not moved on meanwhile; otherwise answers with what it now is. */
  async function set(row: Row, state: State, over: Partial<Pick<Row, "reason" | "signed_xdr" | "ledger" | "charged_stroops" | "landed_at">> = {}, closed = false): Promise<Row> {
    const { rows } = await pool.query<Row>(
      `UPDATE wallet_sends SET state = $3, reason = $4, signed_xdr = COALESCE($5, signed_xdr), ledger = $6, charged_stroops = $7, landed_at = $8,
         closed_at = CASE WHEN $9 THEN now() END, updated_at = now() WHERE id = $1 AND state = $2 AND closed_at IS NULL RETURNING *`,
      [row.id, row.state, state, over.reason ?? null, over.signed_xdr ?? null, over.ledger ?? null, over.charged_stroops ?? null, over.landed_at ?? null, closed]);
    return rows[0] ?? load(row.id);
  }

  async function walletOf(userId: string, walletId: string): Promise<string> {
    const found = (await wallets.list(userId)).find((w) => w.id === walletId);
    if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
    if (found.status !== "VERIFIED") throw new Refusal("WALLET_PROOF_REFUSED");
    return found.address;
  }

  /** Where the money goes: a contact's proven account, a member's account given by address, or a classic account. */
  async function destinationOf(userId: string, payee: CreateWalletSendRequest["payee"]): Promise<{ destination: string; personId: string | null }> {
    if (payee.type === "PERSON") {
      // A stranger, a blocker and nobody at all answer alike.
      if (!await deps.directory.isContact(userId, payee.personId)) throw new Refusal("RESOURCE_NOT_FOUND");
      const account = await deps.directory.accountOf(payee.personId);
      if (!account) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      if (await bindings.requireVerified(payee.personId) !== account) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      return { destination: account, personId: payee.personId };
    }
    if (payee.address.startsWith("G")) return { destination: payee.address, personId: null };
    // A contract that is not a member's proven account may have no way to give money back.
    const member = await deps.directory.memberAt(payee.address);
    if (!member || await bindings.requireVerified(member.id) !== payee.address) throw new Refusal("RECIPIENT_CANNOT_RECEIVE");
    return { destination: payee.address, personId: null };
  }

  /** Refuses what the network would refuse or what would lose the money, and says which operation pays. */
  async function operationFor(destination: string, asset: SendAsset, atoms: bigint, createAccount: boolean): Promise<Row["operation"]> {
    if (destination.startsWith("C")) return "TRANSFER";
    const found = await chain.account(destination);
    if (!found) {
      if (asset !== "XLM" || !createAccount) throw new Refusal("DESTINATION_MISSING", { field: asset });
      if (atoms < MINIMUM_NEW_ACCOUNT_STROOPS) throw new Refusal("DESTINATION_MISSING", { field: "MINIMUM" });
      return "CREATE_ACCOUNT";
    }
    if (await chain.memoRequired(destination)) throw new Refusal("MEMO_REQUIRED");
    if (asset !== "XLM" && ((await chain.trustline(destination, asset))?.room ?? -1n) < atoms) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "TRUSTLINE" });
    return "PAYMENT";
  }

  /** The reserve is never broken: the amount and the most the fee can be both fit in what is spendable. */
  async function affords(source: string, asset: SendAsset, atoms: bigint, fee: bigint) {
    const from = await chain.account(source);
    if (!from) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "XLM" });
    if (!from.keyCanPay) throw new Refusal("WALLET_UNSUPPORTED");
    if (from.spendableXlm < fee + (asset === "XLM" ? atoms : 0n)) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "XLM" });
    if (asset !== "XLM" && ((await chain.trustline(source, asset))?.spendable ?? 0n) < atoms) throw new Refusal("NOT_ENOUGH_FUNDS", { field: asset });
    return from;
  }

  async function create(userId: string, key: string, input: CreateWalletSendRequest): Promise<WalletSendDto> {
    on();
    const requestHash = sha([input.walletId, input.payee, input.asset, input.amountAtoms, input.createAccount === true]);
    const before = async () => {
      const { rows } = await pool.query<Row>("SELECT * FROM wallet_sends WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
      if (rows[0] && rows[0].request_hash !== requestHash) throw new Refusal("IDEMPOTENCY_CONFLICT");
      return rows[0] ?? null;
    };
    const repeated = await before();
    if (repeated) return dto(repeated);

    const source = await walletOf(userId, input.walletId);
    const { destination, personId } = await destinationOf(userId, input.payee);
    if (destination === source) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "SAME_ADDRESS" });
    const atoms = BigInt(input.amountAtoms);
    const operation = await operationFor(destination, input.asset, atoms, input.createAccount === true);
    const effect = sha([source, destination, input.asset, input.amountAtoms]);
    const open = await pool.query("SELECT 1 FROM wallet_sends WHERE user_id = $1 AND effect_hash = $2 AND state IN ('SIGNED','SUBMITTED','UNKNOWN') AND closed_at IS NULL", [userId, effect]);
    if (open.rowCount) throw new Refusal("PAYMENT_PENDING");

    const from = await affords(source, input.asset, atoms, CLASSIC_FEE_STROOPS);
    const minTime = await chain.now();
    const maxTime = minTime + SEND_WINDOW_SECONDS;
    const tx = await chain.build({ source, sequence: from.sequence, destination, asset: input.asset, atoms, operation, minTime, maxTime });
    // A transfer's fee is known only now.
    await affords(source, input.asset, atoms, BigInt(tx.fee));
    await pool.query(
      `INSERT INTO wallet_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, wallet_id, source, destination, person_id,
         asset, atoms, operation, unsigned_xdr, tx_hash, sequence, min_time, max_time, max_fee_stroops, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'BUILT') ON CONFLICT DO NOTHING`,
      [randomBytes(32).toString("hex"), userId, networkId, key, requestHash, effect, input.walletId, source, destination, personId, input.asset,
        input.amountAtoms, operation, tx.toXdr(), Buffer.from(tx.hash()).toString("hex"), tx.sequence, minTime, maxTime, tx.fee]);
    // Two asking for the very same bytes in one second share one row; only its owner reads it.
    const made = await before();
    if (!made) throw new Refusal("PAYMENT_PENDING");
    return dto(made);
  }

  /** Records what was paid for a confirmed send, once, from the ledger's own answer. */
  async function receipt(row: Row): Promise<void> {
    const recipient = row.person_id ?? (await deps.directory.memberAt(row.destination))?.id ?? null;
    await record(pool, {
      networkId, intentId: row.id, txHash: row.tx_hash, ledger: Number(row.ledger), landedBy: row.landed_at!.toISOString(),
      payerId: row.user_id, recipientId: recipient, payerAddress: row.source, recipientAddress: row.destination,
      assetId: assetOf(row.asset).id, atoms: row.atoms, fee: null, reference: null,
    });
  }

  /**
   * Looks the transaction up by its hash and records what that proves. Never sends. A success is the ledger applying
   * exactly these bytes, whose one operation is the payment. It proves that nothing moved when another payment of ours
   * holds its sequence number in a ledger, or when the time bound has passed and the node still holds every ledger since
   * it opened. For bytes signed here, a sequence number used by something unknown is not proof enough.
   */
  async function refresh(id: string): Promise<Row> {
    const row = await load(id);
    if (row.closed_at) return row;
    const node = await chain.server();
    const found = await node.getTransaction(row.tx_hash).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const landed = await set(row, "CONFIRMED", {
        ledger: String(found.ledger), charged_stroops: found.resultXdr.feeCharged.toString(), landed_at: new Date(Number(found.createdAt) * 1000),
      }, true);
      if (landed.state === "CONFIRMED") await receipt(landed).catch(() => {});
      return landed;
    }
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) {
      return set(row, "FAILED", { reason: ledgerFailureCode(found), ledger: String(found.ledger), charged_stroops: found.resultXdr.feeCharged.toString() }, true);
    }
    if (found.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return row;
    // A sequence number is used once: another of ours that a ledger holds with it rules this one out.
    const other = await pool.query(
      "SELECT 1 FROM wallet_sends WHERE network_id = $1 AND source = $2 AND sequence = $3 AND id <> $4 AND ledger IS NOT NULL",
      [networkId, row.source, row.sequence, row.id]);
    if (other.rowCount) return set(row, "FAILED", { reason: "SEQUENCE_USED" }, true);
    if (Number(found.latestLedgerCloseTime) <= Number(row.max_time)) return row;
    const covered = Number(found.oldestLedgerCloseTime) <= Number(row.min_time);
    const from = covered ? await chain.account(row.source) : null;
    // Never signed here, so only the wallet could have sent it, and every ledger since it opened is without it.
    if (covered && (!row.signed_xdr || !from || from.sequence < BigInt(row.sequence))) return set(row, "EXPIRED", { reason: row.reason ?? "EXPIRED_NOT_INCLUDED" }, true);
    // Something took the sequence number, or history is gone: neither shows what became of this one.
    return row.state === "UNKNOWN" ? row : set(row, "UNKNOWN", { reason: covered ? "SEQUENCE_CONSUMED" : "RETENTION_GAP" });
  }

  /** The one send. The row says it may have happened before it does, so a crash is followed by looking, never sending. */
  async function send(row: Row, tx: Transaction): Promise<Row> {
    const marked = await set(row, "SUBMITTED");
    if (marked.state !== "SUBMITTED") return marked;
    let current = marked;
    try {
      const answer = await (await client.rpc() as rpc.Server).sendTransaction(tx);
      if (answer.status === "ERROR") current = await set(current, "SUBMITTED", { reason: "REFUSED_BY_NODE" });
    } catch {
      // No answer says nothing about whether it was taken.
    }
    for (let attempt = 0; attempt < poll.attempts && !current.closed_at; attempt++) {
      if (attempt) await new Promise((done) => setTimeout(done, poll.intervalMs));
      current = await refresh(row.id).catch(() => current);
      if (current.state === "UNKNOWN") break;
    }
    return current;
  }

  async function submit(userId: string, id: string, signedXdr: string): Promise<WalletSendDto> {
    on();
    let row = await load(id, userId);
    // Asked again: what was sent is looked up, and nothing is sent twice.
    if (row.state !== "BUILT") {
      if (row.signed_xdr && !row.closed_at) return dto(await refresh(id));
      if (row.state !== "CONFIRMED") throw new Refusal("PAYMENT_STATE", { state: row.state });
      return dto(row);
    }
    const tx = chain.signed(row.unsigned_xdr, signedXdr);
    if (await walletOf(userId, row.wallet_id) !== row.source) throw new Refusal("WALLET_PROOF_REFUSED");
    // The wallet may have sent it itself.
    row = await refresh(id);
    if (row.state !== "BUILT") return dto(row);
    if (await chain.now() > Number(row.max_time)) throw new Refusal("PAYMENT_EXPIRED");
    // A contact who was removed or blocked, an account that changed and a memo now asked for all stop it here.
    const again = await destinationOf(userId, row.person_id ? { type: "PERSON", personId: row.person_id } : { type: "ADDRESS", address: row.destination });
    if (again.destination !== row.destination) throw new Refusal("PAYMENT_CHANGED");
    await operationFor(row.destination, row.asset, BigInt(row.atoms), row.operation === "CREATE_ACCOUNT");
    const from = await affords(row.source, row.asset, BigInt(row.atoms), BigInt(row.max_fee_stroops));
    // Signed for a number the wallet has since used: these bytes can never be applied, and were not (looked up above).
    if (from.sequence >= BigInt(row.sequence)) return dto(await set(row, "FAILED", { reason: "SEQUENCE_USED" }, true));
    if (!cipher) throw new Refusal("ENV_INVALID", { invalid: "SIGNED_BYTES_KEYS" });
    const sealed = cipher.seal(tx.toXdr(), row.id, row.tx_hash);
    const stored = await withTransaction(pool, async (db) => {
      const { rows } = await db.query<Row>(
        "UPDATE wallet_sends SET state = 'SIGNED', signed_xdr = $2, updated_at = now() WHERE id = $1 AND state = 'BUILT' AND closed_at IS NULL RETURNING *",
        [row.id, sealed]);
      return rows[0] ?? null;
    }).catch((error: unknown) => {
      // Another send of the same money is out and unsettled.
      if ((error as { constraint?: string }).constraint === "wallet_sends_in_flight") throw new Refusal("PAYMENT_PENDING");
      throw error;
    });
    if (!stored) return dto(await load(id));
    return dto(await send(stored, tx));
  }

  /** What became of open payments, and receipts a crash left out. */
  async function tick(): Promise<string[]> {
    const problems: string[] = [];
    const open = await pool.query<{ id: string }>(
      "SELECT id FROM wallet_sends WHERE network_id = $1 AND closed_at IS NULL AND (state <> 'BUILT' OR max_time < extract(epoch FROM now())) ORDER BY updated_at LIMIT 100",
      [networkId]);
    for (const { id } of open.rows) await refresh(id).catch(() => problems.push(`wallet send ${id}: UNAVAILABLE`));
    const unrecorded = await pool.query<Row>(
      `SELECT * FROM wallet_sends w WHERE network_id = $1 AND state = 'CONFIRMED'
         AND NOT EXISTS (SELECT 1 FROM transfer_receipts t WHERE t.network_id = w.network_id AND t.intent_id = w.id) LIMIT 100`, [networkId]);
    for (const row of unrecorded.rows) await receipt(row).catch(() => problems.push(`receipt ${row.id}: UNAVAILABLE`));
    return problems;
  }

  const port: WalletSendPort = {
    async spendable(userId, walletId) {
      on();
      const address = await walletOf(userId, walletId);
      const from = await chain.account(address);
      const [held, euros] = await Promise.all([chain.trustline(address, "USDC"), chain.trustline(address, "EURC")]);
      return {
        address, xlmAtoms: String(from?.spendableXlm ?? 0n), usdcAtoms: held ? String(held.spendable) : null,
        eurcAtoms: euros ? String(euros.spendable) : null,
        reserveStroops: String(from?.reserveStroops ?? 0n), classicFeeStroops: String(CLASSIC_FEE_STROOPS),
      };
    },
    create,
    async get(userId, id) {
      const row = await load(id, userId);
      // Reading may find out what happened. It never sends.
      return dto(row.signed_xdr || Number(row.max_time) * 1000 < Date.now() ? await refresh(id).catch(() => row) : row);
    },
    submit: (userId, id, input) => submit(userId, id, input.signedXdr),
    async cancel(userId, id) {
      const row = await load(id, userId);
      if (row.state === "CANCELLED") return dto(row);
      if (row.state !== "BUILT") throw new Refusal("PAYMENT_STATE", { state: row.state });
      // Not closed: the wallet may hold a signed copy until the time bound passes.
      return dto(await set(row, "CANCELLED", { reason: "CANCELLED_BY_PAYER" }));
    },
  };

  return { port, tick };
}
export type WalletSends = ReturnType<typeof createWalletSends>;
