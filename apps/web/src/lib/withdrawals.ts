/**
 * A withdrawal in words a member can act on. Everything comes from what the server last read from the vault; an amount is
 * an estimate until the request is paid.
 */
import type { Health, Redemption } from "@sync-stellar/schemas";
import { usdc } from "./amount.ts";
import { api } from "./api.ts";
import { useResource } from "./hooks.ts";
import type { Status } from "./status.ts";

export interface WithdrawalView {
  label: string;
  status: Status;
  /** Why it is where it is. */
  why: string;
  /** What happens next, or what the member can do. */
  next: string;
  amount: string;
  canCancel: boolean;
  canAllow: boolean;
}

const WAITING: Partial<Record<NonNullable<Redemption["reason"]>, [string, string]>> = {
  READY_TO_UNWIND: ["The cash is still lent out.", "It is being brought back, then you are paid. You need to do nothing."],
  POOL_ILLIQUID: ["The lending pool cannot release the cash right now.", "It is checked again automatically until the deadline."],
  CASH_HELD_FOR_OTHER_EXITS: ["The free cash is set aside for earlier withdrawals.", "Yours is paid when more cash is free."],
  BELOW_MIN_OUT: ["Your share is worth less than the lowest amount you accept.", "It is paid if the value recovers before the deadline. You can also cancel and ask again."],
  NOTHING_TO_PAY: ["There is nothing to pay for this share at the moment.", "It is checked again automatically. You can cancel it."],
  VAULT_UNPRICED: ["The group's holdings cannot be valued right now.",
    "Nothing is paid until they can. It is checked again automatically. You can also cancel, then check on the Strategies tab whether you can leave in kind."],
  READY_TO_SELL: ["There is not enough free cash.",
    "What the group holds outside lending is being sold for USDC at the market price. You are paid if that brings in enough. You need to do nothing."],
  SALE_UNAVAILABLE: ["The group's token cannot be sold for USDC at an acceptable price right now.",
    "It is checked again until the deadline. You can also cancel, then check on the Strategies tab whether you can leave in kind, which hands you the token itself."],
  SALE_UNKNOWN: ["How much of the group's holdings can be sold right now could not be read.", "It is checked again automatically until the deadline."],
};

/** True only when the server says the service that pays is stopped; no answer claims nothing. */
export function usePayerStopped(service: keyof NonNullable<Health["services"]>): boolean {
  const health = useResource("health", (signal) => api("healthz", { signal }), 30_000);
  return health.data?.services?.[service] === "NOT_RUNNING";
}

/** `stopped`: the service that pays is not running, so nothing here may say that money is on its way. */
export function withdrawalView(r: Redemption, now: number, stopped = false): WithdrawalView {
  const view = whileRunning(r, now);
  if (!stopped || r.state !== "OPEN") return view;
  if (view.label === "Expired") return { ...view, next: "The service that unlocks your share is not running. Your money is not lost." };
  if (r.reason === "TRANSACTION_UNRESOLVED") {
    return { ...view, next: "It cannot be checked while the service that pays is not running. Your money is not lost. Do not make another request for the same money." };
  }
  if (r.reason === "READY_TO_PAY") {
    return { ...view, status: "pending", why: "The money is there, but the service that pays is not running.",
      next: "Your money is not lost. You can cancel the request, or leave it to be paid once the service is back, before the deadline." };
  }
  return { ...view, label: r.reason === "LAST_ATTEMPT_FAILED" ? "Failed" : view.label, why: view.why.replace(" and is being looked at", ""),
    next: `The service that pays is not running, so nothing more happens until it is back. Your money is not lost.${view.canCancel ? " You can cancel the request." : ""}` };
}

