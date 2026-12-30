/**
 * O-A61: email and wallet sign-in switched on, used, switched off and switched on again over one database. While off the
 * server is the whole app (the tenancy world, with its group, vault and account), so the ways out are its real ones.
 * Passkeys are the software authenticator's (EMULATOR), mail stays in the outbox and the chain is a fixture.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { EXIT_ROUTES } from "../../../apps/api/src/server.ts";
import { call, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, outboxUse, parseEmail, sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { routes, type RouteDef, type RouteName } from "../../../packages/schemas/src/index.ts";
import { ORIGIN, signInRequest, sponsorSigner, type Http } from "../identity-api/support.ts";
import { createWorld, type World } from "../tenancy/world.ts";

type App = Awaited<ReturnType<typeof testServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

const keys = emailKeys({ EMAIL_LOOKUP_KEY: Buffer.alloc(32, 9).toString("base64"), EMAIL_KEYS: `k1:${Buffer.alloc(32, 10).toString("base64")}` })!;
const wallet = Keypair.random();

let w: World;
/** The person on each session, made while sign-in was on. */
let emailOnly: Actor, walletOnly: Actor, aliceByEmail: Actor;
/** A code asked for before the switch and not yet typed. */
let waiting: { flow: string; challengeId: string; code: string };
let kept: Record<string, string[]>;
let counts: Record<string, number>;

async function switchedOn(): Promise<App> {
  const { ports } = composePorts({ pool: w.pool, client: w.chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, email: { keys } });
  return testServer(w.pool, { ports });
}

