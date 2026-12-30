/**
 * LOCAL_UNIT. How many times a payment and a swap ask the chain, and how many of those questions wait for one another,
 * through the real server, engine and database against a fixture chain whose every answer takes a moment. The budgets
 * fail when calls creep back. The same harness makes one read of a group fail while the others succeed.
 */
import { createHash } from "node:crypto";
import { Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChainClient, keypairEnvelopeSigner, steady, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices as feePrices } from "../../../packages/payments/test/fixtures.ts";
import type { AquariusRpc } from "../../../plugins/aquarius/src/index.ts";
import { composePayments } from "../src/payments/compose.ts";
import { composeSwaps } from "../src/swaps/compose.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, ROUTER, ROUTER_WASM } from "./payments-ledger.ts";
import { fixturePool, SWAP, SWAP_WASM, SwapLedger, swapPrices } from "./swaps-ledger.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };

/** Every question the server asked, in the order it asked, with the step it belonged to. */
const seen: { what: string; start: number; end: number }[] = [];
/** How long each answer takes. Long enough that questions asked together overlap whatever the database does between them. */
let delay = 0;
/** The next question matching this fails, once; the others asked with it succeed. */
let broken: ((what: string) => boolean) | null = null;
/** Every question matching this is answered by a node's JSON-RPC error, however often it is asked. */
let rejecting: ((what: string) => boolean) | null = null;
/** While set, a send is taken and reaches no ledger until the test lands it. */
let holding: (() => Promise<unknown>)[] | null = null;
/** How the SDK throws what the public node says when its queue is full: a bare object, not an Error. */
const BUSY = { code: -32004, message: "preflight queue full; retry later" };

function counted<S extends object>(server: S, label: (method: string, args: unknown[]) => string = (method) => method): S {
  return new Proxy(server, {
    get(target, name) {
      const real = Reflect.get(target, name, target) as unknown;
      if (typeof real !== "function") return real;
      return async (...args: unknown[]) => {
        const what = label(String(name), args);
        const entry = { what, start: performance.now(), end: 0 };
        seen.push(entry);
        try {
          if (delay) await new Promise((done) => setTimeout(done, delay));
          if (rejecting?.(what)) throw { ...BUSY };
          if (broken?.(what)) {
            broken = null;
            throw new Error("FIXTURE node did not answer");
          }
          const answer = () => (real as (...a: unknown[]) => unknown).apply(target, args);
          if (holding && what === "sendTransaction") {
            holding.push(async () => answer());
            return { status: "PENDING", hash: (args[0] as { hash(): Buffer }).hash().toString("hex") };
          }
          return await answer();
        } finally {
          entry.end = performance.now();
        }
      };
    },
  });
}
const named = (method: string, args: unknown[]) => {
  if (method !== "simulateTransaction") return method;
  const operation = (args[0] as { operations: { type: string; func?: { value: { functionName?: unknown } } }[] }).operations[0]!;
  return `simulate:${operation.func ? String(operation.func.value.functionName) : operation.type}`;
};

const ledger = new SwapLedger();
const port = counted(ledger.asPort() as RpcPort, named);
const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: port });
const relayer = Keypair.random();

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: FastifyInstance;
/** What the worker runs on its timer. */
let worker: () => Promise<string[]>;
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
  return { id, token: (await createSession(db.pool, id)).token, device, credential };
}

interface Signer { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string; contexts: number }

/** The passkey challenge, computed from the unsigned entry and the rule IDs alone, as a browser must. */
function challengeOf(unsignedEntry: string, contextRuleIds: number[]): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(unsignedEntry, "base64");
  const credentials = entry.credentials.value as xdr.SorobanAddressCredentials;
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
    networkId: sha(Buffer.from(Networks.TESTNET)), nonce: credentials.nonce, signatureExpirationLedger: credentials.signatureExpirationLedger,
    invocation: entry.rootInvocation,
  }));
  const part = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  return sha(xdr.ScVal.scvMap([
    part("account", xdr.ScVal.scvAddress(credentials.address)),
    part("context_rule_ids", xdr.ScVal.scvVec(contextRuleIds.map((id) => xdr.ScVal.scvU32(id)))),
    part("signature_payload", xdr.ScVal.scvBytes(sha(preimage.toXdr()))),
  ]).toXdr()).toString("base64url");
}

