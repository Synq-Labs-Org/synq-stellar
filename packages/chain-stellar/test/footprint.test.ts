/**
 * LOCAL_UNIT. The RPC is a TEST DOUBLE built on FixtureRpc: nothing here is evidence of testnet behaviour. Recorded from
 * testnet (test/recorded): the footprint, result and diagnostics of a member's last exit that failed (d13669cc...), the
 * footprint of the same exit sent again and succeeding (9bb48a07...), the pool's emission records, its instance and the
 * network's fee settings, and the footprint of an earlier DeFindex entry that failed the same way (f2117ae4...).
 */
import { readFileSync } from "node:fs";
import { SorobanDataBuilder, Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  BLEND_POOL_WASM, createPipeline, keypairEnvelopeSigner, ledgerFailureCode, poolWrites, SPECTRA_WRAPPER_WASM,
  type ActionRequest, type PipelineDeps, type RpcPort,
} from "../src/index.ts";
import { BLEND_POOL } from "../../../plugins/blend/src/pins.ts";
import { WRAPPER } from "../../../plugins/spectra/src/pins.ts";
import { Address, depositScenario, FixtureRpc, fixtureContract, memoryStore, presigned, sourceEntry, xdr } from "./fixtures.ts";

const json = (name: string) => JSON.parse(readFileSync(new URL(`./recorded/${name}.json`, import.meta.url), "utf8"));
interface Tx { sorobanData: string; result: string; diagnostics: string[]; ledger: number }
const RECORDED = json("blend-same-ledger") as { transactions: { failed: Tx; succeeded: Tx }; entries: { key: string; val: string }[] };
const data = (tx: Tx) => xdr.SorobanTransactionData.fromXdr(tx.sorobanData, "base64");
const FAILED = data(RECORDED.transactions.failed);
const SUCCEEDED = data(RECORDED.transactions.succeeded);
const FAILURE = {
  ledger: RECORDED.transactions.failed.ledger,
  resultXdr: xdr.TransactionResult.fromXdr(RECORDED.transactions.failed.result, "base64"),
  diagnosticEventsXdr: RECORDED.transactions.failed.diagnostics.map((d) => xdr.DiagnosticEvent.fromXdr(d, "base64")),
};
const b64 = (k: xdr.LedgerKey) => k.toXdr("base64");

/** "EmisData:3", "UserEmis:1", ... or null for any other key. */
function emission(key: xdr.LedgerKey): string | null {
  if (key.type !== "contractData" || key.contractData.key.type !== "scvVec") return null;
  const [name, rest] = key.contractData.key.vec!;
  if (name?.type !== "scvSymbol" || !/^(EmisData|UserEmis)$/.test(name.sym.toString())) return null;
  const token = rest!.type === "scvMap" ? rest!.map!.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "reserve_id")!.val : rest!;
  return `${name.sym.toString()}:${(token as { u32: number }).u32}`;
}
const emissions = (keys: readonly xdr.LedgerKey[]) => keys.map(emission).filter((x) => x !== null).sort();

interface Options {
  footprint?: xdr.SorobanTransactionData;
  /** What each send in turn does on the ledger. */
  outcomes?: ("SUCCESS" | "FOOTPRINT" | "TRAP")[];
  /** Change a recorded ledger entry before it is served. */
  entry?: (val: xdr.LedgerEntryData, key: xdr.LedgerKey) => xdr.LedgerEntryData | null;
}

class PoolRpc extends FixtureRpc {
  footprint = FAILED;
  /** What a simulation answers once something has been sent. */
  later = FAILED;
  outcomes: NonNullable<Options["outcomes"]> = [];
  entry: Options["entry"];
  envelopes: Transaction[] = [];
  reads = 0;
  failReads = false;
  override minResourceFee = String(FAILED.resourceFee);
  private readonly results = new Map<string, "SUCCESS" | "FOOTPRINT" | "TRAP">();

