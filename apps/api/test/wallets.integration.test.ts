/** Linking outside wallets through the real routes and database. The chain is a fixture holding the accounts named. */
import { randomUUID } from "node:crypto";
import { Keypair, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { createAccountBindings, createWalletLinks, sep53Hash, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, accountLedger, passkey, PINS, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import { call, createActor, createDatabase, createSession, ORIGIN, testServer, type Actor } from "./support.ts";

/** Master weight, low, medium, high of each account that exists; an address not listed is unfunded. */
const thresholds = new Map<string, [number, number, number, number]>();
let chainDown = false;
let sequence = 10;
let during: (() => Promise<unknown>) | null = null;
const server = {
  getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE }),
  async getLedgerEntries(key: xdr.LedgerKey) {
    if (chainDown) throw new Error("connection refused");
    const interrupt = during;
    during = null;
    await interrupt?.();
    for (const [address, t] of thresholds) {
      const own = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
      if (own.toXdr("base64") === key.toXdr("base64")) return { latestLedger: sequence, entries: [{ val: { type: "account", account: { thresholds: { toXdr: () => Buffer.from(t) } } } }] };
    }
    return { latestLedger: sequence, entries: [] };
  },
} as unknown as RpcPort;
const client = createChainClient({ rpcUrl: "https://rpc.invalid", server });

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let off: FastifyInstance;
let alice: Actor;
let bob: Actor;
const generous = { capacity: 1e6, refillPerSecond: 1e6 };
const serve = (external: boolean, walletLinks = generous) => testServer(db.pool, {
  ports: { wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external }) },
  rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous, walletLinks },
});

beforeAll(async () => {
  db = await createDatabase();
  app = await serve(true);
  off = await serve(false);
  [alice, bob] = await Promise.all([createActor(db.pool, "Alice"), createActor(db.pool, "Bob")]);
});
afterAll(async () => {
  await app.close();
  await off.close();
  await db.drop();
});

