/**
 * What the wallet remembers: the pool's leaves (public), its own notes and what it has in flight. All of it can be
 * rebuilt from the recovery code. It holds note random numbers, so it is private, though it cannot spend anything.
 */
import { Refusal } from "@sync-stellar/domain";
import type { Hex32 } from "./bytes.ts";
import type { Kind } from "./sealed.ts";

export interface OwnNote {
  position: number;
  asset: number;
  amount: bigint;
  rho: Hex32;
  nullifier: Hex32;
  spent: boolean;
  kind: Kind;
  sender: Hex32;
  paymentId: string;
  memo: string;
}
/** A call that may still land: its notes are not used again until it has, or until its deadline has passed. */
export interface Pending { paymentId: string; nullifiers: Hex32[]; deadline: number }
/** A note this wallet expects, so it is found even if the server hands out a wrong sealed message for it. */
export interface Expected { paymentId: string; asset: number; amount: bigint; rho: Hex32; kind: Kind }

export interface WalletState {
  network: string;
  pool: string;
  leaves: Hex32[];
  /** The root of `leaves`, checked against the ledger. Empty before the first sync. */
  root: Hex32 | "";
  notes: OwnNote[];
  pending: Pending[];
  expected: Expected[];
}

export const emptyState = (network: string, pool: string): WalletState =>
  ({ network, pool, leaves: [], root: "", notes: [], pending: [], expected: [] });

export function spendable(state: WalletState, asset: number): OwnNote[] {
  const held = new Set(state.pending.flatMap((p) => p.nullifiers));
  return state.notes.filter((n) => n.asset === asset && !n.spent && !held.has(n.nullifier));
}

export function balance(state: WalletState, asset: number): { available: bigint; pending: bigint } {
  const sum = (notes: OwnNote[]) => notes.reduce((n, note) => n + note.amount, 0n);
  const available = sum(spendable(state, asset));
  return { available, pending: sum(state.notes.filter((n) => n.asset === asset && !n.spent)) - available };
}

/** Call before a spend leaves the device, and save the result before sending. */
export function markPending(state: WalletState, pending: Pending, expected: readonly Expected[] = []): WalletState {
  if (state.pending.some((p) => p.paymentId === pending.paymentId)) throw new Refusal("PAYMENT_PENDING");
  for (const nf of pending.nullifiers) {
    if (state.pending.some((p) => p.nullifiers.includes(nf))) throw new Refusal("NOTE_PENDING");
    if (state.notes.some((n) => n.nullifier === nf && n.spent)) throw new Refusal("NOTE_SPENT");
  }
  return { ...state, pending: [...state.pending, pending], expected: [...state.expected, ...expected] };
}

export const expect = (state: WalletState, expected: readonly Expected[]): WalletState =>
  ({ ...state, expected: [...state.expected, ...expected] });

export function serializeState(state: WalletState): string {
  return JSON.stringify(state, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
}

export function parseState(text: string): WalletState {
  const raw = JSON.parse(text) as WalletState;
  return {
    ...raw,
    notes: raw.notes.map((n) => ({ ...n, amount: BigInt(n.amount) })),
    expected: raw.expected.map((e) => ({ ...e, amount: BigInt(e.amount) })),
  };
}