  override asPort(): RpcPort {
    const base = super.asPort();
    return {
      ...base,
      simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
        const answer = await base.simulateTransaction(tx, resources, mode);
        return "error" in answer ? answer : { ...answer, transactionData: new SorobanDataBuilder(this.envelopes.length ? this.later : this.footprint) };
      }) as RpcPort["simulateTransaction"],
      sendTransaction: (async (tx: Transaction) => {
        this.envelopes.push(tx);
        this.results.set(Buffer.from(tx.hash()).toString("hex"), this.outcomes[this.envelopes.length - 1] ?? "SUCCESS");
        return base.sendTransaction(tx);
      }) as RpcPort["sendTransaction"],
      getTransaction: (async (hash: string) => {
        const found = await base.getTransaction(hash);
        const result = this.results.get(hash);
        if (found.status === "NOT_FOUND" || result === "SUCCESS") return found;
        const events = result === "TRAP" ? [] : FAILURE.diagnosticEventsXdr;
        return { ...found, status: "FAILED", resultXdr: Object.assign(Object.create(FAILURE.resultXdr), { feeCharged: 3000n, result: FAILURE.resultXdr.result }), diagnosticEventsXdr: events };
      }) as RpcPort["getTransaction"],
      getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => {
        // The read that looks for writes of this ledger asks for the whole footprint; the fixture has nothing to say.
        if (!keys.some((k) => k.type === "configSetting")) return { latestLedger: this.ledger, entries: [] };
        this.reads++;
        if (this.failReads) throw new Error("FIXTURE read failed");
        const entries = keys.flatMap((key) => {
          const found = RECORDED.entries.find((e) => e.key === b64(key));
          if (!found) return [];
          const val = xdr.LedgerEntryData.fromXdr(found.val, "base64");
          const changed = this.entry ? this.entry(val, key) : val;
          return changed ? [{ key, val: changed }] : [];
        });
        return { latestLedger: this.ledger, entries };
      }) as RpcPort["getLedgerEntries"],
    };
  }
}

/** The same simulation once it also sees one write the first did not. */
const GREW = (() => {
  const { footprint } = FAILED.resources;
  const extra = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: footprint.readWrite.flatMap((k) => (k.type === "contractData" ? [k.contractData.contract] : []))[0]!,
    key: xdr.ScVal.scvSymbol("FIXTURE"), durability: xdr.ContractDataDurability.persistent,
  }));
  return new SorobanDataBuilder(FAILED).setFootprint(footprint.readOnly, [...footprint.readWrite, extra]).build();
})();

function setup(options: Options = {}) {
  const s = depositScenario();
  const rpc = new PoolRpc();
  Object.assign(rpc, { footprint: options.footprint ?? FAILED, later: GREW, outcomes: options.outcomes ?? [], entry: options.entry });
  const store = memoryStore();
  const envelope = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(envelope.signEnvelope);
  const reservation = vi.fn((feeStroops: bigint) => ({ scopes: [], feeStroops }));
  const make = (extra: Partial<PipelineDeps> = {}) => createPipeline({
    client: rpc.client(), store, envelopeSigner: { publicKey: envelope.publicKey, signEnvelope }, poll: { attempts: 2, intervalMs: 1 }, reservation, ...extra,
  });
  const signed = presigned(s.member.publicKey(), s.root);
  const request: ActionRequest = {
    actionKey: "exit-1", kind: "SPONSORED", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], presignedAuth: [signed], maxFeeStroops: 1_000_000n,
  };
  return { s, rpc, store, make, request, signed, signEnvelope, reservation };
}

