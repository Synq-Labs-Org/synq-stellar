/**
 * LOCAL_UNIT. The RPC, the estimator and the contract code are TEST DOUBLES built on FixtureRpc: nothing here is evidence
 * of testnet behaviour. The XDR and the ed25519 signatures are real SDK ones. Two things are recorded from testnet:
 * the budget error text (tests/fixtures/recorded/own-footprint.json) and two FAILED transactions (test/recorded).
 */
import { readFileSync } from "node:fs";
import { SorobanDataBuilder, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  createChainClient, createPipeline, isBudgetRefusal, keypairAuthSigner, keypairEnvelopeSigner, ledgerFailureCode, localProcessEstimator,
  EstimateUnavailable, settlementFor, type ActionRequest, type Estimate, type EstimateRequest, type Estimator, type ExecutionStore, type LocalEstimate,
  type PipelineDeps, type RpcPort,
} from "../src/index.ts";
import { createSponsor, type SponsorDeps, type SponsorRequest } from "../../sponsor/src/index.ts";
import { Refusal } from "@sync-stellar/domain";
import { Address, addressEntry, depositScenario, FixtureRpc, fixtureContract, Keypair, memoryStore, presigned, sourceEntry, xdr } from "./fixtures.ts";

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, never>;
const RECORDED_BUDGET_ERROR = (json("../../../tests/fixtures/recorded/own-footprint.json") as unknown as
  { observed: { memberUnwindOfSpectraBesideDefindex: { rpcSimulation: { first: string } } } }).observed.memberUnwindOfSpectraBesideDefindex.rpcSimulation.first;

interface Recorded { resultXdr: string; diagnosticEventsXdr: string[]; ledger: number; status: "FAILED" }
function recorded(name: string) {
  const file = json(`./recorded/${name}.json`) as unknown as Recorded;
  return {
    status: "FAILED" as const, ledger: file.ledger,
    resultXdr: xdr.TransactionResult.fromXdr(file.resultXdr, "base64"),
    diagnosticEventsXdr: file.diagnosticEventsXdr.map((d) => xdr.DiagnosticEvent.fromXdr(d, "base64")),
  };
}

const WASM = "ab".repeat(32);
const LIMITS = {
  contractCompute: { txMaxInstructions: "400000000", txMemoryLimit: 41_943_040 },
  contractLedgerCost: { txMaxDiskReadEntries: 200, txMaxDiskReadBytes: 200_000, txMaxWriteLedgerEntries: 200, txMaxWriteBytes: 132_096 },
  contractLedgerCostExt: { txMaxFootprintEntries: 400 },
  contractEvents: { txMaxContractEventsSizeBytes: 16_384 },
  contractBandwidth: { txMaxSizeBytes: 132_096 },
};

const dataKey = (contract: string, key: xdr.ScVal, durability = xdr.ContractDataDurability.persistent) =>
  xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: Address.fromString(contract).toScAddress(), key, durability }));
const instanceKey = (contract: string) => dataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance()).toXdr("base64");
const plainKey = (n: number) => dataKey(fixtureContract("data"), xdr.ScVal.scvU32(n)).toXdr("base64");
const nonceKey = (address: string, nonce: bigint) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(address).toScAddress(), key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
  durability: xdr.ContractDataDurability.temporary,
})).toXdr("base64");

/** FixtureRpc that also answers ledger reads and can refuse a simulation mode the way the public RPC does. */
class BudgetRpc extends FixtureRpc {
  refuse: Partial<Record<"record" | "enforce", string>> = {};
  wasm = WASM;
  footprint: string[] = [];
  lastModified = 1;
  reads = true;
  /** What a FAILED transaction answers beyond FixtureRpc's. */
  failure: Partial<ReturnType<typeof recorded>> = {};
  /** Ledgers that close each time the latest one is asked for, once a signed simulation has been made. */
  advance = 0;

  override asPort(): RpcPort {
    const base = super.asPort();
    return {
      ...base,
      getLatestLedger: (async () => {
        if (this.simulations.includes("enforce")) this.ledger += this.advance;
        return base.getLatestLedger();
      }),
      simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
        const answer = await base.simulateTransaction(tx, resources, mode);
        const error = this.refuse[mode];
        if (error) return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error };
        const data = new SorobanDataBuilder().setResourceFee(BigInt(this.minResourceFee))
          .setReadOnly(this.footprint.map((k) => xdr.LedgerKey.fromXdr(k, "base64")));
        return { ...answer, transactionData: data };
      }) as RpcPort["simulateTransaction"],
      getTransaction: (async (hash: string) => {
        const found = await base.getTransaction(hash);
        return found.status === "FAILED" ? { ...found, ...this.failure } : found;
      }) as RpcPort["getTransaction"],
      getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => {
        const first = keys[0]!;
        if (first.type === "configSetting") return { latestLedger: this.ledger, entries: [{ val: { configSetting: LIMITS } }] };
        if (first.type === "contractData" && first.contractData.key.type === "scvLedgerKeyContractInstance" && keys.length === 1 && !this.footprint.length) {
          const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(this.wasm, "hex"));
          const val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }));
          return { latestLedger: this.ledger, entries: [{ val: { contractData: { val } } }] };
        }
        if (!this.reads) throw new Error("FIXTURE read failed");
        return { latestLedger: this.ledger, entries: keys.map(() => ({ lastModifiedLedgerSeq: this.lastModified })) };
      }) as unknown as RpcPort["getLedgerEntries"],
    } as RpcPort;
  }
}

