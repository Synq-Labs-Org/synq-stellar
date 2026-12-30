/**
 * LOCAL_UNIT. The swap routes through the real server, engine and database. The chain, the pool and the contract are
 * fixtures and the passkeys are software ones, so nothing here is evidence of anything on a network.
 */
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../packages/payments/src/index.ts";
import { contractAt, prices as feePrices } from "../../../packages/payments/test/fixtures.ts";
import { composePayments, type PaymentServices } from "../src/payments/compose.ts";
import { operate, operatorEngines } from "../src/payments/operator.ts";
import { composeSwaps } from "../src/swaps/compose.ts";
import type { PaymentsOptions } from "../src/payments/config.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, ROUTER, ROUTER_WASM, TOKEN } from "./payments-ledger.ts";
import { fixturePool, poolPays, SWAP, SWAP_WASM, SwapLedger, swapPrices } from "./swaps-ledger.ts";
import type { ServerPatch } from "../../../plugins/aquarius/test/fixture-server.ts";
import { AQUARIUS_POOL } from "../../../plugins/aquarius/src/pins.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const clock = () => Math.floor(Date.now() / 1000);

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new SwapLedger();
const client = ledger.client();
const relayer = Keypair.random();

/** What the market looks like now; a test changes it and `beforeEach` puts it back. */
let market: { pool: ServerPatch; skewBps: bigint; age: number; moveBps: bigint; silent: boolean };
const calm = () => ({ pool: {}, skewBps: 0n, age: 0, moveBps: 0n, silent: false });

interface World { app: FastifyInstance; payments: PaymentServices; options: PaymentsOptions; tick: () => Promise<string[]> }
async function world(over: { enabled?: boolean; contract?: boolean } = {}): Promise<World> {
  const paymentOptions: PaymentsOptions = {
    deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
    relayer: keypairEnvelopeSigner(relayer), reservedSources: [],
    flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
    prices: { observe: async () => feePrices(ledger.now) },
  };
  const payments = composePayments({ pool: db.pool, client, relyingParty, pins: null, poll: { attempts: 2, intervalMs: 1 }, options: paymentOptions });
  const swaps = composeSwaps({
    pool: db.pool, client, relyingParty, payments, paymentOptions, poll: { attempts: 2, intervalMs: 1 },
    options: {
      enabled: over.enabled ?? true, deployment: over.contract === false ? null : { contract: SWAP, wasmHash: SWAP_WASM },
      rpc: fixturePool(ledger, () => market.pool),
      prices: { observe: async () => { if (market.silent) throw new Error("no answer"); return swapPrices(ledger.now, market); } },
    },
  });
  const app = await testServer(db.pool, { ports: { payments: payments.payments.port, requests: payments.requests.port, swaps: swaps.port } });
  return { app, payments, options: paymentOptions, tick: swaps.tick };
}

let on: World;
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

beforeAll(async () => {
  db = await temporaryDatabase();
  market = calm();
  ledger.now = clock();
  ledger.oldestCloseTime = ledger.now - 1_000_000;
  on = await world();
  alice = await register("Alice", ACCOUNT);
  bob = await register("Bob", contractAt("bob"));
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice.id, bob.id]);
  await creditBudget(db.pool, client.network.networkId, 2_000_000_000n, "fixture-seed");
});
afterAll(async () => {
  await on.app.close();
  await db.drop();
});
beforeEach(async () => {
  market = calm();
  ledger.now = clock();
  ledger.lookupDown(false);
  ledger.send = "ACCEPT";
  ledger.outcome = "SUCCESS";
  ledger.cheats = false;
  ledger.delivers = (quoted) => quoted;
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  // A test leaves nothing waiting: an unsettled swap would rightly hold up the next one like it.
  await db.pool.query("UPDATE payment_intents SET state = 'CANCELLED', version = version + 1 WHERE state = 'AWAITING_SIGNATURE'");
});

const post = (url: string, body: unknown = {}, actor: Actor | null = alice, headers?: Record<string, string>, w = on) => call(w.app, actor, "POST", url, body, headers);
const get = (url: string, actor: Actor | null = alice, w = on) => call(w.app, actor, "GET", url);
const refusal = (r: { statusCode: number; json: () => { error?: { code: string; field?: string } } }) => [r.json().error?.code, r.json().error?.field];

