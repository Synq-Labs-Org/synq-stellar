/**
 * From chat to a working vault through the real HTTP server, database, passkey checks, web client checks and both
 * workers' code. LOCAL_UNIT chain and EMULATOR passkeys: no testnet transaction is made and none is claimed.
 * Temporal is replaced by recording starters here; the workflows have their own tests.
 */
import { randomUUID } from "node:crypto";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import type { MarketReader } from "../../../apps/api/src/market.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { problems, type Expected } from "../../../apps/web/src/lib/approval.ts";
import { agentPublicKey, setAgentPublicKey } from "../../../apps/web/src/lib/pins.ts";
import { verifyPrepared } from "../../../apps/web/src/lib/signing.ts";
import { createPipeline, keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createFunding, createStellarPort } from "../../../packages/funding/src/index.ts";
import { createExecutionStore, GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { migrateSupervisor } from "../../../packages/supervisor/src/postgres/index.ts";
import { parseManifest } from "../../../packages/registry/src/index.ts";
import { STELLAR } from "../../../plugins/cctp/src/index.ts";
import type { Mandate, PreparedOperation } from "../../../packages/schemas/src/index.ts";
import { createProcessor, openLeases } from "../../../workers/execution/src/index.ts";
import { dispatchWork, reconcileOpen, recordDeposits, syncGroups, watchTransfers } from "../../../workers/workflow/src/dispatch.ts";
import { fundingStep } from "../../../workers/workflow/src/funding-step.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../identity-api/support.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { GroupChain } from "./group-chain.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";

const agent = Keypair.random();
const workerSource = Keypair.random();
const POOL = fixtureContract("blend-pool");
const POOL_WASM = "ab".repeat(32);
const poll = { attempts: 2, intervalMs: 1 };

const market: MarketReader = {
  evidence: "LOCAL_UNIT",
  developerDeployed: [],
  pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: POOL_WASM, asset: STELLAR.usdc }],
  read: async () => {
    const at = BigInt(Math.floor(Date.now() / 1000));
    const seen = { ledger: chain.ledger, observedAt: at, digest: "cd".repeat(32), quality: "OK" as const };
    const price = (source: string, contract: string) => ({
      id: "price:USDC/USD", kind: "PRICE" as const, source, contract, wasmHash: POOL_WASM, unit: "USD", decimals: 7, value: 10_000_000n, feedTime: at, ...seen,
    });
    const pool = { source: "blend", contract: POOL, wasmHash: POOL_WASM, feedTime: null, ...seen };
    return {
      required: ["price:USDC/USD", "contract:blend-pool", "status:blend-pool", "rate:blend:usdc"],
      observations: [
        { id: "contract:blend-pool", kind: "CONTRACT", unit: "none", decimals: 0, value: null, ...pool },
        { id: "status:blend-pool", kind: "STATUS", unit: "open", decimals: 0, value: 1n, ...pool },
        { id: "rate:blend:usdc", kind: "RATE", unit: "apr", decimals: 18, value: 80_000_000_000_000_000n, ...pool },
        price("FIXTURE-a", fixtureContract("feed-a")), price("FIXTURE-b", fixtureContract("feed-b")),
      ],
      guards: ({ maxAge, maxDevBps }) => [{
        id: "price:USDC/USD", unit: "USD", maxAge, maxDevBps, maxFutureSkew: 60n, minSources: 2, peg: { atoms: 1n, decimals: 0, maxDevBps },
        sources: [{ source: "FIXTURE-a", contract: fixtureContract("feed-a"), decimals: 7 }, { source: "FIXTURE-b", contract: fixtureContract("feed-b"), decimals: 7 }],
      }],
      rates: [{ pool: POOL, quote: { id: "blend-usdc", type: "APR", rateWad: 80_000_000_000_000_000n, basisSecs: 31_536_000n, compounding: { mode: "SIMPLE" }, fees: { entryBps: 0, exitBps: 0, performanceBps: 0 } } }],
    };
  },
};

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: GroupChain;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: ReturnType<typeof httpClient>;
let asha: Member, ben: Member, outsider: Member;
let groupId: string;

