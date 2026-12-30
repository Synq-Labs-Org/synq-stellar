/**
 * A repeat of an invoice change. The answers hold what the business wrote, which is kept sealed, so only a reference is
 * stored with the request's key. A repeat reads what was made, under the roles the caller has now. It does nothing again:
 * an old request never takes back a newer one.
 */
import type { RouteName } from "@sync-stellar/schemas";
import type { Ports } from "../ports.ts";

interface Context {
  readonly session: { readonly user: { readonly id: string } };
  readonly params: unknown;
  readonly body: unknown;
}
interface Rebuild {
  /** What is stored: no text, no token. */
  ref(result: never, context: Context): object;
  read(context: Context, ref: never): Promise<unknown>;
}

/** The reference a failed read of the answer left behind: the change itself was made. */
export const madeBy = (error: unknown): object | undefined => (error as { made?: object } | null)?.made;

export function invoiceReplays(ports: Ports) {
  const invoices = () => ports.invoices.service();
  const business: Rebuild = {
    ref: (result: { id: string }) => ({ businessId: result.id }),
    read: (c, ref: { businessId: string }) => invoices().businesses.view(c.session.user.id, ref.businessId),
  };
  const invoice: Rebuild = {
    ref: (result: { id: string }) => ({ invoiceId: result.id }),
    read: (c, ref: { invoiceId: string }) => invoices().get(c.session.user.id, ref.invoiceId),
  };
  const replays = {
    createBusiness: business,
    setBusinessRoles: business,
    setBusinessReceiving: business,
    createInvoice: invoice,
    // A new payload would replace a newer one: the same one is answered, while it is still the last.
    invoiceSigningPayload: {
      ref: (result: { digest: string }) => ({ digest: result.digest }),
      read: (c, ref: { digest: string }) => invoices().preparedIssue(c.session.user.id, (c.params as { id: string }).id, ref.digest),
    } satisfies Rebuild,
    issueInvoice: invoice,
    voidInvoice: invoice,
    reviseInvoice: invoice,
    releaseInvoiceHold: invoice,
    attachInvoicePayment: invoice,
    resolveInvoicePayment: invoice,
    revokeInvoiceLink: {
      ref: (_result: never, c) => ({ invoiceId: (c.params as { id: string }).id }),
      read: async (c, ref: { invoiceId: string }) => {
        await invoices().get(c.session.user.id, ref.invoiceId);
        return { ok: true };
      },
    } satisfies Rebuild,
    // The same unsigned transaction while it can still be paid; never another one.
    guestPayCheckout: {
      ref: (result: { txHash: string }) => ({ txHash: result.txHash }),
      read: (c, ref: { txHash: string }) => {
        const body = c.body as { checkoutToken: string; from: string; attemptKey: string };
        return invoices().guestPrepared(body.checkoutToken, body, ref.txHash);
      },
    } satisfies Rebuild,
  } satisfies Partial<Record<RouteName, Rebuild>>;
  return replays as Partial<Record<RouteName, Rebuild>>;
}
