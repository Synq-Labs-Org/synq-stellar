/** LOCAL_UNIT: the operator's proof against a real local Postgres, both keepers, and labelled fixture vaults. */
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Keypair, nativeToScVal, SorobanDataBuilder, TransactionBuilder, Account, Contract, xdr, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAssetKeeper } from "../../../packages/asset-groups/src/index.ts";
import { createChainClient, keypairEnvelopeSigner, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { fixtureContract } from "../../../packages/chain-stellar/test/fixtures.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { createPool, GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { addUnwindConsent, createKeeper, listRedemptions } from "../../../packages/redemption/src/index.ts";
import { account, fixtureGroup, usdc, workerKey } from "../../../packages/redemption/test/fixture-vault.ts";
import { operate } from "../src/held-withdrawals/operator.ts";
import { examine, listHeld, settle, type ProofDeps } from "../src/held-withdrawals/proof.ts";

const one = account("one");
const poll = { attempts: 2, intervalMs: 1 };
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const addr = (a: string) => Address.fromString(a).toScVal();

/**
 * A node in front of a fixture chain. A send is held in the air instead of applied; the node's memory of transactions is
 * gone, so a lookup proves nothing; and it serves account entries. `deliver` lets the held bytes reach the ledger late.
 */
function flaky(chain: { now: number; ledger: number }, inner: () => Promise<RpcPort>, over: Record<string, unknown> = {}) {
  const air: Transaction[] = [];
  const node = { air, losing: true, sequence: null as bigint | null, lookup: null as string | null, requestLedger: 0, events: true };
  const port = {
    getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
    ...Object.fromEntries(["getAccount", "getLatestLedger", "getHealth"].map((name) =>
      [name, async (...args: unknown[]) => ((await inner()) as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args)])),
    getEvents: async (query: unknown) => node.events ? (await inner()).getEvents(query as never) : { events: [], cursor: `${BigInt(chain.ledger) << 32n}-0` },
    getLedgerEntries: async (key: xdr.LedgerKey) => {
      if (key.type !== "account") return (await inner()).getLedgerEntries(key);
      const source = air[0]?.source;
      const sequence = node.sequence ?? BigInt(air[0]?.sequence ?? "1") - 1n;
      return { latestLedger: chain.ledger, entries: source ? [{ val: { type: "account", account: { seqNum: sequence } } }] : [] };
    },
    simulateTransaction: async (...args: unknown[]) => {
      const answer = await (await inner()).simulateTransaction(args[0] as never, args[1] as never, args[2] as never);
      return node.requestLedger ? { ...answer, latestLedger: node.requestLedger } : answer;
    },
    sendTransaction: async (tx: Transaction) => {
      if (!node.losing) return (await inner()).sendTransaction(tx);
      air.push(tx);
      throw new Error("FIXTURE response lost");
    },
    // The node forgot what was lost in the air; it still answers for what it took itself.
    getTransaction: async (hash: string) => !air.some((tx) => Buffer.from(tx.hash()).toString("hex") === hash) ? (await inner()).getTransaction(hash) : {
      txHash: hash, latestLedger: chain.ledger, latestLedgerCloseTime: String(chain.now), oldestLedger: chain.ledger,
      oldestLedgerCloseTime: String(chain.now), status: node.lookup ?? "NOT_FOUND",
      ...(node.lookup ? { ledger: chain.ledger, resultXdr: { feeCharged: 3000n }, returnValue: undefined } : {}),
    },
    ...over,
  } as unknown as RpcPort;
  return {
    node,
    client: createChainClient({ rpcUrl: "https://fixture.invalid", server: port }),
    deliver: async () => (await inner()).sendTransaction(air[0]!),
  };
}

type Fixture = Awaited<ReturnType<typeof fixtureGroup>>;
let f: Fixture;
let net: ReturnType<typeof flaky>;
let logs: string[];

beforeEach(async () => {
  f = await fixtureGroup();
  f.chain.deposit(one, usdc(100));
  net = flaky(f.chain, () => f.chain.client().rpc());
  logs = [];
});
afterEach(async () => { await f.drop(); });

const signer = keypairEnvelopeSigner(workerKey());
const tick = () => createKeeper({
  pool: f.pool, client: net.client, signer, pins: GROUP_WASM_PINS, maxFeeStroops: 10_000_000n, retryAfterSeconds: 0, poll, log: (line) => logs.push(line),
}).tick(f.groupId);
const deps = (over: Partial<ProofDeps> = {}): ProofDeps => ({ pool: f.pool, client: net.client, pins: GROUP_WASM_PINS, now: () => f.chain.now, ...over });
const executions = async () => (await f.pool.query<{ id: string; state: string; denial_code: string | null }>(
  "SELECT id, state, denial_code FROM executions ORDER BY updated_at")).rows;
const resolutions = async () => (await f.pool.query("SELECT outcome, operator, reason, evidence FROM withdrawal_resolutions")).rows;
const rows = () => listRedemptions(f.pool, f.groupId);
/** A request paid for, with the answer lost and the time bound passed. */
async function held(deadline = 3600) {
  const id = f.chain.request(one, usdc(40), 1n, deadline);
  await tick();
  const [h] = await listHeld(f.pool);
  return { id, execution: h!.executionId };
}
const passBound = () => { f.chain.now += 200; f.chain.ledger += 40; };
const by = (outcome: "paid" | "cancelled" | "not-landed", execution: string, over: Partial<ProofDeps> = {}) =>
  settle(deps(over), { executionId: execution, outcome, operator: "FIXTURE operator", reason: "node history lost" });
const refused = async (promise: Promise<unknown>, missing: RegExp) =>
  expect(promise).rejects.toMatchObject({ code: "RESOLUTION_NOT_PROVEN", detail: { missing: expect.stringMatching(missing) } });

/** Another account's transaction, applied to the same fixture ledger. */
async function someoneElse(fn: string, ...args: xdr.ScVal[]) {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "7"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(new Contract(f.chain.vault).call(fn, ...args)).setTimeout(0).build();
  await (await f.chain.client().rpc()).sendTransaction(tx);
}

describe("a withdrawal transaction with no answer (LOCAL_UNIT, fixture chain)", () => {
  it("proves nothing before the time bound, and nothing through a node that is behind", async () => {
    const { execution } = await held();
    expect(await executions()).toMatchObject([{ state: "UNKNOWN" }]);
    await refused(by("not-landed", execution), /time bound has not passed/);
    await refused(by("paid", execution), /time bound has not passed/);

    // A node that stopped before the bound: its own newest ledger is what counts, and it is old.
    await refused(by("not-landed", execution, { now: () => f.chain.now + 600 }), /node is behind/);
    passBound();
    await refused(by("not-landed", execution, { now: () => f.chain.now + 600 }), /node is behind/);
    // The request is answered from an older ledger than the one that passed the bound.
    net.node.requestLedger = f.chain.ledger - 40;
    await refused(by("not-landed", execution), /older than ledger/);
    expect(await executions()).toMatchObject([{ state: "UNKNOWN" }]);
    expect(await resolutions()).toEqual([]);
    expect(f.chain.sent).toEqual([]);
  });

  it("is never settled by the worker, even when the proof is complete", async () => {
    const { execution } = await held();
    passBound();
    expect((await examine(deps(), execution)).proven).toBe("not-landed");
    await tick();
    await tick();
    expect(await executions()).toMatchObject([{ state: "UNKNOWN" }]);
    expect(net.node.air).toHaveLength(1);
  });

  it("can be tried again once settled as not landed, and is paid exactly once", async () => {
    const { execution } = await held();
    passBound();
    await refused(by("paid", execution), /the chain shows not-landed, not paid/);
    await refused(by("cancelled", execution), /not cancelled/);
    expect(await by("not-landed", execution)).toMatchObject({ outcome: "not-landed", already: false });
    expect(await executions()).toMatchObject([{ state: "FAILED", denial_code: "SETTLED_NOT_INCLUDED" }]);
    expect(await resolutions()).toMatchObject([{
      outcome: "not-landed", operator: "FIXTURE operator", reason: "node history lost",
      evidence: { request: { present: true }, node: { ledger: f.chain.ledger }, held: { executionId: execution } },
    }]);
    await expect(f.pool.query("DELETE FROM withdrawal_resolutions")).rejects.toThrow();

    // Settled twice: the second changes nothing, and a different answer is refused.
    expect(await by("not-landed", execution)).toMatchObject({ already: true });
    await expect(by("paid", execution)).rejects.toMatchObject({ code: "RESOLUTION_CONFLICT" });
    expect(await resolutions()).toHaveLength(1);

    net.node.losing = false;
    await tick();
    await tick();
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(40));
  });

  it("is settled as paid when it landed late, and nothing is sent again", async () => {
    const { id, execution } = await held();
    await net.deliver();
    await refused(by("paid", execution), /time bound has not passed/);
    passBound();
    await refused(by("not-landed", execution), /the chain shows paid/);
    expect(await by("paid", execution)).toMatchObject({ already: false });
    expect(await executions()).toMatchObject([{ state: "CONFIRMED", denial_code: null }]);
    expect(await rows()).toMatchObject([{ requestId: String(id), state: "PAID", payoutAtoms: String(usdc(40)) }]);
    await tick();
    expect(f.chain.sent).toEqual(["execute_redeem"]);
    expect(f.chain.state.wallet[one]).toBe(usdc(40));
  });

  it("says it was paid when somebody else's transaction paid it meanwhile", async () => {
    const { id, execution } = await held();
    await someoneElse("execute_redeem", u64(id));
    passBound();
    expect(await by("paid", execution)).toMatchObject({ already: false });
    expect(await executions()).toMatchObject([{ state: "FAILED", denial_code: "SETTLED_REQUEST_PAID" }]);
    const [row] = await rows();
    expect(row).toMatchObject({ state: "PAID" });
    const ours = Buffer.from(net.node.air[0]!.hash()).toString("hex");
    expect(row!.closingTx).not.toBe(ours);
  });

  it("says cancelled for a cancelled request, and leaves the new one the member made alone", async () => {
    const { id, execution } = await held(600);
    f.chain.now += 700;
    f.chain.ledger += 140;
    await someoneElse("cancel_redeem", addr(one), u64(id));
    const next = f.chain.request(one, usdc(10));
    await refused(by("paid", execution), /the chain shows cancelled/);
    await by("cancelled", execution);
    net.node.losing = false;
    await tick();
    expect((await rows()).map((r) => [r.requestId, r.state])).toEqual([[String(id), "CANCELLED"], [String(next), "PAID"]]);
    expect(f.chain.state.wallet[one]).toBe(usdc(10));
  });

  it("refuses when the request is gone and nothing says how it ended", async () => {
    const { id, execution } = await held();
    await someoneElse("execute_redeem", u64(id));
    passBound();
    net.node.events = false;
    for (const outcome of ["paid", "cancelled", "not-landed"] as const) {
      await refused(by(outcome, execution), /no event and no record/);
    }
    // A record the worker wrote from the chain while it could still read it is enough.
    await f.pool.query("UPDATE redemption_requests SET state = 'PAID', closing_tx = $1 WHERE request_id = $2", ["ab".repeat(32), String(id)]);
    expect(await by("paid", execution)).toMatchObject({ already: false });
  });

  it("is recorded once when two operators settle it at once", async () => {
    const { execution } = await held();
    passBound();
    const second = createPool(`${f.url}?application_name=second-operator`);
    try {
      const both = await Promise.all([by("not-landed", execution), by("not-landed", execution, { pool: second })]);
      expect(both.map((s) => s.already).sort()).toEqual([false, true]);
    } finally {
      await second.end();
    }
    expect(await resolutions()).toHaveLength(1);
  });

  it("leaves everything as it was when it dies before finishing, and finishes the next time", async () => {
    const { id, execution } = await held();
    await net.deliver();
    passBound();
    await expect(by("paid", execution, { checkpoint: () => { throw new Error("FIXTURE crash"); } })).rejects.toThrow("FIXTURE crash");
    expect(await executions()).toMatchObject([{ state: "UNKNOWN" }]);
    expect(await resolutions()).toEqual([]);
    expect(await rows()).toMatchObject([{ requestId: String(id), state: "OPEN" }]);
    expect(await by("paid", execution)).toMatchObject({ already: false });
    expect(await rows()).toMatchObject([{ state: "PAID" }]);
  });

  it("does not let a used sequence number stand in for proof where the request stays either way", async () => {
    f.chain.supply(usdc(100));
    const id = f.chain.request(one, usdc(40));
    await tick();
    await addUnwindConsent(f.pool, { vault: f.chain.vault, requestId: id, pool: f.chain.pool, authEntry: f.chain.consent(one, id) });
    await tick();
    const [h] = await listHeld(f.pool);
    expect(h).toMatchObject({ action: "unwind" });
    passBound();
    // Another of the worker's transactions took the number. An unwind leaves the request there whether it landed or not.
    net.node.sequence = BigInt(net.node.air[0]!.sequence);
    await refused(by("not-landed", h!.executionId), /used this sequence number/);
    net.node.sequence = null;
    expect(await by("not-landed", h!.executionId)).toMatchObject({ already: false });
  });

  it("shouts once after ten minutes with no answer, not before", async () => {
    await held();
    logs = [];
    const keeper = createKeeper({
      pool: f.pool, client: net.client, signer, pins: GROUP_WASM_PINS, maxFeeStroops: 10_000_000n, poll, log: (line) => logs.push(line),
    });
    await keeper.tick(f.groupId);
    expect(logs.filter((l) => l.startsWith("ALARM"))).toEqual([]);
    await f.pool.query("UPDATE executions SET updated_at = now() - interval '11 minutes'");
    await keeper.tick(f.groupId);
    await keeper.tick(f.groupId);
    expect(logs.filter((l) => l.startsWith("ALARM"))).toEqual([expect.stringMatching(/no answer for 11 minutes execution=.* state=UNKNOWN/)]);
  });

  it("has a command line that lists, shows the evidence and settles", async () => {
    const { execution } = await held();
    passBound();
    expect(await operate(deps(), ["list"])).toContain(`${execution} GROUP pay request=1`);
    expect(await operate(deps(), ["show", execution])).toContain("PROVEN: not-landed");
    expect(await operate(deps(), ["settle", execution, "not-landed", "FIXTURE operator", "checked"])).toBe("settled as not-landed");
    expect(await operate(deps(), ["settle", execution, "not-landed", "FIXTURE operator", "checked"])).toMatch(/^already settled/);
    expect(await operate(deps(), ["list"])).toBe("no withdrawal transaction is unresolved");
    await expect(operate(deps(), ["settle", execution, "retry", "a", "b"])).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    await expect(operate(deps(), ["settle", execution, "not-landed", " ", "b"])).rejects.toMatchObject({ code: "REQUEST_INVALID" });
  });
});

