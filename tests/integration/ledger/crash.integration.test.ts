/** Real Postgres, fixture RPC. "Crash" means a throw with no further writes, then a fresh pipeline on the same database. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPipeline, keypairAuthSigner, keypairEnvelopeSigner, type ActionRequest, type Checkpoint, type PipelineDeps } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry, depositScenario, FixtureRpc } from "../../../packages/chain-stellar/test/fixtures.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); });
afterAll(async () => { await db.drop(); });

function setup(key: string) {
  const s = depositScenario();
  const rpc = new FixtureRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  const inner = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(inner.signEnvelope);
  const store = createExecutionStore(db.pool);
  const pipeline = (extra: Partial<PipelineDeps> = {}) => createPipeline({
    client: rpc.client(), store, envelopeSigner: { publicKey: inner.publicKey, signEnvelope }, authSigners: [keypairAuthSigner(s.member)],
    verifyEffect: async () => ({ ok: true, effect: { fixture: true } }), poll: { attempts: 2, intervalMs: 1 }, ...extra,
  });
  const request: ActionRequest = {
    actionKey: key, kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  const row = async () => (await db.pool.query("SELECT * FROM executions WHERE action_key = $1", [key])).rows[0];
  const dieAt = (point: Checkpoint) => pipeline({ checkpoint: (p) => { if (p === point) throw new Error(`crash ${point}`); } });
  return { s, rpc, store, pipeline, request, row, dieAt, signEnvelope };
}

describe("chapter 28 crash points", () => {
  it("before signing: nothing was signed or sent, and the resumed run completes once", async () => {
    const t = setup("crash-before-sign");
    await expect(t.dieAt("before_sign").run(t.request)).rejects.toThrow("crash before_sign");
    expect(await t.row()).toMatchObject({ state: "RESERVED", signed_xdr: null, tx_hash: null });
    expect(t.signEnvelope).not.toHaveBeenCalled();
    expect((await t.pipeline().run(t.request)).state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
  });

  it("after signing, before submit: the stored bytes are sent, not re-signed", async () => {
    const t = setup("crash-after-persist");
    await expect(t.dieAt("after_persist").run(t.request)).rejects.toThrow("crash after_persist");
    const stored = await t.row();
    expect(stored.state).toBe("SIGNED_PERSISTED");
    expect(stored.signed_xdr).not.toBeNull();
    expect(t.rpc.sent).toEqual([]);
    const done = await t.pipeline().run(t.request);
    expect(done.state).toBe("RECONCILED");
    expect(t.signEnvelope).toHaveBeenCalledTimes(1);
    expect(t.rpc.sent).toEqual([stored.tx_hash]);
  });

  it("after submit without a response: looked up by hash, never resent", async () => {
    const t = setup("crash-after-send");
    await expect(t.dieAt("after_send").run(t.request)).rejects.toThrow("crash after_send");
    expect((await t.row()).state).toBe("SUBMITTED");
    const done = await t.pipeline().run(t.request);
    expect(done.state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
    expect(t.signEnvelope).toHaveBeenCalledTimes(1);
  });

  it("after confirmation, before reconciliation: only the effect check runs", async () => {
    const t = setup("crash-after-confirm");
    await expect(t.dieAt("after_confirm").run(t.request)).rejects.toThrow("crash after_confirm");
    expect((await t.row()).state).toBe("CONFIRMED");
    expect((await t.pipeline().reconcileById((await t.row()).id)).state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
  });

  it("a postcondition mismatch stays CONFIRMED and is flagged", async () => {
    const t = setup("mismatch");
    const done = await t.pipeline({ verifyEffect: async () => ({ ok: false, effect: {} }) }).run(t.request);
    expect([done.state, done.denialCode]).toEqual(["CONFIRMED", "POSTCONDITION_MISMATCH"]);
  });
});

describe("UNKNOWN resolution", () => {
  it("a lost send response is UNKNOWN and resolves by hash without resubmission", async () => {
    const t = setup("lost-response");
    t.rpc.send = "LOSE_RESPONSE";
    const unknown = await t.pipeline().run(t.request);
    expect([unknown.state, unknown.denialCode]).toEqual(["UNKNOWN", "SEND_NO_RESPONSE"]);
    expect((await t.pipeline().run(t.request)).state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
  });

  it("stays UNKNOWN until the time bound expires, blocks the sequence lane, then fails as never included", async () => {
    const t = setup("dropped");
    t.rpc.send = "DROP";
    expect((await t.pipeline().run(t.request)).state).toBe("UNKNOWN");
    expect((await t.pipeline().run(t.request)).state).toBe("UNKNOWN");
    await expect(t.pipeline().run({ ...t.request, actionKey: "dropped-next" })).rejects.toMatchObject({ code: "SEQUENCE_LANE_BUSY" });
    t.rpc.now += 600;
    const failed = await t.pipeline().run(t.request);
    expect([failed.state, failed.denialCode]).toEqual(["FAILED", "EXPIRED_NOT_INCLUDED"]);
    expect(t.rpc.sent).toHaveLength(1);
    t.rpc.send = "ACCEPT";
    expect((await t.pipeline().run({ ...t.request, actionKey: "dropped-next" })).state).toBe("RECONCILED");
  });

  it("expiry proves nothing when the RPC no longer retains the whole window", async () => {
    const t = setup("retention-gap");
    t.rpc.send = "DROP";
    await t.pipeline().run(t.request);
    t.rpc.now += 600;
    t.rpc.oldestCloseTime = t.rpc.now - 10;
    expect((await t.pipeline().run(t.request)).state).toBe("UNKNOWN");
  });

  it("an expired unsent transaction is never submitted", async () => {
    const t = setup("expired-unsent");
    await expect(t.dieAt("after_persist").run(t.request)).rejects.toThrow();
    t.rpc.now += 600;
    expect((await t.pipeline().run(t.request)).denialCode).toBe("EXPIRED_UNSENT");
    expect(t.rpc.sent).toEqual([]);
  });

  it("concurrent runs of one action submit once", async () => {
    const t = setup("concurrent");
    const results = await Promise.all(Array.from({ length: 5 }, () => t.pipeline().run(t.request)));
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(t.rpc.sent).toHaveLength(1);
    expect(t.signEnvelope).toHaveBeenCalledTimes(1);
  });
});
