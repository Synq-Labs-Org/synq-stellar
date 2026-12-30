/**
 * LOCAL_UNIT. Goal money through the real server, services and database: a send that loses its answer, leaving and
 * closing with money in a goal, and taking it back with no ordinary fee money left. The chain is a fixture that runs no
 * contract code and the passkeys are software ones, so nothing here is evidence of anything on a network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { Keypair, xdr } from "../../../packages/identity/test/sdk.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { httpClient, ORIGIN, signInRequest, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import { buildServer } from "../src/server.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";
import { GOAL_CONTRACT, GoalBooks } from "./goals-chain.ts";

/** Closing also reads wallet balances, which the fixture chain does not keep: empty while it is being asked. */
const wallet = vi.hoisted(() => ({ empty: false }));
vi.mock("@sync-stellar/chain-stellar", async (original) => {
  const real = await original<typeof import("@sync-stellar/chain-stellar")>();
  return {
    ...real,
    readBalances: async (...asked: Parameters<typeof real.readBalances>) =>
      (wallet.empty ? asked[1].map((q) => ({ ...q, atoms: 0n, ledger: 1 })) : real.readBalances(...asked)),
  };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const POOL = fixtureContract("goals-pool");
const UNIT = 10_000_000n;
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 12n, maxOperations: 10_000 } };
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
const books = new GoalBooks(chain);
const agent = Keypair.random().publicKey();
const shop = Keypair.random().publicKey();

let db: Awaited<ReturnType<typeof createDatabase>>;
const apps: Awaited<ReturnType<typeof buildServer>>[] = [];
type Http = ReturnType<typeof httpClient>;

/** A server started afresh over the same database: what survives it is what a restart keeps. */
async function serve(limits: typeof DEFAULT_LIMITS = LIMITS): Promise<Http> {
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const { ports } = composePorts({
    pool: db.pool, client: books.over(chain.client()), publicOrigin: ORIGIN, sponsor: sponsorSigner, exitSponsor: keypairEnvelopeSigner(Keypair.random()),
    allowEmulator: true, limits, poll: { attempts: 2, intervalMs: 1 }, closing: true,
    goals: { chain: books.reads(), contract: GOAL_CONTRACT },
    groups: { agent, market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle, reviewedPools: reviewedAs(POOL) },
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  apps.push(app);
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

let on: Http;
let alice: Member, bob: Member;

const ok = async (who: Member, method: "GET" | "POST", path: string, body?: unknown, http: Http = on) => {
  const r = await http(who.cookie, method, path, body ?? (method === "POST" ? {} : undefined));
  expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
};
const get = (who: Member, path: string, http?: Http) => ok(who, "GET", path, undefined, http);
const post = (who: Member, path: string, body?: unknown, http?: Http) => ok(who, "POST", path, body, http);
/** What a refusal names. */
const refused = async (who: Member, path: string, body: unknown, http: Http = on) => {
  const r = await http(who.cookie, "POST", path, body ?? {});
  return r.body.error?.field ?? `${r.status} ${JSON.stringify(r.body)}`;
};
const signature = (who: Member, prepared: { signingPayload: string }) => who.device.get(who.passkey, prepared.signingPayload);
const submit = (who: Member, prepared: { operationId: string; signingPayload: string }, http?: Http) =>
  post(who, `/v1/operations/${prepared.operationId}/signature`, signature(who, prepared), http);
const signed = async (who: Member, path: string, body?: unknown, http?: Http) => submit(who, await post(who, path, body, http), http);

let groupId: string;
/** The same member signed in again, as on a second device. */
async function elsewhere(who: Member, http: Http = on): Promise<Member> {
  const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(http, who.device, who.passkey));
  expect(login.status).toBe(200);
  return { ...who, cookie: login.cookie! };
}

/** A goal both members can give to, made and on the fixture ledger. */
async function newGoal(by: Member, over: Record<string, unknown> = {}): Promise<string> {
  const prepared = await post(by, `/v1/groups/${groupId}/goals`, {
    title: "Boat", note: "", asset: "USDC", targetAtoms: String(10n * UNIT), deadline: Math.floor(Date.now() / 1000) + chain.offsetSeconds + 3 * 86_400,
    payee: { type: "ADDRESS", address: shop }, ...over,
  });
  books.nextId = prepared.goalId;
  await submit(by, prepared);
  return prepared.goalId;
}
const gift = (amount: bigint) => ({ amountAtoms: String(amount) });
const fromVault = (amount: bigint) => ({ amountAtoms: String(amount), sharesAtoms: String(amount), minUsdcAtoms: String(amount), minXlmAtoms: "0" });

beforeAll(async () => {
  db = await createDatabase();
  on = await serve();
  [alice, bob] = await Promise.all([signUp(on, "Alice"), signUp(on, "Bob")]) as [Member, Member];
  for (const m of [alice, bob]) await post(m, "/v1/account/deployment");
  groupId = (await post(alice, "/v1/groups", { name: "goals" })).id;
  await joinGroupAsContact((by: Member, url: string, body?: unknown) => post(by, url, body), alice, { actor: bob, userId: bob.userId }, groupId);
  const base = `/v1/groups/${groupId}/asset-vault`;
  let view = await post(alice, base, { mode: "USDC_ONLY" });
  for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await post(alice, base, { mode: "USDC_ONLY" });
  const limit = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
  const terms = await post(alice, `${base}/terms`, {
    memberIds: [alice.userId, bob.userId], limits: { USDC: limit }, pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }],
    periodSeconds: 86_400, approvalDays: 8, expiresDays: 30,
  });
  await submit(alice, terms);
  for (const m of [alice, bob]) await signed(m, `${base}/terms/${terms.consent.rulesHash}/approval`);
  await post(alice, `${base}/terms/${terms.consent.rulesHash}/activation`);
  for (const m of [alice, bob]) await signed(m, `${base}/deposits`, { kind: "ONE", asset: "USDC", amountAtoms: String(100n * UNIT), minSharesAtoms: String(100n * UNIT), allowPriced: false });
});

