/**
 * LOCAL_UNIT. Which of a member's two passkeys a payment asks for, through the real server, identity service and
 * database. The chain is a fixture and the passkeys are software ones, so nothing here is evidence of anything on a
 * network.
 */
import { createHash, randomBytes } from "node:crypto";
import { Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { composePayments, type PaymentServices } from "../src/payments/compose.ts";
import { call, ORIGIN, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, GROUP_PINS, PaymentLedger, ROUTER, ROUTER_WASM } from "./payments-ledger.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const BOB = contractAt("bob");

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new PaymentLedger();
const client = ledger.client();
let services: PaymentServices;
let app: FastifyInstance;

interface Passkey { device: SoftwareAuthenticator; credential: Credential }
let owner: Passkey;
let backup: Passkey;
let alice: string;
let bob: string;
let bobs: Passkey;

const identity = () => createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });

async function register(name: string): Promise<Passkey & { userId: string }> {
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity().challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity().verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  return { userId: session.user.id, device, credential: (await listCredentials(db.pool, session.user.id))[0]! };
}

const token = (cookie: string): Actor => ({ id: alice, token: cookie });
/** A sign-in with that passkey, through the two routes a browser uses. */
async function signIn(key: Passkey, extra: Record<string, unknown> = {}): Promise<Actor> {
  const challenge = await call(app, null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
  const assertion = key.device.get(key.credential.credentialId, challenge.json().publicKey.challenge);
  const verified = await call(app, null, "POST", "/v1/auth/verify", { challengeId: challenge.json().challengeId, credential: { type: "ASSERTION", ...assertion }, ...extra });
  expect([verified.statusCode, verified.json().error]).toEqual([200, undefined]);
  return token(/sync_session=([^;]+)/.exec(String(verified.headers["set-cookie"]))![1]!);
}
/** A session no passkey opened, as an emailed code or an outside wallet gives. */
async function otherSession(method: "EMAIL" | "WALLET"): Promise<Actor> {
  const value = randomBytes(32).toString("base64url");
  await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1, $2, now() + interval '1 hour', $3)",
    [createHash("sha256").update(value).digest("hex"), alice, method]);
  return token(value);
}
const kept = async (actor: Actor) => (await db.pool.query<{ credential_id: string | null }>(
  "SELECT credential_id FROM sessions WHERE token_hash = $1", [createHash("sha256").update(actor.token).digest("hex")])).rows[0]!.credential_id;

const bothRules = () => ({ rules: [ruleFor(0, owner.credential), ruleFor(1, backup.credential)] });

beforeAll(async () => {
  db = await temporaryDatabase();
  services = composePayments({
    pool: db.pool, client, relyingParty, pins: GROUP_PINS, poll: { attempts: 2, intervalMs: 1 },
    options: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  app = await testServer(db.pool, { ports: { identity: identity(), payments: services.payments.port } });

  const first = await register("Alice");
  const second = await register("Alice's phone");
  const other = await register("Bob");
  alice = first.userId;
  bob = other.userId;
  owner = first;
  bobs = other;
  // The phone's passkey becomes Alice's second one, as an approved and added recovery passkey is.
  await db.pool.query("UPDATE sessions SET credential_id = NULL WHERE user_id = $1", [second.userId]);
  await db.pool.query("UPDATE credentials SET user_id = $1, role = 'RECOVERY', approved_by = $2 WHERE credential_id = $3",
    [alice, owner.credential.credentialId, second.credential.credentialId]);
  backup = { device: second.device, credential: (await listCredentials(db.pool, alice)).find((c) => c.role === "RECOVERY")! };
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [alice, ACCOUNT]);
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [bob, BOB]);
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice, bob]);
  ledger.spec = bothRules();
  ledger.funded(ACCOUNT);
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  ledger.lookupDown(false);
  ledger.spec = bothRules();
  await db.pool.query("UPDATE credentials SET revoked_at = NULL WHERE user_id = $1", [alice]);
});

