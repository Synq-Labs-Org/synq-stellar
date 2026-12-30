/**
 * The pass over what reaches the ledger without the payment engine: guests' own payments and transfers to receiving
 * addresses. It reads and records, holds no key and sends nothing, so the API or a worker of its own may run it, or both.
 */
import { Refusal } from "@sync-stellar/domain";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import type { Pool } from "pg";
import { createInvoices } from "../invoices.ts";
import { rpcGuests, rpcLedger } from "./chain.ts";
import { invoiceObserver } from "./observer.ts";

/** The invoice service as a process without the engine or any signer has it: it reads and records. */
function reading(pool: Pool, client: ChainClient) {
  const ledger = rpcLedger(client);
  const no = async (): Promise<never> => { throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "payments" }); };
  const invoices = createInvoices({
    pool, networkId: client.network.networkId, ledger, guests: rpcGuests(client),
    payments: { create: no, status: no, cancel: no, confirmed: no },
    directory: { receiving: no }, issuer: { verify: no, check: no, publish: () => { throw new Refusal("CAPABILITY_UNAVAILABLE"); } },
  });
  return { ledger, invoices };
}

/** For the relayer of arrivals: whether an invoice may still be paid, and telling it of a credit. */
export function invoiceArrivals(pool: Pool, client: ChainClient) {
  const { invoices } = reading(pool, client);
  return {
    status: (ref: string) => invoices.bridge.status(ref),
    uncredited: (ref: string, txHash: string) => invoices.bridge.recordUncredited(ref, txHash),
    /** Throws until the invoice has the credit, so that it is told again. */
    async credited(claimId: string): Promise<void> {
      const failed = await invoices.bridge.recordArrivals(claimId);
      if (failed[0]) throw new Refusal(failed[0].error);
    },
  };
}

/** Returns what could not be done, for the log: codes and IDs only. */
export function invoiceWatch(pool: Pool, client: ChainClient): () => Promise<string[]> {
  const { ledger, invoices } = reading(pool, client);
  const observe = invoiceObserver({ pool, client, ledger, observe: (t) => invoices.observe(t) });
  return async () => [...(await invoices.sweep("GUEST")).map((r) => `invoice ${r.id}: ${r.error}`), ...await observe()];
}