let amount = 20_000_000;
/** Every swap its own amount, so that one test's unsettled attempt never blocks another's. */
const xlmForUsdc = (over: Record<string, unknown> = {}) =>
  ({ sell: "XLM", amountAtoms: String(amount++), slippageBps: 50, feeAsset: "XLM", maxFeeAtoms: "10000000", ...over });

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

async function quoted(body: Record<string, unknown> = xlmForUsdc()) {
  const made = await post("/v1/asset-swaps", body);
  expect([made.statusCode, made.json().error]).toEqual([200, undefined]);
  return made.json() as { id: string; state: string; fee: { asset: "XLM" | "USDC"; atoms: string }; minOutputAtoms: string; amountAtoms: string };
}
async function asked(body?: Record<string, unknown>) {
  const swap = await quoted(body);
  const payload = await post(`/v1/asset-swaps/${swap.id}/signing-payload`);
  expect([payload.statusCode, payload.json().error]).toEqual([200, undefined]);
  return { swap, signer: payload.json().signers[0] as Signer };
}
const approval = (signer: Signer, entry = signer.unsignedEntry) =>
  ({ signatures: [{ address: signer.address, passkey: alice.device.get(signer.credentialId, challengeOf(entry, signer.contextRuleIds)) }] });
async function signed(body?: Record<string, unknown>) {
  const { swap, signer } = await asked(body);
  const done = await post(`/v1/asset-swaps/${swap.id}/authorizations`, approval(signer));
  expect([done.json().state, done.json().error]).toEqual(["SIGNED", undefined]);
  return swap;
}
const balance = (coin: "XLM" | "USDC") => ledger.balances.get(`${TOKEN[coin]}:${ACCOUNT}`)!;
const sentSwaps = () => ledger.executed.length;
const rows = async (where = "terms->>'kind' = 'SWAP'") => (await db.pool.query(`SELECT count(*)::int AS n FROM payment_intents WHERE ${where}`)).rows[0]!.n as number;

describe("a swap the member approves", () => {
  it("shows exact terms, takes one passkey approval and is done only when the transaction matches them", async () => {
    const [xlm, usdc] = [balance("XLM"), balance("USDC")];
    const swap = await quoted(xlmForUsdc({ amountAtoms: "100000000" }));
    const out = poolPays(1, 100_000_000n);
    expect(swap).toMatchObject({
      state: "QUOTED", sell: "XLM", buy: "USDC", account: ACCOUNT, contract: SWAP, amountAtoms: "100000000", quotedOutputAtoms: String(out),
      minOutputAtoms: String((out * 9950n + 9999n) / 10_000n), slippageBps: 50, feeRecipient: FEE_TO, receivedAtoms: null, txHash: null,
      price: { quoted: { num: String(out), den: "100000000" } }, next: ["SIGN", "CANCEL"],
    });
    expect((swap as never as { totalLeaving: unknown }).totalLeaving).toEqual([{ asset: "XLM", atoms: String(100_000_000n + BigInt(swap.fee.atoms)) }]);
    const before = sentSwaps();
    const payload = (await post(`/v1/asset-swaps/${swap.id}/signing-payload`)).json() as { signers: Signer[] };
    expect(payload.signers.map((s) => [s.address, s.contexts])).toEqual([[ACCOUNT, 3]]);
    expect(sentSwaps()).toBe(before);
    expect((await post(`/v1/asset-swaps/${swap.id}/authorizations`, approval(payload.signers[0]!))).json().state).toBe("SIGNED");
    const done = await post(`/v1/asset-swaps/${swap.id}/submit`);
    expect(done.json()).toMatchObject({ state: "CONFIRMED", receivedAtoms: String(out), closed: true });
    expect(ledger.executed.at(-1)).toEqual({ member: ACCOUNT, id: swap.id, fee: BigInt(swap.fee.atoms), out });
    expect([balance("XLM"), balance("USDC")]).toEqual([xlm - 100_000_000n - BigInt(swap.fee.atoms), usdc + out]);
  });

  it("swaps the other way with the fee in the other coin", async () => {
    const swap = await signed({ sell: "USDC", amountAtoms: "10000000", slippageBps: 100, feeAsset: "XLM", maxFeeAtoms: "10000000" });
    const done = (await post(`/v1/asset-swaps/${swap.id}/submit`)).json();
    expect(done).toMatchObject({ state: "CONFIRMED", sell: "USDC", buy: "XLM", totalLeaving: [{ asset: "USDC", atoms: "10000000" }, { asset: "XLM", atoms: swap.fee.atoms }] });
    expect(done.receivedAtoms).toBe(String(poolPays(0, 10_000_000n)));
  });

  it("is never done on a result outside the signed bounds", async () => {
    const swap = await signed();
    ledger.cheats = true;
    ledger.delivers = (quote) => quote / 2n;
    const answer = (await post(`/v1/asset-swaps/${swap.id}/submit`)).json();
    expect([answer.state, answer.receivedAtoms]).toEqual(["UNKNOWN", null]);
    expect((await get(`/v1/asset-swaps/${swap.id}`)).json().state).toBe("UNKNOWN");
  });

  it("fails with nothing moved when the pool gives less than the minimum", async () => {
    const swap = await signed();
    const [xlm, usdc] = [balance("XLM"), balance("USDC")];
    ledger.delivers = (quote) => quote / 2n;
    expect((await post(`/v1/asset-swaps/${swap.id}/submit`)).json().state).toBe("FAILED");
    expect([balance("XLM"), balance("USDC")]).toEqual([xlm, usdc]);
  });
});

