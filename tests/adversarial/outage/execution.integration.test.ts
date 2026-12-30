/**
 * FAULT INJECTION. The real SDK client, execution worker and Postgres ledger against a misbehaving local RPC in front
 * of a fixture chain (LOCAL_UNIT data).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { transactionOf } from "../../../apps/api/src/adapters/executions.ts";
import { healthPort } from "../../../apps/api/src/health.ts";
import { VaultRpc } from "../../../workers/execution/test/fixtures.ts";
import { harness, seededDatabase, type Db } from "../../integration/workers/support.ts";
import { faultRpc, type FaultRpc } from "./fault-rpc.ts";
import type { Fault } from "./fault-server.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
let db: Db;
let server: FaultRpc;
let t: ReturnType<typeof harness>;
let processor: ReturnType<ReturnType<typeof harness>["make"]>;

beforeEach(async () => {
  db = await seededDatabase();
  t = harness(db);
  server = await faultRpc(t.rpc.asPort());
  processor = t.make({ client: server.client() });
});
afterEach(async () => {
  await server.close();
  await db.drop();
});

/** A node of the same endpoint that stopped ingesting before this test's transactions. */
function laggingNode() {
  const node = new VaultRpc(t.agent.publicKey(), t.rpc.networkId);
  node.ledger = t.rpc.ledger - 50;
  node.now = t.rpc.now - 300;
  return node.asPort();
}
const on = (method: string, fault: Fault) => (call: { method: string }) => (call.method === method ? fault : undefined);
const state = async (id: string) => {
  const r = await t.row(id);
  return { state: r.state as string, code: r.denial_code as string | null };
};
/** A provider fault may surface as a thrown error; the row is what matters. */
const run = (id: string) => processor.process(id).then(() => {}, () => {});

describe("timeouts around the send", () => {
  it("before acceptance: stays UNKNOWN, is not resent, and fails only once expiry is proven", async () => {
    const { executionId } = await t.queue();
    server.state.fault = on("sendTransaction", "hang");
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "UNKNOWN", code: "SEND_NO_RESPONSE" });
    expect(transactionOf({ state: "UNKNOWN", txHash: (await t.row(executionId)).tx_hash, effect: null }).finality).toBe("UNKNOWN");
    server.heal();
    await run(executionId);
    await run(executionId);
    expect((await state(executionId)).state).toBe("UNKNOWN");
    t.rpc.now += 1000;
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "FAILED", code: "EXPIRED_NOT_INCLUDED" });
    expect(server.sends()).toBe(1);
  });

  it.each(["hang-after", "reset-after"] as const)("after acceptance (%s): found by hash, sent once", async (fault) => {
    const { executionId } = await t.queue();
    server.state.fault = on("sendTransaction", fault);
    await run(executionId);
    expect((await state(executionId)).state).toBe("UNKNOWN");
    server.heal();
    await run(executionId);
    await run(executionId);
    expect((await state(executionId)).state).toBe("RECONCILED");
    expect([server.sends(), t.rpc.sent.length]).toEqual([1, 1]);
  });

  it.each(["429", "500", "garbage", "huge"] as const)("a %s answer to the send leaves it UNKNOWN, with one send", async (fault) => {
    const { executionId } = await t.queue();
    server.state.fault = on("sendTransaction", fault);
    await run(executionId);
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "UNKNOWN", code: "SEND_NO_RESPONSE" });
    expect(server.sends()).toBe(1);
  });
});

describe("faults on the lookup by hash", () => {
  it.each(["hang", "429", "garbage", "empty", "huge"] as const)("%s: uncertain until healed, then settled without a resend", async (fault) => {
    const { executionId } = await t.queue();
    server.state.fault = on("getTransaction", fault);
    await run(executionId);
    await run(executionId);
    expect((await state(executionId)).state).toBe("UNKNOWN");
    server.heal();
    await run(executionId);
    expect((await state(executionId)).state).toBe("RECONCILED");
    expect(server.sends()).toBe(1);
  });
});

