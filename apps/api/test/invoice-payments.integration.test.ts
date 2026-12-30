/**
 * LOCAL_UNIT. Invoices paid through the real server, payment engine, services and database. The chain is a fixture and
 * the passkeys are software ones, so nothing here is evidence of anything on a network.
 */
import { createHash, randomUUID } from "node:crypto";
import { Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, recordStepUp, stepTarget, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import type { GuestPort, LedgerPort, LedgerTransaction, VerifiedTransfer } from "../../../packages/invoices/src/index.ts";
import { INVOICE_ROUTES, verifyIssue, type InvoiceRouteName } from "../../../packages/invoices/src/wire.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { XLM } from "../../../packages/registry/src/index.ts";
import { routes, type RouteDef } from "../../../packages/schemas/src/index.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import type { Composed } from "../src/compose.ts";
import { composeInvoices } from "../src/invoices/index.ts";
import { composePayments, type PaymentServices } from "../src/payments/compose.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { businessReceivingStepTarget, businessRolesStepTarget } from "../../../packages/schemas/src/index.ts";
import { call, createSession, ORIGIN, sha256, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM } from "./payments-ledger.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const SITE = { rpId: "localhost", origin: ORIGIN };
const TITLE = "Secret order for Jane Roe";
const NAME = "Corner Shop of Jane";
const AMOUNT = "10000000";
const many = { capacity: 1e6, refillPerSecond: 1e6 };

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new PaymentLedger();
const client = ledger.client();
const networkId = client.network.networkId;
const relayer = Keypair.random();
let services: PaymentServices;
let app: FastifyInstance;

// What the ledger shows of payments made outside Sync, and the guests' transactions.
const seen = new Map<string, LedgerTransaction>();
const sends: string[] = [];
const txHash = () => createHash("sha256").update(randomUUID()).digest("hex");
const signedOf = (hash: string) => Buffer.from(`signed:${hash}`).toString("base64");
const reading: LedgerPort = { lookup: async (hash) => seen.get(hash) ?? { state: "NOT_FOUND", closed: false } };
const guests: GuestPort = {
  build: async () => { const hash = txHash(); return { xdr: `unsigned:${hash}`, txHash: hash }; },
  isPrepared: (_network, signed, hash) => signed === signedOf(hash),
  send: async (signed) => { sends.push(signed); },
};

interface Member extends Actor { device: SoftwareAuthenticator; credential: Credential }
/** `owner` receives at her own account. `alice` can pay. `dora` has an account and no rules. `carol` has nothing. */
let owner: Member;
let alice: Member;
let dora: Member;
let carol: Member;
let stranger: Member;
const RECIPIENT = contractAt("bob");

async function register(name: string, account: string | null): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  if (account) await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  const credential = (await listCredentials(db.pool, id))[0]!;
  return { id, token: (await createSession(db.pool, id)).token, device, credential };
}
const contacts = (a: Member, b: Member) => db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [a.id, b.id]);

