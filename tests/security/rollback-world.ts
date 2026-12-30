/**
 * FIXTURE, never live evidence: the API composed from environment switches over one throwaway database, with fixture
 * chains for payments, wallet payments, swaps, invoices and arrivals. Used by the rollback drill and the log check.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createArrivalFollower, createArrivalStore } from "../../packages/funding/src/arrivals/index.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT, type Credential } from "../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../packages/identity/test/account-ledger.ts";
import { Keypair, Networks, scValToNative, xdr } from "../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../packages/identity/test/software-authenticator.ts";
import type { GuestPort, LedgerPort, LedgerTransaction, VerifiedTransfer } from "../../packages/invoices/src/index.ts";
import { temporaryDatabase } from "../../packages/ledger/test/db.ts";
import { creditBudget } from "../../packages/payments/src/index.ts";
import { contractAt, prices } from "../../packages/payments/test/fixtures.ts";
import { USDC, XLM } from "../../packages/registry/src/index.ts";
import { contractIdFor } from "../../packages/sponsor/src/index.ts";
import { arrivalGate } from "../../plugins/cctp/src/index.ts";
import { Source, World } from "../../workers/arrivals/test/world.ts";
import { walletPort } from "../../apps/api/src/adapters/wallets.ts";
import { laterInvoices } from "../../apps/api/src/arrivals/compose.ts";
import { createArrivalsPort, type ArrivalReceiverDeployer } from "../../apps/api/src/arrivals/service.ts";
import type { Composed } from "../../apps/api/src/compose.ts";
import { composeInvoices } from "../../apps/api/src/invoices/index.ts";
import { composePayments } from "../../apps/api/src/payments/compose.ts";
import { paymentsFromEnv } from "../../apps/api/src/payments/config.ts";
import { composeSwaps } from "../../apps/api/src/swaps/compose.ts";
import { swapsFromEnv } from "../../apps/api/src/swaps/config.ts";
import { ClassicNode } from "../../apps/api/test/classic-node.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, GROUP_PINS, ROUTER, ROUTER_WASM } from "../../apps/api/test/payments-ledger.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "../../apps/api/test/support.ts";
import { fixturePool, SWAP, SWAP_WASM, SwapLedger, swapPrices } from "../../apps/api/test/swaps-ledger.ts";

export const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };
export const PASSPHRASE = Networks.TESTNET;
const many = { capacity: 1e6, refillPerSecond: 1e6 };

/** Every switch this server reads, on and off. Keys and endpoints stay: a rollback does not remove them. */
export const SWITCHES = [
  "PAYMENTS_ENABLED", "PAYMENTS_RELAYED", "PAYMENTS_ACTIVATION", "PAYMENTS_DEPOSITS", "PAYMENT_REQUESTS",
  "INVOICES", "CHECKOUT_GUEST", "SWAPS_ENABLED", "WALLETS_EXTERNAL",
] as const;
/** This switch names what it opens rather than holding "1". */
export const ARRIVAL_ROUTE = "bridge.arc-testnet-stellar-testnet";
const relayerSecret = Keypair.random().secret();
export const environment = (value: "0" | "1"): NodeJS.ProcessEnv => ({ RELAYER_SECRET_KEY: relayerSecret, ...Object.fromEntries(SWITCHES.map((s) => [s, value])), ARRIVAL_ROUTES: value === "1" ? ARRIVAL_ROUTE : "" });

export let db: Awaited<ReturnType<typeof temporaryDatabase>>;
export const ledger = new SwapLedger();
export const node = new ClassicNode();
/** While set, a node call fails and its error repeats everything it was handed, as a careless library might. */
export const faults = { echo: null as string | null };