const sorobanData = (tx: Transaction) => (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
const authOf = (tx: Transaction) => (tx.operations[0] as { auth: xdr.SorobanAuthorizationEntry[] }).auth.map((a) => a.toXdr("base64"));

describe("writes a pool makes only once time has moved", () => {
  it("reproduces the failed exit: the simulation listed read-only what the ledger then wrote", () => {
    expect(ledgerFailureCode({ ...FAILURE, status: "FAILED" } as never)).toBe("FOOTPRINT_EXCEEDED");
    const failed = FAILED.resources.footprint, succeeded = SUCCEEDED.resources.footprint;
    expect(emissions(failed.readWrite)).toEqual([]);
    expect(emissions(succeeded.readWrite)).toEqual(["EmisData:3", "UserEmis:3"]);
  });

  it("declares them, with their bytes, instructions and fee, and leaves what anybody signed as it was", async () => {
    const { rpc, make, request, signed } = setup();
    expect((await make().run(request)).state).toBe("CONFIRMED");
    const sent = rpc.envelopes[0]!;
    const got = sorobanData(sent), was = FAILED.resources;
    const { footprint } = got.resources;
    // Exactly what the successful send wrote. Token 1's emissions ended, so nothing of it is ever written again.
    expect(emissions(footprint.readWrite)).toEqual(emissions(SUCCEEDED.resources.footprint.readWrite));
    expect(emissions(footprint.readOnly)).toEqual(["EmisData:1", "UserEmis:1"]);
    expect([...footprint.readOnly, ...footprint.readWrite].map(b64).sort())
      .toEqual([...was.footprint.readOnly, ...was.footprint.readWrite].map(b64).sort());
    expect(got.resources.writeBytes).toBeGreaterThanOrEqual(SUCCEEDED.resources.writeBytes);
    expect(got.resources.instructions).toBeGreaterThanOrEqual(SUCCEEDED.resources.instructions);
    expect(got.resources.diskReadBytes).toBe(was.diskReadBytes);
    const extra = got.resourceFee - FAILED.resourceFee;
    expect(extra).toBeGreaterThan(2_500n);
    expect(extra).toBeLessThan(10_000n);
    expect(BigInt(sent.fee)).toBe(got.resourceFee + 1_000n);
    expect(authOf(sent)).toEqual([signed]);
    expect(rpc.reads).toBe(1);
  });

  it("fixes the DeFindex entry that failed the same way: its strategy reaches the same pool", async () => {
    const env = xdr.TransactionEnvelope.fromXdr(json("footprint-failure").envelopeXdr, "base64") as unknown as
      { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
    const { footprint, instructions, writeBytes } = env.v1.tx.ext.sorobanData.resources;
    expect(emissions(footprint.readOnly)).toEqual(["EmisData:3"]);
    const more = await poolWrites(setup().rpc.asPort(), { ...footprint, instructions, writeBytes });
    expect([...more!.keys].map((k) => emission(xdr.LedgerKey.fromXdr(k, "base64")))).toEqual(["EmisData:3"]);
  });

  const instanceOf = (wasm: string) => (val: xdr.LedgerEntryData) => {
    const entry = val as unknown as { type: string; contractData: xdr.ContractDataEntry };
    if (entry.type !== "contractData" || entry.contractData.val.type !== "scvContractInstance") return val;
    const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasm, "hex"));
    return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: entry.contractData.ext, contract: entry.contractData.contract, key: entry.contractData.key, durability: entry.contractData.durability,
      val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null })),
    }));
  };

  it.each([
    ["a contract running other code", { entry: instanceOf("ab".repeat(32)) }],
    ["a contract whose code cannot be read", { entry: (val: xdr.LedgerEntryData) => ((val as unknown as { contractData?: { val: xdr.ScVal } }).contractData?.val.type === "scvContractInstance" ? null : val) }],
  ])("never widens for %s", async (_name, options) => {
    const { rpc, make, request } = setup(options);
    await make().run(request);
    expect(sorobanData(rpc.envelopes[0]!).toXdr("base64")).toBe(FAILED.toXdr("base64"));
  });

  it("declares the Spectra wrapper's cached rate, only for the pinned wrapper code", async () => {
    const wrapper = fixtureContract("wrapper");
    const contract = Address.fromString(wrapper).toScAddress();
    const data = (key: xdr.ScVal, durability: xdr.ContractDataDurability) =>
      xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
    const cached = data(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CachedBRate")]), xdr.ContractDataDurability.temporary);
    const instance = data(xdr.ScVal.scvLedgerKeyContractInstance(), xdr.ContractDataDurability.persistent);
    const entry = (key: xdr.LedgerKey, val: xdr.ScVal) => ({ key, val: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: (xdr.LedgerEntryData.fromXdr(RECORDED.entries[0]!.val, "base64") as unknown as { contractData: xdr.ContractDataEntry }).contractData.ext, contract, key: (key as { contractData: xdr.LedgerKeyContractData }).contractData.key,
      durability: (key as { contractData: xdr.LedgerKeyContractData }).contractData.durability, val,
    })) });
    const port = (wasm: string) => ({ getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasm, "hex"));
      const settings = RECORDED.entries.filter((e) => keys.some((k) => k.type === "configSetting" && b64(k) === e.key))
        .map((e) => ({ key: xdr.LedgerKey.fromXdr(e.key, "base64"), val: xdr.LedgerEntryData.fromXdr(e.val, "base64") }));
      return { latestLedger: 1, entries: [
        ...settings, entry(cached, xdr.ScVal.scvVec([])),
        entry(instance, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }))),
      ] };
    } }) as unknown as RpcPort;
    const footprint = { readOnly: [cached, instance], readWrite: [], instructions: 1_000_000, writeBytes: 0 };
    expect([...(await poolWrites(port(SPECTRA_WRAPPER_WASM), footprint))!.keys]).toEqual([b64(cached)]);
    expect(await poolWrites(port(BLEND_POOL_WASM), footprint)).toBeNull();
  });

  it("pins the same code as the plugins do, and the recorded pool runs it", () => {
    expect([BLEND_POOL_WASM, SPECTRA_WRAPPER_WASM]).toEqual([BLEND_POOL.wasmHash, WRAPPER.wasmHash]);
    expect(RECORDED.entries.some((e) => Buffer.from(e.val, "base64").includes(Buffer.from(BLEND_POOL_WASM, "hex")))).toBe(true);
  });

  it("leaves the footprint as simulated when the read fails, or the network's limits have no room", async () => {
    const broken = setup();
    broken.rpc.failReads = true;
    expect((await broken.make().run(broken.request)).state).toBe("CONFIRMED");
    expect(sorobanData(broken.rpc.envelopes[0]!).toXdr("base64")).toBe(FAILED.toXdr("base64"));

    const port = setup().rpc.asPort();
    const { footprint, instructions } = FAILED.resources;
    expect(await poolWrites(port, { ...footprint, instructions, writeBytes: 132_000 })).toBeNull();
    expect(await poolWrites(port, { ...footprint, instructions: 399_999_999, writeBytes: 0 })).toBeNull();
  });

  it("adds nothing past the fee ceiling: a request that fitted is still sent", async () => {
    const { rpc, make, request } = setup();
    const ceiling = FAILED.resourceFee + 1_000n + 1_000n;
    expect((await make().run({ ...request, maxFeeStroops: ceiling })).state).toBe("CONFIRMED");
    expect(BigInt(rpc.envelopes[0]!.fee)).toBeLessThanOrEqual(ceiling);
    expect(sorobanData(rpc.envelopes[0]!).toXdr("base64")).toBe(FAILED.toXdr("base64"));
  });
});