beforeAll(async () => {
  process.env.SIGNED_BYTES_KEYS ??= `test:${"11".repeat(32)}`;
  db = await temporaryDatabase();
  services = composePayments({
    pool: db.pool, client, relyingParty, pins: null, poll: { attempts: 2, intervalMs: 1 },
    options: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(relayer), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  const composed: Composed = {
    ports: {
      payments: services.payments.port, requests: services.requests.port,
      wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: true }),
    },
    payments: services,
  };
  composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" }, chain: { ledger: reading, guests } });
  app = await testServer(db.pool, {
    ports: composed.ports, rateLimits: { ip: many, anonymous: many, session: many, account: many, sessionReads: many, accountReads: many, guestPay: many },
  });
  owner = await register("Owner", RECIPIENT);
  alice = await register("Alice", ACCOUNT);
  dora = await register("Dora", contractAt("dora"));
  carol = await register("Carol", null);
  stranger = await register("Stranger", contractAt("stranger"));
  await contacts(owner, dora);
  await contacts(carol, owner);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await creditBudget(db.pool, networkId, 1_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

// ---- helpers ----

const answered = async (sent: ReturnType<typeof call>) => { const r = await sent; return { status: r.statusCode, body: r.json(), replayed: r.headers["idempotent-replay"] === "true" }; };
const post = (actor: Actor | null, url: string, body: unknown = {}, key?: string) => answered(call(app, actor, "POST", url, body, key ? { "idempotency-key": key } : {}));
const get = (actor: Actor | null, url: string) => answered(call(app, actor, "GET", url));
const refusal = (r: { body: { error?: { code: string } } }) => r.body.error?.code;
const newKey = () => randomUUID();
const signed = (who: Member, challenge: string) => {
  const a = who.device.get(who.credential.credentialId, challenge);
  return { credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature };
};

const confirmReceiving = async (by: Member, businessId: string) => {
  const addr = (await db.pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [by.id])).rows[0]?.smart_account;
  if (!addr) return;
  await withTransaction(db.pool, (c) => recordStepUp(c, by.id, sha256(by.token),
    { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(businessId, "CONTRACT_C", addr)) }, "PASSKEY"));
};
const confirmRoles = (by: Member, businessId: string, personId: string, roles: readonly string[]) =>
  withTransaction(db.pool, (c) => recordStepUp(c, by.id, sha256(by.token),
    { action: "BUSINESS_ROLES", target: stepTarget("BUSINESS_ROLES", businessRolesStepTarget(businessId, personId, roles)) }, "PASSKEY"));

const made = new Map<string, { id: string }>();
/** One business for each owner, all over HTTP. */
async function business(by: Member = owner) {
  if (!made.has(by.id)) {
    const b = (await post(by, "/v1/businesses", { name: NAME })).body;
    await confirmReceiving(by, b.id);
    await post(by, `/v1/businesses/${b.id}/receiving`);
    made.set(by.id, b);
  }
  return made.get(by.id)!;
}
async function invoiced(title = TITLE) {
  const shop = await business();
  const id = (await post(owner, `/v1/businesses/${shop.id}/invoices`, { title, assetId: XLM.id, amountAtoms: AMOUNT })).body.id as string;
  const payload = (await post(owner, `/v1/invoices/${id}/signing-payload`)).body;
  const issued = await post(owner, `/v1/invoices/${id}/issue`, { digest: payload.digest, assertion: signed(owner, Buffer.from(payload.digest, "hex").toString("base64url")) });
  expect(issued.body.status).toBe("ISSUED");
  const token = (await post(owner, `/v1/invoices/${id}/links`)).body.token as string;
  return { shop, id, token, reference: issued.body.reference as string };
}
const view = async (id: string) => (await get(owner, `/v1/invoices/${id}`)).body;

function challengeOf(unsignedEntry: string, contextRuleIds: number[]): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(unsignedEntry, "base64");
  const credentials = entry.credentials.value as xdr.SorobanAddressCredentials;
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
    networkId: sha(Buffer.from(Networks.TESTNET)), nonce: credentials.nonce, signatureExpirationLedger: credentials.signatureExpirationLedger,
    invocation: entry.rootInvocation,
  }));
  const part = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  return sha(xdr.ScVal.scvMap([
    part("account", xdr.ScVal.scvAddress(credentials.address)),
    part("context_rule_ids", xdr.ScVal.scvVec(contextRuleIds.map((id) => xdr.ScVal.scvU32(id)))),
    part("signature_payload", xdr.ScVal.scvBytes(sha(preimage.toXdr()))),
  ]).toXdr()).toString("base64url");
}

const CHOICES = { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "10000000" };
const payLink = (who: Member, token: string, key?: string) => post(who, "/v1/checkout/pay", { checkoutToken: token, ...CHOICES }, key);
/** Quotes, approves with Alice's passkey and sends an intent, as any payment is. */
async function settle(intentId: string) {
  const at = `/v1/payment-intents/${intentId}`;
  expect((await post(alice, `${at}/quote`)).body.state).toBe("QUOTED");
  const asked = (await post(alice, `${at}/signing-payload`)).body;
  const signatures = asked.signers.map((s: { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string }) =>
    ({ address: s.address, passkey: alice.device.get(s.credentialId, challengeOf(s.unsignedEntry, s.contextRuleIds)) }));
  expect((await post(alice, `${at}/authorizations`, { signatures })).body.state).toBe("SIGNED");
  return (await post(alice, `${at}/submit`)).body;
}
const outside = (to: string, atoms: string, memoHash: string | null, over: Partial<VerifiedTransfer> = {}) => {
  const t: VerifiedTransfer = {
    networkId, txHash: txHash(), opIndex: 0, ledger: 900, closedAt: new Date().toISOString(), from: Keypair.random().publicKey(), to,
    assetId: XLM.id, atoms, memoHash, ...over,
  };
  seen.set(t.txHash, { state: "CONFIRMED", transfers: [t] });
  return t;
};

