import { INVOICE_ROUTES as I, pageQuery as invoicePageQuery, type InvoiceRouteName } from "./invoices.ts";
import { z } from "zod";
import { eventPageSchema, eventSchema, seqSchema, type ErrorCode } from "./common.ts";
import * as dto from "./dto.ts";
import { assetGroupRoutes } from "./asset-groups.ts";
import { goalRoutes } from "./goals.ts";
import * as wallets from "./wallets.ts";
import * as payments from "./payments.ts";
import * as swaps from "./swaps.ts";
import * as accountSends from "./account-sends.ts";
import * as requests from "./requests.ts";
import * as people from "./people.ts";
import * as recurring from "./recurring.ts";
import { arrivalRoutes } from "./arrivals.ts";
import { departureRoutes } from "./departures.ts";
import { signInRoutes } from "./sign-in.ts";
import { closingRoutes } from "./closing.ts";
import { exitCheckRoutes } from "./exit-check.ts";
import { alertRoutes } from "./alerts.ts";
import { wakeRoutes } from "./wake.ts";
import { privateRoutes } from "./private.ts";
import { splitRoutes } from "./splits.ts";

export interface RouteDef {
  readonly method: "GET" | "POST" | "DELETE";
  /** Fastify syntax. */
  readonly path: string;
  readonly summary: string;
  /** "optional": answered without a session, and differently with one. */
  readonly auth: "session" | "none" | "optional";
  /** `:id` is a group: membership is checked before anything else about the request is looked at. */
  readonly group?: true;
  /** The one refusal given for malformed path parameters. */
  readonly notFound?: ErrorCode;
  readonly params?: z.ZodType;
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  readonly response: z.ZodType;
  /**
   * How a repeat of a request's key is answered. By default from the stored response. False: the response holds a secret,
   * so it is not stored and a repeat is refused. "rebuild": the response holds private text, so only a reference is stored
   * and a repeat reads what was made, as the caller may read it now; nothing is done again. "rerun": it runs again, only
   * where that can never change anything newer: reads made by POST, and sending the very same signed transaction.
   * "none": nothing about the request is stored, not even its digest; the service answers a repeat itself.
   */
  readonly replay?: false | "rerun" | "rebuild" | "none";
  readonly stream?: true;
  /** `:id` names something of the caller's own (a request, a chat, an invitation), not anything of a group. */
  readonly personal?: true;
  /** The body limit where the server's default is too small. */
  readonly bodyLimit?: number;
  /** The answer is an image, not JSON. */
  readonly image?: true;
  /** Every body is checked for size before its schema sees it; this asks for the tighter {@link BOUNDS}. */
  readonly bounded?: true;
  /** The answer is a file of this type, not JSON. */
  readonly file?: "text/csv";
}

const id = z.strictObject({ id: z.string().min(1).max(64) });
const group = { auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params: id } as const;
const resource = { auth: "session", notFound: "RESOURCE_NOT_FOUND", params: id } as const;
const mine = { auth: "session", personal: true, notFound: "RESOURCE_NOT_FOUND", params: id } as const;
const userParams = { auth: "session", notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ userId: z.string().min(1).max(64) }) } as const;
const tokenParams = { notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ token: people.inviteTokenSchema }) } as const;
const invoiceLinkParams = z.strictObject({ id: z.string().min(1).max(64), linkId: z.string().min(1).max(64) });
const invoicePaymentParams = z.strictObject({ id: z.string().min(1).max(64), paymentId: z.string().min(1).max(64) });
const redemptionParams = z.strictObject({ id: z.string().min(1).max(64), requestId: z.string().min(1).max(20) });
const pageQuery = z.strictObject({ after: seqSchema.optional(), limit: z.coerce.number().int().min(1).max(500).optional() });

