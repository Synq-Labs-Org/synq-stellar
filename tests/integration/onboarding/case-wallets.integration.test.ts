/**
 * Who an outside wallet signs in as, and what it may never do, over HTTP on a real database; and what a browser is given.
 * LOCAL_UNIT: the chain is a fixture, account thresholds are stated by the test, wallets and passkeys are software keys.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { ORIGIN, testServer } from "../../../apps/api/test/support.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair, xdr } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { LocalChain } from "../identity-api/local-chain.ts";
import { sponsorSigner } from "../identity-api/support.ts";
import { browser, emailSignIn, mailedCode, testEmailKeys, type Browser } from "./case-support.ts";

type Server = Awaited<ReturnType<typeof testServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const keys = testEmailKeys();
const chain = new LocalChain();
/** Master weight, low, medium and high of the wallets named here. Any other wallet is not on the ledger. */
const thresholds = new Map<string, [number, number, number, number]>();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: Server;

beforeAll(async () => {
  db = await temporaryDatabase();
  const inner = await chain.client().rpc();
  const server = new Proxy(inner, {
    get(target, name) {
      if (name !== "getLedgerEntries") return Reflect.get(target, name) as unknown;
      return async (...asked: xdr.LedgerKey[]) => {
        if (asked[0]?.type !== "account") return target.getLedgerEntries(...asked);
        const wanted = asked[0].toXdr("base64");
        const found = [...thresholds].find(([address]) =>
          xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() })).toXdr("base64") === wanted);
        return { latestLedger: 100, entries: found ? [{ val: { type: "account", account: { thresholds: { toXdr: () => Buffer.from(found[1]) } } } }] : [] };
      };
    },
  }) as RpcPort;
  const client = createChainClient({ rpcUrl: "https://fixture.invalid", server });
  const { ports } = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, poll: { attempts: 2, intervalMs: 1 },
    email: { keys, limits: { startsPerIp5Min: 1000, startsPerIpDay: 1000, sendsPerAddressHour: 100 } },
  });
  app = await testServer(db.pool, { ports });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const visitor = () => browser(() => app);
const rows = async (sql: string, values: unknown[] = []) => (await db.pool.query(sql, values)).rows;
const proof = (wallet: Keypair, payload: string) => Buffer.from(wallet.sign(sep53Hash(payload))).toString("base64");

