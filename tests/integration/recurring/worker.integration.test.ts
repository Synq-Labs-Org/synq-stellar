/**
 * The worker side of a recurring buy: DCA runner, vault ports, kernel, outbox and execution processor on real Postgres,
 * and one run through Temporal. LOCAL_UNIT: the chain is the worker's fixture RPC and the facts are kernel fixtures.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Checkpoint } from "../../../packages/chain-stellar/src/index.ts";
import { runSlot, planNext, type DcaDeps } from "../../../packages/dca/src/runner.ts";
import type { VaultFacts } from "../../../packages/dca/src/vault.ts";
import { readSchedule, readSlots } from "../../../packages/dca/src/store.ts";
import { createSchedule } from "../../../packages/dca/src/store.ts";
import type { DcaSchedule } from "../../../packages/dca/src/schedule.ts";
import { mandate, rootLease, snapshot, vaultState } from "../../../packages/kernel/test/fixtures.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createProcessor } from "../../../workers/execution/src/processor.ts";
import { boundedOrder, recurringPorts, runRecurring, scheduledBuys } from "../../../workers/execution/src/recurring.ts";
import { ASSET, CONTRACTS, hex, Keypair, NETWORK_ID, POOL as VENUE, VaultRpc } from "../../../workers/execution/test/fixtures.ts";
import { venue as venueConfig } from "./fixtures.ts";

const agent = Keypair.random(), source = Keypair.random();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let rpc: VaultRpc;
let paused: boolean;
let groupId: string;
const users = [randomUUID(), randomUUID()].sort();

beforeAll(async () => {
  db = await temporaryDatabase();
  for (const id of users) await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [id, NETWORK_ID]);
}, 60_000);
afterAll(() => db.drop());

beforeEach(async () => {
  rpc = new VaultRpc(agent.publicKey(), NETWORK_ID);
  paused = false;
  await db.pool.query("DELETE FROM executions");
  groupId = randomUUID();
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'fixture',$3)",
    [groupId, (randomUUID() + randomUUID()).replaceAll("-", ""), users[0]]);
  for (const id of users) await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [groupId, id]);
});

const chainMandate = (t: bigint) => ({
  ...mandate({
    networkId: NETWORK_ID, vault: CONTRACTS.vault, authority: CONTRACTS.authority, asset: ASSET, agent: agent.publicKey(),
    pools: [{ pool: VENUE, wasmHash: hex("2"), maxExposureBps: 8_000 }], agentExpiresAt: t + 90_000n, expiresAt: t + 90_000n,
  }),
  paused,
});

function facts(): VaultFacts {
  const t = BigInt(rpc.now);
  const decision = snapshot({
    networkId: NETWORK_ID, expiresAt: t + 300n, ledgerFrom: rpc.ledger, ledgerTo: rpc.ledger,
    oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: t }, pools: [{ pool: VENUE, wasmHash: hex("2"), kind: "VENUE" }],
  });
  return {
    mandate: chainMandate(t), vault: vaultState({ networkId: NETWORK_ID, vault: CONTRACTS.vault }),
    lease: [rootLease({ holder: agent.publicKey(), pools: [VENUE], actions: 255, expiresAt: t + 90_000n })],
    snapshot: decision, now: { time: t, ledger: rpc.ledger },
    record: { id: decision.hash, schemaVersion: 1, ledgerFrom: rpc.ledger, ledgerTo: rpc.ledger, quality: "OK", body: { fixture: true } },
  };
}

function ports(checkpoint?: (point: Checkpoint) => void) {
  const processor = createProcessor({
    pool: db.pool, client: rpc.client(), deployment: CONTRACTS, agent, source, maxFeeStroops: 1_000_000n,
    poll: { attempts: 1, intervalMs: 1 }, ...(checkpoint ? { checkpoint } : {}),
  });
  return recurringPorts({
    pool: db.pool, agent: agent.publicKey(), source: source.publicKey(), process: (id) => processor.process(id),
    reads: {
      mandate: async () => chainMandate(BigInt(rpc.now)), facts: async () => facts(),
      quote: async (s) => ({ amount: s.amountPerSlot, minOut: 200n, minEffect: 59n }), received: async () => 240n,
    },
  });
}

/** An approved recurring buy, as the API leaves it. */
async function approved(over: Partial<DcaSchedule> = {}): Promise<DcaSchedule> {
  const id = randomUUID();
  await db.pool.query("INSERT INTO recurring_buys (id, group_id, proposed_by, terms, terms_hash, status) VALUES ($1,$2,$3,$4,$5,'ACTIVE')",
    [id, groupId, users[0], JSON.stringify({ members: users }), hex("8")]);
  const schedule: DcaSchedule = {
    id, groupId, networkId: NETWORK_ID, vault: CONTRACTS.vault, venue: VENUE, mandateHash: hex("3"), epoch: 1,
    startAt: rpc.now, periodSecs: 3600, windowSecs: 600, slots: 2, amountPerSlot: 60n, budget: 120n, maxSlippageBps: 50, maxImpactBps: 50, ...over,
  };
  await createSchedule(db.pool, schedule);
  return schedule;
}
const stopBuy = async (id: string) => {
  await db.pool.query("UPDATE recurring_buys SET status = 'STOPPED' WHERE id = $1", [id]);
  await db.pool.query("UPDATE dca_schedules SET status = 'CANCELLED', reason = 'STOPPED_BY_MEMBER' WHERE id = $1", [id]);
};
const deps = (checkpoint?: (point: Checkpoint | "after_claim" | "after_submit") => void): DcaDeps =>
  ({ pool: db.pool, ports: ports(checkpoint), now: () => rpc.now, ...(checkpoint ? { checkpoint } : {}) });