/** Both fixtures behind one client: the classic one answers for what it was sent, the contract one for the rest. */
export function both(): ReturnType<ClassicNode["over"]> {
  const contracts = ledger.client();
  const classic = node.over(contracts);
  return {
    ...classic,
    rpc: async () => {
      const [inner, outer] = [await contracts.rpc(), await classic.rpc()];
      type Lookup = typeof outer.getTransaction;
      const getTransaction: Lookup = async (hash) => {
        const found = await outer.getTransaction(hash);
        return String(found.status) === "NOT_FOUND" ? (inner.getTransaction as Lookup).call(inner, hash) : found;
      };
      const merged = Object.assign(Object.create(outer) as typeof outer, { getTransaction });
      return new Proxy(merged, {
        get(target, name) {
          const real = Reflect.get(target, name) as unknown;
          if (typeof real !== "function") return real;
          return (...args: unknown[]) => {
            if (faults.echo === null) return (real as (...a: unknown[]) => unknown).apply(target, args);
            const given = args.map((a) => (a as { toXdr?: () => string } | null)?.toXdr?.() ?? JSON.stringify(a, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x))).join(" ");
            return Promise.reject(new Error(`${faults.echo} ${String(name)} failed for ${given}`));
          };
        },
      });
    },
  };
}
export const client = both();
export const networkId = client.network.networkId;
export const world = new World();
export const source = new Source();

// What the Stellar ledger shows of payments made outside the engine, and what was asked to be sent for a guest.
export const seen = new Map<string, LedgerTransaction>();
export const guestSends: string[] = [];
export const txHash = () => createHash("sha256").update(randomUUID()).digest("hex");
export const signedOf = (hash: string) => Buffer.from(`signed:${hash}`).toString("base64");
export const transferred = (over: Partial<VerifiedTransfer> & Pick<VerifiedTransfer, "txHash" | "from" | "to" | "atoms">): VerifiedTransfer =>
  ({ networkId, opIndex: 0, ledger: 900, closedAt: new Date().toISOString(), assetId: XLM.id, memoHash: null, ...over });
export const reading: LedgerPort = {
  async lookup(hash) {
    const paid = world.log.find((e) => e.txHash === hash && e.kind === "finalized");
    if (!paid) return seen.get(hash) ?? { state: "NOT_FOUND", closed: false };
    const value = scValToNative(xdr.ScVal.fromXdr((paid.body as { value: string }).value, "base64")) as { amount: bigint; recipient: string };
    return { state: "CONFIRMED", transfers: [transferred({ txHash: hash, from: paid.contract, to: value.recipient, atoms: String(value.amount), assetId: USDC.id })] };
  },
};
export const guests: GuestPort = {
  build: async () => { const hash = txHash(); return { xdr: `unsigned:${hash}`, txHash: hash }; },
  isPrepared: (_n, signed, hash) => signed === signedOf(hash),
  send: async (signed) => { guestSends.push(signed); },
};

export interface Member extends Actor { device: SoftwareAuthenticator; credential: Credential; account: string }
export let alice: Member;
export let bob: Member;
export let owner: Member;
export const accounts = new Map<string, string>();
export const receivers: ArrivalReceiverDeployer = {
  deployer: Keypair.random().publicKey(),
  async deploy({ salt, constructorArgs }) {
    const [asset, recipient, claimId, min, max, recovery, expiresAt] = constructorArgs.map((v) => scValToNative(v) as unknown);
    world.deployReceiver(contractIdFor(PASSPHRASE, receivers.deployer, salt), {
      asset: String(asset), recipient: String(recipient), claimId: Buffer.from(claimId as Uint8Array).toString("hex"),
      minAmount: min as bigint, maxAmount: max as bigint, recovery: String(recovery), expiresAt: Number(expiresAt),
    });
  },
};

