/**
 * Asset groups through the real server, services and database. LOCAL_UNIT: the chain is a fixture that runs no contract
 * code and the passkeys are the software authenticator, so this shows what the server asks for and refuses, not what
 * the contracts do.
 */
import { createHash } from "node:crypto";
import { ASSET_OPERATION_KINDS } from "../../../packages/schemas/src/index.ts";
import { WAYS_OUT } from "../src/account-checks.ts";
import { ASSET_EXIT_KINDS } from "../src/asset-groups.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Address, Keypair, xdr } from "../../../packages/identity/test/sdk.ts";
import { decodeAssetParams } from "../../../packages/mandate/src/index.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createAssetKeeper, PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { XLM } from "../../../plugins/blend/src/index.ts";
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
const poll = { attempts: 2, intervalMs: 1 };
const UNIT = 10_000_000n;
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const LIMITS = {
  ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy,
};
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};

const chain = new AssetChain();
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const agent = Keypair.random();
/** The reviewed list these servers are built with: the fixture pool, on it until a test takes it off. */
const REVIEWED = reviewedAs(POOL);
const entry = REVIEWED[0]!;
let db: Awaited<ReturnType<typeof createDatabase>>;
const servers: { close(): Promise<unknown> }[] = [];
let on: ReturnType<typeof httpClient>;
let off: ReturnType<typeof httpClient>;
let alice: Member, bob: Member, mallory: Member;

async function server(enabled: boolean, limits = LIMITS) {
  const { ports } = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll, limits,
    groups: { agent: agent.publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled, pins: PINS, pricedDeployment: true, oracle, reviewedPools: REVIEWED },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  servers.push({ close: () => { app.server.closeAllConnections(); return app.close(); } });
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

beforeAll(async () => {
  db = await createDatabase();
  on = await server(true);
  off = await server(false);
  [alice, bob, mallory] = await Promise.all([signUp(on, "Alice"), signUp(on, "Bob"), signUp(on, "Mallory")]) as [Member, Member, Member];
  for (const m of [alice, bob, mallory]) await ok(m, "POST", "/v1/account/deployment");
});
afterAll(async () => {
  for (const s of servers) await s.close();
  await db?.drop();
});

const call = (by: Member, method: "GET" | "POST", path: string, body?: unknown, http = on, headers: Record<string, string> = {}) =>
  http(by.cookie, method, path, body, headers);
async function ok(by: Member, method: "GET" | "POST", path: string, body?: unknown, http = on) {
  const reply = await call(by, method, path, body, http);
  expect(reply.status, `${method} ${path} ${JSON.stringify(reply.body)}`).toBe(200);
  return reply.body;
}
const refusal = (reply: { status: number; body: { error?: { code: string; field?: string } } }) => [reply.body.error?.code, reply.body.error?.field];
const signature = (by: Member, op: { signingPayload: string }) => by.device.get(by.passkey, op.signingPayload);
const submit = (by: Member, op: { operationId: string; signingPayload: string }, http = on) =>
  call(by, "POST", `/v1/operations/${op.operationId}/signature`, signature(by, op), http);
async function sign(by: Member, path: string, body: unknown = {}, http = on) {
  const op = await ok(by, "POST", path, body, http);
  const done = await submit(by, op, http);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body.transaction.finality).toBe("CONFIRMED");
  return op;
}

async function makeGroup(name: string, members: Member[] = [alice, bob]) {
  const [first, ...rest] = members as [Member, ...Member[]];
  const groupId: string = (await ok(first, "POST", "/v1/groups", { name })).id;
  for (const other of rest) {
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), first, { actor: other, userId: other.userId }, groupId);
  }
  return { groupId, base: `/v1/groups/${groupId}/asset-vault` };
}
async function readyGroup(name: string, mode: "USDC_ONLY" | "XLM_ONLY" | "MIXED", members = [alice, bob], extra: Record<string, unknown> = {}) {
  const group = await makeGroup(name, members);
  let view = await ok(members[0]!, "POST", group.base, { mode, ...extra });
  for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(members[0]!, "POST", group.base, { mode, ...extra });
  expect(view.status).toBe("READY");
  const vault = chain.vaults.get(view.contracts.find((c: { role: string }) => c.role === "vault").address)!;
  return { ...group, view, vault };
}
const LIMIT = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const proposal = (userIds: string[], limits: Record<string, unknown> = { USDC: LIMIT }) =>
  ({ memberIds: userIds, limits, pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30 });
async function activate(group: { base: string }, body: unknown = proposal([alice.userId, bob.userId]), members = [alice, bob]) {
  const op = await sign(members[0]!, `${group.base}/terms`, body);
  const hash: string = op.consent.rulesHash;
  for (const m of members) await sign(m, `${group.base}/terms/${hash}/approval`);
  await ok(members[0]!, "POST", `${group.base}/terms/${hash}/activation`);
  return hash;
}
const deposit = (asset: "USDC" | "XLM", amount: bigint, allowPriced = false) =>
  ({ kind: "ONE", asset, amountAtoms: String(amount), minSharesAtoms: String(amount), allowPriced });
const operations = async (groupId: string) => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM operations WHERE group_id = $1", [groupId])).rows[0]!.n;
const keeper = () => createAssetKeeper({
  pool: db.pool, client: chain.client(), signer: keypairEnvelopeSigner(Keypair.random()), maxFeeStroops: 10_000_000n, poll, retryAfterSeconds: 0,
});
const tick = () => keeper().tickAll();

describe("who the founders are", () => {
  const vaultOf = (base: string) => ok(alice, "GET", base);

  it("sets up nothing when the members are not the ones the maker was shown", async () => {
    const g = await makeGroup("moved", [alice, bob]);
    // Bob joined after the maker looked, and somebody shown is not a member.
    for (const founderIds of [[alice.userId], [alice.userId, bob.userId, mallory.userId], [alice.userId, mallory.userId]]) {
      expect(refusal(await call(alice, "POST", g.base, { mode: "MIXED", founderIds }))).toEqual(["TERMS_MISMATCH", "founders"]);
    }
    expect((await vaultOf(g.base)).status).toBe("NOT_STARTED");
    let view = await ok(alice, "POST", g.base, { mode: "MIXED", founderIds: [bob.userId, alice.userId] });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(alice, "POST", g.base, { mode: "MIXED" });
    expect([view.status, view.founders.length]).toEqual(["READY", 2]);
  });

  it("lets only the maker start it, and any member finish what the maker started", async () => {
    const g = await makeGroup("maker", [alice, bob]);
    expect(refusal(await call(bob, "POST", g.base, { mode: "XLM_ONLY", founderIds: [alice.userId, bob.userId] }))).toEqual(["SCHEDULE_REFUSED", "maker_only"]);
    expect((await vaultOf(g.base)).status).toBe("NOT_STARTED");
    expect(await operations(g.groupId)).toBe(0);
    let view = await ok(alice, "POST", g.base, { mode: "USDC_ONLY", founderIds: [alice.userId, bob.userId] });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(bob, "POST", g.base, { mode: "USDC_ONLY" });
    expect([view.status, view.mode, view.founders.length]).toEqual(["READY", "USDC_ONLY", 2]);
  });

  it("refuses first rules that are not exactly the founders, in a reason the screen can say, and adds a later member afterwards", async () => {
    const g = await readyGroup("late", "USDC_ONLY", [alice]);
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), alice, { actor: bob, userId: bob.userId }, g.groupId);
    const before = await operations(g.groupId);
    expect(refusal(await call(alice, "POST", `${g.base}/terms`, proposal([alice.userId, bob.userId])))).toEqual(["REQUEST_INVALID", "FirstRulesFounders"]);
    expect(await operations(g.groupId)).toBe(before);
    await activate(g, proposal([alice.userId]), [alice]);
    await activate(g, proposal([alice.userId, bob.userId]), [alice, bob]);
    const terms = await ok(bob, "GET", `${g.base}/terms`);
    expect(terms.active.members.map((m: { userId: string }) => m.userId).sort()).toEqual([alice.userId, bob.userId].sort());
  });
});

