/**
 * A member's own step out was refused RESTORE_NEEDED: some of their data is archived, and our fee payer restores nothing
 * for them. They pay, one of two ways. A linked wallet is the source of a restore of its own and pays the network. Or
 * their account pays us what it costs, in a transfer that takes the restore along in the same transaction, so that we
 * pay only when we are paid. Which entries are archived is read from the ledger each time: a restore that has landed is
 * never charged or sent again.
 */
import { Address, Operation, rpc, SorobanDataBuilder, Transaction, TransactionBuilder, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import { readContract, restoreCost, stillArchived, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { signingContext, type Approval, type Approvals, type SponsorFactory } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { conservativeRate, mulDivCeil, STROOPS_PER_XLM, type FeeConfig, type PriceSource } from "@sync-stellar/payments";
import { USDC, XLM } from "@sync-stellar/registry";
import { WAKE_MAX_STROOPS, type SubmitSignatureRequest, type WakePayment, type WakeQuote, type WakeWallet, type WakeWalletResult } from "@sync-stellar/schemas";
import { sponsorRefusal } from "../errors.ts";

/**
 * Above the restore itself, for the passkey transfer that carries it. Its fee has to be fixed before the member signs:
 * on testnet the two together declared 610,233 stroops where the restore alone was 65,928 (30 December 2026), and this
 * leaves about a fifth over that. The network charges less than is declared (437,481 then); the rest stays with the fee
 * payer, since what will be charged is not known when the member signs.
 */
const PAYMENT_EXTRA_STROOPS = 650_000n;
/** The operation kind of a member's payment for a restore. Only `submitPayment` here may send it. */
export const WAKE_PAYMENT = "WAKE_PAYMENT";
const TIME_SECONDS = 300;
/** How far a wallet's clock may put the end of its restore beyond what was asked for. */
const CLOCK_SECONDS = 60;
/** A time limit is judged by the ledger's clock and a node can lag behind it: a try is held back this long past its end. */
const LATE_SECONDS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WakePort {
  quote(userId: string, operationId: string): Promise<WakeQuote>;
  wallet(userId: string, operationId: string): Promise<WakeWallet>;
  submitWallet(userId: string, operationId: string, transaction: string): Promise<WakeWalletResult>;
  pay(userId: string, operationId: string): Promise<WakePayment>;
  submitPayment(userId: string, sessionId: string, paymentId: string, signature: SubmitSignatureRequest): Promise<WakeWalletResult>;
}

const off = (): never => { throw new Refusal("CAPABILITY_UNAVAILABLE"); };
export const offWake: WakePort = { quote: async () => off(), wallet: async () => off(), submitWallet: async () => off(), pay: async () => off(), submitPayment: async () => off() };

export interface WakeDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly origin: string;
  readonly approvals: Approvals;
  readonly sponsorFor: SponsorFactory;
  /** An account that exists, for simulating a restore before a member's wallet is chosen. */
  readonly anyAccount: string;
  /** Where a member's payment for a restore goes: our fee payer, which is who pays the network for it. */
  readonly recipient: string;
  /** For a member who holds USDC and too little XLM: how the cost is converted, the same way a payment's fee is. */
  /** USDC goes where a payment's fee in USDC goes, which holds that coin; the fee payer has no line to receive it. */
  readonly usdc: { readonly prices: PriceSource; readonly fees: FeeConfig; readonly recipient: string };
}

export function createWake(deps: WakeDeps): WakePort {
  const { pool, client, approvals, sponsorFor, origin, recipient } = deps;
  const passphrase = client.network.passphrase;

  const balanceOf = async (token: string, holder: string): Promise<bigint> =>
    BigInt((await readContract(client, token, "balance", [new Address(holder).toScVal()], { archived: true })).value as bigint);

  /** XLM if the account holds enough, else USDC at the rate a payment's fee would use. */
  async function payWith(account: string, stroops: bigint): Promise<{ token: string; asset: "XLM" | "USDC"; atoms: bigint; to: string }> {
    const xlm = await balanceOf(XLM.contract, account);
    if (xlm >= stroops) return { token: XLM.contract, asset: "XLM", atoms: stroops, to: recipient };
    const usdc = await balanceOf(USDC.contract, account);
    if (usdc > 0n) {
      const now = Math.floor(Date.now() / 1000);
      const atoms = mulDivCeil(stroops, conservativeRate(await deps.usdc.prices.observe(), deps.usdc.fees, now), STROOPS_PER_XLM);
      if (usdc >= atoms) return { token: USDC.contract, asset: "USDC", atoms, to: deps.usdc.recipient };
    }
    // How much more XLM it needs, so the member can be told.
    throw new Refusal("NOT_ENOUGH_FUNDS", { field: (stroops - xlm).toString() });
  }

  /** The entries the member's own refused call said were archived, and which of them still are. */
  async function asleep(userId: string, operationId: string): Promise<xdr.LedgerKey[]> {
    // Somebody else's operation, or none, is not found; one of one's own that met nothing archived has nothing to wake.
    // A send from the member's own account is a step of theirs too, kept in its own table. A step towards another chain is
    // known by what was sent for it, which is filed under the member's own name.
    if (!UUID.test(operationId) || !(await pool.query(
      `SELECT 1 FROM operations WHERE id = $1 AND user_id = $2 UNION ALL SELECT 1 FROM account_sends WHERE id = $1 AND user_id = $2
       UNION ALL SELECT 1 FROM executions WHERE action_key = $3`, [operationId, userId, `sponsor:${userId}:${operationId}`])).rows[0]) {
      throw new Refusal("RESOURCE_NOT_FOUND");
    }
    const { rows } = await pool.query<{ keys: unknown }>(
      `SELECT effect -> 'keys' AS keys FROM executions WHERE action_key IN ($1, $1 || ':exit') AND denial_code = 'RESTORE_NEEDED'
        ORDER BY updated_at DESC LIMIT 1`, [`sponsor:${userId}:${operationId}`]);
    const keys = rows[0]?.keys;
    if (!Array.isArray(keys) || !keys.length) return [];
    return stillArchived(await client.rpc(), keys.map((k) => xdr.LedgerKey.fromXdr(String(k), "base64")));
  }

  /**
   * A payment or a restore of this member's that was sent, or may have been, and can still land. Until the ledger has
   * answered for it, or its time has run out, nothing more is paid or sent. Returns its hash.
   */
  async function onItsWay(userId: string, except = ""): Promise<string | null> {
    const paid = (await pool.query<{ tx_hash: string }>(
      `SELECT e.tx_hash FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id::text || ':' || o.id::text
        WHERE o.user_id = $1 AND o.kind = $2 AND o.id::text <> $3 AND e.state IN ('SIGNED_PERSISTED', 'SUBMITTED', 'UNKNOWN')
          AND e.valid_until > now() - make_interval(secs => $4) AND e.tx_hash IS NOT NULL`, [userId, WAKE_PAYMENT, except, LATE_SECONDS])).rows[0];
    if (paid) return paid.tx_hash;
    const { rows } = await pool.query<{ tx_hash: string }>("SELECT tx_hash FROM wake_sends WHERE user_id = $1 AND until > now() - make_interval(secs => $3) AND tx_hash <> $2", [userId, except, LATE_SECONDS]);
    for (const row of rows) {
      if ((await (await client.rpc()).getTransaction(row.tx_hash)).status === "NOT_FOUND") return row.tx_hash;
    }
    return null;
  }

  const walletOf = async (userId: string): Promise<string | null> => (await pool.query<{ address: string }>(
    "SELECT address FROM wallet_bindings WHERE user_id = $1 AND kind = 'CLASSIC_G' AND status = 'VERIFIED' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", [userId])).rows[0]?.address ?? null;
  const accountOf = async (userId: string): Promise<string | null> =>
    (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account ?? null;
  const base64 = (keys: readonly xdr.LedgerKey[]) => keys.map((k) => k.toXdr("base64"));

  async function cost(keys: readonly xdr.LedgerKey[], source: string): Promise<bigint> {
    const total = (await restoreCost(await client.rpc(), source, passphrase, keys)).fee + 100n;
    if (total > WAKE_MAX_STROOPS) throw new Refusal("FEE_CEILING_EXCEEDED");
    return total;
  }
  const least = (a: bigint, b: bigint) => (a < b ? a : b);

  return {
    async quote(userId, operationId) {
      const keys = await asleep(userId, operationId);
      const [wallet, account, pending] = await Promise.all([walletOf(userId), accountOf(userId), onItsWay(userId)]);
      const about = keys.length ? await cost(keys, wallet ?? deps.anyAccount) : 0n;
      return {
        needed: keys.length > 0, aboutStroops: about.toString(), accountStroops: (about ? about + PAYMENT_EXTRA_STROOPS : 0n).toString(), maxStroops: WAKE_MAX_STROOPS.toString(), keys: base64(keys), wallet,
        passkey: account !== null, pending: keys.length ? pending : null,
        accountStroopsHeld: account && keys.length ? (await balanceOf(XLM.contract, account)).toString() : "0",
      };
    },

    async wallet(userId, operationId) {
      const keys = await asleep(userId, operationId);
      if (!keys.length) throw new Refusal("NOTHING_TO_WAKE");
      if (await onItsWay(userId)) throw new Refusal("WAKE_PENDING");
      const source = await walletOf(userId);
      if (!source) throw new Refusal("NOT_DEPLOYED");
      const server = await client.rpc();
      const tx = new TransactionBuilder(await server.getAccount(source), { fee: "100", networkPassphrase: passphrase })
        .addOperation(Operation.restoreFootprint({})).setSorobanData(new SorobanDataBuilder().setReadWrite(keys).build()).setTimeout(TIME_SECONDS).build();
      const simulated = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(simulated)) throw new Refusal("SIMULATION_FAILED");
      const built = rpc.assembleTransaction(tx, simulated).build();
      const fee = BigInt(built.fee);
      if (fee > WAKE_MAX_STROOPS) throw new Refusal("FEE_CEILING_EXCEEDED");
      return { transaction: built.toXdr(), keys: base64(keys), aboutStroops: least(fee, WAKE_MAX_STROOPS).toString(), maxStroops: WAKE_MAX_STROOPS.toString() };
    },

    async submitWallet(userId, operationId, transaction) {
      const keys = await asleep(userId, operationId);
      if (!keys.length) return { status: "AWAKE", txHash: null };
      let tx: ReturnType<typeof TransactionBuilder.fromXdr>;
      try { tx = TransactionBuilder.fromXdr(transaction, passphrase); }
      catch { throw new Refusal("REQUEST_INVALID", { field: "transaction" }); }
      const mine = await walletOf(userId);
      // Only the member's own restore of these entries is relayed: nothing else is sent for anyone.
      const envelope = tx.toEnvelope();
      const data = envelope.type === "envelopeTypeTx" && envelope.v1.tx.ext.type === "sorobanData" ? envelope.v1.tx.ext.sorobanData : null;
      const asked = new Set(base64(keys));
      if (!(tx instanceof Transaction) || !data || tx.source !== mine || tx.operations.length !== 1 || tx.operations[0]!.type !== "restoreFootprint"
        || tx.operations[0]!.source !== undefined || data.resources.footprint.readOnly.length !== 0
        || !data.resources.footprint.readWrite.every((k) => asked.has(k.toXdr("base64"))) || BigInt(tx.fee) > WAKE_MAX_STROOPS || tx.signatures.length === 0) {
        throw new Refusal("REQUEST_INVALID", { field: "transaction" });
      }
      // The end of its time is how long nothing else is sent: without one, or with a far one, that could not be known.
      const until = Number(tx.timeBounds?.maxTime ?? 0);
      if (until <= 0 || until > Math.floor(Date.now() / 1000) + TIME_SECONDS + CLOCK_SECONDS) throw new Refusal("REQUEST_INVALID", { field: "transaction" });
      const server = await client.rpc();
      const txHash = Buffer.from(tx.hash()).toString("hex");
      if (await onItsWay(userId, txHash)) throw new Refusal("WAKE_PENDING");
      // Noted before it is sent. Bytes that were noted before are only looked up.
      const noted = await pool.query("INSERT INTO wake_sends (tx_hash, user_id, until) VALUES ($1, $2, to_timestamp($3)) ON CONFLICT DO NOTHING",
        [txHash, userId, until]);
      if (noted.rowCount) {
        const sent = await server.sendTransaction(tx);
        // Refused at the door. That is only the end of it if the ledger has no such transaction and its sequence number
        // is still unused: a used one may be this very restore, landed and not yet seen.
        if (sent.status === "ERROR" && (await server.getTransaction(txHash)).status === "NOT_FOUND"
          && BigInt((await server.getAccount(tx.source)).sequenceNumber()) < BigInt(tx.sequence)) {
          await pool.query("DELETE FROM wake_sends WHERE tx_hash = $1", [txHash]);
          return { status: "FAILED", txHash };
        }
      }
      for (let i = 0; i < 10; i++) {
        const found = await server.getTransaction(txHash);
        if (found.status !== "NOT_FOUND") return { status: found.status === "SUCCESS" ? "AWAKE" : "FAILED", txHash };
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      // Not seen yet. Asking again reads the ledger; the same signed bytes cannot be applied twice.
      return { status: "PENDING", txHash };
    },

    async pay(userId, operationId) {
      const keys = await asleep(userId, operationId);
      if (!keys.length) throw new Refusal("NOTHING_TO_WAKE");
      if (await onItsWay(userId)) throw new Refusal("WAKE_PENDING");
      const credential = await approvals.choose(userId, undefined);
      const account = await accountOf(userId);
      if (!credential || !account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      const amount = (await cost(keys, deps.anyAccount)) + PAYMENT_EXTRA_STROOPS;
      if (amount > WAKE_MAX_STROOPS) throw new Refusal("FEE_CEILING_EXCEEDED");
      const pay = await payWith(account, amount);
      const approval = await approvals.prepare({
        userId, credentialId: credential.credentialId, contract: pay.token, fn: "transfer",
        args: [new Address(account).toScVal(), new Address(pay.to).toScVal(), new XdrLargeInt("i128", pay.atoms).toScVal()],
      }, origin);
      // Filed under the group of the step that was refused, if it has one; account-change checks leave its kind out.
      await pool.query(
        `INSERT INTO operations (id, user_id, group_id, kind, approval, subject)
         VALUES ($1, $2, (SELECT group_id FROM operations WHERE id = $6 AND user_id = $2), $3, $4, $5)`,
        [approval.challengeId, userId, WAKE_PAYMENT, JSON.stringify(approval), JSON.stringify({ keys: base64(keys), amount: amount.toString(), token: pay.token }), operationId]);
      return {
        operationId: approval.challengeId, payStroops: amount.toString(), payAsset: pay.asset, payAtoms: pay.atoms.toString(), maxStroops: WAKE_MAX_STROOPS.toString(), recipient: pay.to, keys: base64(keys),
        signingPayload: Buffer.from(approval.authDigest, "hex").toString("base64url"), credentialId: credential.credentialId,
        ...signingContext(approval), expiresAt: approval.expiresAt,
      };
    },

    async submitPayment(userId, sessionId, paymentId, signature) {
      if (!UUID.test(paymentId)) throw new Refusal("RESOURCE_NOT_FOUND");
      const { rows } = await pool.query<{ approval: Approval; subject: string }>(
        "SELECT approval, subject FROM operations WHERE id = $1 AND user_id = $2 AND kind = $3", [paymentId, userId, WAKE_PAYMENT]);
      if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
      const wake = JSON.parse(rows[0].subject) as { keys: string[]; amount: string; token: string };
      if (BigInt(wake.amount) > WAKE_MAX_STROOPS) throw new Refusal("FEE_CEILING_EXCEEDED");
      if (await onItsWay(userId, paymentId)) throw new Refusal("WAKE_PENDING");
      const signed = await approvals.complete(rows[0].approval, signature, { userId, origin });
      // Two payments at once cannot both charge: they are sent from one account, one after the other, and the second
      // finds nothing left to wake.
      try {
        const record = await sponsorFor([{ contract: wake.token, fn: "transfer" }]).sponsor({
          sessionId, accountId: userId, requestKey: signed.requestKey, contract: signed.contract, fn: signed.fn, args: signed.args, auth: signed.auth,
          wake: { keys: wake.keys, paidStroops: BigInt(wake.amount) },
        });
        const status = record.state === "CONFIRMED" || record.state === "RECONCILED" ? "AWAKE" : record.state === "FAILED" ? "FAILED" : "PENDING";
        return { status, txHash: record.txHash };
      } catch (error) {
        // Woken meanwhile, perhaps by another member: nothing was sent and nothing is charged.
        if (error instanceof Refusal && error.code === "NOTHING_TO_WAKE") return { status: "AWAKE", txHash: null };
        throw sponsorRefusal(error);
      }
    },
  };
}
