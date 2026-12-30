/**
 * LOCAL_UNIT. Invoices paid from another chain, through the real routes, arrival store, relayer and invoice service over
 * a throwaway database. Both chains, the attestations, the receivers and the pair gate are stand-ins: nothing here is
 * evidence of anything on a network.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Address, Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createArrivalFollower, createArrivalStore } from "../../../packages/funding/src/arrivals/index.ts";
import { createIdentityService, listCredentials, recordStepUp, stepTarget, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { businessReceivingStepTarget } from "../../../packages/schemas/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import type { GuestPort, LedgerPort, LedgerTransaction, VerifiedTransfer } from "../../../packages/invoices/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { USDC } from "../../../packages/registry/src/index.ts";
import { ARC, ARRIVAL_RECEIVER } from "../../../plugins/cctp/src/index.ts";
import { DEFAULT_TESTNET_SHARED_CODE } from "../../../packages/storage-lifecycle/src/upkeep-config.ts";
import { contractIdFor } from "../../../packages/sponsor/src/index.ts";
import { burnFor, contract, Source, UNIT, World } from "../../../workers/arrivals/test/world.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import { laterInvoices } from "../src/arrivals/compose.ts";
import { createArrivalsPort, type ArrivalReceiverDeployer } from "../src/arrivals/service.ts";
import type { Composed } from "../src/compose.ts";
import { composeInvoices } from "../src/invoices/index.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { PaymentLedger } from "./payments-ledger.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
const PASSPHRASE = "Test SDF Network ; September 2015";
const DEPLOYER = Keypair.random().publicKey();
const many = { capacity: 1e6, refillPerSecond: 1e6 };

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const client = new PaymentLedger().client();
const networkId = client.network.networkId;
const world = new World();
const source = new Source();
let app: FastifyInstance;
let invoices: ReturnType<typeof composeInvoices>["invoices"];
/** The service's clock and the chain's, moved together. */
let skew = 0;
const advance = (seconds: number) => { world.time += seconds; skew += seconds * 1000; };

// What the Stellar ledger shows: the receivers' payments from the fixture chain, and transfers made outside.
const seen = new Map<string, LedgerTransaction>();
let unreadable = false;
const txHash = () => createHash("sha256").update(randomUUID()).digest("hex");
const transferred = (over: Partial<VerifiedTransfer> & Pick<VerifiedTransfer, "txHash" | "from" | "to" | "atoms">): VerifiedTransfer =>
  ({ networkId, opIndex: 0, ledger: 900, closedAt: new Date(world.time * 1000).toISOString(), assetId: USDC.id, memoHash: null, ...over });
const reading: LedgerPort = {
  async lookup(hash) {
    if (unreadable) throw new Error("node down");
    const paid = world.log.find((e) => e.txHash === hash && e.kind === "finalized");
    if (!paid) return seen.get(hash) ?? { state: "NOT_FOUND", closed: false };
    const value = scValToNative(xdr.ScVal.fromXdr((paid.body as { value: string }).value, "base64")) as { amount: bigint; recipient: string };
    return { state: "CONFIRMED", transfers: [transferred({ txHash: hash, from: paid.contract, to: value.recipient, atoms: String(value.amount) })] };
  },
};
const signedOf = (hash: string) => Buffer.from(`signed:${hash}`).toString("base64");
const guests: GuestPort = {
  build: async () => { const hash = txHash(); return { xdr: `unsigned:${hash}`, txHash: hash }; },
  isPrepared: (_n, signed, hash) => signed === signedOf(hash),
  send: async () => {},
};

interface Member extends Actor { device: SoftwareAuthenticator; credentialId: string; account: string }
let owner: Member;
let alice: Member;
const accounts = new Map<string, string>();
const newStore = () => createArrivalStore({ pool: db.pool, networkId, invoiceStatus: (a) => invoices.bridge.status(a.claimRef!) });

async function register(name: string): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  const account = contract();
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  accounts.set(id, account);
  return { id, token: (await createSession(db.pool, id)).token, device, account, credentialId: (await listCredentials(db.pool, id))[0]!.credentialId };
}

