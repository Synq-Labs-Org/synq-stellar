/**
 * When to ask, calmly, for a second passkey: once there is something to lose and only one passkey holds it. It never
 * blocks anything: it is only a question, and it can always be closed.
 */
import type { Account, Balances } from "@sync-stellar/schemas";

/** What the account held, and how many groups there were, when it was put off. */
export interface PutOff { readonly atoms: Readonly<Record<string, string>>; readonly groups: number }

export interface Holding { readonly atoms: Readonly<Record<string, string>>; readonly groups: number }

export const holdingOf = (balances: Balances["account"], groups: number): Holding =>
  ({ atoms: Object.fromEntries((balances?.balances ?? []).map((b) => [b.asset, b.atoms])), groups });

/**
 * Whether to ask. Put off, it comes back when a coin has grown by half again (or arrived where there was none), or
 * another group has been joined.
 */
export function shouldNudge(account: Pick<Account, "passkeys">, holding: Holding, putOff: PutOff | null): boolean {
  if (account.passkeys.filter((p) => p.active).length !== 1) return false;
  const coins = Object.entries(holding.atoms).filter(([, atoms]) => BigInt(atoms) > 0n);
  if (!coins.length && holding.groups === 0) return false;
  if (!putOff) return true;
  return holding.groups > putOff.groups || coins.some(([asset, atoms]) => BigInt(atoms) * 2n >= BigInt(putOff.atoms[asset] ?? "0") * 3n);
}

const key = (userId: string) => `sync-second-passkey-later:${userId}`;

export function readPutOff(userId: string): PutOff | null {
  try {
    return JSON.parse(localStorage.getItem(key(userId)) ?? "null") as PutOff | null;
  } catch {
    return null;
  }
}
export function putOff(userId: string, holding: Holding): void {
  try {
    localStorage.setItem(key(userId), JSON.stringify(holding));
  } catch {
    // Without storage it is asked again next time, and can be closed again.
  }
}
