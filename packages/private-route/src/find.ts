/**
 * The addresses already used, from the seed alone. A closed account is gone from the ledger's state, so the public
 * history server is asked too. An answer that cannot be read is an error, never "unused".
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { oneTimeKey } from "./keys.ts";
import { readAccount } from "./read.ts";
import { refuse } from "./refuse.ts";

export const TESTNET_HISTORY = "https://horizon-testnet.stellar.org";
export const GAP = 20;
const MOST = 10_000;

export async function seenInHistory(address: string, horizon = TESTNET_HISTORY, get: typeof fetch = fetch): Promise<boolean> {
  const answer = await get(`${horizon}/accounts/${address}/transactions?limit=1&include_failed=true`);
  if (answer.status === 404) return false;
  if (!answer.ok) refuse("history", "the history server did not answer");
  const body = await answer.json() as { _embedded?: { records?: unknown[] } };
  const records = body._embedded?.records;
  if (!Array.isArray(records)) refuse("history", "unreadable");
  return records.length > 0;
}

export const everUsed = (client: ChainClient, horizon = TESTNET_HISTORY) => async (address: string): Promise<boolean> =>
  (await readAccount(client, address)).exists || seenInHistory(address, horizon);

/** Walks n = 0, 1, 2 ... until `gap` in a row were never used. `next` is the first number that is free to use. */
export async function findAddresses(
  seedFor: (n: number) => Uint8Array, used: (address: string) => Promise<boolean>, gap = GAP,
): Promise<{ used: { n: number; address: string }[]; next: number }> {
  const found: { n: number; address: string }[] = [];
  let next = 0;
  for (let n = 0; n < next + gap; n++) {
    if (n >= MOST) refuse("addresses", "too many");
    const address = oneTimeKey(seedFor(n)).publicKey();
    if (await used(address)) {
      found.push({ n, address });
      next = n + 1;
    }
  }
  return { used: found, next };
}