describe("the same writes on a local estimate", () => {
  const WASM = "cd".repeat(32);
  const LIMITS = {
    contractCompute: { txMaxInstructions: "400000000", txMemoryLimit: 41_943_040 },
    contractLedgerCost: { txMaxDiskReadEntries: 200, txMaxDiskReadBytes: 200_000, txMaxWriteLedgerEntries: 200, txMaxWriteBytes: 132_096 },
    contractLedgerCostExt: { txMaxFootprintEntries: 400 },
    contractEvents: { txMaxContractEventsSizeBytes: 16_384 },
    contractBandwidth: { txMaxSizeBytes: 132_096 },
  };

  it("are declared too, under the fixed fee, with the estimate's signatures unchanged", async () => {
    const { s, rpc, make, request, signed } = setup();
    const own = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(s.vault).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }));
    const nonce = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(s.member.publicKey()).toScAddress(), key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 7n })),
      durability: xdr.ContractDataDurability.temporary }));
    const { footprint } = FAILED.resources;
    // The recorded pool keys, under this fixture's call.
    const pool = [...footprint.readOnly].filter((k) => k.type === "contractData" && (emission(k) !== null || k.contractData.key.type === "scvLedgerKeyContractInstance"));
    const base = rpc.asPort();
    rpc.asPort = () => ({
      ...base,
      simulateTransaction: (async () => ({ _parsed: true, id: "FIXTURE", latestLedger: rpc.ledger, events: [], error: "HostError: Error(Budget, ExceededLimit)" })) as unknown as RpcPort["simulateTransaction"],
      getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => {
        if (keys.length === 1 && b64(keys[0]!) === b64(own)) {
          const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(WASM, "hex"));
          const val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }));
          return { latestLedger: rpc.ledger, entries: [{ val: { contractData: { val } } }] };
        }
        if (keys.length === 1 && keys[0]!.type === "configSetting") return { latestLedger: rpc.ledger, entries: [{ val: { configSetting: LIMITS } }] };
        return base.getLedgerEntries(...keys);
      }) as unknown as RpcPort["getLedgerEntries"],
    });
    const pipeline = make({
      localEstimate: {
        estimator: async () => ({
          ledger: rpc.ledger, error: null, instructions: 10_000_000, memoryBytes: 1_000_000, diskReadBytes: 500, writeBytes: 2_000, eventBytes: 100,
          readOnly: [own, ...pool].map(b64), readWrite: [b64(nonce)], restored: 0,
        }),
        wasmHashOf: () => WASM, resourceFeeStroops: 500_000n, inclusionFeeStroops: 1_000n,
      },
    });
    expect((await pipeline.run(request)).state).toBe("CONFIRMED");
    const sent = rpc.envelopes[0]!;
    const got = sorobanData(sent);
    expect(emissions(got.resources.footprint.readWrite)).toEqual(["EmisData:3", "UserEmis:3"]);
    expect(got.resources.writeBytes).toBeGreaterThan(2_000 + 1_024 + 200);
    expect(got.resourceFee).toBe(500_000n);
    expect(authOf(sent)).toEqual([signed]);
  });
});

