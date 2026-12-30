/**
 * LOCAL_UNIT. A payment a linked wallet signs and pays for, through the real server and database. The chain is a fixture
 * and the keys are software ones, so nothing here is evidence of anything on a network.
 */
import { randomUUID } from "node:crypto";
import { Account, Address, Keypair, nativeToScVal, Networks, Operation, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createIdentityService, listCredentials, sep53Hash, TESTNET_SMART_ACCOUNT, type Credential } from "../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../packages/identity/test/account-ledger.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import { composePayments, type PaymentServices } from "../src/payments/compose.ts";
import { ClassicNode } from "./classic-node.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, GROUP_PINS, PaymentLedger, ROUTER, ROUTER_WASM } from "./payments-ledger.ts";

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const XLM = 10_000_000n;
const BOB = ACCOUNT;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new PaymentLedger();
const node = new ClassicNode();
const client = node.over(ledger.client());
let services: PaymentServices;
let app: FastifyInstance;

interface Member extends Actor { credential: Credential }
let alice: Member;
let bob: Member;
let mallory: Member;

async function register(name: string, account: string | null): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  if (account) await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  const credential = (await listCredentials(db.pool, id))[0]!;
  return { id, token: (await createSession(db.pool, id)).token, credential };
}

beforeAll(async () => {
  db = await temporaryDatabase();
  services = composePayments({
    pool: db.pool, client, relyingParty, pins: GROUP_PINS, poll: { attempts: 2, intervalMs: 1 },
    options: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  app = await testServer(db.pool, {
    ports: {
      payments: services.payments.port, requests: services.requests.port, walletSends: services.walletSends.port,
      wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: true }),
    },
  });
  bob = await register("Bob", BOB);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  // Linking is limited per member; each test starts with a full allowance.
  alice = await register("Alice", null);
  mallory = await register("Mallory", null);
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice.id, bob.id]);
  ledger.spec = { rules: [ruleFor(0, bob.credential)] };
  Object.assign(node, { send: "APPLY", outcome: "SUCCESS", down: false, oldest: 0, auth: null, now: Math.floor(Date.now() / 1000) });
});

// ---- helpers ----

const post = (actor: Actor, url: string, body: unknown = {}, headers?: Record<string, string>) => call(app, actor, "POST", url, body, headers);
const get = (actor: Actor, url: string) => call(app, actor, "GET", url);
const refusal = (r: { json: () => { error?: { code: string; field?: string } } }) => [r.json().error?.code, r.json().error?.field];