describe("the agent's own end", () => {
  const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

  it("may come before the rules', never after, and is the rules' own where none is asked for", async () => {
    const g = await readyGroup("agent-end", "USDC_ONLY");
    const asked = (over: Record<string, unknown>) => call(alice, "POST", `${g.base}/terms`, { ...proposal([alice.userId, bob.userId]), ...over });
    const plain = (await asked({})).body.terms;
    expect(plain.agentExpiresAt).toBe(plain.expiresAt);
    const short = (await asked({ agentExpiresDays: 5 })).body.terms;
    expect(days(short.agentExpiresAt, short.expiresAt)).toBe(25);
    expect(decodeAssetParams(short.paramsXdr).params.agentExpiresAt).toBe(BigInt(Date.parse(short.agentExpiresAt) / 1000));
    expect(refusal(await asked({ agentExpiresDays: 31 }))).toEqual(["REQUEST_INVALID", "agentExpiresDays"]);
    expect((await asked({ agentExpiresDays: 0 })).status).toBe(400);
  });
});

describe("the reviewed lending pools", () => {
  const off = async <T,>(doIt: () => Promise<T>): Promise<T> => {
    REVIEWED.splice(0);
    try { return await doIt(); } finally { REVIEWED.push(entry); }
  };

  it("takes no pool that is not on the list, whatever the market reader knows of it", async () => {
    const g = await readyGroup("unlisted", "USDC_ONLY");
    const before = await operations(g.groupId);
    await off(async () => {
      expect(refusal(await call(alice, "POST", `${g.base}/terms`, proposal([alice.userId, bob.userId])))).toEqual(["CAPABILITY_UNAVAILABLE", "pool_unreviewed"]);
      expect((await ok(alice, "GET", `${g.base}/reviewed-pools`)).coins[0].pools).toEqual([]);
    });
    // On the list for the other coin only is not on the list for this one.
    REVIEWED[0] = { ...entry, coins: [XLM] };
    try {
      expect(refusal(await call(alice, "POST", `${g.base}/terms`, proposal([alice.userId, bob.userId])))).toEqual(["CAPABILITY_UNAVAILABLE", "pool_unreviewed"]);
    } finally { REVIEWED[0] = entry; }
    expect(await operations(g.groupId)).toBe(before);
    expect((await db.pool.query("SELECT 1 FROM asset_terms WHERE group_id = $1", [g.groupId])).rowCount).toBe(0);
  });

  it("takes no listed pool whose code on the chain differs, by one byte", async () => {
    const g = await readyGroup("other-code", "USDC_ONLY");
    chain.poolCodes.set(POOL, `${PINNED_POOL_CODE.slice(0, -1)}${PINNED_POOL_CODE.endsWith("0") ? "1" : "0"}`);
    try {
      expect(refusal(await call(alice, "POST", `${g.base}/terms`, proposal([alice.userId, bob.userId])))).toEqual(["CAPABILITY_UNAVAILABLE", "pool_code"]);
    } finally { chain.poolCodes.set(POOL, PINNED_POOL_CODE); }
  });

  it("lets a pool that left the list be removed, and members still leave, pause and stop", async () => {
    const g = await readyGroup("delisted", "USDC_ONLY");
    await activate(g);
    await sign(alice, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    const open = await sign(alice, `${g.base}/terms`, proposal([alice.userId, bob.userId]));
    await off(async () => {
      expect(refusal(await call(bob, "POST", `${g.base}/terms/${open.consent.rulesHash}/approval`, {}))).toEqual(["CAPABILITY_UNAVAILABLE", "pool_unreviewed"]);
      const hash = await activate(g, { ...proposal([alice.userId, bob.userId]), pools: [] });
      expect((await ok(bob, "GET", `${g.base}/terms`)).active).toMatchObject({ hash, pools: [] });
      await sign(alice, `${g.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
      await sign(bob, `${g.base}/revoke-agent`);
      await sign(bob, `${g.base}/pause`);
    });
  });
});

describe("the time to sign", () => {
  const asked = (g: { base: string }, members: Member[], approvalDays: number) =>
    call(alice, "POST", `${g.base}/terms`, { ...proposal(members.map((m) => m.userId)), approvalDays });
  const TOO_SHORT = ["REQUEST_INVALID", "sign_time_holder"];

  it("is at least 8 days while a former member still holds shares, and from 1 day otherwise", async () => {
    const g = await readyGroup("sign-time", "USDC_ONLY");
    await activate(g);
    await sign(bob, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    // Bob is still in the rules in force: leaving him out needs his signature, however long it may be given.
    expect((await asked(g, [alice], 1)).status).toBe(200);
    await activate(g, proposal([alice.userId]), [alice, bob]);
    for (const days of [1, 7]) expect(refusal(await asked(g, [alice], days))).toEqual(TOO_SHORT);
    expect((await asked(g, [alice], 8)).status).toBe(200);
    // Named in the new rules, he signs like any member and nobody waits for the seven days.
    expect((await asked(g, [alice, bob], 1)).status).toBe(200);
  });
});

describe("a one-asset group", () => {
  let g: Awaited<ReturnType<typeof readyGroup>>;
  beforeAll(async () => { g = await readyGroup("usdc", "USDC_ONLY"); });

  it("records the mode, assets and code of each contract, and creates nothing twice", async () => {
    expect(g.view).toMatchObject({ mode: "USDC_ONLY", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1, assets: [{ asset: "USDC" }] });
    expect(g.view.contracts.map((c: { wasmHash: string }) => c.wasmHash)).toEqual([PINS.mandate, PINS.authority, PINS.vault]);
    const sent = chain.sent.length;
    await ok(bob, "POST", g.base, { mode: "USDC_ONLY" });
    expect(chain.sent.length).toBe(sent);
    expect(refusal(await call(bob, "POST", g.base, { mode: "XLM_ONLY" }))).toEqual(["TERMS_MISMATCH", "mode"]);
    await expect(db.pool.query("UPDATE asset_groups SET mode = 'MIXED' WHERE group_id = $1", [g.groupId])).rejects.toThrow();
    await expect(db.pool.query("DELETE FROM asset_groups WHERE group_id = $1", [g.groupId])).rejects.toThrow();
  });

  it("gets no vault of the earlier kind, and an earlier vault's group gets no asset vault", async () => {
    expect(refusal(await call(alice, "POST", `/v1/groups/${g.groupId}/deployment`))).toEqual(["SCHEDULE_REFUSED", "group_has_vault"]);
    const old = await makeGroup("old");
    await db.pool.query("UPDATE groups SET mandate = $2, authority = $3, vault = $4 WHERE id = $1",
      [old.groupId, fixtureContract("om"), fixtureContract("oa"), fixtureContract("ov")]);
    expect(refusal(await call(alice, "POST", old.base, { mode: "USDC_ONLY" }))).toEqual(["SCHEDULE_REFUSED", "group_has_vault"]);
    expect(refusal(await call(alice, "GET", `${old.base}/balances`))).toEqual(["NOT_DEPLOYED", undefined]);
    expect(refusal(await call(alice, "POST", `${old.base}/pause`))).toEqual(["NOT_DEPLOYED", undefined]);
  });

  it("lists a signed withdrawal as queued before the worker has looked, and writes nothing", async () => {
    const h = await readyGroup("queued-before-worker", "USDC_ONLY");
    await activate(h);
    await sign(alice, `${h.base}/deposits`, deposit("USDC", 10n * UNIT));
    await sign(alice, `${h.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    const listed = (await ok(alice, "GET", `${h.base}/withdrawals`)).withdrawals;
    expect(listed).toMatchObject([{ state: "OPEN", mine: true, setAside: { usdcAtoms: "0", xlmAtoms: "0" } }]);
    const stored = await db.pool.query("SELECT state FROM asset_withdrawals WHERE group_id = $1", [h.groupId]);
    expect(stored.rows).toEqual([{ state: "PREPARED" }]);
  });

  it("does not list as queued what was prepared and never signed", async () => {
    const h = await readyGroup("never-signed", "USDC_ONLY");
    await activate(h);
    await sign(alice, `${h.base}/deposits`, deposit("USDC", 10n * UNIT));
    await ok(alice, "POST", `${h.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    expect((await ok(alice, "GET", `${h.base}/withdrawals`)).withdrawals).toMatchObject([{ state: "PREPARED" }]);
  });

  it("hands over the signed bytes with every proposal and approval", async () => {
    const h = await readyGroup("bytes", "USDC_ONLY");
    const proposed = await ok(alice, "POST", `${h.base}/terms`, proposal([alice.userId, bob.userId]));
    expect(createHash("sha256").update(Buffer.from(proposed.terms.paramsXdr, "hex")).digest("hex")).toBe(proposed.consent.rulesHash);
    const decoded = decodeAssetParams(proposed.terms.paramsXdr);
    expect(decoded.params.agent).toBe(agent.publicKey());
    expect(proposed.terms).toMatchObject({ hash: decoded.hash, agent: agent.publicKey(), pools: [{ pool: POOL, wasmHash: PINNED_POOL_CODE }] });
    // The bytes in the call to be signed are the same ones.
    expect(Buffer.from(xdr.ScVal.fromXdr(proposed.invocation.args[1].value, "base64").toXdr()).toString("hex")).toBe(proposed.terms.paramsXdr);
    expect((await submit(alice, proposed)).status).toBe(200);
    expect((await ok(bob, "GET", `${h.base}/terms`)).proposal.paramsXdr).toBe(proposed.terms.paramsXdr);
    const approval = await ok(bob, "POST", `${h.base}/terms/${decoded.hash}/approval`);
    expect(approval.terms.paramsXdr).toBe(proposed.terms.paramsXdr);
    expect((await ok(bob, "POST", `${h.base}/pause`)).terms).toBeNull();
  });

  it("serves terms, takes a deposit and shows it", async () => {
    await activate(g);
    const terms = await ok(bob, "GET", `${g.base}/terms`);
    expect(terms.active).toMatchObject({ version: 1, paused: false, agentRevoked: false, mode: "USDC_ONLY" });
    expect(terms.active.members.every((m: { approved: boolean }) => m.approved)).toBe(true);
    const op = await sign(alice, `${g.base}/deposits`, deposit("USDC", 100n * UNIT));
    expect(op.consent).toMatchObject({ amounts: { usdcAtoms: String(100n * UNIT), xlmAtoms: "0" }, rulesHash: terms.active.hash, allowPriced: false });
    expect(op.invocation.subInvocations).toHaveLength(1);
    const balances = await ok(alice, "GET", `${g.base}/balances`);
    expect(balances.me.sharesAtoms).toBe(String(100n * UNIT));
    expect(balances.value).toEqual({ status: "OK", asset: "USDC", lowAtoms: String(100n * UNIT), highAtoms: String(100n * UNIT), prices: [] });
  });

  it("refuses the other asset before anything is prepared, and never converts", async () => {
    const before = [await operations(g.groupId), chain.sent.length];
    for (const body of [deposit("XLM", UNIT), { kind: "BOTH", maxUsdcAtoms: "1", maxXlmAtoms: "1", minSharesAtoms: "1" }]) {
      expect(refusal(await call(alice, "POST", `${g.base}/deposits`, body))).toEqual(["ASSET_MISMATCH", "asset"]);
    }
    expect(refusal(await call(alice, "GET", `${g.base}/deposit-preview?asset=XLM&amountAtoms=1`))).toEqual(["ASSET_MISMATCH", "asset"]);
    expect(refusal(await call(alice, "POST", `${g.base}/terms`, proposal([alice.userId], { XLM: LIMIT })))).toEqual(["ASSET_MISMATCH", "asset"]);
    expect([await operations(g.groupId), chain.sent.length]).toEqual(before);
    const xlm = await readyGroup("xlm", "XLM_ONLY");
    await activate(xlm, { ...proposal([alice.userId, bob.userId], { XLM: LIMIT }), pools: [] });
    expect(refusal(await call(alice, "POST", `${xlm.base}/deposits`, deposit("USDC", UNIT)))).toEqual(["ASSET_MISMATCH", "asset"]);
  });

  it("gives an outsider nothing and lets no member act as another", async () => {
    for (const path of ["", "/terms", "/balances", "/holders", "/withdrawals"]) {
      expect(refusal(await call(mallory, "GET", `${g.base}${path}`))).toEqual(["GROUP_NOT_FOUND", undefined]);
    }
    for (const path of ["/pause", "/revoke-agent"]) expect(refusal(await call(mallory, "POST", `${g.base}${path}`))).toEqual(["GROUP_NOT_FOUND", undefined]);
    const op = await ok(alice, "POST", `${g.base}/exits`, { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    for (const thief of [bob, mallory]) expect(refusal(await submit(thief, op))).toEqual(["RESOURCE_NOT_FOUND", undefined]);
    // Bob's own passkey over Alice's operation, sent as Alice: the signature is not hers.
    const forged = await call(alice, "POST", `/v1/operations/${op.operationId}/signature`, signature(bob, op));
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(chain.calls.filter((c) => c.fn === "redeem_in_kind")).toHaveLength(0);
  });

  it("causes one effect for a repeated request and a repeated signature", async () => {
    const key = { "idempotency-key": "same-deposit-key-1" };
    const first = await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT), on, key);
    const again = await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT), on, key);
    expect(again.body.operationId).toBe(first.body.operationId);
    const before = chain.calls.length;
    expect((await submit(alice, first.body)).status).toBe(200);
    expect((await submit(alice, first.body)).status).toBeGreaterThanOrEqual(400);
    expect(chain.calls.length).toBe(before + 1);
  });

  it("prepares no new deposit while an earlier one has no answer, and looks it up by hash", async () => {
    const lost = await ok(alice, "POST", `${g.base}/deposits`, deposit("USDC", 2n * UNIT));
    const waiting = await ok(alice, "POST", `${g.base}/deposits`, deposit("USDC", 3n * UNIT));
    chain.send = "DROP";
    expect((await submit(alice, lost)).body.transaction.finality).not.toBe("CONFIRMED");
    chain.send = "ACCEPT";
    const sent = chain.sent.length;
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", 2n * UNIT)))).toEqual(["IDEMPOTENCY_OUTCOME_UNKNOWN", "deposit"]);
    expect(refusal(await submit(alice, waiting))).toEqual(["IDEMPOTENCY_OUTCOME_UNKNOWN", "deposit"]);
    expect(chain.sent.length).toBe(sent);
    // Past its time window the lost one can never be included.
    chain.offsetSeconds += 3600;
    await ok(alice, "POST", `${g.base}/deposits`, deposit("USDC", 2n * UNIT));
    chain.offsetSeconds -= 3600;
  });

  it("lists a former holder with the time from which a member can pay them out", async () => {
    const stranger = fixtureContract("stranger");
    g.vault.shares.set(stranger, UNIT);
    const { holders } = await ok(bob, "GET", `${g.base}/holders`);
    const since = (await ok(bob, "GET", `${g.base}/terms`)).active.activeSince;
    expect(holders.find((h: { address: string }) => h.address === stranger)).toEqual({
      address: stranger, userId: null, sharesAtoms: String(UNIT), member: false, approved: false,
      payableAt: new Date(Date.parse(since) + 7 * 86_400_000).toISOString(),
    });
    expect(holders.find((h: { userId: string }) => h.userId === alice.userId)).toMatchObject({ member: true, approved: true, payableAt: null });
    const payout = await ok(bob, "POST", `${g.base}/former-holders/payout`, { holder: stranger });
    expect(payout.invocation).toMatchObject({ function: "pay_out_former", args: [{ name: "member" }, { name: "holder", value: stranger }], subInvocations: [] });
    g.vault.shares.delete(stranger);
  });

  it("never lets the sponsor sign for a member", () => {
    const member = chain.calls.filter((c) => c.signers.length);
    expect(member.length).toBeGreaterThan(3);
    for (const c of member) {
      expect(c.source).toBe(sponsorSigner.publicKey);
      expect(c.signers).not.toContain(sponsorSigner.publicKey);
    }
  });

  it("stops only new groups and deposits when the flag is off", async () => {
    const held = await ok(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT));
    expect(refusal(await submit(alice, held, off))).toEqual(["CAPABILITY_UNAVAILABLE", "asset_groups"]);
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT), off))).toEqual(["CAPABILITY_UNAVAILABLE", "asset_groups"]);
    const fresh = await makeGroup("flagged");
    expect(refusal(await call(alice, "POST", fresh.base, { mode: "USDC_ONLY" }, off))).toEqual(["CAPABILITY_UNAVAILABLE", "asset_groups"]);
    expect((await ok(alice, "GET", g.base, undefined, off)).newDepositsEnabled).toBe(false);
    for (const path of ["/terms", "/balances", "/holders", "/withdrawals"]) await ok(alice, "GET", `${g.base}${path}`, undefined, off);
    await sign(alice, `${g.base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] }, off);
    await sign(bob, `${g.base}/pause`, {}, off);
    await sign(bob, `${g.base}/revoke-agent`, {}, off);
  });

  it("never needs a price, a readable mandate, a deposit limit or a quota to leave or to stop the agent", async () => {
    // Nothing of the ordinary quota is left, and the mandate and authority run other code.
    const tight = await server(true, { ...LIMITS, calls: { ...roomy, global: { maxStroops: 0n, maxOperations: 0 } } });
    chain.upgraded.add(g.vault.addresses.authority);
    g.vault.priceError = 821;
    await sign(alice, `${g.base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] }, tight);
    await sign(alice, `${g.base}/pause`, {}, tight);
    await sign(alice, `${g.base}/revoke-agent`, {}, tight);
    chain.upgraded.add(g.vault.addresses.mandate);
    const op = await sign(alice, `${g.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 }, tight);
    await sign(alice, `${g.base}/withdrawals/${op.consent.operationId}/cancel`, {}, tight);
    chain.upgraded.clear();
    g.vault.priceError = null;
  });

  it("refuses contracts that run other code or no longer name each other", async () => {
    chain.upgraded.add(g.vault.addresses.vault);
    expect(refusal(await call(alice, "POST", `${g.base}/exits`, { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] }))).toEqual(["CAPABILITY_UNAVAILABLE", "code"]);
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)))).toEqual(["CAPABILITY_UNAVAILABLE", "code"]);
    chain.upgraded.clear();
    // The vault says its authority is some other contract.
    const right = g.vault.config as Extract<xdr.ScVal, { type: "scvMap" }>;
    const mandate = right.map!.find((e) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString() === "mandate")!.val;
    g.vault.config = xdr.ScVal.scvMap(right.map!.map((e) =>
      (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString() === "authority" ? new xdr.ScMapEntry({ key: e.key, val: mandate }) : e));
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)))).toEqual(["CAPABILITY_UNAVAILABLE", "links"]);
    g.vault.config = right;
  });
});

