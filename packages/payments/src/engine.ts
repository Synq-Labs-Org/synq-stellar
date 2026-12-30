/**
 * The payment engine. It owns the intent's state; sending is the existing pipeline over the `executions` table, one row
 * per intent, so signed bytes are stored before they are sent, sent once, and afterwards only looked up by hash.
 *
 * Signed entries are not secret and a failed transaction does not use them up, so our own row is not the whole story:
 * the router's receipt for the payer and intent ID is read as well. CONFIRMED needs a successful transaction whose
 * transfers are exactly the intent's, or an operator with that receipt. Nothing is closed, and no second approval of the
 * same payment is asked, until the ledger has passed the entry's last one with no receipt.
 */
import { randomBytes } from "node:crypto";
import { Account, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  assertExactAuth, createPipeline, credentialsOf, decodeAuth, ledgerMs, outcome, safeDiagnostic, toWire, together,
  type ActionRequest, type ChainClient, type Checkpoint, type EnvelopeSigner, type ExecutionRecord, type PipelineDeps, widenSimulation,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { createExecutionStore, signedBytesCipher, withTransaction, type Pool, type SignedBytesCipher } from "@sync-stellar/ledger";
import { screenRequest } from "@sync-stellar/sponsor";
import type pg from "pg";
import {
  checkAuthorisation, compareWithSimulation, contextsOf, effectsMatch, expectedTransfers, requestHashOf, signedSummary, toExpectedAuth, toScVal,
  type Authorisation, type Observation, type RouterPort,
} from "./authorisation.ts";
import { readReservation, reserve, settle, type Budgets } from "./budget.ts";
import { authRent } from "./auth-rent.ts";
import { quoteFee, quoteHash, type FeeConfig, type FeeQuote, type PriceObservation } from "./fees.ts";
import { authNonce, decodeIntent, effectHash, encodeIntent, idempotencyKeySchema, intentHash, isSwap, parseTerms, termsHash, type PaymentIntent, type IntentTerms, type Terms } from "./intent.ts";
import { SWAP_ROUTE, type SwapPort } from "./swap-contract.ts";
import { withinSwapBounds } from "./swap-effects.ts";
import { requireRoute, type RouteId, type RoutingFacts } from "./routing.ts";
import { isEnded, type IntentState } from "./states.ts";

export interface Directory {
  /** What the server knows about these parties for this member. Read afresh each time. */
  facts(userId: string, terms: Terms): Promise<Omit<RoutingFacts, "networkId" | "router" | "accountFactory">>;
}
export interface PriceSource { observe(): Promise<readonly PriceObservation[]> }
export interface ReceiptSource {
  /** The token transfers and result of a successful transaction. Throws when it cannot read them. */
  observe(input: { txHash: string; ledger: number; returnValue: string | null; receipt?: rpc.Api.GetSuccessfulTransactionResponse }): Promise<Observation>;
  /**
   * The receipt the intent's router (`intent.route.contract`) holds under its payer and ID, read from current state, so
   * no history is needed; an archived one is not absent. `asOfLedger` is the ledger of that read. `txHash` is the
   * transaction that wrote it, from events, or null when the node no longer has them. Throws when it cannot tell.
   */
  lookup(intent: PaymentIntent): Promise<{
    asOfLedger: number;
    receipt: { request: string; ledger: number; sharesAtoms: string } | null;
    txHash: string | null;
  }>;
}
/** The acting member's smart account, verified by a read made now. `@sync-stellar/identity` account bindings. */
export interface AccountCheck { requireVerified(userId: string): Promise<string> }
/** A linked outside wallet of the member, still linked and its key still enough. `@sync-stellar/identity` wallet links. */
export interface WalletCheck { requireFundingSource(userId: string, address: string): Promise<unknown> }

/** Refusals that mean a check could not be made, not that it failed: the payment is left as it was. */
const TRANSIENT = ["READ_UNAVAILABLE", "READ_BEHIND", "LEDGER_UNREADABLE"];
/** Refusals that mean the payment may not be made as quoted. */
const INELIGIBLE = [
  "NO_ROUTE", "ROUTE_NOT_AVAILABLE", "ROUTE_CHANGED", "ACCOUNT_NOT_VERIFIED", "MEMBER_ACCOUNT_MISSING", "RESOURCE_NOT_FOUND", "WALLET_UNSUPPORTED",
  "PAYER_NOT_VERIFIED", "PAYEE_CANNOT_RETURN", "REQUEST_NOT_PAYABLE", "SWAP_NOT_ELIGIBLE",
];

/**
 * Whether a payment made for a request may still be approved or sent. Asked before both, and never when only finding out
 * what became of one: a request that ends does not stop a payment already on its way from being followed.
 */
export interface RequestCheck { assertMayApprove(userId: string, intentId: string, reference: string | null): Promise<void> }

export type EngineCheckpoint = Checkpoint | "after_reserve" | "after_authorise" | "before_sync";

export interface EngineDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly epoch: string;
  /** Null until the router contract is deployed and pinned: every relayed route is then refused. */
  readonly router: RouterPort | null;
  /**
   * Given, this engine handles swaps and nothing else; not given, it never sees one. The same states, approvals and
   * reconciliation serve both.
   */
  readonly swap?: SwapPort;
  /** Fee source of payments only. */
  readonly relayer: EnvelopeSigner;
  /**
   * The accounts that pay for exits and safety calls. The relayer must be none of them: a payment whose outcome is
   * unknown holds its account's next sequence number, and its fees come out of its account's balance.
   */
  readonly reservedSources: readonly string[];
  readonly directory: Directory;
  readonly prices: PriceSource;
  readonly receipts: ReceiptSource;
  readonly accounts: AccountCheck;
  readonly wallets: WalletCheck;
  readonly requests?: RequestCheck;
  readonly fees: FeeConfig;
  readonly budgets: Budgets;
  /** Both off unless turned on. Off stops new writes; reading and reconciling go on. */
  readonly flags?: { readonly engine?: boolean; readonly relayed?: boolean };
  readonly cipher?: SignedBytesCipher | null;
  readonly poll?: PipelineDeps["poll"];
  /** Fault injection: a throw here behaves like the process dying at that point. */
  readonly checkpoint?: (point: EngineCheckpoint) => void;
}

export interface IntentView {
  readonly id: string;
  readonly userId: string;
  readonly state: IntentState;
  readonly version: number;
  readonly reason: string | null;
  readonly terms: Terms;
  readonly intent: PaymentIntent | null;
  readonly intentHash: string | null;
  readonly quote: FeeQuote | null;
  readonly txHash: string | null;
  /** Whether nothing can change any more. An ended intent that is not closed may still turn out to have happened. */
  readonly closed: boolean;
}

export interface SigningRequest {
  readonly intent: PaymentIntent;
  readonly intentHash: string;
  readonly authorisation: Authorisation;
  /** One unsigned entry per signer, as the simulation recorded them, to be signed up to `signatureExpirationLedger`. */
  readonly entries: readonly string[];
  readonly signatureExpirationLedger: number;
  /** Per signer, how many times its account's rule ID is sent. */
  readonly signers: readonly { readonly address: string; readonly contexts: number }[];
  /** For the approval screen: what the signature covers, and what it does not, which must be labelled so. */
  readonly shown: { readonly signed: Readonly<Record<string, string>>; readonly notSigned: Readonly<Record<string, string>> };
}