describe("one more send after a footprint failure", () => {
  it("simulates again and sends the same signed entry once, keeping the failed hash and both fees", async () => {
    const { rpc, store, make, request, signed, signEnvelope, reservation } = setup({ outcomes: ["FOOTPRINT"] });
    const done = await make().run(request);
    expect(done).toMatchObject({ state: "CONFIRMED", attempts: 2, txHash: rpc.sent[1] });
    expect(rpc.sent).toHaveLength(2);
    expect(rpc.sent[1]).not.toBe(rpc.sent[0]);
    expect(rpc.envelopes.map(authOf)).toEqual([[signed], [signed]]);
    expect(rpc.envelopes[1]!.timeBounds).toEqual(rpc.envelopes[0]!.timeBounds);
    expect(BigInt(rpc.envelopes[1]!.sequence)).toBeGreaterThan(BigInt(rpc.envelopes[0]!.sequence));
    expect(rpc.simulations).toEqual(["enforce", "enforce"]);
    expect(signEnvelope).toHaveBeenCalledTimes(2);
    expect(done.effect).toMatchObject({ feeCharged: "6000", retried: { txHash: rpc.sent[0], feeCharged: "3000" } });
    expect(reservation.mock.calls[1]![0]).toBe(3000n + BigInt(rpc.envelopes[1]!.fee));
    expect(await make().run(request)).toEqual(await store.get(done.id));
    expect(rpc.sent).toHaveLength(2);
  });

  it("stops at two sends", async () => {
    const { rpc, make, request } = setup({ outcomes: ["FOOTPRINT", "FOOTPRINT", "FOOTPRINT"] });
    const done = await make().run(request);
    expect(done).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED", attempts: 2, effect: { feeCharged: "6000" } });
    await make().run(request);
    expect(rpc.sent).toHaveLength(2);
  });

  it("does not send the same footprint twice: with nothing new to write it would fail the same way", () =>
    once((t) => { t.rpc.later = FAILED; }));

  it("does not send again a call that no signed entry's nonce protects", async () => {
    const { s, rpc, make, request } = setup({ outcomes: ["FOOTPRINT"] });
    rpc.recorded = [sourceEntry(s.root)];
    const bare: ActionRequest = { ...request, auth: [{ address: s.source.publicKey(), invocation: s.root }] };
    delete (bare as { presignedAuth?: unknown }).presignedAuth;
    expect(await make().run(bare)).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED", attempts: 1 });
    expect(rpc.sent).toHaveLength(1);
  });

  it("never sends again for any other failure", async () => {
    const { rpc, make, request } = setup({ outcomes: ["TRAP"] });
    expect(await make().run(request)).toMatchObject({ state: "FAILED", denialCode: "TX_FAILED" });
    expect(rpc.sent).toHaveLength(1);
  });

  const once = async (change: (t: ReturnType<typeof setup>) => Partial<PipelineDeps> | void, request: Partial<ActionRequest> = {}) => {
    const t = setup({ outcomes: ["FOOTPRINT"] });
    const extra = change(t) ?? {};
    const done = await t.make(extra).run({ ...t.request, ...request });
    expect(done).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED", attempts: 1, txHash: t.rpc.sent[0] });
    expect(t.rpc.sent).toHaveLength(1);
  };
  const afterFirstSend = (t: ReturnType<typeof setup>, act: () => void): Partial<PipelineDeps> => ({ checkpoint: (p) => { if (p === "after_send") act(); } });

  it("does not send again once the signature has expired", () => once((t) => afterFirstSend(t, () => { t.rpc.ledger = 4999; })));
  it("does not send again past the transaction's deadline", () => once((t) => afterFirstSend(t, () => { t.rpc.now += 111; })));
  it("does not send again when the new simulation refuses", () => once((t) => afterFirstSend(t, () => { t.rpc.simulationError = "HostError: Error(Auth, ExistingValue)"; })));
  it("does not send again when the fee has risen past the ceiling", () => once((t) => afterFirstSend(t, () => {
    t.rpc.later = new SorobanDataBuilder(GREW).setResourceFee(2_000_000n).build();
  })));
  it("does not send again when the signer refuses the new bytes", () => once((t) => afterFirstSend(t, () => {
    t.signEnvelope.mockRejectedValue(new Error("FIXTURE signer refused"));
  })));
  it("does not send again when the sponsor's quota has no room for both fees", () => once((t) => {
    const transition = t.store.transition.bind(t.store);
    t.store.transition = async (id, version, to, patch) => {
      if (to === "SUBMITTED" && patch?.txHash) throw new Error("FIXTURE quota exhausted");
      return transition(id, version, to, patch);
    };
  }));

  it("looks a lost second send up by its own hash, and never sends a third", async () => {
    const { rpc, make, request } = setup({ outcomes: ["FOOTPRINT"] });
    const done = await make({ checkpoint: (p) => { if (p === "after_send") rpc.send = "LOSE_RESPONSE"; } }).run(request);
    expect(done).toMatchObject({ state: "UNKNOWN", attempts: 2, txHash: rpc.sent[1] });
    expect(await make().reconcileById(done.id)).toMatchObject({ state: "CONFIRMED", effect: { feeCharged: "6000" } });
    expect(rpc.sent).toHaveLength(2);
  });

  it("only a request for the action sends again: a lookup records the failure", async () => {
    const { rpc, make, request } = setup({ outcomes: ["FOOTPRINT"] });
    rpc.send = "LOSE_RESPONSE";
    const unknown = await make().run(request);
    expect(unknown.state).toBe("UNKNOWN");
    expect(await make().reconcileById(unknown.id)).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED" });
    expect(rpc.sent).toHaveLength(1);
  });
});
