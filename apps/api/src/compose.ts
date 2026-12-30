/** Builds the services. Used by main.ts and by tests, which pass their own chain client and market reader. */
import { createHash } from "node:crypto";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { createPipeline, readContract, type ChainClient, type EnvelopeSigner, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { verifyDeployment } from "@sync-stellar/payments";
import { createArcSource, createFunding, createFundingPort, createStellarPort, type SourcePort } from "@sync-stellar/funding";
import {
  createAccountBindings, createAccountDeployer, createAccounts, createApprovals, createIdentityService, createSessions, TESTNET_SMART_ACCOUNT, type EmailKeys, type SponsorFactory,
} from "@sync-stellar/identity";
import { emailSignInPort } from "./sign-in/email/service.ts";
import type { EmailLimits } from "./sign-in/email/limits.ts";
import {
  addressVal, bytes32Val, createExecutionStore, GROUP_ROLES, GROUP_WASM_PINS, manifestConflicts, verifiedContracts, type Pool, type WasmPins, readUsage } from "@sync-stellar/ledger";
import { checkRoute, createEvmReader, createIrisClient, STELLAR, type AttestationSource, type RouteStatus } from "@sync-stellar/plugin-cctp";
import type { Manifest } from "@sync-stellar/registry";
import { requestByInviteHash } from "@sync-stellar/conversation";
import { TESTNET_PAYMENTS } from "@sync-stellar/schemas";
import { FEES, testnetPrices } from "./payments/config.ts";
import { createWake } from "./wake/index.ts";
import { createSponsor, type Quota, type SponsorDeps, type SponsorPolicy } from "@sync-stellar/sponsor";
import { reviewedPoolCodes } from "@sync-stellar/asset-groups";
import { ASSET_EXIT_KINDS, assetGroupOptions, composeAssetGroups, type AssetGroupsOptions } from "./asset-groups.ts";
import { composeGoals, goalMoney, type GoalOptions } from "./goals/index.ts";
import type { MemberRelayer, PrivateMembers } from "./private-member.ts";
import { accountChecks } from "./account-checks.ts";
import { startPrivate, startRelayer, type RelayerSettings } from "./private/config.ts";
import { personCounts, PERSON_LIMITS } from "./private/limits.ts";
import { oneTimeCalls } from "./private/one-time.ts";
import type { PayInDeps } from "./private/payin.ts";
import { offPrivate } from "./private/port.ts";
import { wiringChecks } from "./wiring-checks.ts";
import { passkeyChecks } from "./passkey-checks.ts";
import { createAccountSends } from "./account-send/service.ts";
import { agentPort } from "./adapters/agent.ts";
import { composeDepartures } from "./departures/compose.ts";
import { composeArrivals, laterInvoices, type ArrivalsComposeOptions } from "./arrivals/compose.ts";
import type { ArrivalInvoicePort } from "./arrivals/service.ts";
import type { Invoices } from "@sync-stellar/invoices";
import { deploymentPort, groupPort, type VaultParameters } from "./adapters/group.ts";
import { standingPort } from "./adapters/standing.ts";
import { createClosing } from "./closing/index.ts";
import { createExitCheck, type ExitCheckService } from "./exit-check/index.ts";
import { composePayments, type PaymentServices } from "./payments/compose.ts";
import type { PaymentsOptions } from "./payments/config.ts";
import { composeSwaps } from "./swaps/compose.ts";
import type { SwapOptions } from "./swaps/config.ts";
import { accountPort, sponsorPort } from "./adapters/identity.ts";
import { marketPort } from "./adapters/market.ts";
import { recurringPort } from "./adapters/recurring.ts";
import { strategyPort } from "./adapters/strategy.ts";
import { vaultPort } from "./adapters/vault.ts";
import { walletPort } from "./adapters/wallets.ts";
import { loginMethodsPort } from "./sign-in/methods.ts";
import { walletSignInPort } from "./sign-in/wallet.ts";
import { readValuation } from "./chain-reads.ts";
import { contractActionPrefix, createContractDeployer, type ContractDeployer } from "./contract-deployer.ts";
import { testnetMarketReader, type MarketReader } from "./market.ts";
import type { DeploymentPort, Ports } from "./ports.ts";
import { recurringChain, venueFinder, type RecurringChain, type VenueConfig } from "./recurring-venue.ts";
import { createReserve, nativeBalance, reserveReporter } from "./sponsor-reserve.ts";

export interface SponsorLimits {
  readonly maxFeeStroops: bigint;
  readonly perSession: Quota;
  readonly perAccount: Quota;
  readonly global: Quota;
}

/** Per UTC day. 1 XLM is 10_000_000 stroops. */
export const DEFAULT_LIMITS: Record<"calls" | "safety" | "safetyShared" | "exit" | "exitShared" | "deployment" | "group" | "receiver", SponsorLimits>
  & { readonly proposalMaxFeeStroops: bigint; readonly heavyExitMaxFeeStroops: bigint; readonly reserveFloorStroops: bigint } = {
  // Proposing a mandate stores every term on chain and pays rent for it: about twice any other call. Activating one writes
  // the active mandate too, and with a second venue in it costs more than the ordinary ceiling. Their quotas are those of calls.
  proposalMaxFeeStroops: 10_000_000n,
  calls: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 100_000_000n, maxOperations: 30 },
    perAccount: { maxStroops: 200_000_000n, maxOperations: 60 }, global: { maxStroops: 5_000_000_000n, maxOperations: 2000 },
  },
  // Ordinary sponsorship stops before the sponsor account would fall below this, so that the rest pays for exits and safety
  // calls. The balance includes what Stellar makes the account hold. Zero turns the check off.
  reserveFloorStroops: 1_000_000_000n,
  // Pause, agent revocation and passkey removal, in two parts like exits below. Nothing else draws on either.
  safety: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 50_000_000n, maxOperations: 4 },
    perAccount: { maxStroops: 50_000_000n, maxOperations: 4 }, global: { maxStroops: 5_000_000_000n, maxOperations: 1000 },
  },
  safetyShared: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 50_000_000n, maxOperations: 6 },
    perAccount: { maxStroops: 50_000_000n, maxOperations: 6 }, global: { maxStroops: 1_000_000_000n, maxOperations: 500 },
  },
  // Applies to unwind_for_exit, redeem_in_kind and pay_out_former, which withdraw from pools or venues and cost more than a request.
  heavyExitMaxFeeStroops: 5_000_000n,
  // Exits (EXIT_CALLS), in two parts. `exit` is each member's own share: repeating calls cannot use up another member's.
  // `exitShared` takes what is over that share, or everything once `exit.global` is used up. Nothing else draws on either.
  exit: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 40_000_000n, maxOperations: 4 },
    perAccount: { maxStroops: 40_000_000n, maxOperations: 4 }, global: { maxStroops: 10_000_000_000n, maxOperations: 1000 },
  },
  exitShared: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 80_000_000n, maxOperations: 8 },
    perAccount: { maxStroops: 80_000_000n, maxOperations: 8 }, global: { maxStroops: 5_000_000_000n, maxOperations: 500 },
  },
  deployment: {
    maxFeeStroops: 5_000_000n, perSession: { maxStroops: 15_000_000n, maxOperations: 3 },
    perAccount: { maxStroops: 25_000_000n, maxOperations: 5 }, global: { maxStroops: 1_000_000_000n, maxOperations: 300 },
  },
  // Group contracts.
  group: {
    maxFeeStroops: 20_000_000n, perSession: { maxStroops: 200_000_000n, maxOperations: 12 },
    perAccount: { maxStroops: 300_000_000n, maxOperations: 20 }, global: { maxStroops: 3_000_000_000n, maxOperations: 500 },
  },
  // Deposit receivers, one per intent: kept apart so intents cannot use up group creation.
  receiver: {
    maxFeeStroops: 20_000_000n, perSession: { maxStroops: 100_000_000n, maxOperations: 10 },
    perAccount: { maxStroops: 150_000_000n, maxOperations: 15 }, global: { maxStroops: 1_500_000_000n, maxOperations: 300 },
  },
};

