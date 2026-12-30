/**
 * O-A57: people sign up, come back, change and remove how they sign in, and get things wrong, with every line the
 * process writes kept. None of it, no error answer and no audit row may hold a code, a session or browser cookie, an
 * email or wallet address, a signature or a network address. Mail goes to a test double and the chain is a fixture.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createEmailOutboxWorker } from "../../../apps/api/src/sign-in/email/outbox.ts";
import { resendAdapter } from "../../../apps/api/src/sign-in/email/provider.ts";
import { healthy, ORIGIN } from "../../../apps/api/test/support.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { emailKeys, sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair, TransactionBuilder, type Transaction } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { routes } from "../../../packages/schemas/src/index.ts";
import { capture, marker } from "../../adversarial/log-privacy/capture.ts";
import { LocalChain } from "../identity-api/local-chain.ts";

type App = Awaited<ReturnType<typeof buildServer>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const secrets = { EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}` };
const keys = emailKeys(secrets)!;
const API_KEY = marker("resend-key");
const WEBHOOK_SECRET = `whsec_${randomBytes(24).toString("base64")}`;

/** Every value that must appear nowhere, by kind. */
const planted = new Map<string, string>([["lookup key", secrets.EMAIL_LOOKUP_KEY], ["mail key", secrets.EMAIL_KEYS.slice(3)], ["provider key", API_KEY], ["webhook secret", WEBHOOK_SECRET]]);
const plant = (kind: string, value: string) => { planted.set(`${kind} #${planted.size}`, value); return value; };
const codes = new Set<string>();
const answers: string[] = [];

let out: ReturnType<typeof capture>;
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: App;
/** What the provider does with the next send. */
let provider: "accept" | "refuse" | "drop" = "accept";
const mail: { to: string; code: string | undefined }[] = [];
let outbox: ReturnType<typeof createEmailOutboxWorker>;
let clock = Date.now();

beforeAll(async () => {
  out = capture();
  db = await temporaryDatabase();
  const log = (line: string) => void out.lines.push(line);
  const { ports } = composePorts({ pool: db.pool, client: new LocalChain().client(), publicOrigin: ORIGIN, walletLogin: true, allowEmulator: true, email: { keys }, log });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, health: healthy, ports, emailWebhook: { secret: WEBHOOK_SECRET },
    logger: { level: "trace", stream: { write: log } },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous, walletLinks: generous },
  });
  // The real provider adapter, with the request answered here: it echoes what it was sent, as a careless provider might.
  const adapter = resendAdapter({ apiKey: API_KEY, from: "Sync <sync@example.test>", fetchImpl: async (_url, init) => {
    const sent = JSON.parse(String(init!.body)) as { to: string[]; text: string };
    const code = /\b\d{6}\b/.exec(sent.text)?.[0];
    if (provider === "drop") throw new Error(`connection lost sending ${code} to ${sent.to[0]} with ${API_KEY}`);
    if (provider === "refuse") return new Response(String(init!.body), { status: 422 });
    mail.push({ to: sent.to[0]!, code });
    return new Response(JSON.stringify({ id: `re_${mail.length}` }), { status: 200 });
  } });
  outbox = createEmailOutboxWorker({ pool: db.pool, keys, adapter, log, now: () => clock });
});
afterAll(async () => {
  out?.restore();
  await app?.close();
  await db?.drop();
});

const drain = async () => { clock = Date.now() + 1000; while (await outbox.tick()); };
const tried = (value: string) => { codes.add(value); return value; };

function visitor() {
  const cookies = new Map<string, string>();
  const ip = plant("network address", `10.${200 + planted.size % 50}.${planted.size % 250}.${1 + (planted.size * 7) % 250}`);
  return async (method: "GET" | "POST" | "DELETE", url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method, url, remoteAddress: ip,
      headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    for (const set of [response.headers["set-cookie"] ?? []].flat()) {
      const [name, value] = String(set).split(";")[0]!.split("=") as [string, string];
      cookies.set(name, value);
      if (value) plant(`cookie ${name}`, value);
    }
    if (response.statusCode >= 400) answers.push(response.body);
    return { status: response.statusCode, body: response.json() };
  };
}
type Visitor = ReturnType<typeof visitor>;

const address = (kind: string) => {
  const local = marker(kind);
  plant("email name", local);
  return plant("email address", `${local}@example.com`).toLowerCase();
};