interface Signer { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string; publicKey: { challenge: string; allowCredentials: { id: string }[] } }
const post = (actor: Actor, url: string, body: unknown = {}, headers?: Record<string, string>) => call(app, actor, "POST", url, body, headers);
const get = (actor: Actor, url: string) => call(app, actor, "GET", url);
const refusal = (r: { json: () => { error?: { code: string; field?: string } } }) => [r.json().error?.code, r.json().error?.field];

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

let amount = 10_000_000;
/** A payment of its own amount, quoted. */
async function quoted(who: Actor): Promise<string> {
  const created = await post(who, "/v1/payment-intents", {
    kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob }, asset: "USDC", amountAtoms: String(amount++),
    feeMode: "USDC", maxFeeAtoms: "10000000",
  });
  const id = created.json().id as string;
  expect((await post(who, `/v1/payment-intents/${id}/quote`)).json().state).toBe("QUOTED");
  return id;
}
const prepare = (who: Actor, id: string, body: Record<string, unknown> = {}) => post(who, `/v1/payment-intents/${id}/signing-payload`, body);
async function asked(who: Actor, id: string, body: Record<string, unknown> = {}): Promise<Signer> {
  const reply = await prepare(who, id, body);
  expect([reply.statusCode, reply.json().error]).toEqual([200, undefined]);
  return reply.json().signers[0] as Signer;
}
const answer = (key: Passkey, signer: Signer, fault: Record<string, unknown> = {}) =>
  ({ address: signer.address, passkey: key.device.get(key.credential.credentialId, challengeOf(signer.unsignedEntry, signer.contextRuleIds), fault) });
const authorise = (who: Actor, id: string, ...signatures: unknown[]) => post(who, `/v1/payment-intents/${id}/authorizations`, { signatures });
const submit = async (who: Actor, id: string) => (await post(who, `/v1/payment-intents/${id}/submit`)).json();

/** The request names exactly this passkey and the rule of it on the ledger. */
function namesOnly(signer: Signer, key: Passkey, rule: number) {
  expect([signer.credentialId, signer.contextRuleIds.every((id) => id === rule), signer.publicKey.allowCredentials.map((c) => c.id)])
    .toEqual([key.credential.credentialId, true, [key.credential.credentialId]]);
  expect(signer.publicKey.challenge).toBe(challengeOf(signer.unsignedEntry, signer.contextRuleIds));
}

async function pays(who: Actor, key: Passkey, rule: number, body: Record<string, unknown> = {}) {
  const id = await quoted(who);
  const signer = await asked(who, id, body);
  namesOnly(signer, key, rule);
  expect((await authorise(who, id, answer(key, signer))).json().state).toBe("SIGNED");
  expect((await submit(who, id)).state).toBe("CONFIRMED");
  return id;
}