beforeAll(async () => {
  db = await temporaryDatabase();
  ledger.now = Math.floor(Date.now() / 1000);
  ledger.oldestCloseTime = ledger.now - 1_000_000;
  const paymentOptions = {
    deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
    relayer: keypairEnvelopeSigner(relayer), reservedSources: [],
    flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
    prices: { observe: async () => feePrices(ledger.now) },
  };
  const payments = composePayments({ pool: db.pool, client, relyingParty, pins: null, poll: { attempts: 2, intervalMs: 1 }, options: paymentOptions });
  const swaps = composeSwaps({
    pool: db.pool, client, relyingParty, payments, paymentOptions, poll: { attempts: 2, intervalMs: 1 },
    options: {
      enabled: true, deployment: { contract: SWAP, wasmHash: SWAP_WASM }, prices: { observe: async () => swapPrices(ledger.now) },
      // Wrapped as the client's own node is, which is what the market reads through outside a test.
      rpc: steady(counted(fixturePool(ledger) as AquariusRpc, (method, args) => `market:${named(method, args)}`) as unknown as RpcPort) as unknown as AquariusRpc,
    },
  });
  worker = async () => [...await payments.tick(), ...await swaps.tick()];
  app = await testServer(db.pool, { ports: { payments: payments.payments.port, requests: payments.requests.port, swaps: swaps.port } });
  alice = await register("Alice", ACCOUNT);
  bob = await register("Bob", contractAt("bob"));
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice.id, bob.id]);
  await creditBudget(db.pool, client.network.networkId, 2_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  [delay, broken, rejecting, holding] = [0, null, null, null];
  ledger.now = Math.floor(Date.now() / 1000);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
  // Each case here walks a payment of its own: a day's quota of sponsored sends is not what is being tested.
  await db.pool.query("DELETE FROM sponsor_usage");
});

const post = (url: string, body: unknown = {}) => call(app, alice, "POST", url, body);
let amount = 30_000_000;
const toBob = () => ({
  kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: String(amount++),
  feeMode: "USDC", maxFeeAtoms: "10000000",
});
const swapBody = () => ({ sell: "XLM", amountAtoms: String(amount++), slippageBps: 50, feeAsset: "XLM", maxFeeAtoms: "10000000" });

/**
 * Steps are the longest run of questions of which each waited for the one before it to be answered; most is how many
 * were in flight at once.
 */
function measure() {
  let [steps, end, most] = [0, -1, 0];
  for (const c of [...seen].sort((a, b) => a.end - b.end)) {
    if (c.start >= end) [steps, end] = [steps + 1, c.end];
  }
  for (const c of seen) most = Math.max(most, seen.filter((other) => other.start <= c.start && other.end > c.start).length);
  return { calls: seen.length, steps, most, asked: seen.map((c) => c.what) };
}
async function step<T>(work: () => Promise<T>): Promise<T & { network: ReturnType<typeof measure> }> {
  seen.length = 0;
  const answer = await work();
  return Object.assign(answer as object, { network: measure() }) as T & { network: ReturnType<typeof measure> };
}
const ok = (reply: Awaited<ReturnType<typeof post>>) => {
  expect([reply.statusCode, reply.json().error]).toEqual([200, undefined]);
  return reply.json();
};
const approval = (signer: Signer) =>
  ({ signatures: [{ address: signer.address, passkey: alice.device.get(signer.credentialId, challengeOf(signer.unsignedEntry, signer.contextRuleIds)) }] });
const stateOf = async (id: string) => (await db.pool.query<{ state: string }>("SELECT state FROM payment_intents WHERE id = $1", [id])).rows[0]!.state;

/** A payment or swap taken as far as `until`. */
async function walk(base: "/v1/payment-intents" | "/v1/asset-swaps", until: "created" | "quoted" | "asked" | "signed") {
  const made = ok(await post(base, base === "/v1/payment-intents" ? toBob() : swapBody()));
  const id = made.id as string;
  const path = `${base}/${id}`;
  if (until === "created") return { id, path, signer: null as unknown as Signer };
  if (base === "/v1/payment-intents") ok(await post(`${path}/quote`));
  if (until === "quoted") return { id, path, signer: null as unknown as Signer };
  const signer = ok(await post(`${path}/signing-payload`)).signers[0] as Signer;
  if (until === "signed") ok(await post(`${path}/authorizations`, approval(signer)));
  return { id, path, signer };
}

