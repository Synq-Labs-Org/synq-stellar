/**
 * P20-T14. Every call the web app makes on a member's way out, walked once by a member who lost their owner passkey, with
 * the ordinary sponsor quota used up, the sponsor's balance at its floor and every ordinary request count empty. The
 * list below says for each call how it is counted, which sponsor pool it draws on and which account pays; the walk fails
 * on a call that does otherwise, on a listed call it does not make, and on a call in the web app that no list names.
 * The lists are in exit-walk-lists.ts; a group that holds USDC, XLM or both is walked in asset-exit-walk.test.ts.
 * LOCAL_UNIT chain fixture and EMULATOR passkeys: no testnet transaction is made and none is claimed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import { buildServer, EXIT_ROUTES, type ServerOptions } from "../src/server.ts";
import { credentialsOf, keypairEnvelopeSigner, type ChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Address, Keypair, Transaction, TransactionBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { createKeeper } from "../../../packages/redemption/src/index.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { routes, type RouteName } from "../../../packages/schemas/src/index.ts";
import { STELLAR } from "../../../plugins/cctp/src/index.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { addPasskey, httpClient, ORIGIN, signInRequest, signUp, sponsorSigner, type Http, type Member } from "../../../tests/integration/identity-api/support.ts";
import { GroupChain } from "../../../tests/integration/wiring/group-chain.ts";
import { ASSET_WALK, EXIT, SAFETY, WALK, type Sends, PRIVATE_WALK, WAKE_WALK, EURO_WALK } from "./exit-walk-lists.ts";

/** The only calls that send, by the kind of the operation signed. A consent is stored for the redemption worker. */
const SIGNATURES: Record<string, Sends> = {
  ADD_PASSKEY: SAFETY, REMOVE_PASSKEY: SAFETY, PAUSE: SAFETY, AGENT_REVOKE: SAFETY,
  REDEEM_REQUEST: EXIT, REDEEM_CANCEL: EXIT, REDEEM_IN_KIND: EXIT, CANCEL_INTENT: EXIT, REPAY: EXIT, REDEEM_UNWIND: null,
};
/** Wrappers that repeat a call another file made: its name is read there. Only this file, with exactly these words. */
const PASSED_ON: Record<string, string> = { "lib/private/session.ts": "name, options" };
/** Calls the web app makes that nobody needs in order to leave. */
const NOT_ON_THE_WAY: readonly RouteName[] = [
  // Clears a "no answer" note. Leaving has its own way past one: asking again with the same signature.
  "operationExecution",
  // Throws away rules that were never in force, so no money is in the group to leave with. The plain pause is on the way.
  "assetDiscardTerms",
  "assetReviewedPools", "assetSplitDraft",
  // Chosen before there is money in, or once it is all out.
  "setPrivateMember",
  "me", "usernameCheck", "openInviteLink", "capabilities", "market", "authLogout", "deployAccount",
  "agentRuns", "proposal", "recurringBuys", "proposeRecurringBuy", "approveRecurringBuy", "stopRecurringBuy",
  "proposeMandate", "approveMandate", "createDepositIntent", "fundingOperation", "fundingBurn", "fundingSource",
  "getPreferences", "compileMandate", "activateMandate", "groupDeployment", "deployGroup", "runAgent",
  "createGroup", "setGroupHolds", "vaultShares", "healthz", "setUsername", "setPhoto", "removePhoto",
  // Closing the account is refused until a member is out, so nobody is asked for it on the way out.
  "closingStatus", "closingCheck", "askClose", "keepAccount",
  // A rehearsal of leaving. It signs and sends nothing, and no way out waits for it.
  "exitCheck", "askExitCheck",
  // Private payments hold none of a member's group or vault money. The pool's own way out is open_exit, which anybody may send.
  "privateConfig", "privateNotes", "myPrivateReceivingKey", "putPrivateReceivingKey", "contactPrivateReceivingKey", "privatePayIn", "submitPrivatePayIn",
  "privateRelay", "privateSwapQuote", "privateSwap", "privateAddressPrepare", "privateAddress", "privateNotice",
  // Signing in another way, and changing how. Nobody is asked for any of it on the way out.
  "signInOptions", "emailStart", "emailResend", "emailVerify", "walletLoginChallenge", "walletLoginVerify", "stepUpChallenge", "stepUpVerify",
  "completeProfile", "loginMethods", "removeLoginMethod", "mySessions", "endSession", "logoutEverywhere",
  // Setting a USDC or XLM group up, agreeing its rules and putting money in.
  "createAssetGroup", "proposeAssetTerms", "approveAssetTerms", "activateAssetTerms", "assetDepositPreview", "assetDeposit",
  // Putting money into a goal, starting or cancelling one. Cancelling frees nobody who could not take back already.
  "createGoal", "giveToGoal", "giveToGoalFromVault", "declineGoal", "cancelGoal",
  // Alerts on a device tell of things; no step of getting out waits for one.
  "alertSettings", "saveAlertPreferences", "addAlertDevice", "testAlert",
  // Chat, preferences and contacts.
  // The last one only looks up whether a message whose erasing got no answer was erased.
  "checkLeave", "leaveGroup", "removeMember", "eraseMessage", "eraseChatMessage", "listMessages",
  "readChat", "chatMessages", "postChatMessage", "postMessage", "extractPreferences", "confirmPreferences", "people", "findPerson",
  "sendRequest", "acceptRequest", "declineRequest", "cancelContactRequest", "removeContact", "blockRequest", "blockUser", "unblockUser",
  "inviteLink", "createInviteLink", "revokeInviteLink", "requestByInviteLink", "inviteToGroup", "acceptGroupInvitation", "declineGroupInvitation", "withdrawInvitation",
  // A member's own money and requests for it. None of it is a step in getting out of a group.
  "myBalances", "openIntents", "receiveAddress", "activationQuote", "activateAccount", "myWallets", "walletChallenge", "walletVerify", "removeWallet",
  "walletSpendable", "createWalletSend", "walletSend", "submitWalletSend", "cancelWalletSend",
  "listPayments", "payment", "createPayment", "quotePayment", "paymentSigningPayload", "authorisePayment", "submitPayment", "cancelPayment",
  "createPaymentRequest", "listPaymentRequests", "paymentRequest", "payPaymentRequest", "abandonPaymentRequest", "declinePaymentRequest",
  "cancelPaymentRequest", "listReceipts", "walletGroupMoves", "receipt", "paymentNotices", "readPaymentNotice", "chatCards",
  // Bills and pay links: asking for money and paying it.
  "proofPool",
  "createBill", "listBills", "groupBills", "chatBills", "bill", "billPartPaidOutside", "cancelBillPart", "declineBillPart", "remindBillPart",
  "newPayLink", "revokePayLink", "claimPrivatePart", "sentPrivatePart", "privatePartReceived", "payLink", "payLinkPrepare", "payLinkSubmit", "payLinkStatus",
  // Paying an invoice from another chain.
  "myArrivals", "latestArrival", "guestLatestArrival", "quoteArrival", "arrivalBurn", "arrivalSource", "arrival",
  "guestArrivalQuote", "guestArrivalBurn", "guestArrivalSource", "guestArrival",
  // Putting money into a group from another chain, and sending a member's own money to one. Neither is part of leaving.
  "groupArrival", "myDepartures", "createDeparture", "prepareDeparture", "signDeparture",
  "swapAvailability", "listSwaps", "swap", "createSwap", "swapSigningPayload", "authoriseSwap", "submitSwap", "cancelSwap",
];
const agent = keypairEnvelopeSigner(Keypair.random()).publicKey;
const POOL = fixtureContract("walk-blend-pool");
const POOL_WASM = "ab".repeat(32);
const poll = { attempts: 2, intervalMs: 1 };
const NONE = { maxStroops: 0n, maxOperations: 0 };
const SPENT: typeof DEFAULT_LIMITS = { ...DEFAULT_LIMITS, calls: { ...DEFAULT_LIMITS.calls, perSession: NONE, perAccount: NONE, global: NONE } };