/** A footprint that holds what any correct one must: the called instance and the nonces of the signed entries. */
function estimateFor(request: EstimateRequest, over: Partial<Estimate> = {}): Estimate {
  const call = xdr.HostFunction.fromXdr(request.hostFunction, "base64");
  if (call.type !== "hostFunctionTypeInvokeContract") throw new Error("not a call");
  const nonces = request.auth.flatMap((text) => {
    const c = xdr.SorobanAuthorizationEntry.fromXdr(text, "base64").credentials;
    return c.type === "sorobanCredentialsAddress" ? [nonceKey(Address.fromScAddress(c.address.address).toString(), c.address.nonce)] : [];
  });
  return {
    ledger: 1000, error: null, instructions: 80_000_000, memoryBytes: 20_000_000, diskReadBytes: 0, writeBytes: 5_000, eventBytes: 900,
    readOnly: [instanceKey(Address.fromScAddress(call.invokeContract.contractAddress).toString()), plainKey(1)], readWrite: [...nonces, plainKey(2)], restored: 0, ...over,
  };
}

function setup() {
  const s = depositScenario();
  const rpc = new BudgetRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  rpc.refuse = { record: RECORDED_BUDGET_ERROR, enforce: RECORDED_BUDGET_ERROR };
  const envelope = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(envelope.signEnvelope);
  const auth = keypairAuthSigner(s.member);
  const signAuthEntry = vi.fn(auth.signAuthEntry);
  const store = memoryStore();
  const estimator = vi.fn<Estimator>(async (request) => estimateFor(request));
  const local: LocalEstimate = { estimator, wasmHashOf: () => WASM, resourceFeeStroops: 50_000n, inclusionFeeStroops: 1_000n };
  const make = (over: Partial<PipelineDeps> = {}) => createPipeline({
    client: rpc.client(), store, envelopeSigner: { publicKey: envelope.publicKey, signEnvelope },
    authSigners: [{ address: auth.address, signAuthEntry }], localEstimate: local, poll: { attempts: 2, intervalMs: 1 }, ...over,
  });
  const request: ActionRequest = {
    actionKey: "deposit-1", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  const persisted = async (id: string) => TransactionBuilder.fromXdr((await store.get(id)).signedXdr!, rpc.passphrase) as Transaction;
  return { s, rpc, make, request, local, estimator, signEnvelope, signAuthEntry, store, persisted };
}

const sorobanData = (tx: Transaction) => (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
const entriesOf = (tx: Transaction) => (tx.operations[0] as { auth: xdr.SorobanAuthorizationEntry[] }).auth;

describe("a call the RPC cannot simulate for its own budget", () => {
  it("recognises only the budget refusal itself", () => {
    expect(isBudgetRefusal(RECORDED_BUDGET_ERROR)).toBe(true);
    expect(isBudgetRefusal(`${RECORDED_BUDGET_ERROR}\n\nEvent log (newest first):`)).toBe(true);
    for (const other of [
      "HostError: Error(Budget, InternalError)", "HostError: Error(Storage, ExceededLimit)", "HostError: Error(Contract, #220)",
      `HostError: Error(Auth, InvalidAction)\nEvent log: ${RECORDED_BUDGET_ERROR}`, "Error(Budget, ExceededLimit)", "",
    ]) expect([other, isBudgetRefusal(other)]).toEqual([other, false]);
  });

  it("has signers sign the expected tree, then sends the locally estimated footprint", async () => {
    const { s, make, request, rpc, estimator, signAuthEntry, persisted } = setup();
    const done = await make().run(request);
    expect(done).toMatchObject({ state: "CONFIRMED", effect: { feeCharged: "3000" } });
    expect(rpc.simulations).toEqual(["record"]);
    expect(signAuthEntry).toHaveBeenCalledTimes(1);
    const asked = estimator.mock.calls[0]![0];
    const tx = await persisted(done.id);
    const signed = entriesOf(tx).map((a) => a.toXdr("base64"));
    expect(signed).toEqual(asked.auth);
    expect(entriesOf(tx)[0]!.rootInvocation.toXdr("base64")).toBe(addressEntry(s.member.publicKey(), s.root).rootInvocation.toXdr("base64"));
    const expected = estimateFor(asked);
    const data = sorobanData(tx);
    expect(data.resources.footprint.readOnly.map((k) => k.toXdr("base64"))).toEqual(expected.readOnly);
    expect(data.resources.footprint.readWrite.map((k) => k.toXdr("base64"))).toEqual(expected.readWrite);
    expect(Number(data.resources.instructions)).toBe(97_000_000);
    expect(tx.fee).toBe("51000");
    expect(Number(tx.timeBounds!.minTime)).toBe(rpc.now);
    expect(Number(tx.timeBounds!.maxTime)).toBe(rpc.now + 120);
    expect(rpc.sent).toEqual([done.txHash]);
  });

  it("keeps the recorded entries when only the signed simulation is refused", async () => {
    const { rpc, make, request, estimator, persisted } = setup();
    rpc.refuse = { enforce: RECORDED_BUDGET_ERROR };
    const done = await make().run(request);
    expect(done.state).toBe("CONFIRMED");
    expect(rpc.simulations).toEqual(["record", "enforce"]);
    const nonce = (entriesOf(await persisted(done.id))[0]!.credentials.value as xdr.SorobanAddressCredentials).nonce;
    expect(nonce).toBe(7n);
    expect(estimator).toHaveBeenCalledTimes(1);
  });

  it("works with entries already signed by their owners", async () => {
    const { s, make, request, signAuthEntry } = setup();
    const done = await make().run({ ...request, presignedAuth: [presigned(s.member.publicKey(), s.root)] });
    expect(done.state).toBe("CONFIRMED");
    expect(signAuthEntry).not.toHaveBeenCalled();
  });

  it("works where the source authorises the call itself", async () => {
    const { s, make, request, signAuthEntry, persisted } = setup();
    const done = await make().run({ ...request, auth: [{ address: s.source.publicKey(), invocation: s.root }] });
    expect(done.state).toBe("CONFIRMED");
    expect(entriesOf(await persisted(done.id))[0]!.credentials.type).toBe("sorobanCredentialsSourceAccount");
    expect(signAuthEntry).not.toHaveBeenCalled();
  });

  it("fails closed without an estimator, asking no signature", async () => {
    const a = setup();
    const done = await createPipeline({
      client: a.rpc.client(), store: a.store, envelopeSigner: keypairEnvelopeSigner(a.s.source), authSigners: [{ address: a.s.member.publicKey(), signAuthEntry: a.signAuthEntry }],
    }).run(a.request);
    expect(done).toMatchObject({ state: "REJECTED", denialCode: "ESTIMATOR_UNAVAILABLE", signedXdr: null });
    expect(a.signAuthEntry).not.toHaveBeenCalled();
    expect(a.rpc.sent).toEqual([]);
  });

  it.each(["HostError: Error(Contract, #220)", "HostError: Error(Auth, InvalidAction)", "HostError: Error(Budget, InternalError)", "queue full"])(
    "treats %s as before and never estimates", async (error) => {
      for (const refuse of [{ record: error }, { enforce: error }]) {
        const { rpc, make, request, estimator, signEnvelope } = setup();
        rpc.refuse = refuse;
        expect(await make().run(request)).toMatchObject({ state: "REJECTED", denialCode: "SIMULATION_FAILED" });
        expect(estimator).not.toHaveBeenCalled();
        expect(signEnvelope).not.toHaveBeenCalled();
      }
    });

  it("leaves the row resumable when the RPC does not answer, without estimating", async () => {
    const { rpc, make, request, estimator, store } = setup();
    const port = rpc.asPort();
    const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: { ...port, simulateTransaction: async () => { throw new Error("FIXTURE timeout"); } } });
    await expect(make({ client }).run(request)).rejects.toThrow("FIXTURE timeout");
    expect(await store.open({ actionKey: request.actionKey, kind: "DEPOSIT", expected: {} })).toMatchObject({ state: "RESERVED", denialCode: null });
    expect(estimator).not.toHaveBeenCalled();
  });

  it("asks no signature for code it does not know or that is not deployed", async () => {
    const a = setup();
    expect(await a.make({ localEstimate: { ...a.local, wasmHashOf: () => undefined } }).run(a.request)).toMatchObject({ denialCode: "WASM_HASH_UNKNOWN" });
    const b = setup();
    b.rpc.wasm = "cd".repeat(32);
    expect(await b.make().run(b.request)).toMatchObject({ denialCode: "WASM_HASH_MISMATCH" });
    for (const t of [a, b]) {
      expect(t.signAuthEntry).not.toHaveBeenCalled();
      expect(t.estimator).not.toHaveBeenCalled();
    }
  });

  it("refuses a fee over the request's ceiling before anyone signs or estimates, and clamps nothing", async () => {
    const { make, request, signEnvelope, signAuthEntry, estimator } = setup();
    expect(await make().run({ ...request, maxFeeStroops: 50_999n })).toMatchObject({ state: "REJECTED", denialCode: "FEE_CAP_EXCEEDED" });
    expect(signEnvelope).not.toHaveBeenCalled();
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(estimator).not.toHaveBeenCalled();
  });

  it("sends nothing for an estimate that leaves no time to be included", async () => {
    const { rpc, make, request, estimator, signEnvelope } = setup();
    estimator.mockImplementation(async (r) => {
      rpc.now += 111;
      return estimateFor(r);
    });
    await expect(make().run(request)).rejects.toMatchObject({ code: "ESTIMATE_TOO_LATE" });
    expect(signEnvelope).not.toHaveBeenCalled();
  });

  const nonceless = (e: Estimate) => e.readWrite.slice(1);
  const tampering: [string, string, (e: Estimate, contract: string) => unknown][] = [
    ["the called contract missing", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readOnly: e.readOnly.slice(1) })],
    ["another contract in its place", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readOnly: [instanceKey(fixtureContract("evil")), plainKey(1)] })],
    ["the signed nonce missing", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readWrite: nonceless(e) })],
    ["an extra nonce", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readWrite: [...e.readWrite, nonceKey(Keypair.random().publicKey(), 1n)] })],
    ["a read-only nonce", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readOnly: [...e.readOnly, e.readWrite[0]!], readWrite: nonceless(e) })],
    ["a network setting key", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readOnly: [...e.readOnly,
      xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingContractComputeV0 })).toXdr("base64")] })],
    ["a repeated key", "ESTIMATE_BAD_FOOTPRINT", (e) => ({ ...e, readWrite: [...e.readWrite, e.readOnly[1]!] })],
    ["a key that is not a key", "ESTIMATE_BAD_OUTPUT", (e) => ({ ...e, readWrite: [...e.readWrite, "AAAA////"] })],
    ["text", "ESTIMATE_BAD_OUTPUT", () => "all good"],
    ["nothing", "ESTIMATE_BAD_OUTPUT", () => null],
    ["a missing figure", "ESTIMATE_BAD_OUTPUT", (e) => ({ ...e, instructions: undefined })],
    ["a negative figure", "ESTIMATE_BAD_OUTPUT", (e) => ({ ...e, writeBytes: -1 })],
    ["a fraction", "ESTIMATE_BAD_OUTPUT", (e) => ({ ...e, instructions: 1.5 })],
    ["no instructions", "ESTIMATE_BAD_OUTPUT", (e) => ({ ...e, instructions: 0 })],
    ["a failing call", "ESTIMATE_CALL_FAILS", () => ({ ledger: 1000, error: "Error(Contract, #3)" })],
    ["a restore", "RESTORE_REQUIRED", (e) => ({ ...e, restored: 1 })],
    ["instructions over the limit", "ESTIMATE_OVER_LIMIT", (e) => ({ ...e, instructions: 400_000_000 })],
    ["memory over the limit", "ESTIMATE_OVER_LIMIT", (e) => ({ ...e, memoryBytes: 41_943_041 })],
    ["write bytes over the limit with padding", "ESTIMATE_OVER_LIMIT", (e) => ({ ...e, writeBytes: 130_000 })],
    ["events over the limit", "ESTIMATE_OVER_LIMIT", (e) => ({ ...e, eventBytes: 16_385 })],
    ["too many written entries", "ESTIMATE_OVER_LIMIT", (e) => ({ ...e, readWrite: [...e.readWrite, ...Array.from({ length: 200 }, (_, i) => plainKey(100 + i))] })],
  ];
  it.each(tampering)("refuses an estimator answering with %s", async (_, code, tamper) => {
    const { make, request, estimator, signEnvelope, rpc, s } = setup();
    estimator.mockImplementation(async (r) => tamper(estimateFor(r), s.vault) as Estimate);
    expect(await make().run(request)).toMatchObject({ state: "REJECTED", denialCode: code, signedXdr: null });
    expect(signEnvelope).not.toHaveBeenCalled();
    expect(rpc.sent).toEqual([]);
  });

  it("reports an estimator that fails as unavailable, sending nothing", async () => {
    const { make, request, estimator, signEnvelope } = setup();
    estimator.mockRejectedValue(new Error("FIXTURE crash"));
    await expect(make().run(request)).rejects.toMatchObject({ code: "ESTIMATOR_FAILED" });
    expect(signEnvelope).not.toHaveBeenCalled();
  });

  it("takes nothing but figures from the estimator: the call, signatures and fee stay the caller's", async () => {
    const { s, make, request, estimator, persisted } = setup();
    const other = xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(fixtureContract("evil")).toScAddress(), functionName: "sweep", args: [] })).toXdr("base64");
    estimator.mockImplementation(async (r) => ({
      ...estimateFor(r), hostFunction: other, auth: [sourceEntry(s.transfer).toXdr("base64")], resourceFee: "999999999", source: s.member.publicKey(),
    }) as Estimate);
    const done = await make().run(request);
    const tx = await persisted(done.id);
    const func = (tx.operations[0] as { func: xdr.HostFunction }).func;
    expect(func.toXdr("base64")).toBe(estimator.mock.calls[0]![0].hostFunction);
    expect(tx.fee).toBe("51000");
    expect(tx.source).toBe(request.source);
    expect(entriesOf(tx)).toHaveLength(1);
  });

  /** An ordinary extra key cannot be told apart without simulating: it costs resources inside the checked bounds. */
  it("accepts an extra ordinary key within the limits, changing nothing that is called", async () => {
    const { make, request, estimator, persisted } = setup();
    estimator.mockImplementation(async (r) => {
      const e = estimateFor(r);
      return { ...e, readOnly: [...e.readOnly, plainKey(99)] };
    });
    const done = await make().run(request);
    expect(done.state).toBe("CONFIRMED");
    expect(sorobanData(await persisted(done.id)).resources.footprint.readOnly).toHaveLength(3);
  });

  it("refuses another network before anything is signed or estimated", async () => {
    const { rpc, make, request, estimator, signAuthEntry } = setup();
    rpc.passphrase = "Public Global Stellar Network ; September 2015";
    await expect(make().run(request)).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
    expect(estimator).not.toHaveBeenCalled();
    expect(signAuthEntry).not.toHaveBeenCalled();
  });
});