const receivers: ArrivalReceiverDeployer = {
  deployer: DEPLOYER,
  async deploy({ salt, constructorArgs }) {
    const [asset, recipient, claimId, min, max, recovery, expiresAt] = constructorArgs.map((v) => scValToNative(v) as unknown);
    world.deployReceiver(contractIdFor(PASSPHRASE, DEPLOYER, salt), {
      asset: String(asset), recipient: String(recipient), claimId: Buffer.from(claimId as Uint8Array).toString("hex"),
      minAmount: min as bigint, maxAmount: max as bigint, recovery: String(recovery), expiresAt: Number(expiresAt),
    });
  },
};

let shop: string;
beforeAll(async () => {
  process.env.SIGNED_BYTES_KEYS ??= `test:${"11".repeat(32)}`;
  db = await temporaryDatabase();
  const later = laterInvoices();
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const composed: Composed = {
    ports: {
      identity, wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: false }),
      arrivals: createArrivalsPort({
        store: createArrivalStore({ pool: db.pool, networkId, invoiceStatus: (a) => later.port.status(a.claimRef!, world.time) }),
        chain: world, passphrase: PASSPHRASE, receivers, invoices: later.port, gate: { assert: () => {} },
        ownAccount: async (userId) => accounts.get(userId) ?? null,
      }),
    },
    attachArrivalInvoices: later.attach,
  };
  invoices = composeInvoices({
    pool: db.pool, client, publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" }, chain: { ledger: reading, guests },
    now: () => Date.now() + skew,
  }).invoices;
  app = await testServer(db.pool, {
    ports: composed.ports, rateLimits: { ip: many, anonymous: many, session: many, account: many, sessionReads: many, accountReads: many, guestPay: many },
  });
  owner = await register("Owner");
  alice = await register("Alice");
  shop = (await post(owner, "/v1/businesses", { name: "Corner Shop" })).body.id;
  const ownerAddr = (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [owner.id])).rows[0]!.smart_account;
  await withTransaction(db.pool, (c) => recordStepUp(c, owner.id, createHash("sha256").update(owner.token).digest("hex"),
    { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(shop, "CONTRACT_C", ownerAddr)) }, "PASSKEY"));
  await post(owner, `/v1/businesses/${shop}/receiving`);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

// ---- helpers ----

async function answered(sent: ReturnType<typeof call>) { const r = await sent; return { status: r.statusCode, body: r.json() }; }
function post(actor: Actor | null, url: string, body: unknown = {}) { return answered(call(app, actor, "POST", url, body)); }
const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code;
const key = () => randomBytes(32).toString("base64url");

async function invoiced(atoms = UNIT, expiresInSeconds?: number) {
  const id = (await post(owner, `/v1/businesses/${shop}/invoices`, { title: "Order", assetId: USDC.id, amountAtoms: String(atoms), ...(expiresInSeconds ? { expiresInSeconds } : {}) })).body.id as string;
  const { digest } = (await post(owner, `/v1/invoices/${id}/signing-payload`)).body;
  const a = owner.device.get(owner.credentialId, Buffer.from(digest, "hex").toString("base64url"));
  await post(owner, `/v1/invoices/${id}/issue`, { digest, assertion: { credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature } });
  const token = (await post(owner, `/v1/invoices/${id}/links`)).body.token as string;
  return { id, token };
}
type Invoiced = Awaited<ReturnType<typeof invoiced>>;
const view = async (i: Invoiced) => (await answered(call(app, owner, "GET", `/v1/invoices/${i.id}`))).body;
const paymentsOf = async (i: Invoiced) => (await view(i)).payments.map((p: { exception: string | null; settles: boolean }) => [p.exception, p.settles]);
const checkout = async (i: Invoiced) => (await post(null, "/v1/checkout", { checkoutToken: i.token })).body;

