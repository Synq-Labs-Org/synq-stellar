/** FIXTURE: the ledger and every submission here are invented; nothing reaches a network. */
import { describe, expect, it } from "vitest";
import { hash, Keypair, Networks, type rpc, type Transaction } from "../../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { DAY_LEDGERS } from "../../../packages/storage-lifecycle/src/plan.ts";
import { code, instance } from "../../../packages/storage-lifecycle/src/keys.ts";
import { contractId, FixtureLedger, LATEST } from "../../../packages/storage-lifecycle/test/fixture-ledger.ts";
import { parseOptions, run, type Deps, type Options, type Pending } from "../../../scripts/maintenance/extend-contract-lifetime.ts";

const LIMITS = { footprintEntries: 400, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 200, diskReadBytes: 200_000, maxExtendTo: 3_110_399 };
const key = Keypair.random();
const contracts = { router: contractId("router"), factory: contractId("factory") };
const options = (over: Partial<Options> = {}): Options => ({ contracts, source: key.publicKey(), warnDays: 60, extendBelowDays: 45, extendToDays: 90, send: false, maxStroops: null, ...over });

function setup(days: number, answers: { send?: string; get?: string[] } = {}) {
  const ledger = new FixtureLedger();
  for (const [name, id] of Object.entries(contracts)) ledger.putContract(id, name, {}, LATEST + days * DAY_LEDGERS);
  const sent: Transaction[] = [];
  const lines: string[] = [];
  let pending: Pending | null = null;
  const get = [...(answers.get ?? ["SUCCESS"])];
  const server = {
    ...ledger.port,
    sendTransaction: async (tx: Transaction) => { sent.push(tx); return { status: answers.send ?? "PENDING" }; },
    getTransaction: async () => ({ status: get.length > 1 ? get.shift()! : get[0]!, latestLedgerCloseTime: 1, oldestLedgerCloseTime: 0 }) as unknown as rpc.Api.GetTransactionResponse,
  } as unknown as RpcPort;
  const deps: Deps = {
    server, passphrase: Networks.TESTNET, limits: LIMITS, print: (l) => lines.push(l), wait: async () => {}, signer: () => key,
    pending: { read: () => pending, write: (p) => { pending = p; } },
  };
  return { ledger, deps, sent, lines, pending: () => pending };
}

describe("extending the router's and factory's lifetime", () => {
  it("reads instance and code of both and does nothing while they have long to live", async () => {
    const s = setup(100);
    expect(await run(options(), s.deps)).toEqual({ warnings: 0, sent: [] });
    expect(s.lines.filter((l) => l.includes("days left"))).toHaveLength(4);
    expect(s.sent).toHaveLength(0);
  });

  it("warns before it would extend", async () => {
    const s = setup(50);
    expect((await run(options(), s.deps)).warnings).toBe(4);
    expect(s.lines.at(-1)).toMatch(/nothing to extend/);
  });

  it("is a dry run unless told to send", async () => {
    const s = setup(40);
    await run(options(), s.deps);
    expect(s.lines.at(-1)).toMatch(/dry run/);
    expect(s.sent).toHaveLength(0);
  });

  it("sends one extension of the four entries, within the ceiling", async () => {
    const s = setup(40);
    const result = await run(options({ send: true, maxStroops: 1_000_000n }), s.deps);
    expect(result.sent).toHaveLength(1);
    const [tx] = s.sent;
    expect(tx!.operations.map((o) => o.type)).toEqual(["extendFootprintTtl"]);
    const footprint = (tx!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: { resources: { footprint: { readOnly: { toXdr(f: string): string }[] } } } } } } }).v1.tx.ext.sorobanData.resources.footprint.readOnly;
    expect(footprint).toBeDefined();
    expect(s.pending()).toBeNull();
  });

  it("sends nothing over its ceiling, or without one", async () => {
    const s = setup(40);
    await expect(run(options({ send: true, maxStroops: 10n }), s.deps)).rejects.toThrow(/over the ceiling/);
    await expect(run(options({ send: true }), s.deps)).rejects.toThrow(/--max-stroops/);
    expect(s.sent).toHaveLength(0);
  });

  it("keeps the hash of an unsettled send and sends nothing new until it is settled", async () => {
    const s = setup(40, { get: ["NOT_FOUND"] });
    const send = options({ send: true, maxStroops: 1_000_000n });
    await expect(run(send, s.deps)).rejects.toThrow(/UNKNOWN/);
    expect(s.pending()!.hash).toMatch(/^[0-9a-f]{64}$/);
    await expect(run(send, s.deps)).rejects.toThrow(/Nothing new is sent/);
    expect(s.sent).toHaveLength(1);
  });

  it("goes on once the earlier hash is found", async () => {
    const s = setup(100, { get: ["SUCCESS"] });
    s.deps.pending.write({ hash: "a".repeat(64), xdr: "", maxTime: 1 });
    await run(options(), s.deps);
    expect(s.lines[0]).toMatch(/SUCCESS/);
    expect(s.pending()).toBeNull();
  });

  it("does not treat a contract it cannot see as healthy", async () => {
    const s = setup(100);
    s.ledger.entries.delete(code(Buffer.from(hash(Buffer.from("router"))), "x").id);
    await expect(run(options(), s.deps)).rejects.toThrow(/router code: absent/);
    s.ledger.entries.delete(instance(contracts.factory, "x").id);
    await expect(run(options(), s.deps)).rejects.toThrow(/factory instance: not found/);
  });

  it("refuses thresholds at which members would already be paying", async () => {
    await expect(run(options({ extendBelowDays: 30 }), setup(100).deps)).rejects.toThrow(/30 </);
  });

  it("is a dry run by default and refuses other networks", async () => {
    const parsed = parseOptions([], { router: "r", factory: "f", sponsor: "g" });
    expect(parsed.options).toMatchObject({ send: false, maxStroops: null });
    const mainnet = { getNetwork: async () => ({ passphrase: Networks.PUBLIC }) } as unknown as RpcPort;
    await expect(createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org", server: mainnet }).rpc()).rejects.toThrow("NETWORK_MISMATCH");
  });
});
