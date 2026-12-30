/**
 * LOCAL_UNIT. Which of a member's two passkeys a group action asks for, through the real server, services and database.
 * The chain is a fixture that runs no contract code and the passkeys are software ones, so nothing here is evidence of
 * anything on a network.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { addPasskey, httpClient, ORIGIN, signInRequest, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import type { MandatePort, OperationRequest } from "../src/ports.ts";
import { buildServer } from "../src/server.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const POOL = fixtureContract("asset-pool");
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
const groupContract = fixtureContract("mandate");
let pauseRequest: OperationRequest;
// TEST ONLY: stands in for the mandate service of an earlier group, which needs one deployed.
const mandate = { pauseRequest: async () => pauseRequest } as unknown as MandatePort;

let db: Awaited<ReturnType<typeof createDatabase>>;
let close: () => Promise<unknown>;
let on: ReturnType<typeof httpClient>;
/** Alice on the computer, signed in with her first passkey; `phone` the same member signed in only with her backup. */
let alice: Member, bob: Member, phone: Member;
let account: string;

beforeAll(async () => {
  db = await createDatabase();
  const { ports } = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 }, limits: LIMITS,
    groups: { agent: Keypair.random().publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle, reviewedPools: reviewedAs(POOL) },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: { ...ports, mandate },
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  close = () => { app.server.closeAllConnections(); return app.close(); };
  on = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  [alice, bob] = await Promise.all([signUp(on, "Alice"), signUp(on, "Bob")]) as [Member, Member];
  for (const m of [alice, bob]) await ok(m, "/v1/account/deployment");

  const device = new SoftwareAuthenticator(ORIGIN);
  const passkey = await addPasskey(on, alice, "RECOVERY", device);
  const add = await ok(alice, "/v1/account/recovery", { signerCredentialId: alice.passkey, addCredentialId: passkey });
  await ok(alice, `/v1/account/operations/${add.operationId}/signature`, signature(alice, add));
  const login = await on(null, "POST", "/v1/auth/verify", await signInRequest(on, device, passkey));
  expect(login.status).toBe(200);
  phone = { ...alice, device, passkey, cookie: login.cookie! };
  account = (await on(alice.cookie, "GET", "/v1/account")).body.smartAccount;
});
afterAll(async () => {
  await close?.();
  await db?.drop();
});

async function ok(by: Member, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const reply = await on(by.cookie, "POST", path, body, headers);
  expect(reply.status, `${path} ${JSON.stringify(reply.body)}`).toBe(200);
  return reply.body;
}
const refusal = (reply: { status: number; body: { error?: { code: string; field?: string } } }) => [reply.status, reply.body.error?.code, reply.body.error?.field];
const signature = (by: Member, op: { signingPayload: string }) => by.device.get(by.passkey, op.signingPayload);
const submit = (by: Member, op: { operationId: string }, answer: unknown) => on(by.cookie, "POST", `/v1/operations/${op.operationId}/signature`, answer);
/** The header a browser sends when the member asks for another passkey. */
const choosing = (credentialId: string, replaces?: string) => ({ "x-sync-passkey": credentialId, ...(replaces ? { "x-sync-replaces": replaces } : {}) });
const asksFor = (op: { credentialId: string; allowCredentials: { id: string }[]; authorization: { contextRuleIds: number[] } }) =>
  [op.credentialId, op.allowCredentials.map((c) => c.id), [...new Set(op.authorization.contextRuleIds)]];
const confirmed = async (by: Member, op: { operationId: string; signingPayload: string }) => {
  const done = await submit(by, op, signature(by, op));
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body.transaction.finality).toBe("CONFIRMED");
};
const prepared = async () => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM operations WHERE group_id IS NOT NULL")).rows[0]!.n;

const LIMIT = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const deposit = { kind: "ONE", asset: "USDC", amountAtoms: String(5n * UNIT), minSharesAtoms: String(5n * UNIT), allowPriced: false };
let base: string;

