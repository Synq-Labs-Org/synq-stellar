/** What a server does for a service it does not have: a typed refusal, never a stand-in result. */
import type { SwapsPort } from "./swaps/port.ts";
import type { WalletSendPort } from "./wallet-send/port.ts";
import { Refusal } from "@sync-stellar/domain";
import type { EmailSignInPort, LoginMethodsPort, WalletSignInPort, AccountPort, AgentPort, GroupPort, DeploymentPort, FundingPort, IdentityPort, MarketPort, RecurringPort, SponsorPort, StrategyPort, VaultPort, WalletPort, PaymentPort, InvoicePort, RequestPort, Ports, SplitPort } from "./ports.ts";

const unavailable = (capability: string) => async (): Promise<never> => {
  throw new Refusal("CAPABILITY_UNAVAILABLE", { capability });
};

export const unavailableIdentity: IdentityPort = {
  challenge: unavailable("identity"), verify: unavailable("identity"), resolveSession: unavailable("identity"), revokeSession: unavailable("identity"),
};
export const unavailableEmailSignIn: EmailSignInPort = { enabled: false, start: unavailable("sign_in.email"), resend: unavailable("sign_in.email"), verify: unavailable("sign_in.email") };
export const unavailableWalletSignIn: WalletSignInPort = { enabled: false, challenge: unavailable("sign_in.wallet"), verify: unavailable("sign_in.wallet") };
export const unavailableLoginMethods: LoginMethodsPort = {
  view: unavailable("sign_in.methods"), remove: unavailable("sign_in.methods"), stepUpChallenge: unavailable("sign_in.methods"), stepUpVerify: unavailable("sign_in.methods"),
  sessions: unavailable("sign_in.methods"), endSession: unavailable("sign_in.methods"), endAllSessions: unavailable("sign_in.methods"), completeProfile: unavailable("sign_in.methods"),
};
export const unavailableAccount: AccountPort = {
  view: unavailable("account"), deploy: unavailable("account"), passkeys: unavailable("account"), passkeyChallenge: unavailable("account"), passkeyVerify: unavailable("account"),
  addRecovery: unavailable("account"), rotate: unavailable("account"), submit: unavailable("account"),
};
export const unavailableDeployment: DeploymentPort = { compileContext: unavailable("deployment") };
export const unavailableSponsor: SponsorPort = { prepare: unavailable("sponsor"), submit: unavailable("sponsor"), activate: unavailable("sponsor"), consent: unavailable("sponsor"), acknowledge: unavailable("sponsor") };
export const unavailableGroup: GroupPort = { view: unavailable("group.deployment"), deploy: unavailable("group.deployment") };
export const unavailableAgent: AgentPort = { run: unavailable("agent"), list: unavailable("agent") };
export const unavailableFunding: FundingPort = {
  createDepositIntent: unavailable("funding"), status: unavailable("funding"), operationRequest: unavailable("funding"),
  burnCalls: unavailable("funding"), cancelRequest: unavailable("funding"), recordSource: unavailable("funding"),
};
export const unavailableRecurring: RecurringPort = {
  list: unavailable("recurring_buys"), propose: unavailable("recurring_buys"), approve: unavailable("recurring_buys"), stop: unavailable("recurring_buys"),
  capabilities: async () => [{ capability: "recurring_buys", status: "NOT_RUN" }],
};
export const unavailableStrategy: StrategyPort = { strategies: unavailable("strategies"), proposal: unavailable("strategies") };
export const unavailableMarket: MarketPort = { snapshot: unavailable("market") };
export const unavailableWallets: WalletPort = {
  view: unavailable("wallets"), challenge: unavailable("wallets.external"), verify: unavailable("wallets.external"), remove: unavailable("wallets"),
  capabilities: async () => [{ capability: "wallets.external", status: "NOT_RUN" }],
};
export const unavailablePayments: PaymentPort = {
  list: unavailable("payments"), create: unavailable("payments"), get: unavailable("payments"), quote: unavailable("payments"),
  signingPayload: unavailable("payments"), authorise: unavailable("payments"), submit: unavailable("payments"), cancel: unavailable("payments"),
  balances: unavailable("payments"), receive: unavailable("payments"), activationQuote: unavailable("payments.activation"),
  activate: unavailable("payments.activation"),
  capabilities: async () => ["payments", "payments.relayed", "payments.activation", "payments.deposits"]
    .map((capability) => ({ capability, status: "NOT_RUN" as const })),
};
export const unavailableInvoices: InvoicePort = {
  service: () => { throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "invoices" }); },
  capabilities: async () => ["invoices", "checkout.guest"].map((capability) => ({ capability, status: "NOT_RUN" as const })),
};
export const unavailableSplits: SplitPort = {
  bills: () => { throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "requests" }); },
  links: () => { throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "requests" }); },
  strong: unavailable("requests"),
  pool: () => null,
};
export const unavailableRequests: RequestPort = {
  create: unavailable("requests"), list: unavailable("requests"), get: unavailable("requests"), pay: unavailable("requests"),
  abandon: unavailable("requests"), decline: unavailable("requests"), cancel: unavailable("requests"), receipts: unavailable("requests"),
  receipt: unavailable("requests"), exportReceipts: unavailable("requests"), cards: unavailable("requests"), notices: unavailable("requests"), readNotice: unavailable("requests"),
  capabilities: async () => [{ capability: "requests", status: "NOT_RUN" }],
};
export const unavailableVault: VaultPort = {
  view: unavailable("vault"), shares: unavailable("vault"), repayRequest: unavailable("vault"), redeemRequest: unavailable("vault"),
  redemptions: unavailable("vault"), unwindRequest: unavailable("vault"), cancelRequest: unavailable("vault"),
  inKind: unavailable("vault"), inKindRequest: unavailable("vault"),
};
export const unavailableSwaps: SwapsPort = {
  availability: unavailable("swaps"), list: unavailable("swaps"), create: unavailable("swaps"), get: unavailable("swaps"),
  signingPayload: unavailable("swaps"), authorise: unavailable("swaps"), submit: unavailable("swaps"), cancel: unavailable("swaps"),
  capabilities: async () => [{ capability: "swaps", status: "NOT_RUN" }],
};

export const unavailableWalletSends: WalletSendPort = {
  spendable: unavailable("payments.wallet"), create: unavailable("payments.wallet"), get: unavailable("payments.wallet"),
  submit: unavailable("payments.wallet"), cancel: unavailable("payments.wallet"),
};

const noClosing = () => Promise.reject(new Refusal("CAPABILITY_UNAVAILABLE", { capability: "account.closing" }));
export const unavailableClosing: Ports["closing"] = { status: noClosing, check: noClosing, ask: noClosing, keep: noClosing, tick: async () => [] };
