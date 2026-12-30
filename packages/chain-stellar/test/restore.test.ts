/** LOCAL_UNIT: archived entries against the fixture RPC. The live proof is under evidence/safety-alerts. */
import { describe, expect, it, vi } from "vitest";
import { rpc as sdkRpc, SorobanDataBuilder, StrKey, type Transaction } from "@stellar/stellar-sdk";
import { stillArchived } from "../src/restore.ts";
import {
  createPipeline, keypairAuthSigner, keypairEnvelopeSigner, restoreBatches, type ActionRequest, type RpcPort,
} from "../src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, fixtureContract, Address, memoryStore, xdr } from "./fixtures.ts";

const key = (n: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(fixtureContract("account")).toScAddress(), key: xdr.ScVal.scvU32(n), durability: xdr.ContractDataDurability.persistent }));

/** Entries 0 and 1 are archived until a restore that lists them is included. */
class SleepingRpc extends FixtureRpc {
  asleep = [key(0), key(1)];
  /** How the node says so: in the call's own list, or with a restore preamble. */
  answer: "LISTED" | "PREAMBLE" = "LISTED";
  /** Declared by the call while entries are archived. */
  writeBytes = 1000;
  restoreFee = "700";
  /** Whether the call itself touches the sleeping entries. A payment that carries a restore does not. */
  touches = true;
  operations: string[] = [];
  envelopes: Transaction[] = [];
  private pending = new Map<string, string[]>();

  private data(fee: string, keys: xdr.LedgerKey[], listed: boolean) {
    const data = new SorobanDataBuilder().setReadWrite(keys).setResources(1000, 100, listed ? this.writeBytes : 100).setResourceFee(BigInt(fee)).build();
    if (!listed || !keys.length) return new SorobanDataBuilder(data);
    return new SorobanDataBuilder(new xdr.SorobanTransactionData({
      resources: data.resources, resourceFee: data.resourceFee,
      ext: xdr.SorobanTransactionDataExt.resourceExt(new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: keys.map((_, i) => i) })),
    }));
  }

  override asPort(): RpcPort {
    const base = super.asPort();
    const limit = (fields: Record<string, number>, name: string) => ({ val: { configSetting: { [name]: fields } } });
    return {
      ...base,
      simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
        if (tx.operations[0]?.type === "restoreFootprint") {
          const envelope = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
          const keys = [...envelope.v1.tx.ext.sorobanData.resources.footprint.readWrite];
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: this.restoreFee, transactionData: this.data(this.restoreFee, keys, false) };
        }
        const found = await base.simulateTransaction(tx, resources, mode) as sdkRpc.Api.SimulateTransactionSuccessResponse;
        if (!this.asleep.length || !this.touches) return found;
        if (this.answer === "PREAMBLE") return { ...found, restorePreamble: { minResourceFee: "1", transactionData: this.data("1", this.asleep, false) } };
        return { ...found, transactionData: this.data(this.minResourceFee, this.asleep, true) };
      }) as RpcPort["simulateTransaction"],
      sendTransaction: async (tx: Transaction) => {
        this.operations.push(tx.operations[0]!.type);
        this.envelopes.push(tx);
        if (tx.operations[0]!.type === "restoreFootprint") {
          const envelope = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
          this.pending.set(Buffer.from(tx.hash()).toString("hex"),
            envelope.v1.tx.ext.sorobanData.resources.footprint.readWrite.map((k) => k.toXdr("base64")));
        }
        return base.sendTransaction(tx);
      },
      getTransaction: (async (hash: string) => {
        const found = await base.getTransaction(hash);
        const restored = found.status === "SUCCESS" ? this.pending.get(hash) : undefined;
        if (restored) this.asleep = this.asleep.filter((k) => !restored.includes(k.toXdr("base64")));
        return found;
      }) as RpcPort["getTransaction"],
      getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => ({
        latestLedger: this.ledger,
        entries: keys.flatMap((k): unknown[] => {
          if (k.type !== "configSetting") {
            const sleeping = this.asleep.some((a) => a.toXdr("base64") === k.toXdr("base64"));
            return [{ key: k, val: { toXdr: () => Buffer.alloc(40_000) }, liveUntilLedgerSeq: sleeping ? this.ledger - 1 : this.ledger + 1000 }];
          }
          const id = String(k.configSetting.configSettingId.name);
          if (id === "configSettingContractComputeV0") return [limit({ txMaxInstructions: 1e8, txMemoryLimit: 4e7 }, "contractCompute")];
          if (id === "configSettingContractLedgerCostV0") return [limit({ txMaxDiskReadEntries: 200, txMaxDiskReadBytes: 2e5, txMaxWriteLedgerEntries: 200, txMaxWriteBytes: 60_000 }, "contractLedgerCost")];
          if (id === "configSettingContractLedgerCostExtV0") return [limit({ txMaxFootprintEntries: 400 }, "contractLedgerCostExt")];
          if (id === "configSettingContractEventsV0") return [limit({ txMaxContractEventsSizeBytes: 16_000 }, "contractEvents")];
          return [limit({ txMaxSizeBytes: 132_000 }, "contractBandwidth")];
        }),
      })) as unknown as RpcPort["getLedgerEntries"],
    } as RpcPort;
  }
}