const chain = new GroupChain();
const market: MarketReader = {
  evidence: "LOCAL_UNIT", developerDeployed: [],
  pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: POOL_WASM, asset: STELLAR.usdc }],
  read: async () => {
    const at = BigInt(Math.floor(Date.now() / 1000));
    const seen = { ledger: chain.ledger, observedAt: at, digest: "cd".repeat(32), quality: "OK" as const };
    const price = (source: string, contract: string) => ({
      id: "price:USDC/USD", kind: "PRICE" as const, source, contract, wasmHash: POOL_WASM, unit: "USD", decimals: 7, value: 10_000_000n, feedTime: at, ...seen,
    });
    const pool = { source: "blend", contract: POOL, wasmHash: POOL_WASM, feedTime: null, ...seen };
    return {
      required: ["price:USDC/USD"],
      observations: [
        { id: "contract:blend-pool", kind: "CONTRACT", unit: "none", decimals: 0, value: null, ...pool },
        { id: "status:blend-pool", kind: "STATUS", unit: "open", decimals: 0, value: 1n, ...pool },
        price("FIXTURE-a", fixtureContract("feed-a")), price("FIXTURE-b", fixtureContract("feed-b")),
      ],
      guards: ({ maxAge, maxDevBps }) => [{
        id: "price:USDC/USD", unit: "USD", maxAge, maxDevBps, maxFutureSkew: 60n, minSources: 2, peg: { atoms: 1n, decimals: 0, maxDevBps },
        sources: [{ source: "FIXTURE-a", contract: fixtureContract("feed-a"), decimals: 7 }, { source: "FIXTURE-b", contract: fixtureContract("feed-b"), decimals: 7 }],
      }],
      rates: [],
    };
  },
};

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const apps: Awaited<ReturnType<typeof buildServer>>[] = [];
/** The source account of every transaction sent, in order. */
const sources: string[] = [];
const exitKey = Keypair.random();
const keeperKey = Keypair.random();
/** The last transaction handed to the network. */
let handed: Transaction;
/** SIMULATED: a transaction this test delivered late, and what the server reads back about it. */
let late: { tx: Transaction; hash: string; ledger: number; contract: string; fn: string; address: string; nonce: bigint } | null = null;

