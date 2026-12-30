/**
 * O-A09: what comes back for an address that belongs to somebody and for one that belongs to nobody is the same: status,
 * body shape, header names, and the database statements it took to say it. Wall-clock time is not measured.
 */
import type { buildServer } from "../../../apps/api/src/server.ts";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { testServer } from "../../../apps/api/test/support.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, outboxUse, parseEmail, recordStepUp, stepTarget } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { createPool, withTransaction, type Pool } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { routes } from "../../../packages/schemas/src/index.ts";
import { LocalChain } from "../identity-api/local-chain.ts";
import { ORIGIN } from "../identity-api/support.ts";

type App = Awaited<ReturnType<typeof buildServer>>;
type Response = Awaited<ReturnType<typeof post>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const keys = emailKeys({ EMAIL_LOOKUP_KEY: Buffer.alloc(32, 11).toString("base64"), EMAIL_KEYS: `k1:${Buffer.alloc(32, 12).toString("base64")}` })!;
/** Three kinds of address somebody has, and one nobody has. */
const KNOWN = ["only.email@example.com", "with.passkey@example.com", "with.account@example.com"];
const NOBODY = "nobody.at.all@example.com";
const knownWallet = Keypair.random().publicKey();

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let pool: Pool;
let app: App;
let statements: string[] | null = null;

beforeAll(async () => {
  db = await temporaryDatabase();
  // A pool of the server's own, so that everything it asks the database can be written down.
  pool = createPool(db.url);
  pool.on("connect", (client) => {
    const real = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as { query: unknown }).query = (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
      statements?.push(text.replace(/\s+/g, " ").trim());
      return real(...args);
    };
  });
  const { ports } = composePorts({ pool, client: new LocalChain().client(), publicOrigin: ORIGIN, walletLogin: true, email: { keys, limits: { resendCooldownSeconds: 0 } } });
  app = await testServer(pool, { ports });

  for (const [n, text] of KNOWN.entries()) {
    const id = randomUUID();
    const address = parseEmail(text);
    await db.pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1,'Known',$2,$3)", [id, "a".repeat(64), n === 2 ? `C${"A".repeat(55)}` : null]);
    await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES ($1,$2,'EMAIL',$3,$4)", [randomUUID(), id, keys.lookup(address), keys.seal(address.deliver, "address")]);
    if (n > 0) await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')", [randomUUID(), id, Buffer.from("04", "hex")]);
    if (n === 0) await db.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)", [randomUUID(), id, "b".repeat(64), knownWallet]);
  }
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});
// The same history for every address asked about.
beforeEach(async () => {
  await db.pool.query("TRUNCATE email_outbox, email_challenges, login_usage, api_idempotency, wallet_login_challenges CASCADE");
});

let caller = 0;
const post = (url: string, body: unknown, cookies: string[] = [], ip = `10.2.0.${++caller % 250}`) => app.inject({
  method: "POST", url, payload: JSON.stringify(body), remoteAddress: ip,
  headers: { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json", ...(cookies.length ? { cookie: cookies.join("; ") } : {}) },
});

/** A value's keys and types, all the way down. */
const shape = (value: unknown): unknown => value !== null && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "requestId" ? "id" : shape(v)]).sort())
  : typeof value;
const seen = (response: Response) => ({
  status: response.statusCode,
  headers: Object.keys(response.headers).sort(),
  body: shape(response.json()),
  error: response.statusCode === 200 ? null : response.json().error.code as string,
});

const tables = async (): Promise<Record<string, number>> => Object.fromEntries(await Promise.all(["users", "sessions", "login_methods", "email_challenges", "email_outbox", "login_usage", "registration_usage"].map(
  async (t) => [t, Number((await db.pool.query(`SELECT count(*) n FROM ${t}`)).rows[0].n)])));

