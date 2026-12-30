/**
 * The payment routes over the payment engine. Each method takes the signed-in member first and answers only about their
 * own things; somebody else's payment does not exist. The rule that guards each route:
 *
 * - list, get: the member's own intents. get may look a sent one up by hash and receipt; it never sends.
 * - create: flag `payments`; the payer is the member's account or a wallet linked to them, never an address from the
 *   request; a named payee is an accepted contact with no block; a group is one they are an active member of; the key
 *   space starting `pr.` belongs to payment requests and `iv.` to invoices.
 * - quote, signingPayload, authorise, cancel, submit: own intent; writable flag; the engine's state machine, its
 *   simulation comparison and its exact-entry check. A passkey approval is completed only against the stored approval
 *   of this member, this intent and this signer, from the same origin.
 * - balances: the member's own account and linked wallets.
 * - receive: the member's verified account, or an address this server and the factory both derive from their passkey.
 * - activationQuote, activate: own account; a grant an operator recorded, which is used once.
 */
import { Address, buildAuthorizationEntryPreimage, hash, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createPipeline, credentialsOf, outcome, readBalances, type ChainClient, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal, STELLAR_TESTNET_EPOCH } from "@sync-stellar/domain";
import {
  createAccountBindings, createEntryApprovals, createWalletLinks, keepEntryApproval, TESTNET_SMART_ACCOUNT, type CheckedEntry, type EntryApproval, type RelyingParty,
  type SigningChoice,
} from "@sync-stellar/identity";
import { createExecutionStore, withTransaction, type Pool, type WasmPins } from "@sync-stellar/ledger";
import {
  type EngineCheckpoint,
  holdFee, settleFee, createPaymentEngine, createReceiptSource, createRouterPort, nothingCanLand, verifyDeployment,
  type IntentView, type PaymentEngine, type RequestCheck, type Terms,
} from "@sync-stellar/payments";
import { EURC, requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { isPublicCode } from "../errors.ts";
import type { PaymentPort } from "../ports.ts";
import type { AuthorisePaymentRequest, CreatePaymentRequest, PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { WALLET_ASSETS } from "@sync-stellar/schemas";
import { FEES, LIMITS, testnetPrices, type PaymentsOptions } from "./config.ts";
import { directory } from "./directory.ts";

/** Payment intent keys starting like this are made by payment requests alone. */
export const REQUEST_KEY_PREFIX = "pr.";
/** And these by invoices alone, which a client key can never be either. */
export const INVOICE_KEY_PREFIX = "iv.";
const ASSET_IDS = { XLM: XLM.id, USDC: USDC.id } as const;
const symbolOf = (assetId: string) => (assetId === XLM.id ? "XLM" as const : "USDC" as const);

/** An engine refusal as one of the public codes, its own code in `field` where that says more. */
const PUBLIC: Record<string, string> = {
  INTENT_NOT_FOUND: "RESOURCE_NOT_FOUND", INTENT_STATE: "PAYMENT_STATE", INTENT_NOT_CANCELLABLE: "PAYMENT_STATE", INTENT_NOT_QUOTED: "PAYMENT_STATE",
  INTENT_EXPIRED: "PAYMENT_EXPIRED", STALE_INTENT: "PAYMENT_CHANGED", ROUTE_CHANGED: "PAYMENT_CHANGED", PRIOR_ATTEMPT_UNRESOLVED: "PAYMENT_PENDING",
  EARLIER_ATTEMPT_PAID: "PAYMENT_ALREADY_MADE", ENTRY_ALREADY_APPROVED: "PAYMENT_PENDING", NO_ROUTE: "PAYMENT_NOT_POSSIBLE",
  PAYEE_CANNOT_RETURN: "PAYMENT_NOT_POSSIBLE", ROUTE_NOT_AVAILABLE: "PAYMENT_NOT_POSSIBLE", ROUTE_EXECUTION_NOT_BUILT: "PAYMENT_NOT_POSSIBLE",
  PAYMENTS_DISABLED: "CAPABILITY_UNAVAILABLE", ROUTER_NOT_DEPLOYED: "CAPABILITY_UNAVAILABLE", ROUTE_DISABLED: "CAPABILITY_UNAVAILABLE",
  ENV_INVALID: "CAPABILITY_UNAVAILABLE", SIMULATION_FAILED: "PAYMENT_REFUSED", RESTORE_REQUIRED: "PAYMENT_REFUSED", AUTH_MISMATCH: "PAYMENT_REFUSED",
  AUTHORISATION_INVALID: "PAYMENT_REFUSED", SIGNER_ALTERED_ENTRY: "PAYMENT_REFUSED", AUTH_EXPIRED: "PAYMENT_PENDING",
  FEE_BELOW_BID: "FEE_UNAVAILABLE", FEE_CAP_EXCEEDED: "FEE_UNAVAILABLE", FEE_NOT_MEASURED: "FEE_UNAVAILABLE", PRICE_UNAVAILABLE: "FEE_UNAVAILABLE",
  PRICE_STALE: "FEE_UNAVAILABLE", PRICE_DIVERGENT: "FEE_UNAVAILABLE", SPONSOR_BUDGET_EXHAUSTED: "FEE_UNAVAILABLE", SPONSOR_QUOTA_EXCEEDED: "FEE_UNAVAILABLE",
  FEE_ABOVE_APPROVED_MAXIMUM: "FEE_ABOVE_MAXIMUM", LEDGER_UNREADABLE: "READ_UNAVAILABLE", READ_FAILED: "READ_UNAVAILABLE", READ_BEHIND: "READ_UNAVAILABLE",
  PAYER_NOT_VERIFIED: "ACCOUNT_NOT_VERIFIED", SEQUENCE_LANE_BUSY: "RATE_LIMITED",
};

/**
 * A send through the one relayer. While another's transaction is still unsettled this one waits its turn: it stays
 * approved and unsent, which is what is answered, and the worker sends it once the other has settled or run out.
 */
export async function inTurn(engine: Pick<PaymentEngine, "submit" | "get">, userId: string, id: string): Promise<IntentView> {
  try {
    return await engine.submit(userId, id);
  } catch (error) {
    if (!(error instanceof Refusal && error.code === "SEQUENCE_LANE_BUSY")) throw error;
    return engine.get(userId, id);
  }
}

export function publicRefusal(error: unknown, intent?: IntentView | null): unknown {
  if (!(error instanceof Refusal)) return error;
  let code = PUBLIC[error.code] ?? error.code;
  // "Nothing moved" is said only where nothing that was signed can still land.
  if ((code === "PAYMENT_EXPIRED" || code === "PAYMENT_CHANGED") && !(intent && nothingCanLand(intent))) code = "PAYMENT_PENDING";
  if (!isPublicCode(code)) return error;
  const detail = error.detail.field ?? (error.code === "EARLIER_ATTEMPT_PAID" ? error.detail.intentId : undefined)
    ?? (error.code === "FEE_ABOVE_APPROVED_MAXIMUM" ? error.detail.feeAtoms : undefined)
    ?? (error.code === "NO_ROUTE" ? String(error.detail.reasons ?? "").split(",")[0] : undefined) ?? (code === error.code ? undefined : error.code);
  return new Refusal(code, detail ? { field: String(detail) } : {});
}

export interface PaymentsDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly relyingParty: RelyingParty;
  readonly pins: WasmPins | null;
  readonly options: PaymentsOptions;
  readonly requests?: RequestCheck;
  /** Told when a payment is seen to have ended. Best effort: the worker's pass repeats what was missed. */
  readonly onEnded?: (view: IntentView) => Promise<void>;
  /** Whether invoices are attached. Without them no payment is made under their keys. */
  readonly invoicing?: () => boolean;
  readonly webauthnVerifierPins?: typeof TESTNET_SMART_ACCOUNT;
  readonly poll?: { attempts: number; intervalMs: number };
  /** Stops a process at a named step, so that what a restart does can be checked. */
  readonly checkpoint?: (point: EngineCheckpoint) => void;
}

export function createPayments(deps: PaymentsDeps) {
  const { pool, client, options } = deps;
  const { deployment, relayer, flags } = options;
  const networkId = client.network.networkId;
  const origin = deps.relyingParty.origins[0]!;
  const account = deps.webauthnVerifierPins ?? TESTNET_SMART_ACCOUNT;
  const budgets = options.budgets ?? LIMITS;
  const poll = deps.poll ? { poll: deps.poll } : {};
  const who = directory({ pool, client, factory: deployment.accountFactory, pins: deps.pins });
  const bindings = createAccountBindings({ pool, client, ...account });
  const wallets = createWalletLinks({ pool, client, origins: [origin] });
  const approvals = createEntryApprovals({ pool, client, relyingParty: deps.relyingParty, ...account });
  const engine: PaymentEngine = createPaymentEngine({
    pool, client, epoch: STELLAR_TESTNET_EPOCH, router: createRouterPort(deployment), relayer, reservedSources: options.reservedSources,
    directory: who, prices: options.prices ?? testnetPrices(client), receipts: createReceiptSource(client), accounts: bindings, wallets,
    ...(deps.requests ? { requests: deps.requests } : {}), fees: options.fees ?? FEES, budgets, flags: { engine: flags.engine, relayed: flags.relayed }, ...poll, ...(deps.checkpoint ? { checkpoint: deps.checkpoint } : {}),
  });
  const store = createExecutionStore(pool);

  const on = (flag: boolean, capability: string) => {
    if (!flag) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability });
  };
  let checked = false;
  /** Before anything that can lead to a signature: the configured contracts are what they are said to be. */
  async function deployed(): Promise<void> {
    if (checked) return;
    await verifyDeployment(client, deployment, account);
    checked = true;
  }

  async function mine<T>(userId: string, id: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw publicRefusal(error, await engine.get(userId, id).catch(() => null));
    }
  }
  async function plain<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw publicRefusal(error);
    }
  }

  async function payeeOf(terms: Terms): Promise<PaymentDto["payee"]> {
    const { address, bindingVersion } = terms.recipient;
    if ("deposit" in terms) {
      const { rows } = await pool.query<{ name: string }>("SELECT name FROM groups WHERE id = $1", [terms.deposit.groupId]);
      return { type: "GROUP", address, personId: null, groupId: terms.deposit.groupId, name: rows[0]?.name ?? null };
    }
    const member = terms.recipient.kind === "CONTRACT_C" ? await who.memberAt(address) : null;
    const named = bindingVersion === 1 && member !== null;
    return { type: named ? "PERSON" : "ADDRESS", address, personId: named ? member.id : null, groupId: null, name: named ? member.name : null };
  }

  const NEXT: Record<string, PaymentDto["next"]> = {
    DRAFT: ["QUOTE", "CANCEL"], QUOTED: ["SIGN", "CANCEL"], AWAITING_SIGNATURE: ["SIGN", "CANCEL"], SIGNED: ["SUBMIT"],
  };

  async function dto(view: IntentView): Promise<PaymentDto> {
    const { terms, quote } = view;
    const { rows } = await pool.query<{ created_at: Date }>("SELECT created_at FROM payment_intents WHERE id = $1", [view.id]);
    return {
      id: view.id, kind: "deposit" in terms ? "GROUP_DEPOSIT" : "PAYMENT", activatesAccount: terms.kind === "CREATE_AND_PAY",
      state: view.state, reason: view.reason,
      source: { type: terms.payer.kind === "CLASSIC_G" ? "WALLET" : "ACCOUNT", address: terms.payer.address },
      payee: await payeeOf(terms), asset: symbolOf(terms.inputAssetId), amountAtoms: terms.amountAtoms,
      feeMode: terms.feeMode === "XLM" ? "XLM" : "USDC", maxFeeAtoms: terms.maxFeeAtoms,
      fee: quote ? { asset: symbolOf(quote.assetId), atoms: quote.atoms } : null,
      expiresAt: quote ? new Date(quote.expiresAt * 1000).toISOString() : null, createdAt: rows[0]!.created_at.toISOString(),
      txHash: view.txHash, closed: view.closed, next: NEXT[view.state] ?? [],
    };
  }

  /** After a confirmed payment that created the account, the member has it. Failing here is repaired by the next look. */
  async function seen(view: IntentView): Promise<IntentView> {
    if (view.state === "CONFIRMED" && view.terms.kind === "CREATE_AND_PAY") await who.adopt(view.userId).catch(() => null);
    if (view.state === "CONFIRMED" || view.state === "FAILED") await deps.onEnded?.(view).catch(() => null);
    return view;
  }

  async function walletAddress(userId: string, walletId: string): Promise<string> {
    const found = (await wallets.list(userId)).find((w) => w.id === walletId);
    if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
    return found.address;
  }

  /** The intent already made under this key, if it asks for the same thing: a deposit's quote differs on every call. */
  async function made(userId: string, key: string, input: CreatePaymentRequest): Promise<IntentView | null> {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM payment_intents WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
    if (!rows[0]) return null;
    const view = await engine.get(userId, rows[0].id);
    const { terms } = view;
    const asked = terms.amountAtoms === input.amountAtoms && terms.feeMode === input.feeMode && terms.maxFeeAtoms === input.maxFeeAtoms
      && (input.source.type === "WALLET") === (terms.payer.kind === "CLASSIC_G")
      && (input.source.type !== "WALLET" || await walletAddress(userId, input.source.walletId) === terms.payer.address);
    const to = await payeeOf(terms);
    const same = input.kind === "GROUP_DEPOSIT" ? to.type === "GROUP" && to.groupId === input.groupId
      : terms.inputAssetId === ASSET_IDS[input.asset] && ("reference" in terms ? terms.reference : null) === (input.reference ?? null)
        && (input.payee.type === "PERSON" ? to.personId === input.payee.personId : to.type === "ADDRESS" && to.address === input.payee.address);
    if (!asked || !same) throw new Refusal("IDEMPOTENCY_CONFLICT");
    return view;
  }

  async function payer(userId: string, source: CreatePaymentRequest["source"]) {
    if (source.type === "WALLET") return { kind: "CLASSIC_G" as const, address: await walletAddress(userId, source.walletId) };
    const address = await who.accountOf(userId) ?? await who.adopt(userId);
    return address ? { kind: "CONTRACT_C" as const, address } : null;
  }

  async function termsOf(userId: string, input: CreatePaymentRequest): Promise<Terms> {
    const from = await payer(userId, input.source);
    const common = {
      networkId, destinationNetworkId: networkId, amountAtoms: input.amountAtoms, feeMode: input.feeMode, maxFeeAtoms: input.maxFeeAtoms,
    };
    if (input.kind === "GROUP_DEPOSIT") {
      on(flags.deposits, "payments.deposits");
      const member = await who.accountOf(userId);
      if (!member || !from) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      const vault = await who.groupVault(userId, input.groupId);
      return {
        ...common, kind: from.kind === "CLASSIC_G" ? "FUNDED_DEPOSIT" : "VAULT_DEPOSIT", payer: from,
        recipient: { kind: "CONTRACT_C", address: vault.vault, bindingVersion: 1 }, inputAssetId: USDC.id, outputAssetId: USDC.id,
        member: { kind: "CONTRACT_C", address: member }, deposit: await who.depositTerms(vault, input.amountAtoms),
      };
    }
    let recipient: Terms["recipient"];
    if (input.payee.type === "PERSON") {
      // A stranger, a blocker and nobody at all answer alike.
      if (!await who.isContact(userId, input.payee.personId)) throw new Refusal("RESOURCE_NOT_FOUND");
      const address = await who.accountOf(input.payee.personId);
      if (!address) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      recipient = { kind: "CONTRACT_C", address, bindingVersion: 1 };
    } else {
      const { address } = input.payee;
      recipient = { kind: address.startsWith("G") ? "CLASSIC_G" : "CONTRACT_C", address, bindingVersion: 0 };
    }
    const asset = ASSET_IDS[input.asset];
    const rest = { ...common, recipient, inputAssetId: asset, outputAssetId: asset, reference: input.reference ?? null };
    if (from) return { ...rest, kind: "PAYMENT", payer: from };
    // No account yet: the first payment creates it.
    on(flags.activation, "payments.activation");
    const fresh = await who.newAccount(userId);
    return {
      ...rest, kind: "CREATE_AND_PAY", payer: { kind: "CONTRACT_C", address: fresh.address }, factory: deployment.accountFactory, keyData: fresh.keyData,
    };
  }

  /** The key must be the member's to choose. Requests pass their own; only another service ever passes an ID. */
  async function createAs(userId: string, key: string, input: CreatePaymentRequest, intentId?: string): Promise<IntentView> {
    on(flags.engine, "payments");
    if (key.startsWith(INVOICE_KEY_PREFIX) && !deps.invoicing?.()) throw new Refusal("REQUEST_NOT_PAYABLE");
    const existing = await made(userId, key, input);
    if (existing) {
      if (intentId !== undefined && existing.id !== intentId) throw new Refusal("IDEMPOTENCY_CONFLICT");
      return existing;
    }
    await deployed();
    return engine.create(userId, key, await termsOf(userId, input), intentId);
  }

  async function holdings(address: string, codes: readonly (typeof WALLET_ASSETS)[number][] = WALLET_ASSETS): Promise<{ asset: "XLM" | "USDC" | "EURC"; atoms: string }[] | null> {
    const found = await Promise.all(codes.map(async (asset) => {
      // EURC is not one of the assets payments move, so it is not looked up in their list.
      const token = asset === "EURC" ? EURC.contract : requireAsset(ASSET_IDS[asset]).contract;
      const [read] = await readBalances(client, [{ token, holder: address }]).catch(() => []);
      return read ? { asset, atoms: read.atoms.toString() } : null;
    }));
    // A classic account without a trustline has no balance to read: it is left out, not shown as zero.
    const read = found.filter((b) => b !== null);
    return read.length ? read : null;
  }

  /** Said before anything is signed, where it can be read. */
  async function affordable(view: IntentView): Promise<void> {
    const { terms, quote } = view;
    // An account that does not exist yet can hold tokens, and reads like any other.
    // A payment moves only XLM or USDC, so nothing else is asked about.
    const held = await holdings(terms.payer.address, ["XLM", "USDC"]);
    if (!held) return;
    const need = new Map<string, bigint>([[symbolOf(terms.inputAssetId), BigInt(terms.amountAtoms)]]);
    // Before a quote exists, the least fee there is.
    const mode = terms.feeMode === "XLM" ? "XLM" as const : "USDC" as const;
    const fee = quote ? { asset: symbolOf(quote.assetId), atoms: BigInt(quote.atoms) }
      : { asset: mode, atoms: (mode === "XLM" ? (options.fees ?? FEES).xlm : (options.fees ?? FEES).usdc).floorAtoms };
    need.set(fee.asset, (need.get(fee.asset) ?? 0n) + fee.atoms);
    for (const [asset, atoms] of need) {
      const found = held.find((b) => b.asset === asset);
      if (found && BigInt(found.atoms) < atoms) throw new Refusal("NOT_ENOUGH_FUNDS", { field: asset });
    }
  }

  async function signingPayload(userId: string, id: string, choice: SigningChoice): Promise<PaymentSigningPayload> {
    await deployed();
    const request = await engine.requestSignature(userId, id);
    const { terms } = request.intent;
    const own = terms.kind === "CREATE_AND_PAY" ? terms.payer.address : await who.accountOf(userId);
    // Only shown; read while the approvals are prepared.
    const latest = outcome((async () => (await client.rpc()).getLatestLedger())());
    const signers: PaymentSigningPayload["signers"] = [];
    for (const [i, signer] of request.signers.entries()) {
      const unsignedEntry = request.entries.find((entry) => addressOf(entry) === signer.address) ?? request.entries[i]!;
      if (signer.address !== own) {
        signers.push({ type: "WALLET", address: signer.address, contexts: signer.contexts, unsignedEntry, signatureExpirationLedger: request.signatureExpirationLedger });
        continue;
      }
      const newAccount = terms.kind === "CREATE_AND_PAY" ? { factory: terms.factory, keyData: terms.keyData } : null;
      // A new account's address comes from its first passkey, so there is nothing to choose.
      const chosen = newAccount ? (await who.newAccount(userId)).credentialId : (await approvals.choose(userId, choice))?.credentialId;
      if (!chosen) throw new Refusal("SIGNATURE_INVALID", { field: "CREDENTIAL_UNKNOWN" });
      const approval = await approvals.prepare({ userId, credentialId: chosen, unsignedEntry, ...(newAccount ? { newAccountFactory: newAccount.factory } : {}) }, origin);
      await keepEntryApproval(pool, id, signer.address, approval);
      signers.push({
        type: "PASSKEY", address: signer.address, contexts: signer.contexts, credentialId: approval.credentialId, unsignedEntry,
        contextRuleIds: Array<number>(signer.contexts).fill(approval.contextRuleId), newAccount, publicKey: approval.publicKey, expiresAt: approval.expiresAt,
      });
    }
    return {
      paymentId: id, intentHash: request.intentHash, networkPassphrase: client.network.passphrase,
      expiresAt: new Date(request.intent.expiresAt * 1000).toISOString(), expiresLedger: request.intent.expiresLedger,
      ledger: (await latest)().sequence,
      shown: request.shown as PaymentSigningPayload["shown"], signers,
    };
  }

  async function authorise(userId: string, id: string, input: AuthorisePaymentRequest): Promise<IntentView> {
    on(flags.engine, "payments");
    const view = await engine.get(userId, id);
    if (view.state !== "AWAITING_SIGNATURE") throw new Refusal("INTENT_STATE", { state: view.state });
    // Exactly the signers asked, before any passkey approval is used up: one used on half a set cannot be given again.
    const { rows: asked } = await pool.query<{ unsigned_entries: string[] }>("SELECT unsigned_entries FROM payment_authorisations WHERE intent_id = $1", [id]);
    const named = (addresses: readonly (string | null)[]) => [...addresses].sort().join();
    if (named(input.signatures.map((s) => s.address)) !== named((asked[0]?.unsigned_entries ?? []).map(addressOf))) {
      throw new Refusal("SIGNATURE_INVALID", { field: "SIGNERS" });
    }
    const signed: string[] = [];
    // Wallet entries first: nothing of a passkey approval is checked for a request that was wrong anyway.
    for (const given of input.signatures) {
      if (!("signedEntry" in given)) continue;
      const unsigned = asked[0]!.unsigned_entries.find((entry) => addressOf(entry) === given.address)!;
      if (!walletSigned(unsigned, given.signedEntry, client.network.passphrase)) throw new Refusal("SIGNATURE_INVALID", { field: "WALLET" });
      signed.push(given.signedEntry);
    }
    // Used up only where the signed entries are stored: until then the same answer may be sent again.
    const passkeys: CheckedEntry[] = [];
    for (const given of input.signatures) {
      if (!("passkey" in given)) continue;
      const { rows } = await pool.query<{ approval: EntryApproval }>(
        "SELECT approval FROM payment_entry_approvals WHERE intent_id = $1 AND signer = $2", [id, given.address]);
      if (!rows[0] || rows[0].approval.userId !== userId) throw new Refusal("SIGNATURE_INVALID", { field: "APPROVAL_UNKNOWN" });
      const checked = await approvals.check(rows[0].approval, given.passkey, { userId, origin });
      passkeys.push(checked);
      signed.push(checked.signed);
    }
    return engine.authorise(userId, id, signed, async (db) => { for (const passkey of passkeys) await passkey.use(db); });
  }

  const port: PaymentPort = {
    list: (userId) => plain(async () => {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM payment_intents WHERE user_id = $1 AND network_id = $2 AND terms->>'kind' <> 'SWAP' ORDER BY created_at DESC, id LIMIT 50", [userId, networkId]);
      return { payments: await Promise.all(rows.map(async (r) => dto(await engine.get(userId, r.id)))) };
    }),
    create: (userId, key, input) => plain(async () => {
      if (key.startsWith(REQUEST_KEY_PREFIX) || key.startsWith(INVOICE_KEY_PREFIX)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
      return dto(await createAs(userId, key, input));
    }),
    get: (userId, id) => mine(userId, id, async () => {
      let view = await engine.get(userId, id);
      // Reading may find out what happened to a sent payment. It never sends.
      if (view.state === "SUBMITTED" || view.state === "UNKNOWN") view = await engine.refresh(id).catch(() => view);
      return dto(await seen(view));
    }),
    quote: (userId, id) => mine(userId, id, async () => {
      await deployed();
      // A simulation of an unaffordable payment only fails: say why before it is run.
      const draft = await engine.get(userId, id);
      if (draft.state === "DRAFT") await affordable(draft);
      const view = await engine.quote(userId, id);
      await affordable(view);
      return dto(view);
    }),
    signingPayload: (userId, id, input, sessionHash) => mine(userId, id, () => signingPayload(userId, id, { sessionHash, credentialId: input.credentialId })),
    authorise: (userId, id, input) => mine(userId, id, async () => dto(await authorise(userId, id, input))),
    submit: (userId, id) => mine(userId, id, async () => dto(await seen(await inTurn(engine, userId, id)))),
    cancel: (userId, id) => mine(userId, id, async () => dto(await engine.cancel(userId, id))),

    balances: (userId) => plain(async () => {
      let address = await who.accountOf(userId);
      const deployedAccount = address !== null;
      if (!address) address = (await pool.query<{ address: string }>("SELECT address FROM payment_new_accounts WHERE user_id = $1", [userId])).rows[0]?.address ?? null;
      const linked = await wallets.list(userId);
      return {
        networkId,
        account: address ? { address, deployed: deployedAccount, balances: await holdings(address) } : null,
        wallets: await Promise.all(linked.map(async (w) => ({ walletId: w.id, address: w.address, balances: await holdings(w.address) }))),
      };
    }),

    receive: (userId) => plain(async () => {
      const answer = (status: "READY" | "NOT_DEPLOYED" | "UNAVAILABLE", address: string | null, reason: string | null = null) =>
        ({ status, address, reason, networkId, assets: [...WALLET_ASSETS] });
      try {
        if (await who.accountOf(userId) ?? await who.adopt(userId)) {
          const address = await bindings.requireVerified(userId);
          const earlier = (await pool.query<{ address: string }>("SELECT address FROM payment_new_accounts WHERE user_id = $1 AND address <> $2", [userId, address])).rows[0];
          return { ...answer("READY", address), ...(earlier ? { earlierAddress: earlier.address } : {}) };
        }
        // Money sent there can only be moved if this service will create the account.
        if (!flags.activation) return answer("UNAVAILABLE", null, "ACTIVATION_OFF");
        await deployed();
        return answer("NOT_DEPLOYED", (await who.newAccount(userId)).address);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return answer("UNAVAILABLE", null, error.detail.field ?? error.code);
      }
    }),

    activationQuote: (userId) => plain(async () => {
      if (await who.accountOf(userId) ?? await who.adopt(userId)) return { status: "ACTIVE" as const, grant: null, payWithFirstPayment: false };
      if (!flags.activation) return { status: "UNAVAILABLE" as const, grant: null, payWithFirstPayment: false };
      const grant = await openGrant(userId);
      return {
        status: grant ? "GRANTED" as const : "NEEDS_PAYER" as const,
        grant: grant ? { source: grant.source, maxFeeStroops: grant.max_fee_stroops, expiresAt: grant.expires_at.toISOString() } : null,
        payWithFirstPayment: flags.engine && flags.relayed,
      };
    }),
    activate: (userId) => plain(() => activate(userId)),

    capabilities: async () => [
      { capability: "payments", status: flags.engine ? "ENABLED" : "DISABLED" },
      { capability: "payments.relayed", status: flags.engine && flags.relayed ? "ENABLED" : "DISABLED" },
      { capability: "payments.activation", status: flags.activation ? "ENABLED" : "DISABLED" },
      { capability: "payments.deposits", status: flags.engine && flags.deposits && deps.pins ? "ENABLED" : "DISABLED" },
    ],
  };

  interface Grant { id: string; source: "TESTNET_BUDGET" | "GROUP_SPONSOR" | "INVITER"; max_fee_stroops: string; expires_at: Date }
  async function openGrant(userId: string): Promise<Grant | null> {
    const { rows } = await pool.query<Grant>(
      `SELECT id, source, max_fee_stroops::text, expires_at FROM activation_grants
       WHERE user_id = $1 AND network_id = $2 AND epoch = $3 AND state = 'GRANTED' AND expires_at > now()`, [userId, networkId, STELLAR_TESTNET_EPOCH]);
    return rows[0] ?? null;
  }

  const activationRef = (grantId: string) => `activate:${grantId}`;
  /** The relayer is shared, so the pipeline may look at other rows on the way. Those are left to their own engine. */
  const activationPipeline = (grantId: string, userId: string, address: string) => createPipeline({
    client, store, envelopeSigner: relayer, ...poll,
    verifyEffect: async (record) => record.actionKey === activationRef(grantId)
      ? { ok: await who.adopt(userId) === address, effect: { account: address } } : null,
  });

  /**
   * Once the ledger has said, the grant is used and what was charged replaces what was held. A failed creation needs a
   * new grant. While the outcome is open, the whole amount stays held.
   */
  async function settleActivation(grantId: string, held: bigint, record: ExecutionRecord): Promise<void> {
    const charged = record.effect?.feeCharged;
    const final = record.state === "RECONCILED" || record.state === "FAILED" || record.state === "REJECTED" || (record.state === "CONFIRMED" && charged !== undefined);
    if (!final) return;
    // A success that no receipt priced is counted at the most it could have cost.
    const spent = charged === undefined ? (record.state === "RECONCILED" ? held : 0n) : BigInt(String(charged));
    await withTransaction(pool, async (db) => {
      await db.query("UPDATE activation_grants SET state = 'USED' WHERE id = $1 AND state = 'GRANTED'", [grantId]);
      await settleFee(db, networkId, activationRef(grantId), spent);
    });
  }

  /** Follows activations whose money is still held: looked up by hash, never built again. */
  async function sweepActivations(): Promise<string[]> {
    const { rows } = await pool.query<{ id: string; user_id: string; max_fee_stroops: string; gone: boolean }>(
      `SELECT g.id, g.user_id, g.max_fee_stroops::text, (g.state = 'REVOKED' OR g.expires_at < now() - interval '10 minutes') AS gone
         FROM activation_grants g JOIN sponsor_budget_entries r ON r.budget = 'payments' AND r.entry = 'RESERVE' AND r.reference = 'activate:' || g.id::text
        WHERE g.network_id = $1 AND NOT EXISTS (SELECT 1 FROM sponsor_budget_entries s WHERE s.budget = r.budget AND s.reference = r.reference AND s.entry = 'RELEASE')
        ORDER BY r.id LIMIT 100`, [networkId]);
    const problems: string[] = [];
    for (const grant of rows) {
      try {
        const found = await pool.query<{ id: string; signed: boolean }>(
          "SELECT id, state NOT IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED') AS signed FROM executions WHERE action_key = $1", [activationRef(grant.id)]);
        const execution = found.rows[0];
        if (execution?.signed) {
          const pipeline = activationPipeline(grant.id, grant.user_id, (await who.newAccount(grant.user_id)).address);
          await settleActivation(grant.id, BigInt(grant.max_fee_stroops), await pipeline.reconcileById(execution.id));
        } else if (grant.gone) {
          // Nothing was ever signed and the grant can no longer be used, so nothing can be charged.
          await withTransaction(pool, (db) => settleFee(db, networkId, activationRef(grant.id), 0n));
        }
      } catch {
        problems.push(`activation ${grant.id}: UNAVAILABLE`);
      }
    }
    return problems;
  }

  /** Has the factory create the member's account, paid by the relayer, under a grant that is used once. */
  async function activate(userId: string) {
    if (await who.accountOf(userId) ?? await who.adopt(userId)) return { status: "ACTIVE" as const, address: await who.accountOf(userId), txHash: null };
    on(flags.activation, "payments.activation");
    await deployed();
    const fresh = await who.newAccount(userId);
    const grant = await openGrant(userId);
    if (!grant) throw new Refusal("ACTIVATION_NOT_GRANTED");
    // Held before anything is sent, so that activations asked for at once cannot together spend past the grant.
    await withTransaction(pool, (db) => holdFee(db, networkId, activationRef(grant.id), BigInt(grant.max_fee_stroops)));
    const record = await activationPipeline(grant.id, userId, fresh.address).run({
      actionKey: activationRef(grant.id), kind: "ACCOUNT_DEPLOY", source: relayer.publicKey,
      call: { contract: deployment.accountFactory, fn: "create", args: [xdr.ScVal.scvBytes(Buffer.from(fresh.keyData, "hex"))] },
      auth: [], maxFeeStroops: BigInt(grant.max_fee_stroops),
    });
    await settleActivation(grant.id, BigInt(grant.max_fee_stroops), record);
    if (record.state === "RECONCILED") return { status: "ACTIVE" as const, address: fresh.address, txHash: record.txHash };
    const status = record.state === "FAILED" || record.state === "REJECTED" ? "FAILED" as const : record.state === "UNKNOWN" ? "UNKNOWN" as const : "PENDING" as const;
    return { status, address: null, txHash: record.txHash };
  }

  return { engine, port, who, createAs, dto, seen, sweepActivations };
}
export type Payments = ReturnType<typeof createPayments>;

