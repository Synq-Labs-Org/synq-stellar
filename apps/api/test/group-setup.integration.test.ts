/**
 * Regression test for the older group deployment route: only the group's maker may start a plan and fix its founders,
 * while any active member may finish a plan the maker already started. LOCAL_UNIT (fixture chain, software passkeys).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import { buildServer } from "../src/server.ts";
import type { MarketReader } from "../src/market.ts";
import { AssetChain, PINS } from "./asset-groups-chain.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const POOL = fixtureContract("asset-pool");
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const LIMITS = { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy };
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};

const chain = new AssetChain();
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const agent = Keypair.random();
let db: Awaited<ReturnType<typeof createDatabase>>;
let on: ReturnType<typeof httpClient>;
let close: () => Promise<unknown>;
let alice: Member, bob: Member, mallory: Member;

beforeAll(async () => {
  db = await createDatabase();
  const { ports } = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 }, limits: LIMITS,
    groups: { agent: agent.publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  close = () => { app.server.closeAllConnections(); return app.close(); };
  on = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  [alice, bob, mallory] = await Promise.all([signUp(on, "Alice"), signUp(on, "Bob"), signUp(on, "Mallory")]) as [Member, Member, Member];
  for (const m of [alice, bob, mallory]) await ok(m, "POST", "/v1/account/deployment");
});
afterAll(async () => { await close?.(); await db?.drop(); });

const call = (by: Member, method: "GET" | "POST", path: string, body?: unknown) => on(by.cookie, method, path, body);
async function ok(by: Member, method: "GET" | "POST", path: string, body?: unknown) {
  const reply = await call(by, method, path, body);
  expect(reply.status, `${method} ${path} ${JSON.stringify(reply.body)}`).toBe(200);
  return reply.body;
}
const refusal = (reply: { status: number; body: { error?: { code: string; field?: string } } }) => [reply.body.error?.code, reply.body.error?.field];

async function makeGroup(name: string, members: Member[], holds?: "USDC_ONLY" | "XLM_ONLY" | "MIXED") {
  const [first, ...rest] = members as [Member, ...Member[]];
  const groupId: string = (await ok(first, "POST", "/v1/groups", { name, ...(holds ? { holds } : {}) })).id;
  for (const other of rest) {
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), first, { actor: other, userId: other.userId }, groupId);
  }
  return { groupId, base: `/v1/groups/${groupId}/asset-vault` };
}

describe("older group deployment route is maker-only to start", () => {
  it("refuses a non-maker before anything is recorded or sent, leaving the maker free to choose the asset vault", async () => {
    const g = await makeGroup("trip", [alice, mallory]);
    const sent = chain.sent.length;
    expect(refusal(await call(mallory, "POST", `/v1/groups/${g.groupId}/deployment`))).toEqual(["SCHEDULE_REFUSED", "maker_only"]);
    expect(chain.sent.length).toBe(sent);
    expect((await db.pool.query("SELECT 1 FROM group_contracts WHERE group_id = $1", [g.groupId])).rowCount).toBe(0);

    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), alice, { actor: bob, userId: bob.userId }, g.groupId);
    let view = await ok(alice, "POST", g.base, { mode: "XLM_ONLY", founderIds: [alice.userId, mallory.userId, bob.userId] });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(alice, "POST", g.base, { mode: "XLM_ONLY" });
    expect([view.status, view.founders.length]).toEqual(["READY", 3]);
  });

  it("lets any active member finish an older deployment that the maker already started", async () => {
    const g = await makeGroup("legacy", [alice, bob]);
    // Simulate a lost response after the maker's first contract so the plan is left partially deployed.
    chain.send = "LOSE_RESPONSE";
    const started = await ok(alice, "POST", `/v1/groups/${g.groupId}/deployment`);
    expect(started.status).toBe("PENDING");
    expect((await db.pool.query("SELECT 1 FROM group_contracts WHERE group_id = $1", [g.groupId])).rowCount).toBe(1);
    expect(started.contracts[0].transaction.state).toBe("CONFIRMED");
    expect(started.contracts[1].transaction).toBeNull();
    chain.send = "ACCEPT";
    const finished = await ok(bob, "POST", `/v1/groups/${g.groupId}/deployment`);
    expect(finished.founders).toHaveLength(2);
    expect(finished.contracts[0].transaction.state).toBe("CONFIRMED");
  });
});

describe("a group made to hold USDC, XLM or both", () => {
  const planned = async (groupId: string) => (await db.pool.query("SELECT 1 FROM group_contracts WHERE group_id = $1", [groupId])).rowCount;
  const stored = async (groupId: string) => (await db.pool.query("SELECT intended_holds FROM groups WHERE id = $1", [groupId])).rows[0].intended_holds as string | null;

  it("gets no vault of the earlier kind, whoever asks, and can still be set up", async () => {
    const g = await makeGroup("coins", [alice, bob], "XLM_ONLY");
    const sent = chain.sent.length;
    expect(refusal(await call(bob, "POST", `/v1/groups/${g.groupId}/deployment`))).toEqual(["SCHEDULE_REFUSED", "group_holds_coins"]);
    expect(refusal(await call(alice, "POST", `/v1/groups/${g.groupId}/deployment`))).toEqual(["SCHEDULE_REFUSED", "group_holds_coins"]);
    expect([chain.sent.length, await planned(g.groupId)]).toEqual([sent, 0]);
    let view = await ok(alice, "POST", g.base, { mode: "XLM_ONLY" });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(alice, "POST", g.base, { mode: "XLM_ONLY" });
    expect(view.status).toBe("READY");
  });

  it("gets none even while the maker is setting it up and a second member asks again and again", async () => {
    const g = await makeGroup("race", [alice, bob], "MIXED");
    const [setUp, ...asked] = await Promise.all([
      call(alice, "POST", g.base, { mode: "MIXED" }),
      ...Array.from({ length: 6 }, (_, i) => call(i % 2 ? alice : bob, "POST", `/v1/groups/${g.groupId}/deployment`)),
    ]);
    expect(setUp!.status).toBe(200);
    for (const reply of asked) expect(reply.status).not.toBe(200);
    expect(await planned(g.groupId)).toBe(0);
    expect((await db.pool.query("SELECT 1 FROM asset_groups WHERE group_id = $1", [g.groupId])).rowCount).toBe(1);
  });

  it("lets its maker alone choose again before the set-up, and not after", async () => {
    const g = await makeGroup("change", [alice, bob], "USDC_ONLY");
    const change = (by: Member, holds: string) => call(by, "POST", `/v1/groups/${g.groupId}/holds`, { holds });
    expect(refusal(await change(bob, "MIXED"))).toEqual(["SCHEDULE_REFUSED", "maker_only"]);
    expect((await change(mallory, "MIXED")).body.error.code).toBe("GROUP_NOT_FOUND");
    expect((await change(alice, "EURC")).body.error.code).toBe("REQUEST_INVALID");
    expect((await change(alice, "MIXED")).body.holds).toBe("MIXED");
    expect((await ok(bob, "GET", `/v1/groups/${g.groupId}`)).group.holds).toBe("MIXED");
    // What is set up is what every member then sees, whatever was stored before.
    await ok(alice, "POST", g.base, { mode: "XLM_ONLY" });
    expect(await stored(g.groupId)).toBe("XLM_ONLY");
    expect(refusal(await change(alice, "USDC_ONLY"))).toEqual(["SCHEDULE_REFUSED", "already_set_up"]);
    expect(await stored(g.groupId)).toBe("XLM_ONLY");
  });

  it("leaves a group made without a choice as it was: it takes none later and can start the earlier vault", async () => {
    const g = await makeGroup("plain", [alice, bob]);
    expect(refusal(await call(alice, "POST", `/v1/groups/${g.groupId}/holds`, { holds: "MIXED" }))).toEqual(["SCHEDULE_REFUSED", "already_set_up"]);
    expect(await stored(g.groupId)).toBeNull();
    expect((await call(alice, "POST", `/v1/groups/${g.groupId}/deployment`)).status).toBe(200);
  });
});
