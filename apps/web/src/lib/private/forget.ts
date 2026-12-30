/**
 * For sign-out: drops the wallets held in this page and removes every one kept on this device. Small, so the app can call
 * it without loading the rest.
 */
import type { PrivateClient } from "./client.ts";
import { forgetAllVaults, indexedStore } from "./store.ts";

/** One client for each signed-in member of this page. */
export const openClients = new Map<string, Promise<PrivateClient>>();

export async function forgetPrivateOnSignOut(): Promise<void> {
  const held = [...openClients.values()];
  openClients.clear();
  for (const client of held) await client.then((c) => c.forget()).catch(() => {});
  if (typeof indexedDB === "undefined") return;
  await forgetAllVaults(indexedStore()).catch(() => {});
}