/** A guest's quote of paying this invoice from another chain. */
async function quoteGuest(i: Invoiced, refund = Keypair.random().publicKey()) {
  const mine = { checkoutToken: i.token, attemptKey: key() };
  const quote = await post(null, "/v1/checkout/arrival", { ...mine, sourceDomain: ARC.domain, sourceToken: ARC.usdc, refundAddress: refund });
  return { mine, quote: quote.body, refund };
}
/** Quoted and given its calls; `send` makes the burn and names it. */
async function bridging(i: Invoiced, refund?: string) {
  const q = await quoteGuest(i, refund);
  expect(q.quote).toMatchObject({ canBurn: true });
  const own = { ...q.mine, id: q.quote.id as string };
  expect((await post(null, "/v1/checkout/arrival/burn", own)).status).toBe(200);
  const address = q.quote.summary.recipientAddress as string;
  const burn = source.add(burnFor({ kind: "INVOICE", claimId: q.quote.claimId, destination: { address } }));
  return {
    ...q, own, address, burn,
    send: async () => expect((await post(null, "/v1/checkout/arrival/source", { ...own, txHash: burn.tx })).status).toBe(200),
    status: async () => (await post(null, "/v1/checkout/arrival/status", own)).body,
  };
}
const relayer = (over: { onCredit?: (claimId: string) => Promise<void> } = {}) => createArrivalFollower({
  store: newStore(), chain: world, source, attestations: source.attestations,
  onCredit: async (_arrival, credit) => {
    if (over.onCredit) return over.onCredit(credit.claimId);
    const failed = await invoices.bridge.recordArrivals(credit.claimId);
    if (failed[0]) throw new Error(failed[0].error);
  },
  onUncredited: (arrival, hash) => invoices.bridge.recordUncredited(arrival.claimRef!, hash),
});
const follow = (id: string, over?: Parameters<typeof relayer>[0]) => relayer(over).advance(id);
/** A guest pays on Stellar itself: prepared, then confirmed by the ledger. */
async function direct(i: Invoiced) {
  const mine = { checkoutToken: i.token, attemptKey: key() };
  const from = Keypair.random().publicKey();
  const prepared = await post(null, "/v1/checkout/guest", { ...mine, from });
  return {
    prepared,
    async land() {
      const hash = prepared.body.txHash as string;
      const to = (await view(i)).descriptor.recipient.address as string;
      seen.set(hash, { state: "CONFIRMED", transfers: [transferred({ txHash: hash, from, to, atoms: (await view(i)).amountAtoms })] });
      return (await post(null, "/v1/checkout/guest/status", mine)).body;
    },
  };
}

// ---- tests ----

describe("an invoice paid from another chain", () => {
  it("is paid once by a guest, however often the credit is told, and shows nobody else the arrival", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    expect(b.quote.summary).toMatchObject({ recovery: b.refund });
    await b.send();
    await follow(b.own.id);
    const done = await b.status();
    expect(done).toMatchObject({ state: "CREDITED", outlook: null, creditedAtoms: String(UNIT) });
    await Promise.all([follow(b.own.id), follow(b.own.id), invoices.bridge.recordArrivals(), invoices.bridge.recordArrivals(), invoices.sweep()]);
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
    expect((await view(i)).payments[0]).toMatchObject({ txHash: done.creditTxHash, fromAddress: b.address, refundTo: b.refund });
    expect((await checkout(i)).receipt).toMatchObject({ txHash: done.creditTxHash, amountAtoms: String(UNIT) });

    expect(code(await post(null, "/v1/checkout/arrival/status", { ...b.own, attemptKey: key() }))).toBe("RESOURCE_NOT_FOUND");
    expect(code(await post(null, "/v1/checkout/arrival/status", { ...b.own, checkoutToken: (await invoiced()).token }))).toBe("RESOURCE_NOT_FOUND");
    expect(code(await post(null, "/v1/checkout/arrival/status", { ...b.own, checkoutToken: key() }))).toBe("RESOURCE_NOT_FOUND");
  });

  it("is paid by a member through the arrival routes, with the checkout token and no other name", async () => {
    const i = await invoiced();
    const quote = (await post(alice, "/v1/bridge-arrivals/quote", { kind: "INVOICE", sourceDomain: ARC.domain, sourceToken: ARC.usdc, invoice: i.token })).body;
    expect(quote).toMatchObject({ canBurn: true, summary: { recovery: alice.account, payee: owner.account } });
    expect((await post(alice, `/v1/bridge-arrivals/${quote.id}/burn`)).status).toBe(200);
    const burn = source.add(burnFor({ kind: "INVOICE", claimId: quote.claimId, destination: { address: quote.summary.recipientAddress } }));
    await post(alice, `/v1/bridge-arrivals/${quote.id}/source`, { txHash: burn.tx });
    await follow(quote.id);
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
    const stored = JSON.stringify([(await db.pool.query("SELECT * FROM bridge_arrivals")).rows, (await db.pool.query("SELECT * FROM api_idempotency")).rows]);
    expect(stored).not.toContain(i.token);
    const byId = (await post(alice, "/v1/bridge-arrivals/quote", { kind: "INVOICE", sourceDomain: ARC.domain, sourceToken: ARC.usdc, invoice: i.id })).body;
    expect(byId.canBurn ?? false).toBe(false);
  });
});

