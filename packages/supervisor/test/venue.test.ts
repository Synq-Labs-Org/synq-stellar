// LOCAL_UNIT: fixture adapters and a scripted planner; no model runs.
import type { PlannerModel } from "@sync-stellar/agent-runtime";
import { describe, expect, it } from "vitest";
import { TraceSchema } from "../src/index.ts";
import { adapters, facts, harness, POOL, request, type Fixtures } from "./harness.ts";

const proposes = (action: "ENTER" | "EXIT"): PlannerModel => ({
  id: "scripted", kind: "DETERMINISTIC_RULES", label: "Scripted test planner",
  next: async () => ({
    text: JSON.stringify({ type: "propose", intent: { action, pool: POOL, amount: "60", minEffect: "59" }, summary: "s", missingFacts: [] }),
    tokens: 1,
  }),
});

/** The same facts, with the pool read as a venue that the lease may enter and exit. */
function venueFacts(): Fixtures {
  const f = facts();
  return {
    ...f,
    lease: f.lease.map((l) => ({ ...l, actions: 255 })),
    vault: { ...f.vault, positions: [{ pool: POOL, value: 60n }] as unknown as Fixtures["vault"]["positions"] },
    market: { ...f.market, snapshot: { ...f.market.snapshot, pools: f.market.snapshot.pools.map((p) => ({ ...p, kind: "VENUE" as const })) } },
  };
}

describe("venue plans", () => {
  it.each(["ENTER", "EXIT"] as const)("records a claimed %s plan in a valid trace", async (action) => {
    const h = harness(adapters(venueFacts()), { model: proposes(action) });
    const { plan, trace } = await h.service.run(request());
    expect(trace.outcome).toMatchObject({ kind: "PLAN", reasons: [], move: { action, pool: POOL, amount: "60" } });
    expect(TraceSchema.parse(trace)).toEqual(trace);
    expect(plan).toMatchObject({ action });
    expect(h.locks.claims).toEqual(["task-1"]);
  });
});