async function serve(manifest?: ReturnType<typeof parseManifest>) {
  const composed = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll,
    groups: { agent: agent.publicKey(), market, ...(manifest ? { manifest } : {}) },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const server = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: composed.ports, ...(composed.deployment ? { deployment: composed.deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous },
  });
  return { server, http: httpClient(await server.listen({ host: "127.0.0.1", port: 0 })) };
}

beforeAll(async () => {
  db = await temporaryDatabase();
  await migrateSupervisor(db.pool);
  chain = new GroupChain();
  ({ server: app, http } = await serve());
}, 90_000);
afterAll(async () => {
  await app.close();
  await db.drop();
}, 90_000);

const post = (m: Member, path: string, body: unknown = {}, key: string = randomUUID()) => http(m.cookie, "POST", path, body, { "idempotency-key": key });
const get = (m: Member, path: string) => http(m.cookie, "GET", path);
const ok = async (reply: ReturnType<typeof post>) => {
  const r = await reply;
  expect(r, JSON.stringify(r.body)).toMatchObject({ status: 200 });
  return r.body;
};
const accountOf = async (m: Member) => (await get(m, "/v1/account")).body.smartAccount as string;

/** What the browser does before a passkey is asked: its two checks on the prepared operation, then submit. */
async function signAndSubmit(member: Member, prepared: PreparedOperation & { credentialId?: string }, expected: Expected) {
  // The app is built with the agent's key and gets the group's contracts before this check; reading their code from the
  // network itself is tested in apps/web.
  const before = agentPublicKey();
  setAgentPublicKey(agent.publicKey());
  onTestFinished(() => setAgentPublicKey(before));
  const { vault, mandate, authority } = (await get(member, `/v1/groups/${groupId}/deployment`)).body;
  const active = "intent" in expected && expected.kind !== "CANCEL_INTENT"
    ? (await get(member, `/v1/groups/${groupId}/mandates`)).body.mandates.find((m: Mandate) => m.id === expected.intent.mandateHash) : null;
  const known = { ...expected, contracts: { vault, mandate, authority }, member: await accountOf(member), ...(active ? { agent: active.params.agent } : {}) } as Expected;
  expect(problems(prepared, known, Date.now())).toEqual([]);
  vi.stubGlobal("location", { hostname: "localhost" });
  await verifyPrepared(prepared);
  vi.unstubAllGlobals();
  const done = await ok(post(member, `/v1/operations/${prepared.operationId}/signature`, member.device.get(member.passkey, prepared.signingPayload)));
  expect(done.transaction.finality).toBe("CONFIRMED");
  return done;
}

function workerFunding() {
  const client = chain.client();
  const signer = keypairEnvelopeSigner(workerSource);
  const pipeline = createPipeline({ client, store: createExecutionStore(db.pool), envelopeSigner: signer, poll });
  const unused = async (): Promise<never> => { throw new Error("FIXTURE has no source chain"); };
  const funding = createFunding(db.pool, {
    stellar: createStellarPort({ client, pipeline, source: signer.publicKey, maxFeeStroops: 10_000_000n, db: db.pool }),
    source: { receipt: unused } as never, attestations: {} as never, route: unused, receiverWasmHash: GROUP_WASM_PINS["deposit-receiver"],
    now: () => Math.floor(Date.now() / 1000),
  }, { cctpAsset: STELLAR.usdc });
  return { client, pipeline, funding };
}

