/**
 * Buys one delivery per request key. Order: reserve, read and check the challenge, sign, persist, send, verify on
 * chain, settle. After any doubt the chain is read by the signed nonce; a new payment is never signed for the key.
 */
import { createHash } from "node:crypto";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { ClientStellarSigner } from "@x402/stellar";
import { validateChallenge, type ResearchService } from "./challenge.ts";
import { readTransfer, type ChainPort, type ExpectedPayment } from "./chain.ts";
import type { PurseQuote, PurseReceipt, PurseReservation, PursePort } from "./purse-port.ts";
import type { GuardedGet, HttpResult } from "./guarded-fetch.ts";

export type Checkpoint = "after_reserve" | "after_begin" | "after_send" | "after_settle";

export interface ResearchClientOptions<R extends PurseReceipt, D> {
  readonly purse: PursePort<R>;
  /** Judges paid bytes. They are data only: research-purse's inspectContent accepts or quarantines them. */
  readonly inspect: (body: Uint8Array, contentType: string, requiredIds: readonly string[]) => D;
  readonly signer: ClientStellarSigner;
  readonly services: readonly ResearchService[];
  readonly get: GuardedGet;
  readonly chain: ChainPort;
  /** Defaults to the public testnet endpoints. */
  readonly rpcConfig?: { readonly url?: string; readonly horizonUrl?: string };
  readonly quoteTtlMs?: number;
  /** Fault injection for tests. */
  readonly checkpoint?: (point: Checkpoint) => void;
}

export type PurchaseResult<R, D> =
  | { readonly state: "DELIVERED"; readonly receipt: R; readonly delivery: D }
  /** Paid and verified on chain, but the content could not be fetched again. No new payment is made for this key. */
  | { readonly state: "PAID_UNDELIVERED"; readonly receipt: R }
  /** Nothing proves whether it was paid yet. The amount stays held; call again with the same key. */
  | { readonly state: "UNCERTAIN"; readonly requestKey: string };

const PAYMENT_HEADER = "PAYMENT-SIGNATURE";
const NETWORK = "stellar:testnet";
const contentHash = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