function whileRunning(r: Redemption, now: number): WithdrawalView {
  const estimate = r.estimatedAtoms === null ? "Amount not known yet" : `About ${usdc(r.estimatedAtoms)}, an estimate until paid`;
  const closed = { canCancel: false, canAllow: false };
  if (r.state === "PAID") {
    return { ...closed, label: "Paid", status: "confirmed", why: "The money was sent to your account.", next: "Nothing more to do.",
      amount: r.payoutAtoms === null ? "The exact amount is in the transaction" : `${usdc(r.payoutAtoms)} paid` };
  }
  if (r.state === "CANCELLED") {
    return { ...closed, label: "Cancelled", status: "pending", why: "Nothing was paid. Your share stays in the group.", next: "You can ask again at any time.", amount: "Nothing paid" };
  }
  if (r.state === "CLOSED") {
    return { ...closed, label: "Closed", status: "unknown", why: "The request is no longer on the ledger and how it ended was not seen.",
      next: "Check your account balance and your share before asking again.", amount: "Amount not known" };
  }
  if (r.reason === "EXPIRED" || Date.parse(r.deadline) <= now) {
    return { ...closed, label: "Expired", status: "failed", why: "The deadline passed before it could be paid. Nothing was paid.",
      next: "Your share is being unlocked. Then you can ask again.", amount: "Nothing paid" };
  }
  const open = { canCancel: true, canAllow: false, amount: estimate };
  const setAside = BigInt(r.setAsideAtoms ?? "0");
  if (r.reason === "TRANSACTION_UNRESOLVED") {
    return { ...open, canCancel: false, label: "Checking", status: "unknown", why: "A transaction was sent and its outcome is not known yet.",
      next: "It is being checked. Do not make another request for the same money." };
  }
  if (r.reason === "LAST_ATTEMPT_FAILED") {
    return { ...open, label: "Failed, will retry", status: "failed", why: "The last attempt to move your money did not go through. Nothing was lost.",
      next: "It is tried again automatically. You can also cancel." };
  }
  if (r.reason === "MEMBER_SIGNATURE_NEEDED") {
    return { ...open, canAllow: true, label: "Needs your permission", status: "pending", why: "The cash is lent out and only you can allow it to be brought back for you.",
      next: "Allow it with your passkey. It covers this withdrawal only, until the deadline." };
  }
  if (r.reason === "SALE_SIGNATURE_NEEDED") {
    return { ...open, canAllow: true, label: "Needs your permission", status: "pending",
      why: "There is not enough free cash. With your permission, what the group holds as a token is sold for USDC at the market price of that moment.",
      next: "Allow it with your passkey. The amount is not fixed until you are paid. If you allowed a sale before, more is still needed or it did not go through." };
  }
  if (r.reason === "READY_TO_PAY") {
    return { ...open, label: "Ready", status: "submitted", why: "The money is there.", next: "It is paid to your account shortly. You need to do nothing." };
  }
  const waiting = r.reason ? WAITING[r.reason] : undefined;
  if (setAside > 0n && (r.estimatedAtoms === null || setAside < BigInt(r.estimatedAtoms))) {
    return { ...open, label: "Partly available", status: "submitted", why: `${usdc(setAside)} is set aside for you. ${waiting?.[0] ?? "The rest is not free yet."}`,
      next: waiting?.[1] ?? "You are paid once the whole amount is there." };
  }
  return { ...open, label: "Waiting", status: "pending", why: waiting?.[0] ?? "The request is on the ledger and is being looked at.",
    next: waiting?.[1] ?? "You are paid when the cash is free." };
}

/** Shares to ask for so as to withdraw about `amount`; all of them when the amount is everything available or more. */
export function sharesFor(amount: bigint, free: bigint, nav: bigint, totalShares: bigint): { shares: bigint; estimate: bigint } | null {
  if (amount <= 0n || free <= 0n || nav <= 0n || totalShares <= 0n) return null;
  const available = (free * nav) / totalShares;
  const shares = amount >= available ? free : (amount * totalShares) / nav;
  return shares > 0n ? { shares, estimate: (shares * nav) / totalShares } : null;
}

/** The id `request_redeem` returned, from a sponsored execution's effect: a base64 XDR u64 (value type 5). */
export function requestIdOf(effect: Record<string, unknown> | null | undefined): string | null {
  const value = effect?.returnValue;
  if (typeof value !== "string" || !/^AAAABQ[A-Za-z0-9+/]{10}$/.test(value)) return null;
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  return new DataView(bytes.buffer).getBigUint64(4).toString();
}
