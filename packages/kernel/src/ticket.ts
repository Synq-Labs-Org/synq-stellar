import { Refusal } from "@sync-stellar/domain";
import { contentHash } from "./canonical.ts";
import { ACTION, type MovePlan } from "./types.ts";

/** Exactly the fields of the vault contract's `Ticket`. */
export interface Ticket {
  readonly agent: string; readonly lease: bigint; readonly action: number; readonly pool: string; readonly asset: string;
  readonly amount: bigint; readonly minEffect: bigint; readonly nonce: string; readonly deadline: bigint;
  readonly mandateHash: string; readonly epoch: number; readonly snapshotHash: string; readonly planHash: string;
}

export const planHash = (plan: MovePlan): string => contentHash(plan);

export function ticketFor(plan: MovePlan): Ticket {
  return Object.freeze({
    agent: plan.agent, lease: plan.leaseId, action: ACTION[plan.action], pool: plan.pool, asset: plan.asset,
    amount: plan.amount, minEffect: plan.minEffect, nonce: plan.nonce, deadline: plan.deadline,
    mandateHash: plan.mandateHash, epoch: plan.epoch, snapshotHash: plan.snapshotHash, planHash: planHash(plan),
  });
}

export type ArgType = "address" | "u64" | "u32" | "i128" | "bytes32";
export interface TicketArg { readonly name: string; readonly type: ArgType; readonly value: string | number | bigint }

/**
 * The fields of the single struct argument of `execute(ticket)`, in the order a Soroban struct is encoded:
 * an ScMap with symbol keys sorted ascending.
 */
export function ticketArgs(t: Ticket): readonly TicketArg[] {
  return [
    { name: "action", type: "u32", value: t.action },
    { name: "agent", type: "address", value: t.agent },
    { name: "amount", type: "i128", value: t.amount },
    { name: "asset", type: "address", value: t.asset },
    { name: "deadline", type: "u64", value: t.deadline },
    { name: "epoch", type: "u32", value: t.epoch },
    { name: "lease", type: "u64", value: t.lease },
    { name: "mandate_hash", type: "bytes32", value: t.mandateHash },
    { name: "min_effect", type: "i128", value: t.minEffect },
    { name: "nonce", type: "bytes32", value: t.nonce },
    { name: "plan_hash", type: "bytes32", value: t.planHash },
    { name: "pool", type: "address", value: t.pool },
    { name: "snapshot_hash", type: "bytes32", value: t.snapshotHash },
  ];
}

/** What is about to be signed, as decoded from the built transaction and its authorization entry. */
export interface Invocation {
  readonly networkId: string; readonly contract: string; readonly function: string; readonly args: readonly TicketArg[];
  readonly expiresAt: bigint; readonly nonce: string; readonly snapshotHash: string;
}

export function invocationFor(ticket: Ticket, plan: MovePlan): Invocation {
  return {
    networkId: plan.networkId, contract: plan.vault, function: "execute", args: ticketArgs(ticket),
    expiresAt: ticket.deadline, nonce: ticket.nonce, snapshotHash: ticket.snapshotHash,
  };
}

/** Names every place where `actual` differs from `expected`, including extra and missing keys. */
function differences(actual: unknown, expected: unknown, path: string): string[] {
  if (Object.is(actual, expected)) return [];
  if (typeof actual !== "object" || typeof expected !== "object" || actual === null || expected === null
    || Array.isArray(actual) !== Array.isArray(expected)) return [path];
  const a = actual as Record<string, unknown>;
  const e = expected as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(e), ...Object.keys(a)])].sort();
  return keys.flatMap((k) => (Object.hasOwn(a, k) && Object.hasOwn(e, k) ? differences(a[k], e[k], `${path}.${k}`) : [`${path}.${k}`]));
}

/** Refuses unless the ticket is exactly the plan's ticket and the invocation is exactly that ticket's invocation. */
export function verifyTicket(ticket: Ticket, plan: MovePlan, invocation: Invocation): void {
  const expected = ticketFor(plan);
  const fields = [
    ...differences(ticket, expected, "ticket"),
    ...differences(invocation, invocationFor(expected, plan), "invocation"),
  ];
  if (fields.length > 0) throw new Refusal("TICKET_MISMATCH", { fields: fields.join(",") });
}
