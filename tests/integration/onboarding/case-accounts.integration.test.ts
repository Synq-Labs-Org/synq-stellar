/**
 * What an account-less member may see and set up, over the real server and database. LOCAL_UNIT: the chain is a fixture,
 * passkeys and wallets are software keys, grants are the operator's command and mail is read from the outbox.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createArrivalsPort } from "../../../apps/api/src/arrivals/service.ts";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import { operate } from "../../../apps/api/src/payments/operator.ts";
import { PaymentLedger, FACTORY, FACTORY_WASM, FEE_TO, ROUTER, ROUTER_WASM } from "../../../apps/api/test/payments-ledger.ts";
import { ORIGIN, testServer } from "../../../apps/api/test/support.ts";
import { explain } from "../../../apps/web/src/lib/messages.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { createAccountBindings, listCredentials, sep53Hash, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { createArrivalStore } from "../../../packages/funding/src/arrivals/index.ts";
import { ARC } from "../../../plugins/cctp/src/index.ts";
import { sponsorSigner } from "../identity-api/support.ts";
import { browser, emailSignIn, testEmailKeys, type Browser } from "./case-support.ts";

type Server = Awaited<ReturnType<typeof testServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const keys = testEmailKeys();
const ledger = new PaymentLedger();
const client = ledger.client();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const databases: (typeof db)[] = [];
let app: Server;
/** As `app`, with the day's mail used up after one send. */
let capped: Server;
const apps: Server[] = [];

async function server(sends: number, relayed = true): Promise<Server> {
  const { ports } = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, externalWallets: true,
    poll: { attempts: 2, intervalMs: 1 }, limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n },
    email: { keys, limits: { serviceSendsPerUtcDay: sends, startsPerIp5Min: 1000, startsPerIpDay: 1000 } },
    payments: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  const made = await testServer(db.pool, { ports });
  apps.push(made);
  return made;
}

async function start(): Promise<void> {
  db = await temporaryDatabase();
  databases.push(db);
  app = await server(1000);
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "fixture-seed");
}
beforeAll(async () => {
  await start();
  capped = await server(0);
});
afterAll(async () => {
  for (const one of apps) await one.close();
  for (const one of databases) await one.drop();
});

const rows = async (sql: string, values: unknown[] = []) => (await db.pool.query(sql, values)).rows;
const grant = (userId: string) => operate({ pool: db.pool, networkId: client.network.networkId }, ["grant", userId, "5000000", "1"]);
const spent = async () => ({
  sent: ledger.sent.length,
  executions: await rows("SELECT count(*)::int AS n FROM executions"),
  usage: await rows("SELECT * FROM sponsor_usage ORDER BY 1, 2, 3"),
  budget: await rows("SELECT entry, stroops FROM sponsor_budget_entries ORDER BY id"),
});