export interface Resolution {
  readonly outcome: "CONFIRMED" | "FAILED";
  readonly operator: string;
  readonly evidence: string;
}

interface Row {
  id: string; user_id: string; idempotency_key: string; state: IntentState; version: number; reason: string | null; terms: IntentTerms; terms_hash: string;
  intent: string | null; intent_hash: string | null; quote: FeeQuote | null; expires_at: Date | null; tx_hash: string | null; closed_at: Date | null;
}
type Witness = Awaited<ReturnType<ReceiptSource["lookup"]>>;

/** Time left that an approval or a send needs. */
const MARGIN_SECONDS = 15;
const ENVELOPE_TTL_SECONDS = 120;
/** What the pipeline bids for inclusion on top of the resource fee. */
const INCLUSION_STROOPS = 1000n;
/** Execution states in which nothing was signed by the relayer, let alone sent. */
const UNSIGNED = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];
const EXPIRY_CODES = ["EXPIRED", "AUTH_EXPIRED", "EXPIRED_UNSENT", "EXPIRED_NOT_INCLUDED"];
const ASSET_CONTRACTS = [USDC, XLM].map((asset) => requireAsset(asset.id).contract);
export const actionKeyOf = (intentId: string) => `payment:${intentId}`;
/**
 * A receipt is kept for about 120,000 ledgers. This far past an entry's last one, not finding it no longer proves that it
 * was never written, so an operator decides.
 */
const RECEIPT_HORIZON_LEDGERS = 100_000;
/** Why `weigh` left an intent unknown. Our own transaction failing answers none of these: another one may have paid. */
const FROM_THE_LEDGER = ["RECORDED_ON_CHAIN", "RECEIPT_MISMATCH", "EFFECT_MISMATCH", "TOO_OLD_TO_CHECK"];

/**
 * Whether a member may be told that nothing moved: nothing was ever handed out to sign, or the ledger has since shown
 * that nothing handed out can still land. Anything else is still being checked.
 */
export const nothingCanLand = (intent: Pick<IntentView, "state" | "closed">): boolean =>
  intent.state === "DRAFT" || intent.state === "QUOTED" || (intent.closed && intent.state !== "CONFIRMED");

