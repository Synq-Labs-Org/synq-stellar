/** HTTP tests for outside-wallet sign-in, first passkey enrolment, and session safety. */
import { createHash, randomUUID } from "node:crypto";
import { Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, parseEmail, recordStepUp, sep53Hash, signInWith, stepTarget, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { composePorts } from "../src/compose.ts";
import { LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../tests/integration/identity-api/support.ts";
import { ORIGIN, testServer } from "./support.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const KEYS = emailKeys({
  EMAIL_LOOKUP_KEY: Buffer.alloc(32, 7).toString("base64"),
  EMAIL_KEYS: `k1:${Buffer.alloc(32, 8).toString("base64")}`,
})!;
const signMsg = (kp: Keypair, payload: string) => Buffer.from(kp.sign(sep53Hash(payload))).toString("base64");
const signTx = (kp: Keypair, payload: string) => {
  const tx = TransactionBuilder.fromXDR(payload, TESTNET_PASSPHRASE);
  tx.sign(kp);
  return tx.toXDR();
};

const cookiesFrom = (res: { headers: Record<string, unknown> }): Map<string, string> => {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const map = new Map<string, string>();
  for (const entry of list) {
    const [pair] = String(entry).split(";");
    const eq = pair!.indexOf("=");
    if (eq > 0) map.set(pair!.slice(0, eq), pair!.slice(eq + 1));
  }
  return map;
};
const cookieHeader = (map: Map<string, string>) => [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

const thresholds = new Map<string, [number, number, number, number]>();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: FastifyInstance;
let offApp: FastifyInstance;
let chain: LocalChain;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  const baseClient = chain.client();
  const baseRpc = await baseClient.rpc();
  const rpc = {
    getNetwork: () => baseRpc.getNetwork(),
    getAccount: (id: string) => baseRpc.getAccount(id),
    getLatestLedger: () => baseRpc.getLatestLedger(),
    simulateTransaction: (tx: unknown, ...rest: unknown[]) => baseRpc.simulateTransaction(tx as never, ...(rest as [])),
    sendTransaction: (tx: unknown) => baseRpc.sendTransaction(tx as never),
    getTransaction: (hash: string) => baseRpc.getTransaction(hash),
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const first = keys[0];
      if (first && first.type === "account") {
        for (const [addr, t] of thresholds) {
          const own = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(addr).xdrPublicKey() }));
          if (own.toXdr("base64") === first.toXdr("base64")) {
            return { latestLedger: 100, entries: [{ val: { type: "account", account: { thresholds: { toXdr: () => Buffer.from(t) } } } }] };
          }
        }
        return baseRpc.getLedgerEntries(...keys).catch(() => ({ latestLedger: 100, entries: [] }));
      }
      return baseRpc.getLedgerEntries(...keys);
    },
  } as unknown as RpcPort;
  const client = createChainClient({ rpcUrl: "https://rpc.invalid", server: rpc });
  const composed = composePorts({ pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, email: { keys: KEYS }, poll: { attempts: 2, intervalMs: 1 } });
  const off = composePorts({ pool: db.pool, client, publicOrigin: ORIGIN, allowEmulator: true, walletLogin: false });
  app = await testServer(db.pool, { ports: composed.ports });
  offApp = await testServer(db.pool, { ports: off.ports });
});

afterAll(async () => {
  await app.close();
  await offApp.close();
  await db.drop();
});