describe("the same for an asset group's withdrawal (LOCAL_UNIT, fixture node)", () => {
  const vault = fixtureContract("held asset vault"), member = account("asset member"), requestId = "c3".repeat(32), wasm = "a3".repeat(32);
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let groupId: string;
  const ledger = { now: 2_000_000_000, ledger: 1000, open: true };
  const events: { id: string; ledger: number; txHash: string; topic: xdr.ScVal[]; value: xdr.ScVal }[] = [];
  let node: ReturnType<typeof flaky>;

  const map = (o: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k]! })));
  const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
  const pair = (a: bigint, b: bigint) => xdr.ScVal.scvVec([i128(a), i128(b)]);
  const inner = async () => ({
    getAccount: async (id: string) => new Account(id, "100"),
    getLatestLedger: async () => ({ id: "FIXTURE", sequence: ledger.ledger, closeTime: String(ledger.now) }),
    getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: ledger.ledger }),
    getEvents: async () => ({ events: events.map((e) => ({ ...e, contractId: { toString: () => vault } })), cursor: `${BigInt(ledger.ledger) << 32n}-${events.length}` }),
    getLedgerEntries: async () => ({ latestLedger: ledger.ledger, entries: [{ val: { type: "contractData", contractData: {
      val: { type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(wasm, "hex") } }, storage: null } } } } }] }),
    simulateTransaction: async (tx: Transaction) => {
      const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
      const fn = call.functionName.toString();
      const value = fn === "request"
        ? ledger.open ? map({ shares: i128(5n), min_usdc: i128(0n), min_xlm: i128(0n), deadline: u64(BigInt(2_000_003_600)), earmark: pair(0n, 0n), epoch: xdr.ScVal.scvVec([]) }) : xdr.ScVal.scvVoid()
        : pair(3n, 4n);
      return { _parsed: true, id: "FIXTURE", latestLedger: ledger.ledger, events: [], minResourceFee: "5000",
        transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth: [], retval: value } };
    },
  }) as unknown as RpcPort;

  beforeEach(async () => {
    Object.assign(ledger, { now: 2_000_000_000, ledger: 1000, open: true });
    events.length = 0;
    node = flaky(ledger, inner);
    db = await temporaryDatabase();
    groupId = randomUUID();
    const userId = randomUUID();
    await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,'FIXTURE member',$2)", [userId, "11".repeat(32)]);
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'FIXTURE group',$3)", [groupId, randomBytes(32).toString("hex"), userId]);
    await db.pool.query(
      `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed, mandate, authority, vault,
         mandate_wasm, authority_wasm, vault_wasm, ready_at, created_by) VALUES ($1,'MIXED','USDC',1,1,$2,$3,$4,false,$5,$6,$7,$8,$9,$10,now(),$11)`,
      [groupId, fixtureContract("usdc"), fixtureContract("xlm"), [member], fixtureContract("m"), fixtureContract("a"), vault, "a1".repeat(32), "a2".repeat(32), wasm, userId]);
    await db.pool.query(
      `INSERT INTO asset_withdrawals (group_id, vault, member, request_id, user_id, shares, min_usdc, min_xlm, deadline, operation_id, state)
       VALUES ($1,$2,$3,$4,$5,5,0,0,2000003600,$6,'OPEN')`, [groupId, vault, member, requestId, userId, randomUUID()]);
  });
  afterEach(async () => { await db.drop(); });

  const keeper = () => createAssetKeeper({ pool: db.pool, client: node.client, signer, maxFeeStroops: 10_000_000n, retryAfterSeconds: 0, poll, log: (line) => logs.push(line) });
  const assetDeps = (): ProofDeps => ({ pool: db.pool, client: node.client, pins: GROUP_WASM_PINS, now: () => ledger.now });
  const settled = (outcome: "paid" | "cancelled" | "not-landed", executionId: string) =>
    settle(assetDeps(), { executionId, outcome, operator: "FIXTURE operator", reason: "checked" });
  const row = async () => (await db.pool.query("SELECT state, paid_usdc, paid_xlm, closing_tx FROM asset_withdrawals")).rows[0];

  it("proves a payment that never landed by the request still being there, and then pays once", async () => {
    await keeper().tickAll();
    const [h] = await listHeld(db.pool);
    expect(h).toMatchObject({ kind: "ASSET", action: "pay", member, requestId });
    await refused(settled("not-landed", h!.executionId), /time bound has not passed/);
    ledger.now += 200;
    ledger.ledger += 40;
    await db.pool.query("UPDATE executions SET updated_at = now() - interval '11 minutes'");
    await keeper().tickAll();
    expect(logs.filter((l) => l.startsWith("ALARM"))).toHaveLength(1);
    expect(node.node.air).toHaveLength(1);
    await settled("not-landed", h!.executionId);
    await keeper().tickAll();
    expect(node.node.air).toHaveLength(2);
  });

  it("takes how it ended from the vault's event, with what was paid", async () => {
    await keeper().tickAll();
    const [h] = await listHeld(db.pool);
    ledger.now += 200;
    ledger.ledger += 40;
    ledger.open = false;
    await refused(settled("paid", h!.executionId), /no event and no record/);
    const event = (id: string, who: string) => ({
      id: `FIXTURE-${events.length}`, ledger: ledger.ledger, txHash: "ee".repeat(32),
      topic: [xdr.ScVal.scvSymbol("process_redemption"), addr(who)],
      value: map({ id: xdr.ScVal.scvBytes(Buffer.from(id, "hex")), usdc: i128(3n), xlm: i128(4n) }),
    });
    // Another request, and another member's with the same id, are not this one.
    events.push(event("d4".repeat(32), member), event(requestId, account("someone else")));
    await refused(settled("paid", h!.executionId), /no event and no record/);
    events.push(event(requestId, member));
    await settled("paid", h!.executionId);
    expect(await row()).toEqual({ state: "PAID", paid_usdc: "3", paid_xlm: "4", closing_tx: "ee".repeat(32) });
    await keeper().tickAll();
    expect(await row()).toMatchObject({ state: "PAID" });
  });
});

it("is reached by the command line only, never by the web server", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const users = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.startsWith("held-withdrawals"))
    .filter((file) => readFileSync(join(root, file), "utf8").includes("held-withdrawals"));
  expect(users).toEqual([]);
});