function deliveredLate(tx: Transaction) {
  const operation = tx.operations[0] as unknown as { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] };
  if (operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a call");
  const call = operation.func.invokeContract;
  const credentials = credentialsOf(operation.auth[0]!)!;
  late = {
    tx, hash: Buffer.from(tx.hash()).toString("hex"), ledger: chain.ledger, contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: call.functionName.toString(), address: Address.fromScAddress(credentials.address).toString(), nonce: credentials.nonce,
  };
}

/** The fixture chain, which also answers for the late delivery's nonce, event and envelope. */
function watched(): ChainClient {
  const inner = chain.client();
  return { ...inner, rpc: async () => {
    const server = await inner.rpc();
    return { ...server,
      sendTransaction: (async (tx: Parameters<typeof server.sendTransaction>[0]) => {
        handed = tx as Transaction;
        sources.push((TransactionBuilder.fromXdr(tx.toXdr(), inner.network.passphrase) as unknown as { source: string }).source);
        return server.sendTransaction(tx);
      }) as RpcPort["sendTransaction"],
      getTransaction: (async (hash: string) => {
        const found = await server.getTransaction(hash);
        return late?.hash === hash ? { ...found, envelopeXdr: late.tx.toEnvelope() } : found;
      }) as RpcPort["getTransaction"],
      getEvents: (async (query: Parameters<typeof server.getEvents>[0]) => {
        const found = await server.getEvents(query);
        if (!late || "cursor" in query && query.cursor) return found;
        const contract = late.contract;
        const event = { id: `${late.hash}-0`, contractId: { toString: () => contract }, ledger: late.ledger, txHash: late.hash, topic: [xdr.ScVal.scvSymbol(late.fn)], value: xdr.ScVal.scvVoid() };
        return { ...found, events: [...found.events, event] };
      }) as unknown as RpcPort["getEvents"],
      getLedgerEntries: (async (key: xdr.LedgerKey, ...more: xdr.LedgerKey[]) => {
        if (late && key.type === "contractData" && key.contractData.key.type === "scvLedgerKeyNonce"
          && key.contractData.key.nonceKey.nonce === late.nonce && Address.fromScAddress(key.contractData.contract).toString() === late.address) {
          return { entries: [{ key }], latestLedger: chain.ledger };
        }
        return server.getLedgerEntries(key, ...more);
      }) as RpcPort["getLedgerEntries"],
    };
  } };
}

