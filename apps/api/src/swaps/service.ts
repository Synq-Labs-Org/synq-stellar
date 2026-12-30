/**
 * The swap routes over the payment engine, set up for swaps alone. A swap starts here, by the member's own request, and
 * nowhere else: no payment, contribution, invoice or withdrawal holds this service. The rule that guards each route:
 *
 * - availability: whether swaps are on, a contract is pinned, and the pool and both price sources answer as pinned now.
 * - list, get: the member's own swaps. get may look a sent one up by hash and receipt; it never sends.
 * - create: flag `swaps`, a pinned contract, the member's own verified account on both sides, fresh terms from the
 *   pinned pool and both price sources, and enough of each coin for the amount and the fee.
 * - signingPayload, authorise, submit, cancel: own swap; the engine's state machine. Flag, pool and prices are read
 *   again before an approval is asked, before it is taken and before anything is sent.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { readBalances, type ChainClient, type EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal, STELLAR_TESTNET_EPOCH } from "@sync-stellar/domain";
import {
  createAccountBindings, createEntryApprovals, keepEntryApproval, createWalletLinks, TESTNET_SMART_ACCOUNT, type EntryApproval, type RelyingParty,
  type SigningChoice,
} from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import type { AquariusRpc } from "@sync-stellar/plugin-aquarius";
import {
  createPaymentEngine, createReceiptSource, createSwapReceipts, createSwapTarget, verifySwapDeployment,
  type Budgets, type FeeConfig, type IntentTerms, type IntentView, type PaymentEngine, type PriceSource, type SwapDeployment, type SwapTermsOf,
} from "@sync-stellar/payments";
import { AQUARIUS_POOL } from "@sync-stellar/plugin-aquarius/pins";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import type { AuthorisePaymentRequest, CreateSwapRequest, SwapDto, SwapSigningPayload } from "@sync-stellar/schemas";
import type { directory } from "../payments/directory.ts";
import { inTurn, publicRefusal, REQUEST_KEY_PREFIX } from "../payments/service.ts";
import { CEILINGS, type SwapOptions } from "./config.ts";
import { swapMarket } from "./eligibility.ts";
import type { SwapsPort } from "./port.ts";
import { testnetSwapPrices } from "./prices.ts";

const ASSET_IDS = { XLM: XLM.id, USDC: USDC.id } as const;
const COINS = ["XLM", "USDC"] as const;
/** A small swap read, never made, to see whether the pool and the price sources are usable. */
const PROBE_ATOMS = 10_000_000n;
const PROBE_SLIPPAGE_BPS = 100;
const coinOf = (assetId: string) => (assetId === XLM.id ? "XLM" as const : "USDC" as const);
export interface SwapsDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly relyingParty: RelyingParty;
  readonly who: ReturnType<typeof directory>;
  readonly options: SwapOptions;
  readonly relayer: EnvelopeSigner;
  readonly reservedSources: readonly string[];
  readonly feeRecipient: string;
  /** The payments' prices of XLM in USDC, for a fee paid in USDC. */
  readonly feePrices: PriceSource;
  readonly fees: FeeConfig;
  readonly budgets: Budgets;
  readonly webauthnVerifierPins?: typeof TESTNET_SMART_ACCOUNT;
  readonly poll?: { attempts: number; intervalMs: number };
}