// First in the file, while no deployment has been verified yet, so those reads fail too.
describe("a node that answers nothing", () => {
  it.each(["/v1/payment-intents", "/v1/asset-swaps"] as const)("is a 503 for %s from a server's first request", async (base) => {
    rejecting = () => true;
    let reply = await post(base, base === "/v1/payment-intents" ? toBob() : swapBody());
    // A payment is created without reading the chain; its quote is the first thing that does.
    if (reply.statusCode === 200) reply = await post(`${base}/${reply.json().id as string}/quote`);
    expect([reply.statusCode, reply.json().error?.code]).toEqual([503, "READ_UNAVAILABLE"]);
  });
});

describe("what a payment and a swap ask of the chain", () => {
  /**
   * The most calls and the most sequential steps each request may take, as `[calls, steps]`: what was counted when they
   * were set, with one step of slack for a slow machine. Raise one only for a question that has to be asked.
   */
  const budgets = {
    payment: { create: [0, 0], quote: [10, 7], signing: [8, 5], authorise: [4, 4], submit: [12, 11] },
    swap: { create: [50, 13], signing: [28, 7], authorise: [25, 6], submit: [32, 12] },
  };

  it.each([["payment", "/v1/payment-intents"], ["swap", "/v1/asset-swaps"]] as const)("keeps a %s within its budget", async (kind, base) => {
    // The first payment of a process also verifies the deployment; that is not counted.
    await walk(base, "signed");
    delay = 150;
    const found: Record<string, ReturnType<typeof measure>> = {};
    const created = await step(async () => post(base, kind === "payment" ? toBob() : swapBody()));
    found.create = created.network;
    const path = `${base}/${ok(created).id as string}`;
    if (kind === "payment") found.quote = (await step(async () => post(`${path}/quote`))).network;
    const asked = await step(async () => post(`${path}/signing-payload`));
    found.signing = asked.network;
    found.authorise = (await step(async () => post(`${path}/authorizations`, approval(ok(asked).signers[0] as Signer)))).network;
    const sent = await step(async () => post(`${path}/submit`));
    found.submit = sent.network;
    expect(ok(sent).state).toBe("CONFIRMED");

    console.log(kind, Object.fromEntries(Object.entries(found).map(([name, n]) => [name, [n.calls, n.steps, n.most]])));
    for (const [name, [calls, steps]] of Object.entries(budgets[kind])) {
      expect.soft([name, found[name]!.calls <= calls!, found[name]!.steps <= steps!]).toEqual([name, true, true]);
    }
    // At most six questions in flight for one action.
    for (const n of Object.values(found)) expect(n.most).toBeLessThanOrEqual(6);

    // Each approval and the send still read the account for themselves.
    for (const name of ["signing", "authorise", "submit"]) expect(found[name]!.asked).toContain("getLedgerEntries");
    // Before sending: simulated, then checked again, then sent.
    const order = found.submit!.asked;
    const [simulated, sentAt] = [order.indexOf(`simulate:${kind === "payment" ? "pay" : "swap"}`), order.indexOf("sendTransaction")];
    expect(simulated).toBeGreaterThanOrEqual(0);
    expect(order.slice(simulated + 1, sentAt)).toContain("getLedgerEntries");
    if (kind === "swap") expect(order.slice(simulated + 1, sentAt)).toContain("market:simulate:estimate_swap");
    // The transaction's answer is asked for once: its transfers are read from that same answer.
    expect(order.filter((what) => what === "getTransaction").length).toBeLessThanOrEqual(kind === "payment" ? 2 : 1);
  });
});