describe("which passkey is asked for", () => {
  it("is the one the session signed in with, and the payment goes through on that passkey's rule alone", async () => {
    const onPhone = await signIn(backup);
    const onComputer = await signIn(owner);
    expect([await kept(onPhone), await kept(onComputer)]).toEqual([backup.credential.credentialId, owner.credential.credentialId]);
    await pays(onPhone, backup, 1);
    await pays(onComputer, owner, 0);
  });

  it("is the owner passkey for a session no passkey opened, which keeps none and can be given none", async () => {
    for (const method of ["EMAIL", "WALLET"] as const) {
      const session = await otherSession(method);
      const id = await quoted(session);
      namesOnly(await asked(session, id), owner, 0);
      expect(await kept(session)).toBeNull();
      await expect(db.pool.query("UPDATE sessions SET credential_id = $1 WHERE method = $2", [backup.credential.credentialId, method])).rejects.toThrow(/sessions_credential_by_passkey/);
      // Nothing signs without the passkey itself.
      expect((await authorise(session, id)).statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("is not taken from anything a request says about the session", async () => {
    const challenge = await call(app, null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    const assertion = owner.device.get(owner.credential.credentialId, challenge.json().publicKey.challenge);
    const verified = await call(app, null, "POST", "/v1/auth/verify",
      { challengeId: challenge.json().challengeId, credential: { type: "ASSERTION", ...assertion }, credentialId: backup.credential.credentialId });
    expect(verified.statusCode).toBe(400);
    const session = await signIn(owner);
    const id = await quoted(session);
    // A choice for one request changes that request, never what the session is.
    namesOnly(await asked(session, id, { credentialId: backup.credential.credentialId }), backup, 1);
    expect(await kept(session)).toBe(owner.credential.credentialId);
    namesOnly(await asked(session, id), owner, 0);
  });

  it("can be the other one by choice, both ways", async () => {
    const session = await signIn(owner);
    await pays(session, backup, 1, { credentialId: backup.credential.credentialId });
    await pays(await signIn(backup), owner, 0, { credentialId: owner.credential.credentialId });
  });

  it("is each session's own: another sign-in does not inherit it", async () => {
    const onPhone = await signIn(backup);
    const later = await signIn(owner);
    namesOnly(await asked(onPhone, await quoted(onPhone)), backup, 1);
    namesOnly(await asked(later, await quoted(later)), owner, 0);
  });

  it("falls back when the session's passkey cannot sign, and uses a recovery passkey when no owner one is left", async () => {
    const onPhone = await signIn(backup);
    ledger.spec = { rules: [ruleFor(0, owner.credential)] };
    namesOnly(await asked(onPhone, await quoted(onPhone)), owner, 0);
    // The owner passkey is gone from the account and from the list: the recovery one is what is left.
    ledger.spec = { rules: [ruleFor(0, backup.credential)] };
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE credential_id = $1", [owner.credential.credentialId]);
    await pays(await otherSession("EMAIL"), backup, 0);
    await pays(onPhone, backup, 0);
  });
});

describe("a choice that cannot sign", () => {
  it("is refused in one and the same way, whatever is wrong with it", async () => {
    const session = await signIn(owner);
    const id = await quoted(session);
    const refused: unknown[] = [];
    const tryOne = async (credentialId: string) => {
      const reply = await prepare(session, id, { credentialId });
      refused.push([reply.statusCode, ...refusal(reply)]);
    };
    await tryOne(randomBytes(20).toString("base64url"));
    await tryOne(bobs.credential.credentialId);
    // Revoked here, though the ledger still has its rule.
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE credential_id = $1", [backup.credential.credentialId]);
    await tryOne(backup.credential.credentialId);
    // Added but not yet on the ledger: pending, and then active with no rule.
    ledger.spec = { rules: [ruleFor(0, owner.credential)] };
    await tryOne(backup.credential.credentialId);
    await db.pool.query("UPDATE credentials SET revoked_at = NULL WHERE credential_id = $1", [backup.credential.credentialId]);
    await tryOne(backup.credential.credentialId);
    expect(new Set(refused.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(refused[0]).toEqual([400, "SIGNATURE_INVALID", undefined]);
  });
});

describe("what signs a prepared request", () => {
  /** A fresh request for the backup, asked for in a session opened with the owner passkey. */
  const forBackup = async (session: Actor, id: string) => asked(session, id, { credentialId: backup.credential.credentialId });
  const state = async (session: Actor, id: string) => (await get(session, `/v1/payment-intents/${id}`)).json().state as string;

  it("is the passkey it was prepared for, over exactly its digest: any other answer signs nothing", async () => {
    const session = await signIn(owner);
    const id = await quoted(session);
    const wrong: ((signer: Signer) => unknown)[] = [
      // The owner passkey as itself, then claiming to be the backup.
      (signer) => answer(owner, signer),
      (signer) => { const given = answer(owner, signer); return { ...given, passkey: { ...given.passkey, credentialId: backup.credential.credentialId } }; },
      // The right passkey over another digest.
      (signer) => answer(backup, { ...signer, contextRuleIds: signer.contextRuleIds.map(() => 0) }),
    ];
    for (const made of wrong) {
      // A wrong answer ends that request, so each gets its own.
      expect((await authorise(session, id, made(await forBackup(session, id)))).statusCode).toBeGreaterThanOrEqual(400);
      expect(await state(session, id)).toBe("AWAITING_SIGNATURE");
    }
  });

  it("is taken once, and never with a counter that has gone backwards", async () => {
    const session = await signIn(owner);
    const id = await quoted(session);
    const good = answer(backup, await forBackup(session, id));
    expect((await authorise(session, id, good)).json().state).toBe("SIGNED");
    expect((await authorise(session, id, good)).statusCode).toBeGreaterThanOrEqual(400);

    const next = await quoted(session);
    await forBackup(session, next);
    // Replaying the earlier answer.
    expect((await authorise(session, next, good)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await authorise(session, next, answer(backup, await forBackup(session, next), { counter: 1 }))).statusCode).toBeGreaterThanOrEqual(400);
    expect(await state(session, next)).toBe("AWAITING_SIGNATURE");
  });

  it("is checked again when the signature arrives: revoked or off the account is not taken", async () => {
    const onPhone = await signIn(backup);
    const id = await quoted(onPhone);
    const sent = ledger.sent.length;
    const revoked = (at: string) => db.pool.query(`UPDATE credentials SET revoked_at = ${at} WHERE credential_id = $1`, [backup.credential.credentialId]);
    const refusedAfter = async (change: () => Promise<unknown>) => {
      await revoked("NULL");
      ledger.spec = bothRules();
      const good = answer(backup, await asked(onPhone, id));
      await change();
      const reply = await authorise(onPhone, id, good);
      expect([reply.statusCode, refusal(reply)[0]]).toEqual([400, "SIGNATURE_INVALID"]);
    };
    await refusedAfter(() => revoked("now()"));
    await refusedAfter(async () => { ledger.spec = { rules: [ruleFor(0, owner.credential)] }; });
    // The same passkey under another rule number is not what was signed either.
    await refusedAfter(async () => { ledger.spec = { rules: [ruleFor(0, backup.credential), ruleFor(1, owner.credential)] }; });
    expect(await state(onPhone, id)).toBe("AWAITING_SIGNATURE");
    expect(ledger.sent.length).toBe(sent);

    // A read that answers nothing is its own refusal, and uses nothing up: the same answer is good once it can be read.
    await revoked("NULL");
    ledger.spec = bothRules();
    const good = answer(backup, await asked(onPhone, id));
    ledger.spec = { rules: [] };
    const unread = await authorise(onPhone, id, good);
    expect([unread.statusCode, refusal(unread)[0]]).toEqual([503, "READ_UNAVAILABLE"]);
    ledger.spec = bothRules();
    expect((await authorise(onPhone, id, good)).json().state).toBe("SIGNED");
  });

  it("is only the newest request when two tabs chose different passkeys, and the payment is sent once", async () => {
    const session = await signIn(owner);
    const id = await quoted(session);
    const first = await asked(session, id);
    const second = await forBackup(session, id);
    const sent = ledger.sent.length;
    expect((await authorise(session, id, answer(backup, second))).json().state).toBe("SIGNED");
    expect((await authorise(session, id, answer(owner, first))).statusCode).toBeGreaterThanOrEqual(400);
    await Promise.all([submit(session, id), submit(session, id)]);
    expect((await submit(session, id)).state).toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent + 1);
    expect([...ledger.receipts.keys()].filter((key) => key.endsWith(`:${id}`))).toHaveLength(1);
  });

  it("is never two, however two tabs race", async () => {
    const session = await signIn(owner);
    const id = await quoted(session);
    const first = await asked(session, id);
    const second = await forBackup(session, id);
    const sent = ledger.sent.length;
    const both = await Promise.all([authorise(session, id, answer(owner, first)), authorise(session, id, answer(backup, second))]);
    expect(both.filter((r) => r.json().state === "SIGNED").length).toBeLessThanOrEqual(1);
    // The older tab's answer never counts. Where it ended the newer request, that one is asked again.
    if (!both.some((r) => r.json().state === "SIGNED")) {
      expect((await authorise(session, id, answer(backup, await forBackup(session, id)))).json().state).toBe("SIGNED");
    }
    await Promise.all([submit(session, id), submit(session, id)]);
    expect((await submit(session, id)).state).toBe("CONFIRMED");
    expect(ledger.sent.length).toBe(sent + 1);
  });
});