const req = (instance: FastifyInstance, method: "GET" | "POST" | "DELETE", url: string, cookies: Map<string, string>, body?: unknown, headers: Record<string, string> = {}) =>
  instance.inject({
    method, url,
    headers: {
      ...(cookies.size ? { cookie: cookieHeader(cookies) } : {}),
      ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

const signInWallet = async (kp: Keypair, method: "SEP53_MESSAGE" | "SEP10_TRANSACTION" = "SEP53_MESSAGE") => {
  const jar = new Map<string, string>();
  const opts = await req(app, "GET", "/v1/auth/options", jar);
  expect(opts.json()).toEqual({ email: true, wallet: true });
  for (const [k, v] of cookiesFrom(opts)) jar.set(k, v);
  const ch = await req(app, "POST", "/v1/auth/wallet/challenge", jar, { purpose: "SIGN_IN", address: kp.publicKey(), method, networkPassphrase: TESTNET_PASSPHRASE });
  expect(ch.statusCode).toBe(200);
  const proof = method === "SEP53_MESSAGE"
    ? { signature: signMsg(kp, ch.json().payload) }
    : { transaction: signTx(kp, ch.json().payload) };
  const verified = await req(app, "POST", "/v1/auth/wallet/verify", jar, { challengeId: ch.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, ...proof });
  expect(verified.statusCode).toBe(200);
  const nextJar = cookiesFrom(verified);
  return { userId: verified.json().session.user.id as string, jar: nextJar, token: nextJar.get("sync_session")!, flowBefore: jar.get("sync_flow")!, flowAfter: nextJar.get("sync_flow")! };
};

describe("wallet sign-in HTTP routes", () => {
  it("reports disabled when WALLET_LOGIN is off", async () => {
    const opts = await req(offApp, "GET", "/v1/auth/options", new Map());
    expect(opts.json()).toEqual({ email: false, wallet: false });
    const ch = await req(offApp, "POST", "/v1/auth/wallet/challenge", new Map(), {
      purpose: "SIGN_IN", address: Keypair.random().publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
    });
    expect(ch.statusCode).toBe(503);
    expect(ch.json().error.code).toBe("CAPABILITY_UNAVAILABLE");
  });

  it("rotates flow and session cookies on sign-in, blocks fixation, revoked and expired sessions", async () => {
    const kp = Keypair.random();
    const first = await signInWallet(kp, "SEP53_MESSAGE");
    expect(first.flowAfter).not.toBe(first.flowBefore);
    expect(first.token).toBeTruthy();

    // Signing in again from a jar carrying an old session issues a NEW session token (no fixation).
    const preJar = new Map(first.jar);
    const ch = await req(app, "POST", "/v1/auth/wallet/challenge", preJar, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP10_TRANSACTION", networkPassphrase: TESTNET_PASSPHRASE });
    const verified = await req(app, "POST", "/v1/auth/wallet/verify", preJar, { challengeId: ch.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, transaction: signTx(kp, ch.json().payload) });
    expect(verified.statusCode).toBe(200);
    const nextJar = cookiesFrom(verified);
    expect(nextJar.get("sync_session")).not.toBe(first.token);
    expect(verified.json().session.user.id).toBe(first.userId);

    // Revoked session cannot call LINK or STEP_UP or GET login-methods.
    await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [sha(first.token)]);
    expect((await req(app, "GET", "/v1/me/login-methods", first.jar)).statusCode).toBe(401);
    expect((await req(app, "POST", "/v1/auth/wallet/challenge", first.jar, { purpose: "LINK", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE })).statusCode).toBe(401);

    // Expired session refused too.
    await db.pool.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [sha(nextJar.get("sync_session")!)]);
    expect((await req(app, "GET", "/v1/me/login-methods", nextJar)).statusCode).toBe(401);
  });

  it("allows only 1 of 20 concurrent HTTP verify requests for one proof", async () => {
    const kp = Keypair.random();
    const jar = new Map<string, string>();
    const opts = await req(app, "GET", "/v1/auth/options", jar);
    for (const [k, v] of cookiesFrom(opts)) jar.set(k, v);
    const ch = await req(app, "POST", "/v1/auth/wallet/challenge", jar, { purpose: "SIGN_IN", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
    const sig = signMsg(kp, ch.json().payload);
    const responses = await Promise.all(Array.from({ length: 20 }, () =>
      req(app, "POST", "/v1/auth/wallet/verify", jar, { challengeId: ch.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: sig })));
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode !== 200)).toHaveLength(19);
  });

  it("lets a wallet-only member enrol their first OWNER passkey via FIRST_PASSKEY step-up, deploy an account, and blocks email step-up after", async () => {
    const kp = Keypair.random();
    const member = await signInWallet(kp);
    const device = new SoftwareAuthenticator(ORIGIN);

    // RECOVERY is refused as the first passkey.
    const badRole = await req(app, "POST", "/v1/account/passkeys/challenge", member.jar, { role: "RECOVERY" });
    expect(badRole.statusCode).toBe(400);

    // Without a live FIRST_PASSKEY step-up, passkeyVerify refuses: the one from signing in is let run out first.
    await db.pool.query("UPDATE step_ups SET expires_at = now() - interval '1 second' WHERE user_id = $1", [member.userId]);
    const noStepCh = await req(app, "POST", "/v1/account/passkeys/challenge", member.jar, { role: "OWNER" });
    const att0 = device.register(noStepCh.json().publicKey);
    const noStepRes = await req(app, "POST", "/v1/account/passkeys", member.jar, { challengeId: noStepCh.json().challengeId, credential: { type: "REGISTRATION", ...att0 } });
    expect(noStepRes.statusCode).toBe(403);
    expect(noStepRes.json().error.code).toBe("CONFIRMATION_REQUIRED");

    // Step up by wallet for FIRST_PASSKEY.
    const stCh = await req(app, "POST", "/v1/auth/wallet/challenge", member.jar, {
      purpose: "STEP_UP", address: kp.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE,
      step: { action: "FIRST_PASSKEY", target: "" },
    });
    expect((await req(app, "POST", "/v1/auth/wallet/verify", member.jar, {
      challengeId: stCh.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: signMsg(kp, stCh.json().payload),
    })).statusCode).toBe(200);

    // Concurrent race: two registrations at once with one step-up -> only one wins, stored ACTIVE OWNER.
    const [pkCh1, pkCh2] = await Promise.all([
      req(app, "POST", "/v1/account/passkeys/challenge", member.jar, { role: "OWNER" }),
      req(app, "POST", "/v1/account/passkeys/challenge", member.jar, { role: "OWNER" }),
    ]);
    const att1 = device.register(pkCh1.json().publicKey);
    const att2 = device.register(pkCh2.json().publicKey);
    const [r1, r2] = await Promise.all([
      req(app, "POST", "/v1/account/passkeys", member.jar, { challengeId: pkCh1.json().challengeId, credential: { type: "REGISTRATION", ...att1 } }),
      req(app, "POST", "/v1/account/passkeys", member.jar, { challengeId: pkCh2.json().challengeId, credential: { type: "REGISTRATION", ...att2 } }),
    ]);
    expect([r1.statusCode, r2.statusCode].filter((s) => s === 200)).toHaveLength(1);
    const winner = r1.statusCode === 200 ? r1 : r2;
    expect(winner.json()).toMatchObject({ role: "OWNER", active: true });
    expect((await db.pool.query("SELECT count(*)::int n FROM credentials WHERE user_id = $1", [member.userId])).rows[0].n).toBe(1);

    // Trying to add a second passkey with only a wallet session (no passkey approval) fails!
    const anotherCh = await req(app, "POST", "/v1/account/passkeys/challenge", member.jar, { role: "RECOVERY" });
    const att3 = device.register(anotherCh.json().publicKey);
    const denied = await req(app, "POST", "/v1/account/passkeys", member.jar, { challengeId: anotherCh.json().challengeId, credential: { type: "REGISTRATION", ...att3 } });
    expect(denied.statusCode).toBe(401);
    expect((await db.pool.query("SELECT count(*)::int n FROM credentials WHERE user_id = $1", [member.userId])).rows[0].n).toBe(1);

    // Account deployment now works for them just like a passkey sign-up.
    const deploy = await req(app, "POST", "/v1/account/deployment", member.jar, {});
    expect(deploy.statusCode).toBe(200);
    expect(deploy.json().smartAccount).toMatch(/^C[A-Z2-7]{55}$/);
  });

  it("refuses email step-up through HTTP once a member has a passkey, and blocks adding a passkey to a member with an account", async () => {
    const email = parseEmail(`email-pk-${randomUUID().slice(0, 8)}@example.com`);
    const { userId } = await withTransaction(db.pool, (c) => signInWith(c, { kind: "EMAIL", lookup: KEYS.lookup(email), sealed: KEYS.seal(email.deliver, "address") }, chain.client().network.networkId, async () => {}));
    const token = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
    const sessionHash = sha(token);
    await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1,$2,now()+interval '1 hour','EMAIL')", [sessionHash, userId]);
    const jar = new Map([["sync_session", token]]);

    // Give email step-up for FIRST_PASSKEY while still email-only.
    await withTransaction(db.pool, (c) => recordStepUp(c, userId, sessionHash, { action: "FIRST_PASSKEY", target: stepTarget("FIRST_PASSKEY", "") }, "EMAIL"));

    // Enrol first passkey -> active OWNER.
    const device = new SoftwareAuthenticator(ORIGIN);
    const ch = await req(app, "POST", "/v1/account/passkeys/challenge", jar, { role: "OWNER" });
    const att = device.register(ch.json().publicKey);
    const enrolled = await req(app, "POST", "/v1/account/passkeys", jar, { challengeId: ch.json().challengeId, credential: { type: "REGISTRATION", ...att } });
    expect(enrolled.statusCode).toBe(200);
    expect(enrolled.json()).toMatchObject({ role: "OWNER", active: true });

    // Email proof issued for a change is now worthless once a passkey exists.
    await expect(withTransaction(db.pool, (c) => recordStepUp(c, userId, sessionHash, { action: "FIRST_PASSKEY", target: stepTarget("FIRST_PASSKEY", "") }, "EMAIL")))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    // A member with a smart account and 0 passkeys cannot enrol via email session either.
    const email2 = parseEmail(`email-acct-${randomUUID().slice(0, 8)}@example.com`);
    const { userId: u2 } = await withTransaction(db.pool, (c) => signInWith(c, { kind: "EMAIL", lookup: KEYS.lookup(email2), sealed: KEYS.seal(email2.deliver, "address") }, chain.client().network.networkId, async () => {}));
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [u2, TESTNET_SMART_ACCOUNT.webauthnVerifier]);
    const tok2 = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
    const h2 = sha(tok2);
    await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1,$2,now()+interval '1 hour','EMAIL')", [h2, u2]);
    // Insert a forged/stale email step-up row directly to simulate one created before the account existed.
    await db.pool.query(
      "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'FIRST_PASSKEY',$4,'EMAIL',now()+interval '5 minutes')",
      [randomUUID(), u2, h2, stepTarget("FIRST_PASSKEY", "")],
    );
    const jar2 = new Map([["sync_session", tok2]]);
    const ch2 = await req(app, "POST", "/v1/account/passkeys/challenge", jar2, { role: "OWNER" });
    const att2 = device.register(ch2.json().publicKey);
    const blocked = await req(app, "POST", "/v1/account/passkeys", jar2, { challengeId: ch2.json().challengeId, credential: { type: "REGISTRATION", ...att2 } });
    expect(blocked.statusCode).toBe(401);
    expect((await db.pool.query("SELECT count(*)::int n FROM credentials WHERE user_id = $1", [u2])).rows[0].n).toBe(0);
    // And confirmWith no longer includes EMAIL.
    const view = await req(app, "GET", "/v1/me/login-methods", jar);
    expect(view.json().confirmWith).toEqual(["PASSKEY"]);
    const view2 = await req(app, "GET", "/v1/me/login-methods", jar2);
    expect(view2.json().confirmWith).toEqual(["PASSKEY"]);
  });
});
