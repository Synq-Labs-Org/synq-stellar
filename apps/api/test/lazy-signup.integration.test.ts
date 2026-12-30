/**
 * Signing up, and an existing member across the wallet migration. P19-T01: one hundred sign-ups through the real server, services and database, with a fee sponsor and an RPC that count
 * every use. Passkeys are the software authenticator's (EMULATOR). Nothing here reaches a network.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { fixtureContract, LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { keyData, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { png } from "../../../tests/integration/people/images.ts";
import { createPool, migrate, type Pool } from "../../../packages/ledger/src/index.ts";
import { composePorts } from "../src/compose.ts";
import { buildServer } from "../src/server.ts";
import { healthy, ORIGIN } from "./support.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

/** Every call to the network or for a signature, but the passphrase check that must come first. */
const used: string[] = [];
const rpc = new Proxy({}, {
  get: (_target, name) => name === "getNetwork" ? async () => ({ passphrase: TESTNET_PASSPHRASE })
    : name === "then" ? undefined : async () => { used.push(`rpc.${String(name)}`); throw new Error("no network in this test"); },
}) as RpcPort;
const client = createChainClient({ rpcUrl: "https://rpc.invalid", server: rpc });
const signer = {
  publicKey: Keypair.random().publicKey(),
  async signEnvelope(): Promise<never> { used.push("sponsor.signEnvelope"); throw new Error("nothing may be signed in this test"); },
};
const elsewhere = (name: string) => async (): Promise<never> => { used.push(name); throw new Error(name); };

const ADMIN = testDatabaseUrl();
let db: { pool: Pool; drop(): Promise<void> };
let app: FastifyInstance;

/**
 * Every connection opened by any code in this process, apart from those to the database: a fetch, an HTTP request or a
 * bare socket, whether or not it went through an injected client. TLS and `fetch` sockets connect through here too.
 */
function watchNetwork() {
  const opened: string[] = [];
  const real = Socket.prototype.connect;
  const realFetch = globalThis.fetch;
  const database = new URL(ADMIN);
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    // Node passes its own callers' arguments on as one array.
    const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    const { port, host, path } = typeof first === "object" && first !== null
      ? (first as { port?: unknown; host?: string; path?: string }) : { port: first, host: typeof second === "string" ? second : undefined, path: undefined };
    if (String(port) !== database.port || (host ?? "localhost") !== database.hostname) opened.push(`${host ?? "localhost"}:${String(port ?? path)}`);
    return real.apply(this, args as never);
  } as typeof real;
  globalThis.fetch = async (input, init) => {
    opened.push(`fetch ${input instanceof Request ? input.url : String(input)}`);
    return realFetch(input, init);
  };
  return { opened, restore() { Socket.prototype.connect = real; globalThis.fetch = realFetch; } };
}

const sourceMigrations = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url)).replace(/\/$/, "");

