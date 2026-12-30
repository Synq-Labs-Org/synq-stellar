/**
 * Regression test for recovery worker fairness when free cancelled payments pile up ahead of a waiting signed payment
 * (and for concurrent submit races and unused approval reuse). LOCAL_UNIT (fixture chain, software passkeys).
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

let delay = 0;
let latency = 0;
let spent = 0;
let rejecting: ((what: string) => boolean) | null = null;
let holding: (() => Promise<unknown>)[] | null = null;
const BUSY = { code: -32004, message: "preflight queue full; retry later" };

function counted<S extends object>(server: S, label: (method: string, args: unknown[]) => string = (method) => method): S {
  return new Proxy(server, {
    get(target, name) {
      const real = Reflect.get(target, name, target) as unknown;
      if (typeof real !== "function") return real;
      return async (...args: unknown[]) => {
        const what = label(String(name), args);
        if (latency) { spent += latency; while (spent >= 1) { ledger.now += 1; spent -= 1; } }
        if (delay) await new Promise((done) => setTimeout(done, delay));
        if (rejecting?.(what)) throw { ...BUSY };
        const answer = () => (real as (...a: unknown[]) => unknown).apply(target, args);
        if (holding && what === "sendTransaction") {
          holding.push(async () => answer());
          return { status: "PENDING", hash: (args[0] as { hash(): Buffer }).hash().toString("hex") };
        }
        return answer();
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
let worker: () => Promise<string[]>;
let recoverPayments: () => Promise<{ id: string }[]>;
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
      rpc: steady(counted(fixturePool(ledger) as AquariusRpc, (method, args) => `market:${named(method, args)}`) as unknown as RpcPort) as unknown as AquariusRpc,
    },
  });
  worker = async () => [...await payments.tick(), ...await swaps.tick()];
  recoverPayments = () => payments.payments.engine.recover();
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
  [delay, rejecting, holding, latency, spent] = [0, null, null, 0, 0];
  ledger.now = Math.floor(Date.now() / 1000);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
  await db.pool.query("DELETE FROM sponsor_usage");
});

const post = (url: string, body: unknown = {}) => call(app, alice, "POST", url, body);
let amount = 30_000_000;
const toBob = () => ({
  kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: String(amount++),
  feeMode: "USDC", maxFeeAtoms: "10000000",
});
const ok = (reply: Awaited<ReturnType<typeof post>>) => {
  expect([reply.statusCode, reply.json().error]).toEqual([200, undefined]);
  return reply.json();
};
const approval = (signer: Signer) =>
  ({ signatures: [{ address: signer.address, passkey: alice.device.get(signer.credentialId, challengeOf(signer.unsignedEntry, signer.contextRuleIds)) }] });
const stateOf = async (id: string) => (await db.pool.query<{ state: string }>("SELECT state FROM payment_intents WHERE id = $1", [id])).rows[0]!.state;

const PAY = "/v1/payment-intents";
async function walk(until: "asked" | "signed") {
  const made = ok(await post(PAY, toBob()));
  const id = made.id as string;
  const path = `${PAY}/${id}`;
  ok(await post(`${path}/quote`));
  const signer = ok(await post(`${path}/signing-payload`)).signers[0] as Signer;
  if (until === "signed") ok(await post(`${path}/authorizations`, approval(signer)));
  return { id, path, signer };
}

async function churn(n: number) {
  for (let i = 0; i < n; i++) {
    const made = await walk("asked");
    ok(await post(`${made.path}/cancel`));
  }
}

async function queued() {
  const stuck = await walk("signed");
  const victim = await walk("signed");
  const held: (() => Promise<unknown>)[] = [];
  holding = held;
  expect(ok(await post(`${stuck.path}/submit`)).state).toBe("UNKNOWN");
  holding = null;
  expect(ok(await post(`${victim.path}/submit`)).state).toBe("SIGNED");
  await held[0]!();
  return { stuck, victim };
}

describe("recovery pass fairness", () => {
  it.each([0, 90])("confirms a waiting signed payment on a slow node even with %i cancelled payments ahead", async (n) => {
    await worker();
    await db.pool.query("UPDATE payment_intents SET closed_at = now() WHERE closed_at IS NULL AND state <> 'SIGNED'");
    ledger.funded(ACCOUNT);
    await churn(n);
    const { victim } = await queued();
    const sentBefore = ledger.sent.length;
    latency = 1.5;
    await worker();
    latency = 0;
    const row = (await db.pool.query<{ state: string }>("SELECT state FROM payment_intents WHERE id = $1", [victim.id])).rows[0]!;
    expect([row.state, ledger.sent.length - sentBefore]).toEqual(["CONFIRMED", 1]);
  }, 120_000);

  it("visits signed rows first, then unresolved sends, then cancelled rows", async () => {
    await worker();
    await db.pool.query("UPDATE payment_intents SET closed_at = now() WHERE closed_at IS NULL");
    ledger.funded(ACCOUNT);
    const cancelled = await walk("asked");
    ok(await post(`${cancelled.path}/cancel`));
    const { stuck, victim } = await queued();
    // Keep the stuck send unresolved during the recovery ordering check.
    const order = (await recoverPayments()).map((r) => r.id);
    expect(order.indexOf(victim.id)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(victim.id)).toBeLessThan(order.indexOf(cancelled.id));
    if (order.includes(stuck.id)) expect(order.indexOf(stuck.id)).toBeLessThan(order.indexOf(cancelled.id));
  });

  it("sends a waiting payment once however the worker and the member race", async () => {
    await worker();
    ledger.funded(ACCOUNT);
    const sentBefore = ledger.sent.length;
    const { victim } = await queued();
    delay = 10;
    await Promise.all([worker(), worker(), ...Array.from({ length: 6 }, () => post(`${victim.path}/submit`))]);
    delay = 0;
    expect([await stateOf(victim.id), ledger.sent.length - sentBefore]).toEqual(["CONFIRMED", 2]);
  });

  it("does not let an unused approval approve another payment or be used by another member", async () => {
    const first = await walk("asked");
    const answer = approval(first.signer).signatures[0]!;
    rejecting = (what) => what.startsWith("simulate:");
    expect((await post(`${first.path}/authorizations`, { signatures: [answer] })).statusCode).toBeGreaterThanOrEqual(400);
    rejecting = null;
    ok(await post(`${first.path}/cancel`));
    expect((await post(`${first.path}/authorizations`, { signatures: [answer] })).json().error.code).toBe("PAYMENT_STATE");
    const second = await walk("asked");
    expect((await post(`${second.path}/authorizations`, { signatures: [answer] })).statusCode).toBeGreaterThanOrEqual(400);
    expect(await stateOf(second.id)).toBe("AWAITING_SIGNATURE");
    const stranger = await call(app, bob, "POST", `${second.path}/authorizations`, { signatures: [answer] });
    const theirSubmit = await call(app, bob, "POST", `${second.path}/submit`, {});
    expect([stranger.json().error.code, theirSubmit.json().error.code]).toEqual(["RESOURCE_NOT_FOUND", "RESOURCE_NOT_FOUND"]);
  });
});
