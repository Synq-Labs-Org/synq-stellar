/**
 * Regression tests for asset-group rules naming a foreign agent, left-out members trying to overwrite an open proposal,
 * and mandate activation verifying the mandate state on chain before reconciling. LOCAL_UNIT (fixture chain, software
 * passkeys).
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Address, Keypair, xdr } from "../../../packages/identity/test/sdk.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import { buildServer } from "../src/server.ts";
import type { MarketReader } from "../src/market.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const POOL = fixtureContract("asset-pool");
const UNIT = 10_000_000n;
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const LIMITS = { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy };
const LIMIT = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "1000000000", expenseMaxPeriodAtoms: "1000000000" };

const chain = new AssetChain();
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const agent = Keypair.random();
let db: Awaited<ReturnType<typeof createDatabase>>;
let on: ReturnType<typeof httpClient>;
let close: () => Promise<unknown>;
let alice: Member, mallory: Member;
let loseActivateSend = false;
let dropActivateEffect = false;

beforeAll(async () => {
  db = await createDatabase();
  const baseClient = chain.client();
  // Wraps only the RPC methods needed to simulate a lost send response or an activation that left the mandate unchanged.
  const client = {
    ...baseClient,
    rpc: async () => {
      const server = await baseClient.rpc();
      return new Proxy(server, {
        get(target, name) {
          const real = Reflect.get(target, name, target) as unknown;
          if (typeof real !== "function") return real;
          if (name === "sendTransaction" && loseActivateSend) {
            return async (tx: { hash(): Buffer }) => {
              loseActivateSend = false;
              throw new Error(`FIXTURE response lost for ${tx.hash().toString("hex")}`);
            };
          }
          if (name === "sendTransaction" && dropActivateEffect) {
            return async (tx: { hash(): Buffer }) => {
              dropActivateEffect = false;
              const saved = new Map([...chain.vaults.entries()].map(([addr, v]) => [addr, { active: v.active, proposal: v.proposal }]));
              const reply = await (real as (t: unknown) => Promise<unknown>).call(target, tx);
              for (const [addr, snap] of saved) {
                const v = chain.vaults.get(addr)!;
                v.active = snap.active;
                v.proposal = snap.proposal;
              }
              return reply;
            };
          }
          return (real as (...args: unknown[]) => unknown).bind(target);
        },
      });
    },
  };
  const { ports } = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 }, limits: LIMITS,
    groups: { agent: agent.publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "USDC" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: false, oracle: null, reviewedPools: reviewedAs(POOL) },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  close = () => { app.server.closeAllConnections(); return app.close(); };
  on = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  [alice, mallory] = await Promise.all([signUp(on, "Alice"), signUp(on, "Mallory")]) as [Member, Member];
  for (const m of [alice, mallory]) await ok(m, "POST", "/v1/account/deployment");
});
afterAll(async () => { await close?.(); await db?.drop(); });

const call = (by: Member, method: "GET" | "POST", path: string, body?: unknown) => on(by.cookie, method, path, body);
async function ok(by: Member, method: "GET" | "POST", path: string, body?: unknown) {
  const reply = await call(by, method, path, body);
  expect(reply.status, `${method} ${path} ${JSON.stringify(reply.body)}`).toBe(200);
  return reply.body;
}
const refusal = (reply: { status: number; body: { error?: { code: string; field?: string } } }) => [reply.body.error?.code, reply.body.error?.field];
const submit = (by: Member, op: { operationId: string; signingPayload: string }) =>
  call(by, "POST", `/v1/operations/${op.operationId}/signature`, by.device.get(by.passkey, op.signingPayload));
async function sign(by: Member, path: string, body: unknown = {}) {
  const op = await ok(by, "POST", path, body);
  const done = await submit(by, op);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body.transaction.finality).toBe("CONFIRMED");
  return op;
}

async function readyGroup(name: string, members: Member[] = [alice, mallory]) {
  const [first, ...rest] = members as [Member, ...Member[]];
  const groupId: string = (await ok(first, "POST", "/v1/groups", { name })).id;
  for (const other of rest) {
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), first, { actor: other, userId: other.userId }, groupId);
  }
  const base = `/v1/groups/${groupId}/asset-vault`;
  let view = await ok(first, "POST", base, { mode: "USDC_ONLY" });
  for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(first, "POST", base, { mode: "USDC_ONLY" });
  expect(view.status).toBe("READY");
  const vault = chain.vaults.get(view.contracts.find((c: { role: string }) => c.role === "vault").address)!;
  return { groupId, base, vault, founders: view.founders as string[] };
}

const proposalBody = (memberIds: string[]) => ({
  memberIds, periodSeconds: 86_400, approvalDays: 8, expiresDays: 30,
  pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }],
  limits: { USDC: LIMIT },
});

function forgeWithAgent(paramsBase64: string, agentKey: string, payeeKey: string) {
  const params = xdr.ScVal.fromXdr(paramsBase64, "base64");
  const fields = (params as Extract<xdr.ScVal, { type: "scvMap" }>).map!.map((e) => {
    const name = (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString();
    if (name === "agent") return new xdr.ScMapEntry({ key: e.key, val: Address.fromString(agentKey).toScVal() });
    if (name === "expense_payee") return new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvVec([Address.fromString(payeeKey).toScVal()]) });
    return e;
  });
  const forged = xdr.ScVal.scvMap(fields);
  return { forged, hash: createHash("sha256").update(forged.toXdr()).digest("hex") };
}

describe("rules that name a key other than the server's agent", () => {
  it("cannot be proposed, approved, activated or deposited into, while every exit and safety call stays possible", async () => {
    const g = await readyGroup("foreign-agent");
    // Proposing refuses an agent field outright (strict schema).
    const withAgent = await call(mallory, "POST", `${g.base}/terms`, { ...proposalBody([alice.userId, mallory.userId]), agent: Keypair.random().publicKey() });
    expect(withAgent.status).toBe(400);

    // First activate honest rules and fund Alice so exits/unwinds/cancels have real shares and a pool position.
    const honest = await sign(alice, `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
    const honestHash: string = honest.consent.rulesHash;
    for (const m of [alice, mallory]) await sign(m, `${g.base}/terms/${honestHash}/approval`);
    const activated = await ok(alice, "POST", `${g.base}/terms/${honestHash}/activation`);
    expect(activated.transaction.state).toBe("RECONCILED");
    await sign(alice, `${g.base}/deposits`, { kind: "ONE", asset: "USDC", amountAtoms: String(10n * UNIT), minSharesAtoms: String(10n * UNIT), allowPriced: false });

    // A member places a forged proposal naming their own key as agent directly on the mandate.
    const own = Keypair.random();
    const payee = Keypair.random();
    const { forged, hash } = forgeWithAgent(honest.invocation.args[1].value, own.publicKey(), payee.publicKey());
    g.vault.proposal = { params: forged, hash, proposer: g.founders[0]! };
    const terms = await ok(alice, "GET", `${g.base}/terms`);
    expect(terms.proposal.agent).toBe(own.publicKey());
    expect(refusal(await call(alice, "POST", `${g.base}/terms/${hash}/approval`, {}))).toEqual(["TERMS_MISMATCH", "agent"]);
    expect(refusal(await call(alice, "POST", `${g.base}/terms/${hash}/activation`, {}))).toEqual(["TERMS_MISMATCH", "agent"]);

    // Even if those forged rules become active outside this server, deposits stop while every exit and safety call works.
    g.vault.active = { params: forged, hash, epoch: 2, paused: false, revoked: false, since: BigInt(Math.floor(Date.now() / 1000)) };
    g.vault.proposal = null;
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, { kind: "ONE", asset: "USDC", amountAtoms: String(UNIT), minSharesAtoms: "1", allowPriced: false })))
      .toEqual(["TERMS_MISMATCH", "agent"]);

    // Put USDC into a pool position so unwind is exercised on real position state.
    g.vault.free[0] -= 5n * UNIT;
    g.vault.inPools[0] += 5n * UNIT;
    g.vault.pool = POOL;

    const queued = await sign(alice, `${g.base}/withdrawals`, { sharesAtoms: String(2n * UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    await sign(alice, `${g.base}/withdrawals/${queued.consent.operationId}/unwind`, { pool: POOL, asset: "USDC" });
    await sign(alice, `${g.base}/withdrawals/${queued.consent.operationId}/cancel`);
    await sign(alice, `${g.base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    await sign(alice, `${g.base}/pause`);
    await sign(alice, `${g.base}/revoke-agent`);
  });
});

describe("left-out member cannot overwrite an open proposal", () => {
  it("refuses propose and submit while the open proposal leaving them out has not expired", async () => {
    const g = await readyGroup("left-out");
    const first = await sign(alice, `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
    for (const m of [alice, mallory]) await sign(m, `${g.base}/terms/${first.consent.rulesHash}/approval`);
    await ok(alice, "POST", `${g.base}/terms/${first.consent.rulesHash}/activation`);

    // Mallory prepares a proposal before Alice opens one leaving Mallory out.
    const stale = await ok(mallory, "POST", `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
    await sign(alice, `${g.base}/terms`, proposalBody([alice.userId]));

    expect(refusal(await call(mallory, "POST", `${g.base}/terms`, proposalBody([alice.userId, mallory.userId])))).toEqual(["SCHEDULE_REFUSED", "left_out"]);
    expect(refusal(await submit(mallory, stale))).toEqual(["SCHEDULE_REFUSED", "left_out"]);

    // Once the open proposal's approval deadline passes, Mallory may propose again.
    const expired = forgeDeadline(g.vault.proposal!.params, chain.clock() - 10n);
    g.vault.proposal = { ...g.vault.proposal!, params: expired, hash: createHash("sha256").update(expired.toXdr()).digest("hex") };
    await ok(mallory, "POST", `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
  });
});

function forgeDeadline(params: xdr.ScVal, deadline: bigint) {
  const fields = (params as Extract<xdr.ScVal, { type: "scvMap" }>).map!.map((e) => {
    const name = (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString();
    if (name === "approval_deadline") return new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvU64(xdr.Uint64.fromString(deadline.toString())) });
    return e;
  });
  return xdr.ScVal.scvMap(fields);
}

describe("mandate activation checks the mandate back on chain", () => {
  it("keeps CONFIRMED with POSTCONDITION_MISMATCH when the mandate does not show the activated hash", async () => {
    const g = await readyGroup("act-mismatch");
    const op = await sign(alice, `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
    const hash: string = op.consent.rulesHash;
    for (const m of [alice, mallory]) await sign(m, `${g.base}/terms/${hash}/approval`);

    dropActivateEffect = true;
    const res = await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
    expect(res.transaction.state).toBe("CONFIRMED");
    const row = (await db.pool.query<{ state: string; denial_code: string | null; active_hash: string | null }>(
      "SELECT state, denial_code, effect->'observed'->>'activeHash' AS active_hash FROM executions WHERE id = $1", [res.executionId])).rows[0]!;
    expect(row).toEqual({ state: "CONFIRMED", denial_code: "POSTCONDITION_MISMATCH", active_hash: null });
  });

  it("keeps UNKNOWN unknown and looks it up again on retry without sending twice, reconciling once the mandate matches", async () => {
    const g = await readyGroup("act-unknown");
    const op = await sign(alice, `${g.base}/terms`, proposalBody([alice.userId, mallory.userId]));
    const hash: string = op.consent.rulesHash;
    for (const m of [alice, mallory]) await sign(m, `${g.base}/terms/${hash}/approval`);

    const sentBefore = chain.sent.length;
    loseActivateSend = true;
    const first = await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
    expect(first.transaction.state).toBe("UNKNOWN");
    expect(first.transaction.finality).toBe("UNKNOWN");
    expect(chain.sent.length).toBe(sentBefore);

    // Retry while still unresolved: stays UNKNOWN and sends nothing new.
    const second = await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
    expect([second.executionId, second.transaction.state]).toEqual([first.executionId, "UNKNOWN"]);
    expect(chain.sent.length).toBe(sentBefore);

    // Once the execution is seen as confirmed and the mandate shows the hash, reconciliation checks it back and settles RECONCILED.
    const { rows } = await db.pool.query<{ tx_hash: string }>("SELECT tx_hash FROM executions WHERE id = $1", [first.executionId]);
    g.vault.active = { params: g.vault.proposal!.params, hash, epoch: 1, paused: false, revoked: false, since: chain.clock() };
    g.vault.proposal = null;
    chain.included.add(rows[0]!.tx_hash);

    const done = await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
    expect([done.executionId, done.transaction.state, done.transaction.finality]).toEqual([first.executionId, "RECONCILED", "CONFIRMED"]);
    expect(chain.sent.length).toBe(sentBefore);
    const saved = (await db.pool.query<{ active_hash: string | null }>(
      "SELECT effect->'observed'->>'activeHash' AS active_hash FROM executions WHERE id = $1", [first.executionId])).rows[0]!;
    expect(saved.active_hash).toBe(hash);
  });
});