describe("one read of a group fails and the rest succeed", () => {
  const BINDING = (what: string) => what === "getLedgerEntries";
  const LEDGER = (what: string) => what === "getLatestLedger";
  // Not a balance's: one that cannot be read is left out of the earlier "not enough" message, as before.
  const SIMULATION = (what: string) => what === "simulate:pay";

  it.each([
    ["the ledger, at a payment's quote", "/v1/payment-intents", "created", "quote", LEDGER, "DRAFT"],
    ["the account, at a payment's quote", "/v1/payment-intents", "created", "quote", BINDING, "DRAFT"],
    ["the simulation, at a payment's quote", "/v1/payment-intents", "created", "quote", SIMULATION, "DRAFT"],
    ["the ledger, as a payment is asked to be signed", "/v1/payment-intents", "quoted", "signing-payload", LEDGER, "QUOTED"],
    ["the account, as a payment is asked to be signed", "/v1/payment-intents", "quoted", "signing-payload", BINDING, "QUOTED"],
    ["the simulation, as a payment is asked to be signed", "/v1/payment-intents", "quoted", "signing-payload", SIMULATION, "QUOTED"],
    ["the ledger, as a payment's approval is taken", "/v1/payment-intents", "asked", "authorizations", LEDGER, "AWAITING_SIGNATURE"],
    ["the account, as a payment's approval is taken", "/v1/payment-intents", "asked", "authorizations", BINDING, "AWAITING_SIGNATURE"],
    ["the account, as a swap is asked to be signed", "/v1/asset-swaps", "quoted", "signing-payload", BINDING, "QUOTED"],
    ["the market, as a swap is asked to be signed", "/v1/asset-swaps", "quoted", "signing-payload", (w: string) => w === "market:simulate:get_slot0", "QUOTED"],
    ["the account, before a payment is sent", "/v1/payment-intents", "signed", "submit", BINDING, "SIGNED"],
    ["the account, before a swap is sent", "/v1/asset-swaps", "signed", "submit", BINDING, "SIGNED"],
    ["the market, before a swap is sent", "/v1/asset-swaps", "signed", "submit", (w: string) => w === "market:simulate:get_reserves", "SIGNED"],
  ] as const)("refuses cleanly without %s", async (_what, base, until, action, failing, left) => {
    const { id, path, signer } = await walk(base, until);
    const sent = ledger.sent.length;
    // Not the first read of the request alone: the others of its group are under way when it fails.
    delay = 5;
    broken = failing;
    const reply = await post(`${path}/${action}`, action === "authorizations" ? approval(signer) : {});
    expect(broken).toBeNull();
    expect(reply.statusCode).toBeGreaterThanOrEqual(400);
    expect(await stateOf(id)).toBe(left);
    expect(ledger.sent.length).toBe(sent);
    if (left === "QUOTED" || left === "DRAFT") expect((await db.pool.query("SELECT 1 FROM payment_authorisations WHERE intent_id = $1", [id])).rowCount).toBe(0);
  });

  it("reads once more what a busy node did not answer the first time, at the cost of one call", async () => {
    const { path } = await walk("/v1/payment-intents", "created");
    const clean = await step(async () => post(`${path}/quote`));
    ok(clean);
    const again = await walk("/v1/payment-intents", "created");
    let refused = false;
    rejecting = (what) => what === "simulate:pay" && !refused && (refused = true);
    const retried = await step(async () => post(`${again.path}/quote`));
    ok(retried);
    expect(retried.network.asked.filter((what) => what === "simulate:pay").length)
      .toBe(clean.network.asked.filter((what) => what === "simulate:pay").length + 1);
  });

  it("sends a payment's signed entries to no node once the account has changed", async () => {
    const { id, path, signer } = await walk("/v1/payment-intents", "asked");
    const given = approval(signer);
    ledger.spec = { rules: [ruleFor(0, alice.credential), { id: 1, signers: [{ delegated: contractAt("bob") }] }] };
    seen.length = 0;
    expect((await post(`${path}/authorizations`, given)).json().error?.code).toBe("ACCOUNT_NOT_VERIFIED");
    expect(seen.map((c) => c.what).filter((what) => what.startsWith("simulate:"))).toEqual([]);
    expect(await stateOf(id)).not.toBe("SIGNED");
  });
});

