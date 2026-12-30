/**
 * LOCAL_UNIT. The payment routes through the real server, services and database. The chain is a fixture and the passkeys
 * are software ones, so nothing here is evidence of anything on a network.
 */
import { createHash, randomUUID } from "node:crypto";
import { Address, authorizeEntry, Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { Refusal } from "../../../packages/domain/src/index.ts";
import { createIdentityService, keyData, keepEntryApproval, listCredentials, sep53Hash, TESTNET_SMART_ACCOUNT, type Credential, type EntryApproval } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { availableBudget, creditBudget } from "../../../packages/payments/src/index.ts";
import { operate } from "../src/payments/operator.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import { USDC } from "../../../packages/registry/src/index.ts";
import { composePayments, type PaymentServices } from "../src/payments/compose.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, GROUP, GROUP_PINS, MANDATE_HASH, PaymentLedger, ROUTER, ROUTER_WASM, TOKEN } from "./payments-ledger.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const MAX_FEE = "10000000";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new PaymentLedger();
const client = ledger.client();
const relayer = Keypair.random();
let services: PaymentServices;
let app: FastifyInstance;

interface Member extends Actor { device: SoftwareAuthenticator; credential: Credential }
let alice: Member;
let bob: Member;
let carol: Member;
const BOB = contractAt("bob");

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

const wiring = () => ({
  pool: db.pool, client, relyingParty, pins: GROUP_PINS, poll: { attempts: 2, intervalMs: 1 },
  options: {
    deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
    relayer: keypairEnvelopeSigner(relayer), reservedSources: [],
    flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
    prices: { observe: async () => prices(ledger.now) },
  },
});

beforeAll(async () => {
  db = await temporaryDatabase();
  services = composePayments(wiring());
  app = await testServer(db.pool, {
    ports: {
      payments: services.payments.port, requests: services.requests.port,
      wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: true }),
    },
  });
  alice = await register("Alice", ACCOUNT);
  bob = await register("Bob", BOB);
  carol = await register("Carol", null);
  await contacts(alice, bob);
  await contacts(carol, bob);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => { ledger.lookupDown(false); ledger.spec = { rules: [ruleFor(0, alice.credential)] }; ledger.send = "ACCEPT"; ledger.outcome = "SUCCESS"; ledger.cost = null; });

// ---- helpers ----

const post = (actor: Actor, url: string, body: unknown = {}, headers?: Record<string, string>) => call(app, actor, "POST", url, body, headers);
const get = (actor: Actor, url: string) => call(app, actor, "GET", url);
const refusal = (r: { statusCode: number; json: () => { error?: { code: string; field?: string } } }) => [r.json().error?.code, r.json().error?.field];
let amount = 10_000_000;
/** Every payment its own amount, so that one test's unsettled attempt never blocks another's. */
const toBob = (over: Record<string, unknown> = {}) => ({
  kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: String(amount++),
  feeMode: "USDC", maxFeeAtoms: MAX_FEE, ...over,
});

interface Signer { type: string; address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string; publicKey: { challenge: string }; newAccount: { factory: string; keyData: string } | null }
interface Payload { signers: Signer[]; shown: { signed: Record<string, string> } }

/**
 * The passkey challenge, recomputed from the unsigned entry and the rule IDs alone, as a browser must. Written from the
 * network's preimage and the account contract's digest, not by calling the server's own code.
 */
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

async function begin(who: Member, body: Record<string, unknown>) {
  const created = await post(who, "/v1/payment-intents", body);
  expect([created.json().error, created.json().state]).toEqual([undefined, "DRAFT"]);
  const id = created.json().id as string;
  const quoted = await post(who, `/v1/payment-intents/${id}/quote`);
  expect(quoted.json()).toMatchObject({ state: "QUOTED", next: ["SIGN", "CANCEL"] });
  const asked = await post(who, `/v1/payment-intents/${id}/signing-payload`);
  expect([asked.statusCode, asked.json().error]).toEqual([200, undefined]);
  return { id, fee: quoted.json().fee as { asset: "XLM" | "USDC"; atoms: string }, payload: asked.json() as Payload };
}

/** Signs what the browser computed, never the challenge the server sent. */
function approval(who: Member, signer: Signer) {
  return { address: signer.address, passkey: who.device.get(signer.credentialId, challengeOf(signer.unsignedEntry, signer.contextRuleIds)) };
}
const authorise = (who: Member, id: string, payload: Payload) =>
  post(who, `/v1/payment-intents/${id}/authorizations`, { signatures: payload.signers.map((s) => approval(who, s)) });

async function pay(who: Member, body: Record<string, unknown>) {
  const p = await begin(who, body);
  const signed = await authorise(who, p.id, p.payload);
  expect([signed.json().state, signed.json().error]).toEqual(["SIGNED", undefined]);
  const sent = await post(who, `/v1/payment-intents/${p.id}/submit`);
  return { ...p, sent: sent.json() };
}
const moved = (id: string) => [...ledger.receipts.entries()].filter(([key]) => key.endsWith(`:${id}`)).map(([, r]) => ledger.ran.get(r.txHash)!.transfers);

// ---- tests ----

