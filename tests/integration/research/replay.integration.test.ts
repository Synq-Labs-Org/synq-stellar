/**
 * P12-T04, LOCAL_UPSTREAM: real @x402 2.35.0 client, resource server and facilitator code, real Postgres, a FIXTURE
 * ledger in place of Stellar RPC. "Crash" is a throw with no further writes, then a fresh client on the same database.
 */
import { afterEach, describe, expect, it } from "vitest";
import { harness, PRICE } from "../../../plugins/x402/test/harness.ts";
import type { Checkpoint } from "../../../plugins/x402/src/index.ts";

let h: Awaited<ReturnType<typeof harness>>;
afterEach(async () => { await h.close(); }, 60_000);

const paidOnce = () => {
  expect(h.ledger.state.executed).toHaveLength(1);
  expect(h.ledger.balanceMoved(h.payTo)).toBe(PRICE);
};

describe("P12-T04 replay", { timeout: 90_000 }, () => {
  it("pays once, and a repeated request returns the stored receipt and content", async () => {
    h = await harness();
    const first = await h.client().purchase("request-0001", "research-demo");
    const again = await h.client().purchase("request-0001", "research-demo");
    expect(first).toMatchObject({ state: "DELIVERED", delivery: { status: "ACCEPTED" } });
    expect(again).toMatchObject({ state: "DELIVERED", delivery: { status: "ACCEPTED" } });
    if (first.state !== "DELIVERED" || again.state !== "DELIVERED") return;
    expect(again.receipt).toEqual(first.receipt);
    expect(h.facilitator.calls.settle).toBe(1);
    paidOnce();
  });

  for (const point of ["after_reserve", "after_begin", "after_send", "after_settle"] as Checkpoint[]) {
    it(`crash ${point}: the retry ends with exactly one payment`, async () => {
      h = await harness();
      await expect(h.crashAt(point).purchase("request-0001", "research-demo")).rejects.toThrow(`crash ${point}`);
      const done = await h.client().purchase("request-0001", "research-demo");
      expect(done).toMatchObject({ state: "DELIVERED" });
      expect(h.facilitator.calls.settle).toBe(1);
      expect(h.ledger.state.submissions).toBe(1);
      paidOnce();
      expect(await h.purse.balance()).toMatchObject({ held: 0n, totalUsed: PRICE });
      // Every signed header that left the client was the same one.
      expect(new Set(h.http.requests.map((r) => r?.["PAYMENT-SIGNATURE"]).filter(Boolean)).size).toBe(1);
    });
  }

  it("concurrent calls with one key settle once", async () => {
    h = await harness();
    const results = await Promise.allSettled([1, 2, 3].map(() => h.client().purchase("request-0001", "research-demo")));
    expect(results.some((r) => r.status === "fulfilled" && r.value.state === "DELIVERED")).toBe(true);
    paidOnce();
    expect(await h.client().purchase("request-0001", "research-demo")).toMatchObject({ state: "DELIVERED" });
    paidOnce();
  });

  it("a signed payment that expired unsent is released, and the key never signs again", async () => {
    h = await harness();
    await expect(h.crashAt("after_begin").purchase("request-0001", "research-demo")).rejects.toThrow("crash");
    h.ledger.state.sequence += 100;
    await expect(h.client().purchase("request-0001", "research-demo")).rejects.toMatchObject({ code: "PAYMENT_EXPIRED_UNPAID" });
    await expect(h.client().purchase("request-0001", "research-demo")).rejects.toMatchObject({ code: "REQUEST_KEY_CLOSED" });
    expect(h.ledger.state.executed).toHaveLength(0);
    expect(await h.purse.balance()).toMatchObject({ held: 0n, totalUsed: 0n });
  });

  it("one transaction cannot settle two request keys, and one key cannot change terms", async () => {
    h = await harness();
    const first = await h.client().purchase("request-0001", "research-demo");
    if (first.state !== "DELIVERED") throw new Error("not delivered");
    const quote = (await h.purse.get("request-0001"))!.quote;
    await h.purse.reserve({ requestKey: "request-0002", mode: "X402", quote });
    await h.purse.begin("request-0002", { payment: {} });
    await expect(h.purse.settle("request-0002", { paidAtoms: PRICE, txHash: first.receipt.txHash, ledger: 1 }))
      .rejects.toMatchObject({ code: "TX_HASH_REUSED" });
    await expect(h.purse.reserve({ requestKey: "request-0001", mode: "X402", quote: { ...quote, amount: 1n } }))
      .rejects.toMatchObject({ code: "REQUEST_KEY_CONFLICT" });
  });
});