describe("an asset group, with the member signed in only with the backup passkey", () => {
  it("approves the rules, deposits and leaves, each on the backup passkey's own rule", async () => {
    const groupId: string = (await ok(phone, "/v1/groups", { name: "both" })).id;
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, url, body), phone, { actor: bob, userId: bob.userId }, groupId);
    base = `/v1/groups/${groupId}/asset-vault`;
    let view = await ok(phone, base, { mode: "USDC_ONLY" });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(phone, base, { mode: "USDC_ONLY" });

    const backup = [phone.passkey, [phone.passkey], [1]];
    const terms = await ok(phone, `${base}/terms`, { memberIds: [alice.userId, bob.userId], limits: { USDC: LIMIT }, pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30 });
    expect(asksFor(terms)).toEqual(backup);
    await confirmed(phone, terms);
    for (const by of [phone, bob]) {
      const approval = await ok(by, `${base}/terms/${terms.consent.rulesHash}/approval`);
      if (by === phone) expect(asksFor(approval)).toEqual(backup);
      await confirmed(by, approval);
    }
    await ok(phone, `${base}/terms/${terms.consent.rulesHash}/activation`);
    const put = await ok(phone, `${base}/deposits`, deposit);
    expect(asksFor(put)).toEqual(backup);
    await confirmed(phone, put);
    const out = await ok(phone, `${base}/exits`, { sharesAtoms: String(UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    expect(asksFor(out)).toEqual(backup);
    await confirmed(phone, out);
  });

  it("asks the computer for its own passkey, or for the backup when that is chosen", async () => {
    expect(asksFor(await ok(alice, `${base}/deposits`, deposit))).toEqual([alice.passkey, [alice.passkey], [0]]);
    const chosen = await ok(alice, `${base}/deposits`, deposit, choosing(phone.passkey));
    expect(asksFor(chosen)).toEqual([phone.passkey, [phone.passkey], [1]]);
    // The computer's session holds the browser; the phone's passkey still has to answer.
    expect((await submit(alice, chosen, signature(alice, chosen))).status).toBeGreaterThanOrEqual(400);
    const again = await ok(alice, `${base}/deposits`, deposit, choosing(phone.passkey));
    expect((await submit(alice, again, signature(phone, again))).body.transaction.finality).toBe("CONFIRMED");
  });

  it("sends one of two requests when another passkey was chosen: the earlier one can no longer be answered", async () => {
    const first = await ok(alice, `${base}/deposits`, deposit);
    const second = await ok(alice, `${base}/deposits`, deposit, choosing(phone.passkey, first.operationId));
    const sent = chain.sent.length;
    const [late, chosen] = await Promise.all([submit(alice, first, signature(alice, first)), submit(alice, second, signature(phone, second))]);
    expect([late.status >= 400, chosen.status]).toEqual([true, 200]);
    expect((await submit(alice, first, signature(alice, first))).status).toBeGreaterThanOrEqual(400);
    expect(chain.sent.length).toBe(sent + 1);
  });

  it("lets nobody set aside another member's request", async () => {
    const mine = await ok(alice, `${base}/deposits`, deposit);
    await ok(bob, `${base}/deposits`, deposit, choosing(bob.passkey, mine.operationId));
    await confirmed(alice, mine);
  });

  it("refuses a passkey that cannot sign in one way, whatever is wrong with it, and prepares nothing", async () => {
    const pending = await addPasskeyPending();
    const before = await prepared();
    const replies = [];
    for (const named of [randomBytes(20).toString("base64url"), bob.passkey, pending]) {
      replies.push(refusal(await on(alice.cookie, "POST", `${base}/deposits`, deposit, choosing(named))));
    }
    expect(new Set(replies.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(replies[0]).toEqual([400, "SIGNATURE_INVALID", undefined]);
    expect(await prepared()).toBe(before);
  });
});

/** A third passkey cannot exist: an added but not yet approved one stands in as Bob's own second. */
async function addPasskeyPending(): Promise<string> {
  const device = new SoftwareAuthenticator(ORIGIN);
  return addPasskey(on, bob, "RECOVERY", device);
}

describe("an earlier group's action", () => {
  it("asks for the session's passkey, or the chosen one, and checks it again as the signature arrives", async () => {
    const groupId: string = (await ok(alice, "/v1/groups", { name: "earlier" })).id;
    await db.pool.query("UPDATE groups SET mandate = $2 WHERE id = $1", [groupId, groupContract]);
    pauseRequest = {
      kind: "PAUSE", groupId, summary: "FIXTURE pause",
      invocation: { contract: groupContract, function: "pause", args: [{ name: "member", type: "address", value: account }], subInvocations: [] },
    };
    const pause = (by: Member, headers?: Record<string, string>) => ok(by, `/v1/groups/${groupId}/pause`, {}, headers);
    expect(asksFor(await pause(alice))).toEqual([alice.passkey, [alice.passkey], [0]]);
    expect(asksFor(await pause(phone, choosing(alice.passkey)))).toEqual([alice.passkey, [alice.passkey], [0]]);
    const first = await pause(phone);
    expect(asksFor(first)).toEqual([phone.passkey, [phone.passkey], [1]]);
    expect((await submit(phone, first, signature(alice, first))).status).toBeGreaterThanOrEqual(400);
    await confirmed(phone, await pause(phone));
  });
});

// Last: the server ends the member's sessions when it sees a passkey gone.
describe("a passkey that leaves the account after a request was prepared", () => {
  it("has its answer refused, and nothing is sent", async () => {
    const put = await ok(phone, `${base}/deposits`, deposit);
    const answer = signature(phone, put);
    const sent = chain.sent.length;
    // Removed on the ledger, by means this server did not see: its own list still has the passkey.
    const onChain = chain.contracts.get(account)!;
    onChain.rules = onChain.rules.filter((r) => r.id !== 1);
    expect((await submit(alice, put, answer)).status).toBeGreaterThanOrEqual(400);
    expect(chain.sent.length).toBe(sent);
    expect((await submit(phone, put, answer)).status).toBeGreaterThanOrEqual(400);
    expect(chain.sent.length).toBe(sent);
  });
});