/** The server as the environment says. */
export async function server(env: NodeJS.ProcessEnv, logger?: Parameters<typeof testServer>[1]) {
  const fromEnv = paymentsFromEnv({ ...env }, [])!;
  const paymentOptions = {
    ...fromEnv,
    deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
    prices: { observe: async () => prices(ledger.now) },
  };
  const payments = composePayments({ pool: db.pool, client, relyingParty, pins: GROUP_PINS, poll: { attempts: 2, intervalMs: 1 }, options: paymentOptions });
  const swaps = composeSwaps({
    pool: db.pool, client, relyingParty, payments, paymentOptions, poll: { attempts: 2, intervalMs: 1 },
    options: {
      enabled: swapsFromEnv(env).enabled, deployment: { contract: SWAP, wasmHash: SWAP_WASM },
      rpc: fixturePool(ledger, () => ({})), prices: { observe: async () => swapPrices(ledger.now, { skewBps: 0n, age: 0, moveBps: 0n }) },
    },
  });
  const later = laterInvoices();
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const composed: Composed = {
    ports: {
      identity, payments: payments.payments.port, requests: payments.requests.port, walletSends: payments.walletSends.port, swaps: swaps.port,
      wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: env.WALLETS_EXTERNAL === "1" }),
      arrivals: createArrivalsPort({
        store: createArrivalStore({ pool: db.pool, networkId, invoiceStatus: (a) => later.port.status(a.claimRef!, world.time) }),
        chain: world, passphrase: PASSPHRASE, receivers, invoices: later.port, gate: arrivalGate(env.ARRIVAL_ROUTES, PASSPHRASE),
        ownAccount: async (userId) => accounts.get(userId) ?? null,
      }),
    },
    payments, attachArrivalInvoices: later.attach,
  };
  const invoicing = composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed, env, chain: { ledger: reading, guests } });
  const app = await testServer(db.pool, {
    ports: composed.ports, ...logger, rateLimits: { ip: many, anonymous: many, session: many, account: many, sessionReads: many, accountReads: many, guestPay: many },
  });
  return {
    app, payments, swaps, invoices: invoicing.invoices,
    /** The arrival worker's pass. It reads no switch. */
    follow: (id: string) => createArrivalFollower({
      store: createArrivalStore({ pool: db.pool, networkId, invoiceStatus: (a) => invoicing.invoices.bridge.status(a.claimRef!) }),
      chain: world, source, attestations: source.attestations,
      onCredit: async (_a, credit) => { await invoicing.invoices.bridge.recordArrivals(credit.claimId); },
      onUncredited: (a, hash) => invoicing.invoices.bridge.recordUncredited(a.claimRef!, hash),
    }).advance(id),
  };
}
export let running: Awaited<ReturnType<typeof server>>;
export let app: Awaited<ReturnType<typeof testServer>>;
/** Closes the server that is up, if one is, and composes another over the same database: a restart. */
export async function restart(env: NodeJS.ProcessEnv, logger?: Parameters<typeof testServer>[1]) {
  await app?.close();
  running = await server(env, logger);
  app = running.app;
}

export async function register(name: string, account: string): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  accounts.set(id, account);
  return { id, token: (await createSession(db.pool, id)).token, device, account, credential: (await listCredentials(db.pool, id))[0]! };
}

// ---- helpers ----

