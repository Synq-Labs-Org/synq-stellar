/** Checks of scripts/live/asset-group.ts. Offline: the RPC is a made-up fixture and nothing is read from a network. */
import { describe, expect, it } from "vitest";
import { Account, Keypair, Networks, StrKey, TransactionBuilder, type Transaction } from "../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../packages/chain-stellar/src/client.ts";
import {
  computedFee, dryRun, plan, send, sendingCeiling, total, type Keys, type Ports, type Rates, type Role, type RunState, type World,
} from "../../scripts/live/asset-group.ts";

const START = 1_800_000_000;
const DAY = 86_400;
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

const operationKey = (tx: Transaction) => tx.operations.map((o) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? `${v}` : v))).join();

/** A made-up RPC that answers as testnet does, applies whatever is sent, and counts it. */
function fixture(options: { passphrase?: string; contractsExist?: boolean } = {}) {
  const sent: Transaction[] = [];
  const applied = new Map<string, Transaction>();
  // One operation may be refused more than once, for a different reason each time: in the plan's order.
  const refusals = new Map<string, number[]>();
  const settings = {
    contractCompute: { feeRatePerInstructionsIncrement: 25 },
    contractLedgerCost: {
      feeDiskReadLedgerEntry: 6_250, feeWriteLedgerEntry: 10_000, feeDiskRead1Kb: 1_786, sorobanStateTargetSizeBytes: 1_000_000,
      rentFee1KbSorobanStateSizeLow: -10_000, rentFee1KbSorobanStateSizeHigh: 10_000, sorobanStateRentFeeGrowthFactor: 5_000,
    },
    stateArchivalSettings: { persistentRentRateDenominator: 1_215 },
    liveSorobanStateSizeWindow: [500_000n],
    contractLedgerCostExt: { feeWrite1Kb: 3_500 },
    contractHistoricalData: { feeHistorical1Kb: 16_235 },
    contractBandwidth: { feeTxSize1Kb: 1_624 },
    contractEvents: { feeContractEvents1Kb: 10_000 },
  };
  let applies = true;
  let closed = START;
  const server = {
    getNetwork: async () => ({ passphrase: options.passphrase ?? Networks.TESTNET }),
    getAccount: async (at: string) => new Account(at, "1"),
    getLedgerEntries: async (key: { type: string }) => ({
      entries: key.type === "configSetting" ? [{ val: { configSetting: settings } }] : options.contractsExist ? [{}] : [],
    }),
    simulateTransaction: async (tx: Transaction) => {
      const code = refusals.get(operationKey(tx))?.shift();
      return code ? { error: `HostError: Error(Contract, #${code})` } : { minResourceFee: "1000", transactionData: {} };
    },
    prepareTransaction: async (tx: Transaction) => tx,
    sendTransaction: async (tx: Transaction) => {
      sent.push(tx);
      if (applies) applied.set(Buffer.from(tx.hash()).toString("hex"), tx);
      return { status: "PENDING" };
    },
    getTransaction: async (hash: string) => {
      const tx = applied.get(hash);
      return tx
        ? { status: "SUCCESS", ledger: 1, createdAt: closed, envelopeXdr: tx.toXdr(), resultXdr: { feeCharged: "100" }, events: {} }
        : { status: "NOT_FOUND", latestLedgerCloseTime: closed, oldestLedgerCloseTime: 0 };
    },
  };
  return {
    server, sent, applied, refusals,
    stopApplying: () => { applies = false; },
    apply: () => { applies = true; },
    closeAt: (time: number) => { closed = time; },
  };
}