describe("queued withdrawals", () => {
  let g: Awaited<ReturnType<typeof readyGroup>>;
  const request = async (by: Member, shares: bigint, extra: Record<string, unknown> = {}) =>
    (await sign(by, `${g.base}/withdrawals`, { sharesAtoms: String(shares), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600, ...extra })).consent.operationId as string;
  const shown = async (id: string) => (await ok(alice, "GET", `${g.base}/withdrawals`)).withdrawals.find((w: { requestId: string }) => w.requestId === id);
  const sends = (fn: string) => chain.calls.filter((c) => c.fn === fn && c.contract === g.vault.addresses.vault).length;

  beforeAll(async () => {
    g = await readyGroup("queue", "USDC_ONLY");
    await activate(g);
    await sign(alice, `${g.base}/deposits`, deposit("USDC", 100n * UNIT));
    await sign(bob, `${g.base}/deposits`, deposit("USDC", 100n * UNIT));
  });

  it("belongs to the member who made it", async () => {
    const id = await request(alice, UNIT);
    expect(refusal(await call(bob, "POST", `${g.base}/withdrawals/${id}/cancel`))).toEqual(["RESOURCE_NOT_FOUND", undefined]);
    expect(refusal(await call(bob, "POST", `${g.base}/withdrawals/${id}/unwind`, { pool: POOL, asset: "USDC" }))).toEqual(["RESOURCE_NOT_FOUND", undefined]);
    await tick();
  });

  it("is paid once, with the paid amounts stated", async () => {
    const id = await request(alice, 10n * UNIT);
    const before = sends("process_redemption");
    await tick();
    await tick();
    expect(sends("process_redemption")).toBe(before + 1);
    expect(await shown(id)).toMatchObject({ state: "PAID", amounts: [{ asset: "USDC", status: "PAID", atoms: String(10n * UNIT) }] });
    expect(chain.calls.filter((c) => c.fn === "process_redemption").every((c) => c.signers.length === 0)).toBe(true);
  });

  it("is looked up by hash after a lost answer, and not sent again", async () => {
    const id = await request(alice, 10n * UNIT);
    const before = sends("process_redemption");
    chain.send = "LOSE_RESPONSE";
    await tick();
    chain.send = "ACCEPT";
    await tick();
    await tick();
    expect(sends("process_redemption")).toBe(before + 1);
    expect((await shown(id)).state).toBe("PAID");
  });

  it("says unknown while a payment has no answer", async () => {
    const id = await request(alice, 10n * UNIT);
    chain.send = "DROP";
    await tick();
    chain.send = "ACCEPT";
    const sent = chain.sent.length;
    await tick();
    expect(chain.sent.length).toBe(sent);
    expect(await shown(id)).toMatchObject({ state: "OPEN", reason: "TRANSACTION_UNRESOLVED", amounts: [{ status: "UNKNOWN", atoms: null }] });
    chain.offsetSeconds += 600;
    await tick();
    await tick();
    expect((await shown(id)).state).toBe("PAID");
    chain.offsetSeconds -= 600;
  });

  it("waits for the member to unwind a pool, then pays", async () => {
    g.vault.inPools = [g.vault.free[0] - UNIT, 0n];
    g.vault.free = [UNIT, 0n];
    g.vault.pool = POOL;
    const id = await request(alice, 10n * UNIT);
    await tick();
    expect(await shown(id)).toMatchObject({ state: "OPEN", reason: "MEMBER_UNWIND_NEEDED", amounts: [{ status: "WAITING", atoms: String(10n * UNIT) }] });
    await sign(alice, `${g.base}/withdrawals/${id}/unwind`, { pool: POOL, asset: "USDC" });
    await tick();
    expect((await shown(id)).state).toBe("PAID");
  });

  it("is cancelled once expired, and by its owner", async () => {
    const id = await request(alice, UNIT, { minUsdcAtoms: String(50n * UNIT) });
    await tick();
    expect((await shown(id)).reason).toBe("BELOW_MINIMUM");
    chain.offsetSeconds += 7200;
    await tick();
    chain.offsetSeconds -= 7200;
    expect(await shown(id)).toMatchObject({ state: "CANCELLED", amounts: [{ status: "NONE", atoms: "0" }] });
    const other = await request(bob, UNIT, { minUsdcAtoms: String(50n * UNIT) });
    await tick();
    await sign(bob, `${g.base}/withdrawals/${other}/cancel`);
    await tick();
    expect((await shown(other)).state).toBe("CANCELLED");
  });

  it("is dropped, not paid, when its signature never reached the chain", async () => {
    const op = await ok(alice, "POST", `${g.base}/withdrawals`, { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    await tick();
    expect((await shown(op.consent.operationId)).state).toBe("PREPARED");
  });
});

/** The contract's `pause` names no proposal, so what is thrown away is held to the one on the screen by the server. */
describe("throwing the first rules away", () => {
  const view = async (g: { base: string }) => await ok(alice, "GET", `${g.base}/terms`);
  const propose = async (g: { base: string }, by = alice): Promise<string> => (await sign(by, `${g.base}/terms`, proposal([alice.userId, bob.userId]))).consent.rulesHash;
  const discard = (g: { base: string }, hash: string) => call(alice, "POST", `${g.base}/terms/${hash}/discard`);
  const put = async (g: { base: string }, hash: string) => {
    for (const m of [alice, bob]) await sign(m, `${g.base}/terms/${hash}/approval`);
    await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
  };

  it("throws away the proposal it names, with the contract's pause", async () => {
    const g = await readyGroup("Throw", "USDC_ONLY");
    const hash = await propose(g);
    const op = (await discard(g, hash)).body;
    expect([op.kind, op.invocation.function]).toEqual(["PAUSE", "pause"]);
    const done = await submit(alice, op);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await view(g)).toMatchObject({ active: null, proposal: null });
  });

  it("refuses once the group has opened, when prepared and when about to be sent, and never holds up the plain pause", async () => {
    const g = await readyGroup("Opened", "USDC_ONLY");
    const hash = await propose(g);
    const op = (await discard(g, hash)).body;
    await put(g, hash);
    expect(refusal(await submit(alice, op))).toEqual(["GROUP_OPENED", undefined]);
    expect((await view(g)).active.paused).toBe(false);
    expect(refusal(await discard(g, hash))).toEqual(["GROUP_OPENED", undefined]);
    await sign(alice, `${g.base}/pause`);
    expect((await view(g)).active.paused).toBe(true);
  });

  it("refuses when another proposal is open, or none", async () => {
    const g = await readyGroup("Replaced", "USDC_ONLY");
    const first = await propose(g);
    const op = (await discard(g, first)).body;
    const second = await propose(g, bob);
    expect(refusal(await submit(alice, op))).toEqual(["PROPOSAL_GONE", undefined]);
    expect((await view(g)).proposal.hash).toBe(second);
    expect(refusal(await discard(g, first))).toEqual(["PROPOSAL_GONE", undefined]);
    await sign(bob, `${g.base}/pause`);
    expect(refusal(await discard(g, second))).toEqual(["PROPOSAL_GONE", undefined]);
  });

  it("answers a signature sent again with what became of it, not with a refusal of its own", async () => {
    const g = await readyGroup("Again", "USDC_ONLY");
    const op = (await discard(g, await propose(g))).body;
    const signed = signature(alice, op);
    const send = () => call(alice, "POST", `/v1/operations/${op.operationId}/signature`, signed);
    expect((await send()).status).toBe(200);
    expect(refusal(await send())[0]).not.toBe("PROPOSAL_GONE");
  });

  it("answers a second tab with the execution row when both send the same throw-away at once", async () => {
    const g = await readyGroup("TwoTabs", "USDC_ONLY");
    const hash = await propose(g);
    const op = (await discard(g, hash)).body;
    const signed = signature(alice, op);
    const actionKey = `sponsor:${alice.userId}:${op.operationId}`;

    // Stage deterministically against the real database:
    // 1. Both tabs finish exitSignature, then both call own() in submit and see sent=false from the real DB.
    // 2. Tab 1 passes mayDiscard(), commits INSERT INTO executions, and pauses before answering.
    // 3. The proposal vanishes on chain (as if tab 1's pause just landed), then tab 2's mayDiscard() runs and sees null.
    // 4. Tab 2 must re-check the execution row and answer 200 with tab 1's executionId (never PROPOSAL_GONE).
    const gate = () => {
      let open = () => {};
      const promise = new Promise<void>((resolve) => { open = resolve; });
      return { promise, resolve: open };
    };
    const bothInSubmit = gate();
    const bothSawUnsent = gate();
    const tab1Inserted = gate();
    const releaseTab1 = gate();
    const releaseTab2Discard = gate();
    let exitedCheck = 0;
    let unsentReads = 0;
    let proposalReads = 0;

    const baseClient = chain.client();
    const racingClient = {
      ...baseClient,
      rpc: async () => {
        const rpc = await baseClient.rpc();
        const origSim = rpc.simulateTransaction.bind(rpc);
        return {
          ...rpc,
          simulateTransaction: async (...args: Parameters<typeof origSim>) => {
            const xdr = args[0]?.toXDR?.() ?? "";
            const isProposal = typeof xdr === "string" && Buffer.from(xdr, "base64").includes(Buffer.from("proposal"));
            if (unsentReads >= 2 && isProposal) {
              const n = ++proposalReads;
              if (n === 2) {
                await releaseTab2Discard.promise;
              }
            }
            return origSim(...args);
          },
        };
      },
    };
    const { ports } = composePorts({
      pool: db.pool, client: racingClient as typeof baseClient, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll, limits: LIMITS,
      groups: { agent: agent.publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
      assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle },
    });
    const baseSponsor = ports.sponsor!;
    const realExit = baseSponsor.exitSignature!;
    const racePorts = {
      ...ports,
      sponsor: {
        ...baseSponsor,
        exitSignature: async (...args: Parameters<typeof realExit>) => {
          const res = await realExit(...args);
          if (++exitedCheck === 2) bothInSubmit.resolve();
          await bothInSubmit.promise;
          return res;
        },
      },
    };
    const generous = { capacity: 1e6, refillPerSecond: 1e6 };
    const app = await buildServer({
      publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: racePorts,
      health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
      rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
    });
    const raceHttp = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));

    let heldTab1 = false;
    const realQuery = db.pool.query.bind(db.pool);
    const spy = vi.spyOn(db.pool, "query").mockImplementation((async (...args: unknown[]) => {
      const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
      const params = Array.isArray(args[1]) ? args[1] : undefined;
      const result = await (realQuery as (...a: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>)(...args);
      if (exitedCheck >= 2 && sql.includes("o.subject AS discards") && params?.[0] === op.operationId && !result.rows[0]?.execution_id) {
        if (++unsentReads === 2) bothSawUnsent.resolve();
        await bothSawUnsent.promise;
      }
      if (!heldTab1 && sql.includes("INSERT INTO executions") && params?.includes(actionKey)) {
        heldTab1 = true;
        tab1Inserted.resolve();
        await releaseTab1.promise;
      }
      return result;
    }) as typeof db.pool.query);

    try {
      const send = () => call(alice, "POST", `/v1/operations/${op.operationId}/signature`, signed, raceHttp);
      const tab1 = send();
      const tab2 = send();
      await tab1Inserted.promise;
      g.vault.proposal = null;
      releaseTab2Discard.resolve();
      // Whichever tab ran mayDiscard second must answer 200 while the first is still held between insert and answer.
      const second = await Promise.race([tab1, tab2]);
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      releaseTab1.resolve();
      const [r1, r2] = await Promise.all([tab1, tab2]);
      expect(r1.status, JSON.stringify(r1.body)).toBe(200);
      expect(r2.status, JSON.stringify(r2.body)).toBe(200);
      expect(r2.body.executionId).toBe(r1.body.executionId);
    } finally {
      bothInSubmit.resolve();
      bothSawUnsent.resolve();
      tab1Inserted.resolve();
      releaseTab2Discard.resolve();
      releaseTab1.resolve();
      spy.mockRestore();
      app.server.closeAllConnections();
      await app.close();
    }
  });
});