const die = (at: string) => (point: string) => { if (point === at) throw new Error(`killed ${at}`); };
const rows = async () => (await db.pool.query<{ state: string; denial_code: string | null }>("SELECT state, denial_code FROM executions")).rows;

describe("a recurring buy in the worker", () => {
  it.each([["after_claim", "after_send"], ["after_send", "after_submit"], ["after_persist", "after_confirm"]])(
    "killed twice in one slot (%s, %s): one transaction", async (first, second) => {
      const s = await approved();
      await expect(runSlot(deps(die(first)), s.id, 0)).rejects.toThrow(`killed ${first}`);
      await expect(runSlot(deps(die(second)), s.id, 0)).rejects.toThrow(`killed ${second}`);
      expect(await runSlot(deps(), s.id, 0)).toMatchObject({ settled: true, state: "FILLED" });
      expect(rpc.sent).toHaveLength(1);
      expect(await rows()).toHaveLength(1);
    });

  it("a stop during a slot, after the ticket is queued and before it is signed, sends nothing", async () => {
    const s = await approved();
    await expect(runSlot(deps(die("before_sign")), s.id, 0)).rejects.toThrow("killed");
    await stopBuy(s.id);
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "FAILED", reason: "STOPPED_BY_MEMBER" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a stop between the runner's check and the signature is caught by the processor", async () => {
    const s = await approved();
    const real = ports();
    const racing: DcaDeps = { pool: db.pool, now: () => rpc.now, ports: { ...real, submit: async (a) => { await stopBuy(s.id); return real.submit(a); } } };
    expect(await runSlot(racing, s.id, 0)).toMatchObject({ state: "FAILED", reason: "STOPPED_BY_MEMBER" });
    expect((await rows())[0]).toMatchObject({ state: "REJECTED", denial_code: "STOPPED_BY_MEMBER" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a stop after the send is looked up by hash, and no later purchase is made", async () => {
    const s = await approved();
    await expect(runSlot(deps(die("after_send")), s.id, 0)).rejects.toThrow("killed");
    await stopBuy(s.id);
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "FILLED" });
    rpc.now += 3600;
    expect(await planNext(deps(), s.id)).toMatchObject({ done: true, status: "CANCELLED", reason: "STOPPED_BY_MEMBER" });
    expect(rpc.sent).toHaveLength(1);
  });

  it("a paused mandate stops new purchases, even one already queued", async () => {
    const s = await approved();
    await expect(runSlot(deps(die("before_sign")), s.id, 0)).rejects.toThrow("killed");
    paused = true;
    rpc.mandateNow.paused = true;
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "FAILED", reason: "MANDATE_PAUSED" });
    expect(await readSchedule(db.pool, s.id)).toMatchObject({ status: "CANCELLED", reason: "MANDATE_PAUSED" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("a change of members ends it", async () => {
    const s = await approved();
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, users[1]]);
    expect(await runSlot(deps(), s.id, 0)).toMatchObject({ state: "SKIPPED", reason: "MEMBERS_CHANGED" });
    expect(await readSchedule(db.pool, s.id)).toMatchObject({ status: "CANCELLED", reason: "MEMBERS_CHANGED" });
    expect(rpc.sent).toHaveLength(0);
  });

  it("never makes up a missed purchase", async () => {
    const s = await approved();
    rpc.now += 3600;
    expect(await planNext(deps(), s.id)).toMatchObject({ done: false, slot: 1 });
    expect((await readSlots(db.pool, s.id))[0]).toMatchObject({ slot: 0, state: "SKIPPED", reason: "MISSED" });
  });

  it("asks for a workflow only while there is something to do", async () => {
    const s = await approved();
    expect(await scheduledBuys(db.pool)).toContain(s.id);
    await stopBuy(s.id);
    expect(await scheduledBuys(db.pool)).not.toContain(s.id);
  });

  it("runs an approved buy through Temporal and reports that it is there", async () => {
    await db.pool.query("UPDATE dca_schedules SET status = 'CANCELLED'");
    const s = await approved({ startAt: Math.floor(Date.now() / 1000), slots: 1, budget: 60n });
    rpc.now = s.startAt;
    const address = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
    const running = await runRecurring({
      address, pool: db.pool, agent: agent.publicKey(), venues: [venueConfig], ports: ports(), log: () => {}, taskQueue: `recurring-test-${s.id}`,
    });
    try {
      await expect.poll(async () => (await readSchedule(db.pool, s.id)).status, { timeout: 60_000, interval: 250 }).toBe("COMPLETED");
      expect((await readSlots(db.pool, s.id))[0]).toMatchObject({ state: "FILLED" });
      expect(rpc.sent).toHaveLength(1);
      expect((await db.pool.query("SELECT venue, agent FROM recurring_workers")).rows).toEqual([{ venue: venueConfig.address, agent: agent.publicKey() }]);
    } finally {
      await running.stop();
    }
  }, 90_000);
});

describe("the price bound of a purchase", () => {
  const rate = { num: 1n, den: 4n, rounds: [], ledgerTime: 1_000n };
  const schedule = { amountPerSlot: 10_000_000n, maxSlippageBps: 50, maxImpactBps: 50 } as DcaSchedule;

  it("never accepts less than the oracle's worth less the approved slip", () => {
    // A pool priced exactly at the oracle: what is left is the 0.3% fee and the price impact.
    const order = boundedOrder(VENUE, venueConfig.route, { reserveBase: 10n ** 13n, reserveReceipt: 4n * 10n ** 13n, ledger: 1 }, rate, schedule, 2_000, 1_000);
    expect(order.minOut).toBeGreaterThanOrEqual(39_800_000n);
    expect(order.minEffect).toBe(order.minOut / 4n);
  });

  it("buys nothing when the pool is further from the oracle than that", () => {
    expect(() => boundedOrder(VENUE, venueConfig.route, { reserveBase: 10n ** 13n, reserveReceipt: 39n * 10n ** 12n, ledger: 1 }, rate, schedule, 2_000, 1_000))
      .toThrow(/PRICE/);
  });
});
