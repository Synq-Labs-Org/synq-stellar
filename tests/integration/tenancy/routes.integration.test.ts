/**
 * Every route in the API's route table, against every caller who must be kept out. A route without an entry in SPEC
 * fails, and so does a route the server registers outside the table.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, cookieOf, createSession, ORIGIN, sha256, type Actor } from "../../../apps/api/test/support.ts";
import { routes, type RouteDef } from "../../../packages/schemas/src/index.ts";
import { ARC } from "../../../plugins/cctp/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { sep53Hash } from "../../../packages/identity/src/index.ts";
import { XLM } from "../../../packages/registry/src/index.ts";
import { openStream } from "./client.ts";
import { CANARY, createWorld, observed, POOL, type World } from "./world.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

/**
 * public: no session. own: the caller's own data. group: `:id` is a group. resource: `:id` belongs to a group or to one
 * user. invite: the retired group link. link: a personal invite link, which anyone holding it may open. person: names
 * another member, whom any member may look at or block.
 */
type Kind = "public" | "own" | "group" | "resource" | "invite" | "link" | "person";
interface Spec {
  kind: Kind;
  /** A valid body, so that a refusal cannot come from validation. */
  body?: unknown;
  /** resource only: the protected ID, and one of the same shape that does not exist. */
  real?: (w: World) => string;
  missing?: () => string;
  /** resource only: the refusal, where the ID is a group's and the answer is a group refusal. */
  refusal?: [number, string];
  /** resource only: the second ID in a path that names two. */
  second?: (w: World) => string;
}