describe("faults before anything is sent", () => {
  const methods = ["getNetwork", "getLatestLedger", "getLedgerEntries", "simulateTransaction"] as const;
  it.each(methods.flatMap((m) => (["hang", "429", "garbage", "huge"] as const).map((f) => [m, f] as const)))(
    "%s %s: nothing sent, row stays resumable, runs once after recovery", async (method, fault) => {
      const { executionId } = await t.queue();
      server.state.fault = on(method, fault);
      await run(executionId);
      expect(["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"]).toContain((await state(executionId)).state);
      expect(server.sends()).toBe(0);
      server.heal();
      await run(executionId);
      expect((await state(executionId)).state).toBe("RECONCILED");
      expect(server.sends()).toBe(1);
    });
});

describe("nodes that are behind or disagree", () => {
  async function lostReply() {
    const { executionId } = await t.queue();
    server.state.fault = on("sendTransaction", "hang-after");
    await run(executionId);
    server.heal();
    return executionId;
  }

  it("a node behind the snapshot's ledger leaves a queued action queued, not rejected", async () => {
    const { executionId } = await t.queue();
    const behind = laggingNode() as unknown as { getLatestLedger: () => Promise<unknown> };
    // The fixture snapshot was read at ledger 500.
    behind.getLatestLedger = async () => ({ id: "FIXTURE", sequence: 499, closeTime: String(t.rpc.now) });
    server.state.node = () => behind as ReturnType<typeof laggingNode>;
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "PROPOSED", code: null });
    expect(server.sends()).toBe(0);
    server.heal();
    await run(executionId);
    expect((await state(executionId)).state).toBe("RECONCILED");
    expect(server.sends()).toBe(1);
  });

  it("a node that reports another network leaves a queued action queued, not rejected", async () => {
    const { executionId } = await t.queue();
    const other = new VaultRpc(t.agent.publicKey(), t.rpc.networkId);
    other.passphrase = "Public Global Stellar Network ; September 2015";
    const port = other.asPort();
    server.state.node = () => port;
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "PROPOSED", code: null });
    expect(server.sends()).toBe(0);
    server.heal();
    await run(executionId);
    expect((await state(executionId)).state).toBe("RECONCILED");
    expect(server.sends()).toBe(1);
  });

  it("an endpoint wholly behind does not settle or resend", async () => {
    const executionId = await lostReply();
    const behind = laggingNode();
    server.state.node = () => behind;
    await run(executionId);
    await run(executionId);
    expect((await state(executionId)).state).toBe("UNKNOWN");
    server.heal();
    await run(executionId);
    expect((await state(executionId)).state).toBe("RECONCILED");
    expect(server.sends()).toBe(1);
  });

  it("past retention, a nonce read from a lagging node is refused rather than read as unused", async () => {
    const executionId = await lostReply();
    t.rpc.now += 1000;
    t.rpc.oldestCloseTime = t.rpc.now - 10;
    t.rpc.included.clear();
    const behind = laggingNode();
    server.state.node = (call) => (call.method === "getLedgerEntries" ? behind : undefined);
    await run(executionId);
    expect((await state(executionId)).state).toBe("UNKNOWN");
    server.heal();
    await run(executionId);
    expect(await state(executionId)).toEqual({ state: "CONFIRMED", code: "CONFIRMED_BY_NONCE" });
    expect(server.sends()).toBe(1);
  });

  it.each([["SUCCESS", "RECONCILED", null], ["FAILED", "CONFIRMED", "POSTCONDITION_MISMATCH"]] as const)(
    "an action confirmed only by its nonce is checked once its receipt can be read: %s ends %s", async (outcome, end, code) => {
      const executionId = await lostReply();
      const hashes = [...t.rpc.included];
      const oldest = t.rpc.oldestCloseTime;
      t.rpc.now += 1000;
      t.rpc.oldestCloseTime = t.rpc.now - 10;
      t.rpc.included.clear();
      server.heal();
      // The second pass still finds no receipt: nothing changes and nothing is claimed.
      for (let i = 0; i < 2; i++) {
        await run(executionId);
        expect(await state(executionId)).toEqual({ state: "CONFIRMED", code: "CONFIRMED_BY_NONCE" });
        // The effect is still to be checked against what was signed, so the encrypted bytes stay.
        expect((await t.row(executionId)).signed_xdr).toMatch(/^enc1:/);
      }
      t.rpc.oldestCloseTime = oldest;
      for (const hash of hashes) t.rpc.included.add(hash);
      t.rpc.outcome = outcome;
      await run(executionId);
      expect(await state(executionId)).toEqual({ state: end, code });
      expect((await t.row(executionId)).signed_xdr).toBeNull();
      expect(server.sends()).toBe(1);
    });

  it("past retention, a malformed nonce answer is not proof that nothing happened", async () => {
    const executionId = await lostReply();
    t.rpc.now += 1000;
    t.rpc.oldestCloseTime = t.rpc.now - 10;
    t.rpc.included.clear();
    server.state.fault = on("getLedgerEntries", "empty");
    await run(executionId);
    // The transaction executed (its nonce is used); an answer of `{}` must not close it as failed.
    expect(t.rpc.usedNonces.size).toBe(1);
    expect(await state(executionId)).toMatchObject({ state: "UNKNOWN" });
  });

  it("a lagging nonce read just after success does not quarantine the group for good", async () => {
    const { executionId } = await t.queue();
    const behind = laggingNode();
    server.state.node = (call) => (call.method === "getLedgerEntries" && server.sends() > 0 ? behind : undefined);
    await run(executionId);
    server.heal();
    await processor.tick();
    expect(await state(executionId)).toEqual({ state: "RECONCILED", code: null });
  });

  it("does not record FAILED while the ledger shows the ticket was used", async () => {
    const executionId = await lostReply();
    t.rpc.now += 1000;
    // A faulty node: current ledger times and full retention, but no record of the transaction.
    const faulty = new VaultRpc(t.agent.publicKey(), t.rpc.networkId);
    faulty.now = t.rpc.now;
    faulty.ledger = t.rpc.ledger;
    const port = faulty.asPort();
    server.state.node = (call) => (call.method === "getTransaction" ? port : undefined);
    await run(executionId);
    expect(t.rpc.usedNonces.size).toBe(1);
    expect((await state(executionId)).state).not.toBe("FAILED");
  });
});