describe("a two-asset group", () => {
  let g: Awaited<ReturnType<typeof readyGroup>>;
  beforeAll(async () => {
    g = await readyGroup("mixed", "MIXED", [alice, bob], { allowPricedDeposit: true });
    const price = {
      pricedDeposit: true, haircutBps: 200, maxDivergenceBps: 200, minRate: "500000", maxRate: "50000000",
      op: { bps: 200, amountAtoms: "5000000000" }, member: { bps: 300, amountAtoms: "7500000000" }, period: { bps: 500, amountAtoms: "10000000000" },
      lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
    };
    await activate(g, { ...proposal([alice.userId, bob.userId], { USDC: LIMIT, XLM: LIMIT }), price });
    const quoted = await ok(alice, "GET", `${g.base}/deposit-preview?maxUsdcAtoms=${100n * UNIT}&maxXlmAtoms=${100n * UNIT}`);
    const both = await sign(alice, `${g.base}/deposits`, { kind: "BOTH", maxUsdcAtoms: String(100n * UNIT), maxXlmAtoms: String(100n * UNIT), minSharesAtoms: "1" });
    // The page's "Shares, about" on the approval comes from here.
    expect(both.consent.sharesAtoms).toBe(quoted.sharesAtoms);
  });

  it("prices a one-asset deposit only when asked and only with a usable price", async () => {
    expect(refusal(await call(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)))).toEqual(["TERMS_MISMATCH", "allowPriced"]);
    const before = await operations(g.groupId);
    for (const error of [821, 822, 823, 824, 825, 826]) {
      g.vault.priceError = error;
      expect(refusal(await call(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT, true)))).toEqual(["READ_UNAVAILABLE", "price"]);
    }
    g.vault.priceError = null;
    const good = g.vault.band;
    for (const band of [[0n, 1n, 1n, 1n], [1n, 0n, 1n, 1n], [2n, 1n, 1n, 1n]] as const) {
      g.vault.band = [...band];
      expect(refusal(await call(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT, true)))).toEqual(["READ_UNAVAILABLE", "price"]);
    }
    g.vault.band = good;
    expect(await operations(g.groupId)).toBe(before);
    expect((await ok(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT, true))).consent.allowPriced).toBe(true);
  });

  it("says where each price in the value comes from and when it was written", async () => {
    const at = (secs: bigint) => new Date(Number(secs) * 1000).toISOString();
    const feeds = [
      { source: "REFLECTOR", pair: "XLM/USD", contract: oracle.reflector, time: at(chain.priceWritten.reflector) },
      { source: "REFLECTOR", pair: "USDC/USD", contract: oracle.reflector, time: at(chain.priceWritten.reflector) },
      { source: "CHAINLINK", pair: "XLM/USD", contract: oracle.chainlink, time: at(chain.priceWritten.chainlink) },
      { source: "CHAINLINK", pair: "USDC/USD", contract: oracle.chainlink, time: at(chain.priceWritten.chainlink) },
    ];
    expect((await ok(bob, "GET", `${g.base}/balances`)).value).toMatchObject({ status: "OK", prices: feeds });
    g.vault.priceError = 822;
    expect((await ok(bob, "GET", `${g.base}/balances`)).value).toEqual({ status: "UNAVAILABLE", reason: "PriceStale", prices: feeds });
    g.vault.priceError = null;
  });

  it("takes both assets and leaves with both while there is no price", async () => {
    g.vault.priceError = 821;
    await sign(bob, `${g.base}/deposits`, { kind: "BOTH", maxUsdcAtoms: String(UNIT), maxXlmAtoms: String(UNIT), minSharesAtoms: "1" });
    await sign(bob, `${g.base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    const balances = await ok(bob, "GET", `${g.base}/balances`);
    expect(balances.value.status).toBe("UNAVAILABLE");
    expect(balances.assets.map((a: { asset: string }) => a.asset)).toEqual(["USDC", "XLM"]);
    g.vault.priceError = null;
  });

  it("refuses a priced deposit while a holder has not signed the terms", async () => {
    g.vault.shares.set(fixtureContract("stranger"), UNIT);
    expect(refusal(await call(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT, true)))).toEqual(["REQUEST_INVALID", "HolderUnapproved"]);
    g.vault.shares.delete(fixtureContract("stranger"));
  });
});

/* ---- what no signed terms name, and who may leave ---- */

type ScMap = Extract<xdr.ScVal, { type: "scvMap" }>;
const nameOf = (e: xdr.ScMapEntry) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString();
const withField = (map: xdr.ScVal, name: string, val: xdr.ScVal) =>
  xdr.ScVal.scvMap((map as ScMap).map!.map((e) => (nameOf(e) === name ? new xdr.ScMapEntry({ key: e.key, val }) : e)));
const fieldOf = (map: xdr.ScVal, name: string) => (map as ScMap).map!.find((e) => nameOf(e) === name)!.val;
const leaveAll = (shares: bigint) => ({ sharesAtoms: String(shares), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
const SOURCES = ["CAPABILITY_UNAVAILABLE", "price_sources"];
const POOL_CODE = ["CAPABILITY_UNAVAILABLE", "pool_code"];

describe("price sources and the priced deposit switch, which no terms name", () => {
  const otherOracle = (config: xdr.ScVal, name: string, val: xdr.ScVal) => {
    const [one] = (fieldOf(config, "oracle") as Extract<xdr.ScVal, { type: "scvVec" }>).vec!;
    return withField(config, "oracle", xdr.ScVal.scvVec([withField(one!, name, val)]));
  };

  it("refuses any difference from the pinned ones before money goes in or rules change, and never on the way out", async () => {
    const g = await readyGroup("sources", "MIXED");
    const terms = { ...proposal([alice.userId, bob.userId], { USDC: LIMIT, XLM: LIMIT }) };
    const hash = await activate(g, terms);
    await sign(alice, `${g.base}/deposits`, { kind: "BOTH", maxUsdcAtoms: String(10n * UNIT), maxXlmAtoms: String(10n * UNIT), minSharesAtoms: "1" });
    expect((await ok(bob, "GET", `${g.base}/terms`)).vault).toEqual({
      pricedDepositSwitch: false, matchesRegistry: true,
      priceSources: [{ reflector: oracle.reflector, chainlink: oracle.chainlink, feedXlm: oracle.feedXlm, feedUsdc: oracle.feedUsdc }],
    });
    const next = await sign(alice, `${g.base}/terms`, terms);
    const right = g.vault.config;
    const elsewhere = Address.fromString(fixtureContract("other-feed")).toScVal();
    const other = xdr.ScVal.scvBytes(Buffer.alloc(32, 7));
    const wrong = [
      otherOracle(right, "reflector", elsewhere), otherOracle(right, "chainlink", elsewhere), otherOracle(right, "feed_xlm", other),
      otherOracle(right, "feed_usdc", other), otherOracle(right, "reflector_hash", other), otherOracle(right, "chainlink_hash", other),
      withField(right, "oracle", xdr.ScVal.scvVec([])), withField(right, "allow_priced_deposit", xdr.ScVal.scvBool(true)),
    ];
    for (const config of wrong) {
      g.vault.config = config;
      for (const reply of [
        await call(alice, "POST", `${g.base}/terms`, terms), await call(bob, "POST", `${g.base}/terms/${next.consent.rulesHash}/approval`),
        await call(bob, "POST", `${g.base}/terms/${next.consent.rulesHash}/activation`),
        await call(alice, "POST", `${g.base}/deposits`, { kind: "BOTH", maxUsdcAtoms: "100", maxXlmAtoms: "100", minSharesAtoms: "1" }),
        await call(alice, "GET", `${g.base}/deposit-preview?maxUsdcAtoms=100&maxXlmAtoms=100`),
      ]) {
        const [code, field] = refusal(reply);
        // The switch turned on is also a broken link between the record and the vault.
        expect([code, field === "links" ? "price_sources" : field]).toEqual(SOURCES);
      }
      expect((await ok(bob, "GET", `${g.base}/terms`)).vault.matchesRegistry).toBe(false);
      expect((await ok(bob, "GET", `${g.base}/balances`)).value).toEqual({ status: "UNAVAILABLE", reason: "price_sources", prices: [] });
    }
    await sign(alice, `${g.base}/exits`, leaveAll(UNIT));
    await sign(alice, `${g.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    await sign(bob, `${g.base}/pause`);
    await sign(bob, `${g.base}/revoke-agent`);
    g.vault.config = right;
    expect(hash).toHaveLength(64);
  });
});