async function passkeyMember(on: () => Server, name: string) {
  const device = new SoftwareAuthenticator(ORIGIN);
  const by = browser(on);
  const asked = (await by.send("POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: name })).json();
  const made = device.register(asked.publicKey);
  const done = await by.send("POST", "/v1/auth/verify", { challengeId: asked.challengeId, credential: { type: "REGISTRATION", ...made } });
  expect(done.statusCode).toBe(200);
  return { by, userId: done.json().user.id as string, device, passkey: made.credentialId };
}
async function walletMember() {
  const wallet = Keypair.random();
  const by = browser(() => app);
  await by.send("GET", "/v1/auth/options");
  const asked = (await by.send("POST", "/v1/auth/wallet/challenge", { purpose: "SIGN_IN", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE })).json();
  const done = await by.send("POST", "/v1/auth/wallet/verify", { challengeId: asked.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: Buffer.from(wallet.sign(sep53Hash(asked.payload))).toString("base64") });
  expect(done.statusCode).toBe(200);
  return { by, userId: done.json().session.user.id as string };
}
const code = (response: { json(): { error?: { code: string } } }) => response.json().error?.code;

describe("a member who has only an email address", () => {
  it("is shown no address and no balance, and can sign nothing that moves money (O-A03)", async () => {
    const by = browser(() => app);
    const userId = await emailSignIn(by, db.pool, keys, "only.email@example.com");
    const before = await spent();
    const get = async (url: string) => (await by.send("GET", url)).json();

    expect(await get("/v1/account")).toMatchObject({ smartAccount: null });
    expect((await get("/v1/account/passkeys")).passkeys).toEqual([]);
    expect(await get("/v1/me/balances")).toMatchObject({ account: null, wallets: [] });
    expect(await get("/v1/me/receive")).toMatchObject({ status: "UNAVAILABLE", address: null });
    expect(await get("/v1/me/wallets")).toMatchObject({ account: null, linked: [] });
    expect((await get("/v1/me/activation")).grant).toBeNull();

    // Every route that would give signing rights or move money refuses.
    const some = createHash("sha256").update(randomUUID()).digest("base64url");
    for (const [url, body] of [
      ["/v1/account/deployment", {}],
      ["/v1/account/recovery", { signerCredentialId: some, addCredentialId: some }],
      ["/v1/account/rotation", { signerCredentialId: some, addCredentialId: some, removeCredentialId: some }],
      ["/v1/me/activation", {}],
      ["/v1/payment-intents", { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "XLM", amountAtoms: "10000000", feeMode: "XLM", maxFeeAtoms: "10000000" }],
    ] as const) {
      const response = await by.send("POST", url, body);
      expect([url, response.statusCode >= 400, response.statusCode < 500 || code(response) === "CAPABILITY_UNAVAILABLE"]).toEqual([url, true, true]);
    }
    expect(await rows("SELECT smart_account FROM users WHERE id = $1", [userId])).toEqual([{ smart_account: null }]);
    expect(await rows("SELECT 1 FROM credentials WHERE user_id = $1", [userId])).toEqual([]);
    expect(await rows("SELECT 1 FROM wallet_bindings WHERE user_id = $1", [userId])).toEqual([]);
    expect(await rows("SELECT 1 FROM payment_new_accounts WHERE user_id = $1", [userId])).toEqual([]);
    expect(await spent()).toEqual(before);
  });
});

describe("activation", () => {
  it("is never granted by signing in, and is refused without a passkey of the member's own even with a payer (O-A37)", async () => {
    const email = browser(() => app);
    const emailId = await emailSignIn(email, db.pool, keys, "activate@example.com");
    const wallet = await walletMember();
    expect(await rows("SELECT 1 FROM activation_grants")).toEqual([]);

    for (const [by, userId] of [[email, emailId], [wallet.by, wallet.userId]] as const) {
      const before = await spent();
      expect(code(await by.send("POST", "/v1/me/activation", {}))).toBeDefined();
      expect(await rows("SELECT 1 FROM activation_grants WHERE user_id = $1", [userId])).toEqual([]);
      await grant(userId);
      // A payer alone makes no account: there is no key of the member's to own it.
      for (const url of ["/v1/me/activation", "/v1/account/deployment"]) {
        const response = await by.send("POST", url, {});
        expect([url, response.statusCode >= 400]).toEqual([url, true]);
      }
      expect(await rows("SELECT state FROM activation_grants WHERE user_id = $1", [userId])).toEqual([{ state: "GRANTED" }]);
      expect(await rows("SELECT smart_account FROM users WHERE id = $1", [userId])).toEqual([{ smart_account: null }]);
      expect(await spent()).toEqual(before);
    }
  });

  it("goes ahead under a grant while the mail quota is used up (O-A56)", async () => {
    const before = await rows("SELECT bucket, count(*)::int AS n FROM login_usage GROUP BY bucket ORDER BY bucket");
    const member = await passkeyMember(() => capped, "Dana");
    const guest = browser(() => capped);
    await guest.send("GET", "/v1/auth/options");
    const mail = await guest.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "quota@example.com" });
    expect([mail.statusCode, code(mail)]).toEqual([429, "QUOTA_EXCEEDED"]);

    const sent = ledger.sent.length;
    await grant(member.userId);
    const activated = await member.by.send("POST", "/v1/me/activation", {});
    expect(activated.json()).toMatchObject({ status: "ACTIVE", address: expect.stringMatching(/^C/) });
    expect(ledger.sent.length).toBe(sent + 1);
    expect(await rows("SELECT state FROM activation_grants WHERE user_id = $1", [member.userId])).toEqual([{ state: "USED" }]);
    expect(await rows("SELECT bucket, count(*)::int AS n FROM login_usage GROUP BY bucket ORDER BY bucket")).toEqual(before);
  });
});