/** An invoice route as `INVOICE_ROUTES` defines it, with what the server needs besides. No reply is stored. */
const invoices = {
  createBusiness: { ...I.createBusiness, summary: "Create a business", replay: "rebuild" },
  listBusinesses: { ...I.listBusinesses, summary: "Businesses the member has a role in" },
  business: { ...I.business, summary: "One business", ...resource },
  setBusinessRoles: { ...I.setBusinessRoles, summary: "Set one member's roles (owner)", ...resource, replay: "rebuild" },
  setBusinessReceiving: { ...I.setBusinessReceiving, summary: "Receive at your own account (wallet role)", ...resource, replay: "rebuild" },
  businessAudit: { ...I.businessAudit, summary: "Who did what to the business", ...resource },
  createInvoice: { ...I.createInvoice, summary: "Draft an invoice", ...resource, replay: "rebuild" },
  listInvoices: { ...I.listInvoices, summary: "A business's invoices, newest first", ...resource, query: invoicePageQuery },
  exportInvoices: { ...I.exportInvoices, summary: "Invoices and their payments as CSV", ...resource, file: "text/csv" },
  invoice: { ...I.invoice, summary: "One invoice", ...resource },
  refreshInvoice: { ...I.refreshInvoice, summary: "Read what became of an open payment", ...resource, replay: "rerun" },
  invoiceSigningPayload: { ...I.invoiceSigningPayload, summary: "The descriptor the issuer is to sign", ...resource, replay: "rebuild" },
  issueInvoice: { ...I.issueInvoice, summary: "Issue under the issuer's passkey", ...resource, replay: "rebuild" },
  voidInvoice: { ...I.voidInvoice, summary: "Stop new payments of an invoice", ...resource, replay: "rebuild" },
  reviseInvoice: { ...I.reviseInvoice, summary: "Void and draft the next revision", ...resource, replay: "rebuild" },
  // The answer holds the checkout token: it is never stored, and a key is not used twice.
  createInvoiceLink: { ...I.createInvoiceLink, summary: "A new checkout link, shown once", ...resource, replay: false },
  releaseInvoiceHold: { ...I.releaseInvoiceHold, summary: "Free an invoice held by an unsigned payment", ...resource, replay: "rebuild" },
  revokeInvoiceLink: { ...I.revokeInvoiceLink, summary: "Revoke a checkout link", ...resource, params: invoiceLinkParams, replay: "rebuild" },
  attachInvoicePayment: { ...I.attachInvoicePayment, summary: "Record a payment the business says was for this invoice", ...resource, replay: "rebuild" },
  resolveInvoicePayment: { ...I.resolveInvoicePayment, summary: "Decide about money that did not pay", ...resource, params: invoicePaymentParams, replay: "rebuild" },
  checkout: { ...I.checkout, summary: "What a checkout link's holder is shown", replay: "rerun" },
  payCheckout: { ...I.payCheckout, summary: "Start a member's payment of an invoice" },
  guestPayCheckout: { ...I.guestPayCheckout, summary: "Prepare a guest's own transaction", replay: "rebuild" },
  guestSubmitCheckout: { ...I.guestSubmitCheckout, summary: "Send the guest's signed transaction", replay: "rerun" },
  guestCheckoutStatus: { ...I.guestCheckoutStatus, summary: "What became of a guest's payment", replay: "rerun" },
} as const satisfies Record<InvoiceRouteName, RouteDef>;