// ---- P23 ----

describe("P23-T01 no wallet and no funds", () => {
  it("chats, drafts an invoice and a payment request, and nothing is sent, spent or debited", async () => {
    const counts = async () => (await db.pool.query(
      `SELECT (SELECT count(*) FROM executions) + (SELECT count(*) FROM sponsor_usage) + (SELECT count(*) FROM operations)
            + (SELECT count(*) FROM sponsor_budget_entries) AS n`)).rows[0].n as string;
    const before = { rows: await counts(), sent: ledger.sent.length + sends.length };
    await post(carol, "/v1/people/requests", { personId: dora.id });
    const incoming = (await get(dora, "/v1/people")).body.incoming;
    for (const request of incoming) await post(dora, `/v1/people/requests/${request.requestId}/accept`);
    const chat = (await get(carol, "/v1/people")).body.chats[0];
    expect((await post(carol, `/v1/chats/${chat.chatId}/messages`, { text: "I will invoice you" })).status).toBe(200);

    const shop = (await post(carol, "/v1/businesses", { name: "No Wallet Yet" })).body;
    const draft = await post(carol, `/v1/businesses/${shop.id}/invoices`, { title: "Draft", assetId: XLM.id, amountAtoms: "5" });
    expect([draft.status, draft.body.status]).toEqual([200, "DRAFT"]);
    const request = await post(carol, `/v1/people/contacts/${dora.id}/payment-requests`, { assetId: XLM.id, amountAtoms: "5" });
    // Both can be drafted with no account. Only naming where to be paid needs one, and none is made or funded for her.
    expect([request.status, refusal(request)]).toEqual([200, undefined]);
    const receiving = await post(carol, `/v1/businesses/${shop.id}/receiving`);
    expect(refusal(receiving)).toBe("RECIPIENT_NOT_ACTIVATED");

    expect({ rows: await counts(), sent: ledger.sent.length + sends.length }).toEqual(before);
    expect((await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [carol.id])).rows[0].smart_account).toBeNull();
  });
});