describe("two payers through different ways", () => {
  it("takes no payment on Stellar while a proven burn is on its way, and no second one from another chain", async () => {
    const j = await invoiced();
    const c = await bridging(j);
    await c.send();
    // Named, not yet proven by the relayer: nothing is blocked by a hash alone.
    expect((await checkout(j)).status).toBe("ISSUED");
    world.refuseNext = "CCTP_MINT";
    await follow(c.own.id);
    expect((await checkout(j))).toMatchObject({ status: "PAYMENT_PENDING" });
    expect(code((await direct(j)).prepared)).toBe("INVOICE_PAYING");
    expect((await quoteGuest(j)).quote).toMatchObject({ canBurn: false, reason: "INVOICE_PAYING" });
    await follow(c.own.id);
    expect([(await view(j)).status, await paymentsOf(j)]).toEqual(["PAID", [[null, true]]]);
  });

  it("takes no burn while somebody holds it here", async () => {
    const i = await invoiced();
    const q = await quoteGuest(i);
    expect((await direct(i)).prepared.status).toBe(200);
    expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: false, reason: "INVOICE_PAYING" });
    expect(code(await post(null, "/v1/checkout/arrival/burn", { ...q.mine, id: q.quote.id }))).toBe("INVOICE_PAYING");
  });

  it("waits for a payment here that may still land, and returns the other chain's money once it has", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    const d = await direct(i);
    expect(d.prepared.status).toBe(200);
    await b.send();
    await follow(b.own.id);
    expect([(await view(i)).status, await paymentsOf(i), await b.status()]).toMatchObject(["PAYMENT_PENDING", [], { creditTxHash: null }]);
    expect((await d.land()).status).toBe("CONFIRMED");
    await follow(b.own.id);
    const stuck = await b.status();
    expect(stuck).toMatchObject({ state: "RECOVERY_NEEDED" });
    expect(stuck.outlook).toContain(b.refund);
    advance(86_500);
    try {
      await follow(b.own.id);
      await follow(b.own.id);
      expect(await b.status()).toMatchObject({ state: "RECOVERED", outlook: `The money went back to ${b.refund}.` });
    } finally {
      advance(-86_500);
    }
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
    expect(world.balances.get(b.refund)).toBe(UNIT);
  });

  it("credits one of two burns of the same payment and gives the other back", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await b.send();
    await follow(b.own.id);
    const again = source.add(burnFor({ kind: "INVOICE", claimId: b.quote.claimId, destination: { address: b.address } }));
    expect((await post(null, "/v1/checkout/arrival/source", { ...b.own, txHash: again.tx })).status).toBe(200);
    for (let n = 0; n < 4; n++) await follow(b.own.id);
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
    expect(world.balances.get(b.refund)).toBe(UNIT);
  });

  it("records exactly one as paying when a payment made outside lands as the receiver pays", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await b.send();
    const to = (await view(i)).descriptor.recipient.address as string;
    const outside = transferred({ txHash: txHash(), from: Keypair.random().publicKey(), to, atoms: String(UNIT) });
    seen.set(outside.txHash, { state: "CONFIRMED", transfers: [outside] });
    await Promise.all([follow(b.own.id), post(owner, `/v1/invoices/${i.id}/attach`, { txHash: outside.txHash })]);
    await follow(b.own.id);
    const made = await paymentsOf(i);
    expect(made.filter(([, settles]: [unknown, boolean]) => settles)).toHaveLength(1);
    expect((await view(i)).status).toBe("PAID");
  });
});

