/** P13-T06: a missing feed or contract is a visible degraded capability, never a fixture in its place. LOCAL_UNIT. */
import { describe, expect, it, vi } from "vitest";
import { adapterSet, createSupervisorService, type Adapter } from "../src/index.ts";
import { adapters, EXPECTED, facts, harness, memoryLocks, OTHER_POOL, POOL, RATE_P, RATE_Q, request } from "./harness.ts";

const swap = (id: string, over: Partial<Adapter>) => adapters().map((a) => (a.id === id ? { ...a, ...over } : a));
const without = (id: string) => adapters().filter((a) => a.id !== id);
const unhealthy = (id: string, status: "BLOCKED_PROVIDER" | "DISABLED", reasons: string[]): Partial<Adapter> =>
  ({ health: async () => ({ pluginId: id, status, reasons, ledger: null }) });
const run = async (list: Adapter[]) => {
  const h = harness(list);
  return { ...(await h.service.run(request())), locks: h.locks };
};
const status = (trace: { capabilities: readonly { id: string; status: string; reasons: readonly string[] }[] }, id: string) =>
  trace.capabilities.find((c) => c.id === id);

describe("unavailable adapters", () => {
  it("refuses in live mode to use any fixture adapter", async () => {
    const reads = vi.fn(async () => ({}));
    const list = adapters().map((a) => ({ ...a, read: reads }));
    const service = createSupervisorService({
      adapters: () => adapterSet(EXPECTED, list), locks: memoryLocks(), lineage: { save: async () => {} },
    });
    const { trace, plan } = await service.run(request());
    expect(plan).toBeNull();
    expect(trace.outcome).toMatchObject({ kind: "REFUSED", reasons: ["REQUIRED_CAPABILITY_UNAVAILABLE"] });
    expect(trace.capabilities.every((c) => c.status === "UNAVAILABLE" && c.reasons[0] === "FIXTURE_REFUSED")).toBe(true);
    expect(reads).not.toHaveBeenCalled();
    expect(trace.sources).toEqual([]);
    expect(trace.dataOrigin).toBe("NONE");
  });

  it("labels a run on live adapters LIVE, and one whose every read failed NONE", async () => {
    const live = adapters().map((a) => ({ ...a, origin: "LIVE" as const }));
    expect((await run(live)).trace.dataOrigin).toBe("LIVE");
    const dead = live.map((a) => ({ ...a, read: async () => { throw new Error("down"); } }));
    expect((await run(dead)).trace.dataOrigin).toBe("NONE");
  });

  it("labels a test run on fixtures as FIXTURE", async () => {
    expect((await run(adapters())).trace.dataOrigin).toBe("FIXTURE");
  });

  it.each(["mandate", "vault", "lease", "market-snapshot"])("plans nothing when %s has no adapter", async (id) => {
    const { trace, plan, locks } = await run(without(id));
    expect(plan).toBeNull();
    expect(locks.claims).toEqual([]);
    expect(status(trace, id)).toMatchObject({ status: "UNAVAILABLE", reasons: ["ADAPTER_MISSING"] });
    expect(trace.outcome.reasons).toEqual(["REQUIRED_CAPABILITY_UNAVAILABLE"]);
  });

  it("leaves out a venue whose contract is missing and says so", async () => {
    const reads = vi.fn(async () => facts().market.rates[0]!.quote);
    const { trace, plan } = await run(swap(RATE_P, {
      ...unhealthy(RATE_P, "BLOCKED_PROVIDER", ["vault: BLOCKED_PROVIDER"]), read: reads,
    }));
    expect(status(trace, RATE_P)).toMatchObject({ status: "UNAVAILABLE", reasons: ["BLOCKED_PROVIDER", "BLOCKED_PROVIDER"] });
    expect(status(trace, RATE_Q)).toMatchObject({ status: "AVAILABLE" });
    expect(plan).toMatchObject({ pool: OTHER_POOL });
    expect(reads).not.toHaveBeenCalled();
  });

  it("holds when every venue is gone", async () => {
    const list = adapters().filter((a) => !a.id.startsWith("rates."));
    const { trace } = await run(list);
    expect(trace.outcome.kind).toBe("HOLD");
    expect(status(trace, RATE_P)?.status).toBe("UNAVAILABLE");
  });

  it("marks a source that fails at read time degraded and does not retry it elsewhere", async () => {
    const { trace, plan } = await run(swap(RATE_P, { read: async () => { throw new Error("https://rpc.example/?key=abc"); } }));
    expect(status(trace, RATE_P)).toMatchObject({ status: "DEGRADED", reasons: ["READ_FAILED"] });
    expect(plan).toMatchObject({ pool: OTHER_POOL });
    expect(JSON.stringify(trace)).not.toContain("key=abc");
  });

  it("treats an empty read as missing data", async () => {
    const { trace } = await run(swap("vault", { read: async () => null }));
    expect(status(trace, "vault")).toMatchObject({ status: "DEGRADED", reasons: ["DATA_MISSING"] });
    expect(trace.outcome.kind).toBe("REFUSED");
  });

  it("shows a missing price feed and holds", async () => {
    const f = facts();
    const snapshot = { ...f.market.snapshot, oracle: { ...f.market.snapshot.oracle, code: "MISSING_FEED", oldestFeedTime: null } };
    const { trace, plan, locks } = await run(swap("market-snapshot", { read: async () => snapshot }));
    expect(plan).toBeNull();
    expect(locks.claims).toEqual([]);
    expect(status(trace, "price-feed")).toMatchObject({ status: "DEGRADED", reasons: ["MISSING_FEED"] });
    expect(trace.outcome).toMatchObject({ kind: "HOLD", reasons: ["MISSING_FEED", "ORACLE_NOT_OK"] });
  });

  it("excludes a pool the snapshot could not identify", async () => {
    const f = facts();
    const snapshot = { ...f.market.snapshot, pools: f.market.snapshot.pools.filter((p) => p.pool !== POOL) };
    const { plan } = await run(swap("market-snapshot", { read: async () => snapshot }));
    expect(plan).toMatchObject({ pool: OTHER_POOL });
  });

  it("does not let one venue's source quote for another", async () => {
    const f = facts();
    const { plan } = await run(swap(RATE_Q, { read: async () => ({ ...f.market.rates[1]!.quote, id: POOL, rateWad: 900n * 10n ** 15n }) }));
    expect(plan).toMatchObject({ pool: OTHER_POOL });
  });
});
