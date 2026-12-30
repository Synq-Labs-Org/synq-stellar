/**
 * TESTNET. The real execution processor against the released contracts, with the fault proxy between it and the RPC.
 * Every scenario submits real supplies: SYNC_UPSTREAM_SEND=yes, after setup.ts outage.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPipeline, EstimateUnavailable, keypairAuthSigner, keypairEnvelopeSigner, type ActionRequest } from "../../../packages/chain-stellar/src/index.ts";
import { Refusal } from "../../../packages/domain/src/index.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { nonceKey } from "../../../workers/execution/src/chain.ts";
import { createProcessor, type ProcessorConfig } from "../../../workers/execution/src/processor.ts";
import { ticketScVal } from "../../../workers/execution/src/ticket-call.ts";
import { facts, group, hasGroup, key, node, planOn, seedRows, SEND, sleep, spentOf, UNIT, writeEvidence, type Group } from "./lib.ts";
import { rpcProxy, type Call } from "./proxy.ts";
import { queueSupply } from "./queue.ts";

const AMOUNT = 10n * UNIT;
const SETTLED = ["RECONCILED", "FAILED", "REJECTED"];
const COMMAND = "SYNC_UPSTREAM_SEND=yes pnpm exec vitest run tests/integration/outage-upstream/outage.upstream --maxWorkers=1";

describe.skipIf(!SEND || !hasGroup("outage"))("outage in front of the real contracts", () => {
  let g: Group;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  let spentAtStart: bigint;
  const landed: string[] = [];
  const observed: Record<string, unknown> = {};
  const logs: string[] = [];

  const processor = (over: Partial<ProcessorConfig> = {}) => createProcessor({
    pool: db.pool, client: proxy.client(), deployment: g.contracts, agent: key("agent-outage"), source: key("source-outage"),
    maxFeeStroops: 10_000_000n, log: (line) => logs.push(line), ...over,
  });
  const row = async (id: string) => (await db.pool.query("SELECT state, denial_code, tx_hash FROM executions WHERE id = $1", [id])).rows[0] as { state: string; denial_code: string | null; tx_hash: string | null };
  const drain = async (p: ReturnType<typeof processor>, ids: string[]) => {
    for (let i = 0; i < 40; i++) {
      await p.tick();
      const rows = await Promise.all(ids.map(row));
      if (rows.every((r) => SETTLED.includes(r.state) || r.denial_code === "CONFIRMED_BY_NONCE")) return rows;
      await sleep(2000);
    }
    throw new Error(`not drained: ${JSON.stringify(await Promise.all(ids.map(row)))}`);
  };
  const sentTimes = (hash: string) => proxy.sends().filter((h) => h === hash).length;
  const onChain = async (hash: string) => (await node.getTransaction(hash)).status;

  beforeAll(async () => {
    g = group("outage");
    db = await temporaryDatabase();
    await seedRows(db.pool, g);
    proxy = await rpcProxy();
    spentAtStart = await spentOf(g);
  }, 60_000);
  afterAll(async () => { await proxy.close(); await db.drop(); });

  it("holds a backlog while the RPC is out and drains it once", async () => {
    const queued = [await queueSupply(db.pool, g, AMOUNT), await queueSupply(db.pool, g, AMOUNT), await queueSupply(db.pool, g, AMOUNT)];
    const ids = queued.map((q) => q.executionId);
    const p = processor();
    for (const fault of ["500", "429", "hang"] as const) {
      proxy.state.fault = () => fault;
      await p.tick();
      expect((await Promise.all(ids.map(row))).map((r) => [r.state, r.tx_hash])).toEqual(ids.map(() => ["PROPOSED", null]));
    }
    expect(proxy.sends()).toEqual([]);
    proxy.heal();
    const rows = await drain(p, ids);
    expect(rows.map((r) => r.state)).toEqual(["RECONCILED", "RECONCILED", "RECONCILED"]);
    for (const r of rows) expect(sentTimes(r.tx_hash!)).toBe(1);
    landed.push(...rows.map((r) => r.tx_hash!));
    observed.backlog = { queued: 3, sentWhileOut: 0, settled: rows };
  }, 600_000);

  it("pauses behind a send whose answer was lost, then finds it by hash", async () => {
    const first = await queueSupply(db.pool, g, AMOUNT);
    const second = await queueSupply(db.pool, g, AMOUNT);
    const p = processor();
    proxy.state.fault = (c) => (c.method === "sendTransaction" ? "hang-after" : c.method === "getTransaction" ? "429" : undefined);
    await p.process(first.executionId).catch(() => {});
    const uncertain = await row(first.executionId);
    expect(uncertain.state).toBe("UNKNOWN");
    await expect(p.process(second.executionId)).rejects.toThrow();
    expect((await row(second.executionId)).tx_hash).toBeNull();
    proxy.heal();
    const rows = await drain(p, [first.executionId, second.executionId]);
    expect(rows.map((r) => r.state)).toEqual(["RECONCILED", "RECONCILED"]);
    expect(rows[0]!.tx_hash).toBe(uncertain.tx_hash);
    for (const r of rows) expect(sentTimes(r.tx_hash!)).toBe(1);
    landed.push(...rows.map((r) => r.tx_hash!));
    observed.lostAnswer = { uncertain, settled: rows };
  }, 600_000);

  it("does not record a failure on the word of a node that lags, and settles when it catches up", async () => {
    const item = await queueSupply(db.pool, g, AMOUNT);
    const nonce = nonceKey(g.contracts.authority, g.agent, (item.plan as { nonce: string }).nonce).toXdr("base64");
    const stale = {
      getLatestLedger: await proxy.answer("getLatestLedger"),
      getTransaction: await proxy.answer("getTransaction", { hash: randomBytes(32).toString("hex") }),
      getLedgerEntries: await proxy.answer("getLedgerEntries", { keys: [nonce] }),
    };
    const lagging = (c: Call) => {
      if (c.method === "getLatestLedger") return stale.getLatestLedger;
      if (c.method === "getTransaction") return { ...stale.getTransaction, txHash: c.params.hash };
      if (c.method === "getLedgerEntries" && (c.params.keys as string[]).includes(nonce)) return stale.getLedgerEntries;
      return undefined;
    };
    const p = processor({ maxTtlSeconds: 30 });
    proxy.state.fault = (c) => {
      if (c.method !== "sendTransaction") return undefined;
      proxy.state.replace = lagging;
      return "hang-after";
    };
    await p.process(item.executionId);
    await sleep(40_000);
    await p.tick();
    await p.tick();
    const behind = await row(item.executionId);
    expect(behind.state).toBe("UNKNOWN");
    proxy.heal();
    const [settled] = await drain(p, [item.executionId]);
    expect(settled!.state).toBe("RECONCILED");
    expect(sentTimes(settled!.tx_hash!)).toBe(1);
    landed.push(settled!.tx_hash!);
    observed.laggingNode = { whileBehind: behind, after: settled };
  }, 600_000);

  it("closes on the chain's nonce when only the hash lookup disagrees", async () => {
    const item = await queueSupply(db.pool, g, AMOUNT);
    const absent = await proxy.answer("getTransaction", { hash: randomBytes(32).toString("hex") });
    const p = processor({ maxTtlSeconds: 30 });
    proxy.state.fault = (c) => {
      if (c.method !== "sendTransaction") return undefined;
      proxy.state.replace = (x) => (x.method === "getTransaction" ? { ...absent, txHash: x.params.hash } : undefined);
      return "hang-after";
    };
    await p.process(item.executionId);
    await sleep(40_000);
    await p.tick();
    const split = await row(item.executionId);
    expect([split.state, split.denial_code]).toEqual(["CONFIRMED", "CONFIRMED_BY_NONCE"]);
    expect(sentTimes(split.tx_hash!)).toBe(1);
    proxy.heal();
    landed.push(split.tx_hash!);
    // Once the RPC answers truthfully again, the action's effect is checked like any other.
    await p.tick();
    await p.tick();
    await p.process(item.executionId);
    const later = (await db.pool.query("SELECT state, denial_code, effect FROM executions WHERE id = $1", [item.executionId])).rows[0] as { state: string; denial_code: string | null; effect: unknown };
    expect([later.state, later.denial_code]).toEqual(["RECONCILED", null]);
    expect(sentTimes(split.tx_hash!)).toBe(1);
    observed.divergence = { atClose: split, afterRpcHealed: { ...later, networkStatus: await onChain(split.tx_hash!) } };
  }, 600_000);

  it("fails a send that never arrived only after its time bound, then drains the queue behind it", async () => {
    const lost = await queueSupply(db.pool, g, AMOUNT);
    const behind = await queueSupply(db.pool, g, AMOUNT);
    const p = processor({ maxTtlSeconds: 30 });
    proxy.state.fault = (c) => (c.method === "sendTransaction" ? "hang" : undefined);
    await p.process(lost.executionId);
    const uncertain = await row(lost.executionId);
    expect(uncertain.state).toBe("UNKNOWN");
    await p.process(behind.executionId).catch(() => {});
    expect((await row(behind.executionId)).tx_hash).toBeNull();
    proxy.heal();
    await sleep(40_000);
    const rows = await drain(processor(), [lost.executionId, behind.executionId]);
    expect(rows.map((r) => r.state)).toEqual(["FAILED", "RECONCILED"]);
    expect(await onChain(uncertain.tx_hash!)).toBe("NOT_FOUND");
    expect(sentTimes(uncertain.tx_hash!)).toBe(1);
    landed.push(rows[1]!.tx_hash!);
    observed.neverArrived = { uncertain, settled: rows };
  }, 600_000);

  it("keeps the lane free while estimating, so another action lands, and sends nothing without an estimate", async () => {
    const agent = key("agent-outage");
    const source = key("source-outage");
    const requestFor = async (): Promise<ActionRequest> => {
      const { plan, decision } = await planOn(g, AMOUNT);
      expect(decision.verdict).toBe("ALLOW");
      const call = { contract: g.contracts.vault, fn: "execute", args: [ticketScVal((decision as { ticket: Parameters<typeof ticketScVal>[0] }).ticket)] };
      return {
        actionKey: `upstream-estimate:${(plan as { nonce: string }).nonce}`, kind: "UPSTREAM_ESTIMATE", source: source.publicKey(), call,
        auth: [{ address: agent.publicKey(), invocation: call }], maxFeeStroops: 10_000_000n,
      };
    };
    const [stuck, other] = [await requestFor(), await requestFor()];
    let entered!: () => void;
    let release!: () => void;
    const estimating = new Promise<void>((done) => { entered = done; });
    const held = new Promise<void>((done) => { release = done; });
    const pipeline = createPipeline({
      client: proxy.client(), store: createExecutionStore(db.pool), envelopeSigner: keypairEnvelopeSigner(source), authSigners: [keypairAuthSigner(agent)],
      localEstimate: {
        estimator: async () => { entered(); await held; throw new Refusal("ESTIMATOR_TIMEOUT"); }, wasmHashOf: () => g.release.vault,
        resourceFeeStroops: 5_000_000n, inclusionFeeStroops: 100_000n,
      },
    });
    const stateOf = async (r: ActionRequest) => (await db.pool.query("SELECT state, tx_hash FROM executions WHERE action_key = $1", [r.actionKey])).rows[0] as { state: string; tx_hash: string | null };
    const before = proxy.sends().length;
    // The RPC is made to refuse the simulation for its budget, which is what sends the pipeline to the estimator.
    proxy.state.replace = (c) => (c.method === "simulateTransaction" ? { latestLedger: 1, error: "HostError: Error(Budget, ExceededLimit)" } : undefined);
    const refused = expect(pipeline.run(stuck)).rejects.toBeInstanceOf(EstimateUnavailable);
    await estimating;
    proxy.heal();
    // The first action is still inside its estimator. A second one from the same source must get through meanwhile.
    const second = await pipeline.run(other);
    expect(second.state).toBe("CONFIRMED");
    const whileWaiting = await stateOf(stuck);
    expect(SETTLED).not.toContain(whileWaiting.state);
    expect(whileWaiting.tx_hash).toBeNull();
    expect(proxy.sends().slice(before)).toEqual([second.txHash]);
    release();
    await refused;
    expect(proxy.sends().slice(before)).toEqual([second.txHash]);
    const done = await pipeline.run(stuck);
    expect(done.state).toBe("CONFIRMED");
    expect(sentTimes(done.txHash!)).toBe(1);
    landed.push(second.txHash!, done.txHash!);
    observed.estimateUnavailable = { rowWhileEstimating: whileWaiting.state, otherActionMeanwhile: second.state, settled: done.state };
  }, 600_000);

  it("moved exactly what the landed transactions say, and records them", async () => {
    // Vitest runs this step even when an earlier one failed: no record without every scenario.
    expect(Object.keys(observed).sort()).toEqual(["backlog", "divergence", "estimateUnavailable", "laggingNode", "lostAnswer", "neverArrived"]);
    expect(new Set(landed).size).toBe(landed.length);
    expect(await spentOf(g) - spentAtStart).toBe(AMOUNT * BigInt(landed.length));
    writeEvidence("P15", "rpc-outage", {
      case: "P15-T05", contracts: g.contracts, wasmHashes: g.release, agent: g.agent, sourceAccount: g.source,
      members: "plain testnet keypairs, not smart accounts",
      faults: "injected by a local proxy in front of the public testnet RPC (lost, delayed, refused and replayed stale answers from one provider); local Postgres",
      covers: "RPC outage, lost answers, a lagging node and an unavailable estimator, against the released contracts",
      open: [
        "P15-T05: attestation outage is not part of this record (see attestation-outage.json)",
        "P15-T05: divergence between two RPC providers is not part of this record (see divergence.json)",
        "P15-T05: a killed worker process is not part of this record (see worker-kill.json)",
      ],
      expected: "uncertain work stays open and paused, the backlog drains afterwards, nothing is sent twice", observed,
      command: COMMAND, amountPerSupplyAtoms: AMOUNT, transactions: await Promise.all(landed.map((hash, i) => facts(`supply-${i + 1}`, hash))),
    });
  }, 600_000);
});
