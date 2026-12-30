/**
 * A member who already has a username, contacts, an account, a wallet and an issued invoice, seen again by email.
 * LOCAL_UNIT: the chain is a fixture, the passkeys are software ones and mail is read from the outbox.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { composeInvoices } from "../../../apps/api/src/invoices/index.ts";
import { ORIGIN, testServer } from "../../../apps/api/test/support.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { sponsorSigner } from "../identity-api/support.ts";
import { createWorld, type World } from "../tenancy/world.ts";
import { browser, emailSignIn, mailedCode, testEmailKeys, type Browser } from "./case-support.ts";

type Server = Awaited<ReturnType<typeof testServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

const EMAIL = "legacy.member@example.com";
const keys = testEmailKeys();
let world: World;
let app: Server;
/** Alice with the passkey session she has always had. */
let passkey: Browser;
let linkedAs: string;

/** Everything about the member that a sign-in must neither lose nor change. */
const READS = () => [
  "/v1/me", "/v1/people", "/v1/groups", "/v1/account", "/v1/account/passkeys", "/v1/me/balances", "/v1/me/receive", "/v1/me/wallets",
  "/v1/businesses", `/v1/businesses/${world.business}/invoices`, `/v1/invoices/${world.invoice}`, "/v1/payment-requests", "/v1/receipts",
];
const seen = async (by: Browser) => {
  const all: Record<string, unknown> = {};
  for (const url of READS()) {
    const response = await by.send("GET", url);
    expect([url, response.statusCode]).toEqual([url, 200]);
    // When the account was last read from the chain moves with every look.
    all[url] = JSON.parse(response.body.replace(/"checkedAt":"[^"]*"/g, '"checkedAt":""'));
  }
  return all;
};
const chainState = async () => ({
  sent: world.chain.sent.length,
  account: (await world.pool.query("SELECT smart_account FROM users WHERE id = $1", [world.alice.id])).rows,
  credentials: (await world.pool.query("SELECT credential_id, role, revoked_at FROM credentials WHERE user_id = $1 ORDER BY 1", [world.alice.id])).rows,
  executions: (await world.pool.query("SELECT count(*)::int AS n FROM executions")).rows,
  grants: (await world.pool.query("SELECT count(*)::int AS n FROM activation_grants")).rows,
  sponsor: (await world.pool.query("SELECT * FROM sponsor_usage ORDER BY 1, 2, 3")).rows,
  members: (await world.pool.query("SELECT count(*)::int AS n FROM users")).rows,
});

beforeAll(async () => {
  world = await createWorld();
  const composed = composePorts({
    pool: world.pool, client: world.chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, externalWallets: true,
    walletLogin: true, poll: { attempts: 2, intervalMs: 1 }, email: { keys, limits: { startsPerIp5Min: 1000, startsPerIpDay: 1000, sendsPerAddressHour: 100, sendsPerAddressDay: 100 } },
    payments: {
      deployment: { router: contractAt("tenancy router"), routerWasmHash: "a1".repeat(32), accountFactory: contractAt("tenancy factory"), factoryWasmHash: "a2".repeat(32), feeRecipient: world.chain["paying"]!.feeRecipient },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(Math.floor(Date.now() / 1000)) },
    },
  });
  composeInvoices({ pool: world.pool, client: world.chain.client(), publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
  app = await testServer(world.pool, { ports: composed.ports });
  passkey = browser(() => app);
  passkey.jar.set("sync_session", world.alice.token);
  const named = await passkey.send("POST", "/v1/me/username", { username: "legacy_alice" });
  expect([named.statusCode, named.json().error]).toEqual([200, undefined]);
});
afterAll(async () => {
  await app?.close();
  await world?.close();
});

describe("a passkey member who adds an email", () => {
  it("adds it with a passkey confirmation and the mailed code, to the same member (O-A05)", async () => {
    const before = await chainState();
    const asked = await passkey.send("POST", "/v1/auth/step-up/challenge", { step: { action: "LINK_EMAIL", target: EMAIL } });
    expect([asked.statusCode, asked.json().error]).toEqual([200, undefined]);
    const assertion = world.alice.device.get(world.alice.passkey, String(asked.json().publicKey.challenge));
    const confirmed = await passkey.send("POST", "/v1/auth/step-up/verify", { challengeId: asked.json().challengeId, credential: { type: "ASSERTION", ...assertion } });
    expect(confirmed.statusCode).toBe(200);

    const started = await passkey.send("POST", "/v1/auth/email/start", { purpose: "LINK", email: EMAIL });
    expect([started.statusCode, started.json().error]).toEqual([200, undefined]);
    const { challengeId } = started.json() as { challengeId: string };
    const linked = await passkey.send("POST", "/v1/auth/email/verify", { challengeId, code: await mailedCode(world.pool, keys, challengeId) });
    expect(linked.json()).toMatchObject({ result: "LINKED", methods: { email: { masked: "l…@example.com" } } });
    const rows = (await world.pool.query("SELECT user_id FROM login_methods WHERE kind = 'EMAIL' AND removed_at IS NULL")).rows;
    expect(rows).toEqual([{ user_id: world.alice.id }]);
    expect(await chainState()).toEqual(before);
    linkedAs = world.alice.id;
  });

  it("is the same member on a new browser, with username, contacts, invoices and wallet state (O-A02)", async () => {
    const before = await seen(passkey);
    expect(before["/v1/me"]).toMatchObject({ username: "legacy_alice" });
    expect(JSON.stringify(before["/v1/people"])).toContain("Bob");
    expect(JSON.stringify(before[`/v1/businesses/${world.business}/invoices`])).toContain(world.invoice);
    expect(JSON.stringify(before["/v1/me/wallets"])).toContain(world.heldWallet);
    expect(before["/v1/account"]).toMatchObject({ smartAccount: expect.stringMatching(/^C/) });

    const fresh = browser(() => app, "198.51.100.40");
    expect(await emailSignIn(fresh, world.pool, keys, EMAIL)).toBe(linkedAs);
    expect(fresh.jar.get("sync_session")).not.toBe(world.alice.token);
    expect(await seen(fresh)).toEqual(before);
  });

  it("is left exactly as they were by signing in again and again: nothing deployed, sent or charged (O-A42)", async () => {
    // A login wallet too, added with the passkey, so that both new ways in are repeated.
    const wallet = Keypair.random();
    const asked = await passkey.send("POST", "/v1/auth/step-up/challenge", { step: { action: "LINK_WALLET", target: wallet.publicKey() } });
    const assertion = world.alice.device.get(world.alice.passkey, String(asked.json().publicKey.challenge));
    expect((await passkey.send("POST", "/v1/auth/step-up/verify", { challengeId: asked.json().challengeId, credential: { type: "ASSERTION", ...assertion } })).statusCode).toBe(200);
    const byWallet = async (by: Browser, purpose: "SIGN_IN" | "LINK") => {
      if (purpose === "SIGN_IN") await by.send("GET", "/v1/auth/options");
      const text = (await by.send("POST", "/v1/auth/wallet/challenge", { purpose, address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE })).json();
      const done = await by.send("POST", "/v1/auth/wallet/verify", { challengeId: text.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: Buffer.from(wallet.sign(sep53Hash(text.payload))).toString("base64") });
      expect([done.statusCode, done.json().error]).toEqual([200, undefined]);
      return done.json();
    };
    expect(await byWallet(passkey, "LINK")).toMatchObject({ result: "LINKED" });
    const before = await chainState();
    const reads = await seen(passkey);
    for (let i = 0; i < 4; i++) {
      const again = browser(() => app, `198.51.100.${50 + i}`);
      if (i % 2 === 0) expect(await emailSignIn(again, world.pool, keys, EMAIL)).toBe(world.alice.id);
      else expect((await byWallet(again, "SIGN_IN")).session.user.id).toBe(world.alice.id);
      const deployed = await again.send("POST", "/v1/account/deployment", {});
      expect(deployed.json()).toMatchObject({ smartAccount: (reads["/v1/account"] as { smartAccount: string }).smartAccount });
      const activated = await again.send("POST", "/v1/me/activation", {});
      expect(activated.json()).toMatchObject({ status: "ACTIVE", txHash: null });
      expect(await seen(again)).toEqual(reads);
    }
    expect(await chainState()).toEqual(before);
  });
});

describe("a payee on another network", () => {
  it("is paid nothing, while the issued invoice and the waiting invitations and requests stay as they were (O-A41)", async () => {
    const bob = browser(() => app, "198.51.100.90");
    bob.jar.set("sync_session", world.bob.token);
    // Something waiting for the payee each way: a contact request to them, and an invitation they sent to a group.
    const newcomer = async (name: string, ip: string) => {
      const by = browser(() => app, ip);
      const asked = (await by.send("POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: name })).json();
      const made = new SoftwareAuthenticator(ORIGIN).register(asked.publicKey);
      const done = await by.send("POST", "/v1/auth/verify", { challengeId: asked.challengeId, credential: { type: "REGISTRATION", ...made } });
      expect(done.statusCode).toBe(200);
      return { by, userId: done.json().user.id as string };
    };
    const post = async (by: Browser, url: string, body: unknown) => {
      const response = await by.send("POST", url, body);
      expect([url, response.statusCode, response.json().error]).toEqual([url, 200, undefined]);
      return response.json();
    };
    const asking = await newcomer("Erin", "198.51.100.91");
    await post(asking.by, "/v1/people/requests", { personId: world.alice.id });
    const friend = await newcomer("Farah", "198.51.100.92");
    const { person } = await post(passkey, "/v1/people/requests", { personId: friend.userId });
    expect(person.requestId).toBeDefined();
    await post(friend.by, `/v1/people/requests/${person.requestId as string}/accept`, {});
    const group = (await post(passkey, "/v1/groups", { name: "Later" })).id as string;
    await post(passkey, `/v1/groups/${group}/invitations`, { personId: friend.userId });

    const waiting = async () => ({
      invoice: (await world.pool.query("SELECT state, recipient_address FROM invoices WHERE id = $1", [world.invoice])).rows,
      link: (await world.pool.query("SELECT revoked_at FROM invoice_links WHERE id = $1", [world.invoiceLink])).rows,
      invitations: (await world.pool.query("SELECT * FROM group_invitations ORDER BY id")).rows,
      requests: (await world.pool.query("SELECT * FROM contact_requests ORDER BY id")).rows,
    });
    const before = await waiting();
    expect(before.invoice).toMatchObject([{ state: "ISSUED" }]);
    expect(before.invitations).toContainEqual(expect.objectContaining({ inviter: world.alice.id, invitee: friend.userId, state: "PENDING" }));
    expect(before.requests).toContainEqual(expect.objectContaining({ sender: asking.userId, recipient: world.alice.id, state: "PENDING" }));
    const token = (await passkey.send("POST", `/v1/invoices/${world.invoice}/links`, {})).json().token as string;
    const linked = await waiting();
    const sent = world.chain.sent.length;
    const intents = async () => (await world.pool.query("SELECT count(*)::int AS n FROM payment_intents")).rows[0].n as number;
    const had = await intents();
    const home = (await world.pool.query("SELECT network_id FROM users WHERE id = $1", [world.alice.id])).rows[0].network_id as string;
    await world.pool.query("UPDATE users SET network_id = $2 WHERE id = $1", [world.alice.id, "ef".repeat(32)]);
    try {
      const invoice = await bob.send("POST", "/v1/checkout/pay", { checkoutToken: token, source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "10000000" });
      expect([invoice.statusCode, invoice.json().error?.code]).toEqual([409, "INVOICE_ADDRESS_CHANGED"]);
      const direct = await bob.send("POST", "/v1/payment-intents", {
        kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: world.alice.id }, asset: "USDC", amountAtoms: "10000000",
        feeMode: "USDC", maxFeeAtoms: "10000000",
      });
      expect([direct.statusCode, direct.json().error?.code]).toEqual([409, "RECIPIENT_NOT_ACTIVATED"]);
      expect([await intents(), world.chain.sent.length]).toEqual([had, sent]);
      expect(await waiting()).toEqual(linked);
    } finally {
      await world.pool.query("UPDATE users SET network_id = $2 WHERE id = $1", [world.alice.id, home]);
    }
    // The same link pays once the payee's account is this network's again: the refusal was about the receiver.
    const paid = await bob.send("POST", "/v1/checkout/pay", { checkoutToken: token, source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "10000000" });
    expect([paid.statusCode, paid.json().error]).toEqual([200, undefined]);
    expect(world.chain.sent.length).toBe(sent);
  });
});