describe("chat to working vault", () => {
  let mandate: Mandate;

  it("creates the group's contracts, surviving a lost reply without sending anything twice", async () => {
    [asha, ben, outsider] = [await signUp(http, "Asha"), await signUp(http, "Ben"), await signUp(http, "Mallory")];
    for (const m of [asha, ben, outsider]) await ok(post(m, "/v1/account/deployment"));
    groupId = (await ok(post(asha, "/v1/groups", { name: "vault" }))).id;
    await joinGroupAsContact((m: Member, path, body) => ok(post(m, path, body)), asha, { actor: ben, userId: ben.userId }, groupId);

    expect((await get(asha, `/v1/groups/${groupId}/deployment`)).body.status).toBe("NOT_STARTED");
    chain.send = "LOSE_RESPONSE";
    const sends = chain.sent.length;
    const first = await ok(post(asha, `/v1/groups/${groupId}/deployment`));
    chain.send = "ACCEPT";
    let view = first;
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(post(asha, `/v1/groups/${groupId}/deployment`));
    expect(view).toMatchObject({ status: "READY", asset: STELLAR.usdc });
    expect(chain.sent.length).toBe(sends + 3);
    expect(await ok(post(ben, `/v1/groups/${groupId}/deployment`))).toEqual(view);
    expect(chain.sent.length).toBe(sends + 3);
  }, 60_000);

  it("moves a draft only as the chain confirms: proposed, approved, active", async () => {
    const statement = [
      "objective: income", "horizon: 90 days", "liquidity minimum: 10%", `assets: ${STELLAR.usdc}`, "protocols: blend", "max pool exposure: 50%",
      "max action: 100 USDC", "max turnover: 500 USDC", "turnover period: 1 day", "max cost: 1000 USDC", "borrowing: no",
      "oracle max age: 5 minutes", "oracle max deviation: 1%", "max exit: 7 days",
    ].join("\n");
    for (const m of [asha, ben]) {
      await ok(post(m, `/v1/groups/${groupId}/messages`, { text: statement }));
      const { preference } = await ok(post(m, `/v1/groups/${groupId}/preferences`));
      await ok(post(m, `/v1/groups/${groupId}/preferences/confirm`, { revision: preference.revision }));
    }
    const compiled = await ok(post(asha, `/v1/groups/${groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 30 * 86400 }));
    expect(compiled).toMatchObject({ outcome: "CANDIDATE", mandate: { state: "DRAFT", version: 1 } });
    mandate = compiled.mandate;
    const state = async () => (await get(asha, `/v1/groups/${groupId}/mandates`)).body.mandates[0].state;

    expect((await post(asha, `/v1/mandates/${mandate.id}/approval`)).body.error.code).toBe("MANDATE_NOT_OPEN");
    expect((await post(outsider, `/v1/mandates/${mandate.id}/proposal`)).status).toBe(404);
    const proposal = await ok(post(asha, `/v1/mandates/${mandate.id}/proposal`));
    expect(await state()).toBe("DRAFT");
    await signAndSubmit(asha, proposal, { kind: "MANDATE_PROPOSE", groupId, mandate });
    expect(await state()).toBe("AWAITING_APPROVAL");

    expect((await post(asha, `/v1/mandates/${mandate.id}/activation`)).body.error.code).toBe("MANDATE_NOT_OPEN");
    for (const m of [asha, ben]) {
      await signAndSubmit(m, await ok(post(m, `/v1/mandates/${mandate.id}/approval`)), { kind: "MANDATE_APPROVAL", groupId, mandate });
    }
    expect(await state()).toBe("APPROVED");
    expect((await post(outsider, `/v1/mandates/${mandate.id}/activation`)).status).toBe(404);
    expect((await ok(post(ben, `/v1/mandates/${mandate.id}/activation`))).transaction.finality).toBe("CONFIRMED");
    expect(await state()).toBe("ACTIVE");
  }, 60_000);

  it("takes a native deposit to a confirmed share credit, and starts its workflow even after a crash", async () => {
    const body = { route: "NATIVE", amountAtoms: "10000000000" };
    const key = randomUUID();
    const intent = await ok(post(asha, `/v1/groups/${groupId}/deposit-intents`, body, key));
    expect(intent).toMatchObject({ expectedSharesAtoms: "10000000000", minSharesAtoms: "9950000000", member: await accountOf(asha) });
    expect(await ok(post(asha, `/v1/groups/${groupId}/deposit-intents`, body, key))).toEqual(intent);
    expect((await post(asha, `/v1/groups/${groupId}/deposit-intents`, { ...body, minSharesAtoms: "1" })).body.error.field).toBe("minSharesAtoms");
    expect((await post(asha, `/v1/groups/${groupId}/deposit-intents`, { ...body, amountAtoms: "9999" })).status).toBe(400);
    for (const path of [`/v1/funding/${intent.intentId}/operation`, `/v1/funding/${intent.intentId}/cancellation`, `/v1/funding/${intent.intentId}/burn`]) {
      expect((await post(outsider, path)).status, path).toBe(404);
      expect((await post(ben, path)).status, path).toBe(404);
    }

    // The process that committed the intent died before starting anything: the row is still there.
    const started: string[] = [];
    await dispatchWork(db.pool, { funding: async () => { throw new Error("temporal down"); }, execution: async () => {} });
    const starters = { funding: async (id: string) => { started.push(id); }, execution: async (k: string) => { started.push(k); } };
    await dispatchWork(db.pool, starters);
    await dispatchWork(db.pool, starters);
    expect(started).toEqual([intent.intentId]);

    const worker = workerFunding();
    await signAndSubmit(asha, await ok(post(asha, `/v1/funding/${intent.intentId}/operation`)), { kind: "DEPOSIT", groupId, intent });
    expect((await get(asha, `/v1/funding/${intent.intentId}`)).body.funded).toBe(false);
    await fundingStep(worker.funding, intent.intentId, Math.floor(Date.now() / 1000));
    await recordDeposits(db.pool, worker.funding);
    expect((await fundingStep(worker.funding, intent.intentId, Math.floor(Date.now() / 1000))).outcome).toBe("CREDITED");
    expect((await get(asha, `/v1/funding/${intent.intentId}`)).body).toMatchObject({ funded: true, creditedShares: "10000000000" });
    await watchTransfers(db.pool, worker.client, worker.funding, STELLAR.usdc);
    expect((await get(asha, `/v1/groups/${groupId}/vault`)).body.confirmed).toMatchObject({ liquidAtoms: "10000000000", myShares: "10000000000" });
    const held = (await get(asha, `/v1/groups/${groupId}/vault/shares`)).body;
    expect(held.totalShares).toBe("10000000000");
    expect(held.members.map((m: { shares: string }) => m.shares).sort()).toEqual(["0", "10000000000"]);
    expect((await get(asha, `/v1/groups/${groupId}/market`)).body.quality).toBe("OK");
  }, 60_000);

  it("deploys a receiver, has the member register it, and lets the member cancel it", async () => {
    const intent = await ok(post(ben, `/v1/groups/${groupId}/deposit-intents`, { route: "REFERENCED", amountAtoms: "50000000" }));
    expect(chain.roles.get(intent.receiver)).toBe("deposit-receiver");
    expect(intent.muxId).not.toBeNull();
    await signAndSubmit(ben, await ok(post(ben, `/v1/funding/${intent.intentId}/operation`)), { kind: "REGISTER_INTENT", groupId, intent });
    const worker = workerFunding();
    expect((await fundingStep(worker.funding, intent.intentId, Math.floor(Date.now() / 1000))).state).toBe("READY");
    await signAndSubmit(ben, await ok(post(ben, `/v1/funding/${intent.intentId}/cancellation`)), { kind: "CANCEL_INTENT", groupId, intent });
  }, 60_000);

  it("runs the supervisor, queues only a kernel-allowed ticket, and the worker executes it once", async () => {
    const config = { pool: db.pool, client: chain.client(), agent, source: workerSource, maxFeeStroops: 10_000_000n, poll };
    await openLeases({ ...config, pins: GROUP_WASM_PINS });
    await openLeases({ ...config, pins: GROUP_WASM_PINS });
    expect((await db.pool.query("SELECT lease_id FROM group_leases")).rows).toEqual([{ lease_id: "1" }]);

    expect((await post(outsider, `/v1/groups/${groupId}/agent/runs`)).status).toBe(403);
    expect((await get(outsider, `/v1/groups/${groupId}/agent/runs`)).status).toBe(403);
    const key = randomUUID();
    const run = await ok(post(asha, `/v1/groups/${groupId}/agent/runs`, {}, key));
    expect(run, run.summary).toMatchObject({ verdict: "ALLOW", executionId: expect.any(String) });
    // The record is the supervisor's trace: its children ran, and the fixture market is not passed off as live.
    expect(run.record).toMatchObject({ trigger: "MEMBER_REQUEST", dataOrigin: "FIXTURE", outcome: { kind: "PLAN", move: { action: "SUPPLY", pool: POOL } } });
    expect((run.record as { tasks: { role: string; status: string }[] }).tasks.map((t) => [t.role, t.status])).toEqual(
      [["SUPERVISOR", "DONE"], ["RESEARCH", "DONE"], ["RISK", "DONE"], ["PLANNER", "DONE"]]);
    expect((await db.pool.query("SELECT state FROM supervisor_claims")).rows).toEqual([{ state: "EXECUTING" }]);
    expect((await ok(post(asha, `/v1/groups/${groupId}/agent/runs`, {}, key))).runId).toBe(run.runId);
    expect((await post(asha, `/v1/groups/${groupId}/agent/runs`)).body.error).toMatchObject({ code: "AGENT_BUSY", field: "EXECUTION_IN_PROGRESS" });
    expect((await get(ben, `/v1/groups/${groupId}/agent/runs`)).body.runs).toHaveLength(1);

    // Until the ticket has a final answer it is the proposed move, for members only; nothing is held yet.
    const { proposal } = await ok(get(ben, `/v1/groups/${groupId}/proposal`));
    expect(proposal).toMatchObject({ runId: run.runId, state: "PROPOSED", evidence: "LOCAL_UNIT", moves: [{ action: "SUPPLY", pool: POOL, developerLiquidity: false }] });
    expect((await get(outsider, `/v1/groups/${groupId}/proposal`)).status).toBe(403);
    expect((await ok(get(asha, `/v1/groups/${groupId}/strategies`))).holdings).toEqual([]);

    const queued: string[] = [];
    await dispatchWork(db.pool, { funding: async () => {}, execution: async (k) => { queued.push(k); } });
    expect(queued).toHaveLength(1);

    // The reply to the send is lost: the row is UNKNOWN until its hash is looked up, and is not sent again.
    const processor = createProcessor({ ...config, pins: GROUP_WASM_PINS });
    chain.send = "LOSE_RESPONSE";
    const sends = chain.sent.length;
    await processor.tick();
    chain.send = "ACCEPT";
    expect((await get(asha, `/v1/executions/${run.executionId}`)).body.transaction.finality).toBe("UNKNOWN");
    await processor.tick();
    expect((await get(asha, `/v1/executions/${run.executionId}`)).body.transaction.finality).toBe("CONFIRMED");
    expect(chain.sent.length).toBe(sends + 1);

    const events = (await db.pool.query("SELECT payload FROM chat_events WHERE group_id = $1 AND kind = 'TX_STATE' AND payload->>'executionId' = $2 ORDER BY seq", [groupId, run.executionId])).rows.map((r) => r.payload.state);
    expect(events).toContain("UNKNOWN");
    expect(events.at(-1)).toBe("RECONCILED");
    await reconcileOpen(db.pool, (id) => workerFunding().pipeline.reconcileById(id));

    expect(await ok(get(asha, `/v1/groups/${groupId}/proposal`))).toEqual({ proposal: null });
    const held = await ok(get(asha, `/v1/groups/${groupId}/strategies`));
    const moved = proposal.moves[0].amountAtoms;
    expect(held).toMatchObject({
      evidence: "LOCAL_UNIT", unknownExposureAtoms: moved,
      holdings: [{ contract: POOL, kind: "VARIABLE", valueAtoms: moved, fees: null, developerLiquidity: false }],
    });
    expect((await get(outsider, `/v1/groups/${groupId}/strategies`)).status).toBe(403);

    // The next run settles the finished plan's claim on the vault before it decides again.
    await ok(post(asha, `/v1/groups/${groupId}/agent/runs`));
    expect((await db.pool.query("SELECT 1 FROM supervisor_claims WHERE task_id = $1 AND state = 'SETTLED'", [run.runId])).rowCount).toBe(1);
  }, 60_000);

  it("pauses, redeems and drops an open proposal", async () => {
    const redeem = { shares: "1000000000", minOutAtoms: "1", deadlineSeconds: 3600 };
    const prepared = await ok(post(asha, `/v1/vaults/${groupId}/redeem`, redeem));
    expect(problems(prepared, { kind: "REDEEM_REQUEST", groupId, shares: redeem.shares, minOutAtoms: "1" }, Date.now())).toEqual([]);
    for (const path of [`/v1/vaults/${groupId}/redeem`, `/v1/groups/${groupId}/pause`, `/v1/groups/${groupId}/agent/revoke`]) {
      expect((await post(outsider, path, path.endsWith("redeem") ? redeem : {})).status, path).toBe(403);
    }
    expect((await post(outsider, `/v1/vaults/${groupId}/repayment`, { pool: POOL, amountAtoms: "1", fromWallet: true })).status).toBe(403);
    expect((await post(outsider, `/v1/groups/${groupId}/deployment`)).status).toBe(403);
    expect((await get(outsider, `/v1/groups/${groupId}/deployment`)).status).toBe(403);

    const next = (await ok(post(asha, `/v1/groups/${groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 86400 }))).mandate;
    expect(next.version).toBe(2);
    await signAndSubmit(asha, await ok(post(asha, `/v1/mandates/${next.id}/proposal`)), { kind: "MANDATE_PROPOSE", groupId, mandate: next });
    await signAndSubmit(ben, await ok(post(ben, `/v1/groups/${groupId}/pause`)), { kind: "PAUSE", groupId });
    await syncGroups(db.pool, chain.client());
    const states = (await get(asha, `/v1/groups/${groupId}/mandates`)).body.mandates.map((m: { version: number; state: string }) => [m.version, m.state]);
    expect(states.sort()).toEqual([[1, "PAUSED"], [2, "REJECTED"]]);
    // A paused group's run says why it did nothing, and is a HOLD although the code is also a kernel refusal.
    await createProcessor({ pool: db.pool, client: chain.client(), agent, source: workerSource, maxFeeStroops: 10_000_000n, poll, pins: GROUP_WASM_PINS }).tick();
    const held = await ok(post(asha, `/v1/groups/${groupId}/agent/runs`));
    expect(held, held.summary).toMatchObject({ verdict: "HOLD", reasons: ["MANDATE_PAUSED"], executionId: null });
    // The deleted proposal's number is spent.
    expect((await ok(post(asha, `/v1/groups/${groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 86400 }))).mandate.version).toBe(3);
  }, 60_000);

  it("disables everything that depends on the group contracts when a manifest names other code", async () => {
    const manifest = parseManifest({
      schemaVersion: 1, network: { passphrase: "Test SDF Network ; September 2015", networkId: chain.client().network.networkId },
      plugins: [{ pluginId: "sync-vault", contracts: [{ role: "vault", address: fixtureContract("v"), wasmHash: "00".repeat(32), asset: null, status: "PINNED", source: "https://example.invalid" }] }],
    });
    const other = await serve(manifest);
    const capabilities = (await other.http(asha.cookie, "GET", "/v1/capabilities")).body.capabilities as { capability: string; status: string }[];
    for (const name of ["group.deployment", "funding", "vault", "agent"]) expect(capabilities.find((c) => c.capability === name)!.status, name).toBe("NOT_RUN");
    for (const path of [`/v1/groups/${groupId}/vault`, `/v1/groups/${groupId}/deployment`, `/v1/groups/${groupId}/market`]) {
      expect((await other.http(asha.cookie, "GET", path)).body.error.code, path).toBe("CAPABILITY_UNAVAILABLE");
    }
    await other.server.close();
  }, 60_000);
});
