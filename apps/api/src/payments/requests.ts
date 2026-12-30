/**
 * Payment requests, receipts, notices and cards over `@sync-stellar/requests`, which holds their rules: every read and
 * change is scoped there to the two members of a request or a chat, or to the owner of a notice. This file answers the
 * package's two ports from the payment engine and reports every confirmed payment to it.
 */
import { rpc } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import {
  chatCards, createPaymentRequests, exportReceipts, getReceipt, listNotices, listReceipts, markNoticeRead, record, recordFailure,
  type ConfirmedEffect, type PaymentPort as EnginePort, type PaymentRequests,
} from "@sync-stellar/requests";
import { requireAsset, XLM, USDC } from "@sync-stellar/registry";
import type { RequestPort } from "../ports.ts";
import { publicRefusal, type Payments } from "./service.ts";

export function createRequests({ pool, client, payments, enabled }: { pool: Pool; client: ChainClient; payments: () => Payments; enabled: boolean }) {
  const networkId = client.network.networkId;

  /** When the ledger closed. Failing that the intent's expiry: it did not happen later than this. */
  async function closedAt(txHash: string | null, ledger: number, otherwise: number): Promise<string> {
    const server = await client.rpc();
    let seconds = 0;
    if (txHash) {
      const found = await server.getTransaction(txHash).catch(() => null);
      if (found && found.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) seconds = Number(found.createdAt);
    }
    const history = server as unknown as Partial<Pick<rpc.Server, "getLedgers">>;
    if (!seconds) seconds = Number((await history.getLedgers?.({ startLedger: ledger, pagination: { limit: 1 } }).catch(() => null))?.ledgers[0]?.ledgerCloseTime ?? 0);
    return new Date((Number.isFinite(seconds) && seconds > 0 ? seconds : otherwise) * 1000).toISOString();
  }

  /** A confirmed payment's facts, from the engine's proof alone. */
  async function confirmed(payerId: string, intentId: string): Promise<ConfirmedEffect | null> {
    const view = await payments().engine.get(payerId, intentId);
    if (view.state !== "CONFIRMED" || !view.intent) return null;
    const { rows } = await pool.query<{ tx_hash: string | null; ledger: string; fee_asset_id: string; fee_atoms: string }>(
      "SELECT tx_hash, ledger, fee_asset_id, fee_atoms::text FROM payment_receipts WHERE intent_id = $1", [intentId]);
    const proof = rows[0];
    if (!proof) return null;
    const { terms } = view.intent;
    const recipient = await payments().who.memberAt(terms.recipient.address);
    return {
      networkId, intentId, txHash: proof.tx_hash, ledger: Number(proof.ledger),
      landedBy: await closedAt(proof.tx_hash, Number(proof.ledger), view.intent.expiresAt),
      payerId, recipientId: recipient?.id ?? null, payerAddress: terms.payer.address, recipientAddress: terms.recipient.address,
      assetId: terms.inputAssetId, atoms: terms.amountAtoms, fee: { assetId: proof.fee_asset_id, atoms: proof.fee_atoms },
      reference: "reference" in terms ? terms.reference : null,
    };
  }

  const engine: EnginePort = {
    async create(payerId, key, fixed, choices) {
      const asset = fixed.assetId === requireAsset(XLM.id).id ? "XLM" : fixed.assetId === requireAsset(USDC.id).id ? "USDC" : null;
      if (!asset) throw new Refusal("ASSET_UNKNOWN");
      const person = await payments().who.memberAt(fixed.recipient.address);
      if (!person) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      const view = await payments().createAs(payerId, key, {
        kind: "PAYMENT", payee: { type: "PERSON", personId: person.id }, asset, amountAtoms: fixed.amountAtoms, reference: fixed.reference,
        ...(choices as { source: { type: "ACCOUNT" }; feeMode: "XLM" | "USDC"; maxFeeAtoms: string }),
      });
      return view.id;
    },
    async status(payerId, intentId) {
      const { state, reason, closed } = await payments().engine.get(payerId, intentId);
      // Nothing was ever handed out to sign for an intent that ended before it was asked.
      return { state, reason, closed };
    },
    async cancel(payerId, intentId) {
      await payments().engine.cancel(payerId, intentId);
    },
    confirmed,
  };

  const requests: PaymentRequests = createPaymentRequests({
    pool, networkId, payments: engine, flags: { requests: enabled },
    directory: {
      async receiving(userId) {
        const address = await payments().who.accountOf(userId);
        return address ? { kind: "CONTRACT_C", address, bindingVersion: 1 } : null;
      },
    },
  });

  async function plain<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw publicRefusal(error);
    }
  }

  const port: RequestPort = {
    create: (userId, contactId, key, input) => plain(async () => {
      const view = await requests.create(userId, key, {
        personId: contactId, assetId: input.assetId, amountAtoms: input.amountAtoms,
        ...(input.note === undefined ? {} : { note: input.note }), ...(input.expiresInSeconds === undefined ? {} : { expiresInSeconds: input.expiresInSeconds }),
      });
      return { ...view, payments: [...view.payments] };
    }),
    list: (userId, page) => plain(async () => {
      const found = await requests.list(userId, defined(page));
      return { requests: [...found.requests].map((r) => ({ ...r, payments: [...r.payments] })) };
    }),
    get: (userId, id) => plain(async () => {
      const view = await requests.refresh(userId, id);
      return { ...view, payments: [...view.payments] };
    }),
    pay: (userId, id, input) => plain(async () => {
      const { intentId, request } = await requests.pay(userId, id, input);
      return { intentId, request: { ...request, payments: [...request.payments] } };
    }),
    abandon: (userId, id) => plain(async () => { const view = await requests.abandon(userId, id); return { ...view, payments: [...view.payments] }; }),
    decline: (userId, id) => plain(async () => { const view = await requests.decline(userId, id); return { ...view, payments: [...view.payments] }; }),
    cancel: (userId, id) => plain(async () => { const view = await requests.cancel(userId, id); return { ...view, payments: [...view.payments] }; }),
    receipts: (userId, page) => plain(() => listReceipts(pool, userId, defined(page))),
    receipt: (userId, id) => plain(() => getReceipt(pool, userId, id)),
    exportReceipts: (userId, range) => plain(() => exportReceipts(pool, userId, defined(range))),
    notices: (userId) => plain(() => listNotices(pool, userId)),
    readNotice: (userId, id) => plain(async () => { await markNoticeRead(pool, userId, id); return { ok: true as const }; }),
    cards: (userId, chatId, page) => plain(async () => {
      const found = await chatCards(pool, userId, chatId, defined(page));
      return { cursor: found.cursor, cards: found.cards.map((c) => ({ ...c, request: c.request && { ...c.request, payments: [...c.request.payments] } })) };
    }),
    capabilities: async () => [{ capability: "requests", status: enabled ? "ENABLED" : "DISABLED" }],
  };

  /**
   * Reports every confirmed payment that has no receipt yet, however it was confirmed: a crash between the two is
   * repaired here. Also the card for a direct payment to a contact that failed.
   */
  async function reportConfirmed(): Promise<{ intentId: string; error: string }[]> {
    const { rows } = await pool.query<{ id: string; user_id: string }>(
      `SELECT i.id, i.user_id FROM payment_intents i WHERE i.network_id = $1 AND i.state = 'CONFIRMED' AND i.terms->>'kind' <> 'SWAP'
         AND NOT EXISTS (SELECT 1 FROM transfer_receipts t WHERE t.network_id = i.network_id AND t.intent_id = i.id)
       ORDER BY i.updated_at LIMIT 200`, [networkId]);
    const failed: { intentId: string; error: string }[] = [];
    for (const row of rows) {
      try {
        const effect = await confirmed(row.user_id, row.id);
        if (effect) await record(pool, effect);
      } catch (error) {
        failed.push({ intentId: row.id, error: error instanceof Refusal ? error.code : "UNAVAILABLE" });
      }
    }
    return failed;
  }

  /** After a payment failed on the ledger, the payer's own chat with the contact says so. */
  async function reportFailed(payerId: string, intentId: string, recipientAddress: string): Promise<void> {
    const recipient = await payments().who.memberAt(recipientAddress);
    if (recipient && recipient.id !== payerId) await recordFailure(pool, { intentId, payerId, recipientId: recipient.id });
  }

  return { port, requests, reportConfirmed, reportFailed, confirmed };
}

/** Drops the keys a query did not give. */
const defined = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
