import { Refusal } from "@sync-stellar/domain";
import type { Outstanding } from "./types.ts";

/** One budget. `total = available + reserved + spent` holds after every transition. */
export interface Reservations {
  readonly total: bigint; readonly available: bigint; readonly reserved: bigint; readonly spent: bigint;
  readonly open: readonly Outstanding[];
  /** Nonces already settled; they can never be reserved again. */
  readonly closed: readonly string[];
}

export function newReservations(total: bigint): Reservations {
  if (total < 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return { total, available: total, reserved: 0n, spent: 0n, open: [], closed: [] };
}

export function reserve(state: Reservations, entry: Outstanding): Reservations {
  if (entry.amount <= 0n) throw new Refusal("ZERO_AMOUNT");
  if (state.closed.includes(entry.nonce) || state.open.some((o) => o.nonce === entry.nonce)) throw new Refusal("NONCE_USED");
  if (entry.amount > state.available) throw new Refusal("BUDGET_EXCEEDED");
  return {
    ...state, available: state.available - entry.amount, reserved: state.reserved + entry.amount,
    open: [...state.open, { ...entry }],
  };
}

/**
 * Finalizes a reservation once: `spent` is consumed and the remainder returns to available.
 * Call only with a final chain result; an UNKNOWN execution keeps its reservation.
 */
export function settle(state: Reservations, nonce: string, spent: bigint): Reservations {
  const entry = state.open.find((o) => o.nonce === nonce);
  if (!entry) throw new Refusal("RESERVATION_NOT_OPEN");
  if (spent < 0n || spent > entry.amount) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return {
    total: state.total,
    available: state.available + entry.amount - spent,
    reserved: state.reserved - entry.amount,
    spent: state.spent + spent,
    open: state.open.filter((o) => o.nonce !== nonce),
    closed: [...state.closed, nonce],
  };
}