/** One request: what the caller sees, what the database was asked, and what rows it left. */
async function observe(run: () => Promise<Response>) {
  const before = await tables();
  statements = [];
  const response = await run();
  const asked = statements;
  statements = null;
  const after = await tables();
  return { response, seen: { ...seen(response), asked, added: Object.fromEntries(Object.entries(after).map(([t, n]) => [t, n - before[t]!])) } };
}

/** Does the same with every address and expects the unknown one to be indistinguishable. */
async function alike<T>(steps: (email: string) => Promise<T>): Promise<T> {
  const nobody = await steps(NOBODY);
  for (const email of KNOWN) {
    await db.pool.query("TRUNCATE email_outbox, email_challenges, login_usage, api_idempotency CASCADE");
    expect(await steps(email), email).toEqual(nobody);
  }
  return nobody;
}

const start = (email: string, cookies: string[] = [], ip?: string) => post(routes.emailStart.path, { purpose: "SIGN_IN", email }, cookies, ip);
const flowOf = (response: Response) => String(response.headers["set-cookie"]).split(";")[0]!;

describe("an address that is known here and one that is not", () => {
  it("records the statements it is meant to compare", async () => {
    const { seen: found } = await observe(() => start(NOBODY));
    expect(found.status).toBe(200);
    expect(found.asked.length).toBeGreaterThan(8);
    expect(found.asked.some((s) => s.startsWith("INSERT INTO email_challenges"))).toBe(true);
  });

  it("answers a request for a code, a resend and a wrong code alike", async () => {
    const all = await alike(async (email) => {
      const first = await observe(() => start(email));
      const flow = flowOf(first.response);
      const { challengeId } = first.response.json() as { challengeId: string };
      const again = await observe(() => post(routes.emailResend.path, { challengeId }, [flow]));
      const sent = (await db.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE challenge_id = $1 AND generation = 2", [challengeId])).rows[0]!;
      const { code } = JSON.parse(keys.open(sent.sealed, outboxUse(sent.id))) as { code: string };
      const guess = code === "000000" ? "000001" : "000000";
      const wrong = [];
      for (let i = 0; i < 4; i++) wrong.push((await observe(() => post(routes.emailVerify.path, { challengeId, code: guess }, [flow]))).seen);
      return [first.seen, again.seen, wrong];
    });
    expect(all[0]).toMatchObject({ status: 200, added: { email_challenges: 1, email_outbox: 1, users: 0 } });
  });

  it("answers alike once the hourly allowance is used up", async () => {
    const all = await alike(async (email) => {
      const answers = [];
      for (let i = 0; i < 4; i++) answers.push((await observe(() => start(email))).seen);
      return answers;
    });
    expect((all as { error: string | null }[]).map((a) => a.error)).toEqual([null, null, null, "RATE_LIMITED"]);
  });

  it("tells a signed-in member who asks to link an address nothing about whose it is", async () => {
    const member = randomUUID();
    await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1,'Asker',$2)", [member, "a".repeat(64)]);
    await db.pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')", [randomUUID(), member, Buffer.from("04", "hex")]);
    const token = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
    const hash = (await db.pool.query<{ h: string }>("SELECT encode(sha256($1::bytea), 'hex') h", [Buffer.from(token)])).rows[0]!.h;
    await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,now()+interval '1 hour')", [hash, member]);
    await alike(async (email) => {
      await withTransaction(db.pool, (c) => recordStepUp(c, member, hash, { action: "LINK_EMAIL", target: stepTarget("LINK_EMAIL", keys.lookup(parseEmail(email))) }, "PASSKEY"));
      const found = (await observe(() => post(routes.emailStart.path, { purpose: "LINK", email }, [`sync_session=${token}`]))).seen;
      expect(found.status).toBe(200);
      return found;
    });
  });

  it("answers a wallet's challenge alike", async () => {
    const ask = async (address: string) => (await observe(() => post(routes.walletLoginChallenge.path,
      { purpose: "SIGN_IN", address, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }))).seen;
    const unknown = await ask(Keypair.random().publicKey());
    expect(unknown.status).toBe(200);
    expect(await ask(knownWallet)).toEqual(unknown);
  });
});