describe("P23-T02 invoice tamper", () => {
  /** Changes a stored invoice past its immutability trigger, as somebody with the database could. */
  async function forge(sql: string, values: unknown[]) {
    const c = await db.pool.connect();
    try {
      await c.query("SET session_replication_role = replica");
      await c.query(sql, values);
    } finally {
      await c.query("SET session_replication_role = origin");
      c.release();
    }
  }

  it("fails the check of a changed address, amount or network, and takes no payment of it", async () => {
    for (const [column, value] of [["recipient_address", contractAt("thief")], ["atoms", "1"], ["network_id", "b".repeat(64)]] as const) {
      const t = await invoiced();
      const shown = (await post(null, "/v1/checkout", { checkoutToken: t.token })).body;
      expect(await verifyIssue(shown.descriptor, shown.issue, SITE)).toBe(true);
      for (const changed of [{ amountAtoms: "1" }, { networkId: "b".repeat(64) }, { recipient: { ...shown.descriptor.recipient, address: contractAt("thief") } }]) {
        expect(await verifyIssue({ ...shown.descriptor, ...changed }, shown.issue, SITE)).toBe(false);
      }
      await forge(`UPDATE invoices SET ${column} = $2 WHERE id = $1`, [t.id, value]);
      const expected = column === "network_id" ? "RESOURCE_NOT_FOUND" : "INVOICE_TAMPERED";
      expect([column, refusal(await post(null, "/v1/checkout", { checkoutToken: t.token }))]).toEqual([column, expected]);
      expect([column, refusal(await payLink(alice, t.token))]).toEqual([column, expected]);
      const guest = await post(null, "/v1/checkout/guest", { checkoutToken: t.token, from: Keypair.random().publicKey(), attemptKey: "k".repeat(43) });
      expect([column, refusal(guest)]).toEqual([column, expected]);
      expect((await db.pool.query("SELECT state FROM invoices WHERE id = $1", [t.id])).rows[0].state).toBe("ISSUED");
    }
  });

  it("is never read as paid by money that fits the changed row, however it is told", async () => {
    for (const [column, value, over] of [
      ["recipient_address", contractAt("thief"), { to: contractAt("thief") }], ["atoms", "1", { atoms: "1" }],
    ] as const) {
      const told = outside(RECIPIENT, AMOUNT, null, over);
      const paths = {
        // A memo that names the invoice binds the money to it.
        attached: (t: { id: string; reference: string }) => post(owner, `/v1/invoices/${t.id}/attach`,
          { txHash: outside(told.to, told.atoms, t.reference, { closedAt: new Date().toISOString() }).txHash }),
        // Without one the business has to accept it.
        accepted: async (t: { id: string }) => {
          const attached = await post(owner, `/v1/invoices/${t.id}/attach`, { txHash: outside(told.to, told.atoms, null, { closedAt: new Date().toISOString() }).txHash });
          return post(owner, `/v1/invoices/${t.id}/payments/${attached.body.payments[0].id}/resolve`, { action: "ACCEPT" });
        },
      };
      for (const [path, tell] of Object.entries(paths)) {
        const t = await invoiced();
        await forge(`UPDATE invoices SET ${column} = $2 WHERE id = $1`, [t.id, value]);
        expect([column, path, refusal(await tell(t))]).toEqual([column, path, "INVOICE_TAMPERED"]);
        expect((await db.pool.query("SELECT state FROM invoices WHERE id = $1", [t.id])).rows[0].state).toBe("ISSUED");
      }
    }
  });

  it("is not marked paid by money of another amount, to another address or on another network", async () => {
    for (const [over, exception] of [[{ atoms: "1" }, "UNDER"], [{ to: contractAt("thief") }, null], [{ networkId: "b".repeat(64) }, null]] as const) {
      const t = await invoiced();
      const attemptKey = randomUUID().replaceAll("-", "").padEnd(43, "a");
      const prepared = (await post(null, "/v1/checkout/guest", { checkoutToken: t.token, from: Keypair.random().publicKey(), attemptKey })).body;
      const asked: VerifiedTransfer = {
        networkId, txHash: prepared.txHash, opIndex: 0, ledger: 900, closedAt: new Date().toISOString(), from: Keypair.random().publicKey(),
        to: RECIPIENT, assetId: XLM.id, atoms: AMOUNT, memoHash: null,
      };
      const transfer: VerifiedTransfer = Object.assign(asked, over);
      seen.set(prepared.txHash, { state: "CONFIRMED", transfers: [transfer] });
      await post(null, "/v1/checkout/guest/status", { checkoutToken: t.token, attemptKey });
      const after = await view(t.id);
      expect(after.status).not.toBe("PAID");
      expect(after.payments.map((p: { exception: string; settles: boolean }) => [p.exception, p.settles]))
        .toEqual(exception ? [[exception, false]] : "to" in over ? [["WRONG_RECIPIENT", false]] : []);
      await db.pool.query("UPDATE invoice_attempts SET released_at = now(), outcome = 'FAILED' WHERE invoice_id = $1 AND released_at IS NULL", [t.id]);
    }
  });
});