describe("sponsorship of such a call", () => {
  function sponsorSetup(maxFeeStroops = 100_000n) {
    const t = setup();
    const quota = { maxStroops: 1_000_000n, maxOperations: 5 };
    const make = (local?: LocalEstimate) => createSponsor({
      client: t.rpc.client(), store: t.store, signer: { publicKey: t.s.source.publicKey(), signEnvelope: t.signEnvelope }, poll: { attempts: 2, intervalMs: 1 },
      policy: { allow: [{ contract: t.s.vault, fn: "deposit" }, { contract: t.s.token, fn: "transfer", nestedOnly: true }], maxFeeStroops, perSession: quota, perAccount: quota, global: quota },
      ...(local ? { localEstimate: local } : {}),
    });
    const request = {
      sessionId: "s", accountId: "a", requestKey: "r", contract: t.s.vault, fn: "deposit", args: t.s.root.args, auth: [presigned(t.s.member.publicKey(), t.s.root)],
    };
    return { ...t, sponsorWith: make, sponsorRequest: request };
  }

  it("sends it under the same policy", async () => {
    const t = sponsorSetup();
    expect((await t.sponsorWith(t.local).sponsor(t.sponsorRequest)).state).toBe("CONFIRMED");
  });

  it("keeps the sponsor's fee cap and allowlist, and fails closed without an estimator", async () => {
    const capped = sponsorSetup(50_999n);
    await expect(capped.sponsorWith(capped.local).sponsor(capped.sponsorRequest)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    expect(capped.estimator).not.toHaveBeenCalled();
    const bare = sponsorSetup();
    await expect(bare.sponsorWith().sponsor(bare.sponsorRequest)).rejects.toMatchObject({ code: "ESTIMATOR_UNAVAILABLE" });
    const outside = sponsorSetup();
    await expect(outside.sponsorWith(outside.local).sponsor({ ...outside.sponsorRequest, fn: "sweep" })).rejects.toMatchObject({ code: "SPONSOR_CALL_NOT_ALLOWED" });
    expect(outside.estimator).not.toHaveBeenCalled();
    for (const t of [capped, bare, outside]) expect(t.signEnvelope).not.toHaveBeenCalled();
  });
});

describe("a simulation made in the ledger that last wrote the state", () => {
  function fresh() {
    const t = setup();
    t.rpc.refuse = {};
    t.rpc.footprint = [plainKey(1)];
    return t;
  }

  it("is repeated a ledger later", async () => {
    const { rpc, make, request } = fresh();
    rpc.lastModified = rpc.ledger;
    rpc.advance = 1;
    // The repeat runs against a newer ledger than the write, so there is no third.
    const done = await make().run(request);
    expect(done.state).toBe("CONFIRMED");
    expect(rpc.simulations).toEqual(["record", "enforce", "enforce"]);
  });

  it("is not repeated for older state, or when the state cannot be read", async () => {
    const old = fresh();
    await old.make().run(old.request);
    expect(old.rpc.simulations).toEqual(["record", "enforce"]);
    const unread = fresh();
    unread.rpc.reads = false;
    expect((await unread.make().run(unread.request)).state).toBe("CONFIRMED");
    expect(unread.rpc.simulations).toEqual(["record", "enforce"]);
  });

  it("stops after a fixed number of tries when the state is written every ledger", async () => {
    const { rpc, make, request } = fresh();
    rpc.lastModified = Number.MAX_SAFE_INTEGER;
    expect((await make().run(request)).state).toBe("CONFIRMED");
    expect(rpc.simulations).toEqual(["record", "enforce", "enforce", "enforce"]);
  });

  it("still applies the fallback if the repeat hits the budget", async () => {
    const { rpc, make, request, estimator } = fresh();
    rpc.lastModified = rpc.ledger;
    const port = rpc.asPort();
    let enforced = 0;
    const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: { ...port, simulateTransaction: async (tx, resources, mode) => {
      if (mode === "enforce" && ++enforced === 2) rpc.refuse = { enforce: RECORDED_BUDGET_ERROR };
      return port.simulateTransaction(tx, resources, mode);
    } } });
    // The deployed-code read is asked of the same double, which answers it only without a footprint.
    const done = await make({ client, localEstimate: { estimator, resourceFeeStroops: 50_000n, inclusionFeeStroops: 1_000n, wasmHashOf: () => { rpc.footprint = []; return WASM; } } }).run(request);
    expect(done.state).toBe("CONFIRMED");
    expect(estimator).toHaveBeenCalledTimes(1);
  });
});