describe("no burn for an invoice that can no longer be paid", () => {
  const ends: [string, (i: Invoiced) => Promise<() => void>, string][] = [
    ["already paid", async (i) => {
      expect((await (await direct(i)).land()).status).toBe("CONFIRMED");
      return () => {};
    }, "PAID"],
    ["cancelled", async (i) => {
      await post(owner, `/v1/invoices/${i.id}/void`);
      return () => {};
    }, "VOID"],
    // Longer than the hour the invoice was issued for.
    ["past its time", async () => {
      advance(3601);
      return () => advance(-3601);
    }, "EXPIRED"],
  ];
  it.each(ends)("gives none, to a guest quoted before or after, once it is %s", async (_name, end, status) => {
    const i = await invoiced(UNIT, 3600);
    const before = await quoteGuest(i);
    expect(before.quote).toMatchObject({ canBurn: true });
    const undo = await end(i);
    try {
      expect((await view(i)).status).toBe(status);
      const receivers_ = world.receivers.size;
      const asked = await post(null, "/v1/checkout/arrival/burn", { ...before.mine, id: before.quote.id });
      expect(asked.status).not.toBe(200);
      expect(asked.body.burn).toBeUndefined();
      expect((await quoteGuest(i)).quote.canBurn ?? false).toBe(false);
      expect((await checkout(i)).arrivals ?? null).toBeNull();
      expect((await db.pool.query("SELECT burn_issued_at FROM bridge_arrivals WHERE id = $1", [before.quote.id])).rows[0].burn_issued_at).toBeNull();
      expect(world.receivers.size).toBe(receivers_);
    } finally {
      undo();
    }
  });
});

describe("the one live receiver of an invoice", () => {
  const SIX_HOURS = 6 * 3600;
  const idOf = async (token: string) => (await post(null, "/v1/checkout", { checkoutToken: token })).body.descriptor;
  const hold = (db_: { query: (sql: string, values: unknown[]) => Promise<unknown> }, id: string) =>
    db_.query("UPDATE bridge_arrivals SET receiver_at = $2 WHERE id = $1", [id, world.time]);
  const burnOf = (q: Awaited<ReturnType<typeof quoteGuest>>) => post(null, "/v1/checkout/arrival/burn", { ...q.mine, id: q.quote.id });

  it("pays for six hours at most, never past the invoice, and is refused with too little time left", async () => {
    const long = await invoiced();
    expect((await quoteGuest(long)).quote.expiresAt).toBe(world.time + SIX_HOURS);
    const short = await invoiced(UNIT, 3600);
    const ends = Math.floor(Date.parse((await idOf(short.token)).expiresAt) / 1000);
    const q = await quoteGuest(short);
    expect(q.quote.expiresAt).toBe(ends);
    // 8 seconds of standard finality and 15 minutes to sign and settle must still fit.
    advance(3600 - 900);
    try {
      expect(code(await burnOf(q))).toBe("OPERATION_EXPIRED");
      expect((await quoteGuest(short)).quote).toMatchObject({ canBurn: false, reason: "INTENT_EXPIRING" });
    } finally {
      advance(-(3600 - 900));
    }
  });

  it("tells the payer before they burn what happens to late money", async () => {
    const q = await quoteGuest(await invoiced());
    const until = new Date(q.quote.expiresAt * 1000).toISOString();
    expect(q.quote.summary.lines.join("\n")).toContain(`This invoice is paid once. This payment can reach it until ${until}; money that arrives later comes back to ${q.refund}.`);
    expect(q.quote.summary.lines.join("\n")).toContain("your money can still reach the business");
    const mine = (await post(alice, "/v1/bridge-arrivals/quote", { kind: "PERSONAL", sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: String(UNIT), maxFeeAtoms: "0" })).body;
    expect([mine.canBurn, mine.summary.lines.join("\n").includes("invoice"), mine.expiresAt]).toEqual([true, false, world.time + 24 * 3600]);
  });

  it("is given to one of two payers burning at once, and to another only once it expired", async () => {
    const i = await invoiced();
    const both = [await quoteGuest(i), await quoteGuest(i)];
    const answers = await Promise.all(both.map(burnOf));
    expect(answers.map((r) => r.status === 200 ? "OK" : code(r)).sort()).toEqual(["INVOICE_PAYING", "OK"]);
    const lost = both[answers.findIndex((r) => r.status !== 200)]!;
    const made = await db.pool.query("SELECT id, receiver_at, destination_address FROM bridge_arrivals WHERE claim_id = $1", [both[0]!.quote.claimId]);
    expect(made.rows.filter((r) => r.receiver_at !== null)).toHaveLength(1);
    expect((await Promise.all(made.rows.map((r) => world.receiverInfo(r.destination_address)))).filter((r) => r.exists)).toHaveLength(1);
    expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: false, reason: "INVOICE_PAYING" });
    await expect(hold(db.pool, lost.quote.id)).rejects.toMatchObject({ constraint: "bridge_one_live_receiver" });

    advance(SIX_HOURS + 1);
    try {
      expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: true });
    } finally {
      advance(-(SIX_HOURS + 1));
    }
  });

  it("is held by the database alone, whatever writes at the same time", async () => {
    const i = await invoiced();
    const [a, b] = [await quoteGuest(i), await quoteGuest(i)];
    const [first, second] = [await db.pool.connect(), await db.pool.connect()];
    try {
      await first.query("BEGIN");
      await hold(first, a.quote.id);
      let settled = false;
      const other = hold(second, b.quote.id).then(() => "HELD", (e: { constraint?: string }) => e.constraint).finally(() => { settled = true; });
      await new Promise((done) => setTimeout(done, 200));
      expect(settled).toBe(false);
      await first.query("COMMIT");
      expect(await other).toBe("bridge_one_live_receiver");
      await expect(first.query("UPDATE bridge_arrivals SET receiver_at = receiver_at + 1 WHERE id = $1", [a.quote.id])).rejects.toThrow("not changed");
      // Given back by the first: the second may be held.
      await first.query("INSERT INTO bridge_recoveries (arrival_id, tx_hash, atoms, recovery) VALUES ($1,$2,1,$3)", [a.quote.id, txHash(), a.refund]);
      await hold(second, b.quote.id);
    } finally {
      first.release();
      second.release();
    }
  });

  it("warns the merchant who voids while it is live that money may still arrive", async () => {
    const unburnt = await invoiced();
    await quoteGuest(unburnt);
    expect((await post(owner, `/v1/invoices/${unburnt.id}/void`)).body.notice).toBeNull();

    const i = await invoiced();
    const b = await bridging(i);
    expect((await view(i)).notice).toBeNull();
    const voided = (await post(owner, `/v1/invoices/${i.id}/void`)).body;
    expect(voided.notice).toContain(`may still arrive at your account until ${new Date(b.quote.expiresAt * 1000).toISOString()}`);
    advance(SIX_HOURS + 1);
    try {
      expect((await view(i)).notice).toBeNull();
    } finally {
      advance(-(SIX_HOURS + 1));
    }
  });
});