describe("P23-T03 the same invoice paid twice at once", () => {
  it("lets one payer at a time hold it, settles once, and records a direct second payment for the business to return", async () => {
    const t = await invoiced();
    const both = await Promise.all([payLink(alice, t.token), payLink(dora, t.token)]);
    const won = both.filter((r) => r.status === 200);
    expect(won).toHaveLength(1);
    expect(refusal(both.find((r) => r.status !== 200)!)).toBe("INVOICE_PAYING");
    // If the other one got there first, the invoice is given back and Alice takes it.
    let intentId = won[0]!.body.intentId as string;
    if (both[0]!.status !== 200) {
      await post(owner, `/v1/invoices/${t.id}/release-hold`);
      intentId = (await payLink(alice, t.token)).body.intentId;
    }
    expect((await settle(intentId)).state).toBe("CONFIRMED");
    const paid = await view(t.id);
    expect([paid.status, paid.payments.length, paid.payments[0].settles, paid.openExceptions]).toEqual(["PAID", 1, true, 0]);
    expect(refusal(await payLink(dora, t.token))).toBe("INVOICE_NOT_PAYABLE");
    const shown = (await post(null, "/v1/checkout", { checkoutToken: t.token })).body;
    expect(shown).toMatchObject({ status: "PAID", receipt: { amountAtoms: AMOUNT, toAddress: RECIPIENT, exception: null } });

    // A second payment straight to the address: recorded, not kept quiet and not taken.
    const again = outside(RECIPIENT, AMOUNT, null);
    const attached = await post(owner, `/v1/invoices/${t.id}/attach`, { txHash: again.txHash });
    expect(attached.body.payments.map((p: { exception: string | null; settles: boolean }) => [p.exception, p.settles])).toEqual([[null, true], ["DUPLICATE", false]]);
    const second = attached.body.payments[1];
    const back = outside(again.from, AMOUNT, null, { from: RECIPIENT });
    const refunded = await post(owner, `/v1/invoices/${t.id}/payments/${second.id}/resolve`, { action: "REFUND", refundTxHash: back.txHash });
    expect([refunded.body.openExceptions, refunded.body.payments[1].resolution]).toEqual([0, "REFUNDED"]);
  });
});

describe("P23-T05 unauthorized lookup or export", () => {
  it("shows invoices, receipts, exports and payments to nobody without a role, whatever IDs they know", async () => {
    const t = await invoiced();
    const intentId = (await payLink(alice, t.token)).body.intentId as string;
    await settle(intentId);
    const chatless = [`/v1/invoices/${t.id}`, `/v1/businesses/${t.shop.id}`, `/v1/businesses/${t.shop.id}/invoices`,
      `/v1/businesses/${t.shop.id}/invoices/export`, `/v1/businesses/${t.shop.id}/audit`, `/v1/payment-intents/${intentId}`];
    for (const url of chatless) {
      expect([url, (await get(null, url)).status]).toEqual([url, 401]);
      const r = await app.inject({ method: "GET", url, headers: { cookie: `sync_session=${stranger.token}` } });
      expect([url, r.statusCode]).toEqual([url, 404]);
      expect(r.body).not.toContain(TITLE);
    }
    expect((await post(stranger, `/v1/invoices/${t.id}/refresh`)).status).toBe(404);
    expect((await get(stranger, "/v1/receipts")).body.receipts).toEqual([]);
    expect((await get(alice, "/v1/receipts")).body.receipts.length).toBeGreaterThan(0);
  });

  it("puts no title, business name or member ID on the chain or in an unsealed column", async () => {
    await invoiced();
    const chain = JSON.stringify(ledger.sent.map((tx) => Buffer.from(typeof tx === "string" ? tx : (tx as { toXdr(): Uint8Array }).toXdr()).toString("latin1")));
    for (const text of [TITLE, NAME, "Jane", owner.id, alice.id]) expect(chain).not.toContain(text);
    const stored = JSON.stringify([
      (await db.pool.query("SELECT * FROM invoices")).rows, (await db.pool.query("SELECT * FROM invoice_payments")).rows,
      (await db.pool.query("SELECT * FROM api_idempotency")).rows, (await db.pool.query("SELECT * FROM invoice_access_log")).rows,
    ]);
    expect(stored).not.toContain(TITLE);
  });
});

// ---- A repeated request never takes back a newer one ----

