/**
 * The member's side of an arrival. The server chooses who is paid and where it goes back to, derives the receiver's
 * address itself and proves address, code, configuration, recipient and trustlines as the burn is given out.
 * Nothing here sends a source transaction or signs for a member, and no amount or address is taken on trust.
 */
import { createHash } from "node:crypto";
import { StrKey, type xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import {
  arrivalRequestOfIntent, createArrivalFundingService, expectedReceiverConfig, normalizeArrivalRequest, receiverArgs, receiverSalt,
  type ArrivalChainPort, type ArrivalClaimStatus, type ArrivalDatabaseStore, type ArrivalIntent, type ArrivalOwner, type ArrivalRouteGate,
  type ArrivalRow,
} from "@sync-stellar/funding";
import {
  ARC, ARRIVAL_RECEIVER, DEPOSIT_RECEIVER_CODE_HASH, verifiedReceiver, EVM_CHAINS, STELLAR, arrivalPairForSource, arrivalRouteStatus, assertArrivalRouteEnabled, chainOf,
  describeArrivalBurn, personalAccount, verifiedArrivalReceiver,
} from "@sync-stellar/plugin-cctp";
import { isPublicCode } from "../errors.ts";
import type { ArrivalQuote, ArrivalQuoteRequest, ArrivalStatus, GuestArrivalQuoteRequest, MyArrivals } from "@sync-stellar/schemas";
import { contractIdFor } from "@sync-stellar/sponsor";
import type { ArrivalsPort } from "./port.ts";

/** What the invoice service is asked. Implemented beside it; without it no invoice can be paid from another chain. */
export interface ArrivalInvoicePort {
  /**
   * The signed terms of the invoice a checkout link names: its commitment as `claimId`, its receiving address, its exact
   * amount in USDC atoms and when the invoice expires (Unix seconds). Refused unless it can be paid now.
   */
  terms(checkoutToken: string, guest: boolean): Promise<{ ref: string; claimId: string; recipient: string; amountAtoms: bigint; expiresAt: number }>;
  /** Refused while anyone else's payment of it may still land, or it can no longer be paid. */
  open(ref: string, guest: boolean): Promise<void>;
  /** The invoice a checkout link names. */
  refOf(checkoutToken: string): Promise<string>;
  /** Whether money on Stellar may still pay it. Refuses while a payment made here may still land. */
  status(ref: string, now: number): Promise<ArrivalClaimStatus>;
  /** What the invoice made of a credit. */
  outcome(ref: string, txHash: string): Promise<{ settles: boolean; exception: string | null } | null>;
}

export interface ArrivalReceiverDeployer {
  /** The address this server's deployer account gives that salt. */
  readonly deployer: string;
  /** Creates the receiver unless the chain already has it. */
  deploy(request: { userId: string; salt: Buffer; constructorArgs: xdr.ScVal[] }): Promise<void>;
}

export interface ArrivalsDeps {
  /** Money into a group, prepared elsewhere; without it that route answers that it is unavailable. */
  readonly intoGroup?: ArrivalsPort["intoGroup"];
  readonly store: ArrivalDatabaseStore;
  readonly chain: ArrivalChainPort;
  readonly passphrase: string;
  /** Without a fee sponsor no receiver can be created. */
  readonly receivers?: ArrivalReceiverDeployer;
  /** The member's passkey account, only while its code and rules on chain match their passkeys. */
  readonly ownAccount: (userId: string) => Promise<string | null>;
  readonly invoices?: ArrivalInvoicePort;
  /** Defaults to the pair flags of plugins/cctp, every one off. */
  readonly gate?: ArrivalRouteGate;
  /** Whether this chain and Stellar still show the pinned code, asked of two nodes. Absent only in tests. */
  readonly pinned?: (sourceDomain: number) => Promise<boolean>;
  /**
   * Whether the worker that follows a burn to its end has been seen lately. While it has not, nothing new is offered or
   * given out. What was given out is listed, named and finished either way.
   */
  readonly following?: () => Promise<boolean>;
}

/** How long a person's receiver stays payable. After it only the recovery address can be paid. */
const PERSONAL_SECONDS = 24 * 3600;
/** A burn is not offered when the receiver would close before it could well arrive. */
const MIN_SECONDS = 30 * 60;
/**
 * An invoice's receiver pays for this long at most, and never past the invoice: until it expires anybody can push the
 * money to the merchant, even of an invoice since voided or paid.
 */
const INVOICE_SECONDS = 6 * 3600;
/**
 * A receiver's constructor extends the code all receivers share once it has under 30 days left (5 second ledgers), and
 * whoever creates that receiver pays for it, many times a receiver's own cost. Storage upkeep renews it earlier; nothing
 * is quoted or created once it has not. The hour over is for the time until the creation lands.
 */
const MIN_CODE_LEDGERS = 30 * 17_280 + 720;
/** On top of the source chain's standard finality: approving and burning there, then minting and settling here. */
const HANDLING_SECONDS = 15 * 60;

/** The least time an invoice's receiver must still have. A source with no finality figure is refused. */
function invoiceMinSeconds(sourceDomain: number): number {
  const finality = arrivalRouteStatus(sourceDomain).standardFinalitySeconds;
  if (finality === null) throw new Refusal("CCTP_BLOCKED_PROVIDER", { field: "sourceDomain" });
  return finality + HANDLING_SECONDS;
}

/** A refusal the route can show: the public code, with the internal one in `field`. */
function shown(error: unknown): unknown {
  if (!(error instanceof Refusal) || isPublicCode(error.code)) return error;
  const field = error.code;
  if (field === "INTENT_NOT_FOUND") return new Refusal("RESOURCE_NOT_FOUND");
  if (field === "INTENT_EXPIRING") return new Refusal("OPERATION_EXPIRED", { field });
  if (/^CCTP_(ROUTE_DISABLED|BLOCKED_PROVIDER)$|^RECEIVER_/.test(field)) return new Refusal("CAPABILITY_UNAVAILABLE", { field });
  if (/^(READ_|EVENT_)|RECONCILIATION/.test(field)) return new Refusal("READ_UNAVAILABLE", { field });
  return /^(CCTP_|SOURCE_|INTENT_|CLAIM_)/.test(field) ? new Refusal("REQUEST_INVALID", { field }) : error;
}

export function createArrivalsPort(deps: ArrivalsDeps): ArrivalsPort {
  const { store, chain } = deps;
  const gate: ArrivalRouteGate = deps.gate ?? { assert: (source, destination) => assertArrivalRouteEnabled(source, destination) };
  const service = createArrivalFundingService({ chain, store, gate });

  const invoices = (): ArrivalInvoicePort => {
    if (!deps.invoices) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "invoices" });
    return deps.invoices;
  };

  async function codeKeptAlive(): Promise<void> {
    if ((await chain.receiverCodeLedgersLeft()) < MIN_CODE_LEDGERS) throw new Refusal("RECEIVER_CODE_EXPIRING");
  }

  async function someoneFollows(): Promise<void> {
    if (deps.following && !(await deps.following())) throw new Refusal("CCTP_ROUTE_DISABLED", { field: "worker" });
  }

  /** The member's own passkey account, proven now. */
  async function proveOwn(userId: string, address: string, field: string): Promise<void> {
    if ((await deps.ownAccount(userId)) !== address) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field });
  }

  /** The receiver address this server derives from the terms. A stored address that differs is never paid. */
  function derivedAddress(intent: ArrivalIntent): { address: string; salt: Buffer } {
    if (!deps.receivers) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "sponsor" });
    const salt = receiverSalt(expectedReceiverConfig(intent));
    return { salt, address: contractIdFor(deps.passphrase, deps.receivers.deployer, salt) };
  }

  /** The server's setting names the route, and the chain behind it is still the one pinned. */
  async function routeOpen(sourceDomain: number): Promise<void> {
    gate.assert(sourceDomain, STELLAR.domain);
    if (deps.pinned && !(await deps.pinned(sourceDomain))) throw new Refusal("CCTP_ROUTE_DISABLED", { field: "pins" });
  }

  function summaryOf(intent: ArrivalIntent): NonNullable<ArrivalQuote["summary"]> {
    const d = intent.destination;
    // For the lines shown only. No call is ever built from a receiver that was not read from the chain.
    const recipient = d.type === "ACCOUNT" ? personalAccount(d.address)
      : intent.kind === "GROUP"
        ? verifiedReceiver({ address: d.address, kind: "GROUP", codeHash: DEPOSIT_RECEIVER_CODE_HASH, pinnedCodeHash: DEPOSIT_RECEIVER_CODE_HASH })
        : verifiedArrivalReceiver({ address: d.address, kind: intent.kind, codeHash: ARRIVAL_RECEIVER.codeHash });
    const shownBurn = describeArrivalBurn({
      kind: intent.kind, sourceDomain: intent.sourceDomain, recipient, claimId: intent.claimId, amountAtoms: intent.amountAtoms, maxFeeAtoms: intent.maxFeeAtoms,
      feeCapAtoms: intent.feeCapAtoms, minReceivedAtoms: intent.minReceivedAtoms,
    });
    const payee = d.type === "ACCOUNT" ? d.address : d.recipient;
    return {
      lines: [...shownBurn.lines, `Paid to: ${payee}`, `If it cannot be paid, it goes back to: ${intent.recovery}`,
        ...(intent.kind === "INVOICE" && d.type === "RECEIVER" ? [
          `This invoice is paid once. This payment can reach it until ${new Date(d.expiresAt * 1000).toISOString()}; money that arrives later comes back to ${intent.recovery}.`,
          "If the invoice is voided or paid another way before then, your money can still reach the business, which would have to return it.",
        ] : [])],
      sourceChainId: shownBurn.sourceChainId, burnAmountAtoms: shownBurn.burnAmountAtoms.toString(), burnAmountCctp: shownBurn.burnAmountCctp.toString(),
      maxFeeAtoms: shownBurn.maxFeeAtoms.toString(), minReceivedAtoms: shownBurn.minReceivedAtoms.toString(),
      recipientType: shownBurn.recipientType, recipientAddress: shownBurn.recipientAddress, payee, recovery: intent.recovery, irreversible: true,
      receiver: receiverTerms(intent),
    };
  }

  /** Everything the receiver's address is computed from, so that a screen can compute it too. */
  function receiverTerms(intent: ArrivalIntent): NonNullable<ArrivalQuote["summary"]>["receiver"] {
    if (intent.destination.type !== "RECEIVER" || intent.kind === "GROUP" || !deps.receivers) return null;
    const c = expectedReceiverConfig(intent);
    return {
      deployer: deps.receivers.deployer, salt: receiverSalt(c).toString("hex"), networkPassphrase: deps.passphrase, codeHash: ARRIVAL_RECEIVER.codeHash,
      asset: c.asset, recipient: c.recipient, claimId: c.claimId, minAtoms: c.minAmount.toString(), maxAtoms: c.maxAmount.toString(),
      recovery: c.recovery, expiresAt: c.expiresAt,
    };
  }

  function quoted(arrival: ArrivalRow): ArrivalQuote {
    const intent = arrival.intent;
    const pair = arrivalRouteStatus(intent.sourceDomain);
    return {
      id: intent.id, canBurn: arrival.burnIssuedAt === null, reason: arrival.burnIssuedAt === null ? null : "BURN_ALREADY_ISSUED",
      pair: { id: pair.id, flag: pair.flag, status: pair.status }, claimId: intent.claimId,
      expiresAt: intent.destination.type === "RECEIVER" ? intent.destination.expiresAt : null, summary: summaryOf(intent),
    };
  }

  const refused = (reason: string, sourceDomain: number): ArrivalQuote => {
    const pair = arrivalPairForSource(sourceDomain);
    return { id: null, canBurn: false, reason, pair: pair ? { id: pair.id, flag: pair.flag, status: pair.status } : null, claimId: null, expiresAt: null, summary: null };
  };

  /** A member's request, or a guest's: a guest names where their money goes back to, and nothing else. */
  type Asked = ArrivalQuoteRequest | (GuestArrivalQuoteRequest & { kind: "INVOICE"; invoice: string });

  /** The terms of a request, from the server's own knowledge of who is paid. Throws for anything not supported. */
  async function termsFor(owner: ArrivalOwner, input: Asked, key: string): Promise<{ intent: ArrivalIntent; claimRef: string | null }> {
    let own: string;
    if (typeof owner === "string") {
      const proven = await deps.ownAccount(owner);
      if (!proven) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "account" });
      own = proven;
    } else {
      own = (input as GuestArrivalQuoteRequest).refundAddress;
      // It must exist and be able to hold the asset, or what comes back could not be paid out.
      await chain.verifyAccount(own, "ACCOUNT");
    }
    const now = chain.now();
    let payee: string, amountAtoms: bigint, maxFeeAtoms: bigint, claimId: string, claimRef: string | null = null, expiresAt: number;
    if (input.kind === "PERSONAL") {
      payee = own;
      amountAtoms = BigInt(input.amountAtoms);
      maxFeeAtoms = BigInt(input.maxFeeAtoms);
      claimId = createHash("sha256").update(JSON.stringify(["sync-stellar/arrival-claim/1", owner, key])).digest("hex");
      expiresAt = now + PERSONAL_SECONDS;
    } else {
      const invoice = await invoices().terms(input.invoice, typeof owner !== "string");
      ({ recipient: payee, amountAtoms, claimId } = invoice);
      expiresAt = Math.min(invoice.expiresAt, now + INVOICE_SECONDS);
      claimRef = invoice.ref;
      maxFeeAtoms = 0n;
      if (expiresAt < now + invoiceMinSeconds(input.sourceDomain)) throw new Refusal("INTENT_EXPIRING", { field: "invoice" });
      if (await store.claimUsed(claimId)) throw new Refusal("CLAIM_ALREADY_CLAIMED", { field: "claimId" });
      if (await store.receiverHeld(claimId, now)) throw new Refusal("INVOICE_PAYING");
    }
    const terms = { kind: input.kind, sourceDomain: input.sourceDomain, claimId, amountAtoms, maxFeeAtoms, recovery: own };
    // The address follows from the terms, which include everything but the address itself.
    const draft = normalizeArrivalRequest({ ...terms, destination: { type: "RECEIVER", address: PLACEHOLDER, recipient: payee, expiresAt } });
    const { address } = derivedAddress(draft);
    return { intent: normalizeArrivalRequest({ ...terms, destination: { type: "RECEIVER", address, recipient: payee, expiresAt } }), claimRef };
  }

  async function quote(owner: ArrivalOwner, input: Asked, key: string): Promise<ArrivalQuote> {
    // A lost answer: the same key finds the arrival it made.
    const earlier = await store.ownedByKey(owner, key);
    if (earlier) return quoted(earlier);
    try {
      if (arrivalRouteStatus(input.sourceDomain).status === "BLOCKED_PROVIDER") throw new Refusal("CCTP_BLOCKED_PROVIDER", { field: "sourceDomain" });
      if (input.sourceToken.toLowerCase() !== chainOf(input.sourceDomain).usdc.toLowerCase()) {
        throw new Refusal("CCTP_UNSUPPORTED_TOKEN", { field: "sourceToken" });
      }
      await routeOpen(input.sourceDomain);
      await someoneFollows();
      await codeKeptAlive();
      const { intent, claimRef } = await termsFor(owner, input, key);
      const d = intent.destination;
      if (d.type === "RECEIVER") await chain.verifyAccount(d.recipient, "RECEIVER_PAYEE");
      return quoted(await store.insert(intent, owner, key, claimRef));
    } catch (error) {
      if (!(error instanceof Refusal) || /^(READ_|EVENT_)|^INTENT_CONFLICT$/.test(error.code)) throw shown(error);
      return refused(error.code, input.sourceDomain);
    }
  }

  /** `mine` narrows a guest's arrivals to the invoice whose link they hold. */
  async function mine(owner: ArrivalOwner, id: string, invoiceRef?: string): Promise<ArrivalRow | null> {
    const arrival = await store.owned(owner, id);
    return arrival && (invoiceRef === undefined || arrival.claimRef === invoiceRef) ? arrival : null;
  }

  /** The source chains a member may be offered now: pinned, switched on and unchanged. Arc is first. */
  async function sources(): Promise<MyArrivals["sources"]> {
    if (!deps.receivers) return [];
    try {
      await someoneFollows();
      await codeKeptAlive();
    } catch {
      // Not readable now: nothing is offered. What is already under way is still listed.
      return [];
    }
    const offered = await Promise.all(EVM_CHAINS.map(async (c) => {
      // One chain that is off or cannot be checked takes nothing from the others.
      if (!(await routeOpen(c.domain).then(() => true, () => false))) return null;
      return { sourceDomain: c.domain, chainId: c.chainId, sourceName: c.name, sourceToken: c.usdc, minutes: Math.ceil(c.usualSeconds / 60) };
    }));
    return offered.filter((o) => o !== null);
  }

  async function burn(owner: ArrivalOwner, id: string, invoiceRef?: string) {
    const arrival = await mine(owner, id, invoiceRef);
    if (!arrival) throw new Refusal("RESOURCE_NOT_FOUND");
    try {
      const intent = arrival.intent;
      if (arrival.burnIssuedAt !== null) throw new Refusal("BURN_ALREADY_ISSUED");
      await routeOpen(intent.sourceDomain);
      await someoneFollows();
      const now = chain.now();
      if (intent.kind === "INVOICE") {
        await invoices().open(arrival.claimRef!, typeof owner !== "string");
        if (await store.claimUsed(intent.claimId)) throw new Refusal("CLAIM_ALREADY_CLAIMED", { field: "claimId" });
      }
      if (await store.getCredit(intent.claimId)) throw new Refusal("CLAIM_ALREADY_CREDITED", { field: "claimId" });
      if (typeof owner === "string") await proveOwn(owner, intent.recovery, "recovery");
      else await chain.verifyAccount(intent.recovery, "ACCOUNT");
      const d = intent.destination;
      if (d.type === "RECEIVER") {
        const needed = intent.kind === "INVOICE" ? invoiceMinSeconds(intent.sourceDomain) : Math.max(MIN_SECONDS, invoiceMinSeconds(intent.sourceDomain));
        if (d.expiresAt < now + needed) throw new Refusal("INTENT_EXPIRING", { field: "expiresAt" });
        if (intent.kind === "PERSONAL") await proveOwn(owner as string, d.recipient, "recipient");
        // A group's receiver was made with its intent, and is proven from the chain below, not made again.
        const own = intent.kind === "GROUP";
        if (own && !(await store.claimStatus(intent, now)).claimable) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "RECEIVER_GROUP_CLOSED" });
        if (!own) {
        const { address, salt } = derivedAddress(intent);
        if (address !== d.address) throw new Refusal("RECEIVER_ADDRESS_MISMATCH", { field: "address" });
        const made = (await chain.receiverInfo(address)).exists;
        if (!made) await codeKeptAlive();
        if (intent.kind === "INVOICE") await store.holdReceiver(id, now);
        if (!made) {
          // A guest has no account to count against: their receivers are counted against the invoice.
          await deps.receivers!.deploy({ userId: typeof owner === "string" ? owner : arrival.claimRef!, salt, constructorArgs: receiverArgs(expectedReceiverConfig(intent)) });
        }
        }
      }
      // Reads the destination again and issues once.
      const plan = await service.prepareBurn(arrivalRequestOfIntent(intent));
      return {
        id: plan.intentId, chainId: plan.burn.chainId, approve: { to: plan.approve.to, data: plan.approve.data },
        burn: { to: plan.burn.to, data: plan.burn.data }, expiresAt: d.type === "RECEIVER" ? d.expiresAt : null,
        lines: summaryOf(intent).lines,
      };
    } catch (error) {
      throw shown(error);
    }
  }

  async function source(owner: ArrivalOwner, id: string, txHash: string, invoiceRef?: string): Promise<void> {
    if (!(await mine(owner, id, invoiceRef))) throw new Refusal("RESOURCE_NOT_FOUND");
    try {
      await service.recordSource(id, txHash);
    } catch (error) {
      throw shown(error);
    }
  }

  /** What happens to money that did not, or cannot, pay, in words the payer is shown. */
  async function outlook(arrival: ArrivalRow, state: ArrivalStatus["state"], creditTx: string | null): Promise<string | null> {
    const d = arrival.intent.destination;
    const back = arrival.intent.recovery;
    const when = d.type === "RECEIVER" ? new Date(d.expiresAt * 1000).toISOString() : null;
    if (state === "RECOVERY_NEEDED") return `This cannot pay. The money goes back to ${back}${when ? ` after ${when}` : ""}.`;
    if (state === "RECOVERED") return `The money went back to ${back}.`;
    if (arrival.intent.kind !== "INVOICE") return null;
    if (state === "PAID_WITHOUT_CREDIT") return "The business received the money, but it did not pay the invoice. Ask the business to return it.";
    if (state === "CREDITED" && creditTx) {
      const made = await deps.invoices?.outcome(arrival.claimRef!, creditTx);
      if (!made) return "The business received the money. The invoice has not been updated yet.";
      if (!made.settles) return `The business received the money, but it did not pay the invoice (${made.exception}). The business has been told and can return it.`;
    }
    return null;
  }

  async function status(owner: ArrivalOwner, id: string, invoiceRef?: string): Promise<ArrivalStatus | null> {
    const arrival = await mine(owner, id, invoiceRef);
    if (!arrival) return null;
    const intent = arrival.intent;
    const d = intent.destination;
    const [named, claims, recoveries, credit] = await Promise.all([store.sources(id), store.claims(id), store.recoveries(id), store.getCredit(intent.claimId)]);
    // A hash given up as never found is not a failed transfer, and is not shown as one.
    const sources = named.filter((s) => s.reason !== "SOURCE_TX_NOT_FOUND");
    const credited = claims.some((c) => c.state === "CREDITED");
    const minted = sources.some((s) => s.state === "MINTED");
    let stuck = claims.length > 0 && claims.every((c) => c.state === "RECOVERY_REQUIRED");
    if (!stuck && !credited && d.type === "RECEIVER" && claims.length) {
      // Voided, paid another way or past its deadline: the money is on its way back, not to the recipient.
      stuck = chain.now() >= d.expiresAt
        || (intent.kind === "INVOICE" && !!deps.invoices && !(await deps.invoices.status(arrival.claimRef!, chain.now()).catch(() => ({ claimable: true }))).claimable);
    }
    const state: ArrivalStatus["state"] = arrival.note === "PAID_WITHOUT_CLAIM" ? "PAID_WITHOUT_CREDIT"
      : credited ? "CREDITED"
        : recoveries.length ? "RECOVERED"
          : stuck ? "RECOVERY_NEEDED"
            : claims.length || minted ? "DESTINATION_PENDING"
              : sources.some((s) => s.state === "SENT") ? "AWAITING_ATTESTATION"
                : sources.some((s) => s.state === "SUBMITTED") ? "BRIDGING"
                  : sources.length ? "SOURCE_REJECTED"
                    : arrival.burnIssuedAt === null ? "READY" : "AWAITING_SOURCE";
    const creditTx = credited && credit ? credit.txHash : null;
    return {
      outlook: await outlook(arrival, state, creditTx),
      id, kind: intent.kind, sourceDomain: intent.sourceDomain, state, claimId: intent.claimId, amountAtoms: intent.amountAtoms.toString(),
      minReceivedAtoms: intent.minReceivedAtoms.toString(), recipient: d.address, payee: d.type === "ACCOUNT" ? d.address : d.recipient,
      recovery: intent.recovery, expiresAt: d.type === "RECEIVER" ? d.expiresAt : null,
      sources: sources.map((s) => ({ txHash: `0x${s.sourceTx}`, state: s.state, reason: s.reason, destinationTxHash: s.destinationTx })),
      creditTxHash: credited && credit ? credit.txHash : null, creditedAtoms: credited && credit ? credit.atoms.toString() : null,
      recoveries: recoveries.map((r) => ({ txHash: r.txHash, atoms: r.atoms.toString() })), note: arrival.note,
    };
  }

  const guestOf = async (input: { checkoutToken: string; attemptKey: string }) => ({
    owner: { guest: createHash("sha256").update(input.attemptKey).digest("hex") } as const, ref: await invoices().refOf(input.checkoutToken),
  });

  return {
    quote, burn, source, status,
    intoGroup: deps.intoGroup ?? (async () => { throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "sponsor" }); }),
    async offer({ claimId, expiresAt }) {
      if (!deps.receivers || !deps.invoices) return null;
      try {
        // The checkout offers Arc only; another open chain is paid from by naming it in the quote.
        await routeOpen(ARC.domain);
        await someoneFollows();
      } catch (error) {
        if (error instanceof Refusal) return null;
        throw error;
      }
      const now = chain.now();
      const finality = arrivalRouteStatus(ARC.domain).standardFinalitySeconds;
      if (finality === null || expiresAt < now + invoiceMinSeconds(ARC.domain)) return null;
      if ((await store.claimUsed(claimId)) || (await store.receiverHeld(claimId, now))) return null;
      if ((await chain.receiverCodeLedgersLeft()) < MIN_CODE_LEDGERS) return null;
      return {
        sourceDomain: ARC.domain, sourceName: arrivalRouteStatus(ARC.domain).sourceName, sourceToken: ARC.usdc,
        minutes: Math.ceil(finality / 60), maxHours: INVOICE_SECONDS / 3600,
      };
    },
    async mine(userId) {
      const [offered, rows] = await Promise.all([sources(), store.issuedPersonal(userId)]);
      const arrivals = await Promise.all(rows.map(async (row) => ({ ...(await status(userId, row.intent.id))!, createdAt: row.createdAt.toISOString() })));
      return { sources: offered, arrivals };
    },
    async latest(userId, checkoutToken) {
      const found = await store.latest(await invoices().refOf(checkoutToken), userId);
      return { arrival: found && await status(userId, found.intent.id) };
    },
    async guestLatest(checkoutToken) {
      const found = await store.latest(await invoices().refOf(checkoutToken), "guests");
      const made = found && await status({ guest: found.guestKey! }, found.intent.id);
      // Whoever else holds the link reads this: no address, hash or name of anybody.
      return { arrival: made && { state: made.state, amountAtoms: made.amountAtoms, createdAt: found!.createdAt.toISOString(), expiresAt: made.expiresAt } };
    },
    async guestQuote(input, key) {
      // The link is checked before anything is answered, and a repeated key answers for the same link only.
      const { owner, ref } = await guestOf(input);
      const earlier = await store.ownedByKey(owner, key);
      if (earlier && earlier.claimRef !== ref) throw new Refusal("IDEMPOTENCY_CONFLICT");
      return quote(owner, { ...input, kind: "INVOICE", invoice: input.checkoutToken }, key);
    },
    async guestBurn(input) {
      const { owner, ref } = await guestOf(input);
      return burn(owner, input.id, ref);
    },
    async guestSource(input) {
      const { owner, ref } = await guestOf(input);
      await source(owner, input.id, input.txHash, ref);
    },
    async guestStatus(input) {
      const { owner, ref } = await guestOf(input);
      return status(owner, input.id, ref);
    },
  };
}

/** Any well-formed contract address: it stands in while the salt is computed, which does not include the address. */
const PLACEHOLDER = StrKey.encodeContract(Buffer.alloc(32));