// The member is given a second passkey for this one test, and left with one again.
describe("a swap approved with the member's other passkey", () => {
  it("names that passkey and its own rule, takes only its answer and goes through", async () => {
    const held = await register("Alice's phone", contractAt("phone"));
    await db.pool.query("UPDATE users SET smart_account = NULL WHERE id = $1", [held.id]);
    await db.pool.query("UPDATE credentials SET user_id = $1, role = 'RECOVERY', approved_by = $2 WHERE credential_id = $3",
      [alice.id, alice.credential.credentialId, held.credential.credentialId]);
    const backup = (await listCredentials(db.pool, alice.id)).find((c) => c.role === "RECOVERY")!;
    ledger.spec = { rules: [ruleFor(0, alice.credential), ruleFor(1, backup)] };

    const swap = await quoted();
    const reply = await post(`/v1/asset-swaps/${swap.id}/signing-payload`, { credentialId: backup.credentialId });
    expect([reply.statusCode, reply.json().error]).toEqual([200, undefined]);
    const signer = reply.json().signers[0] as Signer;
    expect([signer.credentialId, [...new Set(signer.contextRuleIds)]]).toEqual([backup.credentialId, [1]]);
    const digest = challengeOf(signer.unsignedEntry, signer.contextRuleIds);
    const passkey = held.device.get(backup.credentialId, digest);
    expect((await post(`/v1/asset-swaps/${swap.id}/authorizations`, { signatures: [{ address: signer.address, passkey }] })).json().state).toBe("SIGNED");
    const sent = await post(`/v1/asset-swaps/${swap.id}/submit`);
    expect(sent.json().state).toBe("CONFIRMED");
    // The rows of used approvals keep naming it, so it is put aside and not deleted.
    await db.pool.query("UPDATE credentials SET revoked_at = now() WHERE credential_id = $1", [backup.credentialId]);
  });
});

