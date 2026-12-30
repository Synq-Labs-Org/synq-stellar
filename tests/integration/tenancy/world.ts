/**
 * One group taken from chat to a working vault through the real server, services and database, then the people who must
 * not reach it. LOCAL_UNIT: the chain and market are fixtures and the passkeys are the software authenticator.
 */
import { randomUUID } from "node:crypto";
import diagnostics from "node:diagnostics_channel";
import { composePorts } from "../../../apps/api/src/compose.ts";
import type { MarketReader } from "../../../apps/api/src/market.ts";
import { composeInvoices } from "../../../apps/api/src/invoices/index.ts";
import { composeSplits } from "../../../apps/api/src/splits/index.ts";
import { call, createSession, createUser, sha256, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { recordStepUp, stepTarget, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { businessReceivingStepTarget } from "../../../packages/schemas/src/index.ts";
import { effectHash, termsHash, type IntentTerms } from "../../../packages/payments/src/index.ts";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, TOKEN0, TOKEN1 } from "../../../plugins/aquarius/src/pins.ts";
import { contractAt, prices } from "../../../packages/payments/test/fixtures.ts";
import { requireAsset, USDC, XLM } from "../../../packages/registry/src/index.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { createArrivalStore, normalizeArrivalRequest } from "../../../packages/funding/src/arrivals/index.ts";
import { ARC, STELLAR } from "../../../plugins/cctp/src/index.ts";
import { createProcessor, openLeases } from "../../../workers/execution/src/index.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { addPasskey, httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../identity-api/support.ts";
import { GroupChain } from "../wiring/group-chain.ts";
import { fixtureView, heartbeat, venue as fixtureVenue } from "../recurring/fixtures.ts";
import { recurringTermsHash, type RecurringTerms } from "../../../packages/schemas/src/index.ts";
import { closeServer, createDatabase } from "./database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";

/** Appears in group A's name and chat. Nobody outside the group may ever see it. */
export const CANARY = "canary-7f3a91";
/** Appears in group B's chat only. */
export const OTHER_CANARY = "other-4c2e88";
export const POOL = fixtureContract("blend-pool");

const poll = { attempts: 2, intervalMs: 1 };
const POOL_WASM = "ab".repeat(32);

function fixtureMarket(chain: GroupChain): MarketReader {
  return {
    evidence: "LOCAL_UNIT",
    developerDeployed: [],
    pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: POOL_WASM, asset: STELLAR.usdc }],
    read: async () => {
      const at = BigInt(Math.floor(Date.now() / 1000));
      const seen = { ledger: chain.ledger, observedAt: at, digest: "cd".repeat(32), quality: "OK" as const };
      const price = (source: string, contract: string) => ({
        id: "price:USDC/USD", kind: "PRICE" as const, source, contract, wasmHash: POOL_WASM, unit: "USD", decimals: 7, value: 10_000_000n, feedTime: at, ...seen,
      });
      const pool = { source: "blend", contract: POOL, wasmHash: POOL_WASM, feedTime: null, ...seen };
      return {
        required: ["price:USDC/USD", "contract:blend-pool", "status:blend-pool", "rate:blend:usdc"],
        observations: [
          { id: "contract:blend-pool", kind: "CONTRACT", unit: "none", decimals: 0, value: null, ...pool },
          { id: "status:blend-pool", kind: "STATUS", unit: "open", decimals: 0, value: 1n, ...pool },
          { id: "rate:blend:usdc", kind: "RATE", unit: "apr", decimals: 18, value: 80_000_000_000_000_000n, ...pool },
          price("FIXTURE-a", fixtureContract("feed-a")), price("FIXTURE-b", fixtureContract("feed-b")),
        ],
        guards: ({ maxAge, maxDevBps }) => [{
          id: "price:USDC/USD", unit: "USD", maxAge, maxDevBps, maxFutureSkew: 60n, minSources: 2, peg: { atoms: 1n, decimals: 0, maxDevBps },
          sources: [{ source: "FIXTURE-a", contract: fixtureContract("feed-a"), decimals: 7 }, { source: "FIXTURE-b", contract: fixtureContract("feed-b"), decimals: 7 }],
        }],
        rates: [{ pool: POOL, quote: { id: "blend-usdc", type: "APR", rateWad: 80_000_000_000_000_000n, basisSecs: 31_536_000n, compounding: { mode: "SIMPLE" }, fees: { entryBps: 0, exitBps: 0, performanceBps: 0 } } }],
      };
    },
  };
}

