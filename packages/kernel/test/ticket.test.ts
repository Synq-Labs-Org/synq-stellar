import { Refusal } from "@sync-stellar/domain";
import { describe, expect, it } from "vitest";
import * as k from "../src/index.ts";
import * as f from "./fixtures.ts";

const plan = f.supply();
const ticket = k.ticketFor(plan);
const invocation = k.invocationFor(ticket, plan);

const mutate = (v: unknown): unknown =>
  typeof v === "bigint" ? v + 1n : typeof v === "number" ? v + 1 : `${String(v)}x`;

/** Every way of changing exactly one leaf, removing one key, or adding one key. */
function mutations(value: unknown, path: string): [string, unknown][] {
  if (typeof value !== "object" || value === null) return [[path, mutate(value)]];
  const rebuild = (entries: [string, unknown][]) =>
    Array.isArray(value) ? entries.map(([, v]) => v) : Object.fromEntries(entries);
  const entries = Object.entries(value);
  const out: [string, unknown][] = entries.flatMap(([key, child], i) => [
    ...mutations(child, `${path}.${key}`).map(([p, changed]): [string, unknown] =>
      [p, rebuild(entries.map((e, j) => (j === i ? [key, changed] : e)))]),
    [`${path} without ${key}`, rebuild(entries.filter((_, j) => j !== i))],
  ]);
  out.push([`${path} with extra`, rebuild([...entries, ["extra", 1n]])]);
  return out;
}

const refused = (run: () => void) => {
  try { run(); } catch (e) { return (e as Refusal).code; }
  return "NO_REFUSAL";
};

describe("P06-T06 plan mutation", () => {
  it("P06-T06 accepts the unmodified ticket and invocation", () => {
    expect(refused(() => k.verifyTicket(ticket, plan, invocation))).toBe("NO_REFUSAL");
    expect(k.evaluate(plan, f.mandate(), f.vaultState(), [f.rootLease()], f.snapshot(), f.NOW)).toEqual({ verdict: "ALLOW", ticket });
  });

  it("P06-T06 ticket has exactly the ABI fields, and the arguments carry all of them in key order", () => {
    expect(Object.keys(ticket)).toEqual(["agent", "lease", "action", "pool", "asset", "amount", "minEffect", "nonce",
      "deadline", "mandateHash", "epoch", "snapshotHash", "planHash"]);
    const names = k.ticketArgs(ticket).map((a) => a.name);
    expect(names).toEqual([...names].sort());
    expect(names).toHaveLength(13);
  });

  it.each(mutations(ticket, "ticket"))("P06-T06 refuses mutated %s", (_, changed) => {
    expect(refused(() => k.verifyTicket(changed as k.Ticket, plan, invocation))).toBe("TICKET_MISMATCH");
  });

  it.each(mutations(invocation, "invocation"))("P06-T06 refuses mutated %s", (_, changed) => {
    expect(refused(() => k.verifyTicket(ticket, plan, changed as k.Invocation))).toBe("TICKET_MISMATCH");
  });

  it.each(Object.keys(plan))("P06-T06 refuses a ticket checked against a plan with mutated %s", (key) => {
    const changed = { ...plan, [key]: key === "action" ? "WITHDRAW" : mutate(plan[key as keyof k.MovePlan]) };
    expect(refused(() => k.verifyTicket(ticket, changed as k.MovePlan, invocation))).toBe("TICKET_MISMATCH");
  });
});
