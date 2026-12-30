/**
 * The way out of a group that holds USDC, XLM or both, walked as exit-walk.test.ts walks the earlier vault: a member who
 * lost their owner passkey, the ordinary sponsor quota used up, the sponsor's balance at its floor and every ordinary
 * request count empty. LOCAL_UNIT chain fixture and EMULATOR passkeys: no testnet transaction is made and none is claimed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import { buildServer, type ServerOptions } from "../src/server.ts";
import { keypairEnvelopeSigner, type ChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Keypair, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { createAssetKeeper, PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { routes, type RouteName } from "../../../packages/schemas/src/index.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { addPasskey, httpClient, ORIGIN, signInRequest, signUp, sponsorSigner, type Http, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";
import { ASSET_WALK, EXIT, SAFETY, type Sends } from "./exit-walk-lists.ts";
import { GOAL_CONTRACT, GoalBooks } from "./goals-chain.ts";

/** The only calls that send, by the kind of the operation signed. */
const SIGNATURES: Record<string, Sends> = {
  ADD_PASSKEY: SAFETY, REMOVE_PASSKEY: SAFETY, PAUSE: SAFETY, AGENT_REVOKE: SAFETY,
  REDEEM_REQUEST: EXIT, ASSET_UNWIND: EXIT, REDEEM_CANCEL: EXIT, ASSET_PAY_OUT: EXIT, REDEEM_IN_KIND: EXIT, GOAL_TAKE_BACK: EXIT,
};
const POOL = fixtureContract("asset-walk-pool");
const UNIT = 10_000_000n;
const poll = { attempts: 2, intervalMs: 1 };
const NONE = { maxStroops: 0n, maxOperations: 0 };
const SPENT: typeof DEFAULT_LIMITS = { ...DEFAULT_LIMITS, calls: { ...DEFAULT_LIMITS.calls, perSession: NONE, perAccount: NONE, global: NONE } };
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};

const chain = new AssetChain();
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const agent = Keypair.random().publicKey();
const books = new GoalBooks(chain);
const exitKey = Keypair.random();
const keeperKey = Keypair.random();
/** The source account of every transaction sent, in order. */
const sources: string[] = [];

function watched(): ChainClient {
  const inner = books.over(chain.client());
  return { ...inner, rpc: async () => {
    const server = await inner.rpc();
    return { ...server,
      sendTransaction: (async (tx: Parameters<typeof server.sendTransaction>[0]) => {
        sources.push((TransactionBuilder.fromXdr(tx.toXdr(), inner.network.passphrase) as unknown as { source: string }).source);
        return server.sendTransaction(tx);
      }) as RpcPort["sendTransaction"],
    };
  } };
}

let db: Awaited<ReturnType<typeof createDatabase>>;
const apps: Awaited<ReturnType<typeof buildServer>>[] = [];