async function emptyDatabase(directory: string) {
  const name = `sync_api_test_${randomBytes(6).toString("hex")}`;
  const admin = createPool(ADMIN);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  await migrate(pool, directory);
  return {
    pool,
    async drop() {
      await pool.end();
      while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount) await new Promise((done) => setTimeout(done, 20));
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}

async function server(pool: Pool, chain = client): Promise<FastifyInstance> {
  const composed = composePorts({
    pool, client: chain, publicOrigin: ORIGIN, sponsor: signer, allowEmulator: true, externalWallets: true, poll: { attempts: 1, intervalMs: 1 },
    groups: {
      agent: Keypair.random().publicKey(),
      cctp: { source: new Proxy({}, { get: (_t, n) => elsewhere(`cctp.${String(n)}`) }) as never, attestations: {} as never, route: elsewhere("cctp.route") },
    },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  return buildServer({
    publicOrigin: ORIGIN, pool, health: healthy, logger: false, registrationsPerIpPerDay: 1000,
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous, names: generous, search: generous },
    ports: composed.ports, ...(composed.deployment ? { deployment: composed.deployment } : {}),
  });
}

beforeAll(async () => {
  db = await emptyDatabase(sourceMigrations);
  app = await server(db.pool);
}, 60_000);
afterAll(async () => {
  await app.close();
  await db.drop();
});

interface Member { cookie: string; id: string }

async function send(member: Member | null, method: "GET" | "POST", url: string, body?: object) {
  const response = await app.inject({
    method, url,
    headers: { ...(member ? { cookie: member.cookie } : {}), ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" }) },
    ...(method === "GET" ? {} : { payload: JSON.stringify(body ?? {}) }),
  });
  expect([url, response.statusCode]).toEqual([url, 200]);
  return { body: response.json(), cookie: String(response.headers["set-cookie"] ?? "").split(";")[0]! };
}

async function signUp(n: number, invite?: string, device = new SoftwareAuthenticator(ORIGIN)): Promise<Member & { passkey: string }> {
  const challenge = (await send(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: `Member ${n}`, username: `member_${n}`, ...(invite ? { invite } : {}) })).body;
  const attestation = device.register(challenge.publicKey);
  const verified = await send(null, "POST", "/v1/auth/verify", { challengeId: challenge.challengeId, credential: { type: "REGISTRATION", ...attestation } });
  return { cookie: verified.cookie, id: verified.body.user.id, passkey: attestation.credentialId };
}

const count = async (table: string) => Number((await db.pool.query(`SELECT count(*) n FROM ${table}`)).rows[0].n);

describe("P19-T01 signing up costs nothing on chain", () => {
  it("creates 100 members with profiles, contacts, chats, group drafts and invitations and touches no chain or sponsor", async () => {
    const network = watchNetwork();
    onTestFinished(() => network.restore());
    // The watch itself notices a direct fetch and a bare socket, to a port nothing listens on.
    await fetch("http://127.0.0.1:9/").catch(() => null);
    await new Promise<void>((done) => connect(9, "127.0.0.1").on("error", () => done()));
    expect(network.opened).toEqual(expect.arrayContaining(["fetch http://127.0.0.1:9/", "127.0.0.1:9"]));
    network.opened.length = 0;

    const host = await signUp(0);
    const { token } = (await send(host, "POST", "/v1/me/invite-link")).body;
    const members = [host];
    for (let n = 1; n < 100; n++) {
      // Half arrive by the host's invite link, which asks them to connect.
      const member = await signUp(n, n % 2 ? token : undefined);
      members.push(member);
      await send(member, "POST", "/v1/me/photo", { image: png().toString("base64") });
    }
    const groups: string[] = [];
    for (const owner of members.filter((_, i) => i % 10 === 0)) groups.push((await send(owner, "POST", "/v1/groups", { name: "Draft group" })).body.id);
    for (let n = 1; n < 100; n++) {
      const member = members[n]!;
      const ownerIndex = Math.floor(n / 10) * 10;
      const owner = members[ownerIndex]!;
      if (n === ownerIndex) continue;
      await send(owner, "POST", "/v1/people/requests", { personId: member.id });
      const incoming = (await send(member, "GET", "/v1/people")).body.incoming;
      for (const request of incoming) await send(member, "POST", `/v1/people/requests/${request.requestId}/accept`);
      const chat = (await send(owner, "GET", "/v1/people")).body.chats.find((c: { person: { userId: string } }) => c.person.userId === member.id);
      await send(owner, "POST", `/v1/chats/${chat.chatId}/messages`, { text: "welcome" });
      const invited = (await send(owner, "POST", `/v1/groups/${groups[ownerIndex / 10]}/invitations`, { personId: member.id })).body;
      if (n % 3) await send(member, "POST", `/v1/group-invitations/${invited.invitationId}/accept`);
    }
    // Everything a new member can look at, wallets and account included.
    for (const member of members) {
      expect((await send(member, "GET", "/v1/account")).body.address ?? null).toBeNull();
      expect((await send(member, "GET", "/v1/me/wallets")).body).toMatchObject({ account: null, linked: [] });
    }

    expect(used).toEqual([]);
    expect(network.opened).toEqual([]);
    expect({ users: await count("users"), contacts: await count("contacts") >= 90, messages: await count("direct_messages"), groups: await count("groups"), invitations: await count("group_invitations") })
      .toEqual({ users: 100, contacts: true, messages: 90, groups: 10, invitations: 90 });
    for (const table of ["executions", "sponsor_usage", "operations", "group_contracts", "work_outbox", "activation_grants", "sponsor_budget_entries", "wallet_bindings"]) {
      expect([table, await count(table)]).toEqual([table, 0]);
    }
    expect((await db.pool.query("SELECT count(*)::int n FROM users WHERE smart_account IS NOT NULL")).rows[0].n).toBe(0);

    // The counters do count: asking for an account, which is the paid action, reaches the network.
    const response = await app.inject({ method: "POST", url: "/v1/account/deployment", headers: { cookie: host.cookie, origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" }, payload: "{}" });
    expect(response.statusCode).not.toBe(200);
    expect(used.length).toBeGreaterThan(0);
  }, 120_000);
});

describe("P19-T02 an existing member after the wallet migration", () => {
  it("signs in with the same passkey to the same account, groups, messages and history", async () => {
    const directory = mkdtempSync(join(tmpdir(), "sync-migrations-"));
    // Today's server starts the sessions and makes the group, and it writes the columns 0029 and 0031 add and reads the ones 0035, 0044 and 0049 add. What 0029 does to old rows is checked in the migration tests.
    const there = (f: string) => f < "0019" || f.startsWith("0029") || f.startsWith("0031") || f.startsWith("0032") || f.startsWith("0035") || f.startsWith("0044") || f.startsWith("0049");
    for (const file of readdirSync(sourceMigrations).filter(there)) cpSync(join(sourceMigrations, file), join(directory, file));
    const old = await emptyDatabase(directory);
    const current = app;
    // A member with an account is asked for on chain at sign-in, so this server has a chain that holds it.
    const chain = new LocalChain();
    const account = fixtureContract("an account from before the migration");
    app = await server(old.pool, chain.client());
    try {
      const device = new SoftwareAuthenticator(ORIGIN);
      const member = await signUp(1, undefined, device);
      const friend = await signUp(2);
      await send(member, "POST", "/v1/people/requests", { personId: friend.id });
      const request = (await send(friend, "GET", "/v1/people")).body.incoming[0];
      await send(friend, "POST", `/v1/people/requests/${request.requestId}/accept`);
      const chat = (await send(member, "GET", "/v1/people")).body.chats[0].chatId;
      await send(member, "POST", `/v1/chats/${chat}/messages`, { text: "before" });
      const group = (await send(member, "POST", "/v1/groups", { name: "Old group" })).body.id;
      await send(member, "POST", `/v1/groups/${group}/messages`, { text: "hello group" });
      await old.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [member.id, account]);
      const key = (await old.pool.query<{ public_key: Buffer }>("SELECT public_key FROM credentials WHERE credential_id = $1", [member.passkey])).rows[0]!.public_key;
      chain.contracts.set(account, {
        wasmHash: TESTNET_SMART_ACCOUNT.accountWasmHash, nextId: 1,
        rules: [{ id: 0, name: "owner", verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: keyData({ credentialId: member.passkey, publicKey: key }) }],
      });
      const urls = ["/v1/groups", `/v1/groups/${group}`, `/v1/groups/${group}/messages`, "/v1/people", `/v1/chats/${chat}/messages`, "/v1/me"];
      const read = async (as: Member) => Promise.all(urls.map(async (url) => (await send(as, "GET", url)).body));
      const before = await read(member);
      const rows = async () => (await old.pool.query("SELECT u.id, u.smart_account, c.credential_id, c.public_key, c.role, c.sign_count FROM users u JOIN credentials c ON c.user_id = u.id ORDER BY 1, 3")).rows;
      const identity = await rows();

      expect(await migrate(old.pool, sourceMigrations)).toEqual(readdirSync(sourceMigrations).filter((f) => !there(f)).sort());
      expect(await rows()).toEqual(identity);
      const challenge = (await send(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" })).body;
      const signedIn = await send(null, "POST", "/v1/auth/verify", {
        challengeId: challenge.challengeId, credential: { type: "ASSERTION", ...device.get(member.passkey, challenge.publicKey.challenge) },
      });
      expect(signedIn.body.user.id).toBe(member.id);
      expect(await read({ cookie: signedIn.cookie, id: member.id })).toEqual(before);
    } finally {
      await app.close();
      app = current;
      await old.drop();
    }
  }, 120_000);
});
