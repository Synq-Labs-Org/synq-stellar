/** What several views read: the public account beside the private money, and the contacts. */
import { api } from "../../../lib/api.ts";
import { useResource } from "../../../lib/hooks.ts";
import type { PeopleLive } from "../../../lib/usePeople.ts";

export function useAccount(): { address: string | null; xlm: bigint | null } {
  const balances = useResource("balances", (signal) => api("myBalances", { signal }), 15000);
  const account = balances.data?.account;
  const xlm = account?.balances?.find((b) => b.asset === "XLM")?.atoms;
  return { address: account?.address ?? null, xlm: xlm === undefined ? null : BigInt(xlm) };
}

export const contactsOf = (people: PeopleLive) => people.data?.contacts ?? [];
export const contactOf = (people: PeopleLive, userId: string | null | undefined) =>
  contactsOf(people).find((c) => c.userId === userId) ?? null;
export type Contact = ReturnType<typeof contactsOf>[number];
/** What to call a contact in a sentence. */
export const nameOf = (contact: Contact | null): string => contact?.displayName ?? "your contact";