async function serve(limits: typeof DEFAULT_LIMITS, rateLimits: ServerOptions["rateLimits"]) {
  const { ports } = composePorts({
    pool: db.pool, client: watched(), publicOrigin: ORIGIN, sponsor: sponsorSigner, exitSponsor: keypairEnvelopeSigner(exitKey),
    allowEmulator: true, limits, poll, goals: { chain: books.reads(), contract: GOAL_CONTRACT },
    groups: { agent, market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle, reviewedPools: reviewedAs(POOL) },
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, ...(rateLimits ? { rateLimits } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
  });
  apps.push(app);
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

beforeAll(async () => { db = await createDatabase(); }, 120_000);
afterAll(async () => {
  for (const app of apps) {
    app.server.closeAllConnections();
    await app.close();
  }
  await db?.drop();
}, 60_000);

const ok = async (reply: ReturnType<Http>) => {
  const r = await reply;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const sign = (who: { device: Member["device"] }, passkey: string, prepared: { signingPayload: string }) => who.device.get(passkey, prepared.signingPayload);

/** A two-member group holding USDC with active rules and money from both. All under normal limits. */
async function setUp() {
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const http = await serve(DEFAULT_LIMITS, { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous });
  const member = await signUp(http, "walker");
  const other = await signUp(http, "other");
  const post = (by: Member, path: string, body: unknown = {}) => ok(http(by.cookie, "POST", path, body));
  const signed = async (by: Member, path: string, body: unknown = {}) => {
    const prepared = await post(by, path, body);
    await post(by, `/v1/operations/${prepared.operationId}/signature`, sign(by, by.passkey, prepared));
    return prepared;
  };
  for (const m of [member, other]) await post(m, "/v1/account/deployment");
  const account = (await ok(http(member.cookie, "GET", "/v1/account"))).smartAccount as string;
  const groupId = (await post(member, "/v1/groups", { name: "asset walk" })).id as string;
  await joinGroupAsContact((by: Member, url: string, body?: unknown) => post(by, url, body), member, { actor: other, userId: other.userId }, groupId);
  const base = `/v1/groups/${groupId}/asset-vault`;
  let view = await post(member, base, { mode: "USDC_ONLY" });
  for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await post(member, base, { mode: "USDC_ONLY" });
  expect(view.status).toBe("READY");
  const limit = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
  const { consent } = await signed(member, `${base}/terms`, {
    memberIds: [member.userId, other.userId], limits: { USDC: limit }, pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }],
    periodSeconds: 86_400, approvalDays: 8, expiresDays: 30,
  });
  for (const m of [member, other]) await signed(m, `${base}/terms/${consent.rulesHash}/approval`);
  await post(member, `${base}/terms/${consent.rulesHash}/activation`);
  for (const m of [member, other]) {
    await signed(m, `${base}/deposits`, { kind: "ONE", asset: "USDC", amountAtoms: String(100n * UNIT), minSharesAtoms: String(100n * UNIT), allowPriced: false });
  }
  const vault = chain.vaults.get(view.contracts.find((c: { role: string }) => c.role === "vault").address)!;
  // Someone who holds shares under no rules they signed, for the payout.
  const former = fixtureContract("asset-walk-former");
  vault.shares.set(former, UNIT);
  vault.free = [vault.free[0] + UNIT, vault.free[1]];
  // Money of theirs in a goal, paid for under normal limits.
  const made = await post(member, `/v1/groups/${groupId}/goals`, {
    title: "walk goal", note: "", asset: "USDC", targetAtoms: String(10n * UNIT), deadline: Math.floor(Date.now() / 1000) + 3 * 86_400,
    payee: { type: "ADDRESS", address: Keypair.random().publicKey() },
  });
  books.nextId = made.goalId;
  await post(member, `/v1/operations/${made.operationId}/signature`, sign(member, member.passkey, made));
  await signed(member, `/v1/goals/${made.goalId}/gifts`, { amountAtoms: String(3n * UNIT) });
  return { member, account, groupId, base, vault, former, goalId: made.goalId as string };
}

const matching = (method: string, path: string): RouteName => {
  const found = (Object.entries(routes) as [RouteName, { method: string; path: string }][])
    .find(([, r]) => r.method === method && new RegExp(`^${r.path.replace(/:[A-Za-z]+/g, "[^/]+")}$`).test(path.split("?")[0]!));
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found[0];
};

const usage = async () => Object.fromEntries((await db.pool.query<{ id: string; n: number }>(
  "SELECT scope_id AS id, sum(operations)::int AS n FROM sponsor_usage WHERE scope_kind = 'GLOBAL' GROUP BY scope_id")).rows.map((r) => [r.id, r.n]));

describe("the whole way out of a USDC or XLM group, for a member who lost their owner passkey", () => {
  it("is walked with no ordinary quota, no balance above the floor and no ordinary request count left", async () => {
    const { member, account, groupId, base, vault, former, goalId } = await setUp();
    chain.xlmStroops = DEFAULT_LIMITS.reserveFloorStroops;
    const small = { capacity: 60, refillPerSecond: 0.001 };
    const started = () => serve(SPENT, {
      ip: { capacity: 200, refillPerSecond: 0.001 }, anonymous: { capacity: 60, refillPerSecond: 0.001 },
      session: small, account: small, sessionReads: small, accountReads: small,
    });
    let raw = await started();

    const walked = new Set<RouteName>();
    const signedKinds = new Set<string>();
    /** The same client the app's screens use, holding every call to the list. */
    const http: Http = async (cookie, method, path, body, headers) => {
      const route = matching(method, path);
      expect(Object.keys(ASSET_WALK), `${method} ${path} is not listed`).toContain(route);
      let sends: Sends = null;
      let kind: string | undefined;
      if (route === "submitSignature" || route === "submitAccountSignature") {
        kind = (await db.pool.query<{ kind: string }>("SELECT kind FROM operations WHERE id = $1", [path.split("/").at(-2)])).rows[0]!.kind;
        sends = SIGNATURES[kind]!;
      }
      const before = await usage();
      const sent = sources.length;
      const reply = await raw(cookie, method, path, body, headers);
      expect(reply.status, `${route} ${kind ?? ""} ${JSON.stringify(reply.body)}`).toBe(200);
      const drawn = Object.entries(await usage()).filter(([id, n]) => n !== (before[id] ?? 0)).map(([id]) => id);
      const paid = sources.slice(sent);
      if (!sends) expect([route, drawn, paid]).toEqual([route, [], []]);
      else {
        expect([route, kind, drawn.length, sends.pools]).toEqual([route, kind, 1, expect.arrayContaining(drawn)]);
        expect([route, kind, paid]).toEqual([route, kind, [sends.pays === "exit" ? exitKey.publicKey() : sponsorSigner.publicKey]]);
        expect(reply.body.transaction.finality, `${route} ${kind}`).toBe("CONFIRMED");
      }
      walked.add(route);
      if (kind) signedKinds.add(kind);
      return reply;
    };

    let cookie = member.cookie;
    const get = (path: string) => ok(http(cookie, "GET", path));
    const post = (path: string, body: unknown = {}) => ok(http(cookie, "POST", path, body));

    // A second passkey, then the loss of the first. Signing in is counted by address, so it comes before that is used up.
    const recovery = await addPasskey(raw, member, "RECOVERY");
    const add = await post("/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery });
    await post(`/v1/account/operations/${add.operationId}/signature`, sign(member, member.passkey, add));
    const signIn = async (passkey = recovery) => (await http(null, "POST", "/v1/auth/verify", await signInRequest(http, member.device, passkey))).cookie!;
    const exhaust = async () => {
      for (const send of [
        () => raw(cookie, "GET", "/v1/me"),
        () => raw(cookie, "POST", `/v1/groups/${groupId}/messages`, { text: "hello" }),
        () => raw(null, "GET", "/v1/capabilities"),
      ]) {
        let status = 200;
        for (let i = 0; i < 300 && status !== 429; i++) status = (await send()).status;
        expect(status).toBe(429);
      }
    };
    cookie = await signIn();
    await exhaust();

    await get("/v1/auth/session");
    await get("/v1/groups");
    await get(`/v1/groups/${groupId}`);
    await get("/v1/account");
    await get("/v1/account/passkeys");

    const lost = member.passkey;
    const replacement = await addPasskey((...call) => http(...call), { ...member, cookie }, "OWNER", member.device, { device: member.device, passkey: recovery });
    const rotation = { signerCredentialId: recovery, oldCredentialId: lost, replacementCredentialId: replacement };
    for (let i = 0; i < 2; i++) {
      const { operation } = await post("/v1/account/rotation", rotation);
      await post(`/v1/account/operations/${operation.operationId}/signature`, sign(member, recovery, operation));
      if (i === 0) await get("/v1/account/passkeys");
    }
    raw = await started();
    // With the new owner passkey: a session asks for the passkey it was opened with.
    cookie = await signIn(replacement);
    await exhaust();
    const submit = async (prepared: { operationId: string; credentialId: string; signingPayload: string }) => {
      expect(prepared.credentialId).toBe(replacement);
      const done = await post(`/v1/operations/${prepared.operationId}/signature`, sign(member, replacement, prepared));
      await get(`/v1/executions/${done.executionId}`);
      return done;
    };
    const withdrawal = async (id: string) =>
      (await get(`${base}/withdrawals`)).withdrawals.find((w: { requestId: string }) => w.requestId === id);

    await get(base);
    await get(`${base}/terms`);
    await get(`${base}/balances`);
    await get(`${base}/holders`);
    await get(`${base}/exit-preview?sharesAtoms=${UNIT}`);
    const facts = await get(`${base}/pool-facts?sharesAtoms=${UNIT}`);
    // Read at one ledger, from the vault's own books.
    expect(facts).toMatchObject({ ledger: expect.any(Number), pools: [], coins: [{ asset: "USDC", reservedExitAtoms: "0" }] });

    // Queue a withdrawal while the money is lent out, take it out of the pool, and be paid by the worker, which sends
    // with its own key and no sponsor quota.
    vault.inPools = [vault.free[0] - UNIT, 0n];
    vault.free = [UNIT, 0n];
    vault.pool = POOL;
    const keeper = createAssetKeeper({ pool: db.pool, client: watched(), signer: keypairEnvelopeSigner(keeperKey), maxFeeStroops: 10_000_000n, poll, retryAfterSeconds: 0 });
    const want = { sharesAtoms: String(10n * UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 };
    const first = await post(`${base}/withdrawals`, want);
    await submit(first);
    const id: string = first.consent.operationId;
    await keeper.tickAll();
    expect(await withdrawal(id)).toMatchObject({ state: "OPEN", reason: "MEMBER_UNWIND_NEEDED" });
    await submit(await post(`${base}/withdrawals/${id}/unwind`, { pool: POOL, asset: "USDC" }));
    const [before, sent] = [await usage(), sources.length];
    await keeper.tickAll();
    expect([sources.slice(sent), await usage()]).toEqual([[keeperKey.publicKey()], before]);
    expect(await withdrawal(id)).toMatchObject({ state: "PAID" });
    expect(vault.shares.get(account)).toBe(90n * UNIT);

    // Ask again and cancel.
    const second = await post(`${base}/withdrawals`, want);
    await submit(second);
    await submit(await post(`${base}/withdrawals/${second.consent.operationId}/cancel`));

    await submit(await post(`${base}/former-holders/payout`, { holder: former }));
    expect(vault.shares.has(former)).toBe(false);

    // Money in a goal, found from the group and taken back from the exit pools.
    expect((await get(`/v1/groups/${groupId}/goals`)).goals).toHaveLength(1);
    expect((await get(`/v1/goals/${goalId}`)).givers).toHaveLength(1);
    await submit(await post(`/v1/goals/${goalId}/take-back`, { amountAtoms: String(UNIT) }));

    // Out of the chat, and the money is still theirs to find, read and take.
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, member.userId]);
    expect((await get("/v1/asset-groups/held")).groups).toEqual([{ groupId, name: "asset walk", checked: true }]);
    for (const path of ["", "/terms", "/balances", "/holders", "/withdrawals"]) await get(`${base}${path}`);
    await submit(await post(`${base}/pause`));
    await submit(await post(`${base}/revoke-agent`));
    await submit(await post(`${base}/exits`, { sharesAtoms: String(90n * UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] }));
    expect(vault.shares.get(account)).toBe(0n);
    expect((await get("/v1/asset-groups/held")).groups).toEqual([]);

    // The goal too, from the home page: and with the ordinary fee money not merely used up but unreadable.
    chain.xlmStroops = null;
    expect((await get("/v1/goals/held")).goals).toEqual([{ id: goalId, groupId, title: "walk goal", asset: "USDC", atoms: String(2n * UNIT), checked: true }]);
    await get(`/v1/goals/${goalId}`);
    await submit(await post(`/v1/goals/${goalId}/take-back`, { amountAtoms: String(2n * UNIT) }));
    expect(books.given(goalId, account)).toBe(0n);
    chain.xlmStroops = DEFAULT_LIMITS.reserveFloorStroops;

    expect([...walked].sort()).toEqual(Object.keys(ASSET_WALK).sort());
    expect([...signedKinds].sort()).toEqual(Object.keys(SIGNATURES).sort());
  }, 180_000);
});
