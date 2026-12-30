/** Creates a payment, gets its exact fee and opens it. The same key is used again while no answer has come. */
import type { CreatePaymentRequest } from "@sync-stellar/schemas";
import { remember, type Asked } from "./asked.ts";
import { api } from "./api.ts";

export async function startPayment(body: CreatePaymentRequest, asked: Asked, key: string): Promise<void> {
  const created = await api("createPayment", { body, key });
  remember(created.id, { ...asked, again: { body } });
  await open(created.id, created.next.includes("QUOTE"));
}

async function open(id: string, quote: boolean): Promise<void> {
  if (quote) await api("quotePayment", { params: { id }, body: {} });
  location.hash = `#/wallet/payments/${id}`;
}

/**
 * The same payment again, as a new one with its own key, after the price of the old one stopped holding. It only gets
 * the new price and opens it: approving it is a press of its own.
 */
export async function payAgain(asked: Asked, before: Asked["before"], key: string): Promise<void> {
  const again = asked.again!;
  let id: string;
  if ("requestId" in again) id = (await api("payPaymentRequest", { params: { id: again.requestId }, body: again.body, key })).intentId;
  else id = (await api("createPayment", { body: again.body, key })).id;
  // Nothing signed for the old one carries over.
  const next: Asked = { ...asked, ...(before ? { before } : {}) };
  delete next.signed;
  remember(id, next);
  await open(id, (await api("payment", { params: { id } })).next.includes("QUOTE"));
}