describe("backlog", () => {
  const queueFive = async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await t.queue()).executionId);
    return ids;
  };
  const states = async (ids: string[]) => Promise.all(ids.map(async (id) => (await state(id)).state));
  const drain = async (ids: string[]) => {
    const second = t.make({ client: server.client() });
    for (let i = 0; i < 10 && (await states(ids)).some((s) => s !== "RECONCILED"); i++) await Promise.all([processor.tick(), second.tick()]);
    await processor.tick();
  };

  it("queued during a total outage, each action is sent exactly once after recovery, with two workers", async () => {
    const ids = await queueFive();
    server.state.fault = () => "429";
    await processor.tick();
    await processor.tick();
    expect(await states(ids)).toEqual(Array(5).fill("PROPOSED"));
    server.heal();
    await drain(ids);
    expect(await states(ids)).toEqual(Array(5).fill("RECONCILED"));
    expect([server.sends(), new Set(t.rpc.sent).size]).toEqual([5, 5]);
  }, 60_000);

  it("an outage that starts with an accepted send holds the lane, then drains once", async () => {
    const ids = await queueFive();
    let down = false;
    server.state.fault = (call) => {
      if (down) return "429";
      if (call.method !== "sendTransaction") return undefined;
      down = true;
      return "reset-after";
    };
    await processor.tick();
    await processor.tick();
    expect((await states(ids)).filter((s) => s === "UNKNOWN")).toHaveLength(1);
    expect(server.sends()).toBe(1);
    server.heal();
    await drain(ids);
    expect(await states(ids)).toEqual(Array(5).fill("RECONCILED"));
    expect([server.sends(), new Set(t.rpc.sent).size]).toEqual([5, 5]);
  }, 60_000);
});

describe("health probe", () => {
  it.each(["hang", "429", "500", "garbage", "huge", "empty"] as const)("does not report the RPC UP when it answers %s", async (fault) => {
    server.state.fault = () => fault;
    const status = await healthPort(db.pool, { rpcUrl: server.url }).rpc().catch(() => "DOWN");
    expect(status).toBe("DOWN");
  });
});