const signature = () => ({ credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" });
const passkey = { type: "REGISTRATION", credentialId: "a", clientDataJSON: "a", attestationObject: "a" };

const privateSpend = () => ({
  proof: { a: "ab".repeat(96), b: "ab".repeat(192), c: "ab".repeat(96) }, inputs: Array<string>(7).fill("11".repeat(32)),
  side: { recipient: null, relayer: null, fee: "0", deadline: 1_000, sealed: ["ab".repeat(176), "ab".repeat(176)], requireLeaf: null },
});

const invoiceDraft = { title: "mine", assetId: XLM.id, amountAtoms: "1" };
const unknownToken = "A".repeat(43);
const ofBusiness = { kind: "resource", real: (w: World) => w.business, missing: randomUUID } as const;
const ofInvoice = { kind: "resource", real: (w: World) => w.invoice, missing: randomUUID } as const;

const SPEC: Record<string, Spec> = {
  createBusiness: { kind: "own", body: { name: "mine" } },
  listBusinesses: { kind: "own" },
  business: ofBusiness,
  setBusinessRoles: { ...ofBusiness, body: { personId: randomUUID(), roles: ["VIEWER"] } },
  setBusinessReceiving: { ...ofBusiness, body: {} },
  businessAudit: ofBusiness,
  createInvoice: { ...ofBusiness, body: invoiceDraft },
  listInvoices: ofBusiness,
  exportInvoices: ofBusiness,
  invoice: ofInvoice,
  refreshInvoice: { ...ofInvoice, body: {} },
  invoiceSigningPayload: { ...ofInvoice, body: {} },
  issueInvoice: { ...ofInvoice, body: { digest: "ab".repeat(32), assertion: signature() } },
  voidInvoice: { ...ofInvoice, body: {} },
  reviseInvoice: { ...ofInvoice, body: invoiceDraft },
  createInvoiceLink: { ...ofInvoice, body: {} },
  releaseInvoiceHold: { ...ofInvoice, body: {} },
  revokeInvoiceLink: { ...ofInvoice, body: {}, second: (w) => w.invoiceLink },
  attachInvoicePayment: { ...ofInvoice, body: { txHash: "ab".repeat(32) } },
  resolveInvoicePayment: { ...ofInvoice, body: { action: "KEEP" }, second: (w) => w.invoicePayment },
  // A checkout link is for whoever holds it: these are asked with a token nobody was given, and the invoice tests with real ones.
  checkout: { kind: "public", body: { checkoutToken: unknownToken } },
  payCheckout: { kind: "own", body: { checkoutToken: unknownToken, source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "1" } },
  guestPayCheckout: { kind: "public", body: { checkoutToken: unknownToken, from: Keypair.random().publicKey(), attemptKey: unknownToken } },
  guestSubmitCheckout: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken, signedXdr: "AAAA" } },
  guestCheckoutStatus: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken } },
  guestLatestArrival: { kind: "public", body: { checkoutToken: unknownToken } },
  guestArrivalQuote: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken, sourceDomain: 26, sourceToken: `0x${"ab".repeat(20)}`, refundAddress: Keypair.random().publicKey() } },
  guestArrivalBurn: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken, id: "cd".repeat(32) } },
  guestArrivalSource: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken, id: "cd".repeat(32), txHash: `0x${"cd".repeat(32)}` } },
  guestArrival: { kind: "public", body: { checkoutToken: unknownToken, attemptKey: unknownToken, id: "cd".repeat(32) } },

  authChallenge: { kind: "public", body: { purpose: "LOGIN" } },
  authVerify: { kind: "public", body: { challengeId: randomUUID(), credential: { type: "ASSERTION", credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" } } },
  signInOptions: { kind: "public" },
  // Asked for a session of their own, or with none; what each does with one is tested with the sign-in service.
  emailStart: { kind: "public", body: { purpose: "SIGN_IN", email: "nobody@example.com" } },
  emailResend: { kind: "public", body: { challengeId: randomUUID() } },
  emailVerify: { kind: "public", body: { challengeId: randomUUID(), code: "000000" } },
  walletLoginChallenge: { kind: "public", body: { purpose: "SIGN_IN", address: Keypair.random().publicKey(), method: "SEP53_MESSAGE", networkPassphrase: "Test SDF Network ; September 2015" } },
  walletLoginVerify: { kind: "public", body: { challengeId: randomUUID(), networkPassphrase: "Test SDF Network ; September 2015", signature: "AAAA" } },
  stepUpChallenge: { kind: "own", body: { step: { action: "FIRST_PASSKEY", target: "" } } },
  stepUpVerify: { kind: "own", body: { challengeId: randomUUID(), credential: { type: "ASSERTION", ...signature() } } },
  completeProfile: { kind: "own", body: { username: "someone_new", displayName: "Someone" } },
  loginMethods: { kind: "own" },
  removeLoginMethod: { kind: "resource", body: {}, real: (w) => w.loginMethod, missing: randomUUID },
  mySessions: { kind: "own" },
  endSession: { kind: "resource", body: {}, real: (w) => w.session, missing: randomUUID },
  logoutEverywhere: { kind: "own", body: {} },
  healthz: { kind: "public" },
  readyz: { kind: "public" },

  authSession: { kind: "own" },
  authLogout: { kind: "own", body: {} },
  account: { kind: "own" },
  acknowledgeEarlier: { kind: "own", body: { earlier: `pause.${"a".repeat(40)}` } },
  passkeys: { kind: "own" },
  deployAccount: { kind: "own", body: {} },
  passkeyChallenge: { kind: "own", body: { role: "OWNER" } },
  passkeyVerify: { kind: "own", body: { challengeId: randomUUID(), credential: passkey } },
  addRecovery: { kind: "own", body: { signerCredentialId: "a", addCredentialId: "b" } },
  rotatePasskey: { kind: "own", body: { signerCredentialId: "a", oldCredentialId: "b", replacementCredentialId: "c" } },
  listGroups: { kind: "own" },
  goalsHeld: { kind: "own" },
  createGroup: { kind: "own", body: { name: "mine" } },
  setGroupHolds: { kind: "group", body: { holds: "XLM_ONLY" } },
  capabilities: { kind: "own" },
  openIntents: { kind: "own" },
  listPayments: { kind: "own" },
  createPayment: { kind: "own", body: { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "USDC", amountAtoms: "1", feeMode: "USDC", maxFeeAtoms: "1" } },
  payment: { kind: "resource", real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  quotePayment: { kind: "resource", body: {}, real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  paymentSigningPayload: { kind: "resource", body: {}, real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  authorisePayment: { kind: "resource", body: { signatures: [{ address: Keypair.random().publicKey(), signedEntry: "AAAA" }] }, real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  submitPayment: { kind: "resource", body: {}, real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  cancelPayment: { kind: "resource", body: {}, real: (w) => w.payment, missing: () => sha256(randomUUID()) },
  swapAvailability: { kind: "own" },
  listSwaps: { kind: "own" },
  createSwap: { kind: "own", body: { sell: "XLM", amountAtoms: "10000000", slippageBps: 50, feeAsset: "XLM", maxFeeAtoms: "10000000" } },
  swap: { kind: "resource", real: (w) => w.swap, missing: () => sha256(randomUUID()) },
  swapSigningPayload: { kind: "resource", body: {}, real: (w) => w.swap, missing: () => sha256(randomUUID()) },
  authoriseSwap: { kind: "resource", body: { signatures: [{ address: Keypair.random().publicKey(), signedEntry: "AAAA" }] }, real: (w) => w.swap, missing: () => sha256(randomUUID()) },
  submitSwap: { kind: "resource", body: {}, real: (w) => w.swap, missing: () => sha256(randomUUID()) },
  cancelSwap: { kind: "resource", body: {}, real: (w) => w.swap, missing: () => sha256(randomUUID()) },
  createPaymentRequest: { kind: "person", body: { assetId: "XLM", amountAtoms: "1" } },
  listPaymentRequests: { kind: "own" },
  paymentRequest: { kind: "resource", real: (w) => w.paymentRequest, missing: randomUUID },
  payPaymentRequest: { kind: "resource", body: { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "1" }, real: (w) => w.paymentRequest, missing: randomUUID },
  abandonPaymentRequest: { kind: "resource", body: {}, real: (w) => w.paymentRequest, missing: randomUUID },
  declinePaymentRequest: { kind: "resource", body: {}, real: (w) => w.paymentRequest, missing: randomUUID },
  cancelPaymentRequest: { kind: "resource", body: {}, real: (w) => w.askedRequest, missing: randomUUID },
  createBill: {
    kind: "own",
    body: { private: false, context: { kind: "direct", personId: randomUUID() }, assetId: XLM.id, totalAtoms: "1", ownAtoms: "0", title: "mine", parts: [{ label: "Sam", amountAtoms: "1" }] },
  },
  listBills: { kind: "own" },
  groupBills: { kind: "group" },
  chatBills: { kind: "resource", real: (w) => w.chatId, missing: randomUUID },
  bill: { kind: "resource", real: (w) => w.bill, missing: randomUUID },
  billPartPaidOutside: { kind: "resource", body: {}, real: (w) => w.outsidePart, missing: randomUUID },
  cancelBillPart: { kind: "resource", body: {}, real: (w) => w.outsidePart, missing: randomUUID },
  declineBillPart: { kind: "resource", body: {}, real: (w) => w.askedPart, missing: randomUUID },
  remindBillPart: { kind: "resource", body: {}, real: (w) => w.billPart, missing: randomUUID },
  newPayLink: { kind: "resource", body: {}, real: (w) => w.outsidePart, missing: randomUUID },
  revokePayLink: { kind: "resource", body: {}, real: (w) => w.outsidePart, missing: randomUUID },
  claimPrivatePart: { kind: "resource", body: { claim: randomUUID() }, real: (w) => w.owedPrivately, missing: randomUUID },
  sentPrivatePart: { kind: "resource", body: { claim: randomUUID() }, real: (w) => w.owedPrivately, missing: randomUUID },
  privatePartReceived: { kind: "resource", body: {}, real: (w) => w.askedPrivately, missing: randomUUID },
  proofPool: { kind: "public" },
  payLink: { kind: "public", body: { linkToken: unknownToken } },
  payLinkPrepare: { kind: "public", body: { linkToken: unknownToken, from: Keypair.random().publicKey(), attemptKey: unknownToken } },
  payLinkSubmit: { kind: "public", body: { linkToken: unknownToken, attemptKey: unknownToken, signedXdr: "AAAA" } },
  payLinkStatus: { kind: "public", body: { linkToken: unknownToken, attemptKey: unknownToken } },
  listReceipts: { kind: "own" },
  exportReceipts: { kind: "own" },
  receipt: { kind: "resource", real: (w) => w.receipt, missing: randomUUID },
  paymentNotices: { kind: "own" },
  readPaymentNotice: { kind: "resource", body: {}, real: (w) => w.notice, missing: randomUUID },
  chatCards: { kind: "resource", real: (w) => w.chatId, missing: randomUUID },
  myBalances: { kind: "own" },
  receiveAddress: { kind: "own" },
  activationQuote: { kind: "own" },
  activateAccount: { kind: "own", body: {} },
  assetRegistry: { kind: "own" },
  myWallets: { kind: "own" },
  walletChallenge: { kind: "own", body: { address: Keypair.random().publicKey(), method: "SEP53_MESSAGE", networkPassphrase: "Test SDF Network ; September 2015" } },
  walletVerify: { kind: "own", body: { challengeId: randomUUID(), networkPassphrase: "Test SDF Network ; September 2015", signature: "a" } },
  removeWallet: { kind: "resource", body: {}, real: (w) => w.linkedWallet, missing: randomUUID },
  walletSpendable: { kind: "resource", real: (w) => w.heldWallet, missing: randomUUID },
  createWalletSend: { kind: "own", body: { walletId: randomUUID(), payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "XLM", amountAtoms: "1" } },
  walletSend: { kind: "resource", real: (w) => w.walletSend, missing: () => sha256(randomUUID()) },
  submitWalletSend: { kind: "resource", body: { signedXdr: "AAAA" }, real: (w) => w.walletSend, missing: () => sha256(randomUUID()) },
  cancelWalletSend: { kind: "resource", body: {}, real: (w) => w.walletSend, missing: () => sha256(randomUUID()) },

  createAccountSend: { kind: "own", body: { payee: { type: "ADDRESS", address: Keypair.random().publicKey() }, asset: "EURC", amountAtoms: "1" } },
  accountSend: { kind: "resource", real: (w) => w.accountSend, missing: randomUUID },
  submitAccountSend: { kind: "resource", body: signature(), real: (w) => w.accountSend, missing: randomUUID },
  myDepartures: { kind: "own" },
  createDeparture: { kind: "own", body: { domain: ARC.domain, recipient: `0x${"11".repeat(20)}`, amountAtoms: "10000000" } },
  departure: { kind: "resource", real: (w) => w.departure, missing: () => sha256(randomUUID()) },
  prepareDeparture: { kind: "resource", body: {}, real: (w) => w.departureSent, missing: () => sha256(randomUUID()) },
  signDeparture: { kind: "resource", body: { operationId: randomUUID(), signature: signature() }, real: (w) => w.departure, missing: () => sha256(randomUUID()) },

  getGroup: { kind: "group" },
  inviteToGroup: { kind: "group", body: { personId: randomUUID() } },
  withdrawInvitation: { kind: "group", body: {} },
  createInvite: { kind: "group", body: {} },
  revokeInvite: { kind: "group" },
  listMessages: { kind: "group" },
  postMessage: { kind: "group", body: { text: "hi" } },
  removeMember: { kind: "group", body: {} },
  checkLeave: { kind: "group" },
  // Not group routes: somebody who has left may repeat a leave, and erase what they wrote. The answer is still a group's.
  leaveGroup: { kind: "resource", body: {}, real: (w) => w.groupId, missing: randomUUID, refusal: [403, "GROUP_NOT_FOUND"] },
  eraseMessage: { kind: "resource", body: {}, real: (w) => w.groupId, missing: randomUUID, second: (w) => w.message.id as string },
  eraseChatMessage: { kind: "resource", body: {}, real: (w) => w.chatId, missing: randomUUID, second: (w) => w.chatMessage },
  events: { kind: "group" },
  getPreferences: { kind: "group" },
  extractPreferences: { kind: "group", body: {} },
  confirmPreferences: { kind: "group", body: { revision: 1 } },
  market: { kind: "group" },
  strategies: { kind: "group" },
  proposal: { kind: "group" },
  listMandates: { kind: "group" },
  compileMandate: { kind: "group", body: { approvalWindowSeconds: 3600, durationSeconds: 86400 } },
  createDepositIntent: { kind: "group", body: { route: "NATIVE", amountAtoms: "1", minSharesAtoms: "1" } },
  vault: { kind: "group" },
  vaultShares: { kind: "group" },
  redeem: { kind: "group", body: { shares: "1", minOutAtoms: "1", deadlineSeconds: 600 } },
  pause: { kind: "group", body: {} },
  revokeAgent: { kind: "group", body: {} },

  groupDeployment: { kind: "group" },
  deployGroup: { kind: "group", body: {} },
  runAgent: { kind: "group", body: {} },
  agentRuns: { kind: "group" },

  submitAccountSignature: { kind: "resource", body: signature(), real: (w) => w.accountOperation.operationId, missing: randomUUID },
  approveMandate: { kind: "resource", body: {}, real: (w) => w.draftMandate, missing: () => sha256(randomUUID()) },
  proposeMandate: { kind: "resource", body: {}, real: (w) => w.draftMandate, missing: () => sha256(randomUUID()) },
  activateMandate: { kind: "resource", body: {}, real: (w) => w.activeMandate, missing: () => sha256(randomUUID()) },
  submitSignature: { kind: "resource", body: signature(), real: (w) => w.operation.operationId, missing: randomUUID },
  funding: { kind: "resource", real: (w) => w.referenced, missing: () => sha256(randomUUID()) },
  fundingOperation: { kind: "resource", body: {}, real: (w) => w.referenced, missing: () => sha256(randomUUID()) },
  fundingCancellation: { kind: "resource", body: {}, real: (w) => w.referenced, missing: () => sha256(randomUUID()) },
  fundingBurn: { kind: "resource", body: {}, real: (w) => w.cctp, missing: () => sha256(randomUUID()) },
  fundingSource: { kind: "resource", body: { txHash: `0x${"ab".repeat(32)}` }, real: (w) => w.cctp, missing: () => sha256(randomUUID()) },
  repayDebt: {
    kind: "resource", body: { pool: POOL, amountAtoms: "1", fromWallet: true }, real: (w) => w.groupId, missing: randomUUID,
    refusal: [403, "GROUP_NOT_FOUND"],
  },
  execution: { kind: "resource", real: (w) => w.executionId, missing: randomUUID },
  redemptions: { kind: "group" },
  redemptionUnwind: { kind: "group", body: {} },
  redemptionCancel: { kind: "group", body: {} },
  inKind: { kind: "group" },
  redeemInKind: { kind: "group", body: { shares: "1", minBaseAtoms: "0", receipts: [], forfeit: [] } },
  // The member's own operation here is not a consent, so it is refused as such; nobody else learns it exists.
  consentOperation: { kind: "resource", body: signature(), real: (w) => w.operation.operationId, missing: randomUUID },

  recurringBuys: { kind: "group" },
  proposeRecurringBuy: { kind: "group", body: {
    venue: `C${"A".repeat(55)}`, amountPerPurchaseAtoms: "1", periodSecs: 3600, purchases: 1, budgetAtoms: "1", maxSlippageBps: 50, endsAt: 4_000_000_000 } },
  approveRecurringBuy: { kind: "resource", body: { termsHash: "a".repeat(64), ...signature() }, real: (w) => w.recurringBuy, missing: randomUUID },
  stopRecurringBuy: { kind: "resource", body: {}, real: (w) => w.recurringBuy, missing: randomUUID },

  // The pair flags are off, so a quote is answered and refused.
  quoteArrival: { kind: "own", body: { kind: "PERSONAL", sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: "1000000", maxFeeAtoms: "0" } },
  arrivalBurn: { kind: "resource", body: {}, real: (w) => w.arrival, missing: () => sha256(randomUUID()) },
  arrivalSource: { kind: "resource", body: { txHash: `0x${"cd".repeat(32)}` }, real: (w) => w.arrival, missing: () => sha256(randomUUID()) },
  arrival: { kind: "resource", real: (w) => w.arrival, missing: () => sha256(randomUUID()) },
  myArrivals: { kind: "own" },
  latestArrival: { kind: "own", body: { checkoutToken: unknownToken } },
  assetHeld: { kind: "own" },
  walletGroupMoves: { kind: "own" },
  assetGroup: { kind: "group" },
  createAssetGroup: { kind: "group", body: { mode: "USDC_ONLY" } },
  assetTerms: { kind: "group" },
  proposeAssetTerms: { kind: "group", body: { memberIds: [randomUUID()], limits: {}, pools: [], periodSeconds: 86400, approvalDays: 8, expiresDays: 30 } },
  approveAssetTerms: { kind: "group", body: {} },
  assetDiscardTerms: { kind: "group", body: {} },
  setPrivateMember: { kind: "group", body: { address: Keypair.random().publicKey(), signature: "ab".repeat(64) } },
  preparePrivateCall: { kind: "group", body: { action: "pause" } },
  relayPrivateCall: { kind: "group", body: { operationId: randomUUID(), entry: "AAAA" } },
  activateAssetTerms: { kind: "group", body: {} },
  assetBalances: { kind: "group" },
  assetHolders: { kind: "group" },
  assetPoolFacts: { kind: "group" },
  assetReviewedPools: { kind: "group" },
  assetSplitDraft: { kind: "group" },
  assetDepositPreview: { kind: "group" },
  groupArrival: { kind: "group", body: { sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: "10000000", minSharesAtoms: "10000" } },
  assetDeposit: { kind: "group", body: { kind: "ONE", asset: "USDC", amountAtoms: "1", minSharesAtoms: "1", allowPriced: false } },
  assetExitPreview: { kind: "group" },
  assetExit: { kind: "group", body: { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] } },
  assetWithdrawals: { kind: "group" },
  assetWithdraw: { kind: "group", body: { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 600 } },
  assetUnwind: { kind: "group", body: { pool: POOL, asset: "USDC" } },
  assetCancel: { kind: "group", body: {} },
  assetPayOut: { kind: "group", body: { holder: POOL } },
  assetPause: { kind: "group", body: {} },
  exitCheck: { kind: "group" },
  askExitCheck: { kind: "group", body: {} },
  operationExecution: { kind: "resource", real: (w) => w.sentOperation, missing: randomUUID },
  wakeQuote: { kind: "resource", real: (w) => w.operation.operationId, missing: randomUUID },
  wakeWallet: { kind: "resource", body: {}, real: (w) => w.operation.operationId, missing: randomUUID },
  submitWakeWallet: { kind: "resource", body: { transaction: "AAAA" }, real: (w) => w.operation.operationId, missing: randomUUID },
  wakePayment: { kind: "resource", body: {}, real: (w) => w.operation.operationId, missing: randomUUID },
  submitWakePayment: { kind: "resource", body: signature(), real: (w) => w.wakePayment, missing: randomUUID },
  alertSettings: { kind: "own" },
  saveAlertPreferences: { kind: "own", body: { money: true, votes: true, goals: true, messages: false } },
  addAlertDevice: { kind: "own", body: { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: "B".repeat(87), auth: "A".repeat(22) } },
  removeAlertDevice: { kind: "own", body: { endpoint: "https://fcm.googleapis.com/fcm/send/x" } },
  testAlert: { kind: "own", body: {} },
  assetRevokeAgent: { kind: "group", body: {} },
  goals: { kind: "group" },
  createGoal: { kind: "group", body: { title: "Boat", note: "", asset: "USDC", targetAtoms: "1000000", deadline: 2_000_000_000, payee: { type: "ADDRESS", address: POOL } } },
  goal: { kind: "resource", real: (w) => w.goal, missing: () => sha256(randomUUID()) },
  giveToGoal: { kind: "resource", body: { amountAtoms: "1" }, real: (w) => w.goal, missing: () => sha256(randomUUID()) },
  giveToGoalFromVault: { kind: "resource", body: { amountAtoms: "1", sharesAtoms: "1", minUsdcAtoms: "1", minXlmAtoms: "0" }, real: (w) => w.goal, missing: () => sha256(randomUUID()) },
  takeBackFromGoal: { kind: "resource", body: { amountAtoms: "1" }, real: (w) => w.goal, missing: () => sha256(randomUUID()) },
  declineGoal: { kind: "resource", body: {}, real: (w) => w.goal, missing: () => sha256(randomUUID()) },
  cancelGoal: { kind: "resource", body: {}, real: (w) => w.goal, missing: () => sha256(randomUUID()) },

  acceptInvite: { kind: "invite", body: {} },

  usernameCheck: { kind: "public" },
  me: { kind: "own" },
  setUsername: { kind: "own", body: { username: "someone_new" } },
  setPhoto: { kind: "own", body: { image: "AAAA" } },
  removePhoto: { kind: "own" },
  closingStatus: { kind: "own" },
  closingCheck: { kind: "own" },
  askClose: { kind: "own", body: { eraseMessages: false, understood: true, leftovers: [] } },
  keepAccount: { kind: "own", body: {} },
  findPerson: { kind: "own" },
  people: { kind: "own" },
  peopleEvents: { kind: "own" },
  sendRequest: { kind: "own", body: { personId: randomUUID() } },
  inviteLink: { kind: "own" },
  createInviteLink: { kind: "own", body: {} },
  revokeInviteLink: { kind: "own" },

  privateConfig: { kind: "own" },
  privateNotes: { kind: "own" },
  myPrivateReceivingKey: { kind: "own" },
  putPrivateReceivingKey: { kind: "own", body: { owner: "11".repeat(32), viewPublic: "22".repeat(32), proof: { kind: "PASSKEY", ...signature() } } },
  contactPrivateReceivingKey: { kind: "person" },
  privatePayIn: { kind: "own", body: { asset: 1, amountAtoms: "1", oc: "11".repeat(32), sealed: "ab".repeat(176) } },
  submitPrivatePayIn: { kind: "own", body: { operationId: randomUUID(), ...signature() } },
  privateRelay: { kind: "own", body: { kind: "TRANSACT", pool: XLM.contract, spend: privateSpend() } },
  privateSwapQuote: { kind: "own", body: { giveAsset: 1, giveAtoms: "10", getAsset: 2, oc: "11".repeat(32), sealed: "ab".repeat(176) } },
  privateSwap: { kind: "own", body: { quoteId: randomUUID(), pool: XLM.contract, spend: privateSpend() } },
  privateAddressPrepare: { kind: "own", body: { publicKey: Keypair.random().publicKey(), dollar: false } },
  privateAddress: { kind: "own", body: { publicKey: Keypair.random().publicKey(), dollar: false, sequence: "1", maxTime: 2_000_000_000, signature: "ab".repeat(64) } },
  privateAddressCallPrepare: { kind: "own", body: { publicKey: Keypair.random().publicKey(), call: { kind: "LEND", asset: 1, amountAtoms: "1" } } },
  privateAddressCall: { kind: "own", body: { publicKey: Keypair.random().publicKey(), call: { kind: "WITHDRAW", asset: 1, amountAtoms: null }, entry: "AAAA" } },
  privateAddressClosePrepare: { kind: "own", body: { publicKey: Keypair.random().publicKey(), dollar: false } },
  privateAddressClose: { kind: "own", body: { publicKey: Keypair.random().publicKey(), dollar: false, sequence: "1", maxTime: 2_000_000_000, signature: "ab".repeat(64) } },
  privateNotice: { kind: "own", body: { personId: randomUUID() } },

  userPhoto: { kind: "person" },
  removeContact: { kind: "person" },
  blockUser: { kind: "person", body: {} },
  unblockUser: { kind: "person" },
  openInviteLink: { kind: "link" },
  requestByInviteLink: { kind: "link", body: {} },

  acceptRequest: { kind: "resource", body: {}, real: (w) => w.requests.accept, missing: randomUUID },
  declineRequest: { kind: "resource", body: {}, real: (w) => w.requests.decline, missing: randomUUID },
  blockRequest: { kind: "resource", body: {}, real: (w) => w.requests.block, missing: randomUUID },
  cancelContactRequest: { kind: "resource", body: {}, real: (w) => w.requests.cancel, missing: randomUUID },
  chatMessages: { kind: "resource", real: (w) => w.chatId, missing: randomUUID },
  postChatMessage: { kind: "resource", body: { text: "hi" }, real: (w) => w.chatId, missing: randomUUID },
  readChat: { kind: "resource", body: { seq: "1" }, real: (w) => w.chatId, missing: randomUUID },
  acceptGroupInvitation: { kind: "resource", body: {}, real: (w) => w.invitations.accept, missing: randomUUID },
  declineGroupInvitation: { kind: "resource", body: {}, real: (w) => w.invitations.decline, missing: randomUUID },
};

const table = Object.entries(routes) as [string, RouteDef][];
let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.close(); });

const urlOf = (route: RouteDef, id: string, second: string = randomUUID()): string =>
  route.path.replace(":linkId", second).replace(":paymentId", second).replace(":requestId", route.path.includes("/asset-vault/") ? "a".repeat(64) : "1").replace(":hash", "a".repeat(64)).replace(":userId", route.group ? second : id).replace(":messageId", second).replace(":name", "nobody").replace(":id", id)
    .replace(":invitationId", second).replace(":inviteId", second).replace(":token", second);

const send = (actor: Actor | null, route: RouteDef, url: string, body: unknown, headers: Record<string, string> = {}) =>
  call(w.app, actor, route.method, url, route.method === "POST" ? body : undefined, headers);

/** The same request asked several ways: as is, and with things that are checked after the caller's right to ask. */
const VARIANTS: [string, (body: unknown) => unknown, string, Record<string, string>][] = [
  ["plain", (b) => b, "", {}],
  ["junk body", () => ({ junk: true }), "", {}],
  ["junk query", (b) => b, "?nope=1", {}],
  ["bad idempotency key", (b) => b, "", { "idempotency-key": "x" }],
  ["event stream", (b) => b, "", { accept: "text/event-stream", "last-event-id": "0" }],
];

describe("route table coverage", () => {
  it("has an isolation entry for every route and none left over", () => {
    expect(Object.keys(SPEC).sort()).toEqual(table.map(([name]) => name).sort());
  });

  it("classifies each route the way the route table flags it", () => {
    for (const [name, route] of table) {
      const kind = SPEC[name]?.kind;
      const either = ["openInviteLink", "emailStart", "emailResend", "emailVerify", "walletLoginChallenge", "walletLoginVerify"];
      expect([name, kind === "public"]).toEqual([name, route.auth === "none" || (route.auth === "optional" && name !== "openInviteLink")]);
      expect([name, kind === "group"]).toEqual([name, route.group === true]);
      // Only a personal invite link and signing in work with or without a session.
      expect([name, route.auth === "optional"]).toEqual([name, either.includes(name)]);
      if (route.auth === "session" && !route.group) {
        const expected = route.path.includes(":token") ? [route.path.startsWith("/v1/invites/") ? "invite" : "link"]
          : route.path.includes(":userId") || route.path === "/v1/users/:id/photo" ? ["person"] : route.path.includes(":id") ? ["resource"] : ["own"];
        expect([name, kind]).toEqual([name, ...expected]);
      }
    }
  });

  it("registers no route outside the table, apart from the API description and the Resend webhook", () => {
    const expected = table.map(([, r]) => `${r.method} ${r.path}`).concat("GET /v1/openapi.json");
    const extra = w.registered.filter((r) => !expected.includes(r));
    expect(extra.every((r) => r === "POST /v1/webhooks/resend")).toBe(true);
    expect([...w.registered].filter((r) => r !== "POST /v1/webhooks/resend").sort()).toEqual(expected.sort());
  });

  // Read from the running server, so that a parameter of another name cannot pass as the caller's own data.
  it("probes every registered route that names a resource in its path as scoped to a group or an owner", () => {
    const scoped = w.registered.filter((r) => r.includes("/:"));
    expect(scoped.length).toBeGreaterThan(20);
    for (const registered of scoped) {
      const name = table.find(([, r]) => `${r.method} ${r.path}` === registered)?.[0];
      // The one public route with a name in its path answers about usernames, which belong to no group or person here.
      expect([registered, ["group", "resource", "invite", "link", "person"].includes(SPEC[name ?? ""]?.kind ?? "") || name === "usernameCheck"]).toEqual([registered, true]);
    }
  });

  it("describes no group data to anyone", async () => {
    const document = (await call(w.app, null, "GET", "/v1/openapi.json")).body;
    for (const secret of w.secrets) expect(document).not.toContain(secret);
  });
});

describe("each member's shares", () => {
  it("are given for the group's active members only: nobody removed from it, nobody of another group", async () => {
    const response = await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/vault/shares`);
    expect(response.statusCode).toBe(200);
    expect(response.json().members.map((m: { userId: string }) => m.userId).sort()).toEqual([w.alice.id, w.bob.id].sort());
    for (const m of response.json().members) expect(Object.keys(m).sort()).toEqual(["shares", "userId"]);
  });
});

describe.each(table)("%s", (name, route) => {
  const spec = (): Spec => {
    const found = SPEC[name];
    if (!found) throw new Error(`no isolation test for route ${name} (${route.method} ${route.path}): add it to SPEC`);
    return found;
  };
  /** The URL aimed at group A's data, and one aimed at nothing. */
  const targets = (): { real: string; missing: string[] } => {
    const s = spec();
    if (s.kind === "group") return { real: urlOf(route, w.groupId, w.invite.invitationId), missing: [urlOf(route, randomUUID()), urlOf(route, "not-a-uuid")] };
    // The malformed ID of a resource route has its own test below.
    if (s.kind === "resource") return { real: urlOf(route, s.real!(w), s.second?.(w)), missing: [urlOf(route, s.missing!())] };
    if (s.kind === "person") return { real: urlOf(route, w.alice.id), missing: [urlOf(route, randomUUID()), urlOf(route, "not-a-uuid")] };
    if (s.kind === "link") return { real: urlOf(route, "", w.invite.token), missing: [urlOf(route, "", "A".repeat(43)), urlOf(route, "", "short")] };
    if (s.kind === "invite") return { real: urlOf(route, "", w.invite.token as string), missing: [urlOf(route, "", "A".repeat(43)), urlOf(route, "", "short")] };
    return { real: route.path, missing: [] };
  };

  it("needs a live session, and says the same whatever was asked for", async () => {
    const s = spec();
    const { real, missing } = targets();
    const expired = { id: w.alice.id, token: (await createSession(w.pool, w.alice.id, -1000)).token };
    const revoked = { id: w.alice.id, token: (await createSession(w.pool, w.alice.id)).token };
    await w.pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [sha256(revoked.token)]);
    const live = { id: w.alice.id, token: (await createSession(w.pool, w.alice.id)).token };
    const callers: [string, Actor | null, Record<string, string>][] = [
      ["none", null, {}],
      ["unknown token", { id: "", token: "x".repeat(43) }, {}],
      ["expired", expired, {}],
      ["revoked", revoked, {}],
      ["two cookies", null, { cookie: `${cookieOf(live)}; ${cookieOf(w.mallory)}` }],
      ["bearer header", null, { authorization: `Bearer ${live.token}` }],
    ];
    const before = await w.snapshot();
    // Opening a link needs no session, and shows its holder the sender: only links that do not work are compared here.
    if (s.kind === "link" && route.auth === "optional") {
      const answers = new Set<string>();
      for (const [who, actor, headers] of callers) {
        for (const url of missing) {
          const response = await send(actor, route, url, s.body, headers);
          for (const secret of w.secrets) expect([who, response.body.includes(secret)]).toEqual([who, false]);
          answers.add(observed(response));
        }
      }
      expect(answers.size).toBe(1);
      return;
    }
    if (s.kind === "public") {
      for (const [who, actor, headers] of callers) {
        const response = await send(actor, route, real, s.body, headers);
        for (const secret of w.secrets) expect([who, response.body.includes(secret)]).toEqual([who, false]);
      }
      return;
    }
    const seen = new Set<string>();
    for (const [who, actor, headers] of callers) {
      for (const url of [real, ...missing]) {
        for (const [variant, body, query, extra] of VARIANTS) {
          const response = await send(actor, route, url + query, body(s.body), { ...extra, ...headers });
          expect([who, variant, response.statusCode, response.json().error.code]).toEqual([who, variant, 401, "UNAUTHENTICATED"]);
          seen.add(observed(response));
        }
      }
    }
    expect(seen.size).toBe(1);
    expect(await w.snapshot()).toEqual(before);
  });

  it("gives a signed-in outsider, another group's member and a removed member nothing of this group", async () => {
    const s = spec();
    if (s.kind === "public") return;
    const { real, missing } = targets();
    for (const who of ["mallory", "carol", "dave"] as const) {
      // A fresh session each time, because one of the routes ends it.
      const actor = async (): Promise<Actor> => ({ id: w[who].id, token: (await createSession(w.pool, w[who].id)).token });
      // A link is for whoever holds it, and another member may be looked at or blocked: here they must only learn nothing
      // of the group, and get for links that do not work one answer.
      if (s.kind === "link" || s.kind === "person") {
        const answers = new Set<string>();
        for (const url of s.kind === "link" ? missing : [real, ...missing]) {
          const response = await send(await actor(), route, url, s.body);
          for (const secret of w.secrets) expect([who, secret, response.body.includes(secret)]).toEqual([who, secret, false]);
          if (s.kind === "link") answers.add(observed(response));
        }
        if (s.kind === "link") expect(answers.size).toBe(1);
        continue;
      }
      if (s.kind === "own") {
        const response = await send(await actor(), route, real, s.body);
        for (const secret of w.secrets) expect([who, secret, response.body.includes(secret)]).toEqual([who, secret, false]);
        continue;
      }
      const signedIn = await actor();
      const before = await w.snapshot();
      for (const [variant, body, query, extra] of VARIANTS) {
        // An invite token is a capability: holding the real one is how people join. It is only tried with requests that
        // are refused before the token is used, and then it must look like an unknown token of the same shape.
        const urls = s.kind !== "invite" ? [real, ...missing] : (variant === "junk body" || variant === "bad idempotency key")
          ? [real, missing[0]!] : missing;
        const seen = new Map<string, string>();
        for (const url of urls) {
          const response = await send(signedIn, route, url + query, body(s.body), extra);
          for (const secret of w.secrets) expect([who, variant, response.body.includes(secret)]).toEqual([who, variant, false]);
          expect([who, variant, response.statusCode >= 400, response.statusCode < 500]).toEqual([who, variant, true, true]);
          seen.set(observed(response), url);
        }
        // Real, missing and malformed targets look the same.
        expect({ who, variant, answers: [...seen.keys()] }).toEqual({ who, variant, answers: [[...seen.keys()][0]] });
      }
      if (s.kind === "group") {
        const response = await send(signedIn, route, real, s.body);
        expect([who, response.statusCode, response.json().error.code]).toEqual([who, 403, "GROUP_NOT_FOUND"]);
      }
      if (s.kind === "resource") {
        const response = await send(signedIn, route, real, s.body);
        expect([who, response.statusCode, response.json().error.code]).toEqual([who, ...(s.refusal ?? [404, "RESOURCE_NOT_FOUND"])]);
      }
      expect(await w.snapshot(), who).toEqual(before);
    }
  });

  it("refuses a malformed ID without failing", async () => {
    const s = spec();
    if (s.kind !== "resource") return;
    const actor = { id: w.mallory.id, token: (await createSession(w.pool, w.mallory.id)).token };
    for (const bad of ["not-an-id", "0".repeat(64)]) {
      const response = await send(actor, route, urlOf(route, bad), s.body);
      expect([bad, response.statusCode < 500]).toEqual([bad, true]);
    }
  });

  it("lets the member's own valid request past the gate, so the refusals above mean something", async () => {
    const s = spec();
    if (s.kind !== "group" && s.kind !== "resource") return;
    if (name === "inviteToGroup") s.body = { personId: w.grace };
    if (name === "setBusinessRoles") s.body = { personId: w.bob.id, roles: ["VIEWER"] };
    if (route.body) expect(route.body.safeParse(s.body).success, "the SPEC body must be valid").toBe(true);
    const member = { id: w.alice.id, token: (await createSession(w.pool, w.alice.id)).token };
    const invite = name === "revokeInvite"
      ? (await call(w.app, member, "POST", `/v1/groups/${w.groupId}/invites`, {})).json().inviteId as string
      : name === "withdrawInvitation"
        ? (await call(w.app, member, "POST", `/v1/groups/${w.groupId}/invitations`, { personId: w.heidi })).json().invitationId as string : undefined;
    const url = invite ? urlOf(route, w.groupId, invite) : name === "removeMember" ? urlOf(route, w.groupId, w.bob.id) : targets().real;
    const response = await send(member, route, url, s.body);
    const code = response.statusCode === 200 ? "" : response.json().error.code as string;
    // A new draft replaces the unproposed one, which the approval and proposal routes are aimed at.
    if (name === "compileMandate") w.draftMandate = response.json().mandate.id as string;
    expect(["UNAUTHENTICATED", "GROUP_NOT_FOUND", "RESOURCE_NOT_FOUND", "IDEMPOTENCY_KEY_REQUIRED", "ORIGIN_REFUSED", "CAPABILITY_UNAVAILABLE", "INTERNAL"])
      .not.toContain(code);
  });
});

describe("references across groups", () => {
  // The route sweep above exercises logoutEverywhere on Carol, so give her a live session for these checks.
  beforeAll(async () => { w.carol.token = (await createSession(w.pool, w.carol.id)).token; });
  const post = (actor: Actor, url: string, body: unknown, headers: Record<string, string> = {}) =>
    call(w.app, actor, "POST", url, body, { origin: ORIGIN, ...headers });

  it("cannot revoke another group's invitation through a group of one's own", async () => {
    const real = await call(w.app, w.carol, "DELETE", `/v1/groups/${w.groupB}/invitations/${w.invite.invitationId}`);
    const missing = await call(w.app, w.carol, "DELETE", `/v1/groups/${w.groupB}/invitations/${randomUUID()}`);
    expect(real.statusCode).toBe(404);
    expect(observed(real)).toBe(observed(missing));
    const row = await w.pool.query("SELECT state FROM group_invitations WHERE id = $1", [w.invite.invitationId]);
    expect(row.rows[0]).toEqual({ state: "PENDING" });
  });

  it("cannot cite another group's message as the source of a preference", async () => {
    await post(w.carol, `/v1/groups/${w.groupB}/messages`, { text: "growth" });
    const revision = (await post(w.carol, `/v1/groups/${w.groupB}/preferences`, {})).json().preference.revision as number;
    const cite = async (id: string) => observed(await post(w.carol, `/v1/groups/${w.groupB}/preferences/confirm`,
      { revision, edits: { horizonDays: { status: "set", value: 30, unit: "days", sourceMessageIds: [id] } } }));
    const real = await cite(w.message.id as string);
    expect(real).toContain("SOURCE_MESSAGE_UNKNOWN");
    expect(real).toBe(await cite(randomUUID()));
  });

  it("does not hand over another group's message when its idempotency key is reused", async () => {
    const key = `shared-${randomUUID()}`;
    await post(w.alice, `/v1/groups/${w.groupId}/messages`, { text: `keyed ${CANARY}` }, { "idempotency-key": key });
    const carol = await post(w.carol, `/v1/groups/${w.groupB}/messages`, { text: "keyed" }, { "idempotency-key": key });
    expect([carol.statusCode, carol.json().groupId, carol.body.includes(CANARY)]).toEqual([200, w.groupB, false]);
  });

  it("does not let an invite say which group it belongs to", async () => {
    const attempt = async (token: string, expectedGroupId: string) => observed(await post(w.mallory, `/v1/invites/${token}/accept`, { expectedGroupId }));
    const unknown = await attempt("B".repeat(43), w.groupB);
    expect(await attempt(w.invite.token, w.groupB)).toBe(unknown);
    expect(await attempt(w.invite.token, randomUUID())).toBe(unknown);
    // Nor does another person's invitation, which also cannot be pointed at another group.
    const taken = async (id: string) => observed(await post(w.mallory, `/v1/group-invitations/${id}/accept`, {}));
    expect(await taken(w.invite.invitationId)).toBe(await taken(randomUUID()));
  });

  it("refuses a removed member who repeats an earlier group request with its old key", async () => {
    const eve = await w.person("Eve");
    await w.join(w.groupId, eve);
    const key = { "idempotency-key": `eve-${randomUUID()}` };
    expect((await post(eve, `/v1/groups/${w.groupId}/messages`, { text: "while a member" }, key)).statusCode).toBe(200);
    await w.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [eve.id]);
    const replay = await post(eve, `/v1/groups/${w.groupId}/messages`, { text: "while a member" }, key);
    expect([replay.statusCode, replay.json().error.code]).toEqual([403, "GROUP_NOT_FOUND"]);
  });
});

describe("positive control: a real member succeeds", () => {
  const live = async (): Promise<Actor> => ({ id: w.alice.id, token: (await createSession(w.pool, w.alice.id)).token });
  const ids = (name: string): string => {
    const spec = SPEC[name]!;
    return spec.kind === "resource" ? spec.real!(w) : w.groupId;
  };

  it("reads every group or vault route that the server registers", async () => {
    const reads = table.filter(([name, r]) => r.method === "GET" && ["group", "resource"].includes(SPEC[name]!.kind));
    expect(reads.length).toBeGreaterThan(8);
    for (const [name, route] of reads) {
      // This group has the earlier vault, so the asset vault reads have nothing to read and say so.
      const query = name === "assetExitPreview" ? "?sharesAtoms=1" : "";
      const response = await send(await live(), route, urlOf(route, ids(name)) + query, undefined);
      const nothing = route.path.includes("/asset-vault/");
      expect([name, response.statusCode]).toEqual([name, nothing ? 409 : 200]);
    }
  });

  it("writes to the group", async () => {
    const member = await live();
    const writes: [string, unknown?][] = [
      ["postMessage", SPEC.postMessage!.body], ["inviteToGroup", { personId: w.heidi }], ["extractPreferences", {}],
      ["createDepositIntent", { route: "NATIVE", amountAtoms: "20000000" }],
      ["redeem", SPEC.redeem!.body], ["pause", {}],
    ];
    for (const [name, body] of writes) {
      const before = await w.snapshot();
      const response = await send(member, routes[name as keyof typeof routes], urlOf(routes[name as keyof typeof routes], w.groupId), body);
      expect([name, response.statusCode, response.statusCode === 200 ? "" : response.body]).toEqual([name, 200, ""]);
      if (name === "postMessage" || name === "inviteToGroup") expect(await w.snapshot()).not.toEqual(before);
    }
  });

  it("links a wallet through both routes, and nobody else can answer its challenge", async () => {
    const wallet = Keypair.random();
    const member = await live();
    const passphrase = "Test SDF Network ; September 2015";
    const made = await send(member, routes.walletChallenge, routes.walletChallenge.path, { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: passphrase });
    expect(made.statusCode, made.body).toBe(200);
    const proof = { challengeId: made.json().challengeId, networkPassphrase: passphrase, signature: Buffer.from(wallet.sign(sep53Hash(made.json().payload))).toString("base64") };
    const outsider = { id: w.mallory.id, token: (await createSession(w.pool, w.mallory.id)).token };
    expect((await send(outsider, routes.walletVerify, routes.walletVerify.path, proof)).json().error).toMatchObject({ code: "WALLET_PROOF_REFUSED", field: "UNKNOWN" });
    const linked = await send(member, routes.walletVerify, routes.walletVerify.path, proof);
    expect(linked.statusCode, linked.body).toBe(200);
    expect(linked.json()).toMatchObject({ address: wallet.publicKey(), status: "VERIFIED" });
  });

  it("opens the event stream and receives the group's events, then a new one", async () => {
    const member = await live();
    const stream = await openStream(w.base, member, w.groupId, "0");
    await stream.until(() => stream.text().includes(CANARY));
    expect([stream.status, stream.type]).toEqual([200, "text/event-stream; charset=utf-8"]);
    expect((await send(member, routes.postMessage, urlOf(routes.postMessage, w.groupId), { text: "sent while streaming" })).statusCode).toBe(200);
    await stream.until(() => stream.text().includes("sent while streaming"));
    stream.close();
    expect(stream.text()).toContain("sent while streaming");
  });
});