function setup(rpcFixture = fixture(), state: RunState = { pending: {}, txs: {}, values: {} }) {
  const held = new Map<Role, Keypair>();
  const keys: Keys = (role) => held.get(role) ?? (held.set(role, Keypair.random()), held.get(role)!);
  const world: World = {
    client: createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org", server: rpcFixture.server as unknown as RpcPort }),
    keys, wasm: { vault: Buffer.from("vault"), mandate: Buffer.from("mandate"), authority: Buffer.from("authority") },
    codeHash: async () => "ab".repeat(32), start: START,
    oracle: { reflector: contract(1), chainlink: contract(2), feedXlm: "01".repeat(32), feedUsdc: "02".repeat(32) },
  };
  const saved: string[] = [];
  const ports: Ports = {
    world, state, save: () => { saved.push(JSON.stringify(state)); }, send: { maxStroops: 1_000_000_000n },
    sleep: async () => {}, now: async () => START + 15 * DAY,
  };
  return { rpc: rpcFixture, world, ports, saved, state };
}

/** Makes the fixture refuse the calls the plan expects the contracts to refuse. */
async function refuse(world: World, rpcFixture: ReturnType<typeof fixture>) {
  for (const step of plan(world).steps.filter((s) => s.refused)) {
    const tx = new TransactionBuilder(new Account(world.keys(step.source).publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(await step.operation()).setTimeout(90).build();
    const key = operationKey(tx);
    rpcFixture.refusals.set(key, [...(rpcFixture.refusals.get(key) ?? []), step.refused!]);
  }
}

describe("asset-group: the plan", () => {
  it("builds every operation, so every version of the terms is valid", async () => {
    const { world } = setup();
    const { steps } = plan(world);
    for (const step of steps) await step.operation();
    expect(new Set(steps.map((s) => s.label)).size).toBe(steps.length);
    expect(steps.filter((s) => s.refused).length).toBeGreaterThan(0);
  });
});

describe("asset-group: testnet only", () => {
  it("refuses an endpoint that reports another network, and neither sends nor saves", async () => {
    const { rpc: fake, ports, saved } = setup(fixture({ passphrase: Networks.PUBLIC }));
    await expect(dryRun(ports)).rejects.toThrow();
    await expect(send(ports)).rejects.toThrow();
    expect(fake.sent).toHaveLength(0);
    expect(saved).toHaveLength(0);
  });
  it("refuses to be configured for another network", () => {
    expect(() => createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org", passphrase: Networks.PUBLIC })).toThrow();
  });
  it("sends only with --send, the environment switch and a ceiling", () => {
    expect(sendingCeiling([], {})).toBeUndefined();
    expect(sendingCeiling([], { SYNC_SEND_TESTNET: "1" })).toBeUndefined();
    expect(() => sendingCeiling(["--send"], {})).toThrow(/SYNC_SEND_TESTNET/);
    expect(() => sendingCeiling(["--send"], { SYNC_SEND_TESTNET: "1" })).toThrow(/--max-xlm/);
    expect(sendingCeiling(["--send", "--max-xlm", "100"], { SYNC_SEND_TESTNET: "1" })).toEqual({ maxStroops: 1_000_000_000n });
  });
});

describe("asset-group: dry run", () => {
  it.each([false, true])("sends and saves nothing (contracts there: %s)", async (contractsExist) => {
    const { rpc: fake, world, ports, saved } = setup(fixture({ contractsExist }));
    const lines = await dryRun(ports);
    expect(lines).toHaveLength(plan(world).steps.length);
    expect(fake.sent).toHaveLength(0);
    expect(saved).toHaveLength(0);
    expect(lines.find((l) => l.label === "upload:vault")).toMatchObject({ how: "simulated", stroops: 1_100n });
    expect(lines.find((l) => l.label === "usdc:deposit:alice")!.how).toBe(contractsExist ? "simulated" : "computed");
    expect(total(lines)).toBeGreaterThan(0n);
  });
  it("prices more written bytes higher", () => {
    const rates: Rates = {
      instructionsPer10k: 25, readEntry: 6_250, writeEntry: 10_000, read1kb: 1_786, write1kb: 3_500, history1kb: 16_235,
      bandwidth1kb: 1_624, events1kb: 10_000, rentPer1kb: 1_000, rentDenominator: 1_215,
    };
    expect(computedFee("exit", rates)).toBeGreaterThan(computedFee("approve", rates));
  });
});

describe("asset-group: the journal", () => {
  it("saves the hash before sending, runs every step once, and a rerun sends nothing", async () => {
    const run = setup();
    await refuse(run.world, run.rpc);
    const original = run.rpc.server.sendTransaction;
    run.rpc.server.sendTransaction = async (tx) => {
      expect(run.saved.at(-1)).toContain(Buffer.from(tx.hash()).toString("hex"));
      return original(tx);
    };
    const lines = await send(run.ports);
    const calls = plan(run.world).steps.filter((s) => !s.refused);
    expect(run.rpc.sent).toHaveLength(calls.length);
    expect(Object.keys(run.state.txs)).toHaveLength(calls.length);
    expect(lines.every((l) => l.how === "done" || l.how === "refused")).toBe(true);
    await send(run.ports);
    expect(run.rpc.sent).toHaveLength(calls.length);
  });

  it("stops before a step whose day has not come", async () => {
    const run = setup();
    await refuse(run.world, run.rpc);
    const lines = await send({ ...run.ports, now: async () => START });
    expect(lines.filter((l) => l.how === "not yet").map((l) => l.label)).toContain("usdc:pay-out");
    expect(run.state.txs["usdc:terms3:activate"]).toBeUndefined();
  });

  it("after a crash once the transaction was applied, looks the hash up and does not send again", async () => {
    const run = setup();
    const original = run.rpc.server.sendTransaction;
    run.rpc.server.sendTransaction = async (tx) => { await original(tx); throw new Error("connection lost"); };
    await expect(send(run.ports)).rejects.toThrow("connection lost");
    const crashed = JSON.parse(run.saved.at(-1)!) as RunState;
    const label = Object.keys(crashed.pending)[0]!;
    run.rpc.server.sendTransaction = async () => { throw new Error("stop after the first step"); };
    const rerun = setup(run.rpc, crashed);
    await expect(send({ ...rerun.ports, world: run.world })).rejects.toThrow("stop after the first step");
    expect(crashed.txs[label]!.hash).toBe(Buffer.from(run.rpc.sent[0]!.hash()).toString("hex"));
    expect(run.rpc.sent).toHaveLength(1);
  });

  it("after a crash before it was applied, resends only the stored bytes while they can still be included", async () => {
    const run = setup();
    run.rpc.stopApplying();
    await expect(send(run.ports)).rejects.toThrow(/UNKNOWN outcome/);
    const first = run.rpc.sent[0]!;
    run.rpc.apply();
    const original = run.rpc.server.sendTransaction;
    run.rpc.server.sendTransaction = async (tx) => {
      if (run.rpc.sent.length > 1) throw new Error("stop after the first step");
      return original(tx);
    };
    await expect(send(run.ports)).rejects.toThrow("stop after the first step");
    expect(run.rpc.sent[1]!.toXdr()).toBe(first.toXdr());
  });

  it("builds a new transaction only once the stored one has expired", async () => {
    const run = setup();
    run.rpc.stopApplying();
    await expect(send(run.ports)).rejects.toThrow(/UNKNOWN outcome/);
    const stored = Object.values(run.state.pending)[0]!;
    run.rpc.closeAt(stored.maxTime + 1);
    run.rpc.apply();
    run.rpc.server.getAccount = async (at) => new Account(at, "2");
    let built = 0;
    run.rpc.server.prepareTransaction = async (tx) => { built++; return tx; };
    run.rpc.server.sendTransaction = async () => { throw new Error("stop at the new one"); };
    await expect(send(run.ports)).rejects.toThrow("stop at the new one");
    // The first step is a trustline, which needs no preparation; its replacement is saved under another hash.
    expect(built).toBe(0);
    expect(Object.values(run.state.pending)[0]!.hash).not.toBe(stored.hash);
  });

  it("sends nothing whose fee would pass the ceiling", async () => {
    const run = setup();
    await expect(send({ ...run.ports, send: { maxStroops: 1n } })).rejects.toThrow(/not sent/);
    expect(run.rpc.sent).toHaveLength(0);
    expect(run.state.pending).toEqual({});
  });
});