/** What one sponsored member call may cost and draws on. */
export function callPolicy(fn: string, limits: typeof DEFAULT_LIMITS): SponsorLimits & Pick<SponsorPolicy, "pool" | "overflow" | "memberRestores"> {
  const part = (pool: string, { perSession, perAccount, global }: SponsorLimits) => ({ pool, perSession, perAccount, global });
  // Our fee payer restores nothing for a member: they pay for waking their own data (apps/api/src/wake). Safety calls and
  // a new passkey go as they did before, within their usual ceiling: who pays there is for the owner to decide.
  const mine = { memberRestores: true };
  if (SAFETY_CALLS.has(fn)) return { ...limits.safety, pool: "safety", overflow: part("safety-shared", limits.safetyShared) };
  if (EXIT_CALLS.has(fn)) {
    return {
      ...limits.exit, ...mine, pool: "exit", overflow: part("exit-shared", limits.exitShared),
      ...(fn === "unwind_for_exit" || fn === "redeem_in_kind" || fn === "pay_out_former" ? { maxFeeStroops: limits.heavyExitMaxFeeStroops } : {}),
    };
  }
  // A repayment may be the step before leaving in kind, which a vault with debt refuses, and the server cannot tell it
  // from any other repayment. It is counted as ordinary, and moves to the member's exit share when that has no room.
  if (fn === "repay_debt") return { ...limits.calls, ...mine, overflow: part("exit", limits.exit) };
  if (fn === "add_context_rule") return limits.calls;
  if (fn === "activate") return { ...limits.calls, maxFeeStroops: limits.proposalMaxFeeStroops };
  // Takes the member's shares out of the vault on the way, so it costs what leaving does. Still counted as ordinary.
  if (fn === "give_from_vault") return { ...limits.calls, ...mine, maxFeeStroops: limits.heavyExitMaxFeeStroops };
  return fn === "propose" ? { ...limits.calls, ...mine, maxFeeStroops: limits.proposalMaxFeeStroops } : { ...limits.calls, ...mine };
}