export function createResearchClient<R extends PurseReceipt, D>(options: ResearchClientOptions<R, D>) {
  const { purse, get, chain } = options;
  const scheme = new ExactStellarScheme(options.signer, options.rpcConfig);
  const upstream = new x402Client().register(NETWORK, scheme);
  const at = (point: Checkpoint) => options.checkpoint?.(point);

  const expected = (r: PurseReservation): ExpectedPayment => ({
    nonce: r.payment!.nonce!, from: purse.account, to: r.quote.recipient, asset: r.quote.asset, amount: r.quote.amount,
  });

  function deliver(service: ResearchService, receipt: R, response: HttpResult): PurchaseResult<R, D> {
    const delivery = options.inspect(response.body, response.headers["content-type"] ?? "", service.requiredIds);
    return { state: "DELIVERED", receipt, delivery };
  }

  /** Records a payment proven on chain. The content hash is stored only when content came with it. */
  async function settle(r: PurseReservation, txHash: string, ledger: number, response: HttpResult | null): Promise<R> {
    const receipt = await purse.settle(r.requestKey, {
      paidAtoms: r.quote.amount, txHash, ledger,
      ...(response?.status === 200 ? { contentHash: contentHash(response.body) } : {}),
    });
    at("after_settle");
    return receipt;
  }

  /** Sends the stored, already signed payment. The same bytes every time: the chain executes them at most once. */
  async function send(service: ResearchService, r: PurseReservation): Promise<PurchaseResult<R, D>> {
    let response: HttpResult | null = null;
    try {
      response = await get(service.resource, { [PAYMENT_HEADER]: r.payment!.header! });
    } catch {
      // Lost or refused response: decided by the chain below.
    }
    at("after_send");
    const header = response?.headers["payment-response"];
    if (response?.status === 200 && header) {
      let txHash = "";
      try {
        txHash = decodePaymentResponseHeader(header).transaction;
      } catch { /* untrusted header: fall through to the chain search */ }
      if (/^[0-9a-f]{64}$/.test(txHash)) {
        const check = await chain.checkPayment(txHash, expected(r));
        if (check.status === "PAID") return deliver(service, await settle(r, txHash, check.ledger, response), response);
      }
    }
    return reconcile(service, r, response);
  }

  async function reconcile(service: ResearchService, r: PurseReservation, response: HttpResult | null): Promise<PurchaseResult<R, D>> {
    const latest = await chain.latestLedger();
    const from = Number(r.payment!.startLedger);
    const found = await chain.findPayment(expected(r), from, Math.min(latest, r.validUntilLedger!));
    if (found.txHash !== null) {
      // Content that arrived without proof of which transaction paid for it is fetched again, not trusted from here.
      const receipt = await settle(r, found.txHash, found.ledger, null);
      return redeliver(service, r, receipt);
    }
    if (found.complete && latest > r.validUntilLedger!) {
      await purse.release(r.requestKey, { kind: "EXPIRED_UNUSED", observedLedger: latest });
      throw new Refusal("PAYMENT_EXPIRED_UNPAID", { requestKey: r.requestKey });
    }
    await purse.uncertain(r.requestKey, response ? `HTTP_${response.status}` : "NO_RESPONSE");
    return { state: "UNCERTAIN", requestKey: r.requestKey };
  }

  async function redeliver(service: ResearchService, r: PurseReservation, receipt: R): Promise<PurchaseResult<R, D>> {
    try {
      const response = await get(service.resource, { [PAYMENT_HEADER]: r.payment!.header! });
      if (response.status === 200 && (receipt.contentHash === null || contentHash(response.body) === receipt.contentHash)) {
        return deliver(service, receipt, response);
      }
    } catch { /* the receipt still stands */ }
    return { state: "PAID_UNDELIVERED", receipt };
  }

  /** Fetches the challenge, signs exactly it, and persists the signed payment before anything is sent. */
  async function prepare(service: ResearchService, requestKey: string): Promise<PurseReservation> {
    let payment: { header: string; nonce: string; startLedger: string };
    let validUntilLedger: number;
    try {
      const unpaid = await get(service.resource);
      if (unpaid.status !== 402) throw new Refusal("NO_CHALLENGE", { status: String(unpaid.status) });
      const required = validateChallenge(unpaid.headers["payment-required"], service);
      const startLedger = await chain.latestLedger();
      const payload = await upstream.createPaymentPayload(required);
      const tx = TransactionBuilder.fromXDR(String((payload.payload as { transaction?: unknown }).transaction), TESTNET_PASSPHRASE) as Transaction;
      const signed = readTransfer(tx);
      if (!signed || signed.from !== purse.account || signed.authAddress !== purse.account || signed.to !== service.recipient
        || signed.asset !== service.asset || signed.amount !== service.priceAtoms) {
        throw new Refusal("SIGNED_PAYMENT_MISMATCH", { service: service.serviceId });
      }
      validUntilLedger = signed.validUntilLedger;
      payment = { header: encodePaymentSignatureHeader(payload), nonce: signed.nonce, startLedger: String(startLedger) };
    } catch (error) {
      // Nothing has left this process.
      await purse.release(requestKey, { kind: "NOT_SENT" });
      throw error;
    }
    const begun = await purse.begin(requestKey, { payment, validUntilLedger });
    at("after_begin");
    return begun;
  }

  return {
    async purchase(requestKey: string, serviceId: string): Promise<PurchaseResult<R, D>> {
      const service = options.services.find((s) => s.serviceId === serviceId);
      if (!service) throw new Refusal("SERVICE_NOT_ALLOWED", { service: serviceId.slice(0, 80) });
      let r = await purse.get(requestKey);
      if (r && r.quote.resource !== service.resource) throw new Refusal("REQUEST_KEY_CONFLICT", { requestKey });
      if (!r) {
        const quote: PurseQuote = {
          resource: service.resource, method: "GET", network: NETWORK, asset: service.asset,
          recipient: service.recipient, amount: service.priceAtoms, expiresAt: new Date(Date.now() + (options.quoteTtlMs ?? 120_000)),
        };
        // Refuses before any request is made.
        r = await purse.reserve({ requestKey, mode: "X402", quote });
        at("after_reserve");
      }
      if (r.state === "RELEASED") throw new Refusal("REQUEST_KEY_CLOSED", { requestKey });
      if (r.state === "SETTLED") return redeliver(service, r, (await purse.receipt(requestKey))!);
      if (r.state === "RESERVED") {
        if (r.quote.expiresAt.getTime() <= Date.now()) {
          await purse.release(requestKey, { kind: "NOT_SENT" });
          throw new Refusal("QUOTE_EXPIRED", { service: service.serviceId });
        }
        return send(service, await prepare(service, requestKey));
      }
      // PAYING or UNCERTAIN: look first, send the same payment again only if the chain has not seen it.
      const latest = await chain.latestLedger();
      const found = await chain.findPayment(expected(r), Number(r.payment!.startLedger), Math.min(latest, r.validUntilLedger!));
      if (found.txHash !== null) return redeliver(service, r, await settle(r, found.txHash, found.ledger, null));
      return latest > r.validUntilLedger! ? reconcile(service, r, null) : send(service, r);
    },
  };
}
