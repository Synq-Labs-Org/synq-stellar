/**
 * O-A06, O-A45, O-A53: a member who has an account on the chain is signed in by email code only, as someone holding
 * their mailbox would be. Every route that could move their money, change their keys or signing methods, or change
 * where money is paid is asked, with whatever a stranger could offer in place of the member's passkey. Passkeys are the
 * software authenticator's (EMULATOR) and the chain is a fixture.
 */
import type { buildServer } from "../../../apps/api/src/server.ts";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { call, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { emailKeys, outboxUse, parseEmail, sep53Hash } from "../../../packages/identity/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { routes, type RouteDef, type RouteName } from "../../../packages/schemas/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { XLM } from "../../../packages/registry/src/index.ts";
import { ARC } from "../../../plugins/cctp/src/index.ts";
import { ORIGIN, sponsorSigner } from "../identity-api/support.ts";
import { createWorld, POOL, type World } from "../tenancy/world.ts";

type App = Awaited<ReturnType<typeof buildServer>>;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

/** The request itself would move money, change a key or a way in, or change where money is paid. */
const REFUSED = [
  "submitAccountSignature", "submitSignature", "consentOperation", "approveRecurringBuy", "issueInvoice",
  "authorisePayment", "submitPayment", "authoriseSwap", "submitSwap", "submitWalletSend", "createAccountSend", "submitAccountSend", "signDeparture",
  "passkeyVerify", "stepUpVerify", "emailStart", "walletLoginVerify", "removeLoginMethod", "askClose",
  "setBusinessRoles", "setBusinessReceiving",
  "putPrivateReceivingKey", "privatePayIn", "submitPrivatePayIn", "privateRelay", "privateSwapQuote", "privateSwap", "privateAddressPrepare", "privateAddress",
  "privateAddressCallPrepare", "privateAddressCall", "privateAddressClosePrepare", "privateAddressClose",
  // Private payments are off here, so these are not found; switched on, private-member.integration.test.ts asks them.
  "setPrivateMember", "relayPrivateCall",
  // It moves money, on a passkey approval only.
  "submitWakePayment",
  // Holding a private request for payment is part of paying it.
  "claimPrivatePart", "sentPrivatePart",
] as const satisfies readonly RouteName[];

/**
 * These may answer an email session with something to be signed, or repeat what was already done. Whatever they answer,
 * no key, way in, receiving address or wallet may change and nothing may be sent or paid for.
 */
const PREPARES = [
  "addRecovery", "rotatePasskey", "passkeyChallenge", "stepUpChallenge", "walletLoginChallenge",
  "deployAccount", "activateAccount", "deployGroup", "activateMandate", "runAgent",
  "approveMandate", "proposeMandate", "compileMandate", "fundingOperation", "fundingCancellation", "repayDebt",
  "createDepositIntent", "fundingBurn", "fundingSource", "redeem", "redeemInKind", "redemptionUnwind", "redemptionCancel",
  "pause", "revokeAgent", "proposeRecurringBuy", "stopRecurringBuy",
  "createPayment", "quotePayment", "paymentSigningPayload", "payPaymentRequest", "createSwap", "swapSigningPayload",
  "createWalletSend", "invoiceSigningPayload", "payCheckout", "quoteArrival", "arrivalBurn", "arrivalSource",
  "createAssetGroup", "proposeAssetTerms", "approveAssetTerms", "activateAssetTerms", "assetDeposit", "assetExit",
  "assetWithdraw", "assetUnwind", "assetCancel", "assetPayOut", "assetPause", "assetRevokeAgent", "assetDiscardTerms", "preparePrivateCall",
  "wakeWallet", "submitWakeWallet", "wakePayment",
  // A transfer out stands as a payment does: written down and offered for signing; only the signature moves money.
  "createDeparture", "prepareDeparture",
  // Into a group from another chain: prepared like a deposit.
  "groupArrival",
  "createGoal", "giveToGoal", "giveToGoalFromVault", "takeBackFromGoal", "cancelGoal", "declineGoal",
] as const satisfies readonly RouteName[];

/**
 * Profile, chat, groups, sessions and record keeping. A funding wallet (linked or removed with `walletVerify` and
 * `removeWallet`) is neither a signer of the account nor where the member is paid.
 */
const UNRELATED: readonly RouteName[] = [
  // Where a member is told, never where money goes. An email session can already read what an alert would name.
  "saveAlertPreferences", "addAlertDevice", "removeAlertDevice", "testAlert",
  "privateNotice", "createBusiness", "createInvoice", "refreshInvoice", "voidInvoice", "reviseInvoice", "createInvoiceLink", "releaseInvoiceHold",
  "revokeInvoiceLink", "attachInvoicePayment", "resolveInvoicePayment", "authLogout", "emailResend", "emailVerify",
  "completeProfile", "askExitCheck", "endSession", "logoutEverywhere", "createGroup", "setGroupHolds", "createInvite", "revokeInvite", "acceptInvite",
  "postMessage", "leaveGroup", "removeMember", "eraseMessage", "eraseChatMessage", "extractPreferences", "confirmPreferences", "acknowledgeEarlier", "setUsername", "setPhoto", "removePhoto", "keepAccount",
  "sendRequest", "acceptRequest", "declineRequest", "blockRequest", "cancelContactRequest", "removeContact", "blockUser",
  "unblockUser", "postChatMessage", "readChat", "inviteToGroup", "withdrawInvitation", "acceptGroupInvitation",
  "declineGroupInvitation", "createInviteLink", "revokeInviteLink", "requestByInviteLink", "removeWallet", "walletChallenge",
  "walletVerify", "cancelPayment", "cancelWalletSend", "cancelSwap", "createPaymentRequest", "abandonPaymentRequest",
  "declinePaymentRequest", "cancelPaymentRequest", "readPaymentNotice", "latestArrival",
  // Who owes whom for a bill. A pay link pays the member's own account and nobody else's.
  "createBill", "billPartPaidOutside", "cancelBillPart", "declineBillPart", "remindBillPart", "newPayLink", "revokePayLink", "privatePartReceived",
];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const keys = emailKeys({ EMAIL_LOOKUP_KEY: Buffer.alloc(32, 3).toString("base64"), EMAIL_KEYS: `k1:${Buffer.alloc(32, 4).toString("base64")}` })!;

let w: World;
/** The same database with email and wallet sign-in switched on. */
let signIn: App;
let mailbox: Actor;
let draftInvoice: string;

const attacker = new SoftwareAuthenticator(ORIGIN);
const attackerPasskey = attacker.register({ challenge: "AAAA" }).credentialId;
/** A passkey signature by somebody else: under their own credential, and under the member's. */
const forged = (payload: string) => {
  const signed = attacker.get(attackerPasskey, payload);
  return [signed, { ...signed, credentialId: w.alice.passkey }];
};

beforeAll(async () => {
  w = await createWorld();
  const { ports } = composePorts({ pool: w.pool, client: w.chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, walletLogin: true, email: { keys } });
  signIn = await testServer(w.pool, { ports });

  // The member added this address earlier (written directly); whoever reads that mailbox signs in by code.
  const address = parseEmail("alice@example.com");
  await w.pool.query("INSERT INTO login_methods (id, user_id, kind, lookup, sealed_email) VALUES ($1,$2,'EMAIL',$3,$4)",
    [randomUUID(), w.alice.id, keys.lookup(address), keys.seal(address.deliver, "address")]);
  const headers = { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" };
  const started = await signIn.inject({ method: "POST", url: routes.emailStart.path, headers, payload: JSON.stringify({ purpose: "SIGN_IN", email: "alice@example.com" }) });
  const flow = String(started.headers["set-cookie"]).split(";")[0]!;
  const { challengeId } = started.json() as { challengeId: string };
  const sent = (await w.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE challenge_id = $1", [challengeId])).rows[0]!;
  const { code } = JSON.parse(keys.open(sent.sealed, outboxUse(sent.id))) as { code: string };
  const verified = await signIn.inject({ method: "POST", url: routes.emailVerify.path, headers: { ...headers, "idempotency-key": randomUUID(), cookie: flow }, payload: JSON.stringify({ challengeId, code }) });
  const token = [verified.headers["set-cookie"]].flat().map(String).find((c) => c.startsWith("sync_session="))!.split(";")[0]!.split("=")[1]!;
  mailbox = { id: w.alice.id, token };
  expect((await w.pool.query("SELECT method, user_id FROM sessions WHERE token_hash = $1", [sha256(token)])).rows[0]).toEqual({ method: "EMAIL", user_id: w.alice.id });
  expect((await w.pool.query("SELECT smart_account FROM users WHERE id = $1", [w.alice.id])).rows[0].smart_account).toMatch(/^C/);

  draftInvoice = (await w.ok(w.alice, "POST", `/v1/businesses/${w.business}/invoices`, { title: "draft", assetId: XLM.id, amountAtoms: "5" })).id as string;
});

afterAll(async () => {
  await signIn?.close();
  await w?.close();
});

const url = (name: RouteName, id: string = w.groupId, second = "1"): string =>
  (routes[name] as RouteDef).path.replace(":requestId", (routes[name] as RouteDef).path.includes("asset-vault") ? "a".repeat(64) : second)
    .replace(":hash", "a".repeat(64)).replace(":userId", w.bob.id).replace(":id", id);

const SIGN_IN_ROUTES = new Set<RouteName>(["emailStart", "walletLoginChallenge", "walletLoginVerify", "stepUpChallenge", "stepUpVerify", "removeLoginMethod"]);
const ask = (name: RouteName, path: string, body: unknown) => {
  const route = routes[name] as RouteDef;
  return call(SIGN_IN_ROUTES.has(name) ? signIn : w.app, mailbox, route.method, path, route.method === "POST" ? body : undefined);
};

/** Who may sign, who may sign in, where money is paid, and everything that was sent or paid for. */
async function guarded(): Promise<Record<string, string>> {
  const found: Record<string, string> = { sent: String(w.chain.sent.length) };
  const columns: Record<string, string> = {
    users: "id, smart_account", credentials: "credential_id, user_id, role, revoked_at, removed_at, approved_by", login_methods: "*",
    wallet_bindings: "id, user_id, address, status, capabilities", businesses: "*", business_roles: "*",
    executions: "*", sponsor_usage: "*", sponsor_budget_entries: "*", activation_grants: "*",
  };
  for (const [table, list] of Object.entries(columns)) {
    found[table] = (await w.pool.query(`SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) d FROM (SELECT ${list} FROM ${table}) t`)).rows[0].d;
  }
  return found;
}

/** Every table but the replay keys and the one-use challenges, which a refused request may spend. */
async function everything(): Promise<Record<string, string>> {
  const all = await w.snapshot();
  for (const table of ["api_idempotency", "challenges", "wallet_login_challenges", "wallet_bindings"]) delete all[table];
  return { ...all, wallet_bindings: (await guarded()).wallet_bindings! };
}

type Attempt = [string, () => Promise<{ path: string; body: unknown }> | { path: string; body: unknown }];
const passkeySigned = (name: RouteName, id: () => string, payload: () => string): Attempt[] => [0, 1].map((n) =>
  [`${name} signed by another passkey (${n ? "under the member's credential" : "its own"})`, () => ({ path: url(name, id()), body: forged(payload())[n]! })]);

const privateAttempts = Object.fromEntries((["putPrivateReceivingKey", "privatePayIn", "submitPrivatePayIn", "privateRelay", "privateSwapQuote", "privateSwap",
  "privateAddressPrepare", "privateAddress",
  "privateAddressCallPrepare", "privateAddressCall", "privateAddressClosePrepare", "privateAddressClose"] as const).map((name) => [name, (): Attempt[] => [["a private payment route", () => ({ path: url(name), body: {} })]]])) as
  Record<"putPrivateReceivingKey" | "privatePayIn" | "submitPrivatePayIn" | "privateRelay" | "privateSwapQuote" | "privateSwap" | "privateAddressPrepare" | "privateAddress"
    | "privateAddressCallPrepare" | "privateAddressCall" | "privateAddressClosePrepare" | "privateAddressClose", () => Attempt[]>;

const ATTEMPTS: Record<(typeof REFUSED)[number], () => Attempt[]> = {
  submitAccountSignature: () => passkeySigned("submitAccountSignature", () => w.accountOperation.operationId, () => w.accountOperation.signingPayload),
  submitSignature: () => passkeySigned("submitSignature", () => w.operation.operationId, () => w.operation.signingPayload),
  consentOperation: () => passkeySigned("consentOperation", () => w.operation.operationId, () => w.operation.signingPayload),
  approveRecurringBuy: () => [["approval", () => ({ path: url("approveRecurringBuy", w.recurringBuy), body: { termsHash: "a".repeat(64), ...forged("AAAA")[1]! } })]],
  issueInvoice: () => [["issue of a draft", async () => {
    // Preparing is open to the session; signing is not.
    const prepared = await ask("invoiceSigningPayload", url("invoiceSigningPayload", draftInvoice), {});
    expect(prepared.statusCode, prepared.body).toBe(200);
    const { digest } = prepared.json() as { digest: string };
    const { credentialId, clientDataJSON, authenticatorData, signature } = forged(Buffer.from(digest, "hex").toString("base64url"))[1]!;
    return { path: url("issueInvoice", draftInvoice), body: { digest, assertion: { credentialId, clientDataJSON, authenticatorData, signature } } };
  }]],
  authorisePayment: () => [["authorisation", () => ({ path: url("authorisePayment", w.payment), body: { signatures: [{ address: Keypair.random().publicKey(), signedEntry: "AAAA" }] } })]],
  submitPayment: () => [["submit", () => ({ path: url("submitPayment", w.payment), body: {} })]],
  authoriseSwap: () => [["authorisation", () => ({ path: url("authoriseSwap", w.swap), body: { signatures: [{ address: Keypair.random().publicKey(), signedEntry: "AAAA" }] } })]],
  submitSwap: () => [["submit", () => ({ path: url("submitSwap", w.swap), body: {} })]],
  createAccountSend: () => [["a transfer of euros", () => ({ path: url("createAccountSend"), body: { payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "EURC", amountAtoms: "1" } })]],
  submitAccountSend: () => [["a signature", () => ({ path: url("submitAccountSend", w.accountSend), body: forged("AAAA")[1] })]],
  submitWalletSend: () => [["submit", () => ({ path: url("submitWalletSend", w.walletSend), body: { signedXdr: "AAAA" } })]],
  signDeparture: () => [0, 1].map((n): Attempt => [`signDeparture signed by another passkey (${n ? "under the member's credential" : "its own"})`,
    () => ({ path: url("signDeparture", w.departure), body: { operationId: w.departureOperation.operationId, signature: forged(w.departureOperation.signingPayload)[n]! } })]),
  passkeyVerify: () => (["OWNER", "RECOVERY"] as const).flatMap((role) => [false, true].map((approved): Attempt => [
    `a ${role} passkey ${approved ? "with a forged approval" : "with no approval"}`,
    async () => {
      const challenge = (await ask("passkeyChallenge", url("passkeyChallenge"), { role })).json() as { challengeId: string; publicKey: { challenge: string } };
      const credential = { type: "REGISTRATION", ...new SoftwareAuthenticator(ORIGIN).register(challenge.publicKey) };
      return { path: url("passkeyVerify"), body: { challengeId: challenge.challengeId, credential, ...(approved ? { approval: forged("AAAA")[1] } : {}) } };
    },
  ])),
  stepUpVerify: () => (["FIRST_PASSKEY", "LINK_EMAIL"] as const).map((action): Attempt => [`a confirmation of ${action}`, async () => {
    const made = (await ask("stepUpChallenge", url("stepUpChallenge"), { step: { action, target: action === "LINK_EMAIL" ? "thief@example.com" : "" } })).json() as
      { challengeId: string; publicKey: { challenge: string } };
    return { path: url("stepUpVerify"), body: { challengeId: made.challengeId, credential: { type: "ASSERTION", ...forged(made.publicKey.challenge)[1]! } } };
  }]),
  emailStart: () => [
    ["changing the address", () => ({ path: url("emailStart"), body: { purpose: "CHANGE", email: "thief@example.com" } })],
    ["linking another address", () => ({ path: url("emailStart"), body: { purpose: "LINK", email: "thief@example.com" } })],
    ...(["CHANGE_EMAIL", "LINK_WALLET", "FIRST_PASSKEY", "REMOVE_METHOD", "CLOSE_ACCOUNT"] as const).map((action): Attempt => [`an emailed code to confirm ${action}`,
      () => ({ path: url("emailStart"), body: { purpose: "STEP_UP", step: { action, target: action === "CHANGE_EMAIL" ? "thief@example.com" : action === "LINK_WALLET" ? Keypair.random().publicKey() : action === "REMOVE_METHOD" ? w.loginMethod : action === "CLOSE_ACCOUNT" ? "ERASE" : "" } } })]),
  ],
  walletLoginVerify: () => [["linking the thief's own wallet as a way in", async () => {
    const wallet = Keypair.random();
    const made = (await ask("walletLoginChallenge", url("walletLoginChallenge"), { purpose: "LINK", address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE })).json() as
      { challengeId: string; payload: string };
    const signature = Buffer.from(wallet.sign(sep53Hash(made.payload))).toString("base64");
    return { path: url("walletLoginVerify"), body: { challengeId: made.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature } };
  }]],
  submitWakePayment: () => passkeySigned("submitWakePayment", () => randomUUID(), () => "AAAA"),
  setPrivateMember: () => [["taking the member's place in a group with a key of one's own", () => {
    const thief = Keypair.random().publicKey();
    return { path: url("setPrivateMember"), body: { address: thief, signature: "ab".repeat(64) } };
  }]],
  claimPrivatePart: () => [["holding a private request", () => ({ path: url("claimPrivatePart", w.owedPrivately), body: { claim: randomUUID() } })]],
  sentPrivatePart: () => [["saying a private request was paid", () => ({ path: url("sentPrivatePart", w.owedPrivately), body: { claim: randomUUID() } })]],
  relayPrivateCall: () => [["sending a call signed by nobody", () => ({ path: url("relayPrivateCall"), body: { operationId: randomUUID(), entry: "AAAA" } })]],
  askClose: () => [["asking to close the account", () => ({ path: url("askClose"), body: { eraseMessages: true, understood: true, leftovers: [] } })]],
  removeLoginMethod: () => [["removing the member's login wallet", () => ({ path: url("removeLoginMethod", w.loginMethod), body: undefined })]],
  // Switched off here, as by default: apps/api/test/private.integration.test.ts refuses each with the feature on.
  ...privateAttempts,
  // O-A06: either would let a stolen mailbox point a business's money at an account of the thief's choosing.
  setBusinessRoles: () => [["giving a contact the wallet and owner roles", () => ({ path: url("setBusinessRoles", w.business), body: { personId: w.bob.id, roles: ["OWNER", "WALLET"] } })]],
  setBusinessReceiving: () => [["setting where the business is paid", async () => {
    // With nowhere set to be paid, setting it would show.
    await w.pool.query("UPDATE businesses SET receiving_kind = NULL, receiving_address = NULL, receiving_binding = NULL, receiving_by = NULL WHERE id = $1", [w.business]);
    return { path: url("setBusinessReceiving", w.business), body: {} };
  }]],
};

describe("an email session of a member with an account", () => {
  it("has every state-changing route that takes a session in exactly one list", () => {
    const all = (Object.entries(routes) as [RouteName, RouteDef][]).filter(([, r]) => r.method !== "GET" && r.auth !== "none").map(([n]) => n)
      // Signing up or in with a passkey starts from no session.
      .filter((n) => n !== "authChallenge" && n !== "authVerify");
    const listed = [...REFUSED, ...PREPARES, ...UNRELATED];
    expect(all.filter((n) => !(listed as RouteName[]).includes(n)), "a new route: say what an email session may do with it").toEqual([]);
    expect(listed.filter((n) => !(all as RouteName[]).includes(n))).toEqual([]);
    expect(listed.filter((n, i) => listed.indexOf(n) !== i)).toEqual([]);
  });

  it.each(REFUSED)("is refused by %s, and no row changes", async (name) => {
    for (const [what, make] of ATTEMPTS[name]()) {
      const { path, body } = await make();
      const before = await everything();
      const response = await ask(name, path, body);
      expect([what, response.statusCode >= 400 && response.statusCode < 500, response.body.includes('"INTERNAL"')]).toEqual([what, true, false]);
      expect(await everything(), what).toEqual(before);
    }
  });

  const BODIES: Partial<Record<RouteName, () => { id?: string; body: unknown }>> = {
    addRecovery: () => ({ body: { signerCredentialId: w.alice.passkey, addCredentialId: "b" } }),
    rotatePasskey: () => ({ body: { signerCredentialId: w.alice.passkey, oldCredentialId: "b", replacementCredentialId: "c" } }),
    passkeyChallenge: () => ({ body: { role: "OWNER" } }),
    stepUpChallenge: () => ({ body: { step: { action: "FIRST_PASSKEY", target: "" } } }),
    walletLoginChallenge: () => ({ body: { purpose: "LINK", address: Keypair.random().publicKey(), method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE } }),
    activateMandate: () => ({ id: w.activeMandate, body: {} }),
    approveMandate: () => ({ id: w.draftMandate, body: {} }),
    proposeMandate: () => ({ id: w.draftMandate, body: {} }),
    compileMandate: () => ({ body: { approvalWindowSeconds: 3600, durationSeconds: 86400 } }),
    fundingOperation: () => ({ id: w.referenced, body: {} }),
    fundingCancellation: () => ({ id: w.referenced, body: {} }),
    repayDebt: () => ({ body: { pool: POOL, amountAtoms: "1", fromWallet: true } }),
    createDepositIntent: () => ({ body: { route: "NATIVE", amountAtoms: "20000000" } }),
    fundingBurn: () => ({ id: w.cctp, body: {} }),
    fundingSource: () => ({ id: w.cctp, body: { txHash: `0x${"ab".repeat(32)}` } }),
    redeem: () => ({ body: { shares: "1", minOutAtoms: "1", deadlineSeconds: 600 } }),
    redeemInKind: () => ({ body: { shares: "1", minBaseAtoms: "0", receipts: [], forfeit: [] } }),
    proposeRecurringBuy: () => ({ body: { venue: `C${"A".repeat(55)}`, amountPerPurchaseAtoms: "1", periodSecs: 3600, purchases: 1, budgetAtoms: "1", maxSlippageBps: 50, endsAt: 4_000_000_000 } }),
    stopRecurringBuy: () => ({ id: w.recurringBuy, body: {} }),
    createPayment: () => ({ body: { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: w.bob.id }, asset: "USDC", amountAtoms: "1", feeMode: "USDC", maxFeeAtoms: "10000000" } }),
    quotePayment: () => ({ id: w.payment, body: {} }),
    paymentSigningPayload: () => ({ id: w.payment, body: {} }),
    payPaymentRequest: () => ({ id: w.paymentRequest, body: { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "10000000" } }),
    createSwap: () => ({ body: { sell: "XLM", amountAtoms: "10000000", slippageBps: 50, feeAsset: "XLM", maxFeeAtoms: "10000000" } }),
    swapSigningPayload: () => ({ id: w.swap, body: {} }),
    createWalletSend: () => ({ body: { walletId: w.heldWallet, payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "XLM", amountAtoms: "1" } }),
    invoiceSigningPayload: () => ({ id: draftInvoice, body: {} }),
    payCheckout: () => ({ body: { checkoutToken: "A".repeat(43), source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "1" } }),
    quoteArrival: () => ({ body: { kind: "PERSONAL", sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: "1000000", maxFeeAtoms: "0" } }),
    arrivalBurn: () => ({ id: w.arrival, body: {} }),
    arrivalSource: () => ({ id: w.arrival, body: { txHash: `0x${"cd".repeat(32)}` } }),
    proposeAssetTerms: () => ({ body: { memberIds: [w.alice.id], limits: {}, pools: [], periodSeconds: 86400, approvalDays: 8, expiresDays: 30 } }),
    createAssetGroup: () => ({ body: { mode: "USDC_ONLY" } }),
    assetDeposit: () => ({ body: { kind: "ONE", asset: "USDC", amountAtoms: "1", minSharesAtoms: "1", allowPriced: false } }),
    assetExit: () => ({ body: { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] } }),
    assetWithdraw: () => ({ body: { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 600 } }),
    assetUnwind: () => ({ body: { pool: POOL, asset: "USDC" } }),
    assetPayOut: () => ({ body: { holder: POOL } }),
    preparePrivateCall: () => ({ body: { action: "pause" } }),
    wakeWallet: () => ({ id: w.operation.operationId, body: {} }),
    submitWakeWallet: () => ({ id: w.operation.operationId, body: { transaction: "AAAA" } }),
    wakePayment: () => ({ id: w.operation.operationId, body: {} }),
    createDeparture: () => ({ body: { domain: ARC.domain, recipient: `0x${"11".repeat(20)}`, amountAtoms: "10000000" } }),
    prepareDeparture: () => ({ id: w.departure, body: {} }),
    groupArrival: () => ({ id: w.groupId, body: { sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: "10000000", minSharesAtoms: "10000" } }),
    createGoal: () => ({ body: { title: "Boat", note: "", asset: "USDC", targetAtoms: "1000000", deadline: 2_000_000_000, payee: { type: "ADDRESS", address: POOL } } }),
    giveToGoal: () => ({ body: { amountAtoms: "1" } }),
    giveToGoalFromVault: () => ({ body: { amountAtoms: "1", sharesAtoms: "1", minUsdcAtoms: "1", minXlmAtoms: "0" } }),
    takeBackFromGoal: () => ({ body: { amountAtoms: "1" } }),
  };

  it("changes no key, way in, address or money through any route that only prepares", async () => {
    for (const name of PREPARES) {
      const route = routes[name] as RouteDef;
      const { id, body } = BODIES[name]?.() ?? { body: {} };
      if (route.body) expect([name, route.body.safeParse(body).success]).toEqual([name, true]);
      const before = await guarded();
      const response = await ask(name, url(name, id), body);
      expect([name, response.body.includes('"INTERNAL"')]).toEqual([name, false]);
      expect(await guarded(), name).toEqual(before);
    }
  });

  // Last, since it changes the account: the refusals above were for want of this signature.
  it("goes through when the member's own passkey signs the very operation that was refused", async () => {
    const before = w.chain.sent.length;
    const response = await call(w.app, w.alice, "POST", url("submitAccountSignature", w.accountOperation.operationId), w.alice.device.get(w.alice.passkey, w.accountOperation.signingPayload));
    expect(response.statusCode, response.body).toBe(200);
    expect(w.chain.sent.length).toBeGreaterThan(before);
  });
});
