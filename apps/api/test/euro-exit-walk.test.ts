/**
 * The whole way out of a euro group, and on: a member leaves with their euros and sends them from their own passkey
 * account, on a server with none of its optional parts (no agent, market reader, payments, swaps, private payments,
 * email or exit check). LOCAL_UNIT chain fixture and EMULATOR passkeys: no testnet transaction is made or claimed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGroupArrivals } from "../src/arrivals/group.ts";
import { composePorts } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import { buildServer } from "../src/server.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { Address, Keypair, xdr } from "../../../packages/identity/test/sdk.ts";
import { REVIEWED_COINS } from "../../../packages/schemas/src/coins.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Http, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { AssetChain, PINS } from "./asset-groups-chain.ts";
import { EURO_WALK } from "./exit-walk-lists.ts";
import { routes } from "../../../packages/schemas/src/index.ts";

const EURC = REVIEWED_COINS.EURC.contract!;
const UNIT = 10_000_000n;
const poll = { attempts: 2, intervalMs: 1 };
const chain = new AssetChain();
let db: Awaited<ReturnType<typeof createDatabase>>;
const apps: Awaited<ReturnType<typeof buildServer>>[] = [];

/** `bare`: nothing a member's way out could be said to lean on. */
async function serve(bare: boolean) {
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const { ports } = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, exitSponsor: keypairEnvelopeSigner(Keypair.random()),
    allowEmulator: true, poll,
    ...(bare ? {} : { groups: { agent: Keypair.random().publicKey(), market: { pools: async () => [] } as unknown as MarketReader } }),
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: false, oracle: null },
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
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
const sign = (who: Member, prepared: { signingPayload: string }) => who.device.get(who.passkey, prepared.signingPayload);
const refusal = async (reply: ReturnType<Http>) => {
  const r = await reply;
  expect(r.status, JSON.stringify(r.body)).not.toBe(200);
  return [r.body.error.code, r.body.error.field ?? null];
};