describe("refused rather than traded elsewhere", () => {
  const replaced = (contract: string, instance: xdr.ScContractInstance) => contract === AQUARIUS_POOL
    ? new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)), storage: instance.storage })
    : instance;
  const cases: [string, () => void, string[]][] = [
    ["a pool whose code was replaced", () => { market.pool = { instance: replaced }; }, ["CAPABILITY_UNAVAILABLE", "CODE_MISMATCH"]],
    ["a stale price", () => { market.age = 100_000; }, ["CAPABILITY_UNAVAILABLE", "PRICE_STALE"]],
    ["sources that disagree", () => { market.skewBps = 300n; }, ["CAPABILITY_UNAVAILABLE", "PRICE_DIVERGENCE"]],
    ["a pool that no longer matches", () => { market.pool = { simulation: (c) => (c.fn === "get_is_killed_swap" ? { retval: xdr.ScVal.scvBool(true) } : undefined) }; },
      ["CAPABILITY_UNAVAILABLE", "POOL_KILLED"]],
    ["a pool that does not answer", () => { market.pool = { rpcDown: true }; }, ["READ_UNAVAILABLE", "READ_FAILED"]],
    ["a price source that does not answer", () => { market.silent = true; }, ["READ_UNAVAILABLE", "READ_FAILED"]],
  ];

  it.each(cases)("quotes nothing with %s", async (_name, spoil, expected) => {
    const before = await rows();
    spoil();
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc()))).toEqual(expected);
    expect(await rows()).toBe(before);
  });

  it.each(cases)("asks for no approval with %s after the quote", async (_name, spoil) => {
    const swap = await quoted();
    spoil();
    const answer = await post(`/v1/asset-swaps/${swap.id}/signing-payload`);
    expect(["CAPABILITY_UNAVAILABLE", "READ_UNAVAILABLE"]).toContain(answer.json().error.code);
  });

  it.each(cases)("sends nothing with %s after the approval", async (_name, spoil) => {
    const swap = await signed();
    const [sent, moves] = [ledger.sent.length, sentSwaps()];
    spoil();
    await post(`/v1/asset-swaps/${swap.id}/submit`);
    expect([ledger.sent.length, sentSwaps()]).toEqual([sent, moves]);
  });

  it.each(cases)("shows swaps unavailable with %s", async (_name, spoil, expected) => {
    spoil();
    expect((await get("/v1/swap-availability")).json()).toMatchObject({ status: "UNAVAILABLE", reason: expected[1] });
  });

  it("says unavailable, not that the member lacks anything, when the pool is replaced as the swap is simulated", async () => {
    // The pool reads well until the engine simulates the swap, which then fails as it would with replaced code.
    ledger.simulationError = "HostError: Error(Contract, #1113)";
    let reads = 0;
    market.pool = { instance: (contract, instance) => (contract === AQUARIUS_POOL && ++reads > 1 ? replaced(contract, instance) : instance) };
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc()))).toEqual(["CAPABILITY_UNAVAILABLE", "CODE_MISMATCH"]);
    ledger.simulationError = null;
  });

  it("sends nothing once the price has moved past the signed floor", async () => {
    const swap = await signed();
    const sent = ledger.sent.length;
    market.moveBps = 180n;
    await post(`/v1/asset-swaps/${swap.id}/submit`);
    expect(ledger.sent.length).toBe(sent);
  });

  it("is off unless turned on, and says so", async () => {
    const off = await world({ enabled: false });
    expect((await get("/v1/swap-availability", alice, off)).json()).toMatchObject({ status: "DISABLED", reason: "ROUTE_DISABLED" });
    const before = await rows();
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc(), alice, undefined, off))).toEqual(["CAPABILITY_UNAVAILABLE", "ROUTE_DISABLED"]);
    expect(await rows()).toBe(before);
    // One approved while swaps were on is not sent once they are off.
    const swap = await signed();
    const sent = ledger.sent.length;
    await post(`/v1/asset-swaps/${swap.id}/submit`, {}, alice, undefined, off);
    await off.tick();
    expect(ledger.sent.length).toBe(sent);
    await off.app.close();
  });

  it("signs nothing without a pinned contract", async () => {
    const bare = await world({ contract: false });
    expect((await get("/v1/swap-availability", alice, bare)).json()).toMatchObject({ status: "UNAVAILABLE", reason: "SWAP_CONTRACT_NOT_DEPLOYED", contract: null });
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc(), alice, undefined, bare))).toEqual(["CAPABILITY_UNAVAILABLE", "SWAP_CONTRACT_NOT_DEPLOYED"]);
    await bare.app.close();
  });

  it("answers availability when all is well", async () => {
    expect((await get("/v1/swap-availability")).json()).toMatchObject({ status: "ENABLED", reason: null, contract: SWAP, feeRecipient: FEE_TO });
  });
});