describe("a payment with a passkey", () => {
  it.each([["USDC", "USDC"], ["XLM", "XLM"], ["XLM", "USDC"], ["USDC", "XLM"]] as const)(
    "pays a contact in %s with the fee in %s, once, and both get a receipt", async (asset, feeMode) => {
      const body = toBob({ asset, feeMode });
      const p = await pay(alice, body);
      expect(p.sent).toMatchObject({ state: "CONFIRMED", asset, amountAtoms: body.amountAtoms, payee: { type: "PERSON", personId: bob.id, name: "Bob" }, closed: true, next: [] });
      expect(moved(p.id)).toEqual([[
        { token: TOKEN[asset], from: ACCOUNT, to: BOB, atoms: body.amountAtoms },
        { token: TOKEN[feeMode], from: ACCOUNT, to: FEE_TO, atoms: p.fee.atoms },
      ]]);
      const sent = ledger.sent.length;
      expect((await post(alice, `/v1/payment-intents/${p.id}/submit`)).json().state).toBe("CONFIRMED");
      expect(ledger.sent.length).toBe(sent);
      expect(await services.requests.reportConfirmed()).toEqual([]);
      for (const who of [alice, bob]) {
        const receipts = (await get(who, "/v1/receipts")).json().receipts as { txHash: string }[];
        expect(receipts.filter((r) => r.txHash === p.sent.txHash)).toHaveLength(1);
      }
    });

  it("asks for exactly the digest of the entry shown, and any change to it is another digest", async () => {
    for (const feeMode of ["XLM", "USDC"]) {
      const p = await begin(alice, toBob({ feeMode }));
      const signer = p.payload.signers[0]!;
      expect(signer.publicKey.challenge).toBe(challengeOf(signer.unsignedEntry, signer.contextRuleIds));
      expect(p.payload.shown.signed).toMatchObject({ action: "pay", payer: ACCOUNT, recipient: BOB, tokenContract: TOKEN.USDC, feeAtoms: p.fee.atoms, feeTokenContract: TOKEN[feeMode as "XLM"] });
      const entry = xdr.SorobanAuthorizationEntry.fromXdr(signer.unsignedEntry, "base64");
      const c = entry.credentials.value as xdr.SorobanAddressCredentials;
      const remade = (over: Partial<{ nonce: bigint; expiry: number; address: string; root: xdr.SorobanAuthorizedInvocation }>) => new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
          address: over.address ? new Address(over.address).toScAddress() : c.address, nonce: over.nonce ?? c.nonce,
          signatureExpirationLedger: over.expiry ?? c.signatureExpirationLedger, signature: c.signature,
        })),
        rootInvocation: over.root ?? entry.rootInvocation,
      }).toXdr("base64");
      const dropped = new xdr.SorobanAuthorizedInvocation({ function: entry.rootInvocation.function, subInvocations: entry.rootInvocation.subInvocations.slice(1) });
      for (const changed of [remade({ nonce: c.nonce + 1n }), remade({ expiry: c.signatureExpirationLedger + 1 }), remade({ address: BOB }), remade({ root: dropped })]) {
        expect(challengeOf(changed, signer.contextRuleIds)).not.toBe(signer.publicKey.challenge);
      }
      expect(challengeOf(signer.unsignedEntry, signer.contextRuleIds.map((n) => n + 1))).not.toBe(signer.publicKey.challenge);
    }
  });

  it("refuses an approval over anything else, and another member's payment does not exist", async () => {
    const p = await begin(alice, toBob());
    const signer = p.payload.signers[0]!;
    const sent = ledger.sent.length;
    const wrong = { address: signer.address, passkey: alice.device.get(signer.credentialId, challengeOf(signer.unsignedEntry, [1, 1, 1])) };
    expect(refusal(await post(alice, `/v1/payment-intents/${p.id}/authorizations`, { signatures: [wrong] }))[0]).toBe("AUTH_FAILED");
    // Bob's passkey for Alice's payment.
    const stolen = { address: signer.address, passkey: bob.device.get(bob.credential.credentialId, signer.publicKey.challenge) };
    expect((await post(alice, `/v1/payment-intents/${p.id}/authorizations`, { signatures: [stolen] })).statusCode).toBeGreaterThanOrEqual(400);
    for (const action of ["quote", "signing-payload", "submit", "cancel"]) {
      expect(refusal(await post(bob, `/v1/payment-intents/${p.id}/${action}`))[0]).toBe("RESOURCE_NOT_FOUND");
    }
    expect((await post(bob, `/v1/payment-intents/${p.id}/authorizations`, { signatures: [approval(alice, signer)] })).statusCode).toBe(404);
    expect((await get(bob, `/v1/payment-intents/${p.id}`)).statusCode).toBe(404);
    expect((await get(alice, `/v1/payment-intents/${p.id}`)).json().state).toBe("AWAITING_SIGNATURE");
    expect(ledger.sent.length).toBe(sent);
  });

  it("refuses a payee that cannot give money back, a stranger and a key kept for requests", async () => {
    const cannot = [ROUTER, FACTORY, FEE_TO, TOKEN.USDC, TOKEN.XLM, relayer.publicKey(), TESTNET_SMART_ACCOUNT.webauthnVerifier, contractAt("some vault")];
    for (const address of cannot) {
      const created = await post(alice, "/v1/payment-intents", toBob({ payee: { type: "ADDRESS", address } }));
      const answer = created.json().error ? created : await post(alice, `/v1/payment-intents/${created.json().id}/quote`);
      expect([address, refusal(answer)[0]]).toEqual([address, "PAYMENT_NOT_POSSIBLE"]);
    }
    expect(refusal(await post(alice, "/v1/payment-intents", toBob({ payee: { type: "PERSON", personId: carol.id } })))[0]).toBe("RESOURCE_NOT_FOUND");
    // The routes take no dot in a key at all, and the service refuses the prefix by itself too.
    expect(refusal(await post(alice, "/v1/payment-intents", toBob(), { "idempotency-key": `pr.${randomUUID()}` }))[0]).toBe("IDEMPOTENCY_KEY_REQUIRED");
    await expect(services.payments.port.create(alice.id, `pr.${randomUUID()}`, toBob() as never)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID" });
  });

  it("checks the account at preparation and again before sending", async () => {
    const extra = () => ({ rules: [ruleFor(0, alice.credential), { id: 1, signers: [{ delegated: BOB }] }] });
    const early = await post(alice, "/v1/payment-intents", toBob());
    await post(alice, `/v1/payment-intents/${early.json().id}/quote`);
    ledger.spec = extra();
    expect(refusal(await post(alice, `/v1/payment-intents/${early.json().id}/signing-payload`))[0]).toBe("ACCOUNT_NOT_VERIFIED");

    ledger.spec = { rules: [ruleFor(0, alice.credential)] };
    const late = await begin(alice, toBob());
    expect((await authorise(alice, late.id, late.payload)).json().state).toBe("SIGNED");
    const sent = ledger.sent.length;
    ledger.spec = extra();
    const answer = (await post(alice, `/v1/payment-intents/${late.id}/submit`)).json();
    expect(answer.state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
  });

  it("does not say nothing moved while something signed could still land", async () => {
    const p = await begin(alice, toBob());
    const start = { now: ledger.now, ledger: ledger.ledger };
    ledger.now += 170;
    const answer = await authorise(alice, p.id, p.payload);
    expect(refusal(answer)[0]).toBe("PAYMENT_PENDING");
    Object.assign(ledger, start);
  });

  it("names a payment out for signing on another device, with nothing that could be signed or sent", async () => {
    const p = await begin(alice, toBob());
    const answer = await get(alice, "/v1/open-intents?limit=100");
    const found = (answer.json().intents as { id: string; state: string }[]).find((i) => i.id === p.id);
    expect(found?.state).toBe("AWAITING_SIGNATURE");
    for (const secret of [p.payload.signers[0]!.unsignedEntry, p.payload.signers[0]!.publicKey.challenge, "unsignedEntry", "challenge"]) {
      expect(answer.body).not.toContain(secret);
    }
  });
});

/** What testnet asked for the XLM payment the first live run could not sign, in stroops. */
const LIVE_PAY = "332633";