describe("leaving a euro group and sending the euros away", () => {
  it("needs none of the server's optional parts", async () => {
    let http = await serve(false);
    const member = await signUp(http, "europa");
    const other = await signUp(http, "friend");
    const stranger = await signUp(http, "stranger");
    const post = (by: Member, path: string, body: unknown = {}, headers?: Record<string, string>) => ok(http(by.cookie, "POST", path, body, headers));
    const get = (by: Member, path: string) => ok(http(by.cookie, "GET", path));
    const signed = async (by: Member, path: string, body: unknown = {}) => {
      const prepared = await post(by, path, body);
      await post(by, `/v1/operations/${prepared.operationId}/signature`, sign(by, prepared));
      return prepared;
    };
    for (const m of [member, other, stranger]) await post(m, "/v1/account/deployment");
    const accountOf = async (m: Member) => (await get(m, "/v1/account")).smartAccount as string;
    const [account, friend] = [await accountOf(member), await accountOf(other)];
    for (const holder of [account, friend]) chain.move(EURC, holder, 100n * UNIT);

    const groupId = (await post(member, "/v1/groups", { name: "euro walk" })).id as string;
    await joinGroupAsContact((by: Member, url: string, body?: unknown) => post(by, url, body), member, { actor: other, userId: other.userId }, groupId);
    const base = `/v1/groups/${groupId}/asset-vault`;
    let view = await post(member, base, { mode: "EURC_ONLY" });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await post(member, base, { mode: "EURC_ONLY" });
    expect(view.status).toBe("READY");
    // It holds euros, so USDC from another chain cannot be aimed at it, whatever an app asks.
    const fromAnother = createGroupArrivals({ pool: db.pool, ownAccount: async () => account } as never);
    await expect(fromAnother(member.userId, groupId, { sourceDomain: 26, sourceToken: "0x", amountAtoms: "10000000", minSharesAtoms: "10000" }, "euro-from-arc"))
      .rejects.toMatchObject({ code: "REQUEST_INVALID", detail: { field: "mode" } });
    // Somebody invited to it is told it holds euros before joining, though nothing was chosen when it was made.
    const invited = await signUp(http, "invited");
    const { person } = await post(member, "/v1/people/requests", { personId: invited.userId });
    await post(invited, `/v1/people/requests/${person.requestId}/accept`);
    await post(member, `/v1/groups/${groupId}/invitations`, { personId: invited.userId });
    expect((await get(invited, "/v1/people")).invitations).toMatchObject([{ groupId, holds: "EURC_ONLY" }]);
    const limit = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
    const { consent } = await signed(member, `${base}/terms`, {
      memberIds: [member.userId, other.userId], limits: { EURC: limit }, pools: [], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30,
    });
    for (const m of [member, other]) await signed(m, `${base}/terms/${consent.rulesHash}/approval`);
    await post(member, `${base}/terms/${consent.rulesHash}/activation`);
    for (const m of [member, other]) {
      await signed(m, `${base}/deposits`, { kind: "ONE", asset: "EURC", amountAtoms: String(40n * UNIT), minSharesAtoms: String(40n * UNIT), allowPriced: false });
    }
    expect(chain.balanceOf(EURC, account)).toBe(60n * UNIT);
    // A freeze by the issuer is said with the balances.
    expect((await get(member, `${base}/balances`)).frozen).toBe(false);
    chain.frozen.add(view.contracts.find((c: { role: string }) => c.role === "vault").address);
    expect((await get(member, `${base}/balances`)).frozen).toBe(true);
    chain.frozen.clear();

    // From here on: the bare server, and every call of the send is on the way-out list.
    const bare = await serve(true);
    const walked = new Set<string>();
    http = (cookie, method, path, body, headers) => {
      const found = Object.keys(EURO_WALK).find((name) => {
        const route = routes[name as keyof typeof routes];
        return route.method === method && new RegExp(`^${route.path.replace(":id", "[^/]+")}$`).test(path);
      });
      if (found) walked.add(found);
      return bare(cookie, method, path, body, headers);
    };
    await signed(member, `${base}/exits`, { sharesAtoms: String(40n * UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
    expect(chain.balanceOf(EURC, account)).toBe(100n * UNIT);

    const to = (payee: object, atoms: bigint) => ({ payee, asset: "EURC", amountAtoms: String(atoms) });
    const sends = async (body: object) => {
      const made = await post(member, "/v1/account-sends", body);
      expect(made).toMatchObject({ state: "PREPARED", source: account, transaction: null, approval: { invocation: { contract: EURC, function: "transfer", subInvocations: [] } } });
      return post(member, `/v1/account-sends/${made.id}/signature`, sign(member, made.approval));
    };

    // To a contact.
    const toFriend = await sends(to({ type: "PERSON", personId: other.userId }, 10n * UNIT));
    expect(toFriend).toMatchObject({ state: "CONFIRMED", destination: friend, personId: other.userId, approval: null });
    expect(chain.balanceOf(EURC, friend)).toBe(70n * UNIT);

    // To a Stellar address, such as the member's linked wallet.
    const [wallet, noLine, nobody] = [Keypair.random().publicKey(), Keypair.random().publicKey(), Keypair.random().publicKey()];
    chain.addClassic(wallet, { limit: 1000n * UNIT });
    chain.addClassic(noLine);
    const toWallet = await sends(to({ type: "ADDRESS", address: wallet }, 20n * UNIT));
    expect(toWallet).toMatchObject({ state: "CONFIRMED", destination: wallet, personId: null });
    expect([chain.balanceOf(EURC, account), chain.balanceOf(EURC, wallet)]).toEqual([70n * UNIT, 20n * UNIT]);

    // Asked again, nothing is sent again.
    const count = chain.sent.length;
    expect(await post(member, `/v1/account-sends/${toWallet.id}/signature`, sign(member, { signingPayload: "AAAA" }))).toMatchObject({ state: "CONFIRMED" });
    expect(await get(member, `/v1/account-sends/${toWallet.id}`)).toMatchObject({ state: "CONFIRMED", transaction: { finality: "CONFIRMED" } });
    expect(chain.sent.length).toBe(count);

    // One key, one request.
    const key = { "idempotency-key": "euro-walk-key-1" };
    const first = await post(member, "/v1/account-sends", to({ type: "ADDRESS", address: wallet }, UNIT), key);
    expect((await post(member, "/v1/account-sends", to({ type: "ADDRESS", address: wallet }, UNIT), key)).id).toBe(first.id);
    expect(await refusal(http(member.cookie, "POST", "/v1/account-sends", to({ type: "ADDRESS", address: wallet }, 2n * UNIT), key))).toEqual(["IDEMPOTENCY_CONFLICT", null]);

    const refused = (payee: object, atoms = UNIT) => refusal(http(member.cookie, "POST", "/v1/account-sends", to(payee, atoms)));
    expect(await refused({ type: "ADDRESS", address: nobody })).toEqual(["DESTINATION_MISSING", "EURC"]);
    expect(await refused({ type: "ADDRESS", address: noLine })).toEqual(["RECIPIENT_CANNOT_RECEIVE", "TRUSTLINE"]);
    expect(await refused({ type: "ADDRESS", address: fixtureContract("some-contract") })).toEqual(["RECIPIENT_CANNOT_RECEIVE", null]);
    expect(await refused({ type: "ADDRESS", address: account })).toEqual(["RECIPIENT_CANNOT_RECEIVE", "SAME_ADDRESS"]);
    expect(await refused({ type: "PERSON", personId: stranger.userId })).toEqual(["RESOURCE_NOT_FOUND", null]);
    expect(await refused({ type: "ADDRESS", address: wallet }, 71n * UNIT)).toEqual(["NOT_ENOUGH_FUNDS", "EURC"]);
    for (const asset of ["USDC", "XLM"]) {
      expect((await refusal(http(member.cookie, "POST", "/v1/account-sends", { ...to({ type: "ADDRESS", address: wallet }, UNIT), asset })))[0]).toBe("REQUEST_INVALID");
    }
    // Somebody else's does not exist for them.
    expect((await refusal(http(other.cookie, "GET", `/v1/account-sends/${first.id}`)))[0]).toBe("RESOURCE_NOT_FOUND");

    // The answer lost on the way: it is looked up by its hash and not sent twice.
    const lost = await post(member, "/v1/account-sends", to({ type: "ADDRESS", address: wallet }, 3n * UNIT));
    chain.send = "LOSE_RESPONSE";
    const sentBefore = chain.sent.length;
    await http(member.cookie, "POST", `/v1/account-sends/${lost.id}/signature`, sign(member, lost.approval));
    chain.send = "ACCEPT";
    expect(await get(member, `/v1/account-sends/${lost.id}`)).toMatchObject({ state: "CONFIRMED" });
    expect([chain.sent.length - sentBefore, chain.balanceOf(EURC, account)]).toEqual([1, 67n * UNIT]);

    expect([...walked].sort()).toEqual(Object.keys(EURO_WALK).sort());

    // The member's EURC balance entry is archived: nothing is sent, the reason is said, and the step can be woken.
    const sentAsleep = chain.sent.length;
    chain.asleep = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(EURC).toScAddress(), durability: xdr.ContractDataDurability.persistent,
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(account).toScVal()]),
    }));
    const asleep = await post(member, "/v1/account-sends", to({ type: "ADDRESS", address: wallet }, UNIT));
    expect((await refusal(http(member.cookie, "POST", `/v1/account-sends/${asleep.id}/signature`, sign(member, asleep.approval))))[0]).toBe("RESTORE_NEEDED");
    chain.asleep = null;
    expect([chain.sent.length, chain.balanceOf(EURC, account)]).toEqual([sentAsleep, 67n * UNIT]);
    const { rows: kept } = await db.pool.query("SELECT effect -> 'keys' AS keys FROM executions WHERE action_key = $1", [`sponsor:${member.userId}:${asleep.id}`]);
    expect(kept[0]!.keys).toHaveLength(1);
    // The wake sheet asks about this send by its id, and finds it.
    expect((await http(member.cookie, "GET", `/v1/wake/${asleep.id}`)).status).toBe(200);
    // Once awake it is prepared again and goes.
    expect((await sends(to({ type: "ADDRESS", address: wallet }, UNIT))).state).toBe("CONFIRMED");

    // Each is in the member's history once, in EURC.
    const { rows } = await db.pool.query("SELECT asset_id, atoms::text FROM transfer_receipts WHERE payer = $1", [member.userId]);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.asset_id.includes("EURC"))).toBe(true);
  }, 180_000);
});