describe("no hidden conversion", () => {
  it("never makes a swap out of a payment the member cannot cover in that coin", async () => {
    ledger.funded(ACCOUNT, 0n, 1_000_000_000n);
    const before = await rows("true");
    const made = await post("/v1/payment-intents", {
      kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: "5000000", feeMode: "XLM", maxFeeAtoms: "10000000",
    });
    expect(made.statusCode).toBe(200);
    expect(refusal(await post(`/v1/payment-intents/${made.json().id}/quote`))).toEqual(["NOT_ENOUGH_FUNDS", "USDC"]);
    expect(await rows()).toBe(await rows("terms->>'kind' = 'SWAP'"));
    expect(await rows("true")).toBe(before + 1);
    await post(`/v1/payment-intents/${made.json().id}/cancel`);
  });

  it("takes no swap on a payment route and shows none there", async () => {
    const swap = await signed();
    await post(`/v1/asset-swaps/${swap.id}/submit`);
    for (const url of [`/v1/payment-intents/${swap.id}`]) expect((await get(url)).statusCode).toBe(404);
    for (const step of ["quote", "signing-payload", "submit", "cancel"]) expect((await post(`/v1/payment-intents/${swap.id}/${step}`)).statusCode).toBe(404);
    expect(((await get("/v1/payment-intents")).json().payments as { id: string }[]).some((p) => p.id === swap.id)).toBe(false);
    const asSwap = await post("/v1/payment-intents", { kind: "SWAP", source: { type: "ACCOUNT" }, sell: "XLM", amountAtoms: "1", feeMode: "XLM", maxFeeAtoms: "1" });
    expect(asSwap.statusCode).toBe(400);
    // And it is not a transfer to anybody: no receipt, whoever looks.
    await on.payments.tick();
    expect((await db.pool.query("SELECT 1 FROM transfer_receipts WHERE intent_id = $1", [swap.id])).rowCount).toBe(0);
  });

  it("does not let a payment's key or id stand for a swap", async () => {
    const key = randomUUID();
    const body = { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: "7000000", feeMode: "XLM", maxFeeAtoms: "10000000" };
    const paid = await post("/v1/payment-intents", body, alice, { "idempotency-key": key });
    expect((await get(`/v1/asset-swaps/${paid.json().id}`)).statusCode).toBe(404);
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc(), alice, { "idempotency-key": key }))[0]).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("is started by the swap routes and nothing else in the server", () => {
    const root = new URL("../src", import.meta.url).pathname;
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    const holders = files(root).filter((f) => !f.includes("/swaps/") && /ports\.swaps|composeSwaps|createSwaps|\.\.?\/swaps\/service/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(root.length + 1)).sort();
    // The operator's tool takes the engine only to close a swap on the ledger's proof: it calls nothing that starts one.
    // Sync's AI holds the port only to read a member's own swaps and, for the pool card, whether swaps are switched on:
    // none of its tools calls anything else of it.
    expect(holders).toEqual(["assistant/tools/kit.ts", "assistant/tools/pools.ts", "compose.ts", "payments/operator.ts", "server.ts"]);
    expect(readFileSync(join(root, "payments/operator.ts"), "utf8")).not.toMatch(/\.(create|quote|requestSignature|authorise|submit|recover)\(/);
    const calls = files(join(root, "assistant")).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\bswaps\s*[?!]?\.\s*(\w+)|\bswaps\s*\[/g)].map((m) => m[1] ?? "[]"));
    expect(new Set(calls.filter((name) => !["find", "map"].includes(name)))).toEqual(new Set(["availability", "list"]));
    for (const other of ["../../../packages/agent-runtime/src", "../../../packages/kernel/src", "../../../packages/intelligence/src"]) {
      for (const file of files(new URL(other, import.meta.url).pathname)) expect(readFileSync(file, "utf8"), file).not.toMatch(/asset-swaps|@sync-stellar\/swaps|createSwaps/);
    }
  });

  it("needs the member's own session", async () => {
    for (const [method, url] of [["GET", "/v1/swap-availability"], ["GET", "/v1/asset-swaps"], ["POST", "/v1/asset-swaps"]] as const) {
      expect((await call(on.app, null, method, url, method === "POST" ? xlmForUsdc() : undefined)).statusCode).toBe(401);
    }
    const swap = await quoted();
    expect((await get(`/v1/asset-swaps/${swap.id}`, bob)).statusCode).toBe(404);
    for (const step of ["signing-payload", "submit", "cancel"]) expect((await post(`/v1/asset-swaps/${swap.id}/${step}`, {}, bob)).statusCode).toBe(404);
  });
});

