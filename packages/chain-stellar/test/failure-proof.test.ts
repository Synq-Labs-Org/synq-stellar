/** LOCAL_UNIT: fixture RPC and in-memory store. What may be recorded as FAILED, and what of an RPC error is kept. */
import { describe, expect, it } from "vitest";
import {
  createChainClient, createPipeline, keypairAuthSigner, keypairEnvelopeSigner, readContract, safeDiagnostic, type ActionRequest, type RpcPort,
} from "../src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, fixtureContract, memoryStore } from "./fixtures.ts";

function setup() {
  const s = depositScenario();
  const rpc = new FixtureRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  const store = memoryStore();
  const port = rpc.asPort();
  /** What the lookup by hash answers, when a test makes the node wrong. */
  const lookup: { answer?: RpcPort["getTransaction"] } = {};
  const client = createChainClient({
    rpcUrl: "https://fixture.invalid",
    server: { ...port, getTransaction: (hash: string) => (lookup.answer ?? port.getTransaction)(hash) },
  });
  const pipeline = createPipeline({
    client, store, envelopeSigner: keypairEnvelopeSigner(s.source), authSigners: [keypairAuthSigner(s.member)], poll: { attempts: 1, intervalMs: 1 },
  });
  const request: ActionRequest = {
    actionKey: "first", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  /** A node that has no record of the transaction, with its latest ledger closing at `closed`. */
  const unaware = (closed: number): RpcPort["getTransaction"] => async (hash) => ({
    ...(await port.getTransaction("00".repeat(32))), txHash: hash, latestLedgerCloseTime: closed,
  });
  return { rpc, pipeline, request, store, lookup, unaware, client };
}

describe("FAILED needs proof", () => {
  it("stays UNKNOWN when the node denies a transaction whose sequence number was used", async () => {
    const t = setup();
    t.rpc.send = "LOSE_RESPONSE";
    const lost = await t.pipeline.run(t.request);
    t.rpc.now += 1000;
    t.lookup.answer = t.unaware(t.rpc.now);
    expect((await t.pipeline.reconcileById(lost.id)).state).toBe("UNKNOWN");
    delete t.lookup.answer;
    expect((await t.pipeline.reconcileById(lost.id)).state).toBe("CONFIRMED");
  });

  it("records FAILED when the time bound has passed and the sequence number is unused", async () => {
    const t = setup();
    t.rpc.send = "DROP";
    const lost = await t.pipeline.run(t.request);
    t.rpc.now += 1000;
    expect(await t.pipeline.reconcileById(lost.id)).toMatchObject({ state: "FAILED", denialCode: "EXPIRED_NOT_INCLUDED" });
  });

  it("does not settle on an answer that is neither success nor failure", async () => {
    const t = setup();
    t.rpc.send = "LOSE_RESPONSE";
    t.lookup.answer = async (hash) => ({
      ...(await t.unaware(t.rpc.now)(hash)), status: "PENDING" as never, ledger: 1, resultXdr: { feeCharged: 1n } as never,
    });
    const lost = await t.pipeline.run(t.request);
    expect((await t.pipeline.reconcileById(lost.id)).state).toBe("UNKNOWN");
  });

  it("does not build the next transaction past an unresolved one while the node that cannot find it lags", async () => {
    const t = setup();
    t.rpc.send = "DROP";
    const lost = await t.pipeline.run(t.request);
    t.rpc.send = "ACCEPT";
    t.rpc.now += 1000;
    t.lookup.answer = t.unaware(t.rpc.now - 1000);
    await expect(t.pipeline.run({ ...t.request, actionKey: "second" })).rejects.toMatchObject({ code: "SEQUENCE_LANE_BUSY" });
    delete t.lookup.answer;
    expect((await t.pipeline.run({ ...t.request, actionKey: "second" })).state).toBe("CONFIRMED");
    expect((await t.store.get(lost.id)).state).toBe("FAILED");
  });
});

describe("RPC error text", () => {
  const raw = "HostError: Error(Auth, InvalidAction)\nEvent log: fn_call __check_auth AAAAsignatureAAAA https://rpc.example/v1/KEY Error(Contract, #12) Error(Contract, SECRETVALUE)";
  const kept = "Error(Auth, InvalidAction) Error(Contract, #12)";

  it("keeps only the host's error names", () => {
    expect(safeDiagnostic(raw)).toBe(kept);
    expect(safeDiagnostic("token abc123")).toBe("unclassified");
  });

  it("is applied to stored simulation failures and refused reads", async () => {
    const t = setup();
    t.rpc.simulationError = raw;
    expect((await t.pipeline.run(t.request)).effect).toEqual({ error: kept });
    await expect(readContract(t.client, fixtureContract("vault"), "x")).rejects.toMatchObject({ detail: { error: kept } });
  });
});
