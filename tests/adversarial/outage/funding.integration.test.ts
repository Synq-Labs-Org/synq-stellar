/**
 * FAULT INJECTION. The real attestation client, funding service, Stellar port, pipeline and Postgres against a
 * misbehaving local attestation service and RPC. Burns, messages and the chain are FIXTURE (LOCAL_UNIT data).
 */
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPipeline, keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { FixtureRpc, Keypair, xdr } from "../../../packages/chain-stellar/test/fixtures.ts";
import { createFunding, createStellarPort, type FundingPorts } from "../../../packages/funding/src/index.ts";
import { Address, scValToNative, Transaction } from "../../../packages/identity/test/sdk.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { fundingStep } from "../../../workers/workflow/src/funding-step.ts";
import { database, Fixture, NOW, readyDeposit } from "../../integration/funding/support.ts";
import { faultAttestation } from "./fault-attestation.ts";
import { faultRpc, type FaultRpc } from "./fault-rpc.ts";
import { HUGE, type Fault } from "./fault-server.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
let db: Awaited<ReturnType<typeof database>>;
let iris: Awaited<ReturnType<typeof faultAttestation>>;
let server: FaultRpc;
let chain: Fixture;
let stellarRpc: FixtureRpc;

beforeAll(async () => { db = await database(); });
afterAll(async () => { await db.drop(); });

/** The fixture chain seen through RPC: nonce reads, and the effect of each call that lands. */
function rpcOver(c: Fixture, rpc: FixtureRpc) {
  const base = rpc.asPort();
  const invoke = (tx: Transaction) => {
    const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
    return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args };
  };
  const bytes = (v: xdr.ScVal) => Buffer.from(scValToNative(v) as Uint8Array).toString("hex");
  return {
    ...base,
    simulateTransaction: (async (tx: Transaction, r: undefined, mode: "record") => {
      const { fn, args } = invoke(tx);
      if (fn !== "is_nonce_used") return base.simulateTransaction(tx, r, mode);
      return { _parsed: true, id: "FIXTURE", latestLedger: rpc.ledger, events: [], minResourceFee: "0", result: { auth: [], retval: xdr.ScVal.scvBool(c.used.has(bytes(args[0]!))) } };
    }) as typeof base.simulateTransaction,
    sendTransaction: (async (tx: Transaction) => {
      const sent = await base.sendTransaction(tx);
      const { contract, fn, args } = invoke(tx);
      if (fn === "mint_and_forward") c.mint(`0x${bytes(args[0]!)}`);
      if (fn === "finalize") c.finalizeReceiver(contract);
      return sent;
    }) as typeof base.sendTransaction,
  };
}

/** The service as the workflow worker builds it, with fault servers where the outside world is. */
function service() {
  const client = server.client();
  const relayer = Keypair.random();
  const pipeline = createPipeline({ client, store: createExecutionStore(db.pool), envelopeSigner: keypairEnvelopeSigner(relayer), poll: { attempts: 2, intervalMs: 1 } });
  const real = createStellarPort({ client, pipeline, source: relayer.publicKey(), maxFeeStroops: 1_000_000n, db: db.pool });
  const fixture = chain.ports();
  const ports: FundingPorts = { ...fixture, attestations: iris.client, stellar: { ...fixture.stellar, isNonceUsed: real.isNonceUsed, execute: real.execute } };
  return createFunding(db.pool, ports);
}

beforeEach(async () => {
  chain = new Fixture();
  stellarRpc = new FixtureRpc();
  server = await faultRpc(rpcOver(chain, stellarRpc));
  iris = await faultAttestation();
});
afterEach(async () => {
  await server.close();
  await iris.close();
});

const answers = new Map<string, { message: string; attestation: string }>();
const complete = (m: { message: string; attestation: string }) => ({ body: { messages: [{ ...m, status: "complete" }] } });
const healthy = () => {
  iris.state.reply = (tx) => (answers.has(tx) ? complete(answers.get(tx)!) : { status: 404, body: {} });
  delete iris.state.fault;
};

async function burned() {
  const { intent } = await readyDeposit(db, chain, "CCTP");
  const sourceTx = `0x${randomBytes(32).toString("hex")}`;
  const m = chain.burnLanded(sourceTx, intent);
  answers.set(sourceTx, { message: m.attested, attestation: "0x01" });
  const funding = service();
  await funding.recordSourceTx(intent.id, sourceTx);
  await funding.confirmSource(intent.id);
  return { funding, intent, sourceTx, ...m };
}
const claims = async (id: string) => (await db.pool.query("SELECT 1 FROM bridge_messages WHERE intent_id = $1", [id])).rowCount;
const step = (funding: ReturnType<typeof service>, id: string) => fundingStep(funding, id, chain.now).catch((e: unknown) => ({ outcome: null, thrown: e }));

async function untilCredited(funding: ReturnType<typeof service>, ids: string[]) {
  for (let pass = 0; pass < 6; pass++) for (const id of ids) await step(funding, id);
  return Promise.all(ids.map(async (id) => (await funding.store.get(id)).state));
}

