/**
 * Bills and pay links in the API, on top of payment requests (`PAYMENT_REQUESTS=1`). A pay link also needs guest checkout
 * (`CHECKOUT_GUEST=1`), and a private request needs private payments (`PRIVATE_PREVIEW=1`). Off, nothing new starts;
 * reading, ending and recording money already sent go on. Where payments are not wired the routes are unavailable.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { rpcGuests, rpcLedger } from "@sync-stellar/invoices/adapters";
import type { Pool } from "@sync-stellar/ledger";
import { createPayLinks, createSplits, type PayLinkChain } from "@sync-stellar/requests";
import type { Composed } from "../compose.ts";
import { publicRefusal } from "../payments/service.ts";
import type { SplitPort } from "../ports.ts";
import { requireStrongSession } from "../private/guard.ts";

/** Every method answers with the public refusal, as the payment routes do. */
function plain<T extends object>(service: T): T {
  return Object.fromEntries(Object.entries(service).map(([name, work]) => [name, async (...args: unknown[]) => {
    try {
      return await (work as (...a: unknown[]) => unknown)(...args);
    } catch (error) {
      throw publicRefusal(error);
    }
  }])) as T;
}

/** Adds `splits` to the composed ports and follows open pay-link transactions on the payment pass. */
export function composeSplits({ pool, client, composed, env, chain, now }: {
  pool: Pool; client: ChainClient; composed: Composed; env: Record<string, string | undefined>;
  /** A stand-in for what reads and sends on the network, for tests. */
  chain?: PayLinkChain;
  /** A clock for tests. */
  now?: () => number;
}): SplitPort | undefined {
  const payments = composed.payments;
  if (!payments) return undefined;
  const networkId = client.network.networkId;
  const requests = env.PAYMENT_REQUESTS === "1";
  const bills = createSplits({ pool, networkId, requests: payments.requests.requests, flags: { requests, privateAsks: env.PRIVATE_PREVIEW === "1", guest: env.CHECKOUT_GUEST === "1", pay: env.PAYMENTS_ENABLED === "1" } });
  const ledger = rpcLedger(client), guests = rpcGuests(client);
  const links = createPayLinks({
    pool, networkId, flags: { requests, guest: env.CHECKOUT_GUEST === "1" }, ...(now ? { now } : {}), ...(composed.checkPayee ? { mayReceive: composed.checkPayee } : {}),
    chain: chain ?? { lookup: (hash, until) => ledger.lookup(hash, until), build: guests.build, isPrepared: guests.isPrepared, send: guests.send },
    directory: {
      // The member's verified smart account, which is where a member is paid.
      async receiving(userId) {
        const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1 AND network_id = $2", [userId, networkId]);
        const address = rows[0]?.smart_account;
        return address ? { kind: "CONTRACT_C", address, bindingVersion: 1 } : null;
      },
    },
  });
  payments.attachPass(async () => (await links.sweep()).map((r) => `pay link ${r.id}: ${r.error}`));
  const linked = plain(links);
  const service = plain(bills);
  const port: SplitPort = {
    bills: () => service, links: () => linked,
    pool: () => (env.PRIVATE_PREVIEW === "1" ? env.PRIVATE_POOL_ID || null : null),
    strong: (userId, sessionHash) => requireStrongSession(pool, { userId, sessionHash }),
  };
  Object.assign(composed.ports, { splits: port });
  return port;
}