describe("where only the source authorises, a repeat simulation", () => {
  it("is asked in a mode the RPC accepts for a transaction that carries entries", async () => {
    const { s, rpc, make, request } = setup();
    rpc.refuse = {};
    rpc.footprint = [plainKey(1)];
    rpc.lastModified = Number.MAX_SAFE_INTEGER;
    rpc.recorded = [sourceEntry(s.root)];
    const done = await make().run({ ...request, auth: [{ address: s.source.publicKey(), invocation: s.root }] });
    expect(done).toMatchObject({ state: "CONFIRMED", denialCode: null });
    expect(rpc.simulations).toEqual(["record", "enforce", "enforce"]);
  });
});

/** TEST DOUBLE of the ledger store's lane and quota rows: one operation per reservation, given back as settlementFor says. */
function ledgerDouble() {
  const inner = memoryStore();
  const used = new Map<string, number>();
  const held = new Map<string, string[]>();
  const lanes = new Map<string, Promise<unknown>>();
  const give = (id: string) => {
    for (const scope of held.get(id) ?? []) used.set(scope, used.get(scope)! - 1);
    held.delete(id);
  };
  const store: ExecutionStore = {
    ...inner,
    async transition(id, version, to, patch = {}) {
      const from = (await inner.get(id)).state;
      if (patch.reservation) {
        give(id);
        const scopes = patch.reservation.scopes;
        const full = scopes.find((s) => (used.get(`${s.kind}:${s.id}`) ?? 0) >= s.maxOperations);
        if (full) throw new Refusal("SPONSOR_QUOTA_EXCEEDED", { scope: full.kind });
        held.set(id, scopes.map((s) => `${s.kind}:${s.id}`));
        for (const scope of held.get(id)!) used.set(scope, (used.get(scope) ?? 0) + 1);
      }
      const next = await inner.transition(id, version, to, patch);
      if (settlementFor(from, to, 0n)?.releaseOperation) give(id);
      return next;
    },
    withLane(source, fn) {
      const turn = (lanes.get(source) ?? Promise.resolve()).then(fn);
      lanes.set(source, turn.catch(() => {}));
      return turn;
    },
  };
  return { store, used };
}

