/** Where invoices meet the payment engine: its two ports, and the hooks it is told through. */
import { Refusal } from "@sync-stellar/domain";
import type { Invoices, PaymentPort } from "@sync-stellar/invoices";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import type { PaymentHooks, PaymentServices } from "../payments/compose.ts";
import { publicRefusal } from "../payments/service.ts";

/** Without the engine no member pays an invoice; guests still can. */
export function paymentPort(services: PaymentServices | undefined): PaymentPort {
  const engine = () => {
    if (!services) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "payments" });
    return services;
  };
  async function plain<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw publicRefusal(error);
    }
  }
  return {
    create: (payerId, key, fixed, choices, intentId) => plain(async () => {
      const asset = fixed.assetId === requireAsset(XLM.id).id ? "XLM" : fixed.assetId === requireAsset(USDC.id).id ? "USDC" : null;
      if (!asset) throw new Refusal("ASSET_UNKNOWN");
      // To the signed address itself: a business is paid without being anybody's contact.
      const view = await engine().payments.createAs(payerId, key, {
        kind: "PAYMENT", payee: { type: "ADDRESS", address: fixed.recipient.address }, asset, amountAtoms: fixed.amountAtoms, reference: fixed.reference,
        ...(choices as { source: { type: "ACCOUNT" }; feeMode: "XLM" | "USDC"; maxFeeAtoms: string }),
      }, intentId);
      return view.id;
    }),
    status: (payerId, intentId) => plain(async () => {
      const { state, reason, closed } = await engine().payments.engine.get(payerId, intentId);
      return { state, reason, closed };
    }),
    cancel: (payerId, intentId) => plain(async () => { await engine().payments.engine.cancel(payerId, intentId); }),
    confirmed: (payerId, intentId) => plain(() => engine().requests.confirmed(payerId, intentId)),
  };
}

export function paymentHooks(services: PaymentServices, invoices: Invoices): PaymentHooks {
  return {
    assertMayApprove: (userId, intentId, reference) => invoices.assertMayApprove(userId, intentId, reference),
    async ended(view) {
      if (view.state !== "CONFIRMED") return;
      const effect = await services.requests.confirmed(view.userId, view.id);
      if (effect) await invoices.record(effect);
    },
    // Reads each open attempt's payment again, so a confirmation that `ended` missed is recorded here.
    tick: async () => (await invoices.sweep()).map((r) => `invoice ${r.id}: ${r.error}`),
  };
}