type Method = "SEP53_MESSAGE" | "SEP10_TRANSACTION";
const ask = async (actor: Actor, wallet: Keypair, method: Method = "SEP53_MESSAGE") => {
  const response = await call(app, actor, "POST", "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method, networkPassphrase: Networks.TESTNET });
  expect(response.statusCode).toBe(200);
  return response.json() as { challengeId: string; payload: string };
};
const sign = (wallet: Keypair, payload: string) => Buffer.from(wallet.sign(sep53Hash(payload))).toString("base64");
const signTransaction = (wallet: Keypair, payload: string, passphrase: string = Networks.TESTNET) => {
  const tx = TransactionBuilder.fromXDR(payload, passphrase);
  tx.sign(wallet);
  return tx.toXDR();
};
const prove = (actor: Actor, body: object) => call(app, actor, "POST", "/v1/wallets/connect/verify", { networkPassphrase: Networks.TESTNET, ...body });
const link = async (actor: Actor, wallet: Keypair) => {
  const made = await ask(actor, wallet);
  return prove(actor, { challengeId: made.challengeId, signature: sign(wallet, made.payload) });
};
const refusal = (response: { statusCode: number; json: () => { error?: { code: string; field?: string } } }) =>
  [response.statusCode, response.json().error?.code, response.json().error?.field];
const unproven = (field: string) => [400, "WALLET_PROOF_REFUSED", field];
const mine = async (actor: Actor) => (await call(app, actor, "GET", "/v1/me/wallets")).json();

describe("P19-T04 external wallet proof", () => {
  it("signs SEP-53 messages as the specification's test vector does", () => {
    const wallet = Keypair.fromSecret("SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW");
    expect(wallet.publicKey()).toBe("GBXFXNDLV4LSWA4VB7YIL5GBD7BVNR22SGBTDKMO2SBZZHDXSKZYCP7L");
    expect(sign(wallet, "Hello, World!")).toBe("fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA==");
  });

  it("links a funding source and nothing more, by message and by transaction", async () => {
    const wallet = Keypair.random();
    const linked = await link(alice, wallet);
    expect(linked.json()).toMatchObject({ address: wallet.publicKey(), status: "VERIFIED", method: "SEP53_MESSAGE", capabilities: ["FUNDING_SOURCE"] });
    const other = Keypair.random();
    const made = await ask(alice, other, "SEP10_TRANSACTION");
    expect((await prove(alice, { challengeId: made.challengeId, transaction: signTransaction(other, made.payload) })).statusCode).toBe(200);
    expect(await mine(alice)).toMatchObject({ account: null, linked: [{ address: wallet.publicKey() }, { address: other.publicKey() }] });
    // No passkey, session or account came of it.
    expect((await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [alice.id])).rows[0].smart_account).toBeNull();
    expect((await db.pool.query("SELECT count(*)::int n FROM credentials WHERE user_id = $1", [alice.id])).rows[0].n).toBe(0);
  });

  it("asks for a transaction the network can never accept, and never one the client chose", async () => {
    const wallet = Keypair.random();
    const made = await ask(alice, wallet, "SEP10_TRANSACTION");
    const tx = TransactionBuilder.fromXDR(made.payload, Networks.TESTNET);
    if (!("source" in tx)) throw new Error("fee bump");
    expect([tx.sequence, tx.source]).toEqual(["0", "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"]);
    expect(tx.operations.map((o) => o.type === "manageData" && o.source === wallet.publicKey() ? o.name : o.type)).toEqual(
      ["localhost auth", "sync app", "sync network", "sync purpose", "sync username", "sync profile", "sync challenge", "sync expires", "sync moves money"]);
    expect(tx.signatures).toHaveLength(0);
    // A signed transaction of the client's own, and the same envelope signed for another network.
    const theirs = await ask(bob, wallet, "SEP10_TRANSACTION");
    expect(refusal(await prove(alice, { challengeId: made.challengeId, transaction: signTransaction(wallet, theirs.payload) }))).toEqual(unproven("PAYLOAD"));
    const again = await ask(alice, wallet, "SEP10_TRANSACTION");
    expect(refusal(await prove(alice, { challengeId: again.challengeId, transaction: signTransaction(wallet, again.payload, Networks.PUBLIC) }))).toEqual(unproven("SIGNATURE"));
  });

  it("refuses a reused, expired or unknown challenge, a wrong signer and another session", async () => {
    const wallet = Keypair.random();
    const made = await ask(alice, wallet);
    const good = { challengeId: made.challengeId, signature: sign(wallet, made.payload) };
    expect((await prove(alice, good)).statusCode).toBe(200);
    expect(refusal(await prove(alice, good))).toEqual(unproven("UNKNOWN"));

    // A failed attempt uses the challenge up as well.
    const wrong = await ask(alice, wallet);
    expect(refusal(await prove(alice, { challengeId: wrong.challengeId, signature: sign(Keypair.random(), wrong.payload) }))).toEqual(unproven("SIGNATURE"));
    expect(refusal(await prove(alice, { challengeId: wrong.challengeId, signature: sign(wallet, wrong.payload) }))).toEqual(unproven("UNKNOWN"));
    // A signature of an earlier challenge does not answer a new one.
    const next = await ask(alice, wallet);
    expect(refusal(await prove(alice, { challengeId: next.challengeId, signature: good.signature }))).toEqual(unproven("SIGNATURE"));

    const stale = await ask(alice, wallet);
    await db.pool.query("UPDATE wallet_challenges SET expires_at = now() - interval '1 second' WHERE id = $1", [stale.challengeId]);
    expect(refusal(await prove(alice, { challengeId: stale.challengeId, signature: sign(wallet, stale.payload) }))).toEqual(unproven("EXPIRED"));
    for (const challengeId of [randomUUID(), "not-a-uuid"]) expect(refusal(await prove(alice, { challengeId, signature: good.signature }))).toEqual(unproven("UNKNOWN"));

    const session = await ask(alice, wallet);
    const elsewhere = { id: alice.id, token: (await createSession(db.pool, alice.id)).token };
    expect(refusal(await prove(elsewhere, { challengeId: session.challengeId, signature: sign(wallet, session.payload) }))).toEqual(unproven("SESSION"));
  });

  it("neither honours nor uses up another member's challenge", async () => {
    const wallet = Keypair.random();
    const made = await ask(alice, wallet);
    const body = { challengeId: made.challengeId, signature: sign(wallet, made.payload) };
    expect(refusal(await prove(bob, body))).toEqual(unproven("UNKNOWN"));
    expect((await prove(alice, body)).statusCode).toBe(200);
  });

  it("refuses a wrong network, a wrong origin and an address that is not a classic account", async () => {
    const wallet = Keypair.random();
    const request = { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET };
    const challenge = (body: object, headers = {}) => call(app, alice, "POST", "/v1/wallets/connect/challenge", body, headers);
    expect(refusal(await challenge({ ...request, networkPassphrase: Networks.PUBLIC }))).toEqual(unproven("NETWORK"));
    expect(refusal(await challenge(request, { origin: "https://evil.example" }))).toEqual([403, "ORIGIN_REFUSED", undefined]);
    for (const address of [TESTNET_SMART_ACCOUNT.webauthnVerifier, `${wallet.publicKey().slice(0, -1)}${wallet.publicKey().endsWith("A") ? "B" : "A"}`, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"]) {
      expect(refusal(await challenge({ ...request, address }))).toEqual([400, "REQUEST_INVALID", "address"]);
    }
    const made = await ask(alice, wallet);
    expect(refusal(await prove(alice, { challengeId: made.challengeId, signature: sign(wallet, made.payload), networkPassphrase: Networks.PUBLIC }))).toEqual(unproven("NETWORK"));
    expect(made.payload).toContain(ORIGIN);
    expect(made.payload).toContain(Networks.TESTNET);

    // The service itself, behind the route's origin check: a challenge of one origin is not answered at another.
    const links = createWalletLinks({ pool: db.pool, client, origins: [ORIGIN, "http://localhost:9999"] });
    const session = "a".repeat(64);
    const there = await links.challenge(alice.id, session, ORIGIN, { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET });
    await expect(links.verify(alice.id, session, "http://localhost:9999", { challengeId: there.challengeId, networkPassphrase: Networks.TESTNET, signature: sign(wallet, there.payload) }))
      .rejects.toMatchObject({ code: "WALLET_PROOF_REFUSED", detail: { field: "ORIGIN" } });
  });

  it("refuses a locked account and one that needs more signers, and accepts one whose key is enough", async () => {
    const [locked, shared, enough, unread] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
    thresholds.set(locked.publicKey(), [0, 0, 0, 0]);
    thresholds.set(shared.publicKey(), [1, 1, 2, 2]);
    thresholds.set(enough.publicKey(), [2, 1, 2, 3]);
    expect(refusal(await link(alice, locked))).toEqual([400, "WALLET_UNSUPPORTED", "KEY_DISABLED"]);
    expect(refusal(await link(alice, shared))).toEqual([400, "WALLET_UNSUPPORTED", "MORE_SIGNERS_NEEDED"]);
    expect((await link(alice, enough)).statusCode).toBe(200);
    // What cannot be read is not linked.
    const made = await ask(alice, unread);
    chainDown = true;
    expect(refusal(await prove(alice, { challengeId: made.challengeId, signature: sign(unread, made.payload) }))).toEqual([503, "READ_UNAVAILABLE", undefined]);
    chainDown = false;
    expect((await mine(alice)).linked.map((w: { address: string }) => w.address)).not.toContain(unread.publicKey());
    // A key switched off after linking is no longer a source.
    const links = createWalletLinks({ pool: db.pool, client, origins: [ORIGIN] });
    await expect(links.requireFundingSource(alice.id, enough.publicKey())).resolves.toMatchObject({ address: enough.publicKey() });
    thresholds.set(enough.publicKey(), [0, 0, 0, 0]);
    await expect(links.requireFundingSource(alice.id, enough.publicKey())).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED" });
  });

  it("lets two members link one address without telling either about the other", async () => {
    const wallet = Keypair.random();
    const first = await link(alice, wallet);
    const second = await link(bob, wallet);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(Object.keys(second.json()).sort()).toEqual(Object.keys(first.json()).sort());
    expect((await mine(bob)).linked).toEqual([second.json()]);
    expect(JSON.stringify(await mine(bob))).not.toContain(alice.id);
  });

  it("does not let a removed wallet be used, removed by somebody else or restored without a new proof", async () => {
    const wallet = Keypair.random();
    const made = await ask(bob, wallet);
    const proof = { challengeId: made.challengeId, signature: sign(wallet, made.payload) };
    const { id } = (await prove(bob, proof)).json();
    const remove = (actor: Actor) => call(app, actor, "DELETE", `/v1/me/wallets/${id}`);
    expect(refusal(await remove(alice))).toEqual([404, "RESOURCE_NOT_FOUND", undefined]);
    expect((await remove(bob)).statusCode).toBe(200);
    expect(refusal(await remove(bob))).toEqual([404, "RESOURCE_NOT_FOUND", undefined]);
    const links = createWalletLinks({ pool: db.pool, client, origins: [ORIGIN] });
    await expect(links.requireFundingSource(bob.id, wallet.publicKey())).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    expect(refusal(await prove(bob, proof))).toEqual(unproven("UNKNOWN"));
    expect((await db.pool.query("SELECT status, capabilities FROM wallet_bindings WHERE id = $1", [id])).rows).toEqual([{ status: "REVOKED", capabilities: [] }]);
    expect((await link(bob, wallet)).json()).toMatchObject({ id, status: "VERIFIED" });
  });

  it("is off unless the flag is set, while reading and removing go on, and attempts are limited", async () => {
    const wallet = Keypair.random();
    const { id } = (await link(alice, wallet)).json();
    const at = (server: FastifyInstance) => call(server, alice, "POST", "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET });
    expect(refusal(await at(off))).toEqual([503, "CAPABILITY_UNAVAILABLE", undefined]);
    expect(refusal(await call(off, alice, "POST", "/v1/wallets/connect/verify", { challengeId: randomUUID(), networkPassphrase: Networks.TESTNET }))).toEqual([503, "CAPABILITY_UNAVAILABLE", undefined]);
    const flag = async (server: FastifyInstance) => (await call(server, alice, "GET", "/v1/capabilities")).json().capabilities
      .find((c: { capability: string }) => c.capability === "wallets.external").status;
    expect([await flag(app), await flag(off)]).toEqual(["ENABLED", "DISABLED"]);
    expect((await call(off, alice, "GET", "/v1/me/wallets")).statusCode).toBe(200);
    expect((await call(off, alice, "DELETE", `/v1/me/wallets/${id}`)).statusCode).toBe(200);
    expect((await call(off, alice, "GET", "/v1/registry/assets")).json().assets.map((a: { symbol: string }) => a.symbol)).toEqual(["XLM", "USDC"]);
    expect((await call(app, null, "GET", "/v1/me/wallets")).statusCode).toBe(401);

    const strict = await serve(true, { capacity: 3, refillPerSecond: 1e-6 });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await at(strict)).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    await strict.close();
  });
});

const actorNamed = async (name: string, username: string | null = null) => {
  const actor = await createActor(db.pool, name);
  if (username) await db.pool.query("UPDATE users SET username = $2 WHERE id = $1", [actor.id, username]);
  return actor;
};

describe("P19-T04 what the wallet signs", () => {
  it("names the app, the network, the member, the purpose, that no money moves and when it ends", async () => {
    const carol = await actorNamed("Carol", "carol_7");
    const wallet = Keypair.random();
    const message = await ask(carol, wallet);
    const { expires_at: expires } = (await db.pool.query("SELECT expires_at FROM wallet_challenges WHERE id = $1", [message.challengeId])).rows[0];
    for (const part of ["App: Sync", `Network: ${Networks.TESTNET}`, "Username: carol_7", `Profile: ${carol.id}`, "Purpose: LINK_FUNDING_SOURCE", "moves no money", `Expires: ${expires.toISOString()}`]) {
      expect(message.payload).toContain(part);
    }
    const made = await ask(carol, wallet, "SEP10_TRANSACTION");
    const tx = TransactionBuilder.fromXDR(made.payload, Networks.TESTNET);
    const data = Object.fromEntries(tx.operations.map((o) => (o.type === "manageData" ? [o.name, Buffer.from(o.value!).toString()] : [o.type, ""])));
    expect(data).toMatchObject({
      "sync app": "Sync", "sync network": Networks.TESTNET, "sync username": "carol_7", "sync profile": carol.id,
      "sync purpose": "LINK_FUNDING_SOURCE", "sync moves money": "no",
    });
    expect(data["sync expires"]).toMatch(/^\d{4}-\d\d-\d\dT/);
    // A member who has no username yet is named as such.
    expect((await ask(await actorNamed("Nameless"), wallet)).payload).toContain("Username: (none yet)");
  });
});

describe("P19-T04 removal, limits and rechecks", () => {
  const links = () => createWalletLinks({ pool: db.pool, client, origins: [ORIGIN] });
  const remove = (actor: Actor, id: string) => call(app, actor, "DELETE", `/v1/me/wallets/${id}`);

  it("ends every challenge for a wallet when it is removed, one being verified included", async () => {
    const dora = await actorNamed("Dora");
    const wallet = Keypair.random();
    const waiting = await ask(dora, wallet);
    const { id } = (await link(dora, wallet)).json();
    expect((await remove(dora, id)).statusCode).toBe(200);
    expect(refusal(await prove(dora, { challengeId: waiting.challengeId, signature: sign(wallet, waiting.payload) }))).toEqual(unproven("UNKNOWN"));
    expect((await mine(dora)).linked).toEqual([]);

    expect((await link(dora, wallet)).statusCode).toBe(200);
    const flying = await ask(dora, wallet);
    let removed = 0;
    during = async () => { removed = (await remove(dora, id)).statusCode; };
    expect(refusal(await prove(dora, { challengeId: flying.challengeId, signature: sign(wallet, flying.payload) }))).toEqual(unproven("UNKNOWN"));
    expect(removed).toBe(200);
    expect((await mine(dora)).linked).toEqual([]);
    // A challenge asked for after the removal works.
    expect((await link(dora, wallet)).statusCode).toBe(200);
  });

  it("holds the cap of ten wallets when many are proved at once", async () => {
    const emil = await actorNamed("Emil");
    const wallets = Array.from({ length: 25 }, () => Keypair.random());
    const made = await Promise.all(wallets.map((w) => ask(emil, w)));
    const answers = await Promise.all(wallets.map((w, i) => prove(emil, { challengeId: made[i]!.challengeId, signature: sign(w, made[i]!.payload) })));
    expect(answers.filter((a) => a.statusCode === 200)).toHaveLength(10);
    expect((await mine(emil)).linked).toHaveLength(10);
  });

  it("clears expired challenges away", async () => {
    const fred = await actorNamed("Fred");
    const old = await ask(fred, Keypair.random());
    await db.pool.query("UPDATE wallet_challenges SET expires_at = now() - interval '1 second' WHERE id = $1", [old.challengeId]);
    const fresh = await ask(fred, Keypair.random());
    expect((await db.pool.query("SELECT id FROM wallet_challenges WHERE user_id = $1", [fred.id])).rows).toEqual([{ id: fresh.challengeId }]);
  });

  it("stops showing a wallet as verified once a recheck finds its signers changed, and keeps the history", async () => {
    const gina = await actorNamed("Gina");
    const wallet = Keypair.random();
    const address = wallet.publicKey();
    thresholds.set(address, [1, 1, 1, 1]);
    const { id } = (await link(gina, wallet)).json();
    sequence = 20;
    thresholds.set(address, [1, 1, 2, 2]);
    await expect(links().requireFundingSource(gina.id, address)).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED" });
    expect((await mine(gina)).linked).toMatchObject([{ id, status: "NOT_VERIFIED", capabilities: [] }]);
    // A node from before the change does not bring it back, by recheck or by a new proof.
    sequence = 15;
    thresholds.set(address, [1, 1, 1, 1]);
    await expect(links().requireFundingSource(gina.id, address)).rejects.toMatchObject({ code: "WALLET_UNSUPPORTED" });
    expect(refusal(await link(gina, wallet))).toEqual([503, "READ_UNAVAILABLE", "BEHIND"]);
    sequence = 30;
    expect((await link(gina, wallet)).json()).toMatchObject({ id, status: "VERIFIED" });
    expect((await remove(gina, id)).statusCode).toBe(200);
    expect((await link(gina, wallet)).statusCode).toBe(200);
    expect((await db.pool.query("SELECT event FROM wallet_binding_events WHERE binding_id = $1 ORDER BY id", [id])).rows.map((r) => r.event))
      .toEqual(["VERIFIED", "NOT_VERIFIED", "VERIFIED", "REVOKED", "VERIFIED"]);
    await expect(db.pool.query("DELETE FROM wallet_binding_events")).rejects.toThrow(/immutable/);
    sequence = 10;
  });
});

describe("P19-T03 the account as listed", () => {
  it("is read from the chain once in a short while, while a money route reads every time", async () => {
    const owner = passkey(1);
    const ledger = accountLedger({ rules: [ruleFor(0, owner)] });
    const actor = await actorNamed("Hana");
    await db.pool.query("UPDATE users SET smart_account = $2, network_id = $3 WHERE id = $1", [actor.id, ACCOUNT, ledger.client.network.networkId]);
    await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
      [owner.credentialId, actor.id, owner.publicKey]);
    const server = await testServer(db.pool, { ports: { wallets: walletPort({ pool: db.pool, client: ledger.client, pins: PINS, origin: ORIGIN, external: false }) } });
    const account = async () => (await call(server, actor, "GET", "/v1/me/wallets")).json().account;

    const first = await account();
    expect(first).toMatchObject({ address: ACCOUNT, status: "VERIFIED" });
    const reads = ledger.state.reads;
    const row = async () => (await db.pool.query("SELECT xmin::text v FROM wallet_bindings WHERE user_id = $1", [actor.id])).rows[0].v;
    const version = await row();
    for (let i = 0; i < 5; i++) expect(await account()).toEqual(first);
    expect([ledger.state.reads, await row()]).toEqual([reads, version]);
    // Display only: the check a money route makes reads again at once.
    const bindings = createAccountBindings({ pool: db.pool, client: ledger.client, ...PINS });
    await bindings.requireVerified(actor.id);
    expect(ledger.state.reads).toBeGreaterThan(reads);
    // After the short while the listing reads again.
    await db.pool.query("UPDATE wallet_bindings SET checked_at = now() - interval '1 minute' WHERE user_id = $1", [actor.id]);
    const before = ledger.state.reads;
    await account();
    expect(ledger.state.reads).toBeGreaterThan(before);
    await server.close();
  });
});
