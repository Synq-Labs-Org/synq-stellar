/**
 * LOCAL_UNIT with FAULT INJECTION. The payment, request and receipt routes over the real server, services and database,
 * with a node and ports that fail while echoing what they were given, then a search of every log line, response and
 * stored row for the planted values. Software passkeys and a fixture chain: nothing here is evidence of a network.
 */
import { randomUUID } from "node:crypto";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePayments, type PaymentServices } from "../../../apps/api/src/payments/compose.ts";
import type { PaymentPort, Ports, RequestPort } from "../../../apps/api/src/ports.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM } from "../../../apps/api/test/payments-ledger.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { createChainClient, keypairEnvelopeSigner, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { USDC } from "../../../packages/registry/src/index.ts";
import { CSV_HEADER } from "../../../packages/requests/src/receipts.ts";
import { routes } from "../../../packages/schemas/src/index.ts";
import { capture, leaked, marker } from "./capture.ts";

const planted = new Map<string, string>();
const plant = (name: string, value: string) => { planted.set(planted.has(name) ? `${name}#${planted.size}` : name, value); return value; };
const chosen = (name: string) => plant(name, marker(name));
const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const MAX_FEE = "10000000";

const NOTE = chosen("request note");
const NODE_KEY = chosen("key in the node address");
const HOOK_TEXT = chosen("invoice hook error text");
const PORT_TEXT = chosen("port error text");

/** FAULT INJECTION: the node methods that fail, each echoing everything it was handed. */
const failing = new Set<string>();
const fired: string[] = [];
const xdrOf = (value: unknown): string => {
  const v = value as { toXDR?: (f: string) => string; toXdr?: (f: string) => string } | null;
  return v?.toXDR?.("base64") ?? v?.toXdr?.("base64") ?? JSON.stringify(value, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x)) ?? "";
};

const ledger = new PaymentLedger();
const node = new Proxy(ledger.asPort() as unknown as Record<string, unknown>, {
  get(target, name) {
    const real = target[name as string];
    if (typeof real !== "function") return real;
    return (...args: unknown[]) => {
      if (name === "sendTransaction") {
        const tx = args[0] as { toXDR?: () => string; operations: { auth?: unknown[] }[] };
        plant("signed envelope", xdrOf(tx));
        for (const entry of tx.operations[0]?.auth ?? []) plant("signed authorization entry", xdrOf(entry));
      }
      if (failing.has(String(name))) {
        fired.push(String(name));
        const failure = new Error(`POST https://rpc.invalid/${NODE_KEY} failed for ${args.map(xdrOf).join(" ")} note ${NOTE}`);
        // A send gets to the node first: what is lost is the answer.
        const reached = name === "sendTransaction" ? (real as (...a: unknown[]) => Promise<unknown>).apply(target, args) : Promise.resolve();
        return reached.then(() => { throw failure; });
      }
      return (real as (...a: unknown[]) => unknown).apply(target, args);
    };
  },
}) as unknown as RpcPort;
const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: node });

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let out: ReturnType<typeof capture>;
let services: PaymentServices;
let app: Awaited<ReturnType<typeof testServer>>;
/** Every response to a request made while something was failing. */
const answers: string[] = [];

interface Member extends Actor { device: SoftwareAuthenticator; credential: Credential }
let alice: Member;
let bob: Member;

async function register(name: string, account: string): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  const credential = (await listCredentials(db.pool, id))[0]!;
  const token = plant("session token", (await createSession(db.pool, id)).token);
  return { id, token, device, credential };
}

const logged = (): string => out.text();
/** A logger like production's, at the most talkative level, writing to the capture. */
const server = (ports: Partial<Ports>) =>
  testServer(db.pool, { logger: { level: "trace", stream: out.stream }, ports });

beforeAll(async () => {
  out = capture();
  db = await temporaryDatabase();
  services = composePayments({
    pool: db.pool, client, relyingParty, pins: null, poll: { attempts: 2, intervalMs: 1 },
    options: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  app = await server({ payments: services.payments.port, requests: services.requests.port });
  alice = await register("Alice", ACCOUNT);
  bob = await register("Bob", contractAt("bob"));
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice.id, bob.id]);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await app.close();
  await db.drop();
  out.restore();
});

const post = (actor: Actor, url: string, body: unknown = {}) => call(app, actor, "POST", url, body);
const get = (actor: Actor, url: string) => call(app, actor, "GET", url);
let amount = 10_000_000;
const toBob = () => ({
  kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: String(amount++),
  feeMode: "USDC", maxFeeAtoms: MAX_FEE,
});
interface Payload { signers: { address: string; credentialId: string; publicKey: { challenge: string } }[] }
const signatures = (who: Member, payload: Payload) => payload.signers.map((s) => {
  const passkey = who.device.get(s.credentialId, s.publicKey.challenge);
  plant("passkey signature", (passkey as unknown as { signature: string }).signature);
  return { address: s.address, passkey };
});