describe("lending pools", () => {
  it("takes only pools that run the pinned code, when proposing, signing, activating and paying in", async () => {
    const g = await readyGroup("pools", "USDC_ONLY");
    const terms = proposal([alice.userId, bob.userId]);
    const code = "cd".repeat(32);
    chain.poolCodes.set(POOL, code);
    expect(refusal(await call(alice, "POST", `${g.base}/terms`, terms))).toEqual(POOL_CODE);
    chain.poolCodes.set(POOL, PINNED_POOL_CODE);
    const proposed = await sign(alice, `${g.base}/terms`, terms);
    const hash: string = proposed.consent.rulesHash;
    chain.poolCodes.set(POOL, code);
    expect(refusal(await call(bob, "POST", `${g.base}/terms/${hash}/approval`))).toEqual(POOL_CODE);
    chain.poolCodes.set(POOL, PINNED_POOL_CODE);
    for (const m of [alice, bob]) await sign(m, `${g.base}/terms/${hash}/approval`);
    chain.poolCodes.set(POOL, code);
    expect(refusal(await call(alice, "POST", `${g.base}/terms/${hash}/activation`))).toEqual(POOL_CODE);
    chain.poolCodes.set(POOL, PINNED_POOL_CODE);
    await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);
    await sign(alice, `${g.base}/deposits`, deposit("USDC", UNIT));
    chain.poolCodes.set(POOL, code);
    expect(refusal(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)))).toEqual(POOL_CODE);
    await sign(alice, `${g.base}/exits`, leaveAll(UNIT / 2n));
    await sign(alice, `${g.base}/pause`);
    chain.poolCodes.set(POOL, PINNED_POOL_CODE);
  });
});

