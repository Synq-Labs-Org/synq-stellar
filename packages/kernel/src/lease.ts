import { Refusal } from "@sync-stellar/domain";
import type { Lease } from "./types.ts";

export const MAX_LEASE_DEPTH = 2;

/** True when `child` grants nothing that `parent` does not. */
export function isNarrower(child: Lease, parent: Lease): boolean {
  return child.parent === parent.id && child.depth === parent.depth + 1 && child.depth <= MAX_LEASE_DEPTH
    && child.mandateHash === parent.mandateHash && child.epoch === parent.epoch
    && (child.actions & ~parent.actions) === 0
    && child.pools.every((p) => parent.pools.includes(p))
    && child.maxAction <= parent.maxAction && child.budget <= parent.budget && child.expiresAt <= parent.expiresAt;
}

export interface ChildRequest {
  readonly id: bigint; readonly holder: string; readonly actions: number; readonly pools: readonly string[];
  readonly maxAction: bigint; readonly budget: bigint; readonly expiresAt: bigint;
}

/** Mirror of `open_child`: the child's budget is moved into the parent's reservation, so no authority is created. */
export function openChild(parent: Lease, caller: string, request: ChildRequest, now: bigint): { parent: Lease; child: Lease } {
  if (caller !== parent.holder) throw new Refusal("LEASE_NOT_HOLDER");
  if (parent.revoked || now >= parent.expiresAt) throw new Refusal("LEASE_NOT_LIVE");
  const child: Lease = {
    ...request, pools: [...request.pools], parent: parent.id, depth: parent.depth + 1,
    mandateHash: parent.mandateHash, epoch: parent.epoch, reserved: 0n, spent: 0n, revoked: false,
  };
  if (child.actions <= 0 || child.maxAction <= 0n || child.budget < 0n || !isNarrower(child, parent)
    || child.budget > parent.budget - parent.reserved - parent.spent) throw new Refusal("LEASE_NOT_NARROWED");
  return { parent: { ...parent, reserved: parent.reserved + child.budget }, child };
}

/** Mirror of `close`: spent moves from the parent's reservation to its spent, the rest is released, exactly once. */
export function closeChild(parent: Lease, child: Lease): { parent: Lease; child: Lease } {
  if (child.parent !== parent.id) throw new Refusal("LEASE_NOT_CHILD");
  if (child.revoked) throw new Refusal("LEASE_ALREADY_CLOSED");
  if (child.reserved !== 0n) throw new Refusal("LEASE_HAS_OPEN_CHILDREN");
  return {
    parent: { ...parent, reserved: parent.reserved - child.budget, spent: parent.spent + child.spent },
    child: { ...child, revoked: true },
  };
}
