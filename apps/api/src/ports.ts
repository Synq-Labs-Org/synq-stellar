/**
 * The services the HTTP layer is built from. Every method takes the actor from the session, never from the request body,
 * and every read or write is scoped to that actor. Methods throw `Refusal`. For anything that can submit a transaction,
 * a `Refusal` promises that nothing was sent; any other error is treated as an unknown outcome.
 */
import type { ExitCheckPort } from "./exit-check/index.ts";
import type { AlertsPort } from "./alerts/index.ts";
import type { WakePort } from "./wake/index.ts";
import type { PrivatePort } from "./private/port.ts";
import type { AccountSendPort } from "./account-send/port.ts";
import type { SigningChoice } from "@sync-stellar/identity";
import type { Invoices } from "@sync-stellar/invoices";
import type { AssetGroupsPort } from "./asset-groups.ts";
import type { GoalsPort } from "./goals/index.ts";
import type { AppendInput, EventPage, Group, LeaveCheck, Left, ListedGroup, Member, Removed, StreamedEvent } from "@sync-stellar/conversation";
import type { StandingPort } from "./adapters/standing.ts";
import type { ClosingPort } from "./closing/index.ts";
import type { MandateParams, PoolIdentity } from "@sync-stellar/mandate";
import type { EventEnvelope } from "@sync-stellar/plugin-sdk";
import type { CompleteProfileRequest, EmailStarted, EmailStartRequest, EmailVerifyRequest, LoginMethods, SessionList, StepRequest, StepUpVerifyRequest, WalletLoginChallengeRequest,
  Proposal, Redemption, InKind, RedeemInKindRequest, Strategies,
  ApproveRecurringRequest, ProposeRecurringRequest, RecurringBuy, RecurringList,
  ChallengeRequest, ChallengeResponse, CompileMandateRequest, CompileMandateResponse, ConfirmPreferencesRequest,
  Account, AccountDeployment, AccountOperation, AccountOperationResult, AddRecoveryRequest, Passkey, PasskeyList, PasskeyRole, PasskeyVerifyRequest, RotationRequest,
  RotationStep, CreateDepositIntentRequest, DepositIntent, Execution, FundingStatus, Invocation, Mandate, Market, OperationKind, OperationResult,
  Activation, AgentRun, FundingBurn, FundingSourceRequest, GroupDeployment, PreferencesResponse, PreparedOperation, RedeemRequest, RepayRequest, SubmitSignatureRequest, User, VaultShares, VaultView, VerifyRequest, componentStatusSchema, Health,
  LinkChallengeDto, LinkChallengeRequest, LinkedWalletDto, LinkVerifyRequest, MyWallets, ActivationQuote, ActivationResult, AuthorisePaymentRequest, Balances, CreatePaymentRequest, PaymentDto, ChatCardPage, NewPaymentRequestBody, PaymentNoticeList, PaymentRequestDto, PayPaymentRequestBody, TransferReceiptDto, PaymentList, PaymentSigningPayload, ReceiveAddress, SigningPayloadRequest,
} from "@sync-stellar/schemas";
import type { PayLinks, Splits } from "@sync-stellar/requests";
import type { ArrivalsPort } from "./arrivals/port.ts";
import type { DeparturesPort } from "./departures/port.ts";
import type { SwapsPort } from "./swaps/port.ts";
import type { WalletSendPort } from "./wallet-send/port.ts";

export interface Session {
  readonly user: User;
  readonly expiresAt: Date;
}

export interface IdentityPort {
  challenge(input: ChallengeRequest, origin: string, address?: string): Promise<ChallengeResponse>;
  /** Consumes the challenge once, checks origin and audience, and issues a fresh opaque token (cookie-safe characters). */
  verify(input: VerifyRequest, origin: string): Promise<Session & { readonly token: string }>;
  /** Null for an unknown, revoked or expired token. */
  resolveSession(token: string): Promise<Session | null>;
  revokeSession(token: string): Promise<void>;
}