describe("both coins while some are lent", () => {
  const both = { kind: "BOTH", maxUsdcAtoms: String(UNIT), maxXlmAtoms: String(UNIT), minSharesAtoms: "1" };
  const preview = `maxUsdcAtoms=${UNIT}&maxXlmAtoms=${UNIT}`;

  it("takes both while everything is cash, and says why not before anything is prepared while some is lent", async () => {
    const g = await readyGroup("lent", "MIXED");
    await activate(g, proposal([alice.userId, bob.userId], { USDC: LIMIT, XLM: LIMIT }));
    await sign(alice, `${g.base}/deposits`, { ...both, maxUsdcAtoms: String(10n * UNIT), maxXlmAtoms: String(10n * UNIT) });
    await ok(alice, "GET", `${g.base}/deposit-preview?${preview}`);

    g.vault.pool = POOL;
    const before = [await operations(g.groupId), chain.sent.length];
    for (const reply of [await call(alice, "GET", `${g.base}/deposit-preview?${preview}`), await call(alice, "POST", `${g.base}/deposits`, both)]) {
      expect(refusal(reply)).toEqual(["REQUEST_INVALID", "BOTH_WHILE_LENT"]);
    }
    expect([await operations(g.groupId), chain.sent.length]).toEqual(before);
    // The way out is not touched.
    await ok(alice, "POST", `${g.base}/exits`, leaveAll(UNIT));

    g.vault.pool = null;
    g.vault.poolsUnread = true;
    for (const reply of [await call(alice, "GET", `${g.base}/deposit-preview?${preview}`), await call(alice, "POST", `${g.base}/deposits`, both)]) {
      expect(refusal(reply)).toEqual(["READ_UNAVAILABLE", "BOTH_UNREADABLE"]);
    }
    expect([await operations(g.groupId), chain.sent.length]).toEqual([before[0]! + 1, before[1]]);
    g.vault.poolsUnread = false;
    await sign(bob, `${g.base}/deposits`, both);
  });
});

