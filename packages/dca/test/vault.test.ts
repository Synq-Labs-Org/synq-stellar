/**
 * The group-vault ports over the real kernel, outbox and execution worker on real Postgres. The chain is the worker's
 * LOCAL_UNIT fixture RPC and the facts are kernel fixtures; nothing here is a network or evidence of one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Checkpoint } from "@sync-stellar/chain-stellar";
import { migrateDca, readSlots, readSchedule, createSchedule } from "../src/store.ts";
import { runSlot, type DcaDeps, type SlotAction } from "../src/runner.ts";
import { slotActionKey, slotNonce, type DcaSchedule } from "../src/schedule.ts";
import { createVaultPorts, type VaultFacts } from "../src/vault.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { createProcessor } from "../../../workers/execution/src/processor.ts";
import { ASSET, CONTRACTS, hex, Keypair, NETWORK_ID, POOL as VENUE, VaultRpc } from "../../../workers/execution/test/fixtures.ts";
import { mandate, rootLease, snapshot, vaultState } from "../../kernel/test/fixtures.ts";

const GROUP = "00000000-0000-4000-8000-000000000021";
const agent = Keypair.random(), source = Keypair.random();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let rpc: VaultRpc;
let count = 0;
/** What the kernel is told; the fixture RPC is what the worker reads again. */
let kernelSees: { hash: string; agentRevoked: boolean };

beforeAll(async () => {
  db = await temporaryDatabase();
  const user = "00000000-0000-4000-8000-000000000020";
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [user, NETWORK_ID]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'dca vault test', $3)", [GROUP, "6".repeat(64), user]);
  await migrateDca(db.pool);
});
afterAll(() => db.drop());
beforeEach(async () => {
  rpc = new VaultRpc(agent.publicKey(), NETWORK_ID);
  kernelSees = { hash: hex("3"), agentRevoked: false };
  await db.pool.query("DELETE FROM executions");
});

function facts(): VaultFacts {
  const t = BigInt(rpc.now);
  const m = mandate({
    networkId: NETWORK_ID, vault: CONTRACTS.vault, authority: CONTRACTS.authority, asset: ASSET, agent: agent.publicKey(),
    pools: [{ pool: VENUE, wasmHash: hex("2"), maxExposureBps: 8_000 }], agentExpiresAt: t + 90_000n, expiresAt: t + 90_000n,
  });
  const decision = snapshot({
    networkId: NETWORK_ID, expiresAt: t + 300n, ledgerFrom: rpc.ledger, ledgerTo: rpc.ledger,
    oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: t }, pools: [{ pool: VENUE, wasmHash: hex("2"), kind: "VENUE" }],
  });
  return {
    mandate: { ...m, hash: kernelSees.hash, agentRevoked: kernelSees.agentRevoked },
    vault: vaultState({ networkId: NETWORK_ID, vault: CONTRACTS.vault }),
    lease: [rootLease({ holder: agent.publicKey(), pools: [VENUE], actions: 255, mandateHash: kernelSees.hash, expiresAt: t + 90_000n })],
    snapshot: decision, now: { time: t, ledger: rpc.ledger },
    record: { id: decision.hash, schemaVersion: 1, ledgerFrom: rpc.ledger, ledgerTo: rpc.ledger, quality: "OK", body: { fixture: true } },
  };
}

function ports(checkpoint?: (point: Checkpoint) => void) {
  const processor = createProcessor({
    pool: db.pool, client: rpc.client(), deployment: CONTRACTS, agent, source, maxFeeStroops: 1_000_000n,
    poll: { attempts: 1, intervalMs: 1 }, ...(checkpoint ? { checkpoint } : {}),
  });
  return createVaultPorts({
    pool: db.pool, agent: agent.publicKey(), source: source.publicKey(),
    mandate: async () => facts().mandate, facts: async () => facts(),
    quote: async (s) => ({ amount: s.amountPerSlot, minOut: 200n, minEffect: 59n }),
    process: (id) => processor.process(id),
    received: async () => 240n,
  });
}

async function scheduled(over: Partial<DcaSchedule> = {}): Promise<DcaSchedule> {
  const schedule: DcaSchedule = {
    id: `vault-${count++}`, groupId: GROUP, networkId: NETWORK_ID, vault: CONTRACTS.vault, venue: VENUE, mandateHash: hex("3"), epoch: 1,
    startAt: rpc.now, periodSecs: 3600, windowSecs: 600, slots: 1, amountPerSlot: 60n, budget: 60n, maxSlippageBps: 50, maxImpactBps: 100, ...over,
  };
  await createSchedule(db.pool, schedule);
  return schedule;
}
const deps = (checkpoint?: (point: Checkpoint) => void): DcaDeps => ({ pool: db.pool, ports: ports(checkpoint), now: () => rpc.now });
const rows = async () => (await db.pool.query<{ action_key: string; state: string; tx_hash: string | null; denial_code: string | null }>(
  "SELECT action_key, state, tx_hash, denial_code FROM executions")).rows;
const action = (s: DcaSchedule): SlotAction => ({
  amount: 60n, minOut: 200n, minEffect: 59n, deadline: rpc.now + 600, actionKey: slotActionKey(s, 0), nonce: slotNonce(s, 0),
  groupId: s.groupId, vault: s.vault, venue: s.venue, mandateHash: s.mandateHash, epoch: s.epoch,
});
const die = (at: Checkpoint) => (point: Checkpoint) => { if (point === at) throw new Error(`killed ${at}`); };