describe("no estimate this time", () => {
  const failures: [string, (t: ReturnType<typeof setup>) => void][] = [
    ["ESTIMATOR_TIMEOUT", (t) => t.estimator.mockRejectedValueOnce(new Refusal("ESTIMATOR_TIMEOUT"))],
    ["ESTIMATOR_FAILED", (t) => t.estimator.mockRejectedValueOnce(new Error("FIXTURE crash"))],
    ["ESTIMATE_TOO_LATE", (t) => t.estimator.mockImplementationOnce(async (r) => {
      t.rpc.now += 111;
      return estimateFor(r);
    })],
  ];

  it.each(failures)("leaves the row resumable after %s, and the resumed one is prepared afresh and sent once", async (code, arrange) => {
    const t = setup();
    arrange(t);
    const thrown = await t.make().run(t.request).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(EstimateUnavailable);
    // Not a Refusal, which callers close the row on.
    expect(thrown).not.toBeInstanceOf(Refusal);
    expect(thrown).toMatchObject({ code });
    expect(await t.store.open({ actionKey: t.request.actionKey, kind: "DEPOSIT", expected: {} })).toMatchObject({ state: "RESERVED", denialCode: null, signedXdr: null });
    expect(t.rpc.sent).toEqual([]);

    t.rpc.now += 600;
    // Another transaction from the source has used a sequence number meanwhile.
    t.rpc.included.add("FIXTURE other");
    const done = await t.make().run(t.request);
    expect(done.state).toBe("CONFIRMED");
    const tx = await t.persisted(done.id);
    expect([Number(tx.timeBounds!.minTime), Number(tx.timeBounds!.maxTime)]).toEqual([t.rpc.now, t.rpc.now + 120]);
    expect(tx.sequence).toBe("102");
    expect(t.signAuthEntry).toHaveBeenCalledTimes(2);
    const nonces = t.signAuthEntry.mock.calls.map((c) => (xdr.SorobanAuthorizationEntry.fromXdr(c[0], "base64").credentials.value as xdr.SorobanAddressCredentials).nonce);
    expect(nonces[0]).not.toBe(nonces[1]);
    expect(t.estimator).toHaveBeenCalledTimes(2);
    expect(await t.make().run(t.request)).toEqual(done);
    expect(t.rpc.sent).toEqual([done.txHash]);
  });

  it("sends once when the same request runs twice at the same time, each with its own estimate", async () => {
    const t = setup();
    const { store } = ledgerDouble();
    const both = await Promise.all([t.make({ store }).run(t.request), t.make({ store }).run(t.request)]);
    expect(both.map((r) => r.state)).toContain("CONFIRMED");
    expect(t.rpc.sent).toHaveLength(1);
    expect(t.estimator).toHaveBeenCalledTimes(2);
  });

  it("refuses owner-signed entries that expired while the row waited", async () => {
    const t = setup();
    const request = { ...t.request, presignedAuth: [presigned(t.s.member.publicKey(), t.s.root)] };
    t.estimator.mockRejectedValueOnce(new Refusal("ESTIMATOR_TIMEOUT"));
    await expect(t.make().run(request)).rejects.toMatchObject({ code: "ESTIMATOR_TIMEOUT" });
    t.rpc.ledger = 5_000;
    expect(await t.make().run(request)).toMatchObject({ state: "REJECTED", denialCode: "AUTH_EXPIRED", signedXdr: null });
    expect(t.estimator).toHaveBeenCalledTimes(1);
    expect(t.rpc.sent).toEqual([]);
  });
});