describe("someone who has left the group chat", () => {
  const leftChat = (groupId: string, who: Member) => db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, who.userId]);

  it("still reads and leaves while they hold shares, and can do nothing else", async () => {
    const g = await readyGroup("left", "USDC_ONLY");
    await activate(g);
    await sign(alice, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    await sign(bob, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    await leftChat(g.groupId, bob);
    for (const path of ["", "/terms", "/balances", "/holders", "/withdrawals", `/exit-preview?sharesAtoms=${UNIT}`]) await ok(bob, "GET", `${g.base}${path}`);
    expect(refusal(await call(bob, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)))).toEqual(["GROUP_NOT_FOUND", undefined]);
    expect(refusal(await call(bob, "GET", `${g.base}/deposit-preview?asset=USDC&amountAtoms=1`))).toEqual(["GROUP_NOT_FOUND", undefined]);
    expect(refusal(await call(bob, "POST", `${g.base}/terms`, proposal([alice.userId])))).toEqual(["GROUP_NOT_FOUND", undefined]);
    expect(refusal(await call(bob, "POST", `${g.base}/former-holders/payout`, { holder: fixtureContract("x") }))).toEqual(["GROUP_NOT_FOUND", undefined]);
    // Someone who never held shares and is not in the chat still gets nothing.
    expect(refusal(await call(mallory, "POST", `${g.base}/exits`, leaveAll(1n)))).toEqual(["GROUP_NOT_FOUND", undefined]);
    const queued = await sign(bob, `${g.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 });
    await sign(bob, `${g.base}/withdrawals/${queued.consent.operationId}/cancel`);
    await sign(bob, `${g.base}/pause`);
    await sign(bob, `${g.base}/revoke-agent`);
    const mine = async (who: Member) => (await ok(who, "GET", "/v1/asset-groups/held")).groups.filter((x: { groupId: string }) => x.groupId === g.groupId);
    expect(await mine(bob)).toEqual([{ groupId: g.groupId, name: "left", checked: true }]);
    expect([await mine(alice), await mine(mallory)]).toEqual([[], []]);
    const out = await ok(bob, "POST", `${g.base}/exits`, leaveAll(10n * UNIT));
    const sent = await submit(bob, out);
    expect(sent.body.transaction.finality).toBe("CONFIRMED");
    // He holds nothing now: the group is off his list, and what he sent is still his to read, and only his.
    expect(await mine(bob)).toEqual([]);
    expect((await ok(bob, "GET", `/v1/executions/${sent.body.executionId}`)).transaction.finality).toBe("CONFIRMED");
    expect(refusal(await call(mallory, "GET", `/v1/executions/${sent.body.executionId}`))[0]).toBe("RESOURCE_NOT_FOUND");
    // Nothing of theirs is left in it.
    for (const path of ["", "/balances"]) expect(refusal(await call(bob, "GET", `${g.base}${path}`))).toEqual(["GROUP_NOT_FOUND", undefined]);
  });
});

describe("a queued withdrawal somebody else cancels after it expired", () => {
  it("is not put down to the member the call named", async () => {
    const g = await readyGroup("caller", "USDC_ONLY");
    await activate(g);
    await sign(alice, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    const queued = await sign(alice, `${g.base}/withdrawals`, { sharesAtoms: String(UNIT), minUsdcAtoms: String(50n * UNIT), minXlmAtoms: "0", deadlineSeconds: 3600 });
    const id: string = queued.consent.operationId;
    await tick();
    const trace = async () => [
      await operations(g.groupId),
      (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM chat_events WHERE group_id = $1", [g.groupId])).rows[0]!.n,
    ];
    const before = await trace();
    // Past the deadline anyone may cancel, naming whoever they like as the caller. Here the vault no longer has it.
    for (const key of [...g.vault.requests.keys()]) if (key.endsWith(`:${id}`)) g.vault.requests.delete(key);
    await tick();
    const shown = (await ok(alice, "GET", `${g.base}/withdrawals`)).withdrawals.find((w: { requestId: string }) => w.requestId === id);
    expect(shown.state).toBe("CLOSED");
    expect(Object.keys(shown).filter((k) => /caller|by|actor|cancelled/i.test(k))).toEqual([]);
    expect(await trace()).toEqual(before);
  });
});

describe("an account that no longer passes the account check", () => {
  let g: Awaited<ReturnType<typeof readyGroup>>;
  beforeAll(async () => { g = await readyGroup("binding", "USDC_ONLY"); });
  const accountOf = async (m: Member) => (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [m.userId])).rows[0]!.smart_account;
  const notVerified = (reply: { status: number; body: { error?: { code: string } } }) => expect(reply.body.error?.code, JSON.stringify(reply.body)).toBe("ACCOUNT_NOT_VERIFIED");

  it("sets up no group, proposes and approves no terms, activates nothing and pays nothing in", async () => {
    const fresh = await makeGroup("binding setup");
    const terms = proposal([alice.userId, bob.userId]);
    const proposing = await ok(alice, "POST", `${g.base}/terms`, terms);
    const account = await accountOf(alice), other = await accountOf(bob);
    const sends = () => chain.sent.length;
    let before: number;

    // A founder who is not the caller counts too.
    chain.foreign.add(other);
    try {
      notVerified(await call(alice, "POST", fresh.base, { mode: "USDC_ONLY" }));
    } finally { chain.foreign.delete(other); }

    chain.foreign.add(account);
    try {
      before = sends();
      notVerified(await call(alice, "POST", fresh.base, { mode: "USDC_ONLY" }));
      notVerified(await submit(alice, proposing));
      notVerified(await call(alice, "POST", `${g.base}/terms`, terms));
      expect(sends()).toBe(before);
    } finally { chain.foreign.delete(account); }
    expect((await submit(alice, proposing)).status).toBe(200);
    const hash: string = proposing.consent.rulesHash;
    await sign(bob, `${g.base}/terms/${hash}/approval`);
    chain.foreign.add(account);
    try {
      notVerified(await call(alice, "POST", `${g.base}/terms/${hash}/approval`));
    } finally { chain.foreign.delete(account); }
    await sign(alice, `${g.base}/terms/${hash}/approval`);
    chain.foreign.add(account);
    try {
      before = sends();
      notVerified(await call(alice, "POST", `${g.base}/terms/${hash}/activation`));
      expect(sends()).toBe(before);
    } finally { chain.foreign.delete(account); }
    await ok(alice, "POST", `${g.base}/terms/${hash}/activation`);

    const prepared = await ok(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT));
    chain.foreign.add(account);
    try {
      before = sends();
      const count = await operations(g.groupId);
      notVerified(await call(alice, "POST", `${g.base}/deposits`, deposit("USDC", UNIT)));
      notVerified(await submit(alice, prepared));
      expect([sends(), await operations(g.groupId)]).toEqual([before, count]);
    } finally { chain.foreign.delete(account); }
    // The signature was not used up.
    expect((await submit(alice, prepared)).status).toBe(200);
  });

  it("still asks for a payout, cancels, leaves, pauses and revokes the agent", async () => {
    await sign(alice, `${g.base}/deposits`, deposit("USDC", 10n * UNIT));
    const account = await accountOf(alice);
    chain.foreign.add(account);
    try {
      const request = { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 };
      await sign(alice, `${g.base}/withdrawals`, request);
      const [queued] = (await ok(alice, "GET", `${g.base}/withdrawals`)).withdrawals;
      await sign(alice, `${g.base}/withdrawals/${queued.requestId}/cancel`);
      await sign(alice, `${g.base}/revoke-agent`);
      await sign(alice, `${g.base}/pause`);
      await sign(alice, `${g.base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    } finally { chain.foreign.delete(account); }
  });

  it("checks every kind that brings money in or changes rules, and no kind that takes it out", () => {
    const checked = ASSET_OPERATION_KINDS.filter((k) => !WAYS_OUT.has(k));
    expect(checked.sort()).toEqual(["DEPOSIT", "MANDATE_APPROVAL", "MANDATE_PROPOSE", "REGISTER_INTENT"]);
    // The same kinds are the ones that draw on the exit budget and may be signed by a holder who left the chat.
    expect([...ASSET_EXIT_KINDS].sort()).toEqual(ASSET_OPERATION_KINDS.filter((k) => WAYS_OUT.has(k)).sort());
  });
});