async function serve(limits: typeof DEFAULT_LIMITS, rateLimits: ServerOptions["rateLimits"]) {
  const { ports, deployment } = composePorts({
    pool: db.pool, client: watched(), publicOrigin: ORIGIN, sponsor: sponsorSigner, exitSponsor: keypairEnvelopeSigner(exitKey),
    allowEmulator: true, limits, poll, groups: { agent, market },
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, ...(deployment ? { deployment } : {}), ...(rateLimits ? { rateLimits } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
  });
  apps.push(app);
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

beforeAll(async () => { db = await temporaryDatabase(); }, 60_000);
afterAll(async () => {
  for (const app of apps) await app.close();
  await db.drop();
}, 60_000);

const ok = async (reply: ReturnType<Http>) => {
  const r = await reply;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const sign = (who: { device: Member["device"] }, passkey: string, prepared: { signingPayload: string }) => who.device.get(passkey, prepared.signingPayload);

/** A one-member group with an active mandate, shares all lent out, and a registered deposit intent. All under normal limits. */
async function setUp() {
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const http = await serve(DEFAULT_LIMITS, { ip: generous, anonymous: generous, session: generous, account: generous });
  const member = await signUp(http, "walker");
  const post = (path: string, body: unknown = {}) => ok(http(member.cookie, "POST", path, body));
  const submit = async (prepared: { operationId: string; signingPayload: string }) =>
    post(`/v1/operations/${prepared.operationId}/signature`, sign(member, member.passkey, prepared));
  await post("/v1/account/deployment");
  const account = (await ok(http(member.cookie, "GET", "/v1/account"))).smartAccount as string;
  const groupId = (await post("/v1/groups", { name: "walk" })).id as string;
  let status = "";
  for (let i = 0; i < 4 && status !== "READY"; i++) status = (await post(`/v1/groups/${groupId}/deployment`)).status;
  expect(status).toBe("READY");
  await post(`/v1/groups/${groupId}/messages`, { text: [
    "objective: income", "horizon: 90 days", "liquidity minimum: 10%", `assets: ${STELLAR.usdc}`, "protocols: blend", "max pool exposure: 50%",
    "max action: 100 USDC", "max turnover: 500 USDC", "turnover period: 1 day", "max cost: 1000 USDC", "borrowing: no",
    "oracle max age: 5 minutes", "oracle max deviation: 1%", "max exit: 7 days",
  ].join("\n") });
  const { preference } = await post(`/v1/groups/${groupId}/preferences`);
  await post(`/v1/groups/${groupId}/preferences/confirm`, { revision: preference.revision });
  const compiled = await post(`/v1/groups/${groupId}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 30 * 86400 });
  expect(compiled.outcome, JSON.stringify(compiled)).toBe("CANDIDATE");
  await submit(await post(`/v1/mandates/${compiled.mandate.id}/proposal`));
  await submit(await post(`/v1/mandates/${compiled.mandate.id}/approval`));
  await post(`/v1/mandates/${compiled.mandate.id}/activation`);
  const intent = await post(`/v1/groups/${groupId}/deposit-intents`, { route: "REFERENCED", amountAtoms: "50000000" });
  await submit(await post(`/v1/funding/${intent.intentId}/operation`));

  const vault = (await db.pool.query<{ vault: string }>("SELECT vault FROM groups WHERE id = $1", [groupId])).rows[0]!.vault;
  const state = chain.group(vault).vault;
  state.shares.set(account, 1_000_000n);
  state.idle = 0n;
  state.position = 1_000_000n;
  state.pools.add(POOL);
  return { member, account, groupId, vault, state, intentId: intent.intentId as string };
}

const matching = (method: string, path: string): RouteName => {
  const found = (Object.entries(routes) as [RouteName, { method: string; path: string }][])
    .find(([, r]) => r.method === method && new RegExp(`^${r.path.replace(/:[A-Za-z]+/g, "[^/]+")}$`).test(path.split("?")[0]!));
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found[0];
};

const usage = async () => Object.fromEntries((await db.pool.query<{ id: string; n: number }>(
  "SELECT scope_id AS id, sum(operations)::int AS n FROM sponsor_usage WHERE scope_kind = 'GLOBAL' GROUP BY scope_id")).rows.map((r) => [r.id, r.n]));

describe("the whole way out, for a member who lost their owner passkey", () => {
  it("is walked with no ordinary quota, no balance above the floor and no ordinary request count left", async () => {
    const { member, account, groupId, vault, state, intentId } = await setUp();
    // They have asked to close their account and the week is running: every way out below still works.
    await db.pool.query(
      `INSERT INTO account_closures (id, user_id, state, close_at, next_at, erase_messages)
       SELECT gen_random_uuid(), id, 'WAITING', now() + interval '7 days', now() + interval '6 days', true FROM users WHERE smart_account = $1`, [account]);
    expect((await db.pool.query("SELECT 1 FROM account_closures WHERE state = 'WAITING'")).rowCount).toBe(1);
    chain.xlmStroops = DEFAULT_LIMITS.reserveFloorStroops;
    const small = { capacity: 60, refillPerSecond: 0.001 };
    const started = () => serve(SPENT, {
      ip: { capacity: 200, refillPerSecond: 0.001 }, anonymous: { capacity: 60, refillPerSecond: 0.001 },
      session: small, account: small, sessionReads: small, accountReads: small,
    });
    let raw = await started();

    const walked = new Set<RouteName>();
    const signedKinds = new Set<string>();
    /** The same client the app's screens use, holding every call to the list above. */
    const http: Http = async (cookie, method, path, body, headers) => {
      const route = matching(method, path);
      expect(Object.keys(WALK), `${method} ${path} is not listed`).toContain(route);
      let sends: Sends = null;
      let kind: string | undefined;
      if (route === "submitSignature" || route === "submitAccountSignature" || route === "consentOperation") {
        kind = (await db.pool.query<{ kind: string }>("SELECT kind FROM operations WHERE id = $1", [path.split("/").at(-2)])).rows[0]!.kind;
        sends = SIGNATURES[kind]!;
      }
      const before = await usage();
      const sent = sources.length;
      const reply = await raw(cookie, method, path, body, headers);
      expect(reply.status, `${route} ${JSON.stringify(reply.body)}`).toBe(200);
      const drawn = Object.entries(await usage()).filter(([id, n]) => n !== (before[id] ?? 0)).map(([id]) => id);
      const paid = sources.slice(sent);
      if (!sends) expect([route, drawn, paid]).toEqual([route, [], []]);
      else {
        expect([route, kind, drawn.length, sends.pools]).toEqual([route, kind, 1, expect.arrayContaining(drawn)]);
        expect([route, kind, paid]).toEqual([route, kind, [sends.pays === "exit" ? exitKey.publicKey() : sponsorSigner.publicKey]]);
        expect(reply.body.transaction.finality, `${route} ${kind}`).toBe("CONFIRMED");
      }
      walked.add(route);
      if (kind) signedKinds.add(kind);
      return reply;
    };

    const get = (path: string) => ok(http(cookie, "GET", path));
    const post = (path: string, body: unknown = {}) => ok(http(cookie, "POST", path, body));
    let cookie = member.cookie;

    // A second passkey, then the loss of the first and a sign-in with the second. Signing in has no session to count by,
    // so it is counted with everyone on the address: it is done before strangers there use that count up.
    const recovery = await addPasskey(raw, member, "RECOVERY");
    const add = await post("/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery });
    await post(`/v1/account/operations/${add.operationId}/signature`, sign(member, member.passkey, add));
    const signIn = async (passkey = recovery) => (await http(null, "POST", "/v1/auth/verify", await signInRequest(http, member.device, passkey))).cookie!;

    /** The member's own ordinary requests, then strangers on the same address, use up every ordinary count. */
    const exhaust = async () => {
      for (const send of [
        () => raw(cookie, "GET", "/v1/me"),
        () => raw(cookie, "POST", `/v1/groups/${groupId}/messages`, { text: "hello" }),
        () => raw(null, "GET", "/v1/capabilities"),
      ]) {
        let status = 200;
        for (let i = 0; i < 300 && status !== 429; i++) status = (await send()).status;
        expect(status).toBe(429);
      }
    };
    cookie = await signIn();
    await exhaust();

    await get("/v1/auth/session");
    await get("/v1/groups");
    await get(`/v1/groups/${groupId}`);
    await get("/v1/account");
    await get("/v1/account/passkeys");

    // Replace the lost passkey, then take its rule away.
    const lost = member.passkey;
    const replacement = await addPasskey((...call) => http(...call), { ...member, cookie }, "OWNER", member.device, { device: member.device, passkey: recovery });
    const rotation = { signerCredentialId: recovery, oldCredentialId: lost, replacementCredentialId: replacement };
    for (let i = 0; i < 2; i++) {
      const { operation } = await post("/v1/account/rotation", rotation);
      await post(`/v1/account/operations/${operation.operationId}/signature`, sign(member, recovery, operation));
      // An account's own change has no group: the app follows it in the passkey list. A removal ends every session.
      if (i === 0) await get("/v1/account/passkeys");
    }
    // Later, or from elsewhere: the address's count is not spent at the moment the member signs in again.
    raw = await started();
    // With the new owner passkey: a session asks for the passkey it was opened with.
    cookie = await signIn(replacement);
    await exhaust();
    await get("/v1/account/passkeys");
    const submit = async (prepared: { operationId: string; credentialId: string; signingPayload: string }) => {
      expect(prepared.credentialId).toBe(replacement);
      return post(`/v1/operations/${prepared.operationId}/signature`, sign(member, replacement, prepared));
    };

    // Request, allow the unwind, be paid. The worker sends the last two with its own key and no sponsor quota.
    const keeper = createKeeper({ pool: db.pool, client: watched(), signer: keypairEnvelopeSigner(keeperKey), pins: GROUP_WASM_PINS, maxFeeStroops: 10_000_000n, poll });
    await get(`/v1/groups/${groupId}/vault`);
    await get(`/v1/groups/${groupId}/redemptions`);
    const want = { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 };
    const asked = await submit(await post(`/v1/vaults/${groupId}/redeem`, want));
    await get(`/v1/executions/${asked.executionId}`);
    const before = await usage();
    await keeper.tick(groupId);
    const open = (await get(`/v1/groups/${groupId}/redemptions`)).redemptions[0];
    expect(open).toMatchObject({ state: "OPEN", unwindFrom: POOL });
    const consent = await post(`/v1/vaults/${groupId}/redemptions/${open.requestId}/unwind`);
    await post(`/v1/operations/${consent.operationId}/consent`, sign(member, replacement, consent));
    const sent = sources.length;
    await keeper.tick(groupId);
    expect(sources.slice(sent)).toEqual([keeperKey.publicKey(), keeperKey.publicKey()]);
    expect(await usage()).toEqual(before);
    expect((await get(`/v1/groups/${groupId}/redemptions`)).redemptions[0]).toMatchObject({ state: "PAID" });
    expect(state.shares.get(account)).toBe(999_995n);

    // Ask again and cancel.
    await submit(await post(`/v1/vaults/${groupId}/redeem`, want));
    await keeper.tick(groupId);
    const second = (await get(`/v1/groups/${groupId}/redemptions`)).redemptions.find((r: { state: string }) => r.state === "OPEN");
    await submit(await post(`/v1/vaults/${groupId}/redemptions/${second.requestId}/cancellation`));

    // A debt is repaid from the vault's cash, which leaving in kind needs.
    state.debt = 1n;
    state.idle = 1_000n;
    await submit(await post(`/v1/vaults/${groupId}/repayment`, { pool: POOL, amountAtoms: "1", fromWallet: false }));

    await get(`/v1/funding/${intentId}`);
    await submit(await post(`/v1/funding/${intentId}/cancellation`));

    await get(`/v1/groups/${groupId}/strategies`);
    await get(`/v1/vaults/${groupId}/in-kind`);
    // An exit approval this server could not confirm lands after all. Asking again is refused until the member says they
    // have seen it: that acknowledgement is a step on the way out too.
    const inKind = `/v1/vaults/${groupId}/redeem-in-kind`;
    const leave = { shares: "5", minBaseAtoms: "0", receipts: [], forfeit: [] };
    const first = await post(inKind, leave);
    chain.send = "DROP";
    const unknown = await ok(raw(cookie, "POST", `/v1/operations/${first.operationId}/signature`, sign(member, replacement, first)));
    chain.send = "ACCEPT";
    expect(unknown.transaction.finality).toBe("UNKNOWN");
    const dropped = handed;
    await (await watched().rpc()).sendTransaction(dropped);
    deliveredLate(dropped);
    // The same key as the refused request, as the app may send it: a refusal gives the key back.
    const again = { "idempotency-key": "walk-asked-again" };
    const told = await raw(cookie, "POST", inKind, leave, again);
    expect([told.status, told.body.error?.code, told.body.error?.field]).toEqual([409, "EARLIER_APPROVAL_APPLIED", `redeem_in_kind.${late!.hash.slice(0, 40)}`]);
    await post("/v1/approvals/acknowledgement", { earlier: told.body.error.field });
    await submit(await ok(http(cookie, "POST", inKind, leave, again)));

    await get(`/v1/groups/${groupId}/mandates`);
    await submit(await post(`/v1/groups/${groupId}/pause`));
    await submit(await post(`/v1/groups/${groupId}/agent/revoke`));

    expect([...walked].sort()).toEqual(Object.keys(WALK).sort());
    expect([...signedKinds].sort()).toEqual(Object.keys(SIGNATURES).sort());
    // Both exits in kind took effect: the late one, and the one the member then asked for.
    expect(chain.group(vault).vault.shares.get(account)).toBe(999_985n);
  }, 180_000);

  it("names every call the web app makes, and the server counts exactly the listed ones as exit steps", () => {
    const names = new Set<RouteName>();
    const web = join(import.meta.dirname, "../../web/src");
    const files = readdirSync(web, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const text = readFileSync(join(web, file), "utf8");
      // A name passed through a variable is read where the variable gets it, or where its type lists what it may be.
      for (const call of text.matchAll(/(?<!function )\b(?:api|assetApi|goalApi)\(([^;{}]*?)(?:,\s*\{|\))|(?:const route = |\broute: (?="))([^;)]+)[;)]/g)) {
        const found = [...(call[1] ?? call[2]!).matchAll(/"(\w+)"/g)].map((q) => q[1]!).filter((n) => n in routes) as RouteName[];
        // A call whose route cannot be read here would be a step this list cannot know about.
        if (call[1] !== undefined && call[1] !== "route" && PASSED_ON[file] !== call[1]) expect([file, call[1], found.length > 0]).toEqual([file, call[1], true]);
        for (const name of found) names.add(name);
      }
    }
    const walks = { ...WALK, ...ASSET_WALK, ...PRIVATE_WALK, ...WAKE_WALK, ...EURO_WALK };
    expect([...names].filter((n) => !(n in walks) && !NOT_ON_THE_WAY.includes(n)).sort()).toEqual([]);
    expect(Object.keys(walks).filter((n) => !names.has(n as RouteName))).toEqual([]);
    expect(NOT_ON_THE_WAY.filter((n) => n in walks)).toEqual([]);
    expect([...EXIT_ROUTES].sort()).toEqual(Object.entries(walks).filter(([, count]) => count === "exit").map(([n]) => n).sort());
  });
});