export function createPaymentEngine(deps: EngineDeps) {
  const { pool, client, relayer, router, swap } = deps;
  const swaps = swap !== undefined;
  if (deps.reservedSources.includes(relayer.publicKey)) throw new Refusal("RELAYER_PAYS_FOR_EXITS");
  if (router && (deps.fees.xlm.capAtoms > router.feeCeilings.XLM || deps.fees.usdc.capAtoms > router.feeCeilings.USDC)) throw new Refusal("FEE_CAP_ABOVE_CONTRACT");
  const cipher = deps.cipher === undefined ? signedBytesCipher() : deps.cipher;
  const store = createExecutionStore(pool, cipher);
  const networkId = client.network.networkId;
  const passphrase = client.network.passphrase;
  const hit = (point: EngineCheckpoint) => deps.checkpoint?.(point);
  // Closing a row needs none of its bytes, and must work when the key that sealed them is gone.
  const withoutBytes = createExecutionStore(pool, { open: () => "", seal: () => { throw new Error("nothing is sealed here"); } });

  const writable = () => {
    if (!deps.flags?.engine) throw new Refusal("PAYMENTS_DISABLED");
  };
  /** The contract an intent of this engine calls. */
  const routerPort = () => {
    const port = swap ?? router;
    if (!port) throw new Refusal("ROUTER_NOT_DEPLOYED");
    return port;
  };
  const receipts = swap ?? deps.receipts;
  /** The ledger's clock and number: a node can lag behind them, never run ahead. */
  const chainNow = async () => {
    const latest = await (await client.rpc()).getLatestLedger().catch(() => null);
    const now = Number(latest?.closeTime);
    if (!latest || !Number.isSafeInteger(latest.sequence) || !Number.isSafeInteger(now)) throw new Refusal("LEDGER_UNREADABLE");
    return { now, ledger: latest.sequence };
  };

  async function load(id: string, userId?: string): Promise<Row> {
    const { rows } = await pool.query<Row>("SELECT * FROM payment_intents WHERE id = $1 AND network_id = $2 AND (terms->>'kind' = 'SWAP') = $3", [id, networkId, swaps]);
    // Somebody else's intent does not exist for this caller.
    if (!rows[0] || (userId !== undefined && rows[0].user_id !== userId)) throw new Refusal("INTENT_NOT_FOUND");
    return rows[0];
  }

  function sealedIntent(row: Row): { intent: PaymentIntent; hash: string } {
    if (!row.intent) throw new Refusal("INTENT_NOT_QUOTED", { state: row.state });
    const intent = decodeIntent(row.intent);
    const hash = intentHash(intent);
    const own = intent.intentId === row.id && intent.actorUserId === row.user_id && intent.network.id === networkId;
    if (hash !== row.intent_hash || !own) throw new Refusal("INTENT_CORRUPT");
    return { intent, hash };
  }

  const view = (row: Row): IntentView => ({
    id: row.id, userId: row.user_id, state: row.state, version: row.version, reason: row.reason,
    // An engine for swaps holds swap terms; what reads a view's terms reads payments, so a swap's caller narrows them itself.
    terms: row.terms as Terms,
    intent: row.intent ? sealedIntent(row).intent : null, intentHash: row.intent_hash, quote: row.quote, txHash: row.tx_hash,
    closed: row.closed_at !== null,
  });

  interface Patch { reason?: string | null; txHash?: string | null; networkFee?: bigint; neverSent?: boolean }

  /** One edge, by compare and swap on the version. Ending an intent settles what was held for it, in the same transaction. */
  async function move(db: pg.PoolClient, row: Row, to: IntentState, patch: Patch = {}): Promise<Row> {
    // Closed with the edge only where nothing was ever handed out to sign, or the payment is proven.
    const { rows } = await db.query<Row>(
      `UPDATE payment_intents SET state = $3, version = version + 1, reason = $4, tx_hash = COALESCE($5, tx_hash), updated_at = now(),
         closed_at = CASE WHEN $3 = 'CONFIRMED' OR ($3 IN ('FAILED','EXPIRED','CANCELLED')
           AND NOT EXISTS (SELECT 1 FROM payment_authorisations WHERE intent_id = $1)) THEN now() END
       WHERE id = $1 AND version = $2 RETURNING *`,
      [row.id, row.version, to, patch.reason ?? null, patch.txHash ?? null]);
    if (!rows[0]) throw new Refusal("STALE_INTENT");
    // A transaction that failed or was refused keeps its place in the person's daily count; only what was called off gives it back.
    if (isEnded(to)) await settle(db, row.id, patch.networkFee ?? 0n, (patch.neverSent ?? true) && (to === "EXPIRED" || to === "CANCELLED"));
    return rows[0];
  }
  const moveNow = (row: Row, to: IntentState, patch?: Patch) => withTransaction(pool, (db) => move(db, row, to, patch));

  /** The member's own account or linked wallet must still be theirs, and the route and receiving address what they were. */
  async function routed(userId: string, terms: IntentTerms) {
    if ((terms.kind === "SWAP") !== swaps) throw new Refusal("INTENT_TERMS_INVALID", { field: "kind" });
    if (terms.kind === "SWAP") {
      // The member's own verified account, paying itself, and the pool, prices and flag as they are now.
      if (terms.recipient.address !== terms.payer.address) throw new Refusal("PAYER_NOT_VERIFIED");
      // The account and the market do not depend on each other. Both are read now; the account is judged first.
      const [account, market] = await Promise.all([outcome(deps.accounts.requireVerified(userId)), outcome(swap!.check(userId, terms))]);
      if (account() !== terms.payer.address) throw new Refusal("PAYER_NOT_VERIFIED");
      market();
      return SWAP_ROUTE;
    }
    // An account that does not exist yet has nothing to verify: routing requires that there is none.
    if (terms.kind !== "CREATE_AND_PAY") {
      const payer = "member" in terms ? terms.member.address : terms.payer.kind === "CONTRACT_C" ? terms.payer.address : null;
      if (payer && await deps.accounts.requireVerified(userId) !== payer) throw new Refusal("PAYER_NOT_VERIFIED");
      if (terms.payer.kind === "CLASSIC_G") await deps.wallets.requireFundingSource(userId, terms.payer.address);
    }
    // The router, the factory, the tokens and the accounts paid as fees: none of them can give a payment back.
    const own = [router?.contract, router?.accountFactory, router?.feeRecipient, relayer.publicKey, ...deps.reservedSources, ...ASSET_CONTRACTS];
    if ((terms.kind === "PAYMENT" || terms.kind === "CREATE_AND_PAY") && own.includes(terms.recipient.address)) throw new Refusal("PAYEE_CANNOT_RETURN");
    const facts = await deps.directory.facts(userId, terms);
    return requireRoute(terms, { ...facts, networkId, router: router?.contract ?? null, accountFactory: router?.accountFactory ?? null }, { relayed: deps.flags?.relayed === true });
  }

  /** Throws unless the payment may still be made as quoted. */
  async function eligible(row: Row, intent: PaymentIntent) {
    await deps.requests?.assertMayApprove(row.user_id, row.id, "reference" in intent.terms ? intent.terms.reference : null);
    if (await routed(row.user_id, intent.terms) !== intent.route.id) throw new Refusal("ROUTE_CHANGED");
  }
  const reasonOf = (error: Refusal) => error.detail.reasons ?? error.code;

  /** As {@link eligible}, before an approval: if not, the intent is over. */
  async function stillRouted(row: Row, checked: () => void) {
    try {
      checked();
    } catch (error) {
      if (error instanceof Refusal && INELIGIBLE.includes(error.code)) await moveNow(row, "CANCELLED", { reason: reasonOf(error) });
      throw error;
    }
  }

  // ---- What the ledger says ----

  const issued = async (id: string) =>
    (await pool.query<{ request_hash: string }>("SELECT request_hash FROM payment_authorisations WHERE intent_id = $1", [id])).rows[0] ?? null;

  /** The router's receipt as of a ledger that is not ahead of the chain's latest. */
  async function witness(intent: PaymentIntent): Promise<Witness> {
    const [{ ledger }, seen] = await together([chainNow(), receipts.lookup(intent).catch(() => null)]);
    if (!seen || !Number.isSafeInteger(seen.asOfLedger)) throw new Refusal("LEDGER_UNREADABLE");
    return { ...seen, asOfLedger: Math.min(ledger, seen.asOfLedger) };
  }

  /** Read without opening any signed bytes, so that it answers when the key that sealed them is gone. */
  async function ours(id: string) {
    const { rows } = await pool.query<{ id: string; version: number; state: string; denial_code: string | null; attempts: number; fee: string | null }>(
      "SELECT id, version, state, denial_code, attempts, effect->>'feeCharged' AS fee FROM executions WHERE action_key = $1", [actionKeyOf(id)]);
    return rows[0] ?? null;
  }

  /** What to count as spent: nothing on proof that nothing was sent, what was charged if known, else all that is held. */
  async function spent(id: string): Promise<{ networkFee: bigint; neverSent: boolean }> {
    const row = await ours(id);
    const unsent = !row || row.attempts === 0 || (row.state === "FAILED" && ["EXPIRED_NOT_INCLUDED", "SUBMIT_REJECTED"].includes(row.denial_code ?? ""));
    if (unsent) return { networkFee: 0n, neverSent: true };
    if (row.fee !== null) return { networkFee: BigInt(row.fee), neverSent: false };
    return { networkFee: (await readReservation(pool, id))?.stroops ?? 0n, neverSent: false };
  }

  async function proof(db: pg.PoolClient, intent: PaymentIntent, p: {
    proof: "TRANSACTION" | "ROUTER_RECEIPT"; txHash: string | null; ledger: number; networkFee: bigint; transfers: unknown;
  }) {
    await db.query(
      `INSERT INTO payment_receipts (intent_id, proof, tx_hash, ledger, network_fee_stroops, fee_asset_id, fee_atoms, transfers)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (intent_id) DO NOTHING`,
      [intent.intentId, p.proof, p.txHash, p.ledger, p.networkFee.toString(), intent.fee.assetId, intent.fee.atoms, JSON.stringify(p.transfers)]);
  }

  /** A deposit's router call returns its shares, which its receipt keeps; the others return nothing. */
  const returnedBy = (intent: PaymentIntent, receipt: { sharesAtoms: string }) =>
    "member" in intent.terms || isSwap(intent) ? nativeToScVal(BigInt(receipt.sharesAtoms), { type: "i128" }).toXdr("base64") : null;

  /** Brings an open intent in line with the router: paid, proven never payable, or still open. */
  async function weigh(id: string): Promise<IntentView> {
    const row = await load(id);
    const asked = row.closed_at ? null : await issued(id);
    if (!asked) return view(row);
    const { intent } = sealedIntent(row);
    const seen = await witness(intent);
    const unknown = async (reason: string, txHash: string | null = null) =>
      row.state === "UNKNOWN" ? view(row) : view(await moveNow(row, "UNKNOWN", { reason, txHash }));

    if (seen.receipt) {
      // Our own transaction could now only fail: stored bytes must not be sent by a later run.
      await withdraw(id, "PAID_ELSEWHERE");
      if (seen.receipt.request !== asked.request_hash) return unknown("RECEIPT_MISMATCH");
      if (!seen.txHash) return unknown("RECORDED_ON_CHAIN");
      const found = await receipts.observe({ txHash: seen.txHash, ledger: seen.receipt.ledger, returnValue: returnedBy(intent, seen.receipt) }).catch(() => null);
      if (!found) return unknown("RECORDED_ON_CHAIN", seen.txHash);
      if (!effectsMatch(intent, found)) return unknown("EFFECT_MISMATCH", seen.txHash);
      // Where it is our own send and its hash was not found a moment ago, it is asked once more: the lookup knows the
      // fee that was charged, and without it everything held would be counted against the sponsor.
      const own = await execution(id);
      if (own && own.txHash === seen.txHash && ["SUBMITTED", "UNKNOWN"].includes(own.state)) {
        await pipelineFor().reconcileById(own.id).catch(() => null);
        const synced = await sync(id);
        if (isEnded(synced.state)) return synced;
      }
      const charge = await spent(id);
      return view(await withTransaction(pool, async (db) => {
        await proof(db, intent, { proof: "TRANSACTION", txHash: seen.txHash, ledger: seen.receipt!.ledger, networkFee: charge.networkFee, transfers: found.transfers });
        return move(db, row, "CONFIRMED", { txHash: seen.txHash, ...charge });
      }));
    }

    if (seen.asOfLedger <= intent.expiresLedger) return view(row);
    // Our own transaction succeeded and the router kept nothing: the two cannot both be right.
    if (["CONFIRMED", "RECONCILED"].includes((await ours(id))?.state ?? "")) return view(row);
    if (seen.asOfLedger > intent.expiresLedger + RECEIPT_HORIZON_LEDGERS) return unknown("TOO_OLD_TO_CHECK");
    const close = (db: pg.Pool | pg.PoolClient, closing: Row) => db.query<Row>(
      "UPDATE payment_intents SET closed_at = now() WHERE id = $1 AND version = $2 AND closed_at IS NULL RETURNING *", [closing.id, closing.version]);
    if (isEnded(row.state)) return view((await close(pool, row)).rows[0] ?? await load(id));
    const charge = await spent(id);
    return view(await withTransaction(pool, async (db) => {
      const ended = await move(db, row, "EXPIRED", { reason: "NOT_RECORDED", ...charge });
      return (await close(db, ended)).rows[0] ?? ended;
    }));
  }

  /** {@link weigh}, where not being able to read or losing a race only means: not yet. */
  async function weighed(id: string): Promise<IntentView> {
    try {
      return await weigh(id);
    } catch (error) {
      if (!(error instanceof Refusal && [...TRANSIENT, "STALE_INTENT"].includes(error.code))) throw error;
      return view(await load(id));
    }
  }

  /**
   * Before an approval is asked: every earlier attempt at the same payment that was handed out to sign must be closed.
   * One that turns out to have been paid is said first, so that paying again is the person's choice.
   */
  async function settleEarlier(row: Row) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT i.id FROM payment_intents i JOIN payment_authorisations a ON a.intent_id = i.id
       WHERE i.user_id = $1 AND i.effect_hash = (SELECT effect_hash FROM payment_intents WHERE id = $2) AND i.id <> $2 AND i.closed_at IS NULL`,
      [row.user_id, row.id]);
    for (const earlier of rows) {
      if ((await weighed(earlier.id)).state === "CONFIRMED") throw new Refusal("EARLIER_ATTEMPT_PAID", { intentId: earlier.id });
    }
  }

  // ---- Before anything is signed ----

  /** `intentId` is for a service that must know it beforehand. Nothing a client sends ever chooses it. */
  async function create(userId: string, idempotencyKey: string, request: unknown, intentId?: string): Promise<IntentView> {
    writable();
    if (!idempotencyKeySchema.safeParse(idempotencyKey).success) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
    const terms = parseTerms(request);
    if (terms.networkId !== networkId) throw new Refusal("NETWORK_MISMATCH");
    if (intentId !== undefined && !/^[0-9a-f]{64}$/.test(intentId)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
    const hash = termsHash(terms);
    // No target: a taken ID is as much a conflict as a taken key, and neither may be an error of the database.
    await pool.query(
      `INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state) VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT')
       ON CONFLICT DO NOTHING`,
      [intentId ?? randomBytes(32).toString("hex"), userId, networkId, idempotencyKey, JSON.stringify(terms), hash, effectHash(terms)]);
    const { rows } = await pool.query<Row>("SELECT * FROM payment_intents WHERE user_id = $1 AND idempotency_key = $2", [userId, idempotencyKey]);
    // No row under this key: somebody has the ID. Whose, and what it holds, is not said.
    if (!rows[0] || rows[0].terms_hash !== hash || (intentId !== undefined && rows[0].id !== intentId)) throw new Refusal("IDEMPOTENCY_CONFLICT");
    return view(rows[0]!);
  }

  /** Seals the intent: route, exact fee and expiry. A quote is never replaced; a new one is a new intent. */
  async function quote(userId: string, id: string): Promise<IntentView> {
    writable();
    const row = await load(id, userId);
    if (row.state === "QUOTED") return view(row);
    if (row.state !== "DRAFT") throw new Refusal("INTENT_STATE", { state: row.state });
    const terms = parseTerms(row.terms);
    const [route, { now, ledger }] = await together([routed(userId, terms), chainNow()]);
    // The payer's own wallet would build, pay and send it, which is not built yet.
    if (route === "CLASSIC_SELF_PAID" || route === "STELLAR_SWAP" || route === "CROSS_CHAIN") throw new Refusal("ROUTE_EXECUTION_NOT_BUILT", { route });
    const port = routerPort();
    const mode = terms.feeMode as "XLM" | "USDC";
    // A swap's quote lives exactly as long as the terms the member will sign.
    const until = row.terms.kind === "SWAP" ? row.terms.swap.expiry : null;
    if (until !== null && until - now <= MARGIN_SECONDS) throw new Refusal("INTENT_EXPIRED");
    const [simulated, prices] = await together([
      deps.fees.simulated ? estimate(row, terms, route, mode, ledger) : Promise.resolve(undefined),
      mode === "USDC" ? deps.prices.observe() : Promise.resolve([]),
    ]);
    const fees = await feesNow();
    const fee = quoteFee({
      config: until !== null ? { ...fees, quoteTtlSeconds: until - now } : fees, routeId: route, mode, termsHash: row.terms_hash, maxFeeAtoms: terms.maxFeeAtoms, now, ledger,
      prices, ...(simulated ? { simulated } : {}),
    });
    const intent: PaymentIntent = {
      version: 1, intentId: row.id, actorUserId: userId, idempotencyKey: row.idempotency_key,
      network: { id: networkId, epoch: deps.epoch }, terms: terms as Terms, route: { id: route, contract: port.contract },
      fee: { mode, assetId: fee.assetId, atoms: fee.atoms, recipient: port.feeRecipient, quoteHash: quoteHash(fee) },
      expiresAt: fee.expiresAt, expiresLedger: fee.expiresLedger,
    };
    const encoded = encodeIntent(intent);
    const { rows } = await pool.query<Row>(
      `UPDATE payment_intents SET state = 'QUOTED', version = version + 1, intent = $3, intent_hash = $4, quote = $5,
         expires_at = to_timestamp($6::bigint), updated_at = now() WHERE id = $1 AND version = $2 RETURNING *`,
      [id, row.version, encoded, intentHash(intent), JSON.stringify(fee), intent.expiresAt]);
    // Another quote won: its terms are the intent.
    return view(rows[0] ?? await load(id, userId));
  }

  /** The fee settings with the network's own close time: `ledgerSeconds` in the settings is not used. */
  const feesNow = async () => ({ ...deps.fees, ledgerSeconds: (await ledgerMs(client)) / 1000 });

  /** The router call as the relayer would send it: without signatures to see what it asks, with them to see its cost. */
  async function trial(port: Pick<RouterPort, "contract">, call: Authorisation["call"], signed: readonly string[] = []) {
    const server = await client.rpc();
    // A simulation does not look at the sequence number, so none is read for it. The envelope that is sent gets its own.
    const tx = new TransactionBuilder(new Account(relayer.publicKey, "0"), { fee: "1000", networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({
        contract: port.contract, function: call.fn, args: call.args.map(toScVal),
        auth: signed.map((s) => xdr.SorobanAuthorizationEntry.fromXdr(s, "base64")),
      }))
      .setTimeout(ENVELOPE_TTL_SECONDS).build();
    const result = await server.simulateTransaction(tx, undefined, signed.length ? "enforce" : "record");
    if (rpc.Api.isSimulationError(result)) throw new Refusal("SIMULATION_FAILED", { error: safeDiagnostic(result.error) });
    if (rpc.Api.isSimulationRestore(result)) throw new Refusal("RESTORE_REQUIRED");
    // Priced as the pipeline will send it, with what a pool writes only once time has moved.
    return widenSimulation(server, result);
  }

  /** What a simulation's figure comes to as a bid. */
  const needed = (minResourceFee: string) => BigInt(minResourceFee) + INCLUSION_STROOPS;
  /** A payment whose signed simulation asked for more than its quote leaves that figure here, for the next quote. */
  const ROSE = "FEE_ROSE:";

  async function estimate(row: Row, terms: IntentTerms, route: RouteId | typeof SWAP_ROUTE, mode: "XLM" | "USDC", ledger: number) {
    const port = routerPort();
    // The fee's amount does not change what the call costs; the least fee stands in for it.
    const { ledgerSeconds } = await feesNow();
    const intent = {
      intentId: row.id, terms, route: { id: route, contract: port.contract }, expiresLedger: ledger + Math.ceil(deps.fees.quoteTtlSeconds / ledgerSeconds),
      fee: { mode, assetId: mode === "XLM" ? XLM.id : USDC.id, atoms: (mode === "XLM" ? deps.fees.xlm : deps.fees.usdc).floorAtoms.toString(), recipient: port.feeRecipient },
    } as PaymentIntent;
    // The simulation and each signer's rent are separate questions, asked at once.
    const window = Math.ceil(deps.fees.quoteTtlSeconds / ledgerSeconds);
    const [found, rents] = await together([
      trial(port, port.describe(intent).call),
      together([...new Set(port.describe(intent).entries.map((e) => e.signer))].map((signer) => authRent(client, relayer.publicKey, signer, window))),
    ]);
    // What the node prices without a signature leaves out what each account's own check may pay in rent.
    const rent = rents.reduce((sum, one) => sum + one, 0n);
    let bidStroops = needed(found.minResourceFee) + rent;
    let measurement = `simulated at ledger ${found.latestLedger}${rent ? `, with ${rent} of rent for the signer's own entries` : ""}`;
    const { rows } = await pool.query<{ reason: string }>(
      `SELECT reason FROM payment_intents WHERE user_id = $1 AND effect_hash = (SELECT effect_hash FROM payment_intents WHERE id = $2)
         AND reason LIKE $3 AND updated_at > now() - interval '1 hour'`, [row.user_id, row.id, `${ROSE}%`]);
    for (const earlier of rows) {
      const seen = BigInt(earlier.reason.slice(ROSE.length));
      if (seen > bidStroops) [bidStroops, measurement] = [seen, "simulated with an earlier approval of the same payment"];
    }
    return { bidStroops, measurement };
  }

  /** The cost is above what was quoted: the intent is over, and only a new quote can ask for more. */
  async function rose(row: Row, stroops: bigint): Promise<never> {
    await moveNow(row, "CANCELLED", { reason: `${ROSE}${stroops}` });
    throw new Refusal("STALE_INTENT", { field: "FEE_ROSE" });
  }

  async function simulated(
    authorisation: Authorisation, intent: PaymentIntent, row: Row, asked: () => Awaited<ReturnType<typeof trial>>,
  ): Promise<string[]> {
    const costStroops = BigInt(row.quote!.costStroops);
    const result = asked();
    // A first look only: the envelope itself is capped at what the quote covers.
    if (needed(result.minResourceFee) > costStroops) {
      if (deps.fees.simulated) await rose(row, needed(result.minResourceFee));
      throw new Refusal("FEE_BELOW_BID");
    }
    const entries = result.result?.auth ?? [];
    const different = compareWithSimulation(authorisation, entries, relayer.publicKey).filter((c) => c.result !== "MATCH");
    if (different.length || entries.some((e) => !credentialsOf(e))) {
      throw new Refusal("AUTH_MISMATCH", { entries: different.map((c) => `${c.signer}:${c.result}`).join(",") });
    }
    return entries.map((entry) => asAsked(entry, intent));
  }

  /** The recorded entry with the intent's own nonce and expiry: the two things the simulation chose. */
  function asAsked(entry: xdr.SorobanAuthorizationEntry, intent: PaymentIntent): string {
    const { address, signature } = credentialsOf(entry)!;
    const credentials = new xdr.SorobanAddressCredentials({ address, nonce: authNonce(intent.intentId), signature, signatureExpirationLedger: intent.expiresLedger });
    return new xdr.SorobanAuthorizationEntry({
      credentials: entry.credentials.type === "sorobanCredentialsAddressV2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials) : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
      rootInvocation: entry.rootInvocation,
    }).toXdr("base64");
  }

  type Target = Pick<RouterPort, "contract" | "feeRecipient" | "feeCeilings" | "describe">;
  function described(port: Target, intent: PaymentIntent): Authorisation {
    const authorisation = port.describe(intent);
    checkAuthorisation(intent, authorisation, port);
    return authorisation;
  }

  /** What an intent says that no signature covers. */
  function unsigned({ terms, expiresAt }: PaymentIntent): Record<string, string> {
    return {
      quoteExpiresAt: String(expiresAt), feeMode: terms.feeMode, recipientBindingVersion: String(terms.recipient.bindingVersion),
      ...("deposit" in terms ? { groupId: terms.deposit.groupId } : {}),
      ...("reference" in terms && terms.reference ? { reference: terms.reference } : {}),
    };
  }
  /** Too little time or no ledger left to approve or send in. */
  const over = (intent: PaymentIntent, chain: { now: number; ledger: number }) =>
    chain.now > intent.expiresAt - MARGIN_SECONDS || chain.ledger >= intent.expiresLedger;

  /** Checks the request against a simulation, holds the sponsor's fee, then asks. Asking again returns the same. */
  async function requestSignature(userId: string, id: string): Promise<SigningRequest> {
    writable();
    let row = await load(id, userId);
    if (row.state !== "QUOTED" && row.state !== "AWAITING_SIGNATURE") throw new Refusal("INTENT_STATE", { state: row.state });
    const { intent, hash } = sealedIntent(row);
    // The time, whether it may still be paid as quoted, and the simulation are read at once, and judged in that order.
    const [time, checked, asked] = await Promise.all([
      outcome(chainNow()),
      outcome(eligible(row, intent)),
      row.state === "QUOTED" ? outcome((async () => trial(routerPort(), described(routerPort(), intent).call))()) : Promise.resolve(null),
    ]);
    if (over(intent, time())) {
      await moveNow(row, "EXPIRED", { reason: "QUOTE_EXPIRED" });
      throw new Refusal("INTENT_EXPIRED");
    }
    await stillRouted(row, checked);
    const port = routerPort();
    const authorisation = described(port, intent);
    if (row.state === "QUOTED") {
      await settleEarlier(row);
      const entries = await simulated(authorisation, intent, row, asked!);
      try {
        await withTransaction(pool, async (db) => {
          row = await move(db, row, "AWAITING_SIGNATURE");
          // Whatever became of an earlier one, its entry may be signed and waiting until the ledger proves otherwise.
          const earlier = await db.query(
            `SELECT 1 FROM payment_intents i JOIN payment_authorisations a ON a.intent_id = i.id
             WHERE i.user_id = $1 AND i.effect_hash = (SELECT effect_hash FROM payment_intents WHERE id = $2) AND i.id <> $2
               AND i.state <> 'CONFIRMED' AND i.closed_at IS NULL`, [userId, id]);
          if (earlier.rowCount) throw new Refusal("PRIOR_ATTEMPT_UNRESOLVED");
          await reserve(db, {
            intentId: id, userId, routeId: intent.route.id, networkId,
            stroops: BigInt(row.quote!.costStroops), budgets: deps.budgets,
          });
          await db.query("INSERT INTO payment_authorisations (intent_id, unsigned_entries, request_hash) VALUES ($1, $2, $3)",
            [id, entries, requestHashOf(authorisation.call)]);
          hit("after_reserve");
        });
      } catch (error) {
        if ((error as { constraint?: string }).constraint === "payment_intents_in_flight") {
          // Ours by another call, or an earlier intent for the same payment.
          if ((await load(id, userId)).state !== "AWAITING_SIGNATURE") throw new Refusal("PRIOR_ATTEMPT_UNRESOLVED");
        } else if (!(error instanceof Refusal && error.code === "STALE_INTENT")) throw error;
        row = await load(id, userId);
        if (row.state !== "AWAITING_SIGNATURE") throw new Refusal("INTENT_STATE", { state: row.state });
      }
    }
    const { rows } = await pool.query<{ unsigned_entries: string[] }>("SELECT unsigned_entries FROM payment_authorisations WHERE intent_id = $1", [id]);
    return {
      intent, intentHash: hash, authorisation, entries: rows[0]!.unsigned_entries, signatureExpirationLedger: intent.expiresLedger,
      signers: authorisation.entries.map((e) => ({ address: e.signer, contexts: contextsOf(e.root) })),
      shown: { signed: signedSummary(authorisation.call), notSigned: unsigned(intent) },
    };
  }

  /**
   * Takes the signed entries. They must be the ones asked for: same signers, trees, nonces and expiry. `use` marks the
   * approvals that gave them as used, in the transaction that stores them: neither happens without the other.
   */
  async function authorise(userId: string, id: string, signed: readonly string[], use?: (db: pg.PoolClient) => Promise<void>): Promise<IntentView> {
    writable();
    const row = await load(id, userId);
    if (row.state !== "AWAITING_SIGNATURE") throw new Refusal("INTENT_STATE", { state: row.state });
    const { intent, hash } = sealedIntent(row);
    // Read at once, judged in this order. The signed entries go to no node until both have passed.
    const [time, checked] = await Promise.all([outcome(chainNow()), outcome(eligible(row, intent))]);
    if (over(intent, time())) {
      await moveNow(row, "EXPIRED", { reason: "QUOTE_EXPIRED" });
      throw new Refusal("INTENT_EXPIRED");
    }
    await stillRouted(row, checked);
    const port = routerPort();
    const authorisation = described(port, intent);
    const expected = toExpectedAuth(authorisation);
    const { rows } = await pool.query<{ unsigned_entries: string[] }>("SELECT unsigned_entries FROM payment_authorisations WHERE intent_id = $1", [id]);

    // The sponsor's own screening: an allowed call, address credentials that are signed, never the relayer's authority.
    const tokens = expectedTransfers(intent).map((t) => ({ contract: t.token, fn: "transfer", nestedOnly: true }));
    const vault = "member" in intent.terms ? [{ contract: intent.terms.recipient.address, fn: "deposit", nestedOnly: true }] : [];
    const none = { maxStroops: 0n, maxOperations: 0 };
    screenRequest(
      { allow: [{ contract: port.contract, fn: authorisation.call.fn }, ...tokens, ...vault], maxFeeStroops: 0n, perSession: none, perAccount: none, global: none },
      relayer.publicKey,
      { sessionId: "", accountId: "", requestKey: id, contract: port.contract, fn: authorisation.call.fn, args: [], auth: signed },
    );
    const entries = signed.map((s) => xdr.SorobanAuthorizationEntry.fromXdr(s, "base64"));
    assertExactAuth(entries, expected.map((a) => ({ address: a.address, invocation: toWire(a.invocation) })), relayer.publicKey);
    const asked = new Map(rows[0]!.unsigned_entries.map((s) => {
      const entry = xdr.SorobanAuthorizationEntry.fromXdr(s, "base64");
      return [decodeAuth(entry, relayer.publicKey).address, { type: entry.credentials.type, nonce: credentialsOf(entry)!.nonce }];
    }));
    for (const entry of entries) {
      const credentials = credentialsOf(entry)!;
      const wanted = asked.get(decodeAuth(entry, relayer.publicKey).address);
      if (!wanted || entry.credentials.type !== wanted.type || String(credentials.nonce) !== String(wanted.nonce)
        || credentials.signatureExpirationLedger !== intent.expiresLedger) throw new Refusal("SIGNER_ALTERED_ENTRY");
    }
    if (!cipher) throw new Refusal("ENV_INVALID", { invalid: "SIGNED_BYTES_KEYS" });
    // With the signatures the node runs their checks too: this is what sending would cost. An approval that could not
    // be sent is not kept.
    if (deps.fees.simulated) {
      const bid = needed((await trial(port, authorisation.call, signed)).minResourceFee);
      if (bid > BigInt(row.quote!.costStroops)) await rose(row, bid);
    }
    const moved = await withTransaction(pool, async (db) => {
      // First, so that of two tabs with one answer the second is told the answer was used.
      await use?.(db);
      const next = await move(db, row, "SIGNED");
      await db.query("UPDATE payment_authorisations SET signed_entries = $2 WHERE intent_id = $1", [id, cipher.seal(JSON.stringify(signed), id, hash)]);
      return next;
    });
    hit("after_authorise");
    return view(moved);
  }

  async function cancel(userId: string, id: string): Promise<IntentView> {
    const row = await load(id, userId);
    if (row.state === "CANCELLED") return view(row);
    if (!["DRAFT", "QUOTED", "AWAITING_SIGNATURE"].includes(row.state)) throw new Refusal("INTENT_NOT_CANCELLABLE", { state: row.state });
    return view(await moveNow(row, "CANCELLED", { reason: "CANCELLED_BY_PAYER" }));
  }

  // ---- Sending and finding out ----

  async function execution(id: string): Promise<ExecutionRecord | null> {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM executions WHERE action_key = $1", [actionKeyOf(id)]);
    return rows[0] ? store.get(rows[0].id) : null;
  }

  async function actionFor(row: Row): Promise<ActionRequest> {
    const { intent, hash } = sealedIntent(row);
    const port = routerPort();
    if (port.contract !== intent.route.contract) throw new Refusal("ROUTE_CHANGED");
    const authorisation = described(port, intent);
    const { rows } = await pool.query<{ signed_entries: string }>("SELECT signed_entries FROM payment_authorisations WHERE intent_id = $1", [row.id]);
    if (!cipher) throw new Refusal("ENV_INVALID", { invalid: "SIGNED_BYTES_KEYS" });
    return {
      actionKey: actionKeyOf(row.id), kind: "PAYMENT", source: relayer.publicKey,
      call: { contract: port.contract, fn: authorisation.call.fn, args: authorisation.call.args.map(toScVal) },
      auth: toExpectedAuth(authorisation),
      presignedAuth: JSON.parse(cipher.open(rows[0]!.signed_entries, row.id, hash)) as string[],
      maxFeeStroops: BigInt(row.quote!.costStroops),
    };
  }

  /**
   * Effects are read for whichever payment the pipeline is looking at, which need not be the one it was asked to send.
   * Payments and swaps share the relayer, so it may be one of the other kind: that one is left to its own engine, which
   * knows what its transfers must be.
   */
  async function verifyEffect(record: ExecutionRecord, receipt?: rpc.Api.GetSuccessfulTransactionResponse) {
    const id = record.actionKey.slice("payment:".length);
    const own = await pool.query("SELECT 1 FROM payment_intents WHERE id = $1 AND (terms->>'kind' = 'SWAP') = $2", [id, swaps]);
    if (!own.rowCount) return null;
    const { intent } = sealedIntent(await load(id));
    const seen = await receipts.observe({
      txHash: record.txHash!, ledger: Number(record.effect!.ledger), returnValue: (record.effect!.returnValue as string | undefined) ?? null,
      ...(receipt ? { receipt } : {}),
    });
    return { ok: effectsMatch(intent, seen), effect: { transfers: seen.transfers, returnedAtoms: seen.returnedAtoms } };
  }

  /** A pipeline whose relayer signs only after `check`, the last thing before bytes are stored and sent. */
  const pipelineFor = (check?: () => Promise<void>) => createPipeline({
    client, store, verifyEffect,
    envelopeSigner: !check ? relayer : {
      publicKey: relayer.publicKey,
      signEnvelope: async (envelope: string, network: string) => {
        await check();
        return relayer.signEnvelope(envelope, network);
      },
    },
    ...(deps.poll ? { poll: deps.poll } : {}),
    checkpoint: (point) => hit(point),
  });

  /** What the execution row proves about the intent: the edges to take, or none. */
  function proven(record: ExecutionRecord, { state, reason }: Row): { path: IntentState[]; patch: Patch } | null {
    if (isEnded(state) || !["SIGNED", "SUBMITTED", "UNKNOWN"].includes(state)) return null;
    const sent: IntentState[] = state === "SIGNED" ? ["SUBMITTED"] : [];
    const fee = BigInt(String(record.effect?.feeCharged ?? "0"));
    const patch: Patch = { reason: record.denialCode, txHash: record.txHash };
    const to = (...path: IntentState[]) => (path.length ? { path, patch } : null);
    switch (record.state) {
      case "SUBMITTED": return to(...sent);
      case "UNKNOWN": return state === "UNKNOWN" ? null : to(...sent, "UNKNOWN");
      case "CONFIRMED":
        // Included and successful, but not yet checked, or checked and not what was approved: never a success.
        if (record.denialCode !== "POSTCONDITION_MISMATCH") return to(...sent);
        patch.reason = "EFFECT_MISMATCH";
        return state === "UNKNOWN" ? null : to(...sent, "UNKNOWN");
      case "RECONCILED":
        Object.assign(patch, { reason: null, networkFee: fee, neverSent: false });
        return to(...sent, "CONFIRMED");
      case "FAILED": case "REJECTED": {
        if (state === "UNKNOWN" && FROM_THE_LEDGER.includes(reason ?? "")) return null;
        const unsent = record.attempts === 0;
        Object.assign(patch, { networkFee: fee, neverSent: unsent });
        return to(EXPIRY_CODES.includes(record.denialCode ?? "") ? "EXPIRED" : "FAILED");
      }
      default: return null;
    }
  }

  async function sync(id: string): Promise<IntentView> {
    for (let attempt = 0; ; attempt++) {
      const row = await load(id);
      const record = await execution(id);
      const next = record && proven(record, row);
      if (!next) return view(row);
      const { path, patch } = next;
      hit("before_sync");
      try {
        return view(await withTransaction(pool, async (db) => {
          let current = row;
          for (const state of path) {
            if (state === "CONFIRMED") {
              await proof(db, sealedIntent(current).intent, {
                proof: "TRANSACTION", txHash: record.txHash, ledger: Number(record.effect!.ledger), networkFee: patch.networkFee ?? 0n,
                transfers: (record.effect!.observed as Observation).transfers,
              });
            }
            current = await move(db, current, state, patch);
          }
          return current;
        }));
      } catch (error) {
        if (attempt >= 3 || !(error instanceof Refusal && error.code === "STALE_INTENT")) throw error;
      }
    }
  }

  /** Looks the transaction and the router's receipt up and records what they prove. Never sends. */
  async function refresh(id: string): Promise<IntentView> {
    try {
      const record = await execution(id);
      if (record && ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN", "CONFIRMED"].includes(record.state)) {
        try {
          await pipelineFor().reconcileById(record.id);
        } finally {
          await sync(id);
        }
      }
      await sync(id);
    } catch (error) {
      // A row that cannot be read or a node that does not answer: the router's receipt may still settle it.
      const view = await weighed(id);
      if (isEnded(view.state) || view.state === "UNKNOWN") return view;
      throw error;
    }
    return weighed(id);
  }

  /** {@link refresh} for a caller of `submit`: where the node cannot be asked, a sent payment is answered as it stands. */
  async function looked(id: string): Promise<IntentView> {
    try {
      return await refresh(id);
    } catch (error) {
      const now = view(await load(id));
      if (now.state === "SUBMITTED" || now.state === "UNKNOWN") return now;
      throw error;
    }
  }

  /**
   * Stops a signed intent from being sent, by compare and swap on its execution row, so that a send in progress either
   * wins or does not happen. Needs neither the router nor the key: a row that is not there yet is opened only to be closed.
   */
  async function withdraw(id: string, denialCode: string): Promise<void> {
    let row = await ours(id);
    if (!row) {
      await store.open({ actionKey: actionKeyOf(id), kind: "PAYMENT", expected: { source: relayer.publicKey, withdrawn: denialCode } });
      row = await ours(id);
    }
    if (!row || ![...UNSIGNED, "SIGNED_PERSISTED"].includes(row.state)) return;
    await withoutBytes.transition(row.id, row.version, row.state === "SIGNED_PERSISTED" ? "FAILED" : "REJECTED", { denialCode }).catch((error: unknown) => {
      if (!(error instanceof Refusal)) throw error;
    });
  }

  async function drive(row: Row): Promise<IntentView> {
    const record = await ours(row.id);
    // Anything already signed by the relayer is finished or looked up; only the unsigned case needs time left.
    const unsignedYet = !record || UNSIGNED.includes(record.state);
    if (record && !unsignedYet && record.state !== "SIGNED_PERSISTED") return looked(row.id);
    const { intent } = sealedIntent(row);
    const chain = await chainNow();
    const left = intent.expiresAt - chain.now;
    if (unsignedYet && (left < MARGIN_SECONDS || chain.ledger >= intent.expiresLedger)) return expire(row.id);
    // Somebody else may have sent it already.
    const seen = await weighed(row.id);
    if (seen.state !== "SIGNED") return seen;
    if (unsignedYet && !deps.flags?.relayed) throw new Refusal("ROUTE_DISABLED");
    const recheck = async () => {
      try {
        await eligible(row, intent);
      } catch (error) {
        if (error instanceof Refusal && INELIGIBLE.includes(error.code)) throw new Refusal(reasonOf(error));
        // Not a decision: the pipeline leaves the row resumable.
        throw new Error("the payment could not be checked before sending", { cause: error });
      }
    };
    try {
      // Bytes already stored were checked when they were signed; they are checked again before they leave.
      if (record?.state === "SIGNED_PERSISTED") await recheck();
      const action = await actionFor(row);
      await pipelineFor(recheck).run({ ...action, ttlSeconds: Math.min(ENVELOPE_TTL_SECONDS, left) });
    } catch (error) {
      if (record?.state === "SIGNED_PERSISTED" && error instanceof Error && error.cause instanceof Refusal) throw error.cause;
      if (error instanceof Refusal && record?.state === "SIGNED_PERSISTED") {
        await withdraw(row.id, error.code);
      } else if (!(error instanceof Refusal && ["STALE_EXECUTION", "ILLEGAL_TRANSITION", "ACTION_KEY_CONFLICT"].includes(error.code))) {
        // Another call holds the row in those three: what it has proven so far is read below.
        const after = await sync(row.id).catch(() => null);
        // Once it may have been sent the answer is the state, not the fault: it is looked up again later.
        if (after && after.state !== "SIGNED") return after;
        // Read as still only signed: nothing went out (a row is marked before it is sent) and nothing is charged. A node
        // that did not answer is said as that. Where even that could not be read, nothing is claimed.
        throw !after || error instanceof Refusal ? error : new Refusal("READ_UNAVAILABLE", { field: "NOT_SENT" });
      }
    }
    await sync(row.id);
    return weighed(row.id);
  }

  /** Sends a signed intent, once. Calling again, or while another call does, finds out what happened and sends nothing new. */
  async function submit(userId: string, id: string): Promise<IntentView> {
    const row = await load(id, userId);
    if (row.state === "SUBMITTED" || row.state === "UNKNOWN") return looked(id);
    if (isEnded(row.state)) return weighed(id);
    if (row.state !== "SIGNED") throw new Refusal("INTENT_STATE", { state: row.state });
    writable();
    return drive(row);
  }

  /** Ends an intent whose time has passed, where that can be proven. A sent one ends only by what the ledger says. */
  async function expire(id: string): Promise<IntentView> {
    const row = await load(id);
    if (row.closed_at || !row.expires_at) return view(row);
    if (row.state === "SUBMITTED" || row.state === "UNKNOWN") return refresh(id);
    if (isEnded(row.state)) return weighed(id);
    const chain = await chainNow();
    if (!over(sealedIntent(row).intent, chain)) return weighed(id);
    if (row.state !== "SIGNED") {
      await moveNow(row, "EXPIRED", { reason: "QUOTE_EXPIRED" });
      return weighed(id);
    }
    await withdraw(id, "EXPIRED");
    return refresh(id);
  }

  /** For a worker, after a restart and on a timer. One intent failing does not stop the others. */
  async function recover(): Promise<{ id: string; state: IntentState | null; error: string | null }[]> {
    // Signed ones first (they can expire unsent), then unresolved sends, then ended or unsigned rows such as free cancelled ones.
    const { rows } = await pool.query<Row>(
      "SELECT * FROM payment_intents WHERE network_id = $1 AND expires_at IS NOT NULL AND closed_at IS NULL AND (terms->>'kind' = 'SWAP') = $2 ORDER BY (state <> 'SIGNED'), (state NOT IN ('SUBMITTED', 'UNKNOWN')), updated_at, id",
      [networkId, swaps]);
    const out = [];
    for (const row of rows) {
      try {
        let next: IntentView;
        if (row.state === "SUBMITTED" || row.state === "UNKNOWN") next = await refresh(row.id);
        else if (isEnded(row.state)) next = await weighed(row.id);
        else if (row.state === "SIGNED" && deps.flags?.engine && deps.flags.relayed) {
          // A send that cannot be prepared still ends when its time is over.
          next = await drive(row).catch(async (error: unknown) => {
            const after = await expire(row.id);
            if (after.state === "SIGNED") throw error;
            return after;
          });
        } else next = await expire(row.id);
        out.push({ id: row.id, state: next.state, error: null });
      } catch (error) {
        out.push({ id: row.id, state: null, error: error instanceof Refusal ? error.code : "UNAVAILABLE" });
      }
    }
    return out;
  }

  /**
   * An operator's decision on an unknown payment, recorded with its evidence. It sends nothing, and it can only say what
   * the ledger shows: success needs the router's receipt for exactly this call, failure needs that there is none and
   * that the entry's last ledger has passed. Called from an operator's tool, never from a member's request.
   */
  async function resolve(id: string, resolution: Resolution): Promise<IntentView> {
    const row = await load(id);
    if (row.state !== "UNKNOWN") throw new Refusal("INTENT_STATE", { state: row.state });
    const { intent } = sealedIntent(row);
    const asked = (await issued(id))!;
    const seen = await witness(intent);
    const paid = resolution.outcome === "CONFIRMED";
    // What a swap received is in its receipt: outside the signed bounds it is not this swap.
    const inBounds = !isSwap(intent) || !seen.receipt || withinSwapBounds(intent, BigInt(seen.receipt.sharesAtoms));
    const proven_ = paid ? inBounds && seen.receipt?.request === asked.request_hash : !seen.receipt && seen.asOfLedger > intent.expiresLedger;
    if (!proven_) throw new Refusal("RESOLUTION_NOT_PROVEN", { asOfLedger: String(seen.asOfLedger) });
    const charge = await spent(id);
    return view(await withTransaction(pool, async (db) => {
      await db.query("INSERT INTO payment_resolutions (intent_id, operator, outcome, evidence, observed) VALUES ($1,$2,$3,$4,$5)",
        [id, resolution.operator, resolution.outcome, resolution.evidence, JSON.stringify(seen)]);
      // A swap's receipt also says what came back, which what was signed does not.
      const received = paid && isSwap(intent)
        ? [{ token: requireAsset(intent.terms.outputAssetId).contract, from: intent.route.contract, to: intent.terms.payer.address, atoms: seen.receipt!.sharesAtoms }] : [];
      if (paid) await proof(db, intent, { proof: "ROUTER_RECEIPT", txHash: null, ledger: seen.receipt!.ledger, networkFee: charge.networkFee, transfers: [...expectedTransfers(intent), ...received] });
      const ended = await move(db, row, paid ? "CONFIRMED" : "FAILED", { reason: "RESOLVED_BY_OPERATOR", ...charge });
      if (paid) return ended;
      const { rows } = await db.query<Row>("UPDATE payment_intents SET closed_at = now() WHERE id = $1 AND closed_at IS NULL RETURNING *", [id]);
      return rows[0] ?? ended;
    }));
  }

  return {
    create, quote, requestSignature, authorise, cancel, submit, refresh, expire, recover, resolve,
    async get(userId: string, id: string): Promise<IntentView> {
      return view(await load(id, userId));
    },
  };
}
export type PaymentEngine = ReturnType<typeof createPaymentEngine>;