describe("money from another chain", () => {
  it("is not offered a way in until the member's account is proven theirs (O-A40)", async () => {
    const bindings = createAccountBindings({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT });
    // The account check is the server's own. The route, shipped off, is switched on here so that the check is what answers.
    const arrivals = createArrivalsPort({
      store: createArrivalStore({ pool: db.pool, networkId: client.network.networkId }),
      chain: { now: () => Math.floor(Date.now() / 1000), receiverCodeLedgersLeft: async () => 1_000_000, verifyAccount: async () => {} } as never,
      gate: { assert: () => {} }, passphrase: client.network.passphrase, receivers: { deployer: Keypair.random().publicKey(), deploy: async () => {} },
      ownAccount: async (userId) => {
        const found = await bindings.check(userId);
        return found?.status === "VERIFIED" ? found.address : null;
      },
    });
    const member = await passkeyMember(() => app, "Arun");
    const quote = () => arrivals.quote(member.userId, { kind: "PERSONAL", sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: "1000000", maxFeeAtoms: "0" }, randomUUID());
    const refused = async () => {
      expect(await quote()).toMatchObject({ canBurn: false, id: null, summary: null, reason: "ACCOUNT_NOT_VERIFIED" });
      expect(await rows("SELECT 1 FROM bridge_arrivals WHERE user_id = $1", [member.userId])).toEqual([]);
    };
    // No account.
    await refused();
    // An account is written down, but its rule names somebody else's key.
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [member.userId, ACCOUNT]);
    const theirs = await passkeyMember(() => app, "Someone else");
    ledger.spec = { rules: [ruleFor(0, (await listCredentials(db.pool, theirs.userId))[0]!)] };
    await refused();
    // Proven: the account holds this member's passkey.
    ledger.spec = { rules: [ruleFor(0, (await listCredentials(db.pool, member.userId))[0]!)] };
    expect(await quote()).toMatchObject({ canBurn: true, reason: null });
    expect(await rows("SELECT 1 FROM bridge_arrivals WHERE user_id = $1", [member.userId])).toHaveLength(1);
  });
});

describe("a member with USDC and no XLM when no route works", () => {
  // Its own database: the fixture chain has one account address, and an account has one owner.
  beforeAll(start);

  it("is told why in words, before anything is signed, with nothing sponsored or charged (O-A34)", async () => {
    const payer = await passkeyMember(() => app, "Uma");
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [payer.userId, ACCOUNT]);
    ledger.funded(ACCOUNT, 20_000_000n, 0n);
    ledger.spec = { rules: [ruleFor(0, (await listCredentials(db.pool, payer.userId))[0]!)] };
    const before = await spent();
    const pay = (over: Record<string, unknown>, by = payer.by) => by.send("POST", "/v1/payment-intents", {
      kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "USDC",
      amountAtoms: "10000000", feeMode: "USDC", maxFeeAtoms: "10000000", ...over,
    });
    const answered = async (response: Awaited<ReturnType<Browser["send"]>>, by = payer.by) => {
      let last = response;
      if (last.statusCode === 200) last = await by.send("POST", `/v1/payment-intents/${last.json().id}/quote`, {});
      const error = last.json().error as { code: string };
      return [error.code, explain(error.code)];
    };
    const enough = "There is not enough money for the amount and the fee.";
    // All of it with no room for the fee; a fee in XLM that is not there; a payee no route can pay.
    expect(await answered(await pay({ amountAtoms: "20000000" }))).toEqual(["NOT_ENOUGH_FUNDS", enough]);
    expect(await answered(await pay({ feeMode: "XLM" }))).toEqual(["NOT_ENOUGH_FUNDS", enough]);
    expect(await answered(await pay({ payee: { type: "ADDRESS", address: contractAt("nobody") } })))
      .toEqual(["PAYMENT_NOT_POSSIBLE", "This payment cannot be made as it stands. Check who it goes to, the asset and the amount."]);
    // And with the sponsored route itself switched off there is no other way for them to pay.
    const off = await server(1000, false);
    const same = browser(() => off);
    for (const [name, value] of payer.by.jar) same.jar.set(name, value);
    expect(await answered(await pay({}, same), same))
      .toEqual(["PAYMENT_NOT_POSSIBLE", "This payment cannot be made as it stands. Check who it goes to, the asset and the amount."]);
    expect(await rows("SELECT 1 FROM payment_authorisations")).toEqual([]);
    expect(await spent()).toEqual(before);
  });
});