/** The browser behind a sign-in request. `flow` is the hash of the cookie that ties a code or challenge to it. */
export interface Browser { readonly flow: string; readonly ip: string; readonly origin: string; readonly platform: string | null }
/** The caller's session where there is one; `hash` names it. */
export interface Holder { readonly userId: string; readonly hash: string }
/** A sign-in carries the token for the cookie; the other results carry none. */
export type SignInOutcome =
  | { readonly result: "SIGNED_IN"; readonly session: Session & { readonly token: string } }
  | { readonly result: "LINKED"; readonly methods: LoginMethods }
  | { readonly result: "CONFIRMED" };

export interface EmailSignInPort {
  readonly enabled: boolean;
  start(browser: Browser, holder: Holder | null, input: EmailStartRequest): Promise<EmailStarted>;
  resend(browser: Browser, holder: Holder | null, challengeId: string): Promise<EmailStarted>;
  verify(browser: Browser, holder: Holder | null, input: EmailVerifyRequest): Promise<SignInOutcome>;
}
export interface WalletSignInPort {
  readonly enabled: boolean;
  challenge(browser: Browser, holder: Holder | null, input: WalletLoginChallengeRequest): Promise<LinkChallengeDto>;
  verify(browser: Browser, holder: Holder | null, input: LinkVerifyRequest): Promise<SignInOutcome>;
}
export interface LoginMethodsPort {
  view(userId: string, sessionHash?: string): Promise<LoginMethods>;
  remove(holder: Holder, methodId: string): Promise<LoginMethods>;
  stepUpChallenge(holder: Holder, origin: string, step: StepRequest): Promise<ChallengeResponse>;
  stepUpVerify(holder: Holder, origin: string, input: StepUpVerifyRequest): Promise<void>;
  sessions(holder: Holder): Promise<SessionList>;
  endSession(holder: Holder, sessionId: string): Promise<void>;
  endAllSessions(userId: string): Promise<void>;
  /** Once, for a member without a username. An invite is acted on only after the name is stored. */
  completeProfile(userId: string, input: CompleteProfileRequest): Promise<void>;
}

/** The actor's own smart account and passkeys. `sessionId` identifies the session for sponsor quotas only. */
export interface AccountPort {
  view(userId: string): Promise<Account>;
  deploy(userId: string, sessionId: string): Promise<AccountDeployment>;
  /** Lookups only, like `view`. */
  passkeys(userId: string, sessionHash?: string): Promise<PasskeyList>;
  passkeyChallenge(userId: string, role: PasskeyRole): Promise<ChallengeResponse>;
  passkeyVerify(userId: string, input: PasskeyVerifyRequest, sessionHash?: string): Promise<Passkey>;
  addRecovery(userId: string, input: AddRecoveryRequest): Promise<AccountOperation>;
  rotate(userId: string, input: RotationRequest): Promise<RotationStep>;
  submit(userId: string, sessionId: string, operationId: string, signature: SubmitSignatureRequest): Promise<AccountOperationResult>;
}

export interface ConversationPort {
  createGroup(userId: string, name: string, holds?: "USDC_ONLY" | "XLM_ONLY" | "MIXED" | "EURC_ONLY"): Promise<Group>;
  /** The maker only, before anything is set up, and only where the group was made with a choice. */
  setGroupHolds(userId: string, groupId: string, holds: "USDC_ONLY" | "XLM_ONLY" | "MIXED" | "EURC_ONLY"): Promise<Group>;
  matchGroupHolds(groupId: string): Promise<void>;
  /** Throws GROUP_NOT_FOUND for a missing group, a non-member and a malformed ID alike. */
  getGroup(userId: string, groupId: string): Promise<Group>;
  listGroups(userId: string): Promise<ListedGroup[]>;
  listMembers(userId: string, groupId: string): Promise<Member[]>;
  postMessage(userId: string, groupId: string, clientKey: string, text: string): Promise<EventEnvelope>;
  appendEvent(userId: string, groupId: string, input: AppendInput): Promise<EventEnvelope>;
  readEvents(userId: string, groupId: string, options: { after?: string; limit?: number }): Promise<EventPage>;
  /** Replay after the cursor, then live, in order and without gaps. Ends when the signal aborts. */
  subscribe(userId: string, groupId: string, options: { after?: string; signal: AbortSignal }): AsyncGenerator<StreamedEvent, void, void>;
  /** Refused, with what is still open, while anything of the member's is in the group or on its way. */
  leaveGroup(userId: string, groupId: string): Promise<Left>;
  checkLeave(userId: string, groupId: string): Promise<LeaveCheck>;
  removeMember(userId: string, groupId: string, targetId: string): Promise<Removed>;
  /** Only the sender, whether or not still in the group. */
  eraseMessage(userId: string, groupId: string, messageId: string): Promise<EventEnvelope>;
}