/** No room in this pool, or under this account's floor: another way of paying may be tried, nothing having been sent. */
const NO_ROOM = ["SPONSOR_QUOTA_EXCEEDED", "SPONSOR_BALANCE_LOW", "SPONSOR_BALANCE_UNKNOWN"];

/** Calls that take authority away. */
const SAFETY_CALLS = new Set(["pause", "revoke_agent", "remove_context_rule"]);
/** Calls that take a member's own money out, or free it to go. */
const EXIT_CALLS = new Set(["take_back", "request_redeem", "unwind_for_exit", "cancel_redeem", "redeem_in_kind", "cancel_intent", "pay_out_former"]);

export interface GroupOptions {
  /** Public key of the agent the mandate names. The API never holds its secret. */
  readonly agent: string;
  readonly pins?: WasmPins;
  /** A manifest naming other code than the pins disables everything that depends on the group's contracts. */
  readonly manifest?: Manifest;
  readonly market?: MarketReader;
  readonly asset?: string;
  readonly vault?: VaultParameters;
  /** CCTP: the source chain reader, attestation service and route probe. */
  readonly cctp?: { source: SourcePort; attestations: AttestationSource; route: () => Promise<RouteStatus> };
  /** Spot venues deployed for recurring buys. Without them recurring buys stay unavailable. `chain` is for tests. */
  readonly recurring?: { venues: readonly VenueConfig[]; chain?: RecurringChain };
}

export interface ComposeOptions {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly publicOrigin: string;
  /** The fee sponsor. Without it, sign-in works and everything that would submit is unavailable. */
  readonly sponsor?: EnvelopeSigner;
  /** Pays for exits instead of `sponsor`, on its own sequence lane. Safety calls and everything else stay on `sponsor`. */
  readonly exitSponsor?: EnvelopeSigner;
  /** Payments. Null or absent, which is the default without a pinned router, leaves every payment route unavailable. */
  readonly payments?: PaymentsOptions | null;
  /** Asset groups. Read from the environment when not given. */
  readonly assetGroups?: AssetGroupsOptions;
  /** Goals: a test's own reads. */
  readonly goals?: GoalOptions;
  /** PRIVATE_PREVIEW=1. The relayer may also be attached later. */
  readonly privateMembers?: { readonly enabled: boolean; readonly relayer?: MemberRelayer };
  readonly swaps?: SwapOptions;
  /** The `wallets.external` flag: linking outside wallets. Off unless set. */
  readonly externalWallets?: boolean;
  /** Email sign-in settings. Absent leaves email sign-in unavailable. */
  readonly email?: { readonly keys: EmailKeys; readonly limits?: Partial<EmailLimits> };
  /** The `sign_in.wallet` flag: signing in with an outside wallet. Off unless set. */
  readonly walletLogin?: boolean;
  /** Which chains money may leave to (DEPARTURE_ROUTES). Left out, none is. */
  readonly departureRoutes?: string | undefined;
  /** Which routes from other chains are open (ARRIVAL_ROUTES). Left out, none is. */
  readonly arrivalGate?: ArrivalsComposeOptions["gate"];
  /** The `ACCOUNT_CLOSING` flag: asking to close an account, and the worker that closes it. Off unless set. */
  readonly closing?: boolean;
  /** The `EXIT_CHECK` flag: rehearsing every holder's way out. Off unless set. `work` is its own database connections. */
  readonly exitCheck?: { readonly enabled: boolean; readonly work?: Pool };
  /** Maximum new members created from one address hash per UTC day. */
  readonly registrationsPerIpPerDay?: number;
  /** Accepts the software test authenticator. Its passkeys are labelled EMULATOR. */
  readonly allowEmulator?: boolean;
  readonly limits?: typeof DEFAULT_LIMITS;
  readonly poll?: { attempts: number; intervalMs: number };
  /** How long the bridge route's probe answer is shown before it is asked again. */
  readonly routeCacheMs?: number;
  /** Takes the sponsor reserve lines. They carry pool names and amounts, never who called. */
  readonly log?: (line: string) => void;
  /** Without it the group, funding, vault, market and agent services stay unavailable. */
  readonly groups?: GroupOptions;
}