describe("one effect at most", () => {
  it("answers the same swap for the same key and refuses another under it", async () => {
    const key = { "idempotency-key": randomUUID() };
    const body = xlmForUsdc();
    const first = (await post("/v1/asset-swaps", body, alice, key)).json();
    const again = (await post("/v1/asset-swaps", body, alice, key)).json();
    expect(again.id).toBe(first.id);
    expect(refusal(await post("/v1/asset-swaps", { ...body, amountAtoms: "999999999" }, alice, key))[0]).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("sends once however often and however many at once it is asked", async () => {
    const swap = await signed();
    const before = sentSwaps();
    await Promise.all([1, 2, 3].map(() => post(`/v1/asset-swaps/${swap.id}/submit`)));
    await post(`/v1/asset-swaps/${swap.id}/submit`);
    await on.tick();
    expect(sentSwaps()).toBe(before + 1);
    expect((await get(`/v1/asset-swaps/${swap.id}`)).json().state).toBe("CONFIRMED");
  });

  it("asks no second approval for the same swap from another tab", async () => {
    const body = xlmForUsdc();
    const [one, two] = [await quoted(body), await quoted(body)];
    expect(one.id).not.toBe(two.id);
    expect((await post(`/v1/asset-swaps/${one.id}/signing-payload`)).statusCode).toBe(200);
    expect(refusal(await post(`/v1/asset-swaps/${two.id}/signing-payload`))[0]).toBe("PAYMENT_PENDING");
  });

  it("finds out by hash after a lost answer and sends nothing new", async () => {
    const swap = await signed();
    const before = sentSwaps();
    ledger.send = "LOSE_RESPONSE";
    ledger.lookupDown(true);
    const lost = (await post(`/v1/asset-swaps/${swap.id}/submit`)).json();
    expect(["SUBMITTED", "UNKNOWN"]).toContain(lost.state);
    ledger.lookupDown(false);
    ledger.send = "ACCEPT";
    expect((await post(`/v1/asset-swaps/${swap.id}/submit`)).json().state).toBe("CONFIRMED");
    expect(sentSwaps()).toBe(before + 1);
  });

  it("takes no approval after the quote ran out", async () => {
    const { swap, signer } = await asked();
    ledger.now += 130;
    const late = await post(`/v1/asset-swaps/${swap.id}/authorizations`, approval(signer));
    expect(["PAYMENT_EXPIRED", "PAYMENT_PENDING"]).toContain(late.json().error.code);
  });

  it("takes no approval of another amount or recipient", async () => {
    const { swap, signer } = await asked();
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(signer.unsignedEntry, "base64");
    const changed = Buffer.from(entry.toXdr());
    // The amount appears in the call and in the transfer below it: changing either is another tree.
    const amountAt = changed.indexOf(Buffer.from(BigInt(swap.amountAtoms).toString(16).padStart(16, "0"), "hex"));
    expect(amountAt).toBeGreaterThan(0);
    changed[amountAt + 7] = changed[amountAt + 7]! ^ 1;
    const answer = await post(`/v1/asset-swaps/${swap.id}/authorizations`, approval(signer, changed.toString("base64")));
    expect(answer.statusCode).toBeGreaterThanOrEqual(400);
    expect((await get(`/v1/asset-swaps/${swap.id}`)).json().state).toBe("AWAITING_SIGNATURE");
  });
});

describe("enough of each coin", () => {
  it("says which coin is short: the fee comes on top and the bought coin cannot pay it", async () => {
    ledger.funded(ACCOUNT, 0n, 100_000_000n);
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc({ amountAtoms: "100000000" })))).toEqual(["NOT_ENOUGH_FUNDS", "XLM"]);
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc({ feeAsset: "USDC" })))).toEqual(["NOT_ENOUGH_FUNDS", "USDC"]);
    expect(await rows("terms->>'kind' = 'SWAP' AND state = 'QUOTED' AND terms->>'feeMode' = 'USDC'")).toBe(0);
  });

  it("names the short coin when the network would not even simulate the swap", async () => {
    ledger.funded(ACCOUNT, 1_000_000_000n, 100_200_000n);
    ledger.simulationError = "HostError: Error(Contract, #10)";
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc({ amountAtoms: "100000000" })))).toEqual(["NOT_ENOUGH_FUNDS", "XLM"]);
    ledger.simulationError = null;
  });

  it("refuses a fee above what the member agreed", async () => {
    expect(refusal(await post("/v1/asset-swaps", xlmForUsdc({ maxFeeAtoms: "1" })))[0]).toBe("FEE_ABOVE_MAXIMUM");
  });
});