function setup() {
  const s = depositScenario();
  const rpc = new SleepingRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  const auth = keypairAuthSigner(s.member);
  const signAuthEntry = vi.fn(auth.signAuthEntry);
  const store = memoryStore();
  const pipeline = createPipeline({
    client: rpc.client(), store, envelopeSigner: keypairEnvelopeSigner(s.source),
    authSigners: [{ address: auth.address, signAuthEntry }], poll: { attempts: 2, intervalMs: 1 },
  });
  const ordinary: ActionRequest = {
    actionKey: "exit-1", kind: "SPONSORED", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  const exit: ActionRequest = { ...ordinary, restoreFeeStroops: 50_000n };
  return { rpc, store, pipeline, exit, ordinary, signAuthEntry };
}

describe("archived entries", () => {
  it("are restored by the call itself: a way out may cost more, anything else keeps its ceiling", async () => {
    const { rpc, pipeline, exit, ordinary } = setup();
    rpc.minResourceFee = "120000";
    expect(await pipeline.run(ordinary)).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
    expect(rpc.sent).toEqual([]);
    const done = await pipeline.run({ ...exit, actionKey: "exit-2" });
    expect(done.state).toBe("CONFIRMED");
    expect(rpc.operations).toEqual(["invokeHostFunction"]);
  });

  it("raise the ceiling only by the restore allowance", async () => {
    const { rpc, pipeline, exit } = setup();
    rpc.minResourceFee = "200000";
    expect(await pipeline.run(exit)).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
    expect(rpc.sent).toEqual([]);
  });

  it("do not raise the ceiling of a way out that restores nothing", async () => {
    const { rpc, pipeline, exit } = setup();
    rpc.asleep = [];
    rpc.minResourceFee = "120000";
    expect(await pipeline.run(exit)).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
  });

  it.each(["PREAMBLE", "LISTED, over the network's limits"])("are restored first when the call cannot (%s), signing the call once", async (how) => {
    const { rpc, pipeline, exit, signAuthEntry } = setup();
    if (how === "PREAMBLE") rpc.answer = "PREAMBLE";
    else rpc.writeBytes = 90_000;
    const done = await pipeline.run(exit);
    expect(done.state).toBe("CONFIRMED");
    // Two entries of 40 kB do not fit one transaction of 60 kB: a restore each.
    expect(rpc.operations).toEqual(["restoreFootprint", "restoreFootprint", "invokeHostFunction"]);
    expect(signAuthEntry).toHaveBeenCalledTimes(1);
  });

  it("refuses a restore preamble for anything that is not a way out, sending nothing", async () => {
    const { rpc, pipeline, ordinary } = setup();
    rpc.answer = "PREAMBLE";
    expect(await pipeline.run(ordinary)).toMatchObject({ state: "REJECTED", denialCode: "RESTORE_REQUIRED" });
    expect(rpc.sent).toEqual([]);
  });

  it("does not send a restore that costs more than its own ceiling", async () => {
    const { rpc, pipeline, exit } = setup();
    rpc.answer = "PREAMBLE";
    rpc.restoreFee = "60000";
    expect(await pipeline.run(exit)).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
    expect(rpc.sent).toEqual([]);
  });

  it("leaves the exit resumable when a restore's outcome is not known, and reads the ledger before sending again", async () => {
    const { rpc, store, pipeline, exit } = setup();
    rpc.answer = "PREAMBLE";
    rpc.send = "DROP";
    await expect(pipeline.run(exit)).rejects.toMatchObject({ code: "RESTORE_NOT_DONE" });
    expect(rpc.sent).toHaveLength(1);
    const [held] = await store.listUnresolved(exit.source);
    expect(held).toMatchObject({ kind: "RESTORE", state: "UNKNOWN" });
    // While it may still land, its sequence number is not used again.
    rpc.send = "ACCEPT";
    await expect(pipeline.run(exit)).rejects.toMatchObject({ code: "SEQUENCE_LANE_BUSY" });
    expect(rpc.sent).toHaveLength(1);
    // Past its time bound it cannot: the simulation still shows both archived, and they are restored.
    rpc.now += 120;
    const fresh = await pipeline.run({ ...exit, actionKey: "exit-again" });
    expect(fresh.state).toBe("CONFIRMED");
    expect(rpc.asleep).toEqual([]);
  });

  it("keeps each batch within the network's write limit", async () => {
    const { rpc } = setup();
    const batches = await restoreBatches(rpc.asPort(), [key(0), key(1), key(2)]);
    expect(batches.map((b) => b.length)).toEqual([1, 1, 1]);
  });
});

describe("which entries are still asleep", () => {
  /** What testnet's node answered on 30 December 2026: an evicted entry is returned, live until 0, and a key that does not
   * exist is left out (evidence/safety-alerts/evicted-entry-read.txt). */
  it("counts an evicted entry, returned as live until 0, as asleep", async () => {
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 4))).toScAddress(), key: xdr.ScVal.scvU32(1), durability: xdr.ContractDataDurability.persistent }));
    const node = (liveUntilLedgerSeq: number) => ({ getLedgerEntries: async () => ({ latestLedger: 6_521_194, entries: [{ key, liveUntilLedgerSeq }] }) }) as never;
    expect(await stillArchived(node(0), [key])).toEqual([key]);
    expect(await stillArchived(node(6_600_000), [key])).toEqual([]);
  });
});

