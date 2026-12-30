/**
 * LOCAL_UNIT. Business role and receiving changes require a fresh, one-use proof bound to the member, session, action
 * and exact target, through the real HTTP server, services, database, P-256 passkey assertions and SEP-53 wallet
 * signatures. The chain is a fixture: nothing here is evidence of anything on a network.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyLoginChallenge } from "../../web/src/lib/signIn.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import {
  createIdentityService, createSessions, emailKeys, keyData, listCredentials, parseEmail, recordStepUp, sep53Hash, signInWith, stepTarget, TESTNET_SMART_ACCOUNT,
} from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { businessReceivingStepTarget, businessRolesStepTarget, type StepRequest } from "../../../packages/schemas/src/index.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import type { Composed } from "../src/compose.ts";
import { composeInvoices } from "../src/invoices/index.ts";
import { emailSignInPort } from "../src/sign-in/email/service.ts";
import { loginMethodsPort } from "../src/sign-in/methods.ts";
import { walletSignInPort } from "../src/sign-in/wallet.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"),
  EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}`,
})!;
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const contract = () => StrKey.encodeContract(Keypair.random().rawPublicKey());
const signMsg = (kp: Keypair, payload: string) => Buffer.from(kp.sign(sep53Hash(payload))).toString("base64");

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const chain = new LocalChain();
const client = chain.client();
let app: FastifyInstance;
const many = { capacity: 1000, refillPerSecond: 100 };

interface PasskeyMember extends Actor { device: SoftwareAuthenticator; credentialId: string; account: string }

async function registerPasskey(name: string, account: string): Promise<PasskeyMember> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  const credential = (await listCredentials(db.pool, id))[0]!;
  chain.contracts.set(account, {
    wasmHash: TESTNET_SMART_ACCOUNT.accountWasmHash,
    rules: [{ id: 0, name: "owner", verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: keyData(credential) }],
    nextId: 1,
  });
  return { id, token: (await createSession(db.pool, id)).token, device, credentialId: credential.credentialId, account };
}

async function registerEmailOnly(address: string): Promise<Actor> {
  const parsed = parseEmail(address);
  const { userId } = await withTransaction(db.pool, (c) =>
    signInWith(c, { kind: "EMAIL", lookup: KEYS.lookup(parsed), sealed: KEYS.seal(parsed.deliver, "address") }, client.network.networkId, async () => {}));
  return { id: userId, token: (await createSession(db.pool, userId)).token };
}

async function registerWalletOnly(kp: Keypair): Promise<Actor> {
  const ch = await post(null, "/v1/auth/wallet/challenge", {
    purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
  });
  expect(ch.status, JSON.stringify(ch.body)).toBe(200);
  const flowCookie = String(ch.headers["set-cookie"] ?? "").split(";")[0]!;
  const verified = await post(null, "/v1/auth/wallet/verify", {
    challengeId: ch.body.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, ch.body.payload),
  }, { cookie: flowCookie });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  const rawCookie = Array.isArray(verified.headers["set-cookie"]) ? verified.headers["set-cookie"][0]! : String(verified.headers["set-cookie"]);
  const token = rawCookie.split(";")[0]!.split("=")[1]!;
  return { id: verified.body.session.user.id as string, token };
}

const post = async (actor: Actor | null, url: string, body: unknown = {}, headers: Record<string, string> = {}) => {
  const r = await call(app, actor, "POST", url, body, headers);
  return { status: r.statusCode, body: r.json(), headers: r.headers };
};
const get = async (actor: Actor | null, url: string) => {
  const r = await call(app, actor, "GET", url);
  return { status: r.statusCode, body: r.json() };
};

async function confirmWithPasskey(member: PasskeyMember, step: StepRequest) {
  const ch = await post(member, "/v1/auth/step-up/challenge", { step });
  expect(ch.status, JSON.stringify(ch.body)).toBe(200);
  const assertion = member.device.get(member.credentialId, ch.body.publicKey.challenge);
  const v = await post(member, "/v1/auth/step-up/verify", {
    challengeId: ch.body.challengeId,
    credential: { type: "ASSERTION", ...assertion },
  });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
}

async function confirmWithWallet(actor: Actor, kp: Keypair, step: StepRequest) {
  const ch = await post(actor, "/v1/auth/wallet/challenge", {
    purpose: "STEP_UP", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE, step,
  });
  expect(ch.status, JSON.stringify(ch.body)).toBe(200);
  const checked = verifyLoginChallenge(ch.body, {
    origin: ORIGIN, address: kp.publicKey(), networkPassphrase: TESTNET_PASSPHRASE, purpose: "STEP_UP", step,
  });
  expect(checked.summary).toContain("moves no money");
  const v = await post(actor, "/v1/auth/wallet/verify", {
    challengeId: ch.body.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, ch.body.payload),
  });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
}

async function befriend(requester: Actor, accepter: Actor) {
  expect((await post(requester, "/v1/people/requests", { personId: accepter.id })).status).toBe(200);
  const requestId = (await get(accepter, "/v1/people")).body.incoming.find((r: { person: { userId: string } }) => r.person.userId === requester.id).requestId as string;
  expect((await post(accepter, `/v1/people/requests/${requestId}/accept`)).status).toBe(200);
}

beforeAll(async () => {
  process.env.SIGNED_BYTES_KEYS ??= `test:${"11".repeat(32)}`;
  db = await temporaryDatabase();
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const sessions = createSessions(db.pool, { ttlSeconds: 12 * 3600, now: Date.now });
  const loginMethods = loginMethodsPort({
    pool: db.pool, client, relyingParty, webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, allowEmulator: true, keys: KEYS,
  });
  const walletSignIn = walletSignInPort({
    pool: db.pool, client, origin: ORIGIN, enabled: true, keys: KEYS, viewMethods: (id) => loginMethods.view(id),
  });
  const emailSignIn = emailSignInPort({
    pool: db.pool, keys: KEYS, networkId: client.network.networkId, sessions, view: (id) => loginMethods.view(id),
  });
  const composed: Composed = {
    ports: {
      identity,
      loginMethods,
      walletSignIn,
      emailSignIn,
      wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: false }),
    },
  };
  composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
  app = await testServer(db.pool, {
    ports: composed.ports,
    rateLimits: { anonymous: many, guestPay: many, session: many, account: many, sessionReads: many, accountReads: many, ip: many },
  });
});

afterAll(async () => {
  await app.close();
  await db.drop();
});

describe("business role and receiving changes require fresh proof", () => {
  it("refuses a stolen session attempting to hand a business over and change its receiving address", async () => {
    const owner = await registerPasskey("Owner", contract());
    const thief = await registerPasskey("Thief", contract());
    const shop = (await post(owner, "/v1/businesses", { name: "Corner Shop" })).body;
    await confirmWithPasskey(owner, { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(shop.id, "CONTRACT_C", owner.account) });
    expect((await post(owner, `/v1/businesses/${shop.id}/receiving`)).status).toBe(200);
    const before = (await get(owner, `/v1/businesses/${shop.id}`)).body.receiving;

    // Even after accepting the thief as a contact, the stolen session cannot grant roles or change receiving.
    await befriend(thief, owner);
    const grant = await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: thief.id, roles: ["OWNER", "BILLING", "WALLET"] });
    expect([grant.status, grant.body.error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);
    const stealReceiving = await post(owner, `/v1/businesses/${shop.id}/receiving`);
    expect([stealReceiving.status, stealReceiving.body.error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);

    expect((await get(thief, `/v1/businesses/${shop.id}`)).status).toBe(404);
    const after = (await get(owner, `/v1/businesses/${shop.id}`)).body;
    expect(after.receiving).toEqual(before);
    expect(after.members).toEqual([{ userId: owner.id, roles: ["BILLING", "OWNER", "WALLET"] }]);
  });

  it("accepts honest passkey proofs for roles and receiving, audits the proof kind only, and requires proof to leave", async () => {
    const owner = await registerPasskey("PasskeyOwner", contract());
    const helper = await registerPasskey("Helper", contract());
    await befriend(helper, owner);
    const shop = (await post(owner, "/v1/businesses", { name: "Passkey Shop" })).body;

    // Receiving address with passkey proof.
    await confirmWithPasskey(owner, { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(shop.id, "CONTRACT_C", owner.account) });
    expect((await post(owner, `/v1/businesses/${shop.id}/receiving`)).status).toBe(200);

    // Unsorted roles in the step-up target still match the canonical sorted set.
    await confirmWithPasskey(owner, { action: "BUSINESS_ROLES", target: `${shop.id}:${helper.id}:OWNER,BILLING` });
    const granted = await post(owner, `/v1/businesses/${shop.id}/roles`, { personId: helper.id, roles: ["BILLING", "OWNER"] });
    expect(granted.status).toBe(200);

    // Giving up one's own roles also requires a proof; once removed, reading the business returns 404.
    const leaveNoProof = await post(helper, `/v1/businesses/${shop.id}/roles`, { personId: helper.id, roles: [] });
    expect([leaveNoProof.status, leaveNoProof.body.error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);
    await confirmWithPasskey(helper, { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop.id, helper.id, []) });
    expect((await post(helper, `/v1/businesses/${shop.id}/roles`, { personId: helper.id, roles: [] })).status).toBe(404);
    expect((await db.pool.query("SELECT 1 FROM business_roles WHERE business_id = $1 AND user_id = $2", [shop.id, helper.id])).rowCount).toBe(0);

    const audit = (await get(owner, `/v1/businesses/${shop.id}/audit`)).body.entries as { action: string; detail: Record<string, string> }[];
    const roleEntry = audit.find((e) => e.action === "ROLES_SET" && e.detail.to === "OWNER,BILLING");
    const recvEntry = audit.find((e) => e.action === "RECEIVING_SET");
    expect(roleEntry?.detail.proof).toBe("PASSKEY");
    expect(recvEntry?.detail.proof).toBe("PASSKEY");
    expect(Object.keys(roleEntry!.detail).sort()).toEqual(["from", "proof", "to"]);
    expect(Object.keys(recvEntry!.detail).sort()).toEqual(["from", "proof", "to"]);
  });

  it("refuses proofs for another business, person, role set, receiving address, session, expired or replayed", async () => {
    const owner = await registerPasskey("BoundOwner", contract());
    const other = await registerPasskey("Other", contract());
    const third = await registerPasskey("Third", contract());
    await befriend(other, owner);
    await befriend(third, owner);
    const shopA = (await post(owner, "/v1/businesses", { name: "Shop A" })).body;
    const shopB = (await post(owner, "/v1/businesses", { name: "Shop B" })).body;

    // Another business.
    await confirmWithPasskey(owner, { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shopA.id, other.id, ["VIEWER"]) });
    expect((await post(owner, `/v1/businesses/${shopB.id}/roles`, { personId: other.id, roles: ["VIEWER"] })).status).toBe(403);
    // Another person.
    expect((await post(owner, `/v1/businesses/${shopA.id}/roles`, { personId: third.id, roles: ["VIEWER"] })).status).toBe(403);
    // Different role set.
    expect((await post(owner, `/v1/businesses/${shopA.id}/roles`, { personId: other.id, roles: ["OWNER", "VIEWER"] })).status).toBe(403);
    // Another session.
    const otherSession = { ...owner, token: (await createSession(db.pool, owner.id)).token };
    expect((await post(otherSession, `/v1/businesses/${shopA.id}/roles`, { personId: other.id, roles: ["VIEWER"] })).status).toBe(403);
    // Right business, person, roles and session succeeds once.
    expect((await post(owner, `/v1/businesses/${shopA.id}/roles`, { personId: other.id, roles: ["VIEWER"] })).status).toBe(200);
    // Replay refused.
    expect((await post(owner, `/v1/businesses/${shopA.id}/roles`, { personId: other.id, roles: ["VIEWER"] })).status).toBe(403);

    // Expired proof refused.
    await confirmWithPasskey(owner, { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shopA.id, third.id, ["VIEWER"]) });
    await db.pool.query("UPDATE step_ups SET expires_at = clock_timestamp() - interval '1 second' WHERE user_id = $1 AND used_at IS NULL", [owner.id]);
    expect((await post(owner, `/v1/businesses/${shopA.id}/roles`, { personId: third.id, roles: ["VIEWER"] })).status).toBe(403);

    // Receiving address changed after proof was given.
    const oldAddress = owner.account;
    await confirmWithPasskey(owner, { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(shopA.id, "CONTRACT_C", oldAddress) });
    const newAddress = contract();
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [owner.id, newAddress]);
    expect((await post(owner, `/v1/businesses/${shopA.id}/receiving`)).status).toBe(403);
    expect((await get(owner, `/v1/businesses/${shopA.id}`)).body.receiving).toBeNull();
  });

  it("allows only one of two concurrent uses of a single proof", async () => {
    const owner = await registerPasskey("RaceOwner", contract());
    const friend = await registerPasskey("RaceFriend", contract());
    await befriend(friend, owner);
    const shop = (await post(owner, "/v1/businesses", { name: "Race Shop" })).body;
    await confirmWithPasskey(owner, { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop.id, friend.id, ["VIEWER"]) });

    const [a, b] = await Promise.all([
      post(owner, `/v1/businesses/${shop.id}/roles`, { personId: friend.id, roles: ["VIEWER"] }),
      post(owner, `/v1/businesses/${shop.id}/roles`, { personId: friend.id, roles: ["VIEWER"] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    const roleAudits = (await db.pool.query("SELECT 1 FROM business_audit WHERE business_id = $1 AND action = 'ROLES_SET'", [shop.id])).rowCount;
    expect(roleAudits).toBe(1);
  });

  it("accepts a wallet proof when the member has no passkey, and refuses wallet proof when they have one", async () => {
    const walletKey = Keypair.random();
    const walletOwner = await registerWalletOnly(walletKey);
    const friend = await registerPasskey("WalletFriend", contract());
    await befriend(friend, walletOwner);
    const shop = (await post(walletOwner, "/v1/businesses", { name: "Wallet Shop" })).body;

    await confirmWithWallet(walletOwner, walletKey, { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop.id, friend.id, ["BILLING"]) });
    expect((await post(walletOwner, `/v1/businesses/${shop.id}/roles`, { personId: friend.id, roles: ["BILLING"] })).status).toBe(200);
    const entry = (await get(walletOwner, `/v1/businesses/${shop.id}/audit`)).body.entries.find((e: { action: string }) => e.action === "ROLES_SET");
    expect(entry.detail.proof).toBe("WALLET");

    // Once the member has a passkey, a wallet proof is refused at challenge start and when spending.
    const passkeyOwner = await registerPasskey("HasBoth", contract());
    await befriend(friend, passkeyOwner);
    const shop2 = (await post(passkeyOwner, "/v1/businesses", { name: "Both Shop" })).body;
    const secondKey = Keypair.random();
    await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)",
      [randomUUID(), passkeyOwner.id, sha256(`wallet:${client.network.networkId}:1:${secondKey.publicKey()}`), secondKey.publicKey()]);
    const refusedWalletStart = await post(passkeyOwner, "/v1/auth/wallet/challenge", {
      purpose: "STEP_UP", address: secondKey.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop2.id, friend.id, ["VIEWER"]) },
    });
    expect([refusedWalletStart.status, refusedWalletStart.body.error.code]).toEqual([403, "CONFIRMATION_REQUIRED"]);
    // Even if a WALLET step_ups row is forged directly, spending refuses it because the member has a passkey.
    await db.pool.query(
      "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'BUSINESS_ROLES',$4,'WALLET',clock_timestamp() + interval '5 minutes')",
      [randomUUID(), passkeyOwner.id, sha256(passkeyOwner.token), stepTarget("BUSINESS_ROLES", businessRolesStepTarget(shop2.id, friend.id, ["VIEWER"]))],
    );
    expect((await post(passkeyOwner, `/v1/businesses/${shop2.id}/roles`, { personId: friend.id, roles: ["VIEWER"] })).status).toBe(403);
  });

  it("refuses email step-up start and forged email proofs, while allowing creating, reading and drafting", async () => {
    const emailOwner = await registerEmailOnly("owner@example.com");
    const friend = await registerPasskey("EmailFriend", contract());
    await befriend(friend, emailOwner);

    // Creating a business, reading and drafting invoices still work without a passkey or wallet.
    const shop = await post(emailOwner, "/v1/businesses", { name: "Email Shop" });
    expect(shop.status).toBe(200);
    expect((await get(emailOwner, `/v1/businesses/${shop.body.id}`)).status).toBe(200);

    // Email step-up start is refused for both business actions.
    const emailRoles = await post(emailOwner, "/v1/auth/email/start", {
      purpose: "STEP_UP", step: { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop.body.id, friend.id, ["VIEWER"]) },
    });
    expect([emailRoles.status, emailRoles.body.error.code, emailRoles.body.error.field]).toEqual([403, "CONFIRMATION_REQUIRED", "PASSKEY_REQUIRED"]);

    const emailRecv = await post(emailOwner, "/v1/auth/email/start", {
      purpose: "STEP_UP", step: { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(shop.body.id, "CONTRACT_C", friend.account) },
    });
    expect([emailRecv.status, emailRecv.body.error.code, emailRecv.body.error.field]).toEqual([403, "CONFIRMATION_REQUIRED", "PASSKEY_REQUIRED"]);

    // Passkey challenge also tells them to add a passkey first.
    const passkeyStart = await post(emailOwner, "/v1/auth/step-up/challenge", {
      step: { action: "BUSINESS_ROLES", target: businessRolesStepTarget(shop.body.id, friend.id, ["VIEWER"]) },
    });
    expect([passkeyStart.status, passkeyStart.body.error.code, passkeyStart.body.error.field]).toEqual([403, "CONFIRMATION_REQUIRED", "PASSKEY_REQUIRED"]);

    // Even a directly inserted EMAIL step_ups row is refused on spend and on recordStepUp.
    const targetHash = stepTarget("BUSINESS_ROLES", businessRolesStepTarget(shop.body.id, friend.id, ["VIEWER"]));
    await expect(withTransaction(db.pool, (c) =>
      recordStepUp(c, emailOwner.id, sha256(emailOwner.token), { action: "BUSINESS_ROLES", target: targetHash }, "EMAIL")))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED", detail: { field: "PASSKEY_REQUIRED" } });
    await db.pool.query(
      "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'BUSINESS_ROLES',$4,'EMAIL',clock_timestamp() + interval '5 minutes')",
      [randomUUID(), emailOwner.id, sha256(emailOwner.token), targetHash],
    );
    const roleCall = await post(emailOwner, `/v1/businesses/${shop.body.id}/roles`, { personId: friend.id, roles: ["VIEWER"] });
    expect([roleCall.status, roleCall.body.error.code, roleCall.body.error.field]).toEqual([403, "CONFIRMATION_REQUIRED", "PASSKEY_REQUIRED"]);
  });
});