// Last: a send that never arrived holds the relayer's lane until its time bound, as it should.
describe("an operator closing a swap nobody could follow", () => {
  /** The tool's own engines, over this world's chain. */
  const resolve = (id: string, outcome: "CONFIRMED" | "FAILED") => operate({
    pool: db.pool, networkId: client.network.networkId,
    engine: operatorEngines({
      pool: db.pool, client, relyingParty, pins: null, poll: { attempts: 2, intervalMs: 1 }, options: on.options,
      swaps: { enabled: false, deployment: { contract: SWAP, wasmHash: SWAP_WASM }, rpc: fixturePool(ledger, () => market.pool), prices: { observe: async () => swapPrices(ledger.now, market) } },
    }),
  }, ["resolve", id, outcome, "operator", "seen on an explorer"]).then((state) => state, (error: { code: string }) => error.code);
  /** Signed and submitted with nothing readable afterwards. */
  async function unknown(send: "DROP" | "LOSE_RESPONSE") {
    const swap = await signed();
    ledger.send = send;
    // A lost answer to a send that arrived: the node also cannot be asked, or it would say so at once.
    ledger.lookupDown(send === "LOSE_RESPONSE");
    const answer = (await post(`/v1/asset-swaps/${swap.id}/submit`)).json();
    expect([answer.state, answer.error]).toEqual(["UNKNOWN", undefined]);
    ledger.lookupDown(false);
    ledger.send = "ACCEPT";
    return swap;
  }

  it("confirms it on the contract's receipt, with what was received", async () => {
    const swap = await unknown("LOSE_RESPONSE");
    expect(await resolve(swap.id, "FAILED")).toBe("RESOLUTION_NOT_PROVEN");
    expect(await resolve(swap.id, "CONFIRMED")).toBe("CONFIRMED");
    const view = (await get(`/v1/asset-swaps/${swap.id}`)).json();
    expect([view.state, view.receivedAtoms]).toEqual(["CONFIRMED", String(ledger.executed.at(-1)!.out)]);
  });

  it("does neither on a receipt outside the signed bounds", async () => {
    const swap = await signed();
    ledger.cheats = true;
    ledger.delivers = (quote) => quote / 2n;
    expect((await post(`/v1/asset-swaps/${swap.id}/submit`)).json().state).toBe("UNKNOWN");
    ledger.ledger += 100;
    for (const outcome of ["CONFIRMED", "FAILED"] as const) expect(await resolve(swap.id, outcome)).toBe("RESOLUTION_NOT_PROVEN");
    ledger.ledger -= 100;
  });

  it("fails it only once no receipt can appear any more", async () => {
    const swap = await unknown("DROP");
    for (const outcome of ["CONFIRMED", "FAILED"] as const) expect(await resolve(swap.id, outcome)).toBe("RESOLUTION_NOT_PROVEN");
    const before = ledger.ledger;
    ledger.ledger += 100;
    expect(await resolve(swap.id, "CONFIRMED")).toBe("RESOLUTION_NOT_PROVEN");
    expect(await resolve(swap.id, "FAILED")).toBe("FAILED");
    ledger.ledger = before;
  });
});