export function createSwaps(deps: SwapsDeps) {
  const { pool, client, who, options } = deps;
  const networkId = client.network.networkId;
  const origin = deps.relyingParty.origins[0]!;
  const account = deps.webauthnVerifierPins ?? TESTNET_SMART_ACCOUNT;
  const approvals = createEntryApprovals({ pool, client, relyingParty: deps.relyingParty, ...account });
  const market = swapMarket({
    enabled: options.enabled, prices: options.prices ?? testnetSwapPrices(client), rpc: async () => options.rpc ?? await client.rpc() as unknown as AquariusRpc,
  });
  const deployment: SwapDeployment | null = options.deployment
    ? { ...options.deployment, feeRecipient: deps.feeRecipient, feeCeilings: CEILINGS } : null;
  const engine: PaymentEngine | null = deployment && createPaymentEngine({
    pool, client, epoch: STELLAR_TESTNET_EPOCH, router: null,
    swap: { ...createSwapTarget(deployment), ...createSwapReceipts(client), check: (_userId, terms) => market.check(terms) },
    relayer: deps.relayer, reservedSources: deps.reservedSources, directory: who, prices: deps.feePrices,
    receipts: createReceiptSource(client), accounts: createAccountBindings({ pool, client, ...account }),
    wallets: createWalletLinks({ pool, client, origins: [origin] }), fees: deps.fees, budgets: deps.budgets,
    flags: { engine: true, relayed: true }, ...(deps.poll ? { poll: deps.poll } : {}),
  });

  const built = (): PaymentEngine => {
    if (!engine) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "SWAP_CONTRACT_NOT_DEPLOYED" });
    return engine;
  };
  let checked = false;
  /** Before anything that can lead to a signature: the pinned contract is what it is said to be. */
  async function deployed(): Promise<PaymentEngine> {
    const ready = built();
    if (!checked) {
      await verifySwapDeployment(client, deployment!);
      checked = true;
    }
    return ready;
  }

  function said(error: unknown, view?: IntentView | null): unknown {
    if (!(error instanceof Refusal)) return error;
    if (error.code === "SWAP_NOT_ELIGIBLE") return new Refusal("CAPABILITY_UNAVAILABLE", { field: String(error.detail.reasons) });
    if (error.code === "ENV_INVALID") return new Refusal("CAPABILITY_UNAVAILABLE", { field: String(error.detail.invalid) });
    if (error.code === "READ_UNAVAILABLE") return error;
    return publicRefusal(error, view);
  }
  async function plain<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw said(error);
    }
  }
  async function mine<T>(userId: string, id: string, work: (ready: PaymentEngine) => Promise<T>): Promise<T> {
    const ready = built();
    try {
      return await work(ready);
    } catch (error) {
      throw said(error, await ready.get(userId, id).catch(() => null));
    }
  }

  const termsOf = (view: IntentView) => view.terms as IntentTerms as SwapTermsOf;

  async function dto(view: IntentView): Promise<SwapDto> {
    const terms = termsOf(view);
    const { swap } = terms;
    const { quote } = view;
    const { rows } = await pool.query<{ created_at: Date; transfers: { token: string; to: string; atoms: string }[] | null }>(
      "SELECT i.created_at, r.transfers FROM payment_intents i LEFT JOIN payment_receipts r ON r.intent_id = i.id WHERE i.id = $1", [view.id]);
    const got = view.state === "CONFIRMED"
      ? rows[0]!.transfers?.find((t) => t.to === terms.payer.address && t.token === requireAsset(terms.outputAssetId).contract) : undefined;
    const leaving = new Map<"XLM" | "USDC", bigint>([[coinOf(terms.inputAssetId), BigInt(terms.amountAtoms)]]);
    if (quote) leaving.set(coinOf(quote.assetId), (leaving.get(coinOf(quote.assetId)) ?? 0n) + BigInt(quote.atoms));
    return {
      id: view.id, state: view.state, reason: view.reason, account: terms.payer.address,
      contract: view.intent?.route.contract ?? deployment!.contract, pool: swap.pool,
      sell: coinOf(terms.inputAssetId), buy: coinOf(terms.outputAssetId), amountAtoms: terms.amountAtoms,
      quotedOutputAtoms: swap.quotedOutputAtoms, minOutputAtoms: swap.minOutputAtoms, maxOutputAtoms: swap.maxOutputAtoms, slippageBps: swap.slippageBps,
      fee: quote ? { asset: coinOf(quote.assetId), atoms: quote.atoms } : null, feeRecipient: view.intent?.fee.recipient ?? null,
      totalLeaving: [...leaving].map(([asset, atoms]) => ({ asset, atoms: atoms.toString() })),
      // Both tokens have seven decimals, so atoms per atom is coin per coin.
      price: { quoted: { num: swap.quotedOutputAtoms, den: terms.amountAtoms }, reflector: swap.reflectorRate, chainlink: swap.chainlinkRate },
      expiresAt: new Date(swap.expiry * 1000).toISOString(), createdAt: rows[0]!.created_at.toISOString(),
      receivedAtoms: got?.atoms ?? null, txHash: view.txHash, closed: view.closed,
      next: view.state === "DRAFT" || view.state === "QUOTED" || view.state === "AWAITING_SIGNATURE" ? ["SIGN", "CANCEL"]
        : view.state === "SIGNED" ? ["SUBMIT"] : [],
    };
  }

  /** Said before anything is signed. Both transfers are taken before the pool runs, so what is bought cannot pay for them. */
  async function affordable(view: IntentView, fee: { assetId: string; atoms: bigint }): Promise<void> {
    const terms = termsOf(view);
    const need = new Map<string, bigint>([[terms.inputAssetId, BigInt(terms.amountAtoms)]]);
    need.set(fee.assetId, (need.get(fee.assetId) ?? 0n) + fee.atoms);
    // Each coin's balance at once; the first one short is still the one said.
    const found = await Promise.all([...need].map(async ([assetId, atoms]) => ({
      assetId, atoms, read: (await readBalances(client, [{ token: requireAsset(assetId).contract, holder: terms.payer.address }]).catch(() => []))[0],
    })));
    for (const { assetId, atoms, read } of found) {
      if (!read) throw new Refusal("READ_FAILED", { fn: "balance" });
      if (read.atoms < atoms) throw new Refusal("NOT_ENOUGH_FUNDS", { field: coinOf(assetId) });
    }
  }

  async function create(userId: string, key: string, input: CreateSwapRequest): Promise<SwapDto> {
    if (key.startsWith(REQUEST_KEY_PREFIX)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
    const ready = await deployed();
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM payment_intents WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
    let view: IntentView;
    if (rows[0]) {
      // Somebody else's kind of intent under this key does not exist here, and is a conflict.
      view = await ready.get(userId, rows[0].id).catch(() => { throw new Refusal("IDEMPOTENCY_CONFLICT"); });
      const terms = termsOf(view);
      const same = coinOf(terms.inputAssetId) === input.sell && terms.amountAtoms === input.amountAtoms && terms.swap.slippageBps === input.slippageBps
        && terms.feeMode === input.feeAsset && terms.maxFeeAtoms === input.maxFeeAtoms;
      if (!same) throw new Refusal("IDEMPOTENCY_CONFLICT");
    } else {
      const address = await who.accountOf(userId) ?? await who.adopt(userId);
      if (!address) throw new Refusal("ACCOUNT_NOT_VERIFIED");
      const inputAssetId = ASSET_IDS[input.sell];
      const fresh = await market.terms(inputAssetId, BigInt(input.amountAtoms), input.slippageBps);
      const self = { kind: "CONTRACT_C" as const, address };
      view = await ready.create(userId, key, {
        kind: "SWAP", networkId, destinationNetworkId: networkId, payer: self, recipient: { ...self, bindingVersion: 0 },
        inputAssetId, outputAssetId: ASSET_IDS[COINS.find((c) => c !== input.sell)!], amountAtoms: input.amountAtoms,
        feeMode: input.feeAsset, maxFeeAtoms: input.maxFeeAtoms, swap: market.detail(fresh),
      } satisfies IntentTerms);
    }
    if (view.state === "DRAFT") view = await priced(ready, userId, view);
    return dto(view);
  }

  /**
   * The quote rests on a simulation of the swap, which fails where the account cannot cover it; which coin is short is
   * said instead. A swap that cannot be covered is called off.
   */
  async function priced(ready: PaymentEngine, userId: string, draft: IntentView): Promise<IntentView> {
    const terms = termsOf(draft);
    const assetId = ASSET_IDS[terms.feeMode === "XLM" ? "XLM" : "USDC"];
    try {
      // The least fee first: an account that cannot pay even that is told so without a simulation.
      await affordable(draft, { assetId, atoms: (assetId === XLM.id ? deps.fees.xlm : deps.fees.usdc).floorAtoms });
      const view = await ready.quote(userId, draft.id).catch(async (error: unknown) => {
        if (error instanceof Refusal && error.code === "SIMULATION_FAILED") {
          await affordable(draft, { assetId, atoms: BigInt(terms.maxFeeAtoms) });
          // The member can cover it: if the pool was replaced or the market stopped meanwhile, that is what is said.
          await market.terms(terms.inputAssetId, BigInt(terms.amountAtoms), terms.swap.slippageBps);
        }
        throw error;
      });
      await affordable(view, { assetId: view.quote!.assetId, atoms: BigInt(view.quote!.atoms) });
      return view;
    } catch (error) {
      if (error instanceof Refusal && error.code === "NOT_ENOUGH_FUNDS") await ready.cancel(userId, draft.id);
      throw error;
    }
  }

  async function signingPayload(ready: PaymentEngine, userId: string, id: string, choice: SigningChoice): Promise<SwapSigningPayload> {
    const request = await ready.requestSignature(userId, id);
    const signer = request.signers[0]!;
    const unsignedEntry = request.entries.find((entry) => addressOf(entry) === signer.address)!;
    const chosen = (await approvals.choose(userId, choice))?.credentialId;
    if (!chosen) throw new Refusal("SIGNATURE_INVALID", { field: "CREDENTIAL_UNKNOWN" });
    const approval = await approvals.prepare({ userId, credentialId: chosen, unsignedEntry }, origin);
    await keepEntryApproval(pool, id, signer.address, approval);
    return {
      swapId: id, intentHash: request.intentHash, networkPassphrase: client.network.passphrase,
      expiresAt: new Date(request.intent.expiresAt * 1000).toISOString(), expiresLedger: request.intent.expiresLedger,
      signers: [{
        type: "PASSKEY", address: signer.address, contexts: signer.contexts, credentialId: approval.credentialId, unsignedEntry,
        contextRuleIds: Array<number>(signer.contexts).fill(approval.contextRuleId), newAccount: null, publicKey: approval.publicKey, expiresAt: approval.expiresAt,
      }],
    };
  }

  async function authorise(ready: PaymentEngine, userId: string, id: string, input: AuthorisePaymentRequest): Promise<IntentView> {
    const view = await ready.get(userId, id);
    if (view.state !== "AWAITING_SIGNATURE") throw new Refusal("INTENT_STATE", { state: view.state });
    const [given, ...more] = input.signatures;
    // The member's own passkey and nothing else: no outside wallet and no second signer has a part in a swap.
    if (!given || more.length || !("passkey" in given)) throw new Refusal("SIGNATURE_INVALID", { field: "PASSKEY_REQUIRED" });
    const { rows } = await pool.query<{ approval: EntryApproval }>(
      "SELECT approval FROM payment_entry_approvals WHERE intent_id = $1 AND signer = $2", [id, given.address]);
    if (!rows[0] || rows[0].approval.userId !== userId) throw new Refusal("SIGNATURE_INVALID", { field: "APPROVAL_UNKNOWN" });
    const checked = await approvals.check(rows[0].approval, given.passkey, { userId, origin });
    return ready.authorise(userId, id, [checked.signed], checked.use);
  }

  const port: SwapsPort = {
    availability: async () => {
      const answer = (status: "ENABLED" | "DISABLED" | "UNAVAILABLE", reason: string | null) =>
        ({ status, reason, pool: AQUARIUS_POOL, contract: deployment?.contract ?? null, feeRecipient: deployment?.feeRecipient ?? null });
      if (!options.enabled) return answer("DISABLED", "ROUTE_DISABLED");
      if (!deployment) return answer("UNAVAILABLE", "SWAP_CONTRACT_NOT_DEPLOYED");
      try {
        await deployed();
        // The pool's code can be replaced at any time, and then every swap fails: asked here, before anything is typed.
        await market.terms(XLM.id, PROBE_ATOMS, PROBE_SLIPPAGE_BPS);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return answer("UNAVAILABLE", String(error.detail.invalid ?? error.detail.reasons ?? error.detail.field ?? error.code));
      }
      return answer("ENABLED", null);
    },
    list: (userId) => plain(async () => {
      if (!engine) return { swaps: [] };
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM payment_intents WHERE user_id = $1 AND network_id = $2 AND terms->>'kind' = 'SWAP' ORDER BY created_at DESC, id LIMIT 20", [userId, networkId]);
      return { swaps: await Promise.all(rows.map(async (r) => dto(await engine.get(userId, r.id)))) };
    }),
    create: (userId, key, input) => plain(() => create(userId, key, input)),
    get: (userId, id) => mine(userId, id, async (ready) => {
      let view = await ready.get(userId, id);
      // Reading may find out what happened to a sent swap. It never sends.
      if (view.state === "SUBMITTED" || view.state === "UNKNOWN") view = await ready.refresh(id).catch(() => view);
      return dto(view);
    }),
    signingPayload: (userId, id, input, sessionHash) => mine(userId, id, async (ready) => {
      // First whose it is: nobody else learns anything about it from what the chain answers.
      await ready.get(userId, id);
      await deployed();
      return signingPayload(ready, userId, id, { sessionHash, credentialId: input.credentialId });
    }),
    authorise: (userId, id, input) => mine(userId, id, async (ready) => dto(await authorise(ready, userId, id, input))),
    submit: (userId, id) => mine(userId, id, async (ready) => dto(await inTurn(ready, userId, id))),
    cancel: (userId, id) => mine(userId, id, async (ready) => dto(await ready.cancel(userId, id))),
    capabilities: async () => [{ capability: "swaps", status: options.enabled && deployment ? "ENABLED" : "DISABLED" }],
  };

  /** After a restart and on a timer: finds out what became of open swaps. */
  async function tick(): Promise<string[]> {
    return engine ? (await engine.recover()).flatMap((r) => (r.error ? [`swap ${r.id}: ${r.error}`] : [])) : [];
  }

  /** `engine` is for the operator's tool alone; null without a pinned contract. */
  return { port, tick, engine };
}

function addressOf(entryXdr: string): string | null {
  const { credentials } = xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64");
  return credentials.type === "sorobanCredentialsSourceAccount" ? null
    : Address.fromScAddress((credentials.value as xdr.SorobanAddressCredentials).address).toString();
}