describe("a repeat of an old invoice request", () => {
  it("does not give back a role that was taken away since", async () => {
    const shop = await business();
    const key = newKey();
    const roles = async (list: string[], k?: string) => {
      await confirmRoles(owner, shop.id, dora.id, list);
      return post(owner, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: list }, k);
    };
    expect((await roles(["BILLING"], key)).status).toBe(200);
    expect((await roles([])).status).toBe(200);
    const repeat = await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: ["BILLING"] }, key);
    expect([repeat.status, repeat.replayed]).toEqual([200, true]);
    expect(repeat.body.members.map((m: { userId: string }) => m.userId)).not.toContain(dora.id);
    expect((await db.pool.query("SELECT 1 FROM business_roles WHERE business_id = $1 AND user_id = $2", [shop.id, dora.id])).rowCount).toBe(0);
  });

  it("does not repeat a change that took away the caller's own place", async () => {
    const shop = await business(dora);
    await confirmRoles(dora, shop.id, owner.id, ["OWNER"]);
    await post(dora, `/v1/businesses/${shop.id}/roles`, { personId: owner.id, roles: ["OWNER"] });
    const key = newKey();
    const leave = () => post(dora, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: [] }, key);
    await confirmRoles(dora, shop.id, dora.id, []);
    expect((await leave()).status).toBe(404);
    await confirmRoles(owner, shop.id, dora.id, ["OWNER"]);
    await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: ["OWNER"] });
    expect((await leave()).status).toBe(200);
    expect((await db.pool.query("SELECT 1 FROM business_roles WHERE business_id = $1 AND user_id = $2", [shop.id, dora.id])).rowCount).toBe(1);
  });

  it("does not bring back an old receiving account", async () => {
    const shop = await business();
    const key = newKey();
    const set = async (k?: string) => {
      await confirmReceiving(owner, shop.id);
      return post(owner, `/v1/businesses/${shop.id}/receiving`, {}, k);
    };
    await set(key);
    const moved = StrKey.encodeContract(Keypair.random().rawPublicKey());
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [owner.id, moved]);
    try {
      await set();
      // The old account is verified again by the time the old request comes back.
      await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [owner.id, RECIPIENT]);
      expect((await set(key)).body.receiving.address).toBe(moved);
    } finally {
      await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [owner.id, RECIPIENT]);
      await set();
    }
  });

  it("frees no later payer's hold, and takes no hold again once one has lapsed", async () => {
    const t = await invoiced();
    const [payKey, freeKey] = [newKey(), newKey()];
    const first = await payLink(alice, t.token, payKey);
    const free = () => post(owner, `/v1/invoices/${t.id}/release-hold`, {}, freeKey);
    expect((await free()).body.status).toBe("ISSUED");
    const held = async () => (await db.pool.query("SELECT payer FROM invoice_attempts WHERE invoice_id = $1 AND released_at IS NULL", [t.id])).rows.map((r) => r.payer);
    const late = await payLink(alice, t.token, payKey);
    expect([late.replayed, late.body.intentId, await held()]).toEqual([true, first.body.intentId, []]);
    expect((await payLink(dora, t.token)).status).toBe(200);
    expect((await free()).replayed).toBe(true);
    expect(await held()).toEqual([dora.id]);
  });

  it("changes nothing of a revised, voided, resolved or attached invoice, and repeats no link", async () => {
    const t = await invoiced();
    const keys = { revise: newKey(), void: newKey(), payload: newKey() };
    const body = { title: "Second", assetId: XLM.id, amountAtoms: "7" };
    const revise = () => post(owner, `/v1/invoices/${t.id}/revise`, body, keys.revise);
    const next = (await revise()).body;
    const payload = () => post(owner, `/v1/invoices/${next.id}/signing-payload`, {}, keys.payload);
    const first = (await payload()).body;
    const newer = (await post(owner, `/v1/invoices/${next.id}/signing-payload`)).body;
    const stale = await payload();
    expect([first.digest === newer.digest, refusal(stale)]).toEqual([false, "INVOICE_CHANGED"]);
    // The newer payload is still the one that issues.
    const issued = await post(owner, `/v1/invoices/${next.id}/issue`, { digest: newer.digest, assertion: signed(owner, Buffer.from(newer.digest, "hex").toString("base64url")) });
    expect(issued.body.status).toBe("ISSUED");
    const again = await revise();
    expect([again.replayed, again.body.id, again.body.status]).toEqual([true, next.id, "ISSUED"]);
    const stop = () => post(owner, `/v1/invoices/${next.id}/void`, {}, keys.void);
    expect((await stop()).body.status).toBe("VOID");
    expect((await stop()).replayed).toBe(true);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM business_audit WHERE action = 'INVOICE_VOIDED' AND subject = $1", [next.id])).rows[0].n).toBe(1);

    const linkKey = newKey();
    const other = await invoiced();
    await post(owner, `/v1/invoices/${other.id}/links`, {}, linkKey);
    expect(refusal(await post(owner, `/v1/invoices/${other.id}/links`, {}, linkKey))).toBe("IDEMPOTENCY_REPLAY_UNAVAILABLE");
  });

  it("answers a repeat only to somebody who may still read it", async () => {
    const shop = await business();
    await confirmRoles(owner, shop.id, dora.id, ["BILLING"]);
    await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: ["BILLING"] });
    const key = newKey();
    const draft = () => post(dora, `/v1/businesses/${shop.id}/invoices`, { title: TITLE, assetId: XLM.id, amountAtoms: "9" }, key);
    expect((await draft()).status).toBe(200);
    await confirmRoles(owner, shop.id, dora.id, []);
    await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: dora.id, roles: [] });
    const after = await draft();
    expect([after.status, refusal(after)]).toEqual([404, "RESOURCE_NOT_FOUND"]);
  });
});