const post = (app: App, url: string, body: unknown, cookie = "") => app.inject({
  method: "POST", url, payload: JSON.stringify(body),
  headers: { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json", cookie },
});
const cookie = (response: Awaited<ReturnType<typeof post>>, name: string) =>
  [response.headers["set-cookie"] ?? []].flat().map(String).find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
const actorOf = (response: Awaited<ReturnType<typeof post>>): Actor => {
  expect(response.statusCode, response.body).toBe(200);
  return { id: response.json().session.user.id, token: cookie(response, "sync_session").split("=")[1]! };
};

async function askCode(app: App, email: string) {
  const started = await post(app, routes.emailStart.path, { purpose: "SIGN_IN", email });
  expect(started.statusCode, started.body).toBe(200);
  const { challengeId } = started.json() as { challengeId: string };
  const sent = (await w.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE challenge_id = $1", [challengeId])).rows[0]!;
  return { flow: cookie(started, "sync_flow"), challengeId, code: (JSON.parse(keys.open(sent.sealed, outboxUse(sent.id))) as { code: string }).code };
}
const byEmail = async (app: App, email: string) => {
  const { flow, challengeId, code } = await askCode(app, email);
  return actorOf(await post(app, routes.emailVerify.path, { challengeId, code }, flow));
};
const byWallet = async (app: App) => {
  const made = await post(app, routes.walletLoginChallenge.path, { purpose: "SIGN_IN", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE });
  const { challengeId, payload } = made.json() as { challengeId: string; payload: string };
  const signature = Buffer.from(wallet.sign(sep53Hash(payload))).toString("base64");
  return actorOf(await post(app, routes.walletLoginVerify.path, { challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature }, cookie(made, "sync_flow")));
};

const KEPT = ["users", "credentials", "login_methods", "memberships", "contacts", "direct_chats", "direct_messages"];
/** Where a row moves on with use (a passkey's counter, a chat's read marks), only what identifies it. */
const COLUMNS: Record<string, string> = { credentials: "(credential_id, user_id, public_key, role, revoked_at)", direct_chats: "(id, a, b)" };
const keptRows = async () => Object.fromEntries(await Promise.all(KEPT.map(async (t) =>
  [t, (await w.pool.query<{ r: string }>(`SELECT ${COLUMNS[t] ?? "x"}::text r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)])));
const tableCounts = async () => {
  const { rows } = await w.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  const found: Record<string, number> = {};
  for (const { tablename } of rows) found[tablename] = (await w.pool.query(`SELECT count(*)::int n FROM "${tablename}"`)).rows[0].n;
  return found;
};

beforeAll(async () => {
  w = await createWorld();
  const on = await switchedOn();
  try {
    emailOnly = await byEmail(on, "only.email@example.com");
    walletOnly = await byWallet(on);
    for (const [who, name] of [[emailOnly, "only_email"], [walletOnly, "only_wallet"]] as const) {
      expect((await call(on, who, "POST", routes.completeProfile.path, { username: name, displayName: name })).statusCode).toBe(200);
      const asked = await w.ok(who, "POST", "/v1/people/requests", { personId: w.alice.id });
      const chat = await w.ok(w.alice, "POST", `/v1/people/requests/${asked.person.requestId}/accept`);
      await w.ok(who, "POST", `/v1/chats/${chat.chatId}/messages`, { text: `from ${name}` });
    }
    const address = parseEmail("alice.too@example.com");
    await w.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES ($1,$2,'EMAIL',$3,$4)",
      [randomUUID(), w.alice.id, keys.lookup(address), keys.seal(address.deliver, "address")]);
    aliceByEmail = await byEmail(on, "alice.too@example.com");
    expect(aliceByEmail.id).toBe(w.alice.id);
    waiting = await askCode(on, "not.yet@example.com");
  } finally {
    await on.close();
  }
  kept = await keptRows();
  counts = await tableCounts();
});
afterAll(async () => { await w?.close(); });

const url = (name: RouteName): string => {
  const path = (routes[name] as RouteDef).path;
  const id = {
    submitSignature: w.operation.operationId, consentOperation: w.operation.operationId, submitAccountSignature: w.accountOperation.operationId,
    execution: w.executionId, funding: w.referenced, fundingCancellation: w.referenced,
  }[name as string] ?? w.groupId;
  return path.replace(":requestId", path.includes("asset-vault") ? "a".repeat(64) : "1").replace(":hash", "a".repeat(64)).replace(":id", id);
};

describe("with email and wallet sign-in switched off again", () => {
  it("offers neither and starts nothing, and a code asked for before signs nobody in", async () => {
    const options = await call(w.app, null, "GET", routes.signInOptions.path);
    expect(options.json()).toEqual({ email: false, wallet: false });
    const attempts = [
      post(w.app, routes.emailStart.path, { purpose: "SIGN_IN", email: "only.email@example.com" }),
      post(w.app, routes.emailResend.path, { challengeId: waiting.challengeId }, waiting.flow),
      post(w.app, routes.emailVerify.path, { challengeId: waiting.challengeId, code: waiting.code }, waiting.flow),
      post(w.app, routes.walletLoginChallenge.path, { purpose: "SIGN_IN", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE }),
      post(w.app, routes.walletLoginVerify.path, { challengeId: randomUUID(), networkPassphrase: TESTNET_PASSPHRASE, signature: "AAAA" }),
    ];
    for (const response of await Promise.all(attempts)) expect([response.statusCode, response.json().error.code]).toEqual([503, "CAPABILITY_UNAVAILABLE"]);
    expect(await keptRows()).toEqual(kept);
    expect((await w.pool.query("SELECT status FROM email_challenges WHERE id = $1", [waiting.challengeId])).rows[0].status).toBe("OPEN");
  });

  it("keeps sessions made by email and by wallet working, with their profile, contacts and chats", async () => {
    for (const who of [emailOnly, walletOnly]) {
      for (const path of ["/v1/auth/session", "/v1/me", "/v1/people", "/v1/me/login-methods", "/v1/me/sessions", "/v1/account", "/v1/groups"]) {
        expect([path, (await call(w.app, who, "GET", path)).statusCode]).toEqual([path, 200]);
      }
      const chat = (await w.ok(who, "GET", "/v1/people")).chats[0].chatId as string;
      expect((await w.ok(who, "GET", `/v1/chats/${chat}/messages`)).messages).toHaveLength(1);
      await w.ok(who, "POST", `/v1/chats/${chat}/messages`, { text: "still here" });
    }
  });

  it("signs a passkey member in", async () => {
    const http: Http = async (session, method, path, body) => {
      const response = await call(w.app, null, method, path, body, session ? { cookie: session } : {});
      return { status: response.statusCode, body: response.json(), cookie: null };
    };
    const signedIn = await http(null, "POST", "/v1/auth/verify", await signInRequest(http, w.alice.device, w.alice.passkey));
    expect([signedIn.status, signedIn.body.user?.id]).toEqual([200, w.alice.id]);
  });

  it("admits every way out, to a passkey session and to one made by email before the switch", async () => {
    expect(EXIT_ROUTES.size).toBeGreaterThan(20);
    for (const name of EXIT_ROUTES) {
      const route = routes[name] as RouteDef;
      const answers = [];
      for (const who of [aliceByEmail, w.alice]) {
        const response = await call(w.app, who, route.method, url(name), route.method === "POST" ? {} : undefined);
        const code = response.statusCode === 200 ? "" : response.json().error.code as string;
        expect(["UNAUTHENTICATED", "SESSION_EXPIRED", "CONFIRMATION_REQUIRED", "ORIGIN_REFUSED", "RATE_LIMITED", "ROUTE_NOT_FOUND", "INTERNAL"], name).not.toContain(code);
        answers.push([response.statusCode, code]);
      }
      // How the member signed in makes no difference to what an exit answers.
      expect(answers[0], name).toEqual(answers[1]);
    }
  });

  it("lets the member stop the agent and finish it with their passkey", async () => {
    const before = w.chain.sent.length;
    const prepared = await w.ok(w.alice, "POST", `/v1/groups/${w.groupId}/pause`);
    await w.sign(w.alice, prepared);
    expect(w.chain.sent.length).toBeGreaterThan(before);
  });
});

describe("switched on again", () => {
  it("finds the same members by the same email, wallet and passkey, with no row lost", async () => {
    const on = await switchedOn();
    try {
      expect((await call(on, null, "GET", routes.signInOptions.path)).json()).toEqual({ email: true, wallet: true });
      expect((await byEmail(on, "Only.Email@example.com")).id).toBe(emailOnly.id);
      expect((await byWallet(on)).id).toBe(walletOnly.id);
      expect((await byEmail(on, "alice.too@example.com")).id).toBe(w.alice.id);
    } finally {
      await on.close();
    }
    const now = await keptRows();
    for (const table of KEPT) expect(kept[table]!.filter((row) => !now[table]!.includes(row)), table).toEqual([]);
    expect(now.users).toEqual(kept.users);
    expect(now.login_methods).toEqual(kept.login_methods);
    const after = await tableCounts();
    // Spent and expired one-use wallet texts are cleared as new ones are made.
    expect(Object.keys(counts).filter((t) => t !== "wallet_login_challenges" && after[t]! < counts[t]!)).toEqual([]);
  });
});