describe("one caller cannot stall sponsored calls", () => {
  function world(over: Partial<SponsorDeps> = {}, maxOperations = 10) {
    const t = setup();
    const { store, used } = ledgerDouble();
    const quota = { maxStroops: 10_000_000n, maxOperations };
    const sponsor = createSponsor({
      client: t.rpc.client(), store, signer: { publicKey: t.s.source.publicKey(), signEnvelope: t.signEnvelope }, poll: { attempts: 2, intervalMs: 1 },
      policy: { allow: [{ contract: t.s.vault, fn: "deposit" }, { contract: t.s.token, fn: "transfer", nestedOnly: true }], maxFeeStroops: 100_000n, perSession: quota, perAccount: quota, global: { ...quota, maxOperations: 100 } },
      localEstimate: t.local, ...over,
    });
    let nonce = 0n;
    const call = (accountId: string, requestKey = `r${++nonce}`): SponsorRequest => ({
      sessionId: `session-${accountId}`, accountId, requestKey, contract: t.s.vault, fn: "deposit", args: t.s.root.args,
      auth: [presigned(t.s.member.publicKey(), t.s.root, ++nonce)],
    });
    /** Estimates that stay running until released. */
    const waiting: (() => void)[] = [];
    const hold = () => t.estimator.mockImplementation((r) => new Promise((done) => waiting.push(() => done(estimateFor(r)))));
    const running = (n: number) => vi.waitFor(() => expect(waiting).toHaveLength(n));
    const release = () => waiting.splice(0).forEach((done) => done());
    return { ...t, sponsor, call, used, hold, running, release };
  }

  it("does not hold the source's lane while an estimate runs", async () => {
    const w = world();
    w.hold();
    const slow = w.sponsor.sponsor(w.call("a"));
    await w.running(1);
    w.rpc.refuse = {};
    expect((await w.sponsor.sponsor(w.call("b"))).state).toBe("CONFIRMED");
    w.release();
    expect((await slow).state).toBe("CONFIRMED");
    expect(w.rpc.sent).toHaveLength(2);
    expect(new Set(w.rpc.sent).size).toBe(2);
  });

  it("caps running estimates for each caller and overall, queueing none", async () => {
    const w = world();
    w.hold();
    const first = w.sponsor.sponsor(w.call("a"));
    await w.running(1);
    await expect(w.sponsor.sponsor(w.call("a"))).rejects.toMatchObject({ code: "ESTIMATES_BUSY", detail: { scope: "ACCOUNT" } });
    const second = w.sponsor.sponsor(w.call("b"));
    await w.running(2);
    await expect(w.sponsor.sponsor(w.call("c"))).rejects.toMatchObject({ code: "ESTIMATES_BUSY", detail: { scope: "GLOBAL" } });
    // Refused for room, not for cost: no charge.
    expect(w.used.get("ACCOUNT:c")).toBeUndefined();
    w.release();
    await Promise.all([first, second]);
    const third = w.sponsor.sponsor(w.call("c"));
    await w.running(1);
    w.release();
    expect((await third).state).toBe("CONFIRMED");
  });

  it("charges the caller for every estimate asked for, before it runs", async () => {
    const w = world({}, 3);
    w.estimator.mockImplementation(async () => {
      expect(w.used.get("ACCOUNT:a")).toBeGreaterThan(0);
      return { ledger: 1, error: "Error(Contract, #1)" } as Estimate;
    });
    for (let i = 0; i < 3; i++) await expect(w.sponsor.sponsor(w.call("a"))).rejects.toMatchObject({ code: "ESTIMATE_CALL_FAILS" });
    expect([w.used.get("ACCOUNT:a"), w.used.get("SESSION:session-a"), w.used.get("GLOBAL:global")]).toEqual([3, 3, undefined]);
    await expect(w.sponsor.sponsor(w.call("a"))).rejects.toMatchObject({ code: "SPONSOR_QUOTA_EXCEEDED" });
    expect(w.estimator).toHaveBeenCalledTimes(3);
    // The slot is free again and another caller is served.
    w.estimator.mockImplementation(async (r) => estimateFor(r));
    expect((await w.sponsor.sponsor(w.call("b"))).state).toBe("CONFIRMED");
    expect([w.used.get("ACCOUNT:b"), w.used.get("GLOBAL:global")]).toEqual([2, 1]);
  });

  it("charges an estimator that times out, and takes the same request key again", async () => {
    const w = world();
    w.estimator.mockRejectedValueOnce(new Refusal("ESTIMATOR_TIMEOUT"));
    const request = w.call("a", "same");
    await expect(w.sponsor.sponsor(request)).rejects.toMatchObject({ name: "Refusal", code: "ESTIMATOR_TIMEOUT" });
    expect((await w.sponsor.sponsor(request)).state).toBe("CONFIRMED");
    expect(w.used.get("ACCOUNT:a")).toBe(3);
    expect(w.rpc.sent).toHaveLength(1);
  });

  it("charges nothing extra for a call the RPC can simulate", async () => {
    const w = world();
    w.rpc.refuse = {};
    await w.sponsor.sponsor(w.call("a"));
    expect(w.used.get("ACCOUNT:a")).toBe(1);
  });
});