describe("the only invoice changes that run again", () => {
  const names = Object.keys(INVOICE_ROUTES) as InvoiceRouteName[];

  it("are the reads made by POST and the sending of the very same signed transaction", () => {
    const kinds = Object.fromEntries(names.filter((n) => (routes[n] as RouteDef).method === "POST")
      .map((n) => [n, (routes[n] as RouteDef).replay ?? ((routes[n] as RouteDef).replay === false ? "refused" : "stored")]));
    expect(kinds).toEqual({
      createBusiness: "rebuild", setBusinessRoles: "rebuild", setBusinessReceiving: "rebuild", createInvoice: "rebuild",
      invoiceSigningPayload: "rebuild", issueInvoice: "rebuild", voidInvoice: "rebuild", reviseInvoice: "rebuild",
      createInvoiceLink: false, releaseInvoiceHold: "rebuild", revokeInvoiceLink: "rebuild", attachInvoicePayment: "rebuild",
      resolveInvoicePayment: "rebuild", payCheckout: "stored", guestPayCheckout: "rebuild",
      refreshInvoice: "rerun", checkout: "rerun", guestSubmitCheckout: "rerun", guestCheckoutStatus: "rerun",
    });
  });

  it("have one effect, repeated later and twice at once", async () => {
    const t = await invoiced();
    const attemptKey = "r".repeat(43);
    const from = Keypair.random().publicKey();
    const prepareKey = newKey();
    const prepare = () => post(null, "/v1/checkout/guest", { checkoutToken: t.token, from, attemptKey }, prepareKey);
    const prepared = (await prepare()).body;
    expect((await prepare()).body).toEqual(prepared);
    const state = async () => ({
      invoice: (await db.pool.query("SELECT state FROM invoices WHERE id = $1", [t.id])).rows,
      attempts: (await db.pool.query("SELECT attempt, sent_at, released_at, outcome FROM invoice_attempts WHERE invoice_id = $1", [t.id])).rows,
      payments: (await db.pool.query("SELECT id, settles FROM invoice_payments WHERE invoice_id = $1", [t.id])).rows,
      descriptor: (await db.pool.query("SELECT descriptor_hash FROM invoices WHERE id = $1", [t.id])).rows,
    });
    const requests: Record<string, [Actor | null, string, object]> = {
      checkout: [null, "/v1/checkout", { checkoutToken: t.token }],
      refreshInvoice: [owner, `/v1/invoices/${t.id}/refresh`, {}],
      guestCheckoutStatus: [null, "/v1/checkout/guest/status", { checkoutToken: t.token, attemptKey }],
      guestSubmitCheckout: [null, "/v1/checkout/guest/submit", { checkoutToken: t.token, attemptKey, signedXdr: signedOf(prepared.txHash) }],
    };
    expect(Object.keys(requests).sort()).toEqual(names.filter((n) => (routes[n] as RouteDef).replay === "rerun").sort());

    const keys = Object.fromEntries(Object.keys(requests).map((n) => [n, newKey()]));
    const send = (name: string) => { const [actor, url, body] = requests[name]!; return post(actor, url, body, keys[name]); };
    const hand = sends.length;
    for (const name of Object.keys(requests)) expect([name, (await send(name)).status]).toEqual([name, 200]);
    // Not yet on the ledger: the same transaction may be handed over again, and no other.
    await send("guestSubmitCheckout");
    expect(new Set(sends.slice(hand))).toEqual(new Set([signedOf(prepared.txHash)]));
    seen.set(prepared.txHash, { state: "CONFIRMED", transfers: [{
      networkId, txHash: prepared.txHash, opIndex: 0, ledger: 901, closedAt: new Date().toISOString(), from, to: RECIPIENT, assetId: XLM.id, atoms: AMOUNT, memoHash: null,
    }] });
    // It has landed: looked up first, so it is not sent again.
    const beforeLanded = sends.length;
    expect((await send("guestSubmitCheckout")).body.status).toBe("CONFIRMED");
    expect(sends.length).toBe(beforeLanded);
    const settled = await state();
    expect([settled.invoice[0].state, settled.payments.length]).toEqual(["PAID", 1]);
    for (const name of Object.keys(requests)) {
      const twice = await Promise.all([send(name), send(name)]);
      for (const r of twice) expect([name, [200, 409].includes(r.status)]).toEqual([name, true]);
      expect([name, await state()]).toEqual([name, settled]);
    }
    expect(sends.length).toBe(beforeLanded);
    // The unsigned transaction of a paid invoice is not handed out again.
    expect(refusal(await prepare())).toBe("INVOICE_PAYING");
  });
});