describe("every read of every step, refused by the node", () => {
  const steps = [
    ["/v1/payment-intents", "created", "quote"], ["/v1/payment-intents", "quoted", "signing-payload"],
    ["/v1/payment-intents", "asked", "authorizations"], ["/v1/payment-intents", "signed", "submit"],
    ["/v1/asset-swaps", null, "create"], ["/v1/asset-swaps", "quoted", "signing-payload"],
    ["/v1/asset-swaps", "asked", "authorizations"], ["/v1/asset-swaps", "signed", "submit"],
  ] as const;

  it.each(steps)("%s, %s: %s answers 503 or goes on, and never 500", async (base, until, action) => {
    const act = async () => {
      const at = until ? await walk(base, until) : null;
      const sent = ledger.sent.length;
      seen.length = 0;
      const reply = at
        ? await post(`${at.path}/${action}`, action === "authorizations" ? approval(at.signer) : {})
        : await post(base, swapBody());
      return { reply, id: at?.id, sent };
    };
    const clean = await act();
    ok(clean.reply);
    // Everything that step asks, but the send itself: an unanswered send is looked up by hash, never refused.
    const asked = [...new Set(seen.map((c) => c.what))].filter((what) => what !== "sendTransaction");
    expect(asked.length).toBeGreaterThan(0);
    const answers: [string, number, string | undefined][] = [];
    for (const what of asked) {
      rejecting = null;
      ledger.funded(ACCOUNT);
      await db.pool.query("DELETE FROM sponsor_usage");
      await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
      const run = await (async () => {
        const at = until ? await walk(base, until) : null;
        const sent = ledger.sent.length;
        rejecting = (w) => w === what;
        const reply = at
          ? await post(`${at.path}/${action}`, action === "authorizations" ? approval(at.signer) : {})
          : await post(base, swapBody());
        // A send left unanswered is looked up once the node answers again, before the next case begins.
        rejecting = null;
        if (at && action === "submit") await call(app, alice, "GET", at.path);
        return { reply, sent };
      })();
      const code = run.reply.json().error?.code as string | undefined;
      answers.push([what, run.reply.statusCode, code]);
      // Refused: nothing was sent.
      if (run.reply.statusCode !== 200) expect(ledger.sent.length).toBe(run.sent);
    }
    expect(answers.filter(([, status, code]) => status !== 200 && !(status === 503 && code === "READ_UNAVAILABLE"))).toEqual([]);
  });
});