describe("attestation outage", () => {
  const pending: [string, () => void][] = [
    ["not found", () => { iris.state.reply = () => ({ status: 404, body: {} }); }],
    ["pending_confirmations", () => { iris.state.reply = () => ({ body: { messages: [{ message: "0x", attestation: "PENDING", status: "pending_confirmations" }] } }); }],
    ["server errors", () => { iris.state.fault = "500"; }],
    ["timeouts", () => { iris.state.fault = "hang"; }],
    ["429", () => { iris.state.fault = "429"; }],
    ["not JSON", () => { iris.state.fault = "garbage"; }],
    ["a huge body", () => { iris.state.fault = "huge"; }],
    ["another shape", () => { iris.state.reply = () => ({ body: { messages: "none" } }); }],
    ["a refusal status", () => { iris.state.reply = () => ({ status: 403, body: {} }); }],
    ["a huge field", () => { iris.state.reply = () => ({ body: { messages: [{ message: HUGE, attestation: "0x01", status: "complete" }] } }); }],
  ];

  it.each(pending)("%s: stays open with nothing claimed or minted, then credits once", async (_name, inject) => {
    const d = await burned();
    inject();
    for (let i = 0; i < 2; i++) expect((await step(d.funding, d.intent.id)).outcome).toBeNull();
    // Long after expiry and its grace, a burn that happened is still followed.
    chain.now = NOW + 30 * 86_400;
    expect((await step(d.funding, d.intent.id)).outcome).toBeNull();
    const row = await d.funding.store.get(d.intent.id);
    expect(row.state).toBe("ATTESTING");
    expect(row.flags).toContain("EXPIRED_POST_BURN");
    expect([await claims(d.intent.id), server.sends()]).toEqual([0, 0]);
    chain.now = NOW;
    healthy();
    expect(await untilCredited(d.funding, [d.intent.id])).toEqual(["CREDITED"]);
    expect(server.sends()).toBe(2);
  });

  it("a 429 asks the workflow to wait out the block", async () => {
    const d = await burned();
    iris.state.fault = "429";
    expect(await step(d.funding, d.intent.id)).toMatchObject({ outcome: null, retryAfterSeconds: 300 });
  });

  it("an attestation for another message is not claimed, minted or credited", async () => {
    const other = await burned();
    const d = await burned();
    healthy();
    iris.state.reply = () => complete(answers.get(other.sourceTx)!);
    await step(d.funding, d.intent.id);
    await step(d.funding, d.intent.id);
    const row = await d.funding.store.get(d.intent.id);
    expect([row.state, row.flags.includes("UNKNOWN"), await claims(d.intent.id), server.sends()]).toEqual(["ATTESTING", true, 0, 0]);
    healthy();
    expect(await untilCredited(d.funding, [d.intent.id])).toEqual(["CREDITED"]);
  });

  it("a damaged attestation signature is fetched again once the service recovers", async () => {
    const d = await burned();
    // The right message with wrong signature bytes. FIXTURE chain: it refuses them in simulation, as signature checks would.
    iris.state.reply = () => complete({ message: d.attested, attestation: "0xdead" });
    const port = rpcOver(chain, stellarRpc);
    server.state.node = () => ({
      ...port,
      simulateTransaction: (async (tx: Transaction, r: undefined, mode: "record") => {
        const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
        const bad = call.functionName.toString() === "mint_and_forward" && Buffer.from(scValToNative(call.args[1]!) as Uint8Array).toString("hex") !== "01";
        return bad ? { _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], error: "FIXTURE bad attestation" } : port.simulateTransaction(tx, r, mode);
      }) as typeof port.simulateTransaction,
    });
    await step(d.funding, d.intent.id);
    healthy();
    expect(await untilCredited(d.funding, [d.intent.id])).toEqual(["CREDITED"]);
  });
});

describe("RPC outage during relay", () => {
  const on = (method: string, fault: Fault) => (call: { method: string }) => (call.method === method ? fault : undefined);

  it("a mint accepted before the timeout is not sent again", async () => {
    const d = await burned();
    healthy();
    server.state.fault = on("sendTransaction", "hang-after");
    await step(d.funding, d.intent.id);
    server.heal();
    expect(await untilCredited(d.funding, [d.intent.id])).toEqual(["CREDITED"]);
    expect([server.sends(), stellarRpc.sent.length]).toEqual([2, 2]);
  });

  it("a mint that never arrived stays UNKNOWN and is sent anew only after expiry is proven", async () => {
    const d = await burned();
    healthy();
    server.state.fault = on("sendTransaction", "hang");
    await step(d.funding, d.intent.id);
    server.heal();
    await step(d.funding, d.intent.id);
    await step(d.funding, d.intent.id);
    const row = await d.funding.store.get(d.intent.id);
    expect([row.state, row.flags.includes("UNKNOWN"), server.sends()]).toEqual(["DEST_SUBMITTED", true, 1]);
    stellarRpc.now += 1000;
    expect(await untilCredited(d.funding, [d.intent.id])).toEqual(["CREDITED"]);
    // The lost mint, its replacement and the finalize.
    expect([server.sends(), stellarRpc.sent.length]).toEqual([3, 2]);
  });

  it("a backlog built up during the outage drains with one mint and one finalize each", async () => {
    const deposits = [await burned(), await burned(), await burned(), await burned()];
    healthy();
    const { funding } = deposits[0]!;
    const ids = deposits.map((d) => d.intent.id);
    let down = false;
    server.state.fault = (call) => {
      if (down) return "429";
      if (call.method !== "sendTransaction") return undefined;
      down = true;
      return "reset-after";
    };
    for (const id of ids) await step(funding, id);
    for (const id of ids) await step(funding, id);
    expect(server.sends()).toBe(1);
    server.heal();
    expect(await untilCredited(funding, ids)).toEqual(Array(4).fill("CREDITED"));
    expect([server.sends(), new Set(stellarRpc.sent).size]).toEqual([8, 8]);
  }, 60_000);
});