describe("an invoice paid while the node refuses every read", () => {
  const READS = ["getAccount", "getHealth", "getLatestLedger", "getLedgerEntries", "getContractData", "simulateTransaction", "getTransaction"] as const;
  /** The client's own node answering as the public one does when its queue is full, until the returned function is called. */
  async function refusing() {
    const port = await client.rpc() as unknown as Record<string, unknown>;
    const real = READS.map((name) => [name, Object.getOwnPropertyDescriptor(port, name)] as const);
    for (const name of READS) port[name] = async () => { throw { code: -32004, message: "preflight queue full; retry later" }; };
    return () => { for (const [name, was] of real) if (was) Object.defineProperty(port, name, was); else delete port[name]; };
  }

  it("is a 503 at the quote, the signing payload and the send, and is paid once it answers", async () => {
    ledger.funded(ACCOUNT);
    const t = await invoiced();
    const intentId = (await payLink(alice, t.token)).body.intentId as string;
    const at = `/v1/payment-intents/${intentId}`;
    const refused = async (path: string, body: unknown = {}) => {
      const restore = await refusing();
      try {
        const reply = await post(alice, `${at}/${path}`, body);
        expect([path, reply.status, refusal(reply)]).toEqual([path, 503, "READ_UNAVAILABLE"]);
      } finally {
        restore();
      }
    };
    await refused("quote");
    expect((await post(alice, `${at}/quote`)).body.state).toBe("QUOTED");
    await refused("signing-payload");
    const asked = (await post(alice, `${at}/signing-payload`)).body;
    // Each try is its own touch of the passkey: one assertion is taken once.
    const approve = () => ({ signatures: asked.signers.map((s: { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string }) =>
      ({ address: s.address, passkey: alice.device.get(s.credentialId, challengeOf(s.unsignedEntry, s.contextRuleIds)) })) });
    expect((await post(alice, `${at}/authorizations`, approve())).body.state).toBe("SIGNED");
    const sent = ledger.sent.length;
    await refused("submit");
    expect(ledger.sent.length).toBe(sent);
    expect((await post(alice, `${at}/submit`)).body.state).toBe("CONFIRMED");
  });

  it("is a 503 as the approval is taken, leaving it unsigned, and the same answer is taken once the node is back", async () => {
    ledger.funded(ACCOUNT);
    const t = await invoiced();
    const at = `/v1/payment-intents/${(await payLink(alice, t.token)).body.intentId as string}`;
    await post(alice, `${at}/quote`);
    const asked = (await post(alice, `${at}/signing-payload`)).body;
    const signatures = asked.signers.map((s: { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string }) =>
      ({ address: s.address, passkey: alice.device.get(s.credentialId, challengeOf(s.unsignedEntry, s.contextRuleIds)) }));
    const sent = ledger.sent.length;
    const restore = await refusing();
    try {
      const reply = await post(alice, `${at}/authorizations`, { signatures });
      expect([reply.status, refusal(reply)]).toEqual([503, "READ_UNAVAILABLE"]);
    } finally {
      restore();
    }
    expect([(await get(alice, at)).body.state, ledger.sent.length]).toEqual(["AWAITING_SIGNATURE", sent]);
    // The same answer, sent again: one touch of the passkey was enough.
    expect((await post(alice, `${at}/authorizations`, { signatures })).body.state).toBe("SIGNED");
  });
});