export interface Person extends Actor, Member {}
export type World = Awaited<ReturnType<typeof createWorld>>;

export async function createWorld(stream: { heartbeatMs?: number; pollMs?: number } = {}) {
  const db = await createDatabase();
  const { pool } = db;
  const chain = new GroupChain();
  const agent = Keypair.random();
  const workerSource = Keypair.random();
  const offline = async (): Promise<never> => { throw new Error("FIXTURE has no source chain"); };
  /** A test can turn the bridge provider off, as a failed route probe would. */
  const provider = { cctpEnabled: true };
  const pinned = {
    router: contractAt("tenancy router"), routerWasmHash: "a1".repeat(32), accountFactory: contractAt("tenancy factory"),
    factoryWasmHash: "a2".repeat(32), feeRecipient: Keypair.random().publicKey(),
  };
  chain.payments({
    router: pinned.router, factory: pinned.accountFactory, feeRecipient: pinned.feeRecipient,
    routerWasm: pinned.routerWasmHash, factoryWasm: pinned.factoryWasmHash,
    caps: [[requireAsset(XLM.id).contract, 50_000_000n], [requireAsset(USDC.id).contract, 10_000_000n]],
    accountCode: TESTNET_SMART_ACCOUNT.accountWasmHash, verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier,
  });
  const swapContract = { contract: contractAt("tenancy swap"), wasmHash: "a3".repeat(32) };
  chain.swaps({
    contract: swapContract.contract, wasm: swapContract.wasmHash, pool: AQUARIUS_POOL, poolCode: CONCENTRATED_RELEASE_HASH, tokens: [TOKEN0, TOKEN1],
    feeRecipient: pinned.feeRecipient, caps: [[TOKEN0, 10_000_000n], [TOKEN1, 50_000_000n]],
  });
  const composed = composePorts({
    pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, externalWallets: true, poll, routeCacheMs: 0, closing: true,
    // On, with no code to create: a group that has the earlier vault is refused for that before anything else.
    assetGroups: { enabled: true, pins: null },
    payments: {
      deployment: pinned, relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
      prices: { observe: async () => prices(Math.floor(Date.now() / 1000)) },
    },
    swaps: { enabled: true, deployment: swapContract, prices: { observe: async () => { throw new Error("FIXTURE has no market"); } } },
    groups: { agent: agent.publicKey(), market: fixtureMarket(chain), recurring: { venues: [fixtureVenue], chain: { read: async () => fixtureView(chain.client().network.networkId) } }, cctp: { source: { receipt: async () => null } as never, attestations: { get: offline } as never, route: async () => ({ enabled: provider.cctpEnabled, failures: provider.cctpEnabled ? [] : ["FIXTURE-route-probe"] }) as never } },
  });

  composeInvoices({ pool, client: chain.client(), publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
  composeSplits({ pool, client: chain.client(), composed, env: { PAYMENT_REQUESTS: "1", CHECKOUT_GUEST: "1", PRIVATE_PREVIEW: "1" } });

  const registered: string[] = [];
  const onApp = (message: unknown): void => {
    type Route = { method: string | string[]; url: string };
    (message as { fastify: { addHook(name: "onRoute", hook: (r: Route) => void): void } }).fastify.addHook("onRoute", (r) => {
      for (const method of [r.method].flat()) registered.push(`${method} ${r.url}`);
    });
  };
  diagnostics.subscribe("fastify.initialization", onApp);
  const app = await testServer(pool, { ports: composed.ports, ...(composed.deployment ? { deployment: composed.deployment } : {}), stream });
  diagnostics.unsubscribe("fastify.initialization", onApp);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const http = httpClient(base);

  const ok = async (actor: Actor, method: "GET" | "POST" | "DELETE", url: string, body: unknown = method === "POST" ? {} : undefined, key?: string) => {
    const response = await call(app, actor, method, url, body, key ? { "idempotency-key": key } : {});
    if (response.statusCode !== 200) throw new Error(`${method} ${url}: ${response.statusCode} ${response.body}`);
    return response.json();
  };
  /** Signed up with a passkey and given a smart account. */
  const signedUp = async (name: string): Promise<Person> => {
    const member = await signUp(http, name);
    const person = { ...member, id: member.userId, token: member.cookie.split("=")[1]! };
    await ok(person, "POST", "/v1/account/deployment");
    return person;
  };
  const alice = await signedUp(`Alice ${CANARY}`);
  const bob = await signedUp("Bob");
  const mallory = await signedUp("Mallory");
  const carol = await signedUp("Carol");
  const dave = await signedUp("Dave");
  /** A user with a session and nothing else. */
  const person = async (name: string): Promise<Actor> => {
    const id = await createUser(pool, name);
    return { id, token: (await createSession(pool, id)).token };
  };
  const join = async (groupId: string, actor: Actor) => {
    await joinGroupAsContact((by: Actor, url, body) => ok(by, "POST", url, body), alice, { actor, userId: actor.id }, groupId);
  };
  /** `from` asks and `to` accepts. */
  const contact = async (from: Actor, to: Actor): Promise<string> => {
    const { person: asked } = await ok(from, "POST", "/v1/people/requests", { personId: to.id });
    return (await ok(to, "POST", `/v1/people/requests/${asked.requestId}/accept`)).chatId as string;
  };
  const sign = (by: Person, prepared: { operationId: string; signingPayload: string }) =>
    ok(by, "POST", `/v1/operations/${prepared.operationId}/signature`, by.device.get(by.passkey, prepared.signingPayload));

  const groupA = await ok(alice, "POST", "/v1/groups", { name: `A ${CANARY}` });
  const groupId: string = groupA.id;
  await join(groupId, bob);
  const groupB: string = (await ok(carol, "POST", "/v1/groups", { name: "B" })).id;
  await ok(carol, "POST", `/v1/groups/${groupB}/messages`, { text: `objective: growth ${OTHER_CANARY}` });

  let deployment = await ok(alice, "POST", `/v1/groups/${groupId}/deployment`);
  for (let i = 0; i < 4 && deployment.status !== "READY"; i++) deployment = await ok(alice, "POST", `/v1/groups/${groupId}/deployment`);

  const statement = [
    "objective: income", "horizon: 90 days", "liquidity minimum: 10%", `assets: ${STELLAR.usdc}`, "protocols: blend", "max pool exposure: 50%",
    "max action: 100 USDC", "max turnover: 500 USDC", "turnover period: 1 day", "max cost: 1000 USDC", "borrowing: no",
    "oracle max age: 5 minutes", "oracle max deviation: 1%", "max exit: 7 days",
  ].join("\n");
  const messages: string[] = [];
  for (const member of [alice, bob]) {
    messages.push((await ok(member, "POST", `/v1/groups/${groupId}/messages`, { text: statement })).id);
    const { preference } = await ok(member, "POST", `/v1/groups/${groupId}/preferences`);
    await ok(member, "POST", `/v1/groups/${groupId}/preferences/confirm`, { revision: preference.revision });
  }
  const message = await ok(alice, "POST", `/v1/groups/${groupId}/messages`, { text: `please keep an eye on ${CANARY}` });
  const terms = { approvalWindowSeconds: 3600, durationSeconds: 30 * 86400 };
  const active = (await ok(alice, "POST", `/v1/groups/${groupId}/mandates`, terms)).mandate;
  await sign(alice, await ok(alice, "POST", `/v1/mandates/${active.id}/proposal`));
  for (const member of [alice, bob]) await sign(member, await ok(member, "POST", `/v1/mandates/${active.id}/approval`));
  await ok(bob, "POST", `/v1/mandates/${active.id}/activation`);

  // A second, unproposed version. Compiled before Dave joins: every member at this point has confirmed preferences.
  const draft = (await ok(alice, "POST", `/v1/groups/${groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 86400 })).mandate;

  await join(groupId, dave);
  const deposits = `/v1/groups/${groupId}/deposit-intents`;
  const native = await ok(alice, "POST", deposits, { route: "NATIVE", amountAtoms: "10000000000" });
  const referenced = await ok(alice, "POST", deposits, { route: "REFERENCED", amountAtoms: "50000000" });
  const daves = await ok(dave, "POST", deposits, { route: "REFERENCED", amountAtoms: "60000000" });
  await sign(alice, await ok(alice, "POST", `/v1/funding/${native.intentId}/operation`));
  // Registered on the vault, so that its burn calls can be asked for.
  const cctp = await ok(alice, "POST", deposits, { route: "CCTP", amountAtoms: "70000000" });
  await sign(alice, await ok(alice, "POST", `/v1/funding/${cctp.intentId}/operation`));
  // Something Dave signed while a member, to be repeated after removal.
  const earlier = await ok(dave, "POST", deposits, { route: "REFERENCED", amountAtoms: "80000000" });
  const prepared = await ok(dave, "POST", `/v1/funding/${earlier.intentId}/operation`);
  const daveSigned = {
    url: `/v1/operations/${prepared.operationId}/signature`, body: dave.device.get(dave.passkey, prepared.signingPayload), key: randomUUID(),
  };
  await ok(dave, "POST", daveSigned.url, daveSigned.body, daveSigned.key);
  /** Prepared and not yet signed: each holds a payload only its owner may sign. */
  const operation = await ok(alice, "POST", `/v1/funding/${referenced.intentId}/operation`);
  // A payment for waking old data, so that its route has one of the member's own to be tried with.
  const wakePayment = (await ok(alice, "POST", `/v1/funding/${referenced.intentId}/operation`) as { operationId: string }).operationId;
  await pool.query("UPDATE operations SET kind = 'WAKE_PAYMENT', subject = $2 WHERE id = $1", [wakePayment, JSON.stringify({ keys: [], amount: "1", token: "" })]);
  const daveKey = randomUUID();
  const daveOperation = await ok(dave, "POST", `/v1/funding/${daves.intentId}/operation`, {}, daveKey);

  const recovery = await addPasskey(http, alice, "RECOVERY");
  const accountOperation = await ok(alice, "POST", "/v1/account/recovery", { signerCredentialId: alice.passkey, addCredentialId: recovery });

  const worker = { pool, client: chain.client(), agent, source: workerSource, maxFeeStroops: 10_000_000n, poll, pins: GROUP_WASM_PINS };
  await openLeases(worker);
  const daveRunKey = randomUUID();
  const run = await ok(dave, "POST", `/v1/groups/${groupId}/agent/runs`, {}, daveRunKey);

  // Dave is removed. No route does this yet, so the row is changed directly. So is what made him Alice's contact, which
  // would otherwise let him see her name as any former contact does.
  await pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, dave.id]);
  for (const table of ["contacts", "direct_chats"]) await pool.query(`DELETE FROM ${table} WHERE $1 IN (a, b)`, [dave.id]);

  // What Alice has waiting: a chat with Bob, an invitation and requests each way, and a live invite link.
  const chatId = (await pool.query<{ id: string }>("SELECT id FROM direct_chats WHERE $1 IN (a, b) AND $2 IN (a, b)", [alice.id, bob.id])).rows[0]!.id;
  const chatMessage = await ok(alice, "POST", `/v1/chats/${chatId}/messages`, { text: `between us ${CANARY}` });
  const [frank, grace, heidi, ivan, judy, kim, lena, erin] = await Promise.all(
    ["Frank", "Grace", "Heidi", "Ivan", "Judy", "Kim", "Lena", "Erin"].map(person)) as [Actor, Actor, Actor, Actor, Actor, Actor, Actor, Actor];
  for (const other of [frank, grace, heidi]) await contact(alice, other);
  const invitationId = (await ok(alice, "POST", `/v1/groups/${groupId}/invitations`, { personId: frank.id })).invitationId as string;
  const ask = async (from: Actor, to: Actor) => (await ok(from, "POST", "/v1/people/requests", { personId: to.id })).person.requestId as string;
  const requests = { accept: await ask(ivan, alice), decline: await ask(judy, alice), block: await ask(kim, alice), cancel: await ask(alice, lena) };
  await contact(erin, alice);
  const invitedBy = async (): Promise<string> => {
    const group = (await ok(erin, "POST", "/v1/groups", { name: "erin's" })).id as string;
    return (await ok(erin, "POST", `/v1/groups/${group}/invitations`, { personId: alice.id })).invitationId as string;
  };
  const invitations = { accept: await invitedBy(), decline: await invitedBy() };
  const link = (await ok(alice, "POST", "/v1/me/invite-link")).token as string;

  const executions = (await pool.query<{ id: string }>("SELECT id FROM executions WHERE group_id = $1", [groupId])).rows.map((r) => r.id);
  const executionId: string = run.executionId ?? executions[0]!;
  const account = (await ok(alice, "GET", "/v1/account")).smartAccount as string;
  /** One of Alice's own operations that was signed and sent, so that asking what became of it has an answer. */
  const sentOperation = (await pool.query<{ id: string }>(
    "SELECT split_part(action_key, ':', 3) AS id FROM executions WHERE group_id = $1 AND action_key LIKE 'sponsor:' || $2::text || ':%' LIMIT 1", [groupId, alice.id])).rows[0]!.id;

  // A withdrawal request of Alice's, as the redemption worker would have written it, so that its routes have a target.
  await pool.query(
    `INSERT INTO redemption_requests (vault, request_id, group_id, member, shares, min_out, deadline, earmarked, state, reason, unwind_pool)
     VALUES ($1, 1, $2, $3, 1, 0, $4, 0, 'OPEN', 'MEMBER_SIGNATURE_NEEDED', $5)`,
    [deployment.vault, groupId, account, String(Math.floor(Date.now() / 1000) + 86_400), POOL]);

  // A proposed recurring buy, written directly (FIXTURE terms), so that its routes have a target.
  await heartbeat(pool, agent.publicKey());
  await pool.query("UPDATE recurring_workers SET seen_at = now() + interval '1 hour'");
  const view = fixtureView(chain.client().network.networkId);
  const recurringTerms: RecurringTerms = {
    version: 1, id: randomUUID(), groupId, networkId: chain.client().network.networkId, vault: view.vault, mandateHash: view.mandate!.hash,
    epoch: view.mandate!.epoch, venue: fixtureVenue.address, venueWasmHash: fixtureVenue.wasmHash, token: fixtureVenue.route.receipt,
    tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled", amountPerPurchaseAtoms: "10000000", periodSecs: 3600, purchases: 2,
    budgetAtoms: "20000000", maxSlippageBps: 80, endsAt: Math.floor(Date.now() / 1000) + 86_400, members: [alice.id, bob.id].sort(),
  };
  const goal = sha256(randomUUID());
  await pool.query(
    `INSERT INTO goals (id, group_id, contract, creator_id, title, terms, member_ids, state, operation_id)
     VALUES ($1, $2, $3, $4, 'Boat', $5, '{}', 'OPEN', $6)`,
    [goal, groupId, XLM.contract, alice.id, JSON.stringify({ creator: XLM.contract, members: [XLM.contract], token: XLM.contract, payee: XLM.contract, target: "1000000", deadline: "2000000000", noteHash: "0".repeat(64), salt: "0".repeat(64) }), randomUUID()]);
  await pool.query("INSERT INTO recurring_buys (id, group_id, proposed_by, terms, terms_hash) VALUES ($1,$2,$3,$4,$5)",
    [recurringTerms.id, groupId, alice.id, JSON.stringify(recurringTerms), await recurringTermsHash(recurringTerms)]);

  // A funding wallet of Alice's, written directly (FIXTURE proof), so that its removal has a target and nobody else may see it.
  const linkedWallet = randomUUID();
  const walletAddress = Keypair.random().publicKey();
  await pool.query(
    `INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, capabilities, checked_at)
     VALUES ($1, $2, $3, '1', $4, 'CLASSIC_G', 'SEP53_MESSAGE', $5, 'VERIFIED', ARRAY['FUNDING_SOURCE'], now())`,
    [linkedWallet, alice.id, chain.client().network.networkId, walletAddress, sha256(linkedWallet)]);

  // A second one that no test removes, to read through.
  const heldWallet = randomUUID();
  await pool.query(
    `INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, capabilities, checked_at)
     VALUES ($1, $2, $3, '1', $4, 'CLASSIC_G', 'SEP53_MESSAGE', $5, 'VERIFIED', ARRAY['FUNDING_SOURCE'], now())`,
    [heldWallet, alice.id, chain.client().network.networkId, Keypair.random().publicKey(), sha256(heldWallet)]);

  // Money between Alice and Bob, through the real routes: a draft payment of hers, a request each way (which gives her a
  // notice and their chat its cards).
  const payment = (await ok(alice, "POST", "/v1/payment-intents", {
    kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: bob.id }, asset: "USDC", amountAtoms: "10000000",
    feeMode: "USDC", maxFeeAtoms: "10000000",
  })).id as string;
  const money = async (from: Person, to: Person, note: string) =>
    (await ok(from, "POST", `/v1/people/contacts/${to.id}/payment-requests`, { assetId: USDC.id, amountAtoms: "20000000", note })).id as string;
  const paymentRequest = await money(bob, alice, `owed ${CANARY}`);
  const askedRequest = await money(alice, bob, `lent ${CANARY}`);
  const notice = (await pool.query<{ id: string }>("SELECT id FROM payment_notices WHERE user_id = $1 AND request_id = $2", [alice.id, paymentRequest])).rows[0]!.id;
  // A bill of Alice's: Bob's part, which is a request, and one for somebody outside Sync, which may carry a pay link.
  const split = await ok(alice, "POST", "/v1/bills", {
    private: false, context: { kind: "direct", personId: bob.id }, assetId: USDC.id, totalAtoms: "60000000", ownAtoms: "20000000", title: `dinner ${CANARY}`,
    parts: [{ personId: bob.id, amountAtoms: "20000000" }, { label: `Sam ${CANARY}`.slice(0, 40), amountAtoms: "20000000" }],
  });
  const [billPart, outsidePart] = (split.parts as { id: string }[]).map((p) => p.id) as [string, string];
  const bill = split.id as string;
  // One of Bob's asking Alice, and a private one each way. The server holds sealed words it cannot read.
  const partOf = async (by: Person, body: unknown) => ((await ok(by, "POST", "/v1/bills", body)).parts as { id: string }[])[0]!.id;
  const askedPart = await partOf(bob, {
    private: false, context: { kind: "direct", personId: alice.id }, assetId: USDC.id, totalAtoms: "20000000", ownAtoms: "0", title: `taxi ${CANARY}`,
    parts: [{ personId: alice.id, amountAtoms: "20000000" }],
  });
  const sealedBill = (by: Person, to: Person) => partOf(by, {
    private: true, context: { kind: "direct", personId: to.id }, parts: [{ id: randomUUID(), personId: to.id, sealed: "A".repeat(80) }],
  });
  const owedPrivately = await sealedBill(bob, alice);
  const askedPrivately = await sealedBill(alice, bob);
  // A confirmed payment of Alice's to Bob, written directly (FIXTURE proof): no ledger here runs a payment.
  const receipt = randomUUID();
  const paidHash = sha256(receipt);
  await pool.query(
    `INSERT INTO transfer_receipts (id, network_id, intent_id, tx_hash, ledger, landed_by, payer, recipient, payer_address, recipient_address, asset_id, atoms)
     VALUES ($1, $2, $3, $4, 1, now(), $5, $6, $7, $8, $9, 30000000)`,
    [receipt, chain.client().network.networkId, sha256(`intent ${receipt}`), paidHash, alice.id, bob.id, contractAt("alice"), contractAt("bob"), USDC.id]);

  // Alice's business, one invoice issued under her passkey, a checkout link and money that did not pay it.
  const business = (await ok(alice, "POST", "/v1/businesses", { name: `Shop ${CANARY}` })).id as string;
  const aliceAddr = (await pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [alice.id])).rows[0]!.smart_account;
  await withTransaction(pool, (c) => recordStepUp(c, alice.id, sha256(alice.token),
    { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(business, "CONTRACT_C", aliceAddr)) }, "PASSKEY"));
  await ok(alice, "POST", `/v1/businesses/${business}/receiving`);
  const invoice = (await ok(alice, "POST", `/v1/businesses/${business}/invoices`, { title: `Order ${CANARY}`, assetId: XLM.id, amountAtoms: "5" })).id as string;
  const { digest } = await ok(alice, "POST", `/v1/invoices/${invoice}/signing-payload`);
  const { credentialId, authenticatorData, clientDataJSON, signature } = alice.device.get(alice.passkey, Buffer.from(digest, "hex").toString("base64url"));
  await ok(alice, "POST", `/v1/invoices/${invoice}/issue`, { digest, assertion: { credentialId, authenticatorData, clientDataJSON, signature } });
  const invoiceLink = await ok(alice, "POST", `/v1/invoices/${invoice}/links`);
  const invoicePayment = randomUUID();
  // FIXTURE: written directly, as a transfer read from a ledger would be.
  await pool.query(
    `INSERT INTO invoice_payments (id, invoice_id, network_id, tx_hash, op_index, ledger, paid_at, from_address, to_address, asset_id, atoms, settles, exception)
     VALUES ($1,$2,$3,$4,0,1,now(),$5,$5,$6,1,false,'UNDER')`,
    [invoicePayment, invoice, chain.client().network.networkId, sha256(invoicePayment), Keypair.random().publicKey(), XLM.id]);

  // An arrival of Alice's whose burn has already been given out, so that nobody else may see or add to it.
  const arrivals = createArrivalStore({ pool, networkId: chain.client().network.networkId });
  const owned = normalizeArrivalRequest({
    kind: "PERSONAL", sourceDomain: ARC.domain, claimId: sha256(randomUUID()), amountAtoms: 90_000_000n, maxFeeAtoms: 0n,
    recovery: walletAddress, destination: { type: "ACCOUNT", address: Keypair.random().publicKey() },
  });
  await arrivals.insert(owned, alice.id, randomUUID(), null);
  await arrivals.markBurnIssued(owned.id, Math.floor(Date.now() / 1000));

  // A swap of Alice's that has no quote yet, written directly: there is no pool here to quote it.
  const swap = sha256(randomUUID());
  const self = { kind: "CONTRACT_C" as const, address: account };
  const rate = { num: "114", den: "1000" };
  const now = Math.floor(Date.now() / 1000);
  const { networkId } = chain.client().network;
  const swapTerms = {
    kind: "SWAP", networkId, destinationNetworkId: networkId, payer: self, recipient: { ...self, bindingVersion: 0 }, inputAssetId: XLM.id, outputAssetId: USDC.id,
    amountAtoms: "10000000", feeMode: "XLM", maxFeeAtoms: "10000000",
    swap: {
      pool: AQUARIUS_POOL, codeHash: CONCENTRATED_RELEASE_HASH, quoteDigest: "ab".repeat(32), quotedLedger: 1, quotedOutputAtoms: "1140000", minOutputAtoms: "1134300",
      maxOutputAtoms: "1150000", slippageBps: 50, createdAt: now, expiry: now + 3600, reflectorRate: rate, chainlinkRate: rate, lowerBound: rate, upperBound: rate,
    },
  } satisfies IntentTerms;
  await pool.query(
    `INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state) VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT')`,
    [swap, alice.id, networkId, `swap-${swap}`, JSON.stringify(swapTerms), termsHash(swapTerms), effectHash(swapTerms)]);

  // A payment from Alice's wallet, built and unsigned, written directly: the fixture network holds no such wallet.
  const walletSend = sha256(randomUUID());
  const sendHash = sha256(randomUUID());
  await pool.query(
    `INSERT INTO wallet_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, wallet_id, source, destination, asset, atoms,
       operation, unsigned_xdr, tx_hash, sequence, min_time, max_time, max_fee_stroops, state)
     VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,'XLM',1,'PAYMENT',$9,$10,1,1,4000000000,10000,'BUILT')`,
    [walletSend, alice.id, networkId, `send-${walletSend}`, sha256(walletSend), linkedWallet, walletAddress, Keypair.random().publicKey(),
      `unsigned-${walletSend}`, sendHash]);

  // A transfer out of Alice's own account, prepared and unsigned, written directly.
  const accountSend = randomUUID();
  await pool.query(
    `INSERT INTO account_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, source, destination, asset, atoms, approval, expires_at)
     VALUES ($1,$2,$3,$4,$5,$5,$6,$7,'EURC',1,'{}',now()-interval '1 hour')`,
    [accountSend, alice.id, networkId, `send-${accountSend}`, sha256(accountSend), account, Keypair.random().publicKey()]);
  // A transfer of Alice's to another chain with a call waiting for her passkey, written directly: the route is off here.
  const departure = sha256(randomUUID());
  const departureOperation = { operationId: randomUUID(), signingPayload: Buffer.from(sha256(departure), "hex").toString("base64url") };
  await pool.query(
    `INSERT INTO departures (id, user_id, network_id, idempotency_key, request_hash, account, domain, recipient, amount_atoms, max_fee_atoms, state,
       pending_operation, pending_approval) VALUES ($1,$2,$3,$4,$5,$6,26,$7,10000000,1000000,'APPROVE',$8,$9)`,
    [departure, alice.id, networkId, `departure-${departure}`, sha256(departure), account, `0x${"11".repeat(20)}`, departureOperation.operationId,
      JSON.stringify({ challengeId: departureOperation.operationId, userId: alice.id, credentialId: alice.passkey, authDigest: sha256(departure), expiresAt: new Date(Date.now() + 3_600_000).toISOString() })]);

  // And one whose burn is done, so that nothing more may be asked of her for it.
  const departureSent = sha256(randomUUID());
  await pool.query(
    `INSERT INTO departures (id, user_id, network_id, idempotency_key, request_hash, account, domain, recipient, amount_atoms, max_fee_atoms, state, burn_tx)
     VALUES ($1,$2,$3,$4,$5,$6,26,$7,10000000,1000000,'BURNED',$8)`,
    [departureSent, alice.id, networkId, `departure-${departureSent}`, sha256(departureSent), account, `0x${"11".repeat(20)}`, sha256(`burn-${departureSent}`)]);

  const loginMethod = randomUUID();
  await pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, address) VALUES ($1,$2,'WALLET',$3,$4)", [loginMethod, alice.id, sha256(loginMethod), walletAddress]);
  const session = (await pool.query<{ id: string }>(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,now()+interval '1 hour') RETURNING id",
    [sha256(randomUUID()), alice.id],
  )).rows[0]!.id;

  const secrets: string[] = [loginMethod, session, owned.id, owned.claimId, walletSend, sendHash, accountSend, departure, departureSent, departureOperation.operationId, payment, swap, paymentRequest, askedRequest, bill, billPart, outsidePart, askedPart, owedPrivately, askedPrivately, receipt, notice, paidHash, linkedWallet, heldWallet, walletAddress, recurringTerms.id,
    CANARY, groupId, groupA.chainGroupId, message.id, ...messages, invitationId, link, chatId, chatMessage.id, ...Object.values(requests), ...Object.values(invitations), active.id, draft.id,
    deployment.mandate, deployment.authority, deployment.vault, ...executions, run.runId, native.intentId, referenced.intentId, cctp.intentId,
    operation.operationId, operation.signingPayload, accountOperation.operationId, accountOperation.signingPayload,
    account, alice.id, bob.id, alice.passkey, recovery, business, invoice, invoiceLink.linkId, invoiceLink.token, invoicePayment,
  ];

  return {
    business, invoice, invoiceLink: invoiceLink.linkId as string, invoicePayment,
    loginMethod, session, arrival: owned.id, payment, swap, walletSend, accountSend, departure, departureSent, departureOperation, paymentRequest, askedRequest, bill, billPart, outsidePart, askedPart, owedPrivately, askedPrivately, receipt, notice, linkedWallet, heldWallet, wakePayment, recurringBuy: recurringTerms.id, goal, db, pool, app, base, chain, worker, registered, provider, person, ok, sign, secrets,
    alice, bob, mallory, carol, dave,
    groupId, groupB, message, messages, chatMessage: chatMessage.id as string, invite: { invitationId, token: link }, chatId, requests, invitations, grace: grace.id, heidi: heidi.id, join, run, daveRunKey, executionId,
    activeMandate: active.id as string, draftMandate: draft.id as string,
    native: native.intentId as string, referenced: referenced.intentId as string,
    cctp: cctp.intentId as string, daveSigned, daveIntent: daves.intentId as string, daveKey, daveOperation: daveOperation as { operationId: string; signingPayload: string },
    operation: operation as { operationId: string; signingPayload: string },
    sentOperation,
    accountOperation: accountOperation as { operationId: string; signingPayload: string },
    processor: () => createProcessor(worker),
    /** A digest of every table, with the count of transactions sent, to prove a refused caller changed nothing. */
    async snapshot(): Promise<Record<string, string>> {
      const tables = await pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
      const digests: Record<string, string> = { sent: String(chain.sent.length) };
      for (const { tablename } of tables.rows) {
        const row = await pool.query<{ digest: string }>(
          `SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) AS digest FROM "${tablename}" t`);
        digests[tablename] = row.rows[0]!.digest;
      }
      return digests;
    },
    async close() {
      await closeServer(app);
      await db.drop();
    },
  };
}

/** What a caller can observe, without the request ID and the headers that change with the clock. */
export function observed(response: { statusCode: number; body: string; headers: Record<string, unknown> }): string {
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([k]) => !["date", "content-length"].includes(k)).sort());
  return JSON.stringify({ status: response.statusCode, headers, body: response.body.replace(/"requestId":"[^"]*"/, '"requestId":""') });
}