export type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export async function send(method: "GET" | "POST", actor: Actor | null, url: string, body?: unknown) {
  const r = await call(app, actor, method, url, method === "GET" ? undefined : body ?? {});
  return { status: r.statusCode, body: r.json() as Body };
}
export const post = (actor: Actor | null, url: string, body?: unknown) => send("POST", actor, url, body);
export async function ok(method: "GET" | "POST", actor: Actor | null, url: string, body?: unknown) {
  const r = await send(method, actor, url, body);
  expect(r.status, `${method} ${url} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}
export const code = (r: { body: Body }) => r.body.error?.code as string | undefined;

export function challengeOf(unsignedEntry: string, contextRuleIds: number[]): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(unsignedEntry, "base64");
  const credentials = entry.credentials.value as xdr.SorobanAddressCredentials;
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
    networkId: sha(Buffer.from(PASSPHRASE)), nonce: credentials.nonce, signatureExpirationLedger: credentials.signatureExpirationLedger, invocation: entry.rootInvocation,
  }));
  const part = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  return sha(xdr.ScVal.scvMap([
    part("account", xdr.ScVal.scvAddress(credentials.address)),
    part("context_rule_ids", xdr.ScVal.scvVec(contextRuleIds.map((id) => xdr.ScVal.scvU32(id)))),
    part("signature_payload", xdr.ScVal.scvBytes(sha(preimage.toXdr()))),
  ]).toXdr()).toString("base64url");
}
export async function approve(who: Member, path: string, id: string) {
  const asked = await ok("POST", who, `${path}/${id}/signing-payload`);
  const signatures = asked.signers.map((s: { address: string; unsignedEntry: string; contextRuleIds: number[]; credentialId: string }) =>
    ({ address: s.address, passkey: who.device.get(s.credentialId, challengeOf(s.unsignedEntry, s.contextRuleIds)) }));
  expect((await ok("POST", who, `${path}/${id}/authorizations`, { signatures })).state).toBe("SIGNED");
}
export let amount = 3_000_000;
export const nextAmount = () => String(amount++);
export const paymentBody = (over: Record<string, unknown> = {}) => ({
  kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "XLM", amountAtoms: nextAmount(),
  feeMode: "XLM", maxFeeAtoms: "10000000", ...over,
});
export async function quotedPayment() {
  const id = (await ok("POST", alice, "/v1/payment-intents", paymentBody())).id as string;
  await ok("POST", alice, `/v1/payment-intents/${id}/quote`);
  return id;
}
export const swapBody = () => ({ sell: "XLM", amountAtoms: nextAmount(), slippageBps: 50, feeAsset: "XLM", maxFeeAtoms: "10000000" });
export const paymentRequest = async () => (await ok("POST", bob, `/v1/people/contacts/${alice.id}/payment-requests`, { assetId: USDC.id, amountAtoms: nextAmount(), note: "lunch" })).id as string;

export async function invoice(shop: string, asset: string, atoms: string) {
  const id = (await ok("POST", owner, `/v1/businesses/${shop}/invoices`, { title: "Order", assetId: asset, amountAtoms: atoms })).id as string;
  const { digest } = await ok("POST", owner, `/v1/invoices/${id}/signing-payload`);
  const a = owner.device.get(owner.credential.credentialId, Buffer.from(digest, "hex").toString("base64url"));
  await ok("POST", owner, `/v1/invoices/${id}/issue`, { digest, assertion: { credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature } });
  const link = await ok("POST", owner, `/v1/invoices/${id}/links`);
  return { id, token: link.token as string, linkId: link.linkId as string };
}
export type Invoiced = Awaited<ReturnType<typeof invoice>>;
export const invoiceView = async (i: Invoiced) => ok("GET", owner, `/v1/invoices/${i.id}`);
export async function guest(i: Invoiced) {
  const mine = { checkoutToken: i.token, attemptKey: randomBytes(32).toString("base64url") };
  const from = Keypair.random().publicKey();
  const prepared = await ok("POST", null, "/v1/checkout/guest", { ...mine, from });
  return {
    mine, from, hash: prepared.txHash as string,
    async lands() {
      const to = (await invoiceView(i)).descriptor.recipient.address as string;
      seen.set(prepared.txHash, { state: "CONFIRMED", transfers: [transferred({ txHash: prepared.txHash, from, to, atoms: (await invoiceView(i)).amountAtoms })] });
    },
  };
}


/** A database, the server with every switch on, and three members: a payer, her contact and a business owner. */
export async function setupWorld(logger?: Parameters<typeof testServer>[1]) {
  process.env.SIGNED_BYTES_KEYS ??= `test:${"11".repeat(32)}`;
  db = await temporaryDatabase();
  ledger.now = Math.floor(Date.now() / 1000);
  ledger.oldestCloseTime = ledger.now - 1_000_000;
  await restart(environment("1"), logger);
  alice = await register("Alice", ACCOUNT);
  bob = await register("Bob", contractAt("bob"));
  owner = await register("Owner", contractAt("owner"));
  await db.pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice.id, bob.id]);
  ledger.spec = { rules: [ruleFor(0, alice.credential)] };
  ledger.funded(ACCOUNT);
  await creditBudget(db.pool, networkId, 2_000_000_000n, "fixture-seed");
}
export async function closeWorld() {
  await app?.close();
  await db?.drop();
}
