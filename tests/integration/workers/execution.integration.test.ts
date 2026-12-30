/** Real Postgres, fixture RPC. "Crash" means a throw with no further writes, then a fresh processor on the same database. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { readSignedBytes, readUsage, signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { enqueue } from "../../../workers/execution/src/outbox.ts";
import { lift, outstanding } from "../../../apps/api/src/agent-hold/review.ts";
import { CONTRACTS, fixtureContract, Keypair } from "../../../workers/execution/test/fixtures.ts";
import { harness, GROUP, seededDatabase, type Db } from "./support.ts";

let db: Db;
beforeAll(async () => { db = await seededDatabase(); });
beforeEach(async () => { await db.pool.query("TRUNCATE agent_hold_reviews, executions CASCADE"); });
afterAll(async () => { await db.drop(); });

const later = (t: ReturnType<typeof harness>, seconds: number) => { t.rpc.now += seconds; t.rpc.ledger += seconds / 5; };

describe("execution outbox", () => {
  it.each([false, true])("reconciles a kernel ticket once (agent pays fee: %s)", async (agentPaysFee) => {
    const t = harness(db, { agentPaysFee });
    const { executionId } = await t.queue();
    await t.make().tick();
    expect(await t.row(executionId)).toMatchObject({ state: "RECONCILED", denial_code: null, attempts: 1 });
    expect((await t.row(executionId)).effect.observed).toEqual({ vaultEffect: "60", nonceConsumed: true });
    expect(t.rpc.sent).toHaveLength(1);
  });

  it("duplicate delivery: one row, one signature, one send", async () => {
    const t = harness(db);
    const first = await t.queue();
    expect(await enqueue(db.pool, { groupId: GROUP, plan: first.plan, decision: first.decision, inputs: first.inputs })).toEqual({ actionKey: first.actionKey, executionId: first.executionId });
    const processor = t.make();
    await Promise.all([processor.process(first.executionId), processor.process(first.executionId), t.make().process(first.executionId)]);
    await processor.tick();
    expect((await t.row(first.executionId)).state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
  });

  it("refuses a second ticket under the same action key", async () => {
    const t = harness(db);
    const a = await t.queue();
    await expect(t.queue({ nonce: a.plan.nonce, amount: 59n, minEffect: 58n })).rejects.toMatchObject({ code: "ACTION_KEY_CONFLICT" });
  });

  it("serializes concurrent actions on the one source lane", async () => {
    const t = harness(db);
    const rows = [await t.queue(), await t.queue()];
    await Promise.all(rows.map((r) => t.make().process(r.executionId)));
    for (const r of rows) expect((await t.row(r.executionId)).state).toBe("RECONCILED");
    expect(new Set(t.rpc.sent).size).toBe(2);
  });

  it("crash between persist and submit: the stored bytes are sent once, not re-signed", async () => {
    const t = harness(db);
    const { executionId } = await t.queue();
    await expect(t.dieAt("after_persist").process(executionId)).rejects.toThrow("crash after_persist");
    const stored = await t.row(executionId);
    expect(stored.state).toBe("SIGNED_PERSISTED");
    // Encrypted at rest, and still exactly the transaction whose hash was recorded.
    expect(stored.signed_xdr).toMatch(/^enc1:/);
    const signed = readSignedBytes(signedBytesCipher(), stored.signed_xdr, executionId, stored.tx_hash);
    expect(Buffer.from(TransactionBuilder.fromXdr(signed, TESTNET_PASSPHRASE).hash()).toString("hex")).toBe(stored.tx_hash);
    expect(t.rpc.sent).toEqual([]);
    await t.make().tick();
    // Once settled the bytes are gone; the same hash and a single attempt show nothing was signed again.
    expect(await t.row(executionId)).toMatchObject({ state: "RECONCILED", signed_xdr: null, tx_hash: stored.tx_hash, attempts: 1 });
    expect(t.rpc.sent).toEqual([stored.tx_hash]);
  });

  it("crash after submit: found by hash, never resent", async () => {
    const t = harness(db);
    const { executionId } = await t.queue();
    await expect(t.dieAt("after_send").process(executionId)).rejects.toThrow("crash after_send");
    expect((await t.row(executionId)).state).toBe("SUBMITTED");
    later(t, 3600);
    await t.make().tick();
    expect((await t.row(executionId)).state).toBe("RECONCILED");
    expect(t.rpc.sent).toHaveLength(1);
  });

  it.each([[false, "FAILED", "EXPIRED_NONCE_UNUSED"], [true, "CONFIRMED", "CONFIRMED_BY_NONCE"]] as const)(
    "lost send with a retention gap (nonce used: %s): held until expiry, then the nonce decides",
    async (used, state, code) => {
      const t = harness(db);
      const { executionId, plan } = await t.queue();
      t.rpc.send = "DROP";
      await t.make().tick();
      expect((await t.row(executionId)).state).toBe("UNKNOWN");
      t.rpc.oldestCloseTime = t.rpc.now + 1;
      if (used) t.rpc.usedNonces.add(plan.nonce);
      await t.make().tick();
      expect((await t.row(executionId)).state).toBe("UNKNOWN");
      // While one action is uncertain, the lane takes nothing new.
      const blocked = await t.queue();
      await t.make().tick();
      expect((await t.row(blocked.executionId)).state).toBe("PROPOSED");
      expect(t.logs.join("\n")).toContain("SEQUENCE_LANE_BUSY");
      later(t, 200);
      await t.make().process(executionId);
      expect(await t.row(executionId)).toMatchObject({ state, denial_code: code });
      expect(t.rpc.sent).toHaveLength(1);
    });

  it("a mutated ticket or plan is refused before any signature", async () => {
    const t = harness(db);
    const changes: [string, string][] = [
      ["TICKET_MISMATCH", `UPDATE executions SET expected = jsonb_set(expected, '{request,ticket,amount}', '"61"') WHERE id = $1`],
      ["TICKET_MISMATCH", `UPDATE executions SET expected = jsonb_set(expected, '{request,ticket,recipient}', '"x"') WHERE id = $1`],
      ["TICKET_MISMATCH", `UPDATE executions SET expected = expected - 'request' WHERE id = $1`],
      ["PLAN_TAMPERED", `UPDATE plans SET body = jsonb_set(body, '{amount}', '"61"') WHERE id = (SELECT plan_id FROM executions WHERE id = $1)`],
      ["NOT_KERNEL_ALLOWED", `UPDATE plans SET decision = 'DENY' WHERE id = (SELECT plan_id FROM executions WHERE id = $1)`],
    ];
    for (const [code, sql] of changes) {
      const { executionId } = await t.queue();
      await db.pool.query(sql, [executionId]);
      await t.make().process(executionId);
      expect([code, await t.row(executionId)]).toMatchObject([code, { state: "REJECTED", denial_code: code, signed_xdr: null }]);
    }
    expect(t.rpc.sent).toEqual([]);
  });

  it("an expired ticket is refused, queued or already signed", async () => {
    const t = harness(db);
    const queued = await t.queue();
    later(t, 700);
    await t.make().process(queued.executionId);
    expect(await t.row(queued.executionId)).toMatchObject({ state: "REJECTED", denial_code: "TICKET_EXPIRED", signed_xdr: null });
    const signed = await t.queue();
    await expect(t.dieAt("after_persist").process(signed.executionId)).rejects.toThrow("crash");
    later(t, 700);
    await t.make().tick();
    expect(await t.row(signed.executionId)).toMatchObject({ state: "FAILED", denial_code: "TICKET_EXPIRED", attempts: 0 });
    expect(t.rpc.sent).toEqual([]);
  });

  it("rechecks policy, deployment, agent and nonce", async () => {
    const cases: [string, (t: ReturnType<typeof harness>, nonce: string) => void][] = [
      ["EPOCH_MISMATCH", (t) => { t.rpc.mandateNow.epoch = 2; }],
      ["MANDATE_PAUSED", (t) => { t.rpc.mandateNow.paused = true; }],
      ["AGENT_REVOKED", (t) => { t.rpc.mandateNow.agent_revoked = true; }],
      ["MANDATE_HASH_MISMATCH", (t) => { t.rpc.mandateNow.hash = "9".repeat(64); }],
      ["NONCE_USED", (t, nonce) => { t.rpc.usedNonces.add(nonce); }],
    ];
    for (const [code, change] of cases) {
      const t = harness(db);
      const { executionId, plan } = await t.queue();
      change(t, plan.nonce);
      await t.make().process(executionId);
      expect([code, (await t.row(executionId)).denial_code]).toEqual([code, code]);
      expect(t.rpc.sent).toEqual([]);
    }
    const t = harness(db);
    const { executionId } = await t.queue();
    await t.make({ deployment: { ...CONTRACTS, vault: fixtureContract("another-vault") } }).process(executionId);
    expect((await t.row(executionId)).denial_code).toBe("VAULT_MISMATCH");
    const other = harness(db);
    const queued = await other.queue();
    await other.make({ agent: Keypair.random() }).process(queued.executionId);
    expect((await other.row(queued.executionId)).denial_code).toBe("AGENT_MISMATCH");
  });

  it("revocation between persist and submit stops the send", async () => {
    const t = harness(db);
    const { executionId } = await t.queue();
    await expect(t.dieAt("after_persist").process(executionId)).rejects.toThrow("crash");
    t.rpc.mandateNow.agent_revoked = true;
    await t.make().tick();
    expect(await t.row(executionId)).toMatchObject({ state: "FAILED", denial_code: "AGENT_REVOKED" });
    expect(t.rpc.sent).toEqual([]);
  });

  it("a postcondition mismatch is never claimed reconciled and holds further risk", async () => {
    const t = harness(db);
    const first = await t.queue();
    t.rpc.effect = 1n;
    await t.make().tick();
    expect(await t.row(first.executionId)).toMatchObject({ state: "CONFIRMED", denial_code: "POSTCONDITION_MISMATCH" });
    const second = await t.queue();
    await t.make().tick();
    expect(await t.row(second.executionId)).toMatchObject({ state: "REJECTED", denial_code: "GROUP_QUARANTINED" });
  });

  it("a quarantined group cannot enter a venue, and can still exit one", async () => {
    const t = harness(db);
    const first = await t.queue({ action: "ENTER" });
    t.rpc.effect = 1n;
    await t.make().tick();
    expect((await t.row(first.executionId)).denial_code).toBe("POSTCONDITION_MISMATCH");
    t.rpc.effect = 60n;
    const enter = await t.queue({ action: "ENTER" });
    const exit = await t.queue({ action: "EXIT" });
    await t.make().tick();
    await t.make().tick();
    expect(await t.row(enter.executionId)).toMatchObject({ state: "REJECTED", denial_code: "GROUP_QUARANTINED", signed_xdr: null });
    expect(await t.row(exit.executionId)).toMatchObject({ state: "RECONCILED", denial_code: null });
  });

  it("tells the group about a mismatch once, and lends again only after an operator looked at it", async () => {
    const t = harness(db);
    const first = await t.queue({ action: "ENTER" });
    t.rpc.effect = 1n;
    await t.make().tick();
    await t.make().tick();
    const alerts = async () => (await db.pool.query<{ payload: { text: string } }>(
      "SELECT payload FROM chat_events WHERE kind = 'RISK_ALERT' AND client_key = $1", [`agent-held:${first.executionId}`])).rows;
    expect(await alerts()).toMatchObject([{ payload: { text: expect.stringMatching(/Expected: at least [0-9.]+ USDC\. Seen: 0\.0000001 USDC\..*Everyone can still leave/) } }]);
    t.rpc.effect = 60n;
    const held = await outstanding(db.pool, GROUP);
    expect(held).toMatchObject([{ executionId: first.executionId, seenAtoms: "1", asset: "USDC" }]);
    await lift(db.pool, { groupId: GROUP, executionIds: [first.executionId], operator: "FIXTURE operator", reason: "checked" });
    const next = await t.queue({ action: "ENTER" });
    await t.make().tick();
    expect(await t.row(next.executionId)).toMatchObject({ state: "RECONCILED", denial_code: null });
  });

  it("tells the group of a move that took money away with a proper minus sign", async () => {
    const t = harness(db);
    const { executionId } = await t.queue({ action: "ENTER" });
    t.rpc.effect = -1n;
    await t.make().tick();
    await t.make().tick();
    const { rows } = await db.pool.query("SELECT payload->>'seen' AS seen FROM chat_events WHERE kind = 'RISK_ALERT' AND client_key = $1", [`agent-held:${executionId}`]);
    expect(rows).toEqual([{ seen: "-0.0000001 USDC" }]);
  });

  it("a denied simulation ends the row without a signature", async () => {
    const t = harness(db);
    const { executionId } = await t.queue();
    t.rpc.simulationError = "HostError: FIXTURE";
    const failing = t.make();
    await failing.process(executionId);
    expect(await t.row(executionId)).toMatchObject({ state: "REJECTED", denial_code: "SIMULATION_FAILED", signed_xdr: null });
  });

  /** A row whose send was lost and which only its nonce then confirmed: there is no receipt for it. */
  async function confirmedByNonce(t: ReturnType<typeof harness>) {
    const { executionId, plan } = await t.queue();
    t.rpc.send = "DROP";
    await t.make().process(executionId);
    await db.pool.query("UPDATE executions SET state = 'CONFIRMED', denial_code = 'CONFIRMED_BY_NONCE' WHERE id = $1 AND state = 'UNKNOWN'", [executionId]);
    const row = await t.row(executionId);
    expect(row.denial_code).toBe("CONFIRMED_BY_NONCE");
    return { executionId, nonce: plan.nonce, hash: row.tx_hash as string, updatedAt: row.updated_at as Date };
  }

  it("rows whose receipt cannot be read do not keep a newer one from being looked at", async () => {
    const t = harness(db);
    const rows = [await confirmedByNonce(t), await confirmedByNonce(t), await confirmedByNonce(t)];
    const newest = rows[2]!;
    t.rpc.included.add(newest.hash);
    t.rpc.usedNonces.add(newest.nonce);
    // Room for two a pass: the third gets its turn on the next one.
    await t.make().tick(2);
    await t.make().tick(2);
    expect(await t.row(newest.executionId)).toMatchObject({ state: "RECONCILED", denial_code: null });
    for (const old of rows.slice(0, 2)) {
      // Looking changes neither the outcome nor the time the seven days are counted from.
      expect(await t.row(old.executionId)).toMatchObject({ state: "CONFIRMED", denial_code: "CONFIRMED_BY_NONCE", updated_at: old.updatedAt });
    }
  });

  const spent = async () => {
    const [group, global] = await Promise.all([readUsage(db.pool, "ACCOUNT", `agent:${GROUP}`), readUsage(db.pool, "GLOBAL", "agent")]);
    expect(group).toEqual(global);
    return global;
  };

  /** A send that was lost, past its time bound, on a node that no longer holds the ledgers since it was made. */
  async function unreadable(t: ReturnType<typeof harness>, used: boolean) {
    await db.pool.query("DELETE FROM sponsor_usage");
    const { executionId, plan } = await t.queue();
    t.rpc.send = "DROP";
    await t.make().process(executionId);
    const held = await spent();
    expect(held.feeStroops).toBeGreaterThan(0n);
    t.rpc.oldestCloseTime = t.rpc.now + 1;
    if (used) t.rpc.usedNonces.add(plan.nonce);
    later(t, 200);
    await t.make().process(executionId);
    return { executionId, held, hash: (await t.row(executionId)).tx_hash as string };
  }

  it("confirmed by its nonce, the fee stays reserved until the receipt is read, and is then counted once", async () => {
    const t = harness(db);
    const { executionId, held, hash } = await unreadable(t, true);
    expect(await t.row(executionId)).toMatchObject({ state: "CONFIRMED", denial_code: "CONFIRMED_BY_NONCE" });
    expect(await spent()).toEqual(held);
    await t.make().tick();
    expect(await spent()).toEqual(held);
    t.rpc.included.add(hash);
    // Two readers at once: the one that loses the row is refused, and the fee is counted by the other alone.
    await Promise.allSettled([t.make().process(executionId), t.make().process(executionId)]);
    await t.make().tick();
    expect(await t.row(executionId)).toMatchObject({ state: "RECONCILED" });
    expect(await spent()).toEqual({ feeStroops: 3000n, operations: held.operations });
  });

  it("a receipt that is never read leaves the whole reservation counted", async () => {
    const t = harness(db);
    const { executionId, held } = await unreadable(t, true);
    await db.pool.query("UPDATE executions SET updated_at = now() - interval '8 days' WHERE id = $1", [executionId]);
    await t.make().tick();
    expect(await t.row(executionId)).toMatchObject({ denial_code: "RECEIPT_NEVER_CHECKED" });
    expect(await spent()).toEqual(held);
  });

  it("an unused nonce without a receipt says nothing about a fee, so the reservation stays", async () => {
    const t = harness(db);
    const { executionId, held } = await unreadable(t, false);
    expect(await t.row(executionId)).toMatchObject({ state: "FAILED", denial_code: "EXPIRED_NONCE_UNUSED" });
    expect(await spent()).toEqual(held);
  });

  it("after seven days a row without a receipt is marked as never checked, and said so", async () => {
    const t = harness(db);
    const old = await confirmedByNonce(t);
    await db.pool.query("UPDATE executions SET updated_at = now() - interval '8 days' WHERE id = $1", [old.executionId]);
    await t.make().tick();
    await t.make().tick();
    expect(await t.row(old.executionId)).toMatchObject({ state: "CONFIRMED", denial_code: "RECEIPT_NEVER_CHECKED" });
    expect((await t.row(old.executionId)).effect.observed).toBeUndefined();
    expect(t.logs.filter((line) => line.includes(old.executionId))).toEqual([`execution ${old.executionId} effect never checked RECEIPT_NEVER_CHECKED`]);
  });
});