/** Runs `request` with these node methods failing, keeps the answer and requires that the fault was reached. */
async function broken(methods: string[], request: () => Promise<{ statusCode: number; body: string }>) {
  for (const m of methods) failing.add(m);
  const before = fired.length;
  try {
    const answer = await request();
    answers.push(answer.body);
    expect(fired.length, `${methods.join()} was not reached`).toBeGreaterThan(before);
    return answer;
  } finally {
    failing.clear();
  }
}

async function draft(who: Member) {
  return (await post(who, "/v1/payment-intents", toBob())).json().id as string;
}
async function signed(who: Member, id: string) {
  await post(who, `/v1/payment-intents/${id}/quote`);
  const payload = (await post(who, `/v1/payment-intents/${id}/signing-payload`)).json() as Payload;
  const answer = await post(who, `/v1/payment-intents/${id}/authorizations`, { signatures: signatures(who, payload) });
  expect(answer.json().state).toBe("SIGNED");
}

const clean = (where: string, text: string) => expect(leaked(text, planted), where).toEqual([]);
/** Every row of every table, as text. */
async function stored(): Promise<string> {
  const { rows: tables } = await db.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  const parts: string[] = [];
  for (const { tablename } of tables) {
    const { rows } = await db.pool.query<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM "${tablename}" t`);
    parts.push(...rows.map((r) => r.row));
  }
  return parts.join("\n");
}

describe("a failing payment", () => {
  it("leaves no token, signature, signed entry, note or node key in the log, the answer or a record", async () => {
    const problems: string[] = [];

    const quoting = await draft(alice);
    await broken(["simulateTransaction"], () => post(alice, `/v1/payment-intents/${quoting}/quote`));
    await post(alice, `/v1/payment-intents/${quoting}/quote`);
    await broken(["simulateTransaction"], () => post(alice, `/v1/payment-intents/${quoting}/signing-payload`));
    const payload = (await post(alice, `/v1/payment-intents/${quoting}/signing-payload`)).json() as Payload;
    const approvals = signatures(alice, payload);
    await broken(["getLedgerEntries"], () => post(alice, `/v1/payment-intents/${quoting}/authorizations`, { signatures: approvals }));
    await post(alice, `/v1/payment-intents/${quoting}/cancel`);

    const sending = await draft(alice);
    await signed(alice, sending);
    await broken(["simulateTransaction"], () => post(alice, `/v1/payment-intents/${sending}/submit`));
    // The answer to the send is lost and nothing can be looked up: the state stays open for the worker's pass.
    await broken(["sendTransaction", "getTransaction", "getEvents"], () => post(alice, `/v1/payment-intents/${sending}/submit`));
    await broken(["getTransaction", "getEvents"], () => get(alice, `/v1/payment-intents/${sending}`));
    for (const m of ["getTransaction", "getEvents", "getLatestLedger", "getLedgerEntries", "simulateTransaction", "sendTransaction"]) failing.add(m);
    problems.push(...await services.tick());
    failing.clear();
    // With the node back, the pass settles what was sent, by its hash.
    problems.push(...await services.tick());
    expect((await get(alice, `/v1/payment-intents/${sending}`)).json().state).toBe("CONFIRMED");

    expect([...planted.keys()].some((name) => name.startsWith("signed authorization entry")), "a signed entry reached the node").toBe(true);
    clean("log", logged());
    clean("answers", answers.join("\n"));
    clean("worker problems", problems.join("\n"));
    clean("database", await stored());
  }, 120_000);

  it("logs only a code when the invoice hook of a payment fails", async () => {
    const hooked: string[] = [];
    services.attach({
      assertMayApprove: async () => {},
      ended: async () => { hooked.push("ended"); throw new Error(`${HOOK_TEXT} ${NOTE}`); },
      tick: async () => { hooked.push("tick"); throw new Error(`${HOOK_TEXT} ${NOTE}`); },
    });
    const id = await draft(alice);
    await signed(alice, id);
    const sent = await post(alice, `/v1/payment-intents/${id}/submit`);
    expect([sent.json().state, sent.json().error]).toEqual(["CONFIRMED", undefined]);
    const problems = await services.tick();
    expect(hooked).toEqual(expect.arrayContaining(["ended", "tick"]));
    expect(problems).toContain("hook: UNAVAILABLE");
    expect(logged()).toContain("payment hook failed: UNAVAILABLE");
    clean("log", logged());
    clean("worker problems", problems.join("\n"));
    clean("answer", sent.body);
  }, 60_000);
});

describe("failing payment and request ports", () => {
  it("answers INTERNAL on every route and logs none of what the error carried", async () => {
    const reached = new Set<string>();
    const thrown = (): never => {
      const secrets = [...planted.values()].join(" ");
      throw Object.assign(new Error(`${PORT_TEXT} ${secrets}`, { cause: new Error(secrets) }), { detail: secrets, query: secrets, parameters: [secrets] });
    };
    const fails = <T extends object>(real: T): T => new Proxy(real, {
      get: (target, name) => (name === "capabilities" ? Reflect.get(target, name) : async () => { reached.add(String(name)); return thrown(); }),
    });
    const down = await server({ payments: fails<PaymentPort>(services.payments.port), requests: fails<RequestPort>(services.requests.port) });

    const hex = "a".repeat(64);
    const bodies: Partial<Record<keyof typeof routes, unknown>> = {
      createPayment: toBob(),
      paymentSigningPayload: {},
      authorisePayment: { signatures: [{ address: ACCOUNT, passkey: alice.device.get(alice.credential.credentialId, "A".repeat(43)) }] },
      createPaymentRequest: { assetId: USDC.id, amountAtoms: "5", note: NOTE },
      payPaymentRequest: { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: MAX_FEE },
    };
    const names = [
      "listPayments", "createPayment", "payment", "quotePayment", "paymentSigningPayload", "authorisePayment", "submitPayment", "cancelPayment",
      "createPaymentRequest", "listPaymentRequests", "paymentRequest", "payPaymentRequest", "abandonPaymentRequest", "declinePaymentRequest",
      "cancelPaymentRequest", "listReceipts", "exportReceipts", "receipt", "paymentNotices", "readPaymentNotice", "chatCards", "myBalances",
      "receiveAddress", "activationQuote", "activateAccount",
    ] as (keyof typeof routes)[];
    const paymentIds = new Set(["payment", "quotePayment", "paymentSigningPayload", "authorisePayment", "submitPayment", "cancelPayment"]);
    const results: [string, number][] = [];
    const before = logged().length;
    for (const name of names) {
      const route = routes[name] as { method: "GET" | "POST"; path: string };
      const url = route.path.replace(":userId", bob.id).replace(":id", paymentIds.has(name) ? hex : randomUUID());
      const answer = await call(down, alice, route.method, url, bodies[name] ?? {});
      results.push([name, answer.statusCode]);
      clean(`answer of ${name}`, answer.body);
    }
    await down.close();

    expect(results.filter(([, status]) => status !== 500)).toEqual([]);
    const methods = [...Object.keys(services.payments.port), ...Object.keys(services.requests.port)].filter((m) => m !== "capabilities");
    // Every method either port has was made to fail.
    expect(methods.filter((m) => !reached.has(m))).toEqual([]);
    const log = logged().slice(before);
    expect(log.match(/"msg":"request failed"/g)).toHaveLength(names.length);
    clean("log", log);
  }, 60_000);
});

describe("the receipts export", () => {
  it("holds the member's own lines and no note or secret, and writes none of them to the log", async () => {
    const made = await post(bob, `/v1/people/contacts/${alice.id}/payment-requests`, { assetId: USDC.id, amountAtoms: String(amount++), note: NOTE });
    expect(made.statusCode).toBeLessThan(300);
    const requestId = made.json().id as string;
    const intent = (await post(alice, `/v1/payment-requests/${requestId}/pay`, { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: MAX_FEE })).json().intentId as string;
    await signed(alice, intent);
    expect((await post(alice, `/v1/payment-intents/${intent}/submit`)).json().state).toBe("CONFIRMED");

    const stranger = await register("Carol", contractAt("carol"));
    const before = logged().length;
    for (const who of [alice, bob]) {
      const csv = await get(who, "/v1/receipts/export");
      expect([csv.statusCode, csv.headers["content-type"], csv.headers["cache-control"]]).toEqual([200, "text/csv; charset=utf-8", "no-store"]);
      const [header, ...lines] = csv.body.trimEnd().split("\r\n");
      expect(header).toBe(CSV_HEADER);
      expect(lines.length).toBeGreaterThan(0);
      clean("export", csv.body);
      expect(csv.body).not.toContain(who.credential.credentialId);
      const log = logged().slice(before);
      for (const line of lines) {
        expect(log).not.toContain(line);
        for (const value of line.split(",").filter((v) => v.length >= 32)) expect(log).not.toContain(value);
      }
    }
    expect((await get(stranger, "/v1/receipts/export")).body).toBe(`${CSV_HEADER}\r\n`);
    clean("log", logged());
  }, 120_000);
});