describe("what the screens read", () => {
  const offered = { sourceDomain: ARC.domain, sourceName: "Arc testnet", sourceToken: ARC.usdc, minutes: 1, maxHours: 6 };
  const latest = async (actor: Actor | null, i: Invoiced) =>
    (await post(actor, actor ? "/v1/bridge-arrivals/latest" : "/v1/checkout/arrival/latest", { checkoutToken: i.token })).body.arrival;

  it("offers another chain on a checkout only while a quote would be answered", async () => {
    const i = await invoiced();
    expect((await checkout(i)).arrivals).toEqual(offered);
    await quoteGuest(i);
    expect((await checkout(i)).arrivals).toEqual(offered);
    const b = await bridging(i);
    expect((await checkout(i)).arrivals).toBeNull();
    // Its one claim is used, by money that cannot pay: nothing more would be credited.
    world.refuseNext = "CCTP_MINT";
    await b.send();
    await follow(b.own.id);
    advance(6 * 3600 + 1);
    try {
      expect((await checkout(i)).arrivals).toBeNull();
      expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: false, reason: "CLAIM_ALREADY_CLAIMED" });
    } finally {
      advance(-(6 * 3600 + 1));
    }
    const short = await invoiced(UNIT, 3600);
    advance(2800);
    try {
      expect((await checkout(short)).arrivals).toBeNull();
    } finally {
      advance(-2800);
    }
    // The real gate, with every pair off, offers nothing.
    const closed = createArrivalsPort({ store: newStore(), chain: world, passphrase: PASSPHRASE, receivers, invoices: invoices.bridge as never, ownAccount: async () => null });
    expect(await closed.offer({ claimId: "ab".repeat(32), expiresAt: world.time + 86_400 })).toBeNull();
  });

  it("gives a screen what the receiver's address is computed from", async () => {
    const q = await quoteGuest(await invoiced());
    const r = q.quote.summary.receiver;
    const address = (a: string) => Address.fromString(a).toScVal();
    const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });
    const salt = createHash("sha256").update(xdr.ScVal.scvVec([
      address(r.asset), address(r.recipient), xdr.ScVal.scvBytes(Buffer.from(r.claimId, "hex")), i128(r.minAtoms), i128(r.maxAtoms),
      address(r.recovery), nativeToScVal(BigInt(r.expiresAt), { type: "u64" }),
    ]).toXdr()).digest();
    expect([salt.toString("hex"), contractIdFor(r.networkPassphrase, r.deployer, salt)]).toEqual([r.salt, q.quote.summary.recipientAddress]);
  });

  it("shows the merchant a live receiver before they void", async () => {
    const i = await invoiced();
    expect((await view(i)).bridgeLateUntil).toBeNull();
    const b = await bridging(i);
    expect(await view(i)).toMatchObject({ status: "ISSUED", bridgeLateUntil: new Date(b.quote.expiresAt * 1000).toISOString(), notice: null });
  });

  it("finds a member their own latest transfer, and tells a link holder nothing about who paid", async () => {
    const i = await invoiced();
    expect([await latest(alice, i), await latest(null, i)]).toEqual([null, null]);
    const mine = (await post(alice, "/v1/bridge-arrivals/quote", { kind: "INVOICE", sourceDomain: ARC.domain, sourceToken: ARC.usdc, invoice: i.token })).body;
    expect(await latest(alice, i)).toMatchObject({ id: mine.id, state: "READY" });
    expect([await latest(owner, i), await latest(null, i)]).toEqual([null, null]);

    const b = await bridging(i);
    await b.send();
    await follow(b.own.id);
    const shown = await latest(null, i);
    expect(shown).toEqual({ state: "CREDITED", amountAtoms: String(UNIT), createdAt: expect.any(String), expiresAt: b.quote.expiresAt });
    expect(await latest(alice, i)).toMatchObject({ id: mine.id });
    expect(code(await post(null, "/v1/checkout/arrival/latest", { checkoutToken: key() }))).toBe("RESOURCE_NOT_FOUND");
  });

  it("takes nothing from a guest while guest checkout is off", async () => {
    const i = await invoiced();
    const off = composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed: { ports: {} }, env: { INVOICES: "1" }, chain: { ledger: reading, guests } }).invoices;
    await expect(off.bridge.terms(i.token, true)).rejects.toMatchObject({ code: "CHECKOUT_DISABLED" });
    await expect(off.bridge.open(i.id, true)).rejects.toMatchObject({ code: "CHECKOUT_DISABLED" });
    await expect(off.bridge.terms(i.token, false)).resolves.toMatchObject({ ref: i.id });
  });
});

