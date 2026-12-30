/**
 * Businesses, invoices and checkout in the API. Both flags are off unless set: `INVOICES=1` for businesses, invoices,
 * links and member payment, and with it `CHECKOUT_GUEST=1` for guests. Off, nothing new starts; reading, voiding and
 * recording money already sent go on.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { createInvoices, type GuestPort, type LedgerPort } from "@sync-stellar/invoices";
import { invoiceWatch, passkeyIssuer, rpcGuests, rpcLedger } from "@sync-stellar/invoices/adapters";
import { passRecorder, type Pool } from "@sync-stellar/ledger";
import type { Composed } from "../compose.ts";
import type { InvoicePort } from "../ports.ts";
import { paymentHooks, paymentPort } from "./connect.ts";

/** Adds `invoices` to the composed ports, and attaches its hooks where the payment engine is wired. */
export function composeInvoices({ pool, client, publicOrigin, composed, env, chain, now }: {
  pool: Pool; client: ChainClient; publicOrigin: string; composed: Composed; env: Record<string, string | undefined>;
  /** Stand-ins for what reads and sends on the network, for tests. */
  chain?: { ledger: LedgerPort; guests: GuestPort };
  /** A clock for tests. */
  now?: () => number;
}) {
  const origin = new URL(publicOrigin);
  const flags = { invoices: env.INVOICES === "1", guestCheckout: env.CHECKOUT_GUEST === "1" };
  const networkId = client.network.networkId;
  const invoices = createInvoices({
    pool, networkId, flags, ...(now ? { now } : {}), payments: paymentPort(composed.payments),
    issuer: passkeyIssuer(pool, { rpId: origin.hostname, rpName: "Sync", origins: [origin.origin] }),
    // The arrival side, composed before this, says whether an invoice can be paid from another chain.
    arrivalOffer: async (invoice) => await composed.ports.arrivals?.offer(invoice) ?? null,
    ledger: chain?.ledger ?? rpcLedger(client), guests: chain?.guests ?? rpcGuests(client),
    directory: {
      // The member's verified smart account, which is where the engine pays a member.
      async receiving(userId) {
        const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1 AND network_id = $2", [userId, networkId]);
        const address = rows[0]?.smart_account;
        return address ? { kind: "CONTRACT_C", address, bindingVersion: 1 } : null;
      },
    },
  });
  composed.payments?.attach(paymentHooks(composed.payments, invoices));
  composed.attachArrivalInvoices?.(invoices.bridge);
  const checked = composed.checkInvoices?.(invoices) ?? invoices;
  const on = (flag: boolean) => (flag ? "ENABLED" as const : "DISABLED" as const);
  const port: InvoicePort = {
    service: () => checked,
    capabilities: async () => [
      { capability: "invoices", status: on(flags.invoices) },
      { capability: "checkout.guest", status: on(flags.invoices && flags.guestCheckout) },
    ],
  };
  Object.assign(composed.ports, { invoices: port });

  /**
   * Starts the pass over what reaches the ledger without the engine, and returns how to stop it. It runs with both flags
   * off too: there is still what was started while they were on.
   */
  function watch(everyMs: number, report: (problem: string) => void): () => Promise<void> {
    const look = invoiceWatch(pool, client);
    let pass: Promise<void> | undefined;
    // This pass is the invoice watch too, so it counts where no separate worker is run.
    const passed = passRecorder(pool, "invoices", everyMs, report);
    const timer = setInterval(() => {
      pass ??= look()
        .then((problems) => { problems.forEach(report); passed(); })
        .catch(() => report("invoice watch failed"))
        .finally(() => { pass = undefined; });
    }, everyMs);
    return async () => { clearInterval(timer); await pass; };
  }
  return { invoices, watch };
}