/** Deployed addresses and observed pools of a group, read from chain. No implementation yet. */
export interface DeploymentContext {
  readonly vault: string;
  readonly authority: string;
  readonly asset: string;
  readonly agent: string;
  readonly networkId: string;
  /** Ledger close time, Unix seconds. */
  readonly now: bigint;
  readonly pools: readonly PoolIdentity[];
  /** The version the mandate contract accepts next; absent when no chain is read. */
  readonly nextVersion?: number;
  /** Members the vault was founded with; a debt rule needs exactly one. */
  readonly founders?: number;
}
export interface GroupPort {
  view(userId: string, groupId: string): Promise<GroupDeployment>;
  deploy(userId: string, groupId: string, sessionId: string): Promise<GroupDeployment>;
}
export interface DeploymentPort {
  compileContext(groupId: string): Promise<DeploymentContext>;
}

/** An invocation built from stored state, waiting for the sponsor to prepare it for signing. */
export interface OperationRequest {
  /** For a signature that is stored and used later: how long it must stay valid. */
  readonly validForSeconds?: number;
  readonly kind: OperationKind;
  readonly groupId: string;
  readonly invocation: Invocation;
  readonly summary: string;
  /** What the operation is about (a deposit intent id), kept with it server side. */
  readonly subject?: string;
}

export interface MandatePort {
  getPreferences(userId: string, groupId: string): Promise<PreferencesResponse>;
  extractPreferences(userId: string, groupId: string): Promise<PreferencesResponse>;
  confirmPreferences(userId: string, groupId: string, input: ConfirmPreferencesRequest): Promise<PreferencesResponse>;
  list(userId: string, groupId: string): Promise<Mandate[]>;
  compile(userId: string, groupId: string, input: CompileMandateRequest): Promise<CompileMandateResponse>;
  /** Throws RESOURCE_NOT_FOUND unless the actor is a member of the mandate's group. */
  approvalRequest(userId: string, mandateHash: string): Promise<OperationRequest>;
  proposalRequest(userId: string, mandateHash: string): Promise<OperationRequest>;
  /** A fully approved mandate of a group the actor belongs to. */
  activationTarget(userId: string, mandateHash: string): Promise<{ groupId: string; contract: string; hash: string }>;
  pauseRequest(userId: string, groupId: string): Promise<OperationRequest>;
  revokeAgentRequest(userId: string, groupId: string): Promise<OperationRequest>;
}
export type { MandateParams };

export interface SponsorPort {
  /** Whether this actor's pending operation is a step out, or takes authority away: how its signature is counted. */
  exitSignature?(userId: string, operationId: string): Promise<boolean>;
  /** Verifies a signed unwind consent and stores it for the redemption worker. Sends nothing. */
  consent(userId: string, operationId: string, signature: SubmitSignatureRequest): Promise<void>;
  /** The member has seen that an earlier approval took effect. */
  acknowledge(userId: string, earlier: string): Promise<void>;
  /** Stores the operation for this actor. Must return exactly the given invocation and summary. */
  prepare(userId: string, request: OperationRequest, choice?: SigningChoice): Promise<PreparedOperation>;
  /** Looks the operation up by ID for this actor only (RESOURCE_NOT_FOUND otherwise) and submits it once. */
  submit(userId: string, operationId: string, signature: SubmitSignatureRequest, sessionId: string): Promise<OperationResult>;
  /** Submits `activate(hash)`, which needs no member's authorization. */
  activate(userId: string, target: { groupId: string; contract: string; hash: string }, sessionId: string): Promise<Activation>;
}