describe("money that cannot pay the invoice", () => {
  it("never marks a voided invoice paid, and tells the payer where the money goes", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await post(owner, `/v1/invoices/${i.id}/void`);
    await b.send();
    await follow(b.own.id);
    const stuck = await b.status();
    expect(stuck.state).toBe("RECOVERY_NEEDED");
    expect(stuck.outlook).toMatch(new RegExp(`goes back to ${b.refund} after `));
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["VOID", []]);

    // Anyone can still make the receiver pay the business before its deadline: flagged, not paid.
    expect(world.finalize(b.address)).toBe(true);
    await follow(b.own.id);
    await follow(b.own.id);
    expect(await b.status()).toMatchObject({ state: "PAID_WITHOUT_CREDIT", note: "PAID_WITHOUT_CLAIM" });
    expect([(await view(i)).status, await paymentsOf(i), (await view(i)).openExceptions]).toEqual(["VOID", [["AFTER_VOID", false]], 1]);
  });

  it("flags a credit for an invoice voided after the claim, and takes its refund at the payer's own address", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await b.send();
    world.refuseNext = "RECEIVER_FINALIZE";
    await follow(b.own.id);
    await post(owner, `/v1/invoices/${i.id}/void`);
    expect(world.finalize(b.address)).toBe(true);
    await follow(b.own.id);
    expect(await b.status()).toMatchObject({ state: "CREDITED", outlook: expect.stringContaining("AFTER_VOID") });
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["VOID", [["AFTER_VOID", false]]]);
    const flagged = (await view(i)).payments[0];
    const refund = (to: string) => {
      const t = transferred({ txHash: txHash(), from: flagged.toAddress, to, atoms: String(UNIT) });
      seen.set(t.txHash, { state: "CONFIRMED", transfers: [t] });
      return post(owner, `/v1/invoices/${i.id}/payments/${flagged.id}/resolve`, { action: "REFUND", refundTxHash: t.txHash });
    };
    expect(code(await refund(b.address))).toBe("REFUND_NOT_PROVEN");
    expect((await refund(flagged.refundTo)).body.payments[0].resolution).toBe("REFUNDED");
  });

  it("returns money that arrives after the invoice expired", async () => {
    const i = await invoiced(UNIT, 3600);
    const b = await bridging(i);
    await b.send();
    advance(3700);
    try {
      await follow(b.own.id);
      await follow(b.own.id);
      expect((await b.status()).state).toBe("RECOVERED");
      expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["EXPIRED", []]);
      expect(world.balances.get(b.refund)).toBe(UNIT);
      expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: false });
    } finally {
      advance(-3700);
    }
  });

  it("does not count a burn of another amount, and returns it after the deadline", async () => {
    // The burn the fixture makes is of one unit; this invoice asks for two.
    const i = await invoiced(2n * UNIT);
    const b = await bridging(i);
    await b.send();
    await follow(b.own.id);
    expect(await b.status()).toMatchObject({ state: "SOURCE_REJECTED", sources: [{ state: "REJECTED" }] });
    expect((await checkout(i)).status).toBe("ISSUED");
    // Anybody may still mint it into the receiver, which holds too little to pay.
    world.mint(b.burn.message);
    expect(world.finalize(b.address)).toBe(false);
    advance(86_500);
    try {
      await follow(b.own.id);
      await follow(b.own.id);
      expect(world.balances.get(b.refund)).toBe(UNIT);
    } finally {
      advance(-86_500);
    }
    expect(await paymentsOf(i)).toEqual([]);
  });
});

