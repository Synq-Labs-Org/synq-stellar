/** Real Postgres, fixture RPC. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { depositScenario, FixtureRpc, FootprintRpc, presigned } from "../../../packages/chain-stellar/test/fixtures.ts";
import { createExecutionStore, readUsage, reserveQuota, withTransaction } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createSponsor, type Quota, type SponsorPolicy } from "../../../packages/sponsor/src/index.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); });
afterAll(async () => { await db.drop(); });
beforeEach(async () => { await db.pool.query("TRUNCATE sponsor_usage, withdrawal_resolutions, agent_hold_reviews, executions"); });

const wide: Quota = { maxStroops: 10_000_000n, maxOperations: 100 };

function setup(limits: Partial<Pick<SponsorPolicy, "perSession" | "perAccount" | "global">> = {}, rpc: FixtureRpc = new FixtureRpc()) {
  const s = depositScenario();
  const inner = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(inner.signEnvelope);
  const make = (checkpoint?: (p: string) => void) => createSponsor({
    client: rpc.client(), store: createExecutionStore(db.pool), signer: { publicKey: inner.publicKey, signEnvelope },
    policy: { allow: [{ contract: s.vault, fn: "deposit" }, { contract: s.token, fn: "transfer", nestedOnly: true }], maxFeeStroops: 100_000n, perSession: wide, perAccount: wide, global: wide, ...limits },
    poll: { attempts: 2, intervalMs: 1 }, ...(checkpoint ? { checkpoint } : {}),
  });
  const request = (requestKey: string, sessionId = "s1", accountId = "a1") =>
    ({ sessionId, accountId, requestKey, contract: s.vault, fn: "deposit", args: s.root.args, auth: [presigned(s.member.publicKey(), s.root)] });
  return { rpc, make, request, signEnvelope };
}

const usage = async () => Promise.all([readUsage(db.pool, "SESSION", "s1"), readUsage(db.pool, "ACCOUNT", "a1"), readUsage(db.pool, "GLOBAL", "global")]);

describe("the second send after a footprint failure", () => {
  it("is stored in the same row, and the sponsor's quota counts both fees once", async () => {
    const t = setup({}, new FootprintRpc());
    const done = await t.make().sponsor(t.request("r1"));
    expect(done).toMatchObject({ state: "CONFIRMED", attempts: 2, txHash: t.rpc.sent[1], effect: { feeCharged: "6000", retried: { txHash: t.rpc.sent[0] } } });
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 6000n, operations: 1 }));
    expect((await db.pool.query("SELECT count(*)::int AS n FROM executions")).rows[0].n).toBe(1);
  });

  it("keeps the first fee counted when the second is refused at the door", async () => {
    const rpc = new FootprintRpc();
    rpc.secondSend = "ERROR";
    const t = setup({}, rpc);
    expect(await t.make().sponsor(t.request("r1"))).toMatchObject({ state: "FAILED", denialCode: "SUBMIT_REJECTED" });
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 3000n, operations: 1 }));
  });

  it("is not made when the quota has no room for both fees: the failure is recorded", async () => {
    const t = setup({ global: { maxStroops: 8_999n, maxOperations: 100 } }, new FootprintRpc());
    expect(await t.make().sponsor(t.request("r1"))).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED", attempts: 1 });
    expect(t.rpc.sent).toHaveLength(1);
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 3000n, operations: 1 }));
  });
});

describe("sponsor quotas", () => {
  it("settles the reservation with the actual fee", async () => {
    const t = setup();
    const done = await t.make().sponsor(t.request("r1"));
    expect(done.state).toBe("CONFIRMED");
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 3000n, operations: 1 }));
    await t.make().sponsor(t.request("r1"));
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 3000n, operations: 1 }));
  });

  for (const scope of ["perSession", "perAccount", "global"] as const) {
    it(`P02-T05 exhausted ${scope} quota: no signature, no submission, no partial reservation`, async () => {
      const t = setup({ [scope]: { maxStroops: 10_000_000n, maxOperations: 1 } });
      await t.make().sponsor(t.request("r1"));
      await expect(t.make().sponsor(t.request("r2"))).rejects.toMatchObject({ code: "SPONSOR_QUOTA_EXCEEDED" });
      expect(t.signEnvelope).toHaveBeenCalledTimes(1);
      expect(t.rpc.sent).toHaveLength(1);
      expect(await usage()).toEqual(Array(3).fill({ feeStroops: 3000n, operations: 1 }));
    });
  }

  it("P02-T05 the daily fee budget is checked against the reserved maximum", async () => {
    const t = setup({ global: { maxStroops: 5999n, maxOperations: 100 } });
    await expect(t.make().sponsor(t.request("r1"))).rejects.toMatchObject({ code: "SPONSOR_QUOTA_EXCEEDED" });
    expect(t.signEnvelope).not.toHaveBeenCalled();
    expect(await usage()).toEqual(Array(3).fill({ feeStroops: 0n, operations: 0 }));
  });

  it("concurrent reservations never exceed the quota", async () => {
    const reserve = (i: number) => withTransaction(db.pool, (client) => reserveQuota(client, {
      feeStroops: 100n,
      scopes: [{ kind: "GLOBAL", id: "global", maxStroops: 500n, maxOperations: 100 }, { kind: "SESSION", id: `s${i % 3}`, maxStroops: 10_000n, maxOperations: 100 }],
    }));
    const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => reserve(i)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r.reason as { code?: string }).code === "SPONSOR_QUOTA_EXCEEDED")).toBe(true);
    expect(await readUsage(db.pool, "GLOBAL", "global")).toEqual({ feeStroops: 500n, operations: 5 });
  });

  it("concurrent sponsor requests sign only as many as the quota allows", async () => {
    const t = setup({ global: { maxStroops: 10_000_000n, maxOperations: 3 } });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => t.make().sponsor(t.request(`c${i}`, `s${i}`, `a${i}`))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(t.signEnvelope).toHaveBeenCalledTimes(3);
    expect(await readUsage(db.pool, "GLOBAL", "global")).toEqual({ feeStroops: 9000n, operations: 3 });
  });

  it("keeps the reservation while UNKNOWN, and reserves once across a crash", async () => {
    const t = setup();
    await expect(t.make((p) => { if (p === "after_persist") throw new Error("crash"); }).sponsor(t.request("r1"))).rejects.toThrow("crash");
    t.rpc.send = "DROP";
    expect((await t.make().sponsor(t.request("r1"))).state).toBe("UNKNOWN");
    const [held] = await usage();
    expect(held.operations).toBe(1);
    expect(held.feeStroops).toBe(6000n);
    t.rpc.now += 600;
    expect((await t.make().sponsor(t.request("r1"))).state).toBe("FAILED");
    expect((await usage())[0]).toEqual({ feeStroops: 0n, operations: 1 });
  });

  it("charges an on-chain failure and releases a transaction the RPC refused", async () => {
    const t = setup();
    t.rpc.outcome = "FAILED";
    expect((await t.make().sponsor(t.request("r1"))).state).toBe("FAILED");
    t.rpc.send = "ERROR";
    expect((await t.make().sponsor(t.request("r2"))).denialCode).toBe("SUBMIT_REJECTED");
    expect((await usage())[0]).toEqual({ feeStroops: 3000n, operations: 2 });
  });
});