describe("dca through the group vault", () => {
  it("queues one kernel-allowed ENTER with the slot's nonce and fills it once", async () => {
    const s = await scheduled();
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ settled: true, state: "FILLED" });
    const [row] = await rows();
    const plan = (await db.pool.query<{ body: Record<string, string>; decision: string }>("SELECT body, decision FROM plans p JOIN executions e ON e.plan_id = p.id")).rows[0]!;
    expect(plan).toMatchObject({ decision: "ALLOW", body: { action: "ENTER", pool: VENUE, amount: "60", minEffect: "59", nonce: slotNonce(s, 0), mandateHash: hex("3") } });
    expect(row).toMatchObject({ state: "RECONCILED" });
    expect(await ports().submit(action(s))).toEqual({ state: "FILLED", txHash: row!.tx_hash, received: 240n });
    expect(rpc.sent).toHaveLength(1);
  });

  it("concurrent submits of one slot make one row and one send", async () => {
    const s = await scheduled();
    const p = ports();
    await Promise.allSettled([p.submit(action(s)), p.submit(action(s)), p.submit(action(s))]);
    expect(await p.submit(action(s))).toMatchObject({ state: "FILLED" });
    expect(await rows()).toHaveLength(1);
    expect(rpc.sent).toHaveLength(1);
  });

  it.each(["after_persist", "after_send", "after_confirm"] as const)("restarts after a death %s: one action key, one send", async (at) => {
    const s = await scheduled();
    await expect(runSlot(deps(die(at)), s.id, 0)).rejects.toThrow(`killed ${at}`);
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "FILLED" });
    expect(await rows()).toHaveLength(1);
    expect(rpc.sent).toHaveLength(1);
  });

  it("a stale mandate queues nothing, and the worker refuses one that changed after queueing", async () => {
    const s = await scheduled();
    kernelSees.hash = hex("a");
    expect(await ports().submit(action(s))).toEqual({ state: "FAILED", txHash: null, reason: "MANDATE_HASH_MISMATCH" });
    expect(await rows()).toHaveLength(0);
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "SKIPPED", reason: "MANDATE_CHANGED" });
    expect((await readSchedule(db.pool, s.id)).status).toBe("CANCELLED");

    kernelSees.hash = hex("3");
    const later = await scheduled();
    rpc.mandateNow.hash = hex("a");
    expect(await ports().submit(action(later))).toMatchObject({ state: "FAILED", reason: "MANDATE_HASH_MISMATCH" });
    expect((await rows())[0]).toMatchObject({ state: "REJECTED" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a revoked agent gets no trade from the kernel or from the worker", async () => {
    const s = await scheduled();
    kernelSees.agentRevoked = true;
    expect(await ports().submit(action(s))).toMatchObject({ state: "FAILED", reason: "AGENT_REVOKED" });
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "SKIPPED", reason: "AGENT_REVOKED" });
    kernelSees.agentRevoked = false;
    const later = await scheduled();
    rpc.mandateNow.agent_revoked = true;
    expect(await ports().submit(action(later))).toMatchObject({ state: "FAILED", reason: "AGENT_REVOKED" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a price that moved past the minimum is refused at simulation and never sent", async () => {
    const s = await scheduled();
    rpc.simulationError = "HostError: Error(Contract, #332)";
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ settled: true, state: "FAILED" });
    expect((await rows())[0]).toMatchObject({ state: "REJECTED" });
    expect((await readSlots(db.pool, s.id))[0]).toMatchObject({ state: "FAILED", received: null });
    expect(rpc.sent).toHaveLength(0);
  });

  it("an on-chain failure is a failed slot; an effect below the minimum is never reported as a fill", async () => {
    const s = await scheduled();
    rpc.outcome = "FAILED";
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "FAILED" });
    rpc.outcome = "SUCCESS";
    rpc.effect = 58n;
    const low = await scheduled();
    expect(await runSlot(deps(), low.id, 0)).toMatchObject({ settled: false, state: "PENDING" });
    expect(await runSlot(deps(), low.id, 0)).toMatchObject({ settled: false });
    expect(rpc.sent).toHaveLength(2);
  });

  it("drops a queued row that was never sent, and never reports a used nonce as unfilled", async () => {
    const s = await scheduled();
    await expect(ports(die("before_sign")).submit(action(s))).rejects.toThrow("killed");
    expect(await ports().find(action(s).actionKey)).toMatchObject({ state: "PENDING", unsent: true });
    expect(await ports().drop(action(s).actionKey, "CANCELLED")).toMatchObject({ state: "FAILED", reason: "CANCELLED" });
    const lost = await scheduled();
    const base = facts();
    const used = createVaultPorts({
      pool: db.pool, agent: agent.publicKey(), source: source.publicKey(), mandate: async () => base.mandate,
      facts: async () => ({ ...base, vault: { ...base.vault, usedNonces: [slotNonce(lost, 0)] } }),
      quote: async () => ({ amount: 60n, minOut: 200n, minEffect: 59n }), process: async () => {}, received: async () => null,
    });
    expect(await used.submit(action(lost))).toEqual({ state: "PENDING", txHash: null });
    expect(rpc.sent).toHaveLength(0);
  });
});