describe.each(["/v1/payment-intents", "/v1/asset-swaps"] as const)("one tap is enough for %s", (base) => {
  const approve = (path: string, body: unknown) => post(`${path}/authorizations`, body);
  const code = (reply: Awaited<ReturnType<typeof post>>) => reply.json().error?.code as string | undefined;
  const signedEntries = async (id: string) =>
    (await db.pool.query<{ signed_entries: string | null }>("SELECT signed_entries FROM payment_authorisations WHERE intent_id = $1", [id])).rows[0]!.signed_entries;
  const used = async () => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM completed_entry_approvals")).rows[0]!.n;

  it("takes the same answer again after the node went away at any read of the approval", async () => {
    let failed = 0;
    for (let from = 0; from < 40; from++) {
      rejecting = null;
      await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
      const { id, path, signer } = await walk(base, "asked");
      const body = approval(signer);
      const before = await used();
      let asked = 0;
      // Down from its read number `from` onwards.
      rejecting = () => asked++ >= from;
      const first = await approve(path, body);
      rejecting = null;
      if (first.statusCode === 200) break;
      failed++;
      expect([from, first.statusCode, code(first)]).toEqual([from, 503, "READ_UNAVAILABLE"]);
      expect([await stateOf(id), await signedEntries(id), await used()]).toEqual(["AWAITING_SIGNATURE", null, before]);
      expect([from, (await approve(path, body)).json().state]).toEqual([from, "SIGNED"]);
      expect(await used()).toBe(before + 1);
    }
    expect(failed).toBeGreaterThan(1);
  });

  it("is used once when two tabs send it at once, and never again", async () => {
    const { id, path, signer } = await walk(base, "asked");
    const body = approval(signer);
    const before = await used();
    delay = 20;
    const both = await Promise.all([approve(path, body), approve(path, body), approve(path, approval(signer))]);
    delay = 0;
    expect(both.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of both.filter((r) => r.statusCode !== 200)) expect(["AUTH_FAILED", "PAYMENT_STATE", "PAYMENT_PENDING"]).toContain(code(r));
    expect([await stateOf(id), await used()]).toEqual(["SIGNED", before + 1]);
    expect(code(await approve(path, body))).toBe("PAYMENT_STATE");
  });

  it("keeps nothing when the store fails after the check, and takes the same answer afterwards", async () => {
    const { id, path, signer } = await walk(base, "asked");
    const body = approval(signer);
    const before = await used();
    await db.pool.query(`CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE crash'; END $$;
      CREATE TRIGGER crash BEFORE UPDATE ON payment_authorisations FOR EACH ROW EXECUTE FUNCTION crash()`);
    try {
      expect((await approve(path, body)).statusCode).toBe(500);
    } finally {
      await db.pool.query("DROP TRIGGER crash ON payment_authorisations; DROP FUNCTION crash()");
    }
    expect([await stateOf(id), await signedEntries(id), await used()]).toEqual(["AWAITING_SIGNATURE", null, before]);
    expect((await approve(path, body)).json().state).toBe("SIGNED");
  });

  it("refuses a signature made for another payment or one that does not verify, and uses the request up as before", async () => {
    const other = await walk(base, "asked");
    const foreign = approval(other.signer);
    await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
    for (const wrong of [
      () => foreign,
      (signer: Signer) => {
        const own = approval(signer).signatures[0]!;
        return { signatures: [{ ...own, passkey: { ...own.passkey, signature: foreign.signatures[0]!.passkey.signature } }] };
      },
    ]) {
      await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
      const { id, path, signer } = await walk(base, "asked");
      const before = await used();
      const reply = await approve(path, { signatures: [{ ...wrong(signer).signatures[0]!, address: signer.address }] });
      expect([reply.statusCode >= 400, await stateOf(id), await signedEntries(id), await used()]).toEqual([true, "AWAITING_SIGNATURE", null, before]);
      // An answer that failed its check ends the request, as ever.
      expect(code(await approve(path, approval(signer)))).toBe("AUTH_FAILED");
    }
  });
});

describe("one relayer sends for everybody, one transaction at a time", () => {
  const PAY = "/v1/payment-intents";
  const SWAPS = "/v1/asset-swaps";
  const state = async (path: string) => (await call(app, alice, "GET", path)).json().state as string;

  it.each([[PAY, SWAPS], [SWAPS, PAY], [PAY, PAY]] as const)("has %s unsettled: %s waits approved, and is sent in its turn", async (first, second) => {
    // Whatever the cases above left approved and unsent goes first, so that only these two are in the queue.
    await worker();
    ledger.funded(ACCOUNT);
    const stuck = await walk(first, "signed");
    const waiting = await walk(second, "signed");
    const held: (() => Promise<unknown>)[] = [];
    holding = held;
    expect(ok(await post(`${stuck.path}/submit`)).state).toBe("UNKNOWN");
    holding = null;
    const sent = ledger.sent.length;
    // Approved and unsent, and said as that: not a refusal, and nothing about the payment being missing.
    const reply = ok(await post(`${waiting.path}/submit`));
    expect([reply.state, ledger.sent.length]).toEqual(["SIGNED", sent]);
    // The one in the way reaches a ledger; the worker then sends the one that waited.
    await held[0]!();
    expect(await state(stuck.path)).toBe("CONFIRMED");
    await worker();
    expect([await state(waiting.path), ledger.sent.length]).toEqual(["CONFIRMED", sent + 2]);
  });

  it.each([[PAY, SWAPS], [SWAPS, PAY]] as const)("sends %s, loses sight of it, then settles it on the way to sending %s", async (first, second) => {
    const unseen = await walk(first, "signed");
    const next = await walk(second, "signed");
    rejecting = (what) => what === "getTransaction";
    expect(["SUBMITTED", "UNKNOWN"]).toContain(ok(await post(`${unseen.path}/submit`)).state);
    rejecting = null;
    // The first is found on the ledger while the second is prepared. What it moved is read by its own kind.
    expect(ok(await post(`${next.path}/submit`)).state).toBe("CONFIRMED");
    expect(await state(unseen.path)).toBe("CONFIRMED");
  });
});
