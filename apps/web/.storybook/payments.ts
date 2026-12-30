/**
 * A made-up payment of a member's own money, with its real signed bytes from the unit tests' fixtures, so that the
 * review's own check runs. Stories that use it run at the fixture's time.
 */
import type { PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { remember, type Asked } from "../src/lib/asked.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { HASH, json, node, ok, onePasskey, SIGNED, TX } from "./example.ts";
import type { Reply, World } from "./world.ts";

export type Kind = keyof typeof SIGNED.payments;
export const signedPayment = (kind: Kind = "pay") => SIGNED.payments[kind] as unknown as {
  payment: PaymentDto; payload: PaymentSigningPayload; asked: Asked; context: { account: string | null };
};

export const paymentOf = (over: Partial<PaymentDto> = {}, kind: Kind = "pay"): PaymentDto => ({ ...signedPayment(kind).payment, ...over });

export function paymentWorld(kind: Kind = "pay", extra: Reply[] = []): World {
  const { payload, payment, context } = signedPayment(kind);
  return { now: SIGNED.now, replies: [
    ...extra,
    node(payload.ledger),
    onePasskey,
    ok(/signing-payload$/, payload),
    ok(/\/authorizations$/, { ...payment, state: "SIGNED" }),
    ok(/\/submit$/, { ...payment, state: "SUBMITTED" }),
    ok(/\/payment-intents$/, { payments: [] }),
    [/\/payment-intents\/[0-9a-f]+$/, () => json({ ...payment, state: "SUBMITTED" })],
    ok(/\/me\/balances$/, { networkId: HASH, account: { address: context.account, deployed: true, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: "2505000000" }] }, wallets: [] }),
  ] };
}

/** As if this tab had started the payment, with the fixtures' own contracts pinned. */
export const startedHere = (kind: Kind = "pay") => (): void => {
  const { payment, asked } = signedPayment(kind);
  setPaymentPins(SIGNED.paymentPins as never);
  remember(payment.id, asked);
};

export { TX };