/** Asks for a code, lets the worker send it and reads it off the double. */
async function codeFor(ask: Visitor, body: unknown) {
  await ask("GET", routes.signInOptions.path);
  const started = await ask("POST", routes.emailStart.path, body);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  await drain();
  const code = tried(mail.findLast((m) => m.code)!.code!);
  return { challengeId: started.body.challengeId as string, code };
}
const wrongFor = (code: string) => tried(code === "000000" ? "000001" : "000000");

async function proveWallet(ask: Visitor, wallet: Keypair, body: object, method: "SEP53_MESSAGE" | "SEP10_TRANSACTION" = "SEP53_MESSAGE", spoil = false) {
  plant("wallet address", wallet.publicKey());
  const made = await ask("POST", routes.walletLoginChallenge.path, { ...body, address: wallet.publicKey(), method, networkPassphrase: TESTNET_PASSPHRASE });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  let proof: object;
  if (method === "SEP53_MESSAGE") {
    const signer = spoil ? Keypair.random() : wallet;
    proof = { signature: plant("signature", Buffer.from(signer.sign(sep53Hash(made.body.payload))).toString("base64")) };
  } else {
    const tx = TransactionBuilder.fromXdr(made.body.payload, TESTNET_PASSPHRASE) as Transaction;
    tx.sign(spoil ? Keypair.random() : wallet);
    proof = { transaction: plant("signed transaction", tx.toXdr()) };
  }
  return ask("POST", routes.walletLoginVerify.path, { challengeId: made.body.challengeId, networkPassphrase: TESTNET_PASSPHRASE, ...proof });
}