export interface FundingPort {
  /** `key` is the request's idempotency key: the same one finds the same intent again. */
  createDepositIntent(userId: string, groupId: string, input: CreateDepositIntentRequest, key: string): Promise<DepositIntent>;
  operationRequest(userId: string, intentId: string): Promise<OperationRequest>;
  cancelRequest(userId: string, intentId: string): Promise<OperationRequest>;
  burnCalls(userId: string, intentId: string): Promise<FundingBurn>;
  recordSource(userId: string, intentId: string, input: FundingSourceRequest): Promise<void>;
  /** Null when missing or not visible to the actor. */
  status(userId: string, intentId: string): Promise<FundingStatus | null>;
  /** What the funding providers can do right now, from their own probes. */
  capabilities?(): ReturnType<CapabilitiesPort["list"]>;
}
export interface MarketPort {
  snapshot(userId: string, groupId: string): Promise<Market>;
}
export interface VaultPort {
  redemptions(userId: string, groupId: string): Promise<Redemption[]>;
  unwindRequest(userId: string, groupId: string, requestId: string): Promise<OperationRequest>;
  cancelRequest(userId: string, groupId: string, requestId: string): Promise<OperationRequest>;
  view(userId: string, groupId: string): Promise<VaultView>;
  shares(userId: string, groupId: string): Promise<VaultShares>;
  redeemRequest(userId: string, groupId: string, input: RedeemRequest): Promise<OperationRequest>;
  repayRequest(userId: string, groupId: string, input: RepayRequest): Promise<OperationRequest>;
  inKind(userId: string, groupId: string): Promise<InKind>;
  inKindRequest(userId: string, groupId: string, input: RedeemInKindRequest): Promise<OperationRequest>;
}
export interface StrategyPort {
  strategies(userId: string, groupId: string): Promise<Strategies>;
  /** The agent move still without a final answer, or null. */
  proposal(userId: string, groupId: string): Promise<Proposal | null>;
}
/** Every method is scoped to the actor's membership of the buy's group. */
export interface RecurringPort {
  list(userId: string, groupId: string): Promise<RecurringList>;
  propose(userId: string, groupId: string, input: ProposeRecurringRequest): Promise<RecurringBuy>;
  approve(userId: string, id: string, input: ApproveRecurringRequest): Promise<RecurringBuy>;
  stop(userId: string, id: string): Promise<RecurringBuy>;
  capabilities(): ReturnType<CapabilitiesPort["list"]>;
}
export interface AgentPort {
  run(userId: string, groupId: string, key: string): Promise<AgentRun>;
  list(userId: string, groupId: string): Promise<AgentRun[]>;
}
export interface ExecutionReadsPort {
  /** Null when missing or not visible to the actor. */
  get(userId: string, executionId: string): Promise<Execution | null>;
  /** The record of the actor's own signed operation. Null while the server never had its signature. */
  byOperation(userId: string, operationId: string): Promise<Execution | null>;
}
/** Every method is scoped to the actor. `sessionHash` ties a link challenge to the session that asked for it. */
export interface WalletPort {
  view(userId: string): Promise<MyWallets>;
  challenge(userId: string, sessionHash: string, input: LinkChallengeRequest): Promise<LinkChallengeDto>;
  verify(userId: string, sessionHash: string, input: LinkVerifyRequest): Promise<LinkedWalletDto>;
  remove(userId: string, walletId: string): Promise<void>;
  capabilities(): ReturnType<CapabilitiesPort["list"]>;
}
/** Every method is scoped to the actor. */
/** The member's own swaps between XLM and USDC. */
export type { SwapsPort } from "./swaps/port.ts";
export type { WalletSendPort } from "./wallet-send/port.ts";
export interface PaymentPort {
  list(userId: string): Promise<PaymentList>;
  create(userId: string, key: string, input: CreatePaymentRequest): Promise<PaymentDto>;
  get(userId: string, id: string): Promise<PaymentDto>;
  quote(userId: string, id: string): Promise<PaymentDto>;
  signingPayload(userId: string, id: string, input: SigningPayloadRequest, sessionHash?: string): Promise<PaymentSigningPayload>;
  authorise(userId: string, id: string, input: AuthorisePaymentRequest): Promise<PaymentDto>;
  submit(userId: string, id: string): Promise<PaymentDto>;
  cancel(userId: string, id: string): Promise<PaymentDto>;
  balances(userId: string): Promise<Balances>;
  receive(userId: string): Promise<ReceiveAddress>;
  activationQuote(userId: string): Promise<ActivationQuote>;
  activate(userId: string): Promise<ActivationResult>;
  capabilities(): ReturnType<CapabilitiesPort["list"]>;
}
type Page = { before?: string | undefined; limit?: number | undefined };
/** Payment requests, receipts and chat cards. Every method is scoped to the actor. */
export interface RequestPort {
  create(userId: string, contactId: string, key: string, input: NewPaymentRequestBody): Promise<PaymentRequestDto>;
  list(userId: string, page: Page): Promise<{ requests: PaymentRequestDto[] }>;
  get(userId: string, id: string): Promise<PaymentRequestDto>;
  pay(userId: string, id: string, input: PayPaymentRequestBody): Promise<{ intentId: string; request: PaymentRequestDto }>;
  abandon(userId: string, id: string): Promise<PaymentRequestDto>;
  decline(userId: string, id: string): Promise<PaymentRequestDto>;
  cancel(userId: string, id: string): Promise<PaymentRequestDto>;
  receipts(userId: string, page: Page): Promise<{ receipts: TransferReceiptDto[] }>;
  receipt(userId: string, id: string): Promise<TransferReceiptDto>;
  /** CSV text. */
  exportReceipts(userId: string, range: { from?: string | undefined; to?: string | undefined }): Promise<string>;
  cards(userId: string, chatId: string, page: { after?: string | undefined; limit?: number | undefined }): Promise<ChatCardPage>;
  notices(userId: string): Promise<PaymentNoticeList>;
  readNotice(userId: string, id: string): Promise<{ ok: true }>;
  capabilities(): ReturnType<CapabilitiesPort["list"]>;
}
export interface CapabilitiesPort {
  list(): Promise<{ capability: string; status: "ENABLED" | "DISABLED" | "BLOCKED_PROVIDER" | "NOT_RUN"; working?: boolean; lastWorkedAt?: string | null }[]>;
}