describe("a transaction that failed on the ledger", () => {
  it("is told apart from a contract refusal, from recorded testnet answers", () => {
    expect(ledgerFailureCode(recorded("footprint-failure") as never)).toBe("FOOTPRINT_EXCEEDED");
    expect(ledgerFailureCode(recorded("contract-refusal") as never)).toBe("TX_FAILED");
  });

  it("claims nothing it cannot read", () => {
    const { diagnosticEventsXdr, ...bare } = recorded("footprint-failure");
    expect(diagnosticEventsXdr.length).toBeGreaterThan(0);
    expect(ledgerFailureCode(bare as never)).toBe("TX_FAILED");
    expect(ledgerFailureCode({ status: "FAILED", resultXdr: {} } as never)).toBe("TX_FAILED");
  });

  it("names a resource overrun", () => {
    const result = { type: "txFailed", results: [{ type: "opInner", tr: { type: "invokeHostFunction", invokeHostFunctionResult: { type: "invokeHostFunctionResourceLimitExceeded" } } }] };
    expect(ledgerFailureCode({ status: "FAILED", resultXdr: { result } } as never)).toBe("RESOURCES_EXCEEDED");
  });

  it("is final: the same key sends nothing again, and a new attempt is simulated and signed afresh", async () => {
    const { rpc, make, request, signAuthEntry, estimator } = setup();
    rpc.refuse = {};
    rpc.outcome = "FAILED";
    const answer = recorded("footprint-failure");
    rpc.failure = { diagnosticEventsXdr: answer.diagnosticEventsXdr, resultXdr: answer.resultXdr };
    const failed = await make().run(request);
    expect(failed).toMatchObject({ state: "FAILED", denialCode: "FOOTPRINT_EXCEEDED" });
    expect(await make().run(request)).toEqual(failed);
    expect(await make().reconcileById(failed.id)).toEqual(failed);
    expect(rpc.sent).toHaveLength(1);
    rpc.outcome = "SUCCESS";
    rpc.failure = {};
    rpc.recorded = [addressEntry(request.auth[0]!.address, request.auth[0]!.invocation as never, 8n)];
    rpc.now += 1;
    const again = await make().run({ ...request, actionKey: "deposit-1-again" });
    expect(again.state).toBe("CONFIRMED");
    expect(again.txHash).not.toBe(failed.txHash);
    // The third is the look for a second send after a footprint failure; it found nothing new to write, so nothing was sent.
    expect(rpc.simulations).toEqual(["record", "enforce", "enforce", "record", "enforce"]);
    expect(signAuthEntry).toHaveBeenCalledTimes(2);
    expect(estimator).not.toHaveBeenCalled();
  });
});