describe("what signing in leaves behind", () => {
  it("goes through every way in, every change and many refusals", async () => {
    // By email: wrong code, resend too soon, the right code.
    const ann = visitor();
    const annAddress = address("ann");
    const first = await codeFor(ann, { purpose: "SIGN_IN", email: annAddress });
    expect((await ann("POST", routes.emailVerify.path, { challengeId: first.challengeId, code: wrongFor(first.code) })).status).toBeGreaterThanOrEqual(400);
    expect((await ann("POST", routes.emailResend.path, { challengeId: first.challengeId })).status).toBe(429);
    expect((await ann("POST", routes.emailVerify.path, first)).body.result).toBe("SIGNED_IN");
    expect((await ann("POST", routes.completeProfile.path, { username: "ann_logs", displayName: "Ann" })).status).toBe(200);

    // Changes the address after confirming by the old one, which is told about it.
    const next = address("ann-new");
    const confirm = await codeFor(ann, { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", target: next } });
    expect((await ann("POST", routes.emailVerify.path, confirm)).body.result).toBe("CONFIRMED");
    expect((await ann("POST", routes.emailVerify.path, await codeFor(ann, { purpose: "CHANGE", email: next }))).body.result).toBe("LINKED");
    await drain();

    // Links a wallet, then removes it.
    const annWallet = Keypair.random();
    const linkConfirm = await codeFor(ann, { purpose: "STEP_UP", step: { action: "LINK_WALLET", target: annWallet.publicKey() } });
    await ann("POST", routes.emailVerify.path, linkConfirm);
    expect((await proveWallet(ann, annWallet, { purpose: "LINK" })).body.result).toBe("LINKED");
    const methods = (await ann("GET", routes.loginMethods.path)).body;
    const removal = await proveWallet(ann, annWallet, { purpose: "STEP_UP", step: { action: "REMOVE_METHOD", target: methods.email.id } });
    expect(removal.body.result).toBe("CONFIRMED");
    expect((await ann("DELETE", routes.removeLoginMethod.path.replace(":id", methods.email.id))).status).toBe(200);
    await drain();
    expect((await ann("POST", routes.logoutEverywhere.path, {})).status).toBe(200);

    // By wallet, both kinds of proof, with a spoilt one of each, and somebody else's address.
    const bo = visitor();
    const wallet = Keypair.random();
    await bo("GET", routes.signInOptions.path);
    for (const method of ["SEP53_MESSAGE", "SEP10_TRANSACTION"] as const) {
      expect((await proveWallet(bo, wallet, { purpose: "SIGN_IN" }, method, true)).status).toBeGreaterThanOrEqual(400);
      expect((await proveWallet(bo, wallet, { purpose: "SIGN_IN" }, method)).body.result).toBe("SIGNED_IN");
    }
    const taken = await codeFor(bo, { purpose: "SIGN_IN", email: next });
    // Requests that are refused before or while being read, holding the same values.
    const eve = visitor();
    const stray = address("eve");
    for (const [method, url, body, headers] of [
      ["POST", routes.emailStart.path, { purpose: "SIGN_IN", email: stray, extra: API_KEY }, {}],
      ["POST", routes.emailStart.path, `{"email":"${stray}"`, {}],
      ["POST", routes.emailStart.path, { purpose: "SIGN_IN", email: stray }, { origin: "https://elsewhere.example" }],
      ["POST", routes.emailStart.path, { purpose: "SIGN_IN", email: `${stray}, ${next}` }, {}],
      ["POST", routes.emailVerify.path, taken, {}],
      ["GET", `${routes.loginMethods.path}?email=${stray}`, undefined, {}],
      ["GET", `/v1/nothing/${stray}`, undefined, {}],
      ["POST", "/v1/webhooks/resend", { type: "email.bounced", data: { to: stray } }, { "svix-id": "x", "svix-timestamp": "1", "svix-signature": `v1,${WEBHOOK_SECRET}` }],
    ] as const) {
      expect((await eve(method, url, body, headers)).status, url).toBeGreaterThanOrEqual(400);
    }

    // A provider that echoes the request back in a refusal, and one that drops the connection.
    for (const mode of ["refuse", "drop"] as const) {
      provider = mode;
      const made = await visitor()("POST", routes.emailStart.path, { purpose: "SIGN_IN", email: address(mode) });
      expect(made.status).toBe(200);
      await drain();
    }
    provider = "accept";

    // A failure inside the server while a code is checked, so that the error log is written too.
    const sam = visitor();
    const samsCode = await codeFor(sam, { purpose: "SIGN_IN", email: address("sam") });
    await db.pool.query(`CREATE FUNCTION break_sessions() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken for % %', '${next}', '${API_KEY}'; END $$`);
    await db.pool.query("CREATE TRIGGER break_sessions BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION break_sessions()");
    expect((await sam("POST", routes.emailVerify.path, samsCode)).body.error.code).toBe("INTERNAL");
    await db.pool.query("DROP TRIGGER break_sessions ON sessions; DROP FUNCTION break_sessions()");
  });

  const found = (text: string) => [...planted].filter(([, v]) => text.toLowerCase().includes(v.toLowerCase())).map(([kind]) => kind)
    // A code is six digits, so it counts only when it stands alone, not inside a longer number or a hash.
    .concat([...codes].filter((c) => new RegExp(`(?<![0-9a-zA-Z.])${c}(?![0-9a-zA-Z])`).test(text)).map(() => "code"));

  it("finds what it looks for when it is there", () => {
    const email = [...planted].find(([k]) => k.startsWith("email address"))![1];
    expect(found(`sent ${[...codes][0]} to ${email.toUpperCase()}`)).toEqual(expect.arrayContaining(["code"]));
    expect(found(`sent to ${email.toUpperCase()}`).length).toBeGreaterThan(0);
    expect(planted.size).toBeGreaterThan(20);
    expect(codes.size).toBeGreaterThan(3);
  });

  it("writes none of it to any log line", () => {
    const text = out.text();
    expect(text).toContain("email challenge started");
    expect(text).toContain("request failed");
    expect(text).toContain("email outbox failed");
    expect(text).toContain("email outbox retry");
    expect(found(text)).toEqual([]);
  });

  it("repeats none of it in an error answer", () => {
    expect(answers.length).toBeGreaterThan(8);
    // The request's own number is a counter, not something sent in.
    expect(found(answers.join("\n").replace(/"requestId":"[^"]*"/g, ""))).toEqual([]);
  });

  it("keeps none of it in an audit row, and no token or email in any table", async () => {
    const rows = async (table: string) => (await db.pool.query<{ r: string }>(`SELECT x::text r FROM "${table}" x`)).rows.map((x) => x.r).join("\n");
    const audit = await rows("login_method_events");
    expect(audit.split("\n").length).toBeGreaterThan(5);
    expect(found(audit)).toEqual([]);
    const { rows: tables } = await db.pool.query<{ t: string }>("SELECT tablename t FROM pg_tables WHERE schemaname = 'public'");
    for (const { t } of tables) {
      // A wallet's own address is what finds its member, and is kept as itself, inside the texts it signs too.
      const kept = found(await rows(t)).filter((kind) => !/^(wallet address|code)/.test(kind));
      expect([t, kept]).toEqual([t, []]);
    }
    // The session token is kept only as its hash.
    const sessions = await rows("sessions");
    const cookie = [...planted].find(([k]) => k.startsWith("cookie sync_session"))![1];
    expect(sessions).toContain(createHash("sha256").update(cookie).digest("hex"));
  });
});