/**
 * Whether `signedXdr` is exactly the entry asked for, carrying a good signature by the wallet's own key. The node checks
 * this again with everything else; it is checked here first because a passkey approval given beside it is used up.
 */
function walletSigned(unsignedXdr: string, signedXdr: string, passphrase: string): boolean {
  try {
    const signed = xdr.SorobanAuthorizationEntry.fromXdr(signedXdr, "base64");
    const credentials = credentialsOf(signed)!;
    const address = Address.fromScAddress(credentials.address).toString();
    const [only, ...more] = scValToNative(credentials.signature) as { public_key: Uint8Array; signature: Uint8Array }[];
    const key = Keypair.fromPublicKey(address);
    if (!only || more.length || !Buffer.from(only.public_key).equals(key.rawPublicKey())) return false;
    const payload = hash(buildAuthorizationEntryPreimage(signed, credentials.signatureExpirationLedger, passphrase).toXdr());
    if (!key.verify(payload, Buffer.from(only.signature))) return false;
    // Everything but the signature is what was asked, the expiry included.
    const asked = xdr.SorobanAuthorizationEntry.fromXdr(unsignedXdr, "base64");
    const wanted = credentialsOf(asked)!;
    return signed.credentials.type === asked.credentials.type && String(credentials.nonce) === String(wanted.nonce)
      && credentials.signatureExpirationLedger === wanted.signatureExpirationLedger
      && address === Address.fromScAddress(wanted.address).toString()
      && signed.rootInvocation.toXdr("base64") === asked.rootInvocation.toXdr("base64");
  } catch {
    return false;
  }
}

function addressOf(entryXdr: string): string | null {
  const credentials = credentialsOf(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64"));
  return credentials ? Address.fromScAddress(credentials.address).toString() : null;
}
