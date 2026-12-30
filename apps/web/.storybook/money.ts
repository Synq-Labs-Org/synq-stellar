/** A person's own money, made up: balances, receiving address and empty lists, for the wallet and what is in it. */
import type { Reply } from "./world.ts";
import { contract, HASH, ok } from "./example.ts";

export const ACCOUNT = contract("A");

export function money({ atoms = "2505000000", empty = false }: { atoms?: string | null; empty?: boolean } = {}): Reply[] {
  const balances = atoms === null ? null : [{ asset: "XLM", atoms: empty ? "0" : "1000000000" }, { asset: "USDC", atoms }];
  return [
    ok(/\/v1\/me\/balances$/, { networkId: HASH, account: { address: ACCOUNT, deployed: true, balances }, wallets: [] }),
    ok(/\/v1\/me\/receive$/, { status: "READY", address: ACCOUNT, reason: null, networkId: HASH, assets: ["XLM", "USDC"] }),
    ok(/\/v1\/me\/activation$/, { status: "ACTIVE", grant: null, payWithFirstPayment: false }),
    ok(/\/payment-intents$/, { payments: [] }),
    ok(/\/payment-requests$/, { requests: [] }),
    ok(/\/v1\/receipts$/, { receipts: [] }),
    ok(/\/v1\/bridge-arrivals$/, { sources: [], arrivals: [] }),
    ok(/\/v1\/departures$/, { chains: [], departures: [] }),
    ok(/\/v1\/wallet\/group-moves/, { moves: [], next: null }),
    ok(/\/payment-notices$/, { notices: [], unread: 0 }),
    ok(/\/asset-swaps$/, { swaps: [] }),
  ];
}