describe("a relayer that stops between the credit and the invoice", () => {
  it("leaves the invoice closed to other payments until any process records the credit, once", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await b.send();
    await follow(b.own.id, { onCredit: async () => { throw new Error("stopped"); } });
    expect((await b.status()).outlook).toContain("not been updated yet");
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAYMENT_PENDING", []]);
    expect(code((await direct(i)).prepared)).toBe("INVOICE_PAYING");
    // The receiver's deadline passing does not open it: the money has already reached the business.
    advance(86_500);
    try {
      expect((await checkout(i)).status).toBe("PAYMENT_PENDING");
    } finally {
      advance(-86_500);
    }
    unreadable = true;
    expect(await invoices.sweep()).toContainEqual({ id: i.id, error: "READ_UNAVAILABLE" });
    unreadable = false;
    await invoices.sweep();
    await follow(b.own.id);
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
  });

  it("catches up with no relayer at all", async () => {
    const i = await invoiced();
    const b = await bridging(i);
    await b.send();
    await createArrivalFollower({ store: newStore(), chain: world, source, attestations: source.attestations }).advance(b.own.id);
    expect((await view(i)).status).toBe("PAYMENT_PENDING");
    await invoices.sweep("GUEST");
    expect([(await view(i)).status, await paymentsOf(i)]).toEqual(["PAID", [[null, true]]]);
  });
});

describe("the code every receiver shares", () => {
  it("is on the list storage upkeep renews", () => {
    expect(DEFAULT_TESTNET_SHARED_CODE.map((c) => c.wasmHash)).toContain(ARRIVAL_RECEIVER.codeHash);
  });

  it("offers, quotes and creates nothing once it has under 30 days left", async () => {
    const i = await invoiced();
    const q = await quoteGuest(i);
    world.codeLedgersLeft = 30 * 17_280;
    try {
      expect((await checkout(i)).arrivals).toBeNull();
      expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: false, reason: "RECEIVER_CODE_EXPIRING" });
      const burn = await post(null, "/v1/checkout/arrival/burn", { ...q.mine, id: q.quote.id });
      expect(code(burn)).toBe("CAPABILITY_UNAVAILABLE");
      expect((await world.receiverInfo(q.quote.summary.recipientAddress)).exists).toBe(false);
    } finally {
      world.codeLedgersLeft = 120 * 17_280;
    }
    // The refusal left nothing held.
    expect((await quoteGuest(i)).quote).toMatchObject({ canBurn: true });
  });
});