afterAll(async () => {
  for (const app of apps) {
    app.server.closeAllConnections();
    await app.close();
  }
  await db?.drop();
});

/** Sends it, and the node does not show what became of it: the answer the member gets says nothing is known. */
async function lose(who: Member, prepared: { operationId: string; signingPayload: string }) {
  books.hidden = true;
  chain.send = "LOSE_RESPONSE";
  const answer = await submit(who, prepared);
  chain.send = "ACCEPT";
  expect(answer.transaction.finality).toBe("UNKNOWN");
}
const sent = (fn: string) => books.sends.filter((s) => s === fn).length;

describe("a send that lost its answer", () => {
  it.each([
    { kind: "give", fn: "give", slot: "in", path: "gifts", body: gift(UNIT) },
    { kind: "a yes from the vault", fn: "give_from_vault", slot: "in", path: "vault-gifts", body: fromVault(UNIT) },
    { kind: "take back", fn: "take_back", slot: "out", path: "take-back", body: gift(UNIT) },
    { kind: "take back a yes", fn: "take_back", slot: "out", path: "take-back", body: gift(UNIT), yes: true },
    { kind: "cancel", fn: "cancel", slot: "cancel", path: "cancel", body: {} },
  ])("$kind: no second one anywhere until the first is settled", async ({ fn, slot, path, body, yes }) => {
    const id = await newGoal(alice, yes ? { fromVault: true } : {});
    if (fn === "take_back") await signed(alice, `/v1/goals/${id}/${yes ? "vault-gifts" : "gifts"}`, yes ? fromVault(2n * UNIT) : gift(2n * UNIT));
    const before = sent(fn);
    await lose(alice, await post(alice, `/v1/goals/${id}/${path}`, body));

    // After a reload, on a second device and after a restart: said to be unanswered, and no second one is prepared.
    const phone = await elsewhere(alice);
    const restarted = await serve();
    for (const [who, http] of [[alice, on], [phone, on], [alice, restarted]] as const) {
      expect((await get(who, `/v1/goals/${id}`, http)).pending).toEqual([slot]);
      expect(await refused(who, `/v1/goals/${id}/${path}`, body, http)).toBe("StillChecking");
    }
    // Both ways of putting money in are one intention.
    if (slot === "in") {
      for (const [other, what] of [["gifts", gift(UNIT)], ["vault-gifts", fromVault(UNIT)]] as const) {
        expect(await refused(alice, `/v1/goals/${id}/${other}`, what)).toBe("StillChecking");
      }
    }
    expect(sent(fn)).toBe(before + 1);

    books.hidden = false;
    expect((await get(alice, `/v1/goals/${id}`)).pending).toEqual([]);
    expect(sent(fn)).toBe(before + 1);
  });

  it("a new goal: no second one in the group until the first is settled", async () => {
    const asked = { title: "Once", note: "", asset: "USDC", targetAtoms: String(UNIT), deadline: Math.floor(Date.now() / 1000) + 86_400, payee: { type: "ADDRESS", address: shop } };
    const before = sent("create");
    const prepared = await post(alice, `/v1/groups/${groupId}/goals`, asked);
    books.nextId = prepared.goalId;
    await lose(alice, prepared);
    books.hidden = true;
    const phone = await elsewhere(alice);
    for (const who of [alice, phone]) {
      expect((await get(who, `/v1/groups/${groupId}/goals`)).creating).toBe(true);
      expect(await refused(who, `/v1/groups/${groupId}/goals`, asked)).toBe("StillChecking");
    }
    books.hidden = false;
    const after = await get(alice, `/v1/groups/${groupId}/goals`);
    expect(after.creating).toBe(false);
    expect(after.goals.filter((g: { title: string }) => g.title === "Once")).toHaveLength(1);
    expect(sent("create")).toBe(before + 1);
  });

  it.each([
    { kind: "give", fn: "give", path: "gifts" },
    { kind: "take back", fn: "take_back", path: "take-back" },
  ])("$kind refused because old data is asleep: nothing sent, not counted as being checked, and it can be approved again", async ({ fn, path }) => {
    const id = await newGoal(alice);
    if (fn === "take_back") await signed(alice, `/v1/goals/${id}/gifts`, gift(2n * UNIT));
    const before = sent(fn);
    const prepared = await post(alice, `/v1/goals/${id}/${path}`, gift(UNIT));
    books.asleep = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }));
    const answer = await on(alice.cookie, "POST", `/v1/operations/${prepared.operationId}/signature`, signature(alice, prepared));
    expect([answer.status, answer.body.error?.code]).toEqual([409, "RESTORE_NEEDED"]);
    // What the wake sheet reads about this very step (apps/api/src/wake).
    const { rows } = await db.pool.query("SELECT denial_code, effect -> 'keys' AS keys FROM executions WHERE action_key = $1", [`sponsor:${alice.userId}:${prepared.operationId}`]);
    expect(rows).toEqual([{ denial_code: "RESTORE_NEEDED", keys: [books.asleep.toXdr("base64")] }]);
    books.asleep = null;
    expect(sent(fn)).toBe(before);
    expect((await get(alice, `/v1/goals/${id}`)).pending).toEqual([]);
    const again = await post(alice, `/v1/goals/${id}/${path}`, gift(UNIT));
    expect((await submit(alice, again)).transaction.finality).toBe("CONFIRMED");
    expect(sent(fn)).toBe(before + 1);
  });

  it("an unanswered give does not stop the same member taking back", async () => {
    const id = await newGoal(alice);
    await signed(alice, `/v1/goals/${id}/gifts`, gift(2n * UNIT));
    await lose(alice, await post(alice, `/v1/goals/${id}/gifts`, gift(UNIT)));
    books.hidden = true;
    const back = await post(alice, `/v1/goals/${id}/take-back`, gift(UNIT));
    books.hidden = false;
    expect((await submit(alice, back)).transaction.finality).toBe("CONFIRMED");
  });

  it("an unanswered take back from one goal does not stand in the way of another's", async () => {
    const [first, second] = [await newGoal(alice), await newGoal(alice)];
    for (const id of [first, second]) await signed(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    await lose(alice, await post(alice, `/v1/goals/${first}/take-back`, gift(UNIT)));
    const other = await post(alice, `/v1/goals/${second}/take-back`, gift(UNIT));
    books.hidden = false;
    expect((await submit(alice, other)).transaction.finality).toBe("CONFIRMED");
    expect(books.given(second, (await get(alice, "/v1/account")).smartAccount)).toBe(0n);
  });

  it("is let go once it can no longer land, and not before", async () => {
    const id = await newGoal(alice);
    const prepared = await post(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    chain.send = "DROP";
    const answer = await submit(alice, prepared);
    chain.send = "ACCEPT";
    expect(answer.transaction.finality).toBe("UNKNOWN");
    expect(await refused(alice, `/v1/goals/${id}/gifts`, gift(UNIT))).toBe("StillChecking");
    chain.offsetSeconds += 600;
    const again = await post(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    expect((await submit(alice, again)).transaction.finality).toBe("CONFIRMED");
    expect(books.given(id, (await get(alice, "/v1/account")).smartAccount)).toBe(UNIT);
    chain.offsetSeconds -= 600;
  });

  it("two devices that both prepared before either sent: one payment", async () => {
    const id = await newGoal(alice);
    const phone = await elsewhere(alice);
    const before = sent("give");
    const here = await post(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    // Another amount, so the two do not share a nonce: only the server's rule stands between them.
    const there = await post(phone, `/v1/goals/${id}/gifts`, gift(2n * UNIT));
    expect(await refused(alice, `/v1/operations/${here.operationId}/signature`, signature(alice, here))).toBe("Replaced");
    await submit(phone, there);
    expect(sent("give")).toBe(before + 1);
    expect((await get(alice, `/v1/goals/${id}`)).raisedAtoms).toBe(String(2n * UNIT));
  });

  it("two yeses signed at once from two devices: one payment", async () => {
    const id = await newGoal(alice, { fromVault: true });
    const phone = await elsewhere(alice);
    const before = sent("give_from_vault");
    const here = await post(alice, `/v1/goals/${id}/vault-gifts`, fromVault(UNIT));
    const there = await post(phone, `/v1/goals/${id}/vault-gifts`, fromVault(UNIT));
    const answers = await Promise.all([[alice, here], [phone, there]].map(([who, prepared]) =>
      on((who as Member).cookie, "POST", `/v1/operations/${(prepared as typeof here).operationId}/signature`, signature(who as Member, prepared as typeof here))));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    expect(sent("give_from_vault")).toBe(before + 1);
  });
});

describe("asking what became of an operation whose answer was lost", () => {
  it("answers only its own signer, and only once the server has its signature", async () => {
    const id = await newGoal(alice);
    const prepared = await post(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    const ask = async (who: Member) => (await on(who.cookie, "GET", `/v1/operations/${prepared.operationId}/execution`));
    expect((await ask(alice)).status).toBe(404);
    await lose(alice, prepared);
    expect((await ask(alice)).body.transaction.finality).not.toBe("CONFIRMED");
    expect((await ask(bob)).status).toBe(404);
    books.hidden = false;
    const found = (await ask(alice)).body;
    expect(found.groupId).toBe(groupId);
    expect(found.executionId).toBeTruthy();
  });
});

describe("leaving and closing with money in a goal", () => {
  beforeAll(() => { wallet.empty = true; });
  afterAll(() => { wallet.empty = false; });
  const owed = async (who: Member) => (await get(who, "/v1/me/closing/check")).open.filter((i: { what: string }) => i.what === "GOAL_MONEY");
  const held = async (who: Member) => (await get(who, "/v1/goals/held")).goals;
  /** Someone new in the group, so that each case starts with nothing anywhere. */
  async function joined(name: string): Promise<Member> {
    const member = await signUp(on, name);
    await post(member, "/v1/account/deployment");
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => post(by, url, body), alice, { actor: member, userId: member.userId }, groupId);
    return member;
  }
  const takeBack = async (who: Member, id: string, amount: bigint) =>
    (await signed(who, `/v1/goals/${id}/take-back`, gift(amount))).transaction.finality;

  it.each([
    { state: "open", after: async () => {} },
    { state: "missed", after: async (id: string) => { books.goals.get(id)!.deadline = 1n; chain.offsetSeconds += 4 * 86_400; } },
    { state: "cancelled", after: async (id: string) => { await signed(alice, `/v1/goals/${id}/cancel`); } },
    { state: "full and held, its payee unable to receive", after: async (id: string) => {
      await signed(alice, `/v1/goals/${id}/gifts`, gift(9n * UNIT));
      books.cannotReceive.add(shop);
      chain.offsetSeconds += 8 * 86_400;
    } },
  ])("$state: named at closing, and still theirs after leaving", async ({ state, after }) => {
    const member = await joined(`leaver ${state.split(" ")[0]}`);
    const id = await newGoal(alice);
    await signed(member, `/v1/goals/${id}/gifts`, gift(UNIT));
    const offset = chain.offsetSeconds;
    await after(id);

    expect(await owed(member)).toEqual([{ what: "GOAL_MONEY", id, name: "Boat", asset: "USDC", amountAtoms: String(UNIT) }]);
    expect(await held(member)).toEqual([]);

    expect((await post(member, `/v1/groups/${groupId}/leave`)).left).toBe(true);
    expect(await held(member)).toEqual([{ id, groupId, title: "Boat", asset: "USDC", atoms: String(UNIT), checked: true }]);
    expect((await get(member, `/v1/goals/${id}`)).givers.length).toBeGreaterThan(0);
    expect(await owed(member)).toHaveLength(1);
    expect(await takeBack(member, id, UNIT)).toBe("CONFIRMED");
    expect(await owed(member)).toEqual([]);
    expect(await held(member)).toEqual([]);
    chain.offsetSeconds = offset;
    books.cannotReceive.clear();
  });

  it("paid: nothing of it is theirs, and it does not stand in the way", async () => {
    const member = await joined("leaver paid");
    const id = await newGoal(alice, { targetAtoms: String(UNIT) });
    await signed(member, `/v1/goals/${id}/gifts`, gift(UNIT));
    books.goals.get(id)!.state = "PAID";
    expect(await owed(member)).toEqual([]);
    await post(member, `/v1/groups/${groupId}/leave`);
    expect(await held(member)).toEqual([]);
  });

  it("takes nothing more once the person it pays has closed their account, and gives back what is in it", async () => {
    const payee = await joined("payee closed");
    const id = await newGoal(alice, { payee: { type: "PERSON", personId: payee.userId } });
    await signed(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    expect((await get(alice, `/v1/goals/${id}`)).payeeClosed).toBe(false);
    await db.pool.query("UPDATE users SET closed_at = now() WHERE id = $1", [payee.userId]);
    expect((await get(alice, `/v1/goals/${id}`)).payeeClosed).toBe(true);
    expect(await refused(alice, `/v1/goals/${id}/gifts`, gift(UNIT))).toBe("PayeeClosed");
    expect(await refused(bob, `/v1/goals/${id}/vault-gifts`, fromVault(UNIT))).toBe("PayeeClosed");
    expect(await takeBack(alice, id, UNIT)).toBe("CONFIRMED");
  });

  it("waits for a full goal that pays them, names one still filling, and ignores the rest", async () => {
    const member = await joined("payee closing");
    const paysThem = { payee: { type: "PERSON", personId: member.userId }, targetAtoms: String(UNIT) };
    const check = async () => {
      const found = await get(member, "/v1/me/closing/check");
      return { open: found.open.filter((i: { what: string }) => i.what === "GOAL_PAYS_YOU"), stopping: found.stopping ?? [] };
    };
    const nothing = { open: [], stopping: [] };
    expect(await check()).toEqual(nothing);

    const id = await newGoal(alice, paysThem);
    expect(await check()).toEqual({ open: [], stopping: [{ id, name: "Boat", full: false }] });
    await signed(alice, `/v1/goals/${id}/gifts`, gift(UNIT));
    const full = books.goals.get(id)!.fullAt;
    expect(books.goals.get(id)!.state).toBe("OPEN");
    expect(await check()).toEqual({ open: [{
      what: "GOAL_PAYS_YOU", id, name: "Boat", asset: "USDC", amountAtoms: String(UNIT), until: new Date((Number(full) + 7 * 86_400) * 1000).toISOString(),
    }], stopping: [] });

    // Its givers may take theirs back now, so it holds nobody here, and is still named.
    const offset = chain.offsetSeconds;
    chain.offsetSeconds += 8 * 86_400;
    expect(await check()).toEqual({ open: [], stopping: [{ id, name: "Boat", full: true }] });
    books.goals.get(id)!.state = "PAID";
    expect(await check()).toEqual(nothing);
    chain.offsetSeconds = offset;

    const cancelled = await newGoal(alice, paysThem);
    await signed(alice, `/v1/goals/${cancelled}/cancel`);
    expect(await check()).toEqual(nothing);
    await newGoal(alice, { targetAtoms: String(UNIT) });
    expect(await check()).toEqual(nothing);
  });

  it("a euro group: no goal is made, and one made before its vault is never paid from it", async () => {
    const before = groupId;
    const input = (over: object = {}) => ({
      title: "Boat", note: "", asset: "USDC", targetAtoms: String(UNIT), deadline: Math.floor(Date.now() / 1000) + chain.offsetSeconds + 3 * 86_400,
      payee: { type: "ADDRESS", address: shop }, ...over,
    });
    const setUp = async () => {
      const base = `/v1/groups/${groupId}/asset-vault`;
      let view = await post(alice, base, { mode: "EURC_ONLY" });
      for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await post(alice, base, { mode: "EURC_ONLY" });
      expect(view.status).toBe("READY");
    };
    const noGoal = async () => {
      for (const over of [{}, { fromVault: true }, { asset: "XLM" }]) expect(await refused(alice, `/v1/groups/${groupId}/goals`, input(over))).toBe("EuroGroup");
    };
    try {
      // Made to hold euros: refused before the vault is there, and after.
      groupId = (await post(alice, "/v1/groups", { name: "euros", holds: "EURC_ONLY" })).id;
      await noGoal();
      await setUp();
      await noGoal();
      // A goal that was there before the group took euros.
      groupId = (await post(alice, "/v1/groups", { name: "euros later" })).id;
      const id = await newGoal(alice);
      await setUp();
      await noGoal();
      expect(await refused(alice, `/v1/goals/${id}/vault-gifts`, fromVault(UNIT))).toBe("NoVault");
    } finally {
      groupId = before;
    }
  });

  it("removed by the maker: the same", async () => {
    const other = await post(alice, "/v1/groups", { name: "no vault" });
    const before = groupId;
    groupId = other.id;
    try {
      const member = await joined("removed");
      const id = await newGoal(alice);
      await signed(member, `/v1/goals/${id}/gifts`, gift(UNIT));
      const removal = await on(alice.cookie, "DELETE" as "POST", `/v1/groups/${groupId}/members/${member.userId}`, {});
      expect(removal.body, JSON.stringify(removal.body)).toMatchObject({ removed: true });
      expect(await held(member)).toHaveLength(1);
      expect(await takeBack(member, id, UNIT)).toBe("CONFIRMED");
    } finally {
      groupId = before;
    }
  });

  it("uncertain: a give with no answer is money on its way, and closing waits", async () => {
    const member = await joined("unsure");
    const id = await newGoal(alice);
    await lose(member, await post(member, `/v1/goals/${id}/gifts`, gift(UNIT)));
    const open = (await get(member, "/v1/me/closing/check")).open.map((i: { what: string }) => i.what);
    expect(open).toContain("MOVING");
    books.hidden = false;
  });

  it("closes nothing while the goal cannot be read", async () => {
    const member = await joined("unread");
    const id = await newGoal(alice);
    await signed(member, `/v1/goals/${id}/gifts`, gift(UNIT));
    const held = books.goals.get(id)!;
    books.goals.delete(id);
    Object.defineProperty(books.goals, "get", { configurable: true, value: (key: string) => { if (key === id) throw new Error("the node is away"); return Map.prototype.get.call(books.goals, key); } });
    const r = await on(member.cookie, "GET", "/v1/me/closing/check");
    expect([r.status, r.body.error?.code]).toEqual([503, "READ_UNAVAILABLE"]);
    delete (books.goals as { get?: unknown }).get;
    books.goals.set(id, held);
  });
});
