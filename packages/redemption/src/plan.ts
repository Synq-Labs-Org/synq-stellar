/**
 * What to do next for a vault's open requests, and why each one waits. Pure: the vault re-checks every rule, so a wrong
 * answer here can cost a fee or a delay, never funds.
 *
 * The contract pays a request whole or not at all. Cash can arrive in parts (`unwind_for_exit` adds to the request's
 * earmark), and each unwind needs the member's own signature.
 */
import type { OpenRequest, VaultView } from "./chain.ts";

export type WaitReason =
  | "READY_TO_PAY" | "READY_TO_UNWIND" | "EXPIRED"
  | "MEMBER_SIGNATURE_NEEDED" | "POOL_ILLIQUID" | "READY_TO_SELL" | "SALE_SIGNATURE_NEEDED" | "SALE_UNAVAILABLE" | "SALE_UNKNOWN" | "CASH_HELD_FOR_OTHER_EXITS"
  | "BELOW_MIN_OUT" | "NOTHING_TO_PAY" | "VAULT_UNPRICED" | "TRANSACTION_UNRESOLVED" | "LAST_ATTEMPT_FAILED";

export interface RequestStatus {
  readonly request: OpenRequest;
  readonly reason: WaitReason;
  /** floor(shares * NAV / total shares): an estimate until paid. null when the vault is unpriced. */
  readonly estimate: bigint | null;
  readonly shortfall: bigint;
  /** The pool or venue whose unwind would help, when one would. */
  readonly pool: string | null;
}

export type Action =
  | { readonly kind: "cancel"; readonly request: OpenRequest }
  | { readonly kind: "release"; readonly request: OpenRequest }
  | { readonly kind: "pay"; readonly request: OpenRequest }
  | { readonly kind: "unwind"; readonly request: OpenRequest; readonly pool: string };

export interface PlanInput {
  readonly view: VaultView;
  /** Pools and venues for which the member's unused signature is stored, per request id. */
  readonly consents: ReadonlyMap<bigint, readonly string[]>;
  /** `${id}:${action}` that must not be tried again yet, with what to tell the member. */
  readonly held: ReadonlyMap<string, "TRANSACTION_UNRESOLVED" | "LAST_ATTEMPT_FAILED">;
}

/** Under this a lending pool is not worth a signature while a venue can raise the money: 0.001 of a seven-decimal asset. */
const DUST = 10_000n;
/** The vault's exit buffer (`EXIT_BUFFER_BPS`): it keeps a claim plus this set aside, so anything up to it is no excess. */
const buffered = (claim: bigint) => claim + (claim * 10n + 9_999n) / 10_000n;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export function plan({ view, consents, held }: PlanInput): { statuses: RequestStatus[]; action: Action | null } {
  const v = view.valuation;
  const earmarked = view.requests.reduce((a, r) => a + r.earmarked, 0n);
  // Free cash that an earlier exit, already signed for, is about to complete itself with. Later requests leave it alone.
  let promised = 0n;
  const statuses: RequestStatus[] = [];
  const actions: Record<Action["kind"], Action | undefined> = { cancel: undefined, release: undefined, pay: undefined, unwind: undefined };
  let excess: OpenRequest | undefined;
  let short = false;

  for (const request of [...view.requests].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const estimate = v && v.totalShares > 0n ? (request.shares * v.nav) / v.totalShares : v ? 0n : null;
    const add = (reason: WaitReason, shortfall = 0n, pool: string | null = null, action?: Action) => {
      const blocked = action ? held.get(`${request.id}:${action.kind}`) : undefined;
      if (action && !blocked) actions[action.kind] ??= action;
      statuses.push({ request, reason: blocked ?? reason, estimate, shortfall, pool });
    };
    if (view.now > request.deadline) add("EXPIRED", 0n, null, { kind: "cancel", request });
    else if (!v || estimate === null) add("VAULT_UNPRICED");
    else if (estimate <= 0n) add("NOTHING_TO_PAY");
    else {
      if (request.earmarked > buffered(estimate)) excess ??= request;
      // Exactly the contract's rule: idle less every other request's earmark.
      const available = v.idle - (earmarked - request.earmarked);
      if (estimate < request.minOut) add("BELOW_MIN_OUT");
      else if (available - promised >= estimate) add("READY_TO_PAY", 0n, null, { kind: "pay", request });
      else if (available >= estimate) {
        short = true;
        add("CASH_HELD_FOR_OTHER_EXITS", estimate - (available - promised));
      } else {
        short = true;
        const shortfall = estimate - max(available, 0n);
        const agreed = consents.get(request.id) ?? [];
        const sellable = view.venues.filter((s) => s.exitNow !== null && s.exitNow > 0n).sort((a, b) => (a.exitNow! > b.exitNow! ? -1 : 1));
        // Lending first: it pays back what was lent, while a sale takes the price of the moment.
        const useful = view.pools.map((p) => ({ pool: p.pool, raises: min(p.position, p.cash) }))
          .filter((p) => p.raises > 0n && (!sellable.length || p.raises >= min(shortfall, DUST)))
          .sort((a, b) => (a.raises > b.raises ? -1 : 1));
        const signed = useful.find((p) => agreed.includes(p.pool))?.pool
          ?? (useful.length ? undefined : sellable.find((s) => agreed.includes(s.venue))?.venue);
        if (signed) {
          add(view.venues.some((s) => s.venue === signed) ? "READY_TO_SELL" : "READY_TO_UNWIND", shortfall, signed, { kind: "unwind", request, pool: signed });
          promised += max(0n, min(estimate - request.earmarked, v.idle - earmarked - promised));
        } else if (useful[0]) add("MEMBER_SIGNATURE_NEEDED", shortfall, useful[0].pool);
        else if (sellable[0]) add("SALE_SIGNATURE_NEEDED", shortfall, sellable[0].venue);
        else if (view.venues.some((s) => s.exitNow === null)) add("SALE_UNKNOWN", shortfall);
        else if (view.venues.length) add("SALE_UNAVAILABLE", shortfall);
        else add(view.pools.some((p) => p.position > 0n) ? "POOL_ILLIQUID" : "CASH_HELD_FOR_OTHER_EXITS", shortfall);
      }
    }
  }
  // An earmark above its claim (after a loss) is freed only when somebody else is waiting for cash.
  if (excess && short && !held.has(`${excess.id}:release`)) actions.release = { kind: "release", request: excess };
  return { statuses, action: actions.cancel ?? actions.release ?? actions.pay ?? actions.unwind ?? null };
}
