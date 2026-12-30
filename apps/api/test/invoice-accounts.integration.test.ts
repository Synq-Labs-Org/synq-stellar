/**
 * The account a business is paid into passes the same account check as a member's other money, through the composed
 * server. LOCAL_UNIT: the chain is a fixture that runs no contract code and the passkeys are the software authenticator.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordStepUp, stepTarget } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { XLM } from "../../../packages/registry/src/index.ts";
import { businessReceivingStepTarget, businessRolesStepTarget } from "../../../packages/schemas/src/index.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import { composeInvoices } from "../src/invoices/index.ts";
import { buildServer } from "../src/server.ts";
import type { MarketReader } from "../src/market.ts";
import { AssetChain, PINS } from "./asset-groups-chain.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const chain = new AssetChain();
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
let db: Awaited<ReturnType<typeof createDatabase>>;
let http: ReturnType<typeof httpClient>;
let close: () => Promise<unknown>;
let owner: Member, clerk: Member;
let shop: string;
let account: string;

const call = (by: Member, method: "GET" | "POST", path: string, body?: unknown) => http(by.cookie, method, path, body, {});
async function ok(by: Member, method: "GET" | "POST", path: string, body?: unknown) {
  const reply = await call(by, method, path, body);
  expect(reply.status, `${method} ${path} ${JSON.stringify(reply.body)}`).toBe(200);
  return reply.body;
}
const code = (reply: { body: { error?: { code: string } } }) => reply.body.error?.code;
/** Runs while the owner's account no longer matches the pinned code. */
async function unverified<T>(run: () => Promise<T>): Promise<T> {
  chain.foreign.add(account);
  try { return await run(); } finally { chain.foreign.delete(account); }
}
async function draft() {
  const made = await ok(owner, "POST", `/v1/businesses/${shop}/invoices`, { title: "Order", assetId: XLM.id, amountAtoms: "10000000" });
  const { digest } = await ok(owner, "POST", `/v1/invoices/${made.id}/signing-payload`);
  return { id: made.id as string, digest: digest as string };
}
function assertion(by: Member, digest: string) {
  const a = by.device.get(by.passkey, Buffer.from(digest, "hex").toString("base64url"));
  return { credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature };
}
const issue = (by: Member, t: { id: string; digest: string }) => call(by, "POST", `/v1/invoices/${t.id}/issue`, { digest: t.digest, assertion: assertion(by, t.digest) });

const sessionHashOf = (by: Member) => createHash("sha256").update(by.cookie.split("=")[1]!.split(";")[0]!).digest("hex");
const confirmStep = (by: Member, action: "BUSINESS_ROLES" | "BUSINESS_RECEIVING", rawTarget: string) =>
  withTransaction(db.pool, (c) => recordStepUp(c, by.userId, sessionHashOf(by), { action, target: stepTarget(action, rawTarget) }, "PASSKEY"));

beforeAll(async () => {
  db = await createDatabase();
  const composed = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, deployment: roomy, group: roomy },
    groups: { agent: Keypair.random().publicKey(), market: { pools: async () => [] } as unknown as MarketReader },
    assetGroups: { enabled: false, pins: PINS, pricedDeployment: false },
  });
  composeInvoices({ pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, composed, env: { INVOICES: "1" } });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: composed.ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  close = () => { app.server.closeAllConnections(); return app.close(); };
  http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  [owner, clerk] = await Promise.all([signUp(http, "Owner"), signUp(http, "Clerk")]) as [Member, Member];
  for (const m of [owner, clerk]) await ok(m, "POST", "/v1/account/deployment");
  account = (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [owner.userId])).rows[0]!.smart_account;
  const groupId: string = (await ok(owner, "POST", "/v1/groups", { name: "Shop staff" })).id;
  await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), owner, { actor: clerk, userId: clerk.userId }, groupId);
  shop = (await ok(owner, "POST", "/v1/businesses", { name: "Corner Shop" })).id;
  await confirmStep(owner, "BUSINESS_ROLES", businessRolesStepTarget(shop, clerk.userId, ["BILLING"]));
  await ok(owner, "POST", `/v1/businesses/${shop}/roles`, { personId: clerk.userId, roles: ["BILLING"] });
});
afterAll(async () => {
  await close?.();
  await db?.drop();
});

describe("the account a business is paid into", () => {
  it("is not chosen while it fails the account check", async () => {
    await confirmStep(owner, "BUSINESS_RECEIVING", businessReceivingStepTarget(shop, "CONTRACT_C", account));
    expect(code(await unverified(() => call(owner, "POST", `/v1/businesses/${shop}/receiving`)))).toBe("ACCOUNT_NOT_VERIFIED");
    const [{ receiving_address }] = (await db.pool.query("SELECT receiving_address FROM businesses WHERE id = $1", [shop])).rows;
    expect(receiving_address).toBeNull();
    await ok(owner, "POST", `/v1/businesses/${shop}/receiving`);
  });

  it("is not signed into an invoice while it fails, whoever signs", async () => {
    const t = await draft();
    for (const signer of [owner, clerk]) expect(code(await unverified(() => issue(signer, t)))).toBe("ACCOUNT_NOT_VERIFIED");
    expect((await ok(owner, "GET", `/v1/invoices/${t.id}`)).status).toBe("DRAFT");
    expect((await issue(clerk, t)).status).toBe(200);
  });

  it("is not asked about to read, record, refund, release a hold or void", async () => {
    const t = await draft();
    expect((await issue(owner, t)).status).toBe(200);
    const { token } = await ok(owner, "POST", `/v1/invoices/${t.id}/links`);
    await unverified(async () => {
      await ok(owner, "GET", `/v1/invoices/${t.id}`);
      await ok(owner, "GET", `/v1/businesses/${shop}/invoices`);
      await ok(owner, "POST", "/v1/checkout", { checkoutToken: token });
      // A repeat of an issue already made answers what was made.
      expect((await issue(owner, t)).status).toBe(200);
      for (const [path, body] of [
        [`/v1/invoices/${t.id}/payments`, { txHash: "ab".repeat(32) }],
        [`/v1/invoices/${t.id}/payments/${randomUUID()}/resolve`, { action: "KEEP" }],
        [`/v1/invoices/${t.id}/release-hold`, {}],
      ] as const) expect(code(await call(owner, "POST", path, body)), path).not.toBe("ACCOUNT_NOT_VERIFIED");
      expect((await ok(owner, "POST", `/v1/invoices/${t.id}/void`)).status).toBe("VOID");
    });
  });
});