describe("a member who pays for their own restore", () => {
  it.each(["LISTED", "PREAMBLE"] as const)("has our payer restore nothing for them, and is told which entries (%s)", async (answer) => {
    const { rpc, pipeline, ordinary } = setup();
    rpc.answer = answer;
    const refused = await pipeline.run({ ...ordinary, memberRestores: true });
    expect(refused).toMatchObject({ state: "REJECTED", denialCode: "RESTORE_NEEDED", effect: { keys: [key(0).toXdr("base64"), key(1).toXdr("base64")] } });
    expect(rpc.sent).toEqual([]);
  });

  const wake = { keys: [key(0), key(1)].map((k) => k.toXdr("base64")), paidStroops: 1_000_000n };

  it("has the restore carried by the very transaction that pays for it", async () => {
    const { rpc, pipeline, ordinary } = setup();
    rpc.touches = false;
    const done = await pipeline.run({ ...ordinary, wake });
    expect(done.state).toBe("CONFIRMED");
    expect(rpc.operations).toEqual(["invokeHostFunction"]);
    const sent = rpc.envelopes[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
    const data = sent.v1.tx.ext.sorobanData;
    const ext = data.ext as Extract<xdr.SorobanTransactionDataExt, { type: "resourceExt" }>;
    expect([...ext.resourceExt.archivedSorobanEntries].map((i) => data.resources.footprint.readWrite[i]!.toXdr("base64"))).toEqual(wake.keys);
    expect(BigInt(rpc.envelopes[0]!.fee)).toBeLessThanOrEqual(wake.paidStroops);
  });

  it("is not charged when nothing is left to wake", async () => {
    const { rpc, pipeline, ordinary } = setup();
    rpc.asleep = [];
    expect(await pipeline.run({ ...ordinary, wake })).toMatchObject({ state: "REJECTED", denialCode: "NOTHING_TO_WAKE" });
    expect(rpc.sent).toEqual([]);
  });

  it("is not sent when it would cost more than was paid", async () => {
    const { rpc, pipeline, ordinary } = setup();
    rpc.touches = false;
    expect(await pipeline.run({ ...ordinary, wake: { ...wake, paidStroops: 100n } })).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
    expect(rpc.sent).toEqual([]);
  });
});