describe("the fee is what this very payment is simulated to cost", () => {
  const quoteOf = async (body: Record<string, unknown>) => {
    const id = (await post(alice, "/v1/payment-intents", body)).json().id as string;
    return { id, answer: await post(alice, `/v1/payment-intents/${id}/quote`) };
  };

  it.each(["XLM", "USDC"] as const)("covers a %s payment that costs more than any figure written down, to a new and a known payee", async (asset) => {
    ledger.cost = { record: (to) => (to === BOB ? LIVE_PAY : "847243") };
    const known = await pay(alice, toBob({ asset, feeMode: "XLM" }));
    expect(known.sent.state).toBe("CONFIRMED");
    const again = await pay(alice, toBob({ asset, feeMode: "XLM" }));
    expect([again.sent.state, again.fee.atoms]).toEqual(["CONFIRMED", known.fee.atoms]);
    // The simulation, the inclusion fee, and the margin of a fifth.
    expect(known.fee.atoms).toBe(String(((332_633n + 1_000n) * 12n + 9n) / 10n));
    const fresh = await pay(alice, toBob({ asset, feeMode: "XLM", payee: { type: "ADDRESS", address: Keypair.random().publicKey() } }));
    expect(fresh.sent.state).toBe("CONFIRMED");
    expect(BigInt(fresh.fee.atoms)).toBeGreaterThan(BigInt(known.fee.atoms));
  });

  it("says what the fee would be when the member's maximum is below it, and pays with a higher one", async () => {
    ledger.cost = { record: () => LIVE_PAY };
    const low = await quoteOf(toBob({ asset: "XLM", feeMode: "XLM", maxFeeAtoms: "200000" }));
    expect(refusal(low.answer)).toEqual(["FEE_ABOVE_MAXIMUM", "400360"]);
    expect((await get(alice, `/v1/payment-intents/${low.id}`)).json().state).toBe("DRAFT");
    expect((await pay(alice, toBob({ asset: "XLM", feeMode: "XLM", maxFeeAtoms: "400360" }))).sent.state).toBe("CONFIRMED");
  });

  it("asks for a new quote when the cost rises before signing, and never raises it unasked", async () => {
    ledger.cost = { record: () => LIVE_PAY };
    const body = toBob({ asset: "XLM", feeMode: "XLM" });
    const first = await quoteOf(body);
    ledger.cost = { record: () => "700000" };
    const sent = ledger.sent.length;
    expect(refusal(await post(alice, `/v1/payment-intents/${first.id}/signing-payload`))).toEqual(["PAYMENT_CHANGED", "FEE_ROSE"]);
    expect((await get(alice, `/v1/payment-intents/${first.id}`)).json()).toMatchObject({ state: "CANCELLED", closed: true });
    expect(ledger.sent.length).toBe(sent);
    const second = await pay(alice, body);
    expect(second.sent.state).toBe("CONFIRMED");
    expect(BigInt(second.fee.atoms)).toBeGreaterThan(BigInt(first.answer.json().fee.atoms));
  });

  it("does not take an approval the signed simulation shows it cannot send, and quotes enough the next time", async () => {
    ledger.cost = { record: () => LIVE_PAY, enforce: "900000" };
    const body = toBob({ asset: "XLM", feeMode: "XLM" });
    const first = await begin(alice, body);
    const sent = ledger.sent.length;
    // The approval was given out, so nothing is said about money not moving.
    expect(refusal(await authorise(alice, first.id, first.payload))).toEqual(["PAYMENT_PENDING", "FEE_ROSE"]);
    expect((await get(alice, `/v1/payment-intents/${first.id}`)).json().state).toBe("CANCELLED");
    expect((await post(alice, `/v1/payment-intents/${first.id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    const start = { now: ledger.now, ledger: ledger.ledger };
    ledger.ledger += 100;
    await services.tick();
    const second = await pay(alice, body);
    expect(second.sent.state).toBe("CONFIRMED");
    expect(BigInt(second.fee.atoms)).toBeGreaterThan(900_000n);
    Object.assign(ledger, start, { ledger: ledger.ledger });
  });
});

describe("the first payment of a member without an account", () => {
  const fresh = async () => {
    const dana = await register("Dana", null);
    await contacts(dana, bob);
    const receive = (await get(dana, "/v1/me/receive")).json();
    expect(receive).toMatchObject({ status: "NOT_DEPLOYED", reason: null });
    return { dana, address: receive.address as string };
  };

  it("shows an address only once this server and the factory both derive it from the passkey", async () => {
    const eve = await register("Eve", null);
    ledger.addressOf = () => contractAt("another account");
    expect((await get(eve, "/v1/me/receive")).json()).toMatchObject({ status: "UNAVAILABLE", address: null, reason: "ADDRESS_MISMATCH" });
    ledger.addressOf = null;
    // A stored key that is no point of P-256 gives an account nobody could spend from.
    await db.pool.query("UPDATE credentials SET public_key = $2 WHERE user_id = $1", [eve.id, Buffer.concat([Buffer.from([4]), Buffer.alloc(64)])]);
    expect((await get(eve, "/v1/me/receive")).json()).toMatchObject({ status: "UNAVAILABLE", address: null });
  });

  it("creates the account and pays in one approval, and the member then has it", async () => {
    const { dana, address } = await fresh();
    ledger.funded(address);
    const balances = (await get(dana, "/v1/me/balances")).json();
    expect(balances.account).toMatchObject({ address, deployed: false });
    const body = toBob();
    const p = await begin(dana, body);
    const signer = p.payload.signers[0]!;
    expect(signer).toMatchObject({ type: "PASSKEY", address, newAccount: { factory: FACTORY, keyData: keyData(dana.credential).toString("hex") } });
    expect(signer.publicKey.challenge).toBe(challengeOf(signer.unsignedEntry, signer.contextRuleIds));
    const { ledger: now, expiresLedger } = p.payload as unknown as { ledger: number; expiresLedger: number };
    expect([now, expiresLedger > now]).toEqual([ledger.ledger, true]);
    expect(p.payload.shown.signed).toMatchObject({ action: "create_and_pay", keyData: keyData(dana.credential).toString("hex"), recipient: BOB });
    expect((await authorise(dana, p.id, p.payload)).json().state).toBe("SIGNED");
    expect((await post(dana, `/v1/payment-intents/${p.id}/submit`)).json()).toMatchObject({ state: "CONFIRMED", activatesAccount: true });
    expect((await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [dana.id])).rows[0].smart_account).toBe(address);
  });

  const entries = async (grant: string) => (await db.pool.query<{ entry: string; stroops: string }>(
    "SELECT entry, stroops::text FROM sponsor_budget_entries WHERE reference = $1 ORDER BY id", [`activate:${grant}`])).rows;
  const granted = async (stroops: bigint) => {
    const { dana, address } = await fresh();
    const grant = await operate({ pool: db.pool, networkId: client.network.networkId }, ["grant", dana.id, String(stroops), "1"]);
    return { dana, address, grant };
  };

  it("holds the money before sending, so two activations at once cannot together pass the budget", async () => {
    // Each grant alone fits in what is left; both together do not.
    const each = (await availableBudget(db.pool, client.network.networkId)) * 6n / 10n;
    const both = [await granted(each), await granted(each)];
    const sent = ledger.sent.length;
    const answers = await Promise.all(both.map(({ dana }) => post(dana, "/v1/me/activation")));
    expect(answers.map((a) => a.json().status ?? a.json().error.code).sort()).toEqual(["ACTIVE", "FEE_UNAVAILABLE"]);
    expect(ledger.sent.length).toBe(sent + 1);
    const won = both[answers.findIndex((a) => a.statusCode === 200)]!;
    const rows = await entries(won.grant);
    expect(rows.map((r) => r.entry)).toEqual(["RESERVE", "RELEASE", "SPEND"]);
    expect([rows[0]!.stroops, rows[1]!.stroops]).toEqual([String(each), String(each)]);
    expect(BigInt(rows[2]!.stroops)).toBeLessThan(each);
  });

  it("keeps the money held while the outcome is unknown, and settles it from the ledger when it is known", async () => {
    const { dana, grant } = await granted(5_000_000n);
    const before = await availableBudget(db.pool, client.network.networkId);
    ledger.send = "LOSE_RESPONSE";
    ledger.lookupDown(true);
    expect((await post(dana, "/v1/me/activation")).json().status).toMatch(/UNKNOWN|PENDING/);
    expect((await entries(grant)).map((r) => r.entry)).toEqual(["RESERVE"]);
    expect(await availableBudget(db.pool, client.network.networkId)).toBe(before - 5_000_000n);
    const sent = ledger.sent.length;
    ledger.lookupDown(false);
    ledger.send = "ACCEPT";
    await services.tick();
    expect((await entries(grant)).map((r) => r.entry)).toEqual(["RESERVE", "RELEASE", "SPEND"]);
    expect(ledger.sent.length).toBe(sent);
    expect((await db.pool.query("SELECT state FROM activation_grants WHERE id = $1", [grant])).rows).toEqual([{ state: "USED" }]);
  });

  it("judges no payment it finds unresolved in the relayer's lane", async () => {
    const { dana } = await granted(5_000_000n);
    const p = await begin(alice, toBob());
    await authorise(alice, p.id, p.payload);
    ledger.send = "LOSE_RESPONSE";
    ledger.lookupDown(true);
    expect((await post(alice, `/v1/payment-intents/${p.id}/submit`)).json().state).toBe("UNKNOWN");
    ledger.lookupDown(false);
    ledger.send = "ACCEPT";
    expect((await post(dana, "/v1/me/activation")).json().status).toBe("ACTIVE");
    const { rows } = await db.pool.query("SELECT state, denial_code, effect->'observed' AS observed FROM executions WHERE action_key = $1", [`payment:${p.id}`]);
    expect(rows).toEqual([{ state: "CONFIRMED", denial_code: null, observed: null }]);
    await services.tick();
    expect((await get(alice, `/v1/payment-intents/${p.id}`)).json().state).toBe("CONFIRMED");
    // Give back the extra operation so later tests in this file stay within Alice's daily quota.
    await db.pool.query("UPDATE sponsor_usage SET operations = GREATEST(operations - 1, 0), fee_stroops = GREATEST(fee_stroops - 3000, 0) WHERE scope_id = $1", [`payment:${alice.id}`]);
  });

  it("is created under an operator's grant, used once, and never without one", async () => {
    const { dana, address } = await fresh();
    expect((await get(dana, "/v1/me/activation")).json()).toMatchObject({ status: "NEEDS_PAYER", grant: null });
    const sent = ledger.sent.length;
    expect(refusal(await post(dana, "/v1/me/activation"))[0]).toBe("ACTIVATION_NOT_GRANTED");
    expect(ledger.sent.length).toBe(sent);
    await operate({ pool: db.pool, networkId: client.network.networkId }, ["grant", dana.id, "5000000", "1"]);
    expect((await get(dana, "/v1/me/activation")).json()).toMatchObject({ status: "GRANTED", grant: { source: "TESTNET_BUDGET" } });
    expect((await post(dana, "/v1/me/activation")).json()).toMatchObject({ status: "ACTIVE", address });
    expect((await post(dana, "/v1/me/activation")).json()).toMatchObject({ status: "ACTIVE", address });
    expect(ledger.sent.length).toBe(sent + 1);
    expect((await db.pool.query("SELECT state FROM activation_grants WHERE user_id = $1", [dana.id])).rows).toEqual([{ state: "USED" }]);
  });
});

describe("a payment from a linked wallet", () => {
  interface WalletSigner { address: string; unsignedEntry: string; signatureExpirationLedger: number }
  const signerOf = (payload: Payload) => payload.signers[0]! as unknown as WalletSigner;
  const signed = async (payload: Payload, key: Keypair, entryXdr?: string) => {
    const signer = signerOf(payload);
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(entryXdr ?? signer.unsignedEntry, "base64");
    return { address: signer.address, signedEntry: (await authorizeEntry(entry, key, signer.signatureExpirationLedger, Networks.TESTNET)).toXdr("base64") };
  };
  async function link(who: Member) {
    const wallet = Keypair.random();
    ledger.wallets.add(wallet.publicKey());
    ledger.funded(wallet.publicKey());
    const made = (await post(who, "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET })).json();
    const linked = (await post(who, "/v1/wallets/connect/verify", {
      challengeId: made.challengeId, signature: Buffer.from(wallet.sign(sep53Hash(made.payload))).toString("base64"), networkPassphrase: Networks.TESTNET,
    })).json();
    expect([linked.error, linked.status]).toEqual([undefined, "VERIFIED"]);
    return { wallet, id: linked.id as string, source: { type: "WALLET", walletId: linked.id as string } };
  }
  const authoriseWith = (id: string, signature: unknown) => post(alice, `/v1/payment-intents/${id}/authorizations`, { signatures: [signature] });
  const notSent = async (id: string, sent: number) => {
    expect((await post(alice, `/v1/payment-intents/${id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
  };

  it.each(["USDC", "XLM"] as const)("is signed by the wallet and paid from it in %s", async (asset) => {
    const { wallet, source } = await link(alice);
    const body = toBob({ source, asset, feeMode: asset });
    const p = await begin(alice, body);
    expect(p.payload.signers).toMatchObject([{ type: "WALLET", address: wallet.publicKey() }]);
    expect((await authoriseWith(p.id, await signed(p.payload, wallet))).json().state).toBe("SIGNED");
    expect((await post(alice, `/v1/payment-intents/${p.id}/submit`)).json()).toMatchObject({ state: "CONFIRMED", source: { type: "WALLET", address: wallet.publicKey() } });
    expect(moved(p.id)[0]![0]).toEqual({ token: TOKEN[asset], from: wallet.publicKey(), to: BOB, atoms: body.amountAtoms });
  });

  it("takes no other wallet's ID, key or entry", async () => {
    const { wallet, source } = await link(alice);
    expect(refusal(await post(bob, "/v1/payment-intents", toBob({ source, payee: { type: "ADDRESS", address: ACCOUNT } })))[0]).toBe("RESOURCE_NOT_FOUND");
    const p = await begin(alice, toBob({ source }));
    const sent = ledger.sent.length;
    const other = Keypair.random();
    expect((await authoriseWith(p.id, await signed(p.payload, other))).statusCode).toBeGreaterThanOrEqual(400);
    // The wallet signs a payment to somebody else than the one quoted.
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(signerOf(p.payload).unsignedEntry, "base64");
    const changed = new xdr.SorobanAuthorizationEntry({
      credentials: entry.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: entry.rootInvocation.function, subInvocations: entry.rootInvocation.subInvocations.slice(0, 1) }),
    }).toXdr("base64");
    expect((await authoriseWith(p.id, await signed(p.payload, wallet, changed))).statusCode).toBeGreaterThanOrEqual(400);
    // A member's passkey stands in for no wallet.
    const passkey = alice.device.get(alice.credential.credentialId, challengeOf(signerOf(p.payload).unsignedEntry, [0, 0, 0]));
    expect(refusal(await authoriseWith(p.id, { address: wallet.publicKey(), passkey }))[0]).toBe("REQUEST_INVALID");
    expect((await get(alice, `/v1/payment-intents/${p.id}`)).json().state).toBe("AWAITING_SIGNATURE");
    expect(ledger.sent.length).toBe(sent);
  });

  it("is not approved, and not sent, once the wallet is unlinked or its key no longer enough", async () => {
    const gone = await link(alice);
    const early = await begin(alice, toBob({ source: gone.source }));
    const late = await begin(alice, toBob({ source: gone.source }));
    expect((await authoriseWith(late.id, await signed(late.payload, gone.wallet))).json().state).toBe("SIGNED");
    await call(app, alice, "DELETE", `/v1/me/wallets/${gone.id}`, {});
    const sent = ledger.sent.length;
    expect((await authoriseWith(early.id, await signed(early.payload, gone.wallet))).statusCode).toBeGreaterThanOrEqual(400);
    await notSent(late.id, sent);

    const weak = await link(alice);
    const p = await begin(alice, toBob({ source: weak.source }));
    expect((await authoriseWith(p.id, await signed(p.payload, weak.wallet))).json().state).toBe("SIGNED");
    ledger.powerless.add(weak.wallet.publicKey());
    await notSent(p.id, sent);
  });
});

describe("paying a request", () => {
  const ask = async () => {
    const made = await post(bob, `/v1/people/contacts/${alice.id}/payment-requests`, { assetId: USDC.id, amountAtoms: String(amount++), note: "lunch" });
    expect([made.statusCode, made.json().error]).toEqual([200, undefined]);
    return made.json() as { id: string; amountAtoms: string };
  };
  const start = async (id: string) => {
    const answer = await post(alice, `/v1/payment-requests/${id}/pay`, { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: MAX_FEE });
    expect([answer.statusCode, answer.json().error]).toEqual([200, undefined]);
    const intentId = answer.json().intentId as string;
    await post(alice, `/v1/payment-intents/${intentId}/quote`);
    return intentId;
  };
  const prepare = async (intentId: string) => (await post(alice, `/v1/payment-intents/${intentId}/signing-payload`)).json() as Payload;

  it("marks it paid, with one receipt each", async () => {
    const request = await ask();
    const id = await start(request.id);
    expect((await authorise(alice, id, await prepare(id))).json().state).toBe("SIGNED");
    expect((await post(alice, `/v1/payment-intents/${id}/submit`)).json().state).toBe("CONFIRMED");
    expect((await get(bob, `/v1/payment-requests/${request.id}`)).json()).toMatchObject({ state: "paid" });
  });

  /**
   * The request stops being payable by something no payment route controls: the two are no longer contacts. A request
   * itself cannot be edited, and once an approval exists neither side can call it off.
   */
  const unfriend = () => db.pool.query("DELETE FROM contacts WHERE a = least($1::uuid,$2::uuid) AND b = greatest($1::uuid,$2::uuid)", [alice.id, bob.id]);
  const stateOf = async (id: string) => (await get(bob, `/v1/payment-requests/${id}`)).json().state as string;

  it("is not approved once the requester takes it back, and not sent once it is no longer payable", async () => {
    const before = await ask();
    const first = await start(before.id);
    await post(bob, `/v1/payment-requests/${before.id}/cancel`);
    expect((await post(alice, `/v1/payment-intents/${first}/signing-payload`)).statusCode).toBeGreaterThanOrEqual(400);

    const after = await ask();
    const second = await start(after.id);
    expect((await authorise(alice, second, await prepare(second))).json().state).toBe("SIGNED");
    // An approval exists: nobody can call it off any more.
    expect(refusal(await post(bob, `/v1/payment-requests/${after.id}/cancel`))[0]).toBe("REQUEST_PAYING");
    await unfriend();
    const sent = ledger.sent.length;
    expect((await post(alice, `/v1/payment-intents/${second}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    await contacts(alice, bob);
  });

  it("still follows and records a sent payment when the request stops being payable before it lands, and repairs a lost receipt", async () => {
    const request = await ask();
    const id = await start(request.id);
    expect((await authorise(alice, id, await prepare(id))).json().state).toBe("SIGNED");
    // The node takes the transaction and cannot yet say what became of it.
    ledger.send = "LOSE_RESPONSE";
    ledger.lookupDown(true);
    expect((await post(alice, `/v1/payment-intents/${id}/submit`)).json().state).toBe("UNKNOWN");
    await unfriend();
    ledger.lookupDown(false);
    expect(await services.tick()).toEqual([]);
    expect((await get(alice, `/v1/payment-intents/${id}`)).json().state).toBe("CONFIRMED");
    const receipts = async () => (await db.pool.query("SELECT count(*)::int AS n FROM transfer_receipts WHERE intent_id = $1", [id])).rows[0].n as number;
    expect(await receipts()).toBe(1);
    // Money that moved is never left as a request that was not paid.
    expect(["paid", "attention"]).toContain(await stateOf(request.id));
    await contacts(alice, bob);
    await services.tick();
    expect(await receipts()).toBe(1);
  });

  it("repairs a receipt lost between the confirmation and the report", async () => {
    const request = await ask();
    const id = await start(request.id);
    await authorise(alice, id, await prepare(id));
    // As a process that died right after the engine confirmed: the engine alone, which reports nothing.
    expect((await services.payments.engine.submit(alice.id, id)).state).toBe("CONFIRMED");
    const receipts = async () => (await db.pool.query("SELECT count(*)::int AS n FROM transfer_receipts WHERE intent_id = $1", [id])).rows[0].n as number;
    expect(await receipts()).toBe(0);
    expect(await services.tick()).toEqual([]);
    expect(await receipts()).toBe(1);
    expect(await stateOf(request.id)).toBe("paid");
  });
});

describe("a deposit into a group's vault", () => {
  const groupId = randomUUID();
  const group = async (id: string, vault: boolean) => {
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by, vault, mandate, authority) VALUES ($1,$2,'Savers',$3,$4,$5,$6)",
      [id, createHash("sha256").update(id).digest("hex"), alice.id, ...(vault ? [GROUP.vault, GROUP.mandate, GROUP.authority] : [null, null, null])]);
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE')", [id, alice.id]);
  };
  let shared: FastifyInstance;
  beforeAll(async () => {
    // A server of its own: the wallets linked above used up this member's allowance of attempts on the other.
    shared = app;
    app = await testServer(db.pool, {
      ports: {
        payments: services.payments.port, requests: services.requests.port,
        wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: true }),
      },
    });
    await group(groupId, true);
    await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6)",
      [groupId, [ACCOUNT], TOKEN.USDC, GROUP.mandate, GROUP.authority, GROUP.vault]);
  });
  afterAll(async () => {
    await app.close();
    app = shared;
  });
  const deposit = (over: Record<string, unknown> = {}) => ({
    kind: "GROUP_DEPOSIT", source: { type: "ACCOUNT" }, groupId, asset: "USDC", amountAtoms: String(amount++), feeMode: "USDC", maxFeeAtoms: MAX_FEE, ...over,
  });

  it("is one approval from the member's account, into the vault and nowhere else", async () => {
    const body = deposit();
    const p = await begin(alice, body);
    expect(p.payload.signers).toMatchObject([{ type: "PASSKEY", address: ACCOUNT }]);
    expect(p.payload.signers[0]!.publicKey.challenge).toBe(challengeOf(p.payload.signers[0]!.unsignedEntry, p.payload.signers[0]!.contextRuleIds));
    expect(p.payload.shown.signed).toMatchObject({ action: "deposit" });
    expect((await authorise(alice, p.id, p.payload)).json().state).toBe("SIGNED");
    const done = (await post(alice, `/v1/payment-intents/${p.id}/submit`)).json();
    expect(done).toMatchObject({ kind: "GROUP_DEPOSIT", state: "CONFIRMED", payee: { type: "GROUP", groupId, address: GROUP.vault } });
    expect(moved(p.id)).toEqual([[
      { token: TOKEN.USDC, from: ACCOUNT, to: GROUP.vault, atoms: body.amountAtoms },
      { token: TOKEN.USDC, from: ACCOUNT, to: FEE_TO, atoms: p.fee.atoms },
    ]]);
    const { rows } = await db.pool.query("SELECT terms->'deposit'->>'mandateHash' AS hash FROM payment_intents WHERE id = $1", [p.id]);
    expect(rows).toEqual([{ hash: MANDATE_HASH }]);
  });

  it("is one confirmation from a linked wallet and one approval by the member, and the shares are the member's", async () => {
    // A member keeps only so many wallets, and the tests above linked their share.
    await db.pool.query("UPDATE wallet_bindings SET status = 'REVOKED', capabilities = '{}', revoked_at = now() WHERE user_id = $1 AND kind = 'CLASSIC_G' AND status <> 'REVOKED'", [alice.id]);
    const wallet = Keypair.random();
    ledger.wallets.add(wallet.publicKey());
    ledger.funded(wallet.publicKey());
    const made = (await post(alice, "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET })).json();
    const linked = (await post(alice, "/v1/wallets/connect/verify", {
      challengeId: made.challengeId, signature: Buffer.from(wallet.sign(sep53Hash(made.payload))).toString("base64"), networkPassphrase: Networks.TESTNET,
    })).json();
    const body = deposit({ source: { type: "WALLET", walletId: linked.id } });
    const p = await begin(alice, body);
    const signers = p.payload.signers as unknown as (Signer & { signatureExpirationLedger: number })[];
    const own = signers.find((s) => s.type === "PASSKEY")!;
    const funder = signers.find((s) => s.type === "WALLET")!;
    expect([own.address, funder.address]).toEqual([ACCOUNT, wallet.publicKey()]);
    // One of the two is not enough, nor one of them twice, and neither uses up the member's approval.
    const sent = ledger.sent.length;
    for (const signatures of [[approval(alice, own)], [approval(alice, own), approval(alice, own)]]) {
      expect(refusal(await post(alice, `/v1/payment-intents/${p.id}/authorizations`, { signatures }))).toEqual(["SIGNATURE_INVALID", "SIGNERS"]);
    }
    const sign = async (key: Keypair, network: string, expires = funder.signatureExpirationLedger) =>
      (await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(funder.unsignedEntry, "base64"), key, expires, network)).toXdr("base64");
    // Well formed and wrong: the wallet's own key over another network, another key, another expiry, or no signature.
    for (const wrong of [await sign(wallet, Networks.PUBLIC), await sign(Keypair.random(), Networks.TESTNET),
      await sign(wallet, Networks.TESTNET, funder.signatureExpirationLedger + 1), funder.unsignedEntry]) {
      const signatures = [{ address: funder.address, signedEntry: wrong }, approval(alice, own)];
      expect(refusal(await post(alice, `/v1/payment-intents/${p.id}/authorizations`, { signatures }))).toEqual(["SIGNATURE_INVALID", "WALLET"]);
    }
    // None of those used up the member's approval, so the right pair is still taken.
    const signedEntry = await sign(wallet, Networks.TESTNET);
    const answer = await post(alice, `/v1/payment-intents/${p.id}/authorizations`,
      { signatures: [{ address: funder.address, signedEntry }, approval(alice, own)] });
    expect([answer.json().state, answer.json().error]).toEqual(["SIGNED", undefined]);
    expect(ledger.sent.length).toBe(sent);
    expect((await post(alice, `/v1/payment-intents/${p.id}/submit`)).json().state).toBe("CONFIRMED");
    expect(moved(p.id)[0]).toEqual([
      { token: TOKEN.USDC, from: wallet.publicKey(), to: ACCOUNT, atoms: body.amountAtoms },
      { token: TOKEN.USDC, from: ACCOUNT, to: GROUP.vault, atoms: body.amountAtoms },
      { token: TOKEN.USDC, from: wallet.publicKey(), to: FEE_TO, atoms: p.fee.atoms },
    ]);
  });

  it("is for members of a group with a vault this app deployed, and nobody else", async () => {
    expect(refusal(await post(bob, "/v1/payment-intents", deposit()))[0]).toBe("GROUP_NOT_FOUND");
    const bare = randomUUID();
    await group(bare, false);
    expect(refusal(await post(alice, "/v1/payment-intents", deposit({ groupId: bare })))[0]).toBe("NOT_DEPLOYED");
    // Contracts that run other code than the pinned release.
    const other = composePayments({ ...wiring(), pins: { ...GROUP_PINS, vault: "ee".repeat(32) } });
    await expect(other.payments.port.create(alice.id, randomUUID(), deposit() as never)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    const none = composePayments({ ...wiring(), pins: null });
    await expect(none.payments.port.create(alice.id, randomUUID(), deposit() as never)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    // The vault is not somewhere a payment can be sent by address.
    const byAddress = await post(alice, "/v1/payment-intents", toBob({ payee: { type: "ADDRESS", address: GROUP.vault } }));
    const refused = byAddress.json().error ? byAddress : await post(alice, `/v1/payment-intents/${byAddress.json().id}/quote`);
    expect(refusal(refused)[0]).toBe("PAYMENT_NOT_POSSIBLE");
  });

  it("is not sent once the member has left the group", async () => {
    const p = await begin(alice, deposit());
    expect((await authorise(alice, p.id, p.payload)).json().state).toBe("SIGNED");
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, alice.id]);
    const sent = ledger.sent.length;
    expect((await post(alice, `/v1/payment-intents/${p.id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    await db.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = $2", [groupId, alice.id]);
  });

  it("cannot be approved once the member has left the group", async () => {
    const p = await begin(alice, deposit());
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, alice.id]);
    expect((await authorise(alice, p.id, p.payload)).json().state).not.toBe("SIGNED");
    const { rows } = await db.pool.query(
      "SELECT i.state, a.signed_entries FROM payment_intents i JOIN payment_authorisations a ON a.intent_id = i.id WHERE i.id = $1", [p.id]);
    expect(rows).toEqual([{ state: "AWAITING_SIGNATURE", signed_entries: null }]);
    await db.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = $2", [groupId, alice.id]);
    // Given back, so that nothing of it is left waiting for the tests that follow.
    expect((await post(alice, `/v1/payment-intents/${p.id}/cancel`)).json().state).toBe("CANCELLED");
  });
});

describe("another service's say over a payment", () => {
  const lines: string[] = [];
  let refuse = false;
  let told = 0;
  let passes = 0;
  let hooked: PaymentServices;
  let plain: FastifyInstance;
  let withHook: FastifyInstance;
  beforeAll(async () => {
    plain = app;
    hooked = composePayments({ ...wiring(), log: (line) => lines.push(line) });
    hooked.attach({
      async assertMayApprove() { if (refuse) throw new Refusal("REQUEST_NOT_PAYABLE"); },
      async ended() { told++; throw new Refusal("RECEIPT_CONFLICT", { field: "what it was for" }); },
      async tick() { passes++; return []; },
    });
    withHook = await testServer(db.pool, { ports: { payments: hooked.payments.port, requests: hooked.requests.port } });
    app = withHook;
  });
  afterAll(async () => { app = plain; await withHook.close(); });
  beforeEach(() => { refuse = false; app = withHook; });

  const signedOne = async (key?: string) => {
    let id: string;
    if (key) {
      id = (await hooked.payments.createAs(alice.id, key, toBob() as never)).id;
      await post(alice, `/v1/payment-intents/${id}/quote`);
    } else id = (await post(alice, "/v1/payment-intents", toBob())).json().id;
    if (!key) await post(alice, `/v1/payment-intents/${id}/quote`);
    const payload = (await post(alice, `/v1/payment-intents/${id}/signing-payload`)).json() as Payload;
    expect((await authorise(alice, id, payload)).json().state).toBe("SIGNED");
    return id;
  };

  it("stops the send when it refuses", async () => {
    const id = await signedOne();
    refuse = true;
    const sent = ledger.sent.length;
    expect((await post(alice, `/v1/payment-intents/${id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
  });

  it("is told of an ended payment, its failure is logged by code alone, and the pass runs it again", async () => {
    const id = await signedOne();
    expect((await post(alice, `/v1/payment-intents/${id}/submit`)).json().state).toBe("CONFIRMED");
    expect(told).toBeGreaterThan(0);
    expect(lines).toContain("payment hook failed: RECEIPT_CONFLICT");
    expect(lines.join()).not.toContain("what it was for");
    expect((await db.pool.query("SELECT count(*)::int AS n FROM transfer_receipts WHERE intent_id = $1", [id])).rows[0].n).toBe(1);
    await hooked.tick();
    expect(passes).toBe(1);
  });

  it("refuses an invoice's payment at create, approval and send without invoices, and still finds one already sent", async () => {
    const key = () => `iv.${randomUUID()}`;
    await expect(services.payments.createAs(alice.id, key(), toBob() as never)).rejects.toMatchObject({ code: "REQUEST_NOT_PAYABLE" });
    await expect(hooked.payments.port.create(alice.id, key(), toBob() as never)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID" });

    const unapproved = (await hooked.payments.createAs(alice.id, key(), toBob() as never)).id;
    await post(alice, `/v1/payment-intents/${unapproved}/quote`);
    const unsent = await signedOne(key());
    const lost = await signedOne(key());
    ledger.send = "LOSE_RESPONSE";
    ledger.lookupDown(true);
    expect((await post(alice, `/v1/payment-intents/${lost}/submit`)).json().state).toBe("UNKNOWN");
    ledger.lookupDown(false);
    ledger.send = "ACCEPT";

    app = plain;
    const sent = ledger.sent.length;
    expect(refusal(await post(alice, `/v1/payment-intents/${unapproved}/signing-payload`))[0]).toBe("REQUEST_NOT_PAYABLE");
    expect((await post(alice, `/v1/payment-intents/${unsent}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    expect((await get(alice, `/v1/payment-intents/${lost}`)).json().state).toBe("CONFIRMED");
  });
});

describe("the size of a body", () => {
  it("is bounded before any schema, on old routes too", async () => {
    const group = (await post(alice, "/v1/groups", { name: "Bounds" })).json().id as string;
    let value: unknown = 1;
    for (let i = 0; i < 5000; i++) value = [value];
    const answer = await post(alice, `/v1/groups/${group}/preferences/confirm`, { revision: 1, edits: { objective: { status: "set", value, unit: "text", sourceMessageIds: [] } } });
    expect([answer.statusCode, answer.json().error.code]).toEqual([400, "REQUEST_INVALID"]);
    expect((await post(alice, "/v1/groups", { name: "x", extra: Array(65).fill(1) })).json().error.code).toBe("REQUEST_INVALID");
  });
});

describe("an intent ID chosen by another service", () => {
  const id = createHash("sha256").update("an invoice").digest("hex");
  const byBob = () => toBob({ payee: { type: "ADDRESS", address: ACCOUNT } });

  it("is used, repeats as itself, and is nobody else's to take or to read", async () => {
    const body = toBob();
    const key = randomUUID();
    expect((await services.payments.createAs(alice.id, key, body as never, id)).id).toBe(id);
    expect((await services.payments.createAs(alice.id, key, body as never, id)).id).toBe(id);
    const conflict = { code: "IDEMPOTENCY_CONFLICT" };
    // The same ID under another key, and another ID under the same key.
    await expect(services.payments.createAs(alice.id, randomUUID(), toBob() as never, id)).rejects.toMatchObject(conflict);
    await expect(services.payments.createAs(alice.id, key, body as never, "ab".repeat(32))).rejects.toMatchObject(conflict);
    const taken = services.payments.createAs(bob.id, randomUUID(), byBob() as never, id);
    await expect(taken).rejects.toMatchObject(conflict);
    await expect(taken).rejects.not.toHaveProperty("detail.intentId");
    await expect(services.payments.engine.create(bob.id, randomUUID(), (await services.payments.engine.get(alice.id, id)).terms, id)).rejects.toMatchObject(conflict);
    expect((await get(bob, `/v1/payment-intents/${id}`)).statusCode).toBe(404);
    for (const bad of ["AB".repeat(32), "ab", `${"ab".repeat(32)}\n`]) {
      await expect(services.payments.createAs(alice.id, randomUUID(), toBob() as never, bad)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID" });
    }
  });

  it("is never taken from a request", async () => {
    for (const extra of [{ intentId: "cd".repeat(32) }, { id: "cd".repeat(32) }]) {
      expect(refusal(await post(alice, "/v1/payment-intents", toBob(extra)))[0]).toBe("REQUEST_INVALID");
    }
    expect((await db.pool.query("SELECT 1 FROM payment_intents WHERE id = $1", ["cd".repeat(32)])).rowCount).toBe(0);
  });
});

describe("what a second device can pick up", () => {
  const list = async (who: Actor, query = "") => (await get(who, `/v1/open-intents${query}`)).json() as { intents: { kind: string; id: string; state: string; flags: string[]; groupId: string | null }[]; next: string | null };
  const funding = async (user: string, group: string, over: { state?: string; flags?: string[]; expires?: string; progress?: object } = {}) => {
    const id = createHash("sha256").update(randomUUID()).digest("hex");
    await db.pool.query(
      `INSERT INTO deposit_intents (id, group_id, user_id, route, expected_atoms, min_shares, mandate_hash, state, flags, body, expires_at, credit_tx)
       VALUES ($1,$2,$3,'NATIVE',1,1,$4,$5,$6,$7,now() + $8::interval,$9)`,
      [id, group, user, "ab".repeat(32), over.state ?? "CREATED", over.flags ?? [], JSON.stringify({ intent: {}, progress: over.progress ?? {} }),
        over.expires ?? "1 hour", over.state === "CREDITED" ? id : null]);
    return id;
  };

  it("lists the member's own unfinished payments and deposits by reference, in pages, and nothing of anybody else's", async () => {
    const dave = await register("Dave", contractAt("dave"));
    const group = (await post(dave, "/v1/groups", { name: "Open" })).json().id as string;
    await contacts(dave, bob);
    const draft = (await post(dave, "/v1/payment-intents", toBob())).json().id as string;
    const cancelled = (await post(dave, "/v1/payment-intents", toBob())).json().id as string;
    await post(dave, `/v1/payment-intents/${cancelled}/cancel`);
    const pending = await funding(dave.id, group);
    const moved = await funding(dave.id, group, { state: "SOURCE_SUBMITTED", expires: "-9 days" });
    const burned = await funding(dave.id, group, { expires: "-9 days", progress: { burnIssuedAt: 1 } });
    const held = await funding(dave.id, group, { flags: ["QUARANTINED"], expires: "-9 days" });
    await funding(dave.id, group, { state: "CREDITED" });
    await funding(dave.id, group, { expires: "-9 days" });
    await funding(dave.id, group, { progress: { recoveredTx: "cd".repeat(32) } });
    await funding(dave.id, group, { flags: ["FAILED_PRE_BURN"] });
    const theirs = await funding(bob.id, group);
    // A swap is a row of the same table, and is named as one so that it is opened at its own route.
    const swap = "5a".repeat(32);
    await db.pool.query(
      `INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state)
       SELECT $2, user_id, network_id, $3, jsonb_set(terms, '{kind}', '"SWAP"'), $2, $2, 'DRAFT' FROM payment_intents WHERE id = $1`,
      [draft, swap, randomUUID()]);
    const elsewhere = (await post(bob, "/v1/groups", { name: "Not Dave's" })).json().id as string;
    const left = await funding(dave.id, elsewhere);

    const all = await list(dave);
    expect(all.next).toBeNull();
    expect(all.intents.map((i) => i.id)).toEqual([draft, swap, pending, moved, burned, held, left].sort().reverse());
    expect(all.intents.find((i) => i.id === swap)).toMatchObject({ kind: "SWAP" });
    // A group the member is not in is not named, though their deposit still is.
    expect(all.intents.find((i) => i.id === left)).toMatchObject({ groupId: null });
    expect(all.intents.find((i) => i.id === draft)).toEqual({ kind: "PAYMENT", id: draft, state: "DRAFT", flags: [], groupId: null });
    expect(all.intents.find((i) => i.id === held)).toEqual({ kind: "FUNDING_DEPOSIT", id: held, state: "CREATED", flags: ["QUARANTINED"], groupId: group });

    const seen: string[] = [];
    for (let before: string | null = null, first = true; first || before; first = false) {
      const page: Awaited<ReturnType<typeof list>> = await list(dave, `?limit=2${before ? `&before=${before}` : ""}`);
      expect(page.intents.length).toBeLessThanOrEqual(2);
      seen.push(...page.intents.map((i) => i.id));
      before = page.next;
    }
    expect(seen).toEqual(all.intents.map((i) => i.id));

    const bobs = (await list(bob, "?limit=100")).intents.map((i) => i.id);
    expect(bobs).toContain(theirs);
    for (const i of all.intents) expect(bobs).not.toContain(i.id);
    // Another member's ID as a cursor only positions the reader's own list.
    for (const i of (await list(bob, `?before=${"f".repeat(64)}`)).intents) expect(seen).not.toContain(i.id);
    expect((await list(carol)).intents).toEqual([]);
    for (const bad of ["?limit=101", "?limit=0", "?before=1%20OR%201", `?userId=${bob.id}`]) {
      expect((await get(dave, `/v1/open-intents${bad}`)).json().error.code).toBe("REQUEST_INVALID");
    }
  });
});

describe("a payee who stops being one", () => {
  let n = 0;
  // Last in the file: the tests above have used up what may be paid for Alice in a day. This database is the file's own.
  beforeAll(async () => { await db.pool.query("DELETE FROM sponsor_usage"); });
  /** A contact of Alice's with an account of their own, new for each test. */
  const friend = async () => {
    const who = await register(`Payee ${++n}`, contractAt(`payee-${n}`));
    await contacts(alice, who);
    return who;
  };
  const to = (who: Member) => toBob({ payee: { type: "PERSON", personId: who.id } });
  const view = async (id: string) => (await get(alice, `/v1/payment-intents/${id}`)).json();
  const receiptsOf = async (id: string) => (await db.pool.query("SELECT * FROM transfer_receipts WHERE intent_id = $1", [id])).rows;

  it.each(["removal", "block"] as const)("takes no new payment after a %s, sends nothing already approved, and leaves what was paid as it was", async (end) => {
    const erin = await friend();
    const settled = await pay(alice, to(erin));
    expect(settled.sent.state).toBe("CONFIRMED");
    const before = [await view(settled.id), await receiptsOf(settled.id)];
    expect(before[1]).toHaveLength(1);
    const quoted = await begin(alice, to(erin));
    const signed = await begin(alice, to(erin));
    expect((await authorise(alice, signed.id, signed.payload)).json().state).toBe("SIGNED");

    const ended = end === "removal"
      ? await call(app, erin, "DELETE", `/v1/people/contacts/${alice.id}`, {})
      : await post(erin, `/v1/people/blocks/${alice.id}`);
    expect(ended.statusCode).toBe(200);

    const sent = ledger.sent.length;
    expect(refusal(await post(alice, "/v1/payment-intents", to(erin)))[0]).toBe("RESOURCE_NOT_FOUND");
    expect((await authorise(alice, quoted.id, quoted.payload)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await post(alice, `/v1/payment-intents/${signed.id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    expect(await view(quoted.id)).toMatchObject({ state: "CANCELLED", reason: "RECIPIENT_CHANGED" });
    expect([await view(settled.id), await receiptsOf(settled.id)]).toEqual(before);
  });

  it("never redirects a payment when the receiving address changes, and a new one is quoted and approved again", async () => {
    const erin = await friend();
    const quoted = await begin(alice, to(erin));
    const signed = await begin(alice, to(erin));
    expect((await authorise(alice, signed.id, signed.payload)).json().state).toBe("SIGNED");
    const old = (await view(quoted.id)).payee.address;
    const moved = contractAt(`payee-${n}-moved`);
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [erin.id, moved]);

    const sent = ledger.sent.length;
    expect((await authorise(alice, quoted.id, quoted.payload)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await post(alice, `/v1/payment-intents/${signed.id}/submit`)).json().state).not.toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent);
    for (const p of [quoted, signed]) expect((await view(p.id)).payee.address).toBe(old);
    expect(await view(quoted.id)).toMatchObject({ state: "CANCELLED", reason: "RECIPIENT_CHANGED,RECIPIENT_NOT_ACTIVATED" });

    const again = (await post(alice, "/v1/payment-intents", to(erin))).json();
    expect([again.state, again.payee.address, again.fee]).toEqual(["DRAFT", moved, null]);
  });

  it("takes nothing toward a payee who is not activated, and says who can pay their activation", async () => {
    const fay = await register("Fay", null);
    await contacts(alice, fay);
    const sent = ledger.sent.length;
    const rows = async () => (await db.pool.query("SELECT count(*)::int AS n FROM payment_intents")).rows[0].n;
    const had = await rows();
    expect(refusal(await post(alice, "/v1/payment-intents", to(fay)))[0]).toBe("RECIPIENT_NOT_ACTIVATED");
    expect([await rows(), ledger.sent.length]).toEqual([had, sent]);
    // Nobody pays it for them unasked: a grant, or their own first payment.
    expect((await get(fay, "/v1/me/activation")).json()).toMatchObject({ status: "NEEDS_PAYER", grant: null, payWithFirstPayment: true });
  });
});

describe("a payment open in several tabs", () => {
  /** Tabs ask what to sign at the same moment, and any one of them then approves what it was given. */
  it("can be approved from any of them, however their requests crossed", async () => {
    // Run last: the tests before it use up the member's daily share of the sponsor.
    await db.pool.query("DELETE FROM sponsor_usage");
    for (let round = 0; round < 8; round++) {
      const id = (await post(alice, "/v1/payment-intents", toBob({ asset: "XLM", feeMode: "XLM" }))).json().id as string;
      expect((await post(alice, `/v1/payment-intents/${id}/quote`)).json().state).toBe("QUOTED");
      const asked = await Promise.all([1, 2, 3].map(() => post(alice, `/v1/payment-intents/${id}/signing-payload`)));
      expect(asked.map((a) => [a.statusCode, a.json().error?.code])).toEqual([[200, undefined], [200, undefined], [200, undefined]]);
      const done = await authorise(alice, id, asked[round % 3]!.json() as Payload);
      expect([done.statusCode, done.json().error?.code]).toEqual([200, undefined]);
      await post(alice, `/v1/payment-intents/${id}/submit`);
    }
  });

  /** The write of a tab that asked earlier arrives after a later one's. */
  it("never goes back to an approval whose challenge has been replaced", async () => {
    await db.pool.query("DELETE FROM sponsor_usage");
    const p = await begin(alice, toBob({ asset: "XLM", feeMode: "XLM" }));
    const stored = async () => (await db.pool.query<{ signer: string; approval: EntryApproval }>(
      "SELECT signer, approval FROM payment_entry_approvals WHERE intent_id = $1", [p.id])).rows[0]!;
    const earlier = await stored();
    await post(alice, `/v1/payment-intents/${p.id}/signing-payload`);
    const later = await stored();
    expect(later.approval.challengeId).not.toBe(earlier.approval.challengeId);
    await keepEntryApproval(db.pool, p.id, earlier.signer, earlier.approval);
    expect((await stored()).approval.challengeId).toBe(later.approval.challengeId);
    const done = await authorise(alice, p.id, p.payload);
    expect([done.statusCode, done.json().error?.code]).toEqual([200, undefined]);
  });
});