async function prove(by: Browser, wallet: Keypair, purpose: "SIGN_IN" | "LINK" | "STEP_UP", step?: { action: string; target: string }) {
  if (purpose === "SIGN_IN") await by.send("GET", "/v1/auth/options");
  const asked = await by.send("POST", "/v1/auth/wallet/challenge", { purpose, address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE, ...(step ? { step } : {}) });
  if (asked.statusCode !== 200) return asked;
  return by.send("POST", "/v1/auth/wallet/verify", { challengeId: asked.json().challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature: proof(wallet, asked.json().payload) });
}
const signIn = async (wallet: Keypair) => {
  const by = visitor();
  const done = await prove(by, wallet, "SIGN_IN");
  expect(done.json()).toMatchObject({ result: "SIGNED_IN" });
  return { by, userId: done.json().session.user.id as string };
};
async function passkeyMember(name: string) {
  const device = new SoftwareAuthenticator(ORIGIN);
  const by = visitor();
  const asked = (await by.send("POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: name })).json();
  const made = device.register(asked.publicKey);
  const done = await by.send("POST", "/v1/auth/verify", { challengeId: asked.challengeId, credential: { type: "REGISTRATION", ...made } });
  expect(done.statusCode).toBe(200);
  const confirm = async (action: string, target: string) => {
    const step = (await by.send("POST", "/v1/auth/step-up/challenge", { step: { action, target } })).json();
    const verified = await by.send("POST", "/v1/auth/step-up/verify", { challengeId: step.challengeId, credential: { type: "ASSERTION", ...device.get(made.credentialId, step.publicKey.challenge) } });
    expect(verified.statusCode).toBe(200);
  };
  return { by, userId: done.json().user.id as string, device, passkey: made.credentialId, confirm, response: done };
}
const methods = () => rows("SELECT user_id, kind, address FROM login_methods WHERE removed_at IS NULL ORDER BY 1, 2, 3");

describe("a wallet whose own key is not enough", () => {
  it("gets no sign-in and cannot be linked, and no sign-in method is left behind (O-A28)", async () => {
    const email = visitor();
    await emailSignIn(email, db.pool, keys, "linker@example.com");
    const before = await methods();
    const members = (await rows("SELECT id FROM users")).length;
    // Disabled, below the high threshold, and one signer of a multisig account.
    for (const weights of [[0, 0, 0, 0], [1, 0, 0, 2], [5, 1, 5, 10]] as const) {
      const wallet = Keypair.random();
      thresholds.set(wallet.publicKey(), [...weights]);
      const signed = await prove(visitor(), wallet, "SIGN_IN");
      expect([signed.statusCode >= 400, signed.json().error.code]).toEqual([true, "WALLET_UNSUPPORTED"]);

      // Confirmed by the mailed code for exactly this wallet, so only the wallet's weights can refuse the link.
      const asked = await email.send("POST", "/v1/auth/email/start", { purpose: "STEP_UP", step: { action: "LINK_WALLET", target: wallet.publicKey() } });
      expect([asked.statusCode, asked.json().error]).toEqual([200, undefined]);
      const challengeId = asked.json().challengeId as string;
      expect((await email.send("POST", "/v1/auth/email/verify", { challengeId, code: await mailedCode(db.pool, keys, challengeId) })).json()).toEqual({ result: "CONFIRMED" });
      const linked = await prove(email, wallet, "LINK");
      expect([linked.statusCode >= 400, linked.json().error.code]).toEqual([true, "WALLET_UNSUPPORTED"]);
      expect(await methods()).toEqual(before);
      expect((await rows("SELECT id FROM users")).length).toBe(members);
    }
  });
});

describe("one member's login wallet", () => {
  it("is refused to another, makes nobody an owner of the account, and unlinks and links again under the same rules (O-A31)", async () => {
    const mine = Keypair.random();
    const theirs = Keypair.random();
    const a = await passkeyMember("Asha");
    expect((await a.by.send("POST", "/v1/account/deployment", {})).statusCode).toBe(200);
    await a.confirm("LINK_WALLET", mine.publicKey());
    expect((await prove(a.by, mine, "LINK")).json()).toMatchObject({ result: "LINKED" });
    const b = await passkeyMember("Bela");
    await b.confirm("LINK_WALLET", theirs.publicKey());
    expect((await prove(b.by, theirs, "LINK")).json()).toMatchObject({ result: "LINKED" });
    const held = await methods();

    // Even with the wallet's own signature and their own passkey confirmation, neither takes the other's.
    for (const [who, wallet] of [[b, mine], [a, theirs]] as const) {
      await who.confirm("LINK_WALLET", wallet.publicKey());
      const taken = await prove(who.by, wallet, "LINK");
      expect([taken.statusCode, taken.json().error.code]).toEqual([409, "LOGIN_METHOD_TAKEN"]);
      expect(await methods()).toEqual(held);
    }

    // The wallet signs in as its member, and that session adds no signer to their account.
    const account = async () => ({
      rows: await rows("SELECT smart_account FROM users WHERE id = $1", [a.userId]),
      credentials: await rows("SELECT credential_id, role, revoked_at FROM credentials WHERE user_id = $1", [a.userId]),
      rules: JSON.stringify([...chain.contracts].map(([id, c]) => [id, c.rules.map((r) => [r.id, r.keyData.toString("hex")])])),
      sent: chain.sent.length,
    });
    const before = await account();
    const session = await signIn(mine);
    expect(session.userId).toBe(a.userId);
    const asked = await session.by.send("POST", "/v1/account/passkeys/challenge", { role: "OWNER" });
    const intruder = new SoftwareAuthenticator(ORIGIN);
    const added = await session.by.send("POST", "/v1/account/passkeys", { challengeId: asked.json().challengeId, credential: { type: "REGISTRATION", ...intruder.register(asked.json().publicKey) } });
    expect(added.statusCode).toBeGreaterThanOrEqual(400);
    expect(await account()).toEqual(before);

    // Unlinked with the owner's confirmation. The wallet then signs in as nobody who existed, with no account.
    const remove = async () => {
      const view = (await a.by.send("GET", "/v1/me/login-methods")).json();
      const id = view.wallets.find((w: { address: string }) => w.address === mine.publicKey()).id as string;
      await a.confirm("REMOVE_METHOD", id);
      expect((await a.by.send("DELETE", `/v1/me/login-methods/${id}`, {})).statusCode).toBe(200);
    };
    await remove();
    expect(await account()).toEqual(before);
    // Linked again before anyone else has it: the same member, by the same rules.
    await a.confirm("LINK_WALLET", mine.publicKey());
    expect((await prove(a.by, mine, "LINK")).json()).toMatchObject({ result: "LINKED" });
    expect((await signIn(mine)).userId).toBe(a.userId);

    await remove();
    const stranger = await signIn(mine);
    expect([a.userId, b.userId]).not.toContain(stranger.userId);
    expect(await rows("SELECT smart_account FROM users WHERE id = $1", [stranger.userId])).toEqual([{ smart_account: null }]);
    // Now it is that member's, and the first owner cannot take it back.
    await a.confirm("LINK_WALLET", mine.publicKey());
    const back = await prove(a.by, mine, "LINK");
    expect([back.statusCode, back.json().error.code]).toEqual([409, "LOGIN_METHOD_TAKEN"]);
    expect(await account()).toEqual(before);
  });
});

describe("what a browser is given", () => {
  it("lets no other origin read an answer, and puts the session token only in an HttpOnly cookie (O-A22)", async () => {
    const evil = "https://evil.example";
    const wallet = Keypair.random();
    const bySignIn = await signIn(wallet);
    const byEmail = visitor();
    await byEmail.send("GET", "/v1/auth/options");
    const started = (await byEmail.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "cors@example.com" })).json();
    const verified = await byEmail.send("POST", "/v1/auth/email/verify", { challengeId: started.challengeId, code: await mailedCode(db.pool, keys, started.challengeId) });
    const passkey = await passkeyMember("Cara");
    const walletAgain = visitor();
    const walletAnswer = await prove(walletAgain, wallet, "SIGN_IN");

    for (const [by, answer] of [[byEmail, verified], [passkey.by, passkey.response], [walletAgain, walletAnswer]] as const) {
      const token = by.jar.get("sync_session")!;
      expect(token).toBeTruthy();
      expect([answer.statusCode, [answer.headers["set-cookie"]].flat().find((c) => String(c).startsWith("sync_session="))]).toEqual([200, expect.stringContaining("; HttpOnly; SameSite=Strict")]);
      // Script gets nothing it could store or put in a URL: no body and no header but the cookie carries the token.
      expect(answer.body).not.toContain(token);
      expect(Object.entries(answer.headers).filter(([name, value]) => name !== "set-cookie" && String(value).includes(token))).toEqual([]);
      for (const url of ["/v1/auth/session", "/v1/me", "/v1/me/sessions", "/v1/me/login-methods"]) {
        const read = await by.send("GET", url);
        expect([url, read.statusCode, read.body.includes(token)]).toEqual([url, 200, false]);
      }
    }

    for (const url of ["/v1/auth/session", "/v1/me", "/v1/auth/email/verify", "/v1/auth/wallet/verify", "/v1/auth/logout"]) {
      for (const from of [evil, "null", ORIGIN]) {
        const preflight = await bySignIn.by.send("OPTIONS", url, undefined, { origin: from, "access-control-request-method": "POST", "access-control-request-headers": "content-type,idempotency-key" });
        const read = await bySignIn.by.send("GET", url, undefined, { origin: from });
        for (const response of [preflight, read]) {
          expect(Object.keys(response.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
        }
        expect(preflight.statusCode).toBeGreaterThanOrEqual(400);
      }
    }
  });
});