describe("the local-process estimator (real child processes, scripts as test doubles)", () => {
  const request: EstimateRequest = { rpc: "https://fixture.invalid", networkId: "00", source: "AAAA", hostFunction: "AAAA", auth: [] };
  const run = (script: string, options: Parameters<typeof localProcessEstimator>[1] = {}) =>
    localProcessEstimator(process.execPath, { args: ["-e", script], ...options })(request);
  const answer = `{ledger:1,error:null,instructions:1,memoryBytes:1,diskReadBytes:0,writeBytes:0,eventBytes:0,readOnly:[],readWrite:[],restored:0}`;

  it("passes the request on stdin and reads the estimate", async () => {
    await expect(run(`let t="";process.stdin.on("data",d=>t+=d).on("end",()=>console.log(JSON.stringify({ledger:Number(JSON.parse(t).networkId),error:"Error(Contract, #1)"})))`))
      .resolves.toMatchObject({ ledger: 0, error: "Error(Contract, #1)" });
    await expect(run(`console.log(JSON.stringify(${answer}))`)).resolves.toMatchObject({ instructions: 1, restored: 0 });
  });

  it("gives the program no environment but PATH and runs no shell", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", "FIXTURE-not-a-key");
    const script = `console.log(JSON.stringify({ledger:1,error:[Object.keys(process.env).filter(k=>!k.startsWith("__")).join(),process.argv.at(-1)].join("|")}))`;
    await expect(localProcessEstimator(process.execPath, { args: ["-e", script, "$(echo shell)"] })(request)).resolves.toMatchObject({ error: "PATH|$(echo shell)" });
    vi.unstubAllEnvs();
  });

  it.each([
    ["no answer in time", "setInterval(()=>{},1000)", { timeoutMs: 300 }, "ESTIMATOR_TIMEOUT"],
    ["a child of its own holding the pipe", `require("child_process").spawn("sleep",["20"],{stdio:"inherit"});setInterval(()=>{},1000)`, { timeoutMs: 300 }, "ESTIMATOR_TIMEOUT"],
    ["too much output", `process.stdout.write("x".repeat(5000));setInterval(()=>{},1000)`, { maxOutputBytes: 1000 }, "ESTIMATOR_OUTPUT_TOO_LARGE"],
    ["a failing exit", `console.log(JSON.stringify(${answer}));process.exitCode=2`, {}, "ESTIMATOR_FAILED"],
    ["garbage", `console.log("thread 'main' panicked")`, {}, "ESTIMATE_BAD_OUTPUT"],
    ["another shape", `console.log("{}")`, {}, "ESTIMATE_BAD_OUTPUT"],
  ])("refuses %s", async (_, script, options, code) => {
    await expect(run(script, options)).rejects.toMatchObject({ code });
  });

  it("refuses a program that is not there", async () => {
    await expect(localProcessEstimator(`/nonexistent/${StrKey.encodeContract(Buffer.alloc(32))}`)(request)).rejects.toMatchObject({ code: "ESTIMATOR_FAILED" });
  });
});
