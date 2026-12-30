/**
 * The payment routes get the protections the group routes have: a passkey whose rule has left the chain gets nothing
 * approved, activated, linked or paid and the member's sessions end, and a contribution to a group is prepared only
 * while its contracts name each other. LOCAL_UNIT fixture chain.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { call, createSession } from "../../../apps/api/test/support.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { createWorld, type Person, type World } from "./world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
let draft: string;
let account: string;
beforeAll(async () => {
  w = await createWorld();
  await w.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id NOT IN ($2, $3)", [w.groupId, w.alice.id, w.bob.id]);
  draft = (await w.ok(w.alice, "POST", `/v1/groups/${w.groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 86400 })).mandate.id;
  await w.sign(w.alice, await w.ok(w.alice, "POST", `/v1/mandates/${draft}/proposal`));
  for (const member of [w.alice, w.bob]) await w.sign(member, await w.ok(member, "POST", `/v1/mandates/${draft}/approval`));
  // Alice's second passkey gets its rule.
  await w.ok(w.alice, "POST", `/v1/account/operations/${w.accountOperation.operationId}/signature`,
    w.alice.device.get(w.alice.passkey, w.accountOperation.signingPayload));
  account = (await w.ok(w.alice, "GET", "/v1/account")).smartAccount;
});
afterAll(async () => { await w.close(); });
afterEach(() => { w.chain.broken.clear(); w.chain.onSimulate = null; });

const post = (who: Person, url: string, body: unknown = {}, key?: string) => call(w.app, who, "POST", url, body, key ? { "idempotency-key": key } : {});
const bytes = "AAAA";
const hex = "a".repeat(64);
const passkey = () => ({ credentialId: w.alice.passkey, clientDataJSON: bytes, authenticatorData: bytes, signature: bytes });

/** Every way a signed-in member approves, activates, links a wallet or pays. */
const routes = (): [string, string, unknown][] => [
  ["approve a payment", `/v1/payment-intents/${hex}/authorizations`, { signatures: [{ address: account, passkey: passkey() }] }],
  ["pay a request", `/v1/payment-requests/${w.paymentRequest}/pay`, { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "10000000" }],
  ["activate an account", "/v1/me/activation", {}],
  ["ask to link a wallet", "/v1/wallets/connect/challenge", { address: Keypair.random().publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }],
  ["link a wallet", "/v1/wallets/connect/verify", { challengeId: w.requests.accept, networkPassphrase: TESTNET_PASSPHRASE, signature: "AA==" }],
  ["put terms into force", `/v1/mandates/${draft}/activation`, {}],
  ["send a signed group operation", `/v1/operations/${w.operation.operationId}/signature`, w.alice.device.get(w.alice.passkey, w.operation.signingPayload)],
  ["approve a recurring buy", `/v1/recurring-buys/${w.recurringBuy}/approval`, { termsHash: hex, ...passkey() }],
  ["say where a business is paid", `/v1/businesses/${w.business}/receiving`, {}],
  ["sign an invoice", `/v1/invoices/${w.invoice}/issue`, { digest: hex, assertion: passkey() }],
  ["pay an invoice", "/v1/checkout/pay", { checkoutToken: "A".repeat(43), source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "10000000" }],
  ["burn on another chain", `/v1/bridge-arrivals/${w.arrival}/burn`, {}],
];

/** Alice signed in again with both passkeys on record, and then the second one's rule taken away outside the app. */
async function removedOutside(): Promise<{ alice: Person; restore: () => void }> {
  await w.pool.query("UPDATE credentials SET revoked_at = NULL, removed_at = NULL WHERE user_id = $1", [w.alice.id]);
  const found = w.chain.contracts.get(account)!;
  const rules = [...found.rules];
  expect(rules).toHaveLength(2);
  const alice = { ...w.alice, token: (await createSession(w.pool, w.alice.id)).token };
  found.rules = rules.filter((r) => r.id === 0);
  return { alice, restore: () => { found.rules = rules; } };
}

describe("a passkey whose rule has left the chain", () => {
  const names = ["approve a payment", "pay a request", "activate an account", "ask to link a wallet", "link a wallet", "put terms into force", "send a signed group operation", "approve a recurring buy",
    "say where a business is paid", "sign an invoice", "pay an invoice", "burn on another chain"];
  it.each(names)("cannot %s, and the sessions end", async (name) => {
    const [, url, body] = routes().find((r) => r[0] === name)!;
    const { alice, restore } = await removedOutside();
    try {
      const sent = w.chain.sent.length;
      const reply = await post(alice, url, body);
      expect([reply.statusCode, reply.json().error?.code], reply.body).toEqual([401, "SESSION_EXPIRED"]);
      expect(w.chain.sent).toHaveLength(sent);
      expect((await call(w.app, alice, "GET", "/v1/auth/session")).statusCode).toBe(401);
    } finally {
      restore();
    }
  });

  it("is not taken as gone when the chain cannot be read", async () => {
    const { alice, restore } = await removedOutside();
    w.chain.onSimulate = () => Promise.reject(new Error("FIXTURE chain unreachable"));
    try {
      for (const [name, url, body] of routes()) {
        const reply = await post(alice, url, body);
        expect([name, reply.statusCode, reply.json().error?.code]).toEqual([name, 503, "READ_UNAVAILABLE"]);
      }
      expect((await call(w.app, alice, "GET", "/v1/auth/session")).statusCode).toBe(200);
    } finally {
      restore();
    }
  });

  it("does not stand in the way out", async () => {
    const { alice, restore } = await removedOutside();
    try {
      expect((await post(alice, `/v1/groups/${w.groupId}/pause`)).statusCode).toBe(200);
      // Voiding, reading and following money already sent ask nothing either.
      expect((await call(w.app, alice, "GET", `/v1/invoices/${w.invoice}`)).statusCode).toBe(200);
      expect((await call(w.app, alice, "GET", `/v1/bridge-arrivals/${w.arrival}`)).statusCode).toBe(200);
      expect((await post(alice, `/v1/invoices/${w.invoice}/void`)).statusCode).toBe(200);
      expect((await call(w.app, alice, "GET", "/v1/auth/session")).statusCode).toBe(200);
    } finally {
      restore();
    }
  });
});

describe("a contribution to a group", () => {
  const contribute = () => post(w.alice, "/v1/payment-intents",
    { kind: "GROUP_DEPOSIT", source: { type: "ACCOUNT" }, groupId: w.groupId, asset: "USDC", amountAtoms: "1000000", feeMode: "USDC", maxFeeAtoms: "10000000" });

  it.each(["authority.Mandate", "authority.Vault", "mandate.vault", "mandate.asset"])("is not prepared while %s names something else", async (link) => {
    await w.pool.query("UPDATE credentials SET revoked_at = NULL, removed_at = NULL WHERE user_id = $1", [w.alice.id]);
    w.alice.token = (await createSession(w.pool, w.alice.id)).token;
    w.chain.broken.set(link, fixtureContract("another contract"));
    const reply = await contribute();
    expect(reply.json().error, reply.body).toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("is prepared once everything names everything", async () => {
    const reply = await contribute();
    expect([reply.statusCode, reply.json().state], reply.body).toEqual([200, "DRAFT"]);
  });
});