export const routes = {
  ...invoices,
  ...splitRoutes,
  authChallenge: { method: "POST", path: "/v1/auth/challenge", summary: "Single-use WebAuthn challenge", auth: "none", body: dto.challengeRequestSchema, response: dto.challengeResponseSchema, replay: false },
  authVerify: { method: "POST", path: "/v1/auth/verify", summary: "Verify a ceremony and set the session cookie", auth: "none", body: dto.verifyRequestSchema, response: dto.sessionResponseSchema, replay: false },
  authSession: { method: "GET", path: "/v1/auth/session", summary: "Current session", auth: "session", response: dto.sessionResponseSchema },
  authLogout: { method: "POST", path: "/v1/auth/logout", summary: "Revoke the session", auth: "session", body: dto.emptySchema, response: dto.okSchema },

  ...signInRoutes,
  ...closingRoutes,
  account: { method: "GET", path: "/v1/account", summary: "Smart account, passkeys and deployment; in-flight transactions are looked up by hash", auth: "session", response: dto.accountSchema },
  deployAccount: { method: "POST", path: "/v1/account/deployment", summary: "Create the actor's smart account, sponsored", auth: "session", body: dto.emptySchema, response: dto.accountDeploymentSchema },
  passkeys: { method: "GET", path: "/v1/account/passkeys", summary: "The actor's passkeys as the chain has them, and the passkey change in flight", auth: "session", response: dto.passkeyListSchema },
  passkeyChallenge: { method: "POST", path: "/v1/account/passkeys/challenge", summary: "Challenge to register another passkey", auth: "session", body: dto.passkeyChallengeRequestSchema, response: dto.challengeResponseSchema },
  passkeyVerify: { method: "POST", path: "/v1/account/passkeys", summary: "Store another passkey, inactive until it has an on-chain rule", auth: "session", body: dto.passkeyVerifyRequestSchema, response: dto.passkeySchema },
  addRecovery: { method: "POST", path: "/v1/account/recovery", summary: "Prepare the approval that gives a second passkey its rule", auth: "session", body: dto.addRecoveryRequestSchema, response: dto.accountOperationSchema },
  rotatePasskey: { method: "POST", path: "/v1/account/rotation", summary: "Prepare the next step of replacing a passkey, signed by the surviving one", auth: "session", body: dto.rotationRequestSchema, response: dto.rotationStepSchema },
  submitAccountSignature: { ...resource, method: "POST", path: "/v1/account/operations/:id/signature", summary: "Submit a completed signature for a prepared account change", body: dto.submitSignatureRequestSchema, response: dto.accountOperationResultSchema },

  listGroups: { method: "GET", path: "/v1/groups", summary: "Groups of the actor", auth: "session", response: dto.groupListSchema },
  createGroup: { method: "POST", path: "/v1/groups", summary: "Create a group", auth: "session", body: dto.createGroupRequestSchema, response: dto.groupSchema },
  setGroupHolds: { ...group, method: "POST", path: "/v1/groups/:id/holds", summary: "The maker's choice of what the group is to hold, before it is set up; it gives the group its colour", body: dto.setGroupHoldsRequestSchema, response: dto.groupSchema },
  getGroup: { ...group, method: "GET", path: "/v1/groups/:id", summary: "Group and members", response: dto.groupDetailSchema },
  createInvite: { ...group, method: "POST", path: "/v1/groups/:id/invites", summary: "Single-use expiring invite", body: dto.createInviteRequestSchema, response: dto.inviteSchema, replay: false },
  revokeInvite: { ...group, method: "DELETE", path: "/v1/groups/:id/invites/:inviteId", summary: "Revoke an unused invite", params: z.strictObject({ id: z.string().max(64), inviteId: z.string().max(64) }), response: dto.okSchema },
  acceptInvite: { method: "POST", path: "/v1/invites/:token/accept", summary: "Join a group (chat membership only)", auth: "session", notFound: "INVITE_INVALID", params: z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }), body: dto.acceptInviteRequestSchema, response: dto.acceptInviteResponseSchema },

  listMessages: { ...group, method: "GET", path: "/v1/groups/:id/messages", summary: "Chat messages after a cursor", query: pageQuery, response: eventPageSchema },
  postMessage: { ...group, method: "POST", path: "/v1/groups/:id/messages", summary: "Post a message; the idempotency key is the message ID", body: dto.postMessageRequestSchema, response: eventSchema },
  events: { ...group, method: "GET", path: "/v1/groups/:id/events", summary: "SSE with Last-Event-ID replay when Accept is text/event-stream, otherwise a polling page", query: pageQuery, response: eventPageSchema, stream: true },
  checkLeave: { ...group, method: "GET", path: "/v1/groups/:id/leave", summary: "What leaving would meet, without leaving", response: dto.leaveCheckResponseSchema },
  // Not a group route: a repeat by somebody who has by then left must be answered as the first was.
  leaveGroup: { ...mine, method: "POST", path: "/v1/groups/:id/leave", summary: "Leave the group chat; refused while anything of yours is in the group or on its way", notFound: "GROUP_NOT_FOUND", body: dto.emptySchema, response: dto.leaveGroupResponseSchema },
  removeMember: { ...group, method: "DELETE", path: "/v1/groups/:id/members/:userId", summary: "Remove a member from the chat", params: z.strictObject({ id: z.string().max(64), userId: z.string().max(64) }), body: dto.emptySchema, response: dto.removeMemberResponseSchema },
  // Not a group route: somebody who has left can still erase what they wrote.
  eraseMessage: { ...mine, method: "DELETE", path: "/v1/groups/:id/messages/:messageId", summary: "Erase the words of your own message", params: z.strictObject({ id: z.string().max(64), messageId: z.string().max(64) }), body: dto.emptySchema, response: eventSchema, replay: "rerun" },

  getPreferences: { ...group, method: "GET", path: "/v1/groups/:id/preferences", summary: "The actor's latest preferences", response: dto.preferencesResponseSchema },
  extractPreferences: { ...group, method: "POST", path: "/v1/groups/:id/preferences", summary: "Extract candidate preferences from the actor's own messages", body: dto.emptySchema, response: dto.preferencesResponseSchema },
  confirmPreferences: { ...group, method: "POST", path: "/v1/groups/:id/preferences/confirm", summary: "Confirm a revision, with corrections", body: dto.confirmPreferencesRequestSchema, response: dto.preferencesResponseSchema },

  market: { ...group, method: "GET", path: "/v1/groups/:id/market", summary: "Research snapshot and its age", response: dto.marketSchema },
  strategies: { ...group, method: "GET", path: "/v1/groups/:id/strategies", summary: "What the vault holds in lending pools and venues, and what it owes, read from the contracts", response: dto.strategiesSchema },
  proposal: { ...group, method: "GET", path: "/v1/groups/:id/proposal", summary: "The queued agent move that has no final answer yet, or null", response: dto.proposalResponseSchema },
  listMandates: { ...group, method: "GET", path: "/v1/groups/:id/mandates", summary: "Mandate versions", response: dto.mandateListSchema },
  compileMandate: { ...group, method: "POST", path: "/v1/groups/:id/mandates", summary: "Compile a candidate mandate; executes nothing", body: dto.compileMandateRequestSchema, response: dto.compileMandateResponseSchema },
  approveMandate: { ...resource, method: "POST", path: "/v1/mandates/:id/approval", summary: "Prepare the exact approval invocation to sign", body: dto.emptySchema, response: dto.preparedOperationSchema },
  submitSignature: { ...resource, method: "POST", path: "/v1/operations/:id/signature", summary: "Submit a completed signature for a prepared operation", body: dto.submitSignatureRequestSchema, response: dto.operationResultSchema },

  groupDeployment: { ...group, method: "GET", path: "/v1/groups/:id/deployment", summary: "The group's contracts; in-flight creations are looked up by hash", response: dto.groupDeploymentSchema },
  deployGroup: { ...group, method: "POST", path: "/v1/groups/:id/deployment", summary: "Create the group's mandate, authority and vault contracts, sponsored; repeat until READY", body: dto.emptySchema, response: dto.groupDeploymentSchema },
  proposeMandate: { ...resource, method: "POST", path: "/v1/mandates/:id/proposal", summary: "Prepare the exact propose call for a draft", body: dto.emptySchema, response: dto.preparedOperationSchema },
  activateMandate: { ...resource, method: "POST", path: "/v1/mandates/:id/activation", summary: "Submit the permissionless activation of a fully approved mandate, sponsored", body: dto.emptySchema, response: dto.activationSchema },
  fundingOperation: { ...resource, method: "POST", path: "/v1/funding/:id/operation", summary: "Prepare the deposit (native) or intent registration (other routes) to sign", body: dto.emptySchema, response: dto.preparedOperationSchema },
  fundingCancellation: { ...resource, method: "POST", path: "/v1/funding/:id/cancellation", summary: "Prepare cancel_intent, after which the receiver returns funds to the recovery address", body: dto.emptySchema, response: dto.preparedOperationSchema },
  repayDebt: { ...resource, method: "POST", path: "/v1/vaults/:id/repayment", summary: "Prepare repayment of a single-member vault's debt", body: dto.repayRequestSchema, response: dto.preparedOperationSchema },
  fundingBurn: { ...resource, method: "POST", path: "/v1/funding/:id/burn", summary: "CCTP: the source chain approval and burn calls, handed out once", body: dto.emptySchema, response: dto.fundingBurnSchema, replay: false },
  fundingSource: { ...resource, method: "POST", path: "/v1/funding/:id/source-transaction", summary: "CCTP: report the burn transaction hash", body: dto.fundingSourceRequestSchema, response: dto.okSchema },
  runAgent: { ...group, method: "POST", path: "/v1/groups/:id/agent/runs", summary: "Run the planner and the kernel once; an allowed plan is queued for the execution worker", body: dto.emptySchema, response: dto.agentRunSchema },
  agentRuns: { ...group, method: "GET", path: "/v1/groups/:id/agent/runs", summary: "Run records, members only", response: dto.agentRunListSchema },

  createDepositIntent: { ...group, method: "POST", path: "/v1/groups/:id/deposit-intents", summary: "Deposit route, receiver and minimum shares", body: dto.createDepositIntentRequestSchema, response: dto.depositIntentSchema },
  funding: { ...resource, method: "GET", path: "/v1/funding/:id", summary: "Funding status", response: dto.fundingStatusSchema },
  vault: { ...group, method: "GET", path: "/v1/groups/:id/vault", summary: "Confirmed share ledger, NAV and pending items", response: dto.vaultViewSchema },
  vaultShares: { ...group, method: "GET", path: "/v1/groups/:id/vault/shares", summary: "Each active member's shares as the vault holds them, for members of the group", response: dto.vaultSharesSchema },
  redemptions: { ...group, method: "GET", path: "/v1/groups/:id/redemptions", summary: "Withdrawal requests as last read from the vault", response: dto.redemptionListSchema },
  redemptionUnwind: { ...group, method: "POST", path: "/v1/vaults/:id/redemptions/:requestId/unwind", summary: "Prepare the member's consent to free cash for their own request", params: redemptionParams, body: dto.emptySchema, response: dto.preparedOperationSchema },
  redemptionCancel: { ...group, method: "POST", path: "/v1/vaults/:id/redemptions/:requestId/cancellation", summary: "Prepare cancel_redeem for the member's own live request", params: redemptionParams, body: dto.emptySchema, response: dto.preparedOperationSchema },
  consentOperation: { ...resource, method: "POST", path: "/v1/operations/:id/consent", summary: "Store a signed unwind consent for the redemption worker; nothing is sent", body: dto.submitSignatureRequestSchema, response: dto.okSchema },
  inKind: { ...group, method: "GET", path: "/v1/vaults/:id/in-kind", summary: "What leaving in kind would hand the caller now, from a trial run", response: dto.inKindSchema },
  redeemInKind: { ...group, method: "POST", path: "/v1/vaults/:id/redeem-in-kind", summary: "Prepare the caller's own redeem_in_kind", body: dto.redeemInKindRequestSchema, response: dto.preparedOperationSchema },
  redeem: { ...group, method: "POST", path: "/v1/vaults/:id/redeem", summary: "Prepare a redemption request (the vault ID is the group ID)", body: dto.redeemRequestSchema, response: dto.preparedOperationSchema },
  pause: { ...group, method: "POST", path: "/v1/groups/:id/pause", summary: "Prepare a pause", body: dto.emptySchema, response: dto.preparedOperationSchema },
  revokeAgent: { ...group, method: "POST", path: "/v1/groups/:id/agent/revoke", summary: "Prepare an agent revocation", body: dto.emptySchema, response: dto.preparedOperationSchema },
  acknowledgeEarlier: { method: "POST", path: "/v1/approvals/acknowledgement", summary: "Confirm having seen that an earlier approval took effect; allows a new one to be prepared and approves nothing", auth: "session", body: dto.acknowledgeEarlierRequestSchema, response: dto.okSchema },
  operationExecution: { ...resource, method: "GET", path: "/v1/operations/:id/execution", summary: "What became of your own signed operation, for when its answer was lost", response: dto.executionSchema },
  execution: { ...resource, method: "GET", path: "/v1/executions/:id", summary: "Execution state and effect", response: dto.executionSchema },

  recurringBuys: { ...group, method: "GET", path: "/v1/groups/:id/recurring-buys", summary: "Recurring buys, their purchases and what may be proposed", response: recurring.recurringListSchema },
  proposeRecurringBuy: { ...group, method: "POST", path: "/v1/groups/:id/recurring-buys", summary: "Propose the exact terms of a recurring buy; nothing runs until every member approves", body: recurring.proposeRecurringRequestSchema, response: recurring.recurringBuySchema },
  approveRecurringBuy: { ...resource, method: "POST", path: "/v1/recurring-buys/:id/approval", summary: "A member's passkey approval of those terms", body: recurring.approveRecurringRequestSchema, response: recurring.recurringBuySchema },
  stopRecurringBuy: { ...resource, method: "POST", path: "/v1/recurring-buys/:id/stop", summary: "Any member stops it at once", body: dto.emptySchema, response: recurring.recurringBuySchema },

  usernameCheck: { method: "GET", path: "/v1/usernames/:name", summary: "Whether a username can be chosen; advice only", auth: "none", params: z.strictObject({ name: z.string().max(100) }), response: people.usernameStatusSchema },
  me: { method: "GET", path: "/v1/me", summary: "The actor's profile", auth: "session", response: people.profileSchema },
  setUsername: { method: "POST", path: "/v1/me/username", summary: "Choose a username, once", auth: "session", body: people.setUsernameRequestSchema, response: people.profileSchema },
  setPhoto: { method: "POST", path: "/v1/me/photo", summary: "Set the photo", auth: "session", body: people.setPhotoRequestSchema, bodyLimit: 160 * 1024, response: people.profileSchema },
  removePhoto: { method: "DELETE", path: "/v1/me/photo", summary: "Remove the photo", auth: "session", body: dto.emptySchema, response: people.profileSchema },
  userPhoto: { ...resource, method: "GET", path: "/v1/users/:id/photo", summary: "A member's photo, for signed-in members", query: z.strictObject({ v: z.string().max(16).optional() }), image: true, response: z.unknown() },
  findPerson: { method: "GET", path: "/v1/people/find", summary: "The one person with exactly this username", auth: "session", query: z.strictObject({ username: people.usernameInputSchema }), response: people.personResponseSchema },
  people: { method: "GET", path: "/v1/people", summary: "Contacts, requests, group invitations, blocked, chats and unread counts", auth: "session", response: people.peopleSchema },
  sendRequest: { method: "POST", path: "/v1/people/requests", summary: "Ask someone to be a contact", auth: "session", body: people.personRequestSchema, response: people.personResponseSchema },
  acceptRequest: { ...mine, method: "POST", path: "/v1/people/requests/:id/accept", summary: "Accept; one chat opens for both", body: dto.emptySchema, response: people.acceptRequestResponseSchema },
  declineRequest: { ...mine, method: "POST", path: "/v1/people/requests/:id/decline", summary: "Decline; the sender is not told", body: dto.emptySchema, response: dto.okSchema },
  blockRequest: { ...mine, method: "POST", path: "/v1/people/requests/:id/block", summary: "Block the sender of a request", body: dto.emptySchema, response: dto.okSchema },
  cancelContactRequest: { ...mine, method: "DELETE", path: "/v1/people/requests/:id", summary: "The sender takes a request back", body: dto.emptySchema, response: dto.okSchema },
  removeContact: { ...userParams, method: "DELETE", path: "/v1/people/contacts/:userId", summary: "Remove a contact; the chat closes to new messages", body: dto.emptySchema, response: dto.okSchema },
  blockUser: { ...userParams, method: "POST", path: "/v1/people/blocks/:userId", summary: "Block", body: dto.emptySchema, response: dto.okSchema },
  unblockUser: { ...userParams, method: "DELETE", path: "/v1/people/blocks/:userId", summary: "Unblock; restores nothing", body: dto.emptySchema, response: dto.okSchema },
  chatMessages: { ...mine, method: "GET", path: "/v1/chats/:id/messages", summary: "Direct messages after a cursor", query: pageQuery, response: people.chatPageSchema },
  postChatMessage: { ...mine, method: "POST", path: "/v1/chats/:id/messages", summary: "Send a direct message; the idempotency key is the message ID", body: dto.postMessageRequestSchema, response: people.chatMessageSchema },
  eraseChatMessage: { ...mine, method: "DELETE", path: "/v1/chats/:id/messages/:messageId", summary: "Erase the words of your own direct message", params: z.strictObject({ id: z.string().max(64), messageId: z.string().max(64) }), body: dto.emptySchema, response: people.chatMessageSchema, replay: "rerun" },
  readChat: { ...mine, method: "POST", path: "/v1/chats/:id/read", summary: "Mark read up to a message", body: people.readChatRequestSchema, response: dto.okSchema },
  peopleEvents: { method: "GET", path: "/v1/people/events", summary: "The actor's live updates: SSE when Accept is text/event-stream, otherwise a polling page", auth: "session", query: pageQuery, response: people.peopleEventPageSchema, stream: true },

  inviteToGroup: { ...group, method: "POST", path: "/v1/groups/:id/invitations", summary: "Invite a contact; they join only when they confirm", body: people.personRequestSchema, response: people.invitationResponseSchema },
  withdrawInvitation: { ...group, method: "DELETE", path: "/v1/groups/:id/invitations/:invitationId", summary: "Withdraw a waiting invitation", params: z.strictObject({ id: z.string().max(64), invitationId: z.string().max(64) }), body: dto.emptySchema, response: dto.okSchema },
  acceptGroupInvitation: { ...mine, method: "POST", path: "/v1/group-invitations/:id/accept", summary: "Join a group (chat membership only)", body: dto.emptySchema, response: dto.acceptInviteResponseSchema },
  declineGroupInvitation: { ...mine, method: "POST", path: "/v1/group-invitations/:id/decline", summary: "Decline a group invitation", body: dto.emptySchema, response: dto.okSchema },

  inviteLink: { method: "GET", path: "/v1/me/invite-link", summary: "The actor's live invite link, without its token", auth: "session", response: people.inviteLinkSchema },
  createInviteLink: { method: "POST", path: "/v1/me/invite-link", summary: "A new personal invite link; the old one stops working", auth: "session", body: dto.emptySchema, response: people.createdInviteLinkSchema, replay: false },
  revokeInviteLink: { method: "DELETE", path: "/v1/me/invite-link", summary: "Revoke the live invite link", auth: "session", body: dto.emptySchema, response: dto.okSchema },
  openInviteLink: { ...tokenParams, method: "GET", path: "/v1/invite-links/:token", summary: "Who sent the link", auth: "optional", response: people.personResponseSchema },
  requestByInviteLink: { ...tokenParams, method: "POST", path: "/v1/invite-links/:token/request", summary: "Send a contact request to the link's owner", auth: "session", body: dto.emptySchema, response: people.personResponseSchema },

  myWallets: { method: "GET", path: "/v1/me/wallets", summary: "The actor's smart account, checked on chain now, and linked funding wallets", auth: "session", response: wallets.myWalletsSchema },
  walletSpendable: { bounded: true, ...mine, method: "GET", path: "/v1/me/wallets/:id/spendable", summary: "What a linked wallet can send after the network's reserve", auth: "session", response: payments.walletSpendableSchema },
  removeWallet: { ...mine, method: "DELETE", path: "/v1/me/wallets/:id", summary: "Unlink a funding wallet", body: dto.emptySchema, response: dto.okSchema },
  walletChallenge: { method: "POST", path: "/v1/wallets/connect/challenge", summary: "What an outside wallet signs to prove its key; single use, five minutes", auth: "session", body: wallets.linkChallengeRequestSchema, response: wallets.linkChallengeSchema },
  walletVerify: { method: "POST", path: "/v1/wallets/connect/verify", summary: "Link the wallet as a funding source. It gets no sign-in, recovery or account authority", auth: "session", body: wallets.linkVerifyRequestSchema, response: wallets.linkedWalletSchema },
  assetRegistry: { method: "GET", path: "/v1/registry/assets", summary: "The assets money may be in", auth: "session", response: wallets.assetRegistrySchema },

  openIntents: { bounded: true, method: "GET", path: "/v1/open-intents", summary: "The actor's own unfinished payments and deposits, by reference", auth: "session", query: payments.openIntentsQuerySchema, response: payments.openIntentListSchema },
  listPayments: { bounded: true, method: "GET", path: "/v1/payment-intents", summary: "The actor's payments, newest first", auth: "session", response: payments.paymentListSchema },
  createPayment: { bounded: true, method: "POST", path: "/v1/payment-intents", summary: "A new payment or group contribution; the idempotency key identifies it", auth: "session", body: payments.createPaymentRequestSchema, response: payments.paymentSchema },
  payment: { bounded: true, ...mine, method: "GET", path: "/v1/payment-intents/:id", summary: "Status; a sent payment is looked up, never sent again", response: payments.paymentSchema },
  quotePayment: { bounded: true, ...mine, method: "POST", path: "/v1/payment-intents/:id/quote", summary: "The exact fee and expiry; a quote is never replaced", body: dto.emptySchema, response: payments.paymentSchema },
  paymentSigningPayload: { bounded: true, ...mine, method: "POST", path: "/v1/payment-intents/:id/signing-payload", summary: "What each signer is asked to approve, checked against a simulation", body: payments.signingPayloadRequestSchema, response: payments.paymentSigningPayloadSchema },
  authorisePayment: { bounded: true, ...mine, method: "POST", path: "/v1/payment-intents/:id/authorizations", summary: "The signers' approvals; nothing but what was asked is taken", body: payments.authorisePaymentRequestSchema, response: payments.paymentSchema },
  submitPayment: { bounded: true, ...mine, method: "POST", path: "/v1/payment-intents/:id/submit", summary: "Send once; asking again only finds out what happened", body: dto.emptySchema, response: payments.paymentSchema },
  cancelPayment: { bounded: true, ...mine, method: "POST", path: "/v1/payment-intents/:id/cancel", summary: "Cancel before it is signed", body: dto.emptySchema, response: payments.paymentSchema },
  createPaymentRequest: { bounded: true, ...userParams, method: "POST", path: "/v1/people/contacts/:userId/payment-requests", summary: "Ask a contact for money; the idempotency key identifies the request", body: requests.newPaymentRequestBodySchema, response: requests.paymentRequestSchema },
  createAccountSend: { bounded: true, method: "POST", path: "/v1/account-sends", summary: "Prepare a transfer of a coin from the member's own account, for their passkey", auth: "session", body: accountSends.createAccountSendRequestSchema, response: accountSends.accountSendSchema },
  accountSend: { bounded: true, ...mine, method: "GET", path: "/v1/account-sends/:id", summary: "One such transfer; a sent one is looked up by its hash", auth: "session", response: accountSends.accountSendSchema },
  submitAccountSend: { bounded: true, ...mine, method: "POST", path: "/v1/account-sends/:id/signature", summary: "The passkey signature of a prepared transfer, which is then sent once", auth: "session", body: dto.submitSignatureRequestSchema, response: accountSends.accountSendSchema },
  createWalletSend: { bounded: true, method: "POST", path: "/v1/wallet-sends", summary: "Build a payment a linked wallet makes and pays for itself; the idempotency key identifies it", auth: "session", body: payments.createWalletSendRequestSchema, response: payments.walletSendSchema },
  walletSend: { bounded: true, ...mine, method: "GET", path: "/v1/wallet-sends/:id", summary: "One wallet payment; a sent one is looked up by its hash", auth: "session", response: payments.walletSendSchema },
  submitWalletSend: { bounded: true, ...mine, method: "POST", path: "/v1/wallet-sends/:id/signature", summary: "The wallet's signature over exactly the built transaction, which is then sent once", auth: "session", body: payments.submitWalletSendRequestSchema, response: payments.walletSendSchema },
  cancelWalletSend: { bounded: true, ...mine, method: "POST", path: "/v1/wallet-sends/:id/cancel", summary: "Call off a wallet payment that was not sent", auth: "session", body: dto.emptySchema, response: payments.walletSendSchema },
  listPaymentRequests: { bounded: true, method: "GET", path: "/v1/payment-requests", summary: "Requests to and from the actor", auth: "session", query: requests.pageQuery, response: requests.paymentRequestListSchema },
  paymentRequest: { bounded: true, ...mine, method: "GET", path: "/v1/payment-requests/:id", summary: "One request", response: requests.paymentRequestSchema },
  payPaymentRequest: { bounded: true, ...mine, method: "POST", path: "/v1/payment-requests/:id/pay", summary: "Start the payment of a request; the payment routes finish it", body: requests.payPaymentRequestBodySchema, response: requests.payPaymentRequestResponseSchema },
  abandonPaymentRequest: { bounded: true, ...mine, method: "POST", path: "/v1/payment-requests/:id/abandon", summary: "Give up a payment of a request that was not sent", body: dto.emptySchema, response: requests.paymentRequestSchema },
  declinePaymentRequest: { bounded: true, ...mine, method: "POST", path: "/v1/payment-requests/:id/decline", summary: "The payer declines", body: dto.emptySchema, response: requests.paymentRequestSchema },
  cancelPaymentRequest: { bounded: true, ...mine, method: "POST", path: "/v1/payment-requests/:id/cancel", summary: "The requester takes it back", body: dto.emptySchema, response: requests.paymentRequestSchema },
  listReceipts: { bounded: true, method: "GET", path: "/v1/receipts", summary: "The actor's confirmed payments, sent and received", auth: "session", query: requests.pageQuery, response: requests.transferReceiptListSchema },
  exportReceipts: { bounded: true, method: "GET", path: "/v1/receipts/export", summary: "Receipts as CSV", auth: "session", query: requests.exportQuery, response: z.string(), file: "text/csv" },
  receipt: { bounded: true, ...mine, method: "GET", path: "/v1/receipts/:id", summary: "One receipt", response: requests.transferReceiptSchema },
  paymentNotices: { bounded: true, method: "GET", path: "/v1/payment-notices", summary: "What happened to the actor's requests", auth: "session", response: requests.paymentNoticeListSchema },
  readPaymentNotice: { bounded: true, ...mine, method: "POST", path: "/v1/payment-notices/:id/read", summary: "Mark a notice read", body: dto.emptySchema, response: dto.okSchema },
  chatCards: { bounded: true, ...mine, method: "GET", path: "/v1/chats/:id/cards", summary: "Request and payment cards of a direct chat", query: pageQuery, response: requests.chatCardPageSchema },
  myBalances: { bounded: true, method: "GET", path: "/v1/me/balances", summary: "XLM and USDC of the actor's account and linked wallets, read from the ledger", auth: "session", response: payments.balancesSchema },
  receiveAddress: { bounded: true, method: "GET", path: "/v1/me/receive", summary: "Where the actor can be paid, shown only after it was checked", auth: "session", response: payments.receiveAddressSchema },
  activationQuote: { bounded: true, method: "GET", path: "/v1/me/activation", summary: "Whether the actor's account exists and who would pay to create it", auth: "session", response: payments.activationQuoteSchema },
  activateAccount: { bounded: true, method: "POST", path: "/v1/me/activation", summary: "Create the account under a recorded grant; repeat until it is done", auth: "session", body: dto.emptySchema, response: payments.accountActivationSchema },
  ...arrivalRoutes,
  ...departureRoutes,
  ...assetGroupRoutes,
  ...goalRoutes,
  ...exitCheckRoutes,
  ...alertRoutes,
  ...wakeRoutes,
  ...privateRoutes,

  swapAvailability: { bounded: true, method: "GET", path: "/v1/swap-availability", summary: "Whether XLM and USDC can be swapped, and why not", auth: "session", response: swaps.swapAvailabilitySchema },
  listSwaps: { bounded: true, method: "GET", path: "/v1/asset-swaps", summary: "The actor's swaps, newest first", auth: "session", response: swaps.swapListSchema },
  createSwap: { bounded: true, method: "POST", path: "/v1/asset-swaps", summary: "A quoted swap in the actor's own account, with exact terms; the idempotency key identifies it", auth: "session", body: swaps.createSwapRequestSchema, response: swaps.swapSchema },
  swap: { bounded: true, ...mine, method: "GET", path: "/v1/asset-swaps/:id", summary: "Status; a sent swap is looked up, never sent again", response: swaps.swapSchema },
  swapSigningPayload: { bounded: true, ...mine, method: "POST", path: "/v1/asset-swaps/:id/signing-payload", summary: "What the actor is asked to approve, checked against a simulation", body: payments.signingPayloadRequestSchema, response: swaps.swapSigningPayloadSchema },
  authoriseSwap: { bounded: true, ...mine, method: "POST", path: "/v1/asset-swaps/:id/authorizations", summary: "The actor's passkey approval of exactly those terms", body: payments.authorisePaymentRequestSchema, response: swaps.swapSchema },
  submitSwap: { bounded: true, ...mine, method: "POST", path: "/v1/asset-swaps/:id/submit", summary: "Send once; asking again only finds out what happened", body: dto.emptySchema, response: swaps.swapSchema },
  cancelSwap: { bounded: true, ...mine, method: "POST", path: "/v1/asset-swaps/:id/cancel", summary: "Cancel before it is signed", body: dto.emptySchema, response: swaps.swapSchema },

  capabilities: { method: "GET", path: "/v1/capabilities", summary: "Which services this server has", auth: "session", response: dto.capabilitiesSchema },
  healthz: { method: "GET", path: "/healthz", summary: "Liveness with dependency status", auth: "none", response: dto.healthSchema },
  readyz: { method: "GET", path: "/readyz", summary: "Readiness: 503 unless every dependency is up", auth: "none", response: dto.healthSchema },
} as const satisfies Record<string, RouteDef>;

export type Routes = typeof routes;
export type RouteName = keyof Routes;
type Infer<N extends RouteName, K extends string> = Routes[N] extends Record<K, infer S> ? (S extends z.ZodType ? z.infer<S> : undefined) : undefined;
export type RouteParams<N extends RouteName> = Infer<N, "params">;
export type RouteQuery<N extends RouteName> = Infer<N, "query">;
export type RouteBody<N extends RouteName> = Infer<N, "body">;
export type RouteResponse<N extends RouteName> = z.infer<Routes[N]["response"]>;
