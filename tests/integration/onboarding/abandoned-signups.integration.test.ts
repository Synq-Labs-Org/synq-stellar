/**
 * O-A36: 100 people sign up by email code and 20 by wallet through the real server and database, finish a profile and
 * leave. Nothing is made on chain and nothing is paid for. Mail goes to a test adapter (a double, not a provider), the
 * wallets are random test keypairs, and the RPC and fee sponsor count every use.
 */
import { randomUUID } from "node:crypto";
import { connect, Socket } from "node:net";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createEmailOutboxWorker } from "../../../apps/api/src/sign-in/email/outbox.ts";
import { healthy, ORIGIN } from "../../../apps/api/test/support.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, sep53Hash } from "../../../packages/identity/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

type App = Awaited<ReturnType<typeof buildServer>>;

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const keys = emailKeys({ EMAIL_LOOKUP_KEY: Buffer.alloc(32, 5).toString("base64"), EMAIL_KEYS: `k1:${Buffer.alloc(32, 6).toString("base64")}` })!;

/** Reading whether a wallet's account exists is all a wallet sign-in may ask of the network: none does, here. */
let accountReads = 0;
const used: string[] = [];
const rpc = new Proxy({}, {
  get: (_target, name) => {
    if (name === "then") return undefined;
    if (name === "getNetwork") return async () => ({ passphrase: TESTNET_PASSPHRASE });
    return async (...args: { type?: string }[]) => {
      if (name === "getLedgerEntries" && args.every((key) => key.type === "account")) {
        accountReads++;
        return { latestLedger: 100, entries: [] };
      }
      used.push(`rpc.${String(name)}`);
      throw new Error("no network in this test");
    };
  },
}) as RpcPort;
const sponsor = {
  publicKey: Keypair.random().publicKey(),
  async signEnvelope(): Promise<never> { used.push("sponsor.signEnvelope"); throw new Error("nothing may be signed in this test"); },
};

const mail = new Map<string, string>();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: App;
let outbox: ReturnType<typeof createEmailOutboxWorker>;

beforeAll(async () => {
  db = await temporaryDatabase();
  const composed = composePorts({
    pool: db.pool, client: createChainClient({ rpcUrl: "https://rpc.invalid", server: rpc }), publicOrigin: ORIGIN, sponsor,
    allowEmulator: true, walletLogin: true, externalWallets: true, poll: { attempts: 1, intervalMs: 1 },
    // Above the 120 sign-ups: the cap on the day's emails is tested elsewhere.
    email: { keys, limits: { serviceSendsPerUtcDay: 1000 } },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, health: healthy, logger: false,
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous, names: generous },
    ports: composed.ports, ...(composed.deployment ? { deployment: composed.deployment } : {}),
  });
  outbox = createEmailOutboxWorker({
    pool: db.pool, keys,
    adapter: { async send(input) { mail.set(input.recipient, /\b\d{6}\b/.exec(input.text)![0]); return { state: "ACCEPTED", providerMessageId: randomUUID() }; } },
  });
});
afterAll(async () => {
  await app?.close();
  await db?.drop();
});

/** Every connection this process opens other than to the database, and every fetch. */
function watchNetwork(databaseUrl: string) {
  const opened: string[] = [];
  const real = Socket.prototype.connect;
  const realFetch = globalThis.fetch;
  const database = new URL(databaseUrl);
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

/** One person, on their own network address, with their own cookies. */
function visitor(n: number) {
  const cookies = new Map<string, string>();
  return async (method: "GET" | "POST", url: string, body?: object) => {
    const response = await app.inject({
      method, url, remoteAddress: `10.1.${Math.floor(n / 200)}.${(n % 200) + 1}`,
      headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" }),
      },
      ...(method === "GET" ? {} : { payload: JSON.stringify(body ?? {}) }),
    });
    expect([url, response.statusCode]).toEqual([url, 200]);
    for (const set of [response.headers["set-cookie"] ?? []].flat()) {
      const [name, value] = String(set).split(";")[0]!.split("=") as [string, string];
      cookies.set(name, value);
    }
    return response.json();
  };
}

async function finishAndLeave(ask: ReturnType<typeof visitor>, n: number) {
  expect((await ask("POST", "/v1/me/profile", { username: `visitor_${n}`, displayName: `Visitor ${n}` })).username).toBe(`visitor_${n}`);
  expect((await ask("GET", "/v1/account")).address ?? null).toBeNull();
  expect(await ask("GET", "/v1/me/wallets")).toMatchObject({ account: null, linked: [] });
  await ask("POST", "/v1/auth/logout");
}

const count = async (table: string) => Number((await db.pool.query(`SELECT count(*) n FROM ${table}`)).rows[0].n);

describe("sign-ups that are then abandoned", () => {
  it("leave members and nothing else: no account, no transaction, no sponsor spend, no connection but the database's", async () => {
    const network = watchNetwork(db.url);
    onTestFinished(() => network.restore());
    // The watch notices a direct fetch and a bare socket, to a port nothing listens on.
    await fetch("http://127.0.0.1:9/").catch(() => null);
    await new Promise<void>((done) => connect(9, "127.0.0.1").on("error", () => done()));
    expect(network.opened).toEqual(expect.arrayContaining(["fetch http://127.0.0.1:9/", "127.0.0.1:9"]));
    network.opened.length = 0;

    for (let n = 0; n < 100; n++) {
      const ask = visitor(n);
      const email = `visitor${n}@example.com`;
      await ask("GET", "/v1/auth/options");
      const { challengeId } = await ask("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email });
      while (await outbox.tick());
      expect((await ask("POST", "/v1/auth/email/verify", { challengeId, code: mail.get(email) })).result).toBe("SIGNED_IN");
      await finishAndLeave(ask, n);
    }
    for (let n = 100; n < 120; n++) {
      const ask = visitor(n);
      const wallet = Keypair.random();
      await ask("GET", "/v1/auth/options");
      const made = await ask("POST", "/v1/auth/wallet/challenge", { purpose: "SIGN_IN", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
      const signature = Buffer.from(wallet.sign(sep53Hash(made.payload))).toString("base64");
      expect((await ask("POST", "/v1/auth/wallet/verify", { challengeId: made.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature })).result).toBe("SIGNED_IN");
      await finishAndLeave(ask, n);
    }

    expect(network.opened).toEqual([]);
    expect(used).toEqual([]);
    expect(accountReads).toBe(20);
    expect(mail.size).toBe(100);
    expect([await count("users"), await count("login_methods WHERE kind = 'EMAIL'"), await count("login_methods WHERE kind = 'WALLET'")]).toEqual([120, 100, 20]);
    for (const table of ["executions", "sponsor_usage", "operations", "activation_grants", "sponsor_budget_entries", "wallet_bindings", "group_contracts", "work_outbox",
      "users WHERE smart_account IS NOT NULL", "sessions WHERE revoked_at IS NULL"]) {
      expect([table, await count(table)]).toEqual([table, 0]);
    }

    // The counters do count: asking for an account, which is the paid action, reaches the network.
    const ask = visitor(150);
    await ask("GET", "/v1/auth/options");
    const { challengeId } = await ask("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email: "stayer@example.com" });
    while (await outbox.tick());
    await ask("POST", "/v1/auth/email/verify", { challengeId, code: mail.get("stayer@example.com") });
    await expect(ask("POST", "/v1/account/deployment")).rejects.toThrow();
  });
});