/** A funded classic account on the fixture network, without a USDC trustline unless given one. */
function funded(balance = 100n * XLM, over: { subentries?: number; sponsoring?: number; sponsored?: number; selling?: bigint; weight?: number; memo?: boolean } = {}) {
  const key = Keypair.random();
  node.accounts.set(key.publicKey(), { balance, sequence: 1000n, ...over });
  return key;
}
async function link(who: Actor, wallet = funded()) {
  ledger.wallets.add(wallet.publicKey());
  const made = (await post(who, "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: Networks.TESTNET })).json();
  if (made.error) throw new Error(JSON.stringify(made));
  const linked = (await post(who, "/v1/wallets/connect/verify", {
    challengeId: made.challengeId, signature: Buffer.from(wallet.sign(sep53Hash(made.payload))).toString("base64"), networkPassphrase: Networks.TESTNET,
  })).json();
  expect([linked.error, linked.status]).toEqual([undefined, "VERIFIED"]);
  return { wallet, id: linked.id as string };
}
type Link = Awaited<ReturnType<typeof link>>;
let atoms = XLM;
const send = (from: Link, destination: string | { personId: string }, over: Record<string, unknown> = {}) => ({
  walletId: from.id, payee: typeof destination === "string" ? { type: "ADDRESS", address: destination } : { type: "PERSON", personId: destination.personId },
  asset: "XLM", amountAtoms: String(atoms++), ...over,
});
const make = (who: Actor, body: Record<string, unknown>, key: string = randomUUID()) => post(who, "/v1/wallet-sends", body, { "idempotency-key": key });
const parse = (xdrText: string) => TransactionBuilder.fromXdr(xdrText, Networks.TESTNET) as Transaction;
const sign = (xdrText: string, key: Keypair) => {
  const tx = parse(xdrText);
  tx.sign(key);
  return tx.toXdr();
};
const submit = (who: Actor, id: string, signedXdr: string) => post(who, `/v1/wallet-sends/${id}/signature`, { signedXdr });
async function built(from: Link, body: Record<string, unknown>) {
  const made = await make(alice, body);
  expect([made.json().error, made.json().state]).toEqual([undefined, "BUILT"]);
  const view = made.json() as { id: string; unsignedXdr: string; txHash: string; maxFeeStroops: string; source: string };
  expect(view.source).toBe(from.wallet.publicKey());
  return view;
}
const state = async (id: string) => (await get(alice, `/v1/wallet-sends/${id}`)).json();
const receipts = async (who: Actor, txHash: string) =>
  ((await get(who, "/v1/receipts")).json().receipts as { txHash: string }[]).filter((r) => r.txHash === txHash).length;

// ---- tests ----

describe("a payment a wallet signs and pays for", () => {
  it("sends XLM from a wallet with no USDC trustline: one operation, the wallet's own fee, no memo, sent once", async () => {
    const from = await link(alice);
    const to = funded().publicKey();
    const body = send(from, to);
    const made = await built(from, body);
    const tx = parse(made.unsignedXdr);
    expect([tx.source, tx.sequence, tx.fee, tx.memo.type, tx.signatures.length]).toEqual([from.wallet.publicKey(), "1001", "10000", "none", 0]);
    expect(tx.operations).toMatchObject([{ type: "payment", destination: to, asset: { code: "XLM" } }]);
    expect(Number(tx.timeBounds!.maxTime) - Number(tx.timeBounds!.minTime)).toBe(300);
    const sent = node.sent.length;
    const done = await submit(alice, made.id, sign(made.unsignedXdr, from.wallet));
    expect(done.json()).toMatchObject({ state: "CONFIRMED", txHash: made.txHash, mayStillLand: false, chargedStroops: "100", unsignedXdr: null });
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json().state).toBe("CONFIRMED");
    expect(node.sent.length).toBe(sent + 1);
    await services.walletSends.tick();
    expect(await receipts(alice, made.txHash)).toBe(1);
  });

  it("pays a contact's proven account by the token's transfer with no authority but the wallet's", async () => {
    const from = await link(alice);
    const made = await built(from, send(from, { personId: bob.id }));
    const operation = parse(made.unsignedXdr).operations[0] as { type: string; func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] };
    const invoked = operation.func.value as xdr.InvokeContractArgs;
    expect([operation.type, String(invoked.functionName), Address.fromScVal(invoked.args[1]!).toString()]).toEqual(["invokeHostFunction", "transfer", BOB]);
    expect(operation.auth.map((a) => a.credentials.type)).toEqual(["sorobanCredentialsSourceAccount"]);
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "CONFIRMED", personId: bob.id });
    for (const who of [alice, bob]) expect(await receipts(who, made.txHash)).toBe(1);
  });

  it("refuses a transfer whose simulation asks for more than the wallet's own authority", async () => {
    const from = await link(alice);
    const invoke = new xdr.InvokeContractArgs({ contractAddress: new Address(BOB).toScAddress(), functionName: "transfer", args: [nativeToScVal(1n, { type: "i128" })] });
    const root = (subInvocations: xdr.SorobanAuthorizedInvocation[]) => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invoke), subInvocations,
    });
    node.auth = [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root([root([])]) })];
    expect(refusal(await make(alice, send(from, { personId: bob.id })))[0]).toBe("PAYMENT_REFUSED");
  });

  it("sends USDC to a trustline that can hold it, and refuses without one", async () => {
    const from = await link(alice);
    node.lines.set(from.wallet.publicKey(), { balance: 50n * XLM });
    const none = funded().publicKey();
    const holds = funded().publicKey();
    node.lines.set(holds, { balance: 0n, limit: 3n * XLM });
    expect(refusal(await make(alice, send(from, none, { asset: "USDC" })))).toEqual(["RECIPIENT_CANNOT_RECEIVE", "TRUSTLINE"]);
    expect(refusal(await make(alice, send(from, holds, { asset: "USDC", amountAtoms: String(3n * XLM + 1n) })))).toEqual(["RECIPIENT_CANNOT_RECEIVE", "TRUSTLINE"]);
    expect(refusal(await make(alice, send(from, holds, { asset: "USDC", amountAtoms: String(50n * XLM + 1n) })))[0]).toBe("RECIPIENT_CANNOT_RECEIVE");
    const made = await built(from, send(from, holds, { asset: "USDC", amountAtoms: String(3n * XLM) }));
    expect(parse(made.unsignedXdr).operations).toMatchObject([{ type: "payment", asset: { code: "USDC" } }]);
    node.lines.set(from.wallet.publicKey(), { balance: XLM, selling: 1n });
    expect(refusal(await make(alice, send(from, holds, { asset: "USDC", amountAtoms: String(XLM) })))).toEqual(["NOT_ENOUGH_FUNDS", "USDC"]);
    node.lines.set(from.wallet.publicKey(), { balance: XLM, authorised: false });
    expect(refusal(await make(alice, send(from, holds, { asset: "USDC", amountAtoms: String(XLM) })))).toEqual(["NOT_ENOUGH_FUNDS", "USDC"]);
  });

  it("keeps the reserve to the exact atom, counting subentries, sponsoring and what offers have promised", async () => {
    // Reserve: (2 + 3 + 2 - 1) half XLM = 3 XLM. Spendable: 10 - 3 - 1.5.
    const from = await link(alice, funded(10n * XLM, { subentries: 3, sponsoring: 2, sponsored: 1, selling: 15_000_000n }));
    const spendable = 55_000_000n;
    expect((await get(alice, `/v1/me/wallets/${from.id}/spendable`)).json()).toEqual({
      address: from.wallet.publicKey(), xlmAtoms: String(spendable), usdcAtoms: null, eurcAtoms: null, reserveStroops: "30000000", classicFeeStroops: "10000",
    });
    const to = funded().publicKey();
    expect(refusal(await make(alice, send(from, to, { amountAtoms: String(spendable - 10_000n + 1n) })))).toEqual(["NOT_ENOUGH_FUNDS", "XLM"]);
    const made = await built(from, send(from, to, { amountAtoms: String(spendable - 10_000n) }));
    // One stroop less by the time it is signed, and it is not sent.
    node.accounts.get(from.wallet.publicKey())!.balance -= 1n;
    const sent = node.sent.length;
    expect(refusal(await submit(alice, made.id, sign(made.unsignedXdr, from.wallet)))).toEqual(["NOT_ENOUGH_FUNDS", "XLM"]);
    expect(node.sent.length).toBe(sent);
  });

  it("creates a missing destination only when asked to and only with the minimum", async () => {
    const from = await link(alice);
    const to = Keypair.random().publicKey();
    expect(refusal(await make(alice, send(from, to)))).toEqual(["DESTINATION_MISSING", "XLM"]);
    expect(refusal(await make(alice, send(from, to, { createAccount: true, amountAtoms: String(XLM - 1n) })))).toEqual(["DESTINATION_MISSING", "MINIMUM"]);
    expect(refusal(await make(alice, send(from, to, { createAccount: true, asset: "USDC" })))).toEqual(["DESTINATION_MISSING", "USDC"]);
    const made = await built(from, send(from, to, { createAccount: true, amountAtoms: String(XLM) }));
    expect(parse(made.unsignedXdr).operations).toMatchObject([{ type: "createAccount", destination: to, startingBalance: "1.0000000" }]);
  });

  it("refuses a destination that asks for a memo, now or by the time it is signed", async () => {
    const from = await link(alice);
    expect(refusal(await make(alice, send(from, funded(XLM, { memo: true }).publicKey())))[0]).toBe("MEMO_REQUIRED");
    const to = funded().publicKey();
    const made = await built(from, send(from, to));
    node.accounts.get(to)!.memo = true;
    const sent = node.sent.length;
    expect(refusal(await submit(alice, made.id, sign(made.unsignedXdr, from.wallet)))[0]).toBe("MEMO_REQUIRED");
    expect(node.sent.length).toBe(sent);
  });

  it("refuses a wallet whose own key cannot pay, a contract that is no member's account, itself and a stranger", async () => {
    const from = await link(alice);
    node.accounts.get(from.wallet.publicKey())!.weight = 0;
    expect(refusal(await make(alice, send(from, funded().publicKey())))[0]).toBe("WALLET_UNSUPPORTED");
    node.accounts.get(from.wallet.publicKey())!.weight = 1;
    expect(refusal(await make(alice, send(from, contractAt("nobody"))))[0]).toBe("RECIPIENT_CANNOT_RECEIVE");
    expect(refusal(await make(alice, send(from, from.wallet.publicKey())))).toEqual(["RECIPIENT_CANNOT_RECEIVE", "SAME_ADDRESS"]);
    expect(refusal(await make(alice, send(from, { personId: mallory.id })))[0]).toBe("RESOURCE_NOT_FOUND");
    // Bob's account no longer answers to Bob's passkey.
    ledger.spec = { rules: [] };
    expect((await make(alice, send(from, { personId: bob.id }))).statusCode).toBeGreaterThanOrEqual(400);
  });

  it("sends only the bytes it built, signed once by that wallet", async () => {
    const from = await link(alice);
    const other = await link(alice);
    const to = funded().publicKey();
    const made = await built(from, send(from, to));
    const original = parse(made.unsignedXdr);
    const altered = (over: { destination?: string; amount?: string; fee?: string; source?: string; extra?: boolean; memo?: boolean }) => {
      const builder = new TransactionBuilder(new Account(over.source ?? original.source, "1000"), {
        fee: over.fee ?? original.fee, networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: Number(original.timeBounds!.minTime), maxTime: Number(original.timeBounds!.maxTime) },
      });
      const paid = original.operations[0] as { amount: string };
      const operation = Operation.payment({ destination: over.destination ?? to, asset: (original.operations[0] as never as { asset: never }).asset, amount: over.amount ?? paid.amount });
      builder.addOperation(operation);
      if (over.extra) builder.addOperation(operation);
      const tx = builder.build();
      tx.sign(from.wallet);
      return tx.toXdr();
    };
    const sent = node.sent.length;
    for (const bad of [
      altered({ destination: funded().publicKey() }), altered({ amount: "99.0000000" }), altered({ fee: "20000" }),
      altered({ source: other.wallet.publicKey() }), altered({ extra: true }),
    ]) expect(refusal(await submit(alice, made.id, bad))).toEqual(["SIGNATURE_INVALID", "TRANSACTION"]);
    expect(refusal(await submit(alice, made.id, made.unsignedXdr))).toEqual(["SIGNATURE_INVALID", "WALLET"]);
    expect(refusal(await submit(alice, made.id, sign(made.unsignedXdr, other.wallet)))).toEqual(["SIGNATURE_INVALID", "WALLET"]);
    expect(refusal(await submit(alice, made.id, sign(sign(made.unsignedXdr, from.wallet), other.wallet)))).toEqual(["SIGNATURE_INVALID", "WALLET"]);
    expect((await submit(alice, made.id, "AAAA")).statusCode).toBeGreaterThanOrEqual(400);
    // Signed for another network.
    const elsewhere = TransactionBuilder.fromXdr(made.unsignedXdr, Networks.PUBLIC) as Transaction;
    elsewhere.sign(from.wallet);
    expect(refusal(await submit(alice, made.id, elsewhere.toXdr()))).toEqual(["SIGNATURE_INVALID", "WALLET"]);
    expect(node.sent.length).toBe(sent);
    expect(await state(made.id)).toMatchObject({ state: "BUILT", mayStillLand: true });
  });

  it("looks a lost answer up by its hash and never sends again", async () => {
    const from = await link(alice);
    const made = await built(from, send(from, funded().publicKey()));
    node.send = "LOSE";
    const sent = node.sent.length;
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "SUBMITTED", mayStillLand: true });
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).statusCode).toBeGreaterThanOrEqual(400);
    node.down = false;
    node.send = "APPLY";
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json().state).toBe("CONFIRMED");
    expect(node.sent.length).toBe(sent + 1);
    const { rows } = await db.pool.query("SELECT signed_xdr FROM wallet_sends WHERE id = $1", [made.id]);
    // Kept sealed: what is stored is not a transaction anyone could send.
    expect(rows[0].signed_xdr).not.toBe(node.sent.at(-1));
    expect(() => parse(rows[0].signed_xdr)).toThrow();
  });

  it("says a dropped send may still land, holds a second one back, and says nothing moved only after its time", async () => {
    const from = await link(alice);
    const body = send(from, funded().publicKey());
    const made = await built(from, body);
    node.send = "DROP";
    const sent = node.sent.length;
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "SUBMITTED", mayStillLand: true });
    expect(refusal(await make(alice, body))[0]).toBe("PAYMENT_PENDING");
    expect((await post(alice, `/v1/wallet-sends/${made.id}/cancel`)).statusCode).toBeGreaterThanOrEqual(400);
    const open = (await get(alice, "/v1/open-intents")).json().intents as { id: string; kind: string }[];
    expect(open).toContainEqual(expect.objectContaining({ id: made.id, kind: "WALLET_SEND" }));
    node.now += 301;
    await services.walletSends.tick();
    expect(await state(made.id)).toMatchObject({ state: "EXPIRED", mayStillLand: false });
    expect(node.sent.length).toBe(sent + 1);
    expect((await make(alice, body)).json().state).toBe("BUILT");
  });

  it("does not claim nothing moved when the node's history is gone or the sequence was taken", async () => {
    for (const lose of ["HISTORY", "SEQUENCE"]) {
      const from = await link(alice);
      const made = await built(from, send(from, funded().publicKey()));
      node.send = "DROP";
      await submit(alice, made.id, sign(made.unsignedXdr, from.wallet));
      if (lose === "HISTORY") node.oldest = node.now + 100;
      else node.accounts.get(from.wallet.publicKey())!.sequence = 2000n;
      node.now += 301;
      expect(await state(made.id)).toMatchObject({ state: "UNKNOWN", mayStillLand: true, reason: lose === "HISTORY" ? "RETENTION_GAP" : "SEQUENCE_CONSUMED" });
      node.oldest = 0;
      node.now -= 301;
      node.send = "APPLY";
    }
  });

  it("sends once when the same signature arrives twice at once, and only one of two that share a sequence number", async () => {
    const from = await link(alice);
    const first = await built(from, send(from, funded().publicKey()));
    const second = await built(from, send(from, funded().publicKey()));
    expect(parse(first.unsignedXdr).sequence).toBe(parse(second.unsignedXdr).sequence);
    const sent = node.sent.length;
    const signedXdr = sign(first.unsignedXdr, from.wallet);
    await Promise.all([submit(alice, first.id, signedXdr), submit(alice, first.id, signedXdr)]);
    expect(node.sent.length).toBe(sent + 1);
    expect(await state(first.id)).toMatchObject({ state: "CONFIRMED" });
    expect((await submit(alice, second.id, sign(second.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "FAILED", reason: "SEQUENCE_USED" });
    expect(node.sent.length).toBe(sent + 1);
  });

  it("does not leave an abandoned payment open once the wallet has moved on", async () => {
    const from = await link(alice);
    const to = funded().publicKey();
    const body = send(from, to);
    // The ledger's clock ran behind, so that both time bounds are past for the server's own.
    node.now -= 600;
    // Built and never signed, then another from the same wallet takes the sequence number.
    const abandoned = await built(from, body);
    const paid = await built(from, send(from, to));
    expect((await submit(alice, paid.id, sign(paid.unsignedXdr, from.wallet))).json().state).toBe("CONFIRMED");
    expect(await state(abandoned.id)).toMatchObject({ state: "FAILED", reason: "SEQUENCE_USED", mayStillLand: false });
    // The sequence number was taken by something this server never saw: still nothing of an unsigned one is in any ledger.
    const other = await link(alice);
    const unsigned = await built(other, send(other, to));
    node.accounts.get(other.wallet.publicKey())!.sequence = 5000n;
    node.now += 600;
    await services.walletSends.tick();
    expect(await state(unsigned.id)).toMatchObject({ state: "EXPIRED", mayStillLand: false });
  });

  it("does not send bytes whose sequence number the wallet has used elsewhere", async () => {
    const from = await link(alice);
    const made = await built(from, send(from, funded().publicKey()));
    node.accounts.get(from.wallet.publicKey())!.sequence = 1001n;
    const sent = node.sent.length;
    expect((await submit(alice, made.id, sign(made.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "FAILED", reason: "SEQUENCE_USED", mayStillLand: false });
    expect(node.sent.length).toBe(sent);
  });

  it("records what a wallet sent itself, a failure, and an unsigned send past its time", async () => {
    const from = await link(alice);
    const own = await built(from, send(from, funded().publicKey()));
    // Cancelled here, but the wallet kept a signed copy and sent it.
    expect((await post(alice, `/v1/wallet-sends/${own.id}/cancel`)).json()).toMatchObject({ state: "CANCELLED", mayStillLand: true });
    node.apply(parse(sign(own.unsignedXdr, from.wallet)));
    expect(await state(own.id)).toMatchObject({ state: "CANCELLED" });
    node.now += 301;
    await services.walletSends.tick();
    expect(await db.pool.query("SELECT state FROM wallet_sends WHERE id = $1", [own.id]).then((r) => r.rows[0].state)).toBe("CONFIRMED");

    const failing = await built(from, send(from, funded().publicKey()));
    node.outcome = "FAILED";
    expect((await submit(alice, failing.id, sign(failing.unsignedXdr, from.wallet))).json()).toMatchObject({ state: "FAILED", mayStillLand: false, chargedStroops: "100" });
    expect(await receipts(alice, failing.txHash)).toBe(0);

    const stale = await built(from, send(from, funded().publicKey()));
    node.now += 301;
    const before = node.sent.length;
    expect((await submit(alice, stale.id, sign(stale.unsignedXdr, from.wallet))).json().state).toBe("EXPIRED");
    expect(node.sent.length).toBe(before);
    expect(await state(stale.id)).toMatchObject({ state: "EXPIRED", mayStillLand: false });
  });

  it("is one member's alone, and one idempotency key is one payment", async () => {
    const from = await link(alice);
    const theirs = await link(mallory);
    const body = send(from, funded().publicKey());
    const key = randomUUID();
    const first = (await make(alice, body, key)).json();
    expect((await make(alice, body, key)).json().id).toBe(first.id);
    expect(refusal(await make(alice, { ...body, amountAtoms: "5" }, key))[0]).toBe("IDEMPOTENCY_CONFLICT");
    expect((await make(mallory, body)).statusCode).toBe(404);
    expect((await get(mallory, `/v1/me/wallets/${from.id}/spendable`)).statusCode).toBe(404);
    expect((await get(mallory, `/v1/wallet-sends/${first.id}`)).statusCode).toBe(404);
    expect((await submit(mallory, first.id, sign(first.unsignedXdr, theirs.wallet))).statusCode).toBe(404);
    expect((await post(mallory, `/v1/wallet-sends/${first.id}/cancel`)).statusCode).toBe(404);
    // Unlinked after it was built: nothing is sent.
    await call(app, alice, "DELETE", `/v1/me/wallets/${from.id}`, {});
    const sent = node.sent.length;
    expect((await submit(alice, first.id, sign(first.unsignedXdr, from.wallet))).statusCode).toBeGreaterThanOrEqual(400);
    expect(node.sent.length).toBe(sent);
  });
});