export interface Composed {
  readonly ports: Partial<Ports>; readonly deployment?: DeploymentPort; readonly payments?: PaymentServices;
  readonly exitCheck?: ExitCheckService;
  /** Starts the private relayer and, where they are switched on and the pool is the named one, private payments. Before the server is built. */
  readonly startPrivate?: (settings: RelayerSettings) => Promise<{ tick(): Promise<string[]>; close(): Promise<void> }>;
  /** Looks up sent transfers out of members' own accounts. Never sends. */
  readonly accountSends?: { tick(): Promise<string[]> } | undefined;
  /** Private members of groups; null without asset groups. */
  readonly privateMembers?: PrivateMembers | null;
  readonly attachMemberRelayer?: (relayer: MemberRelayer) => void;
  readonly attachArrivalInvoices?: (invoices: ArrivalInvoicePort) => void;
  /** Puts the account and passkey checks in front of what moves a business's money. */
  readonly checkInvoices?: (invoices: Invoices) => Invoices;
  /** The account and passkey checks before a pay link names a member as the one paid. */
  readonly checkPayee?: (userId: string) => Promise<void>;
}

export function composePorts(options: ComposeOptions): Composed {
  const { pool, client, sponsor, groups } = options;
  // One key for both would be two sequence lanes on one account, and no second account at all.
  if (sponsor && options.exitSponsor?.publicKey === sponsor.publicKey) throw new Refusal("ENV_INVALID", { invalid: "EXIT_SPONSOR_SECRET_KEY" });
  const origin = new URL(options.publicOrigin).origin;
  const relyingParty = { rpId: new URL(origin).hostname, rpName: "Sync", origins: [origin] };
  const config = { pool, client, relyingParty, ...TESTNET_SMART_ACCOUNT, allowEmulator: options.allowEmulator ?? false };
  const onInvited = (userId: string, hash: string) => requestByInviteHash(options.pool, userId, hash);
  const identity = createIdentityService({ ...config, onInvited });
  const keys = options.email?.keys ?? null;
  const loginMethods = loginMethodsPort({
    pool, client, relyingParty, webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier,
    allowEmulator: options.allowEmulator ?? false, keys, onInvited,
  });
  const walletSignIn = walletSignInPort({
    pool, client, origin, enabled: options.walletLogin ?? false, keys,
    registrationsPerIpPerDay: options.registrationsPerIpPerDay ?? 20,
    viewMethods: (userId) => loginMethods.view(userId),
  });
  const limits = options.limits ?? DEFAULT_LIMITS;
  const poll = options.poll ? { poll: options.poll } : {};
  // One store and one signer: deployments and calls share the sponsor's single sequence lane.
  const store = createExecutionStore(pool);
  const ports: Partial<Ports> = {
    standing: standingPort(client),
    closing: createClosing({ pool, client, keys, enabled: options.closing ?? false, goals: goalMoney(client, options.goals) }),
    identity, loginMethods, walletSignIn, wallets: walletPort({ pool, client, pins: TESTNET_SMART_ACCOUNT, origin, external: options.externalWallets ?? false }),
    ...(options.email ? {
      emailSignIn: emailSignInPort({
        pool, keys: options.email.keys, networkId: client.network.networkId,
        sessions: createSessions(pool, { ttlSeconds: 12 * 3600, now: Date.now }),
        registrationsPerIpPerDay: options.registrationsPerIpPerDay ?? 20,
        view: (userId) => loginMethods.view(userId),
        ...(options.email.limits ? { limits: options.email.limits } : {}),
        ...(options.log ? { log: options.log } : {}),
      }),
    } : {}),
  };

  const bindings = createAccountBindings(config);
  const checked = accountChecks(pool, bindings);
  let accountSends: ReturnType<typeof createAccountSends> | undefined;
  const current = passkeyChecks(pool, client, TESTNET_SMART_ACCOUNT.webauthnVerifier);
  // Switched off, linking is refused as unavailable with nothing read.
  if (options.externalWallets) ports.wallets = current.wallets(ports.wallets!);
  // What anything but an exit or a safety call reserves through: refused near the floor, or with the balance unread.
  const reserve = sponsor ? createReserve({
    source: sponsor.publicKey, minimumStroops: limits.reserveFloorStroops, balance: () => nativeBalance(client, sponsor.publicKey),
  }) : null;
  const ordinary = reserve?.keeping(store) ?? store;
  let memberRelayer = options.privateMembers?.relayer ?? null;
  let privateMembers: PrivateMembers | null = null;
  const attachMemberRelayer = (relayer: MemberRelayer) => { memberRelayer = relayer; };

  let payIn: PayInDeps | null = null;
  let departureSigning: { approvals: ReturnType<typeof createApprovals>; sponsorFor: SponsorFactory; origin: string } | null = null;
  let privatePoolId: string | null = null;
  const privacy = async (settings: RelayerSettings) => {
    privatePoolId = settings.pool;
    const sender = startRelayer(settings, { pool, client });
    // One queue for the relayer's account, whoever asks.
    attachMemberRelayer({
      address: sender.relayer, lookup: sender.outcome,
      send: ({ effect, exit, build, admit }) => sender.send({ kind: exit ? "MEMBER_EXIT" : "MEMBER", effect, nullifiers: [], deadline: null, build, admit }),
    });
    const started = settings.service
      && await startPrivate({ ...settings.service, pool: settings.pool }, { pool, client, sender, relyingParty, payIn, log: options.log ?? (() => {}) });
    // Without the feature, a private member's one-time address can still bring its money and reserve home.
    const port = started ? started.port
      : { ...offPrivate, ...oneTimeCalls({ pool, client, sender, counts: personCounts(PERSON_LIMITS), privatePool: settings.pool, enabled: false }) };
    Object.assign(ports, { private: current.private(port) });
    return started || { tick: () => sender.tick(), close: async () => {} };
  };

  if (sponsor) {
    const { maxFeeStroops, ...quotas } = limits.deployment;
    const deployer = createAccountDeployer({ client, store: ordinary, signer: sponsor, maxFeeStroops, quotas, ...poll });
    const approvals = createApprovals({ ...config, sponsorAddress: sponsor.publicKey });
    // With the payment contracts configured, an account is made where Receive and a first payment already say it will be.
    const factory = options.payments?.deployment;
    const shownAccount = factory && (async (userId: string) => {
      await verifyDeployment(client, factory, TESTNET_SMART_ACCOUNT);
      const shown = await payments!.payments.who.newAccount(userId);
      return { factory: factory.accountFactory, credentialId: shown.credentialId, address: shown.address };
    });
    const accounts = createAccounts({ ...config, sponsorAddress: sponsor.publicKey, approvals, deployer, ...(shownAccount ? { shownAccount } : {}) });
    const report = reserveReporter({
      pool, client, sponsorAddress: sponsor.publicKey, limits, log: options.log ?? (() => {}),
      ...(options.exitSponsor ? { exitSponsorAddress: options.exitSponsor.publicKey } : {}),
    });
    /** `drawsOn` names the protected pool to report on once the call has ended. */
    const sponsored = (deps: Pick<SponsorDeps, "store" | "signer" | "policy" | "verifyEffect">, drawsOn = deps.policy.pool) => {
      const inner = createSponsor({ client, ...poll, ...deps });
      // Not awaited: a report never delays a call or changes its outcome.
      return { sponsor: (request: Parameters<typeof inner.sponsor>[0]) => inner.sponsor(request).finally(() => void report(drawsOn)) };
    };
    /** Reads the mandate back after activation; other calls found unresolved in the shared lane are left alone. */
    const verifyActivation = async (record: ExecutionRecord) => {
      const call = record.expected.call as { contract?: string; fn?: string; args?: string[] } | undefined;
      if (call?.fn !== "activate" || !call.contract || !call.args?.[0]) return null;
      const expected = Buffer.from(scValToNative(xdr.ScVal.fromXdr(call.args[0], "base64")) as Uint8Array).toString("hex");
      const active = (await readContract(client, call.contract, "active")).value as { hash?: Uint8Array } | null | undefined;
      const actual = active?.hash ? Buffer.from(active.hash).toString("hex") : null;
      return { ok: actual === expected, effect: { activeHash: actual } };
    };
    const exitSigner = options.exitSponsor ?? sponsor;
    // The first allowed call is the one sponsored.
    const sponsorFor: SponsorFactory = (allow) => {
      const { fn } = allow[0]!;
      const policy = { allow, ...callPolicy(fn, limits) };
      if (fn === "repay_debt") {
        // Ordinary first, from the main account and above its floor; only then the exit share, from the exits' account.
        const { overflow, ...primary } = policy;
        const first = sponsored({ store: ordinary, signer: sponsor, policy: primary });
        const second = sponsored({ store, signer: exitSigner, policy: { ...primary, ...overflow! } });
        return { sponsor: (request) => first.sponsor(request).catch((error: unknown) => {
          if (!(error instanceof Refusal && NO_ROOM.includes(error.code))) throw error;
          return second.sponsor({ ...request, requestKey: `${request.requestKey}:exit` });
        }) };
      }
      const reserved = SAFETY_CALLS.has(fn) || EXIT_CALLS.has(fn);
      return sponsored({
        store: reserved ? store : ordinary, signer: EXIT_CALLS.has(fn) ? exitSigner : sponsor, policy,
        ...(fn === "activate" ? { verifyEffect: verifyActivation } : {}),
      });
    };
    // A new passkey rule, from the account route only: ordinary first, then this member's own safety share, and once that
    // or the safety pool is used up, the shared one. There it leaves room that only pause and agent revocation may take.
    // One row and one account every way, so what tracks a passkey change finds it under its one key.
    const recoverySponsorFor: SponsorFactory = (allow) => ({
      sponsor: async (request) => {
        const { perSession, perAccount, global } = limits.safety;
        const fits = async (kind: "SESSION" | "ACCOUNT" | "GLOBAL", id: string, quota: Quota) => {
          const used = await readUsage(pool, kind, id);
          return used.operations < quota.maxOperations && used.feeStroops + limits.calls.maxFeeStroops <= quota.maxStroops;
        };
        const own = await fits("SESSION", `safety:${request.sessionId}`, perSession)
          && await fits("ACCOUNT", `safety:${request.accountId}`, perAccount) && await fits("GLOBAL", "safety", global);
        const shared = limits.safetyShared;
        const spare = ({ maxOperations, maxStroops }: Quota): Quota => {
          const stroops = maxStroops - 2n * shared.maxFeeStroops;
          return { maxOperations: Math.max(0, maxOperations - 2), maxStroops: stroops > 0n ? stroops : 0n };
        };
        const overflow = own ? { pool: "safety", perSession, perAccount, global } : {
          pool: "safety-shared", perSession: spare(shared.perSession), perAccount: spare(shared.perAccount),
          global: { maxOperations: Math.floor(shared.global.maxOperations / 2), maxStroops: shared.global.maxStroops / 2n },
        };
        return sponsored({ store: reserve!.keepingPrimary(store), signer: sponsor, policy: { allow, ...limits.calls, overflow } }, overflow.pool).sponsor(request);
      },
    });
    const approvalsFor = (approvalTtlSeconds: number) => createApprovals({ ...config, sponsorAddress: sponsor.publicKey, approvalTtlSeconds });
    payIn = { approvals, sponsorFor, origin };
    Object.assign(ports, { wake: createWake({ pool, client, origin, approvals, sponsorFor, anyAccount: sponsor.publicKey, recipient: sponsor.publicKey,
      usdc: { prices: options.payments?.prices ?? testnetPrices(client), fees: options.payments?.fees ?? FEES, recipient: (options.payments?.deployment ?? TESTNET_PAYMENTS).feeRecipient } }) });
    accountSends = createAccountSends({ pool, client, origin, approvals, sponsorFor, bindings, reconcile: deployer.reconcile });
    Object.assign(ports, { accountSends: current.accountSends(accountSends) });
    departureSigning = { approvals, sponsorFor, origin };
    const deps = {
      pool, client, origin, identity, approvals, approvalsFor, accounts, deployer, sponsorFor, recoverySponsorFor,
      // Someone out of the chat may still sign what takes their own shares out or stops the agent.
      holderExit: async (userId: string, groupId: string, kind: string) =>
        (ASSET_EXIT_KINDS.has(kind) && (await ports.assetGroups!.stillHolds(userId, groupId)))
        || (kind === "GOAL_TAKE_BACK" && (await ports.goals!.mayTakeBack(userId, groupId))),
    };
    Object.assign(ports, { account: accountPort(deps), sponsor: checked.sponsor(current.sponsor(sponsorPort(deps))) });
    const asset = composeAssetGroups({
      pool, client, origin, sponsor, store: ordinary, approvals, limits: limits.group, inner: ports.sponsor!, agent: groups?.agent ?? null,
      options: options.assetGroups ?? assetGroupOptions(process.env), // New rules may name any listed pool that runs the listed code; what is supplied is judged again when it is.
      market: () => groups?.market ?? { ...testnetMarketReader(client, client.network.rpcUrl), pools: () => reviewedPoolCodes(client) }, ...poll,
      privateMembers: options.privateMembers && { enabled: options.privateMembers.enabled, relayer: () => memberRelayer },
    });
    privateMembers = asset.privateMembers;
    Object.assign(ports, { sponsor: asset.sponsor, assetGroups: checked.assetGroups(asset.assetGroups) });
    const goal = composeGoals({
      pool, client, origin, approvals, payer: sponsor.publicKey, inner: ports.sponsor!, ...(options.goals ? { options: options.goals } : {}),
      contracts: () => [
        ...(privatePoolId ? [privatePoolId] : []),
        ...Object.values(options.payments?.deployment ?? {}).filter((v): v is string => typeof v === "string" && /^C[A-Z2-7]{55}$/.test(v)),
      ],
    });
    Object.assign(ports, { sponsor: goal.sponsor, goals: goal.goals });
  }
  // Reads and simulations only. The fee payer's address is all it is given of the sponsor.
  const exitCheck = createExitCheck({
    enabled: options.exitCheck?.enabled ?? false, pool, work: options.exitCheck?.work ?? pool, client,
    webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, payer: (options.exitSponsor ?? sponsor)?.publicKey ?? null,
    maxFeeStroops: limits.heavyExitMaxFeeStroops, ...(options.log ? { log: options.log } : {}),
    privatePayer: () => memberRelayer?.address ?? null,
  });
  Object.assign(ports, { exitCheck });
  const pins = groups?.pins ?? GROUP_WASM_PINS;
  const mismatched = groups?.manifest ? manifestConflicts(groups.manifest, pins) : [];
  // Payments need no group; deposits into one need the pinned group code to be the code in use.
  const payments = options.payments
    ? composePayments({ pool, client, relyingParty, pins: groups && !mismatched.length ? pins : null, options: options.payments, ...(options.poll ? { poll: options.poll } : {}) })
    : undefined;
  if (payments) Object.assign(ports, { payments: current.payments(payments.payments.port), requests: current.requests(payments.requests.port) });
  if (payments) Object.assign(ports, { walletSends: checked.walletSends(current.walletSends(payments.walletSends.port)) });
  const swaps = payments && options.swaps
    ? composeSwaps({ pool, client, relyingParty, payments, paymentOptions: options.payments!, options: options.swaps, ...(options.poll ? { poll: options.poll } : {}) })
    : undefined;
  if (swaps) Object.assign(ports, { swaps: current.swaps(swaps.port) });
  // Money out needs no group: it is the member's own account and nothing else.
  Object.assign(ports, { departures: current.departures(composeDepartures({
    pool, client, opened: options.departureRoutes, ...(departureSigning ? { signing: departureSigning } : {}),
  })) });
  // The worker's one pass finds out about both.
  const paid = payments ? { payments: swaps ? { ...payments, tick: async () => [...await payments.tick(), ...await swaps.tick()] } : payments } : {};
  if (!groups) return { ports, exitCheck, privateMembers, accountSends, startPrivate: privacy, ...paid };

  const wired = wiringChecks(pool, client, pins);
  if (ports.sponsor) ports.sponsor = wired.sponsor(ports.sponsor);
  // Left unwired, so every route answers CAPABILITY_UNAVAILABLE and /v1/capabilities says so.
  if (mismatched.length) return { ports, exitCheck, privateMembers, accountSends, startPrivate: privacy, ...paid };

  const market = groups.market ?? testnetMarketReader(client, client.network.rpcUrl);
  const asset = groups.asset ?? STELLAR.usdc;
  const deployerFor = (kind: "group" | "receiver"): ContractDeployer | undefined => {
    if (!sponsor) return undefined;
    const { maxFeeStroops, ...quotas } = limits[kind];
    const allowedWasm = kind === "receiver" ? [pins["deposit-receiver"]] : GROUP_ROLES.map((r) => pins[r]);
    return createContractDeployer({ client, store: ordinary, signer: sponsor, allowedWasm, maxFeeStroops, quotas, pool: kind, ...poll });
  };
  const contracts = deployerFor("group");
  const receivers = deployerFor("receiver");
  let deployment = deploymentPort({ pool, client, pins, agent: groups.agent, pools: () => market.pools() });
  if (groups.recurring) {
    const chain = groups.recurring.chain ?? recurringChain({ pool, client, pins, find: venueFinder(client, groups.recurring.venues) });
    const base = deployment;
    // The group's own venue becomes a pool a new mandate may name, under the protocol "soroswap".
    deployment = {
      async compileContext(groupId) {
        const context = await base.compileContext(groupId);
        const { venue } = await chain.read(groupId);
        return venue ? { ...context, pools: [...context.pools, { protocol: "soroswap", pool: venue.address, wasmHash: venue.wasmHash, asset: venue.route.base }] } : context;
      },
    };
    ports.recurring = checked.recurring(current.recurring(recurringPort({ pool, chain, agent: groups.agent, networkId: client.network.networkId, relyingParty })));
  }
  const shared = { pool, client, pins, market };
  Object.assign(ports, {
    group: checked.group(groupPort({ pool, client, pins, asset, ...(contracts ? { deployer: contracts } : {}), ...(groups.vault ? { vault: groups.vault } : {}) })),
    vault: vaultPort(shared), market: marketPort(shared), agent: agentPort(shared), strategy: strategyPort(shared),
  });

  // The API only records and reads deposits: it sends nothing on their behalf, so its pipeline cannot sign.
  const refuse = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "api" }); };
  const unsigned = createPipeline({ client, store, envelopeSigner: { publicKey: sponsor?.publicKey ?? groups.agent, signEnvelope: refuse } });
  const cctp = groups.cctp ?? (() => {
    const evm = createEvmReader();
    return { source: createArcSource(), attestations: createIrisClient(), route: () => checkRoute(evm, client) };
  })();
  const funding = createFunding(pool, {
    stellar: createStellarPort({ client, pipeline: unsigned, source: sponsor?.publicKey ?? groups.agent, maxFeeStroops: 0n, db: pool }),
    ...cctp, receiverWasmHash: pins["deposit-receiver"], now: () => Math.floor(Date.now() / 1000),
  }, { cctpAsset: asset });
  const receiver = receivers && ((key: string) => {
    const salt = createHash("sha256").update(`sync-stellar/receiver/${key}`).digest();
    const address = receivers.addressOf(salt);
    return {
      address,
      async deploy(intent: import("@sync-stellar/funding").DepositIntent): Promise<void> {
        const failed = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${contractActionPrefix(address)}%`]);
        await receivers.deploy({
          sessionId: intent.userId, accountId: intent.userId, groupId: intent.groupId, wasmHash: pins["deposit-receiver"], salt,
          constructorArgs: [addressVal(intent.vault), addressVal(intent.asset), bytes32Val(intent.id), addressVal(intent.member), addressVal(intent.recovery)] satisfies xdr.ScVal[],
        }, failed.rows[0]!.n + 1);
      },
    };
  });
  // The probe makes a dozen reads on two chains, so its answer is kept briefly. A burn still probes for itself.
  let probed: { at: number; status: Promise<boolean> } | null = null;
  const routeEnabled = (): Promise<boolean> => {
    if (!probed || Date.now() - probed.at >= (options.routeCacheMs ?? 30_000)) {
      probed = { at: Date.now(), status: cctp.route().then((r) => r.enabled, () => false) };
    }
    return probed.status;
  };
  const capabilities = async () => [{ capability: "funding.cctp", status: (await routeEnabled()) ? "ENABLED" as const : "BLOCKED_PROVIDER" as const }];
  const fundingPort = createFundingPort({
    pool, funding,
    contracts: (groupId) => verifiedContracts(pool, client, pins, groupId),
    quote: async (vault) => {
      const v = await readValuation(client, vault);
      return { ledger: v.ledger, totalShares: v.total_shares, nav: v.nav, debt: v.debt };
    },
    ...(receiver ? { receiver } : {}),
  });
  ports.funding = checked.funding(wired.funding({ ...fundingPort, capabilities }));
  // Invoices are composed after this, and hand themselves in.
  const arrivalInvoices = laterInvoices();
  ports.arrivals = current.arrivals(composeArrivals({
    pool, client, store: ordinary, limits: limits.receiver, invoices: arrivalInvoices.port, ...(sponsor ? { sponsor } : {}), ...(ports.assetGroups ? { groups: ports.assetGroups } : {}), ...(options.arrivalGate ? { gate: options.arrivalGate } : {}), ...poll,
  }));
  return { ports, exitCheck, privateMembers, accountSends, startPrivate: privacy, deployment, ...paid, attachArrivalInvoices: arrivalInvoices.attach, checkInvoices: (invoices) => current.invoices(checked.invoices(invoices)), checkPayee: async (userId) => { await checked.payee(userId); await current.payee(userId); } };
}