export type ComponentStatus = ReturnType<typeof componentStatusSchema.parse>;
export interface HealthPort {
  database(): Promise<ComponentStatus>;
  temporal(): Promise<ComponentStatus>;
  rpc(): Promise<ComponentStatus>;
  services?(): Promise<NonNullable<Health["services"]>>;
  feeAccount?(): Promise<NonNullable<Health["feeAccount"]>>;
  watch?(): Promise<NonNullable<Health["watch"]>>;
}

/** Bills and their pay links. Both refuse where payment requests are not wired. */
export interface SplitPort {
  bills(): Splits;
  links(): PayLinks;
  /** The private pool in use, null where private payments are off. */
  pool(): string | null;
  /** Refuses a session that only showed a mailbox. */
  strong(userId: string, sessionHash: string): Promise<void>;
}
export interface InvoicePort {
  /** Refuses where invoicing is not wired. */
  service(): Invoices;
  capabilities(): Promise<{ capability: string; status: "ENABLED" | "DISABLED" | "NOT_RUN" }[]>;
}

export interface Ports {
  readonly exitCheck: ExitCheckPort;
  readonly alerts: AlertsPort;
  readonly wake: WakePort;
  readonly private: PrivatePort;
  readonly accountSends: AccountSendPort;
  readonly emailSignIn: EmailSignInPort;
  readonly walletSignIn: WalletSignInPort;
  readonly loginMethods: LoginMethodsPort;
  invoices: InvoicePort;
  readonly assetGroups: AssetGroupsPort;
  readonly goals: GoalsPort;
  identity: IdentityPort;
  account: AccountPort;
  conversation: ConversationPort;
  /** How the server reads what a member still has in a group. Without it, a group with a vault cannot be left. */
  standing?: StandingPort;
  /** Closing one's own account. */
  closing: ClosingPort;
  mandate: MandatePort;
  sponsor: SponsorPort;
  group: GroupPort;
  agent: AgentPort;
  recurring: RecurringPort;
  strategy: StrategyPort;
  funding: FundingPort;
  arrivals: ArrivalsPort;
  departures: DeparturesPort;
  wallets: WalletPort;
  payments: PaymentPort;
  requests: RequestPort;
  splits: SplitPort;
  swaps: SwapsPort;
  walletSends: WalletSendPort;
  market: MarketPort;
  vault: VaultPort;
  executions: ExecutionReadsPort;
  capabilities: CapabilitiesPort;
}
