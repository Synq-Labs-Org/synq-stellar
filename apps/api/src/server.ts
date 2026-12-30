import { createHash, randomBytes } from "node:crypto";
import type { SigningChoice } from "@sync-stellar/identity";
import { fileURLToPath } from "node:url";
import fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { asOneAction, unanswered } from "@sync-stellar/chain-stellar";
import { createEventHub } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { readWorkerPasses, WORKER_SERVICES, type WorkerService } from "@sync-stellar/ledger";
import {
  API_SECURITY_HEADERS, ASSET_EXIT_ROUTES, assetRegistrySchema, openApiDocument, PHOTO_CONTENT_SECURITY_POLICY, routes, withinBounds, BOUNDS, GENERAL_BOUNDS, type ErrorCode, type Health, type OperationKind, type PreparedOperation, type RouteBody, type RouteDef,
  type RouteName, type RouteParams, type RouteQuery, type RouteResponse, type SignInResult,
} from "@sync-stellar/schemas";
import { assetGroupHandlers, unavailableAssetGroups } from "./asset-groups.ts";
import { goalHandlers, unavailableGoals } from "./goals/index.ts";
import { conversationPort } from "./adapters/conversation.ts";
import type { Assistant } from "./assistant/index.ts";
import type { Memory } from "./assistant/memory.ts";
import { arrivalHandlers, unavailableArrivals } from "./arrivals/port.ts";
import { departureHandlers, unavailableDepartures } from "./departures/port.ts";
import { executionReadsPort } from "./adapters/executions.ts";
import { offExitCheck } from "./exit-check/index.ts";
import { offAlerts } from "./alerts/index.ts";
import { offWake } from "./wake/index.ts";
import { offPrivate } from "./private/port.ts";
import { unavailableAccountSends } from "./account-send/port.ts";
import { mandatePort } from "./adapters/mandate.ts";
import { ASSET_REGISTRY_VERSION, ASSETS } from "@sync-stellar/registry";
import { peoplePort } from "./adapters/people.ts";
import { openIntents } from "./open-intents.ts";
import { describeError, publicError, statusOf } from "./errors.ts";
import { idempotencyStore } from "./idempotency.ts";
import { invoiceReplays, madeBy } from "./invoices/replay.ts";
import type { Browser, DeploymentPort, HealthPort, Holder, OperationRequest, Ports, Session, SignInOutcome } from "./ports.ts";
import { TokenBucketLimiter, type RateLimitConfig } from "./rate-limit.ts";
import { startStream } from "./sse.ts";
import { wellKnown } from "./well-known.ts";
import { RESEND_WEBHOOK_PATH, resendWebhook, type ResendWebhookOptions } from "./sign-in/email/webhook.ts";
import {
  unavailableAccount, unavailableEmailSignIn, unavailableLoginMethods, unavailableWalletSignIn, unavailableAgent, unavailableDeployment, unavailableGroup, unavailableFunding, unavailableIdentity, unavailableMarket, unavailableRecurring, unavailableStrategy, unavailableSponsor, unavailableVault, unavailableWallets, unavailablePayments, unavailableRequests, unavailableSplits, unavailableSwaps, unavailableWalletSends, unavailableInvoices, unavailableClosing,
} from "./unavailable.ts";

/** Which background service a capability needs, beyond being wired. */
const WORKS_BY: Record<string, WorkerService> = {
  vault: "withdrawals", funding: "tasks", "funding.cctp": "tasks", agent: "agent", invoices: "invoices",
};

/** Adds whether that service finished a pass lately, so that "enabled" alone is not taken to mean working. */
async function withWork(pool: Pool, list: Awaited<ReturnType<Ports["capabilities"]["list"]>>) {
  const passes = await readWorkerPasses(pool).catch(() => null);
  return list.map((entry) => {
    const service = Object.hasOwn(WORKS_BY, entry.capability) ? WORKS_BY[entry.capability] : undefined;
    return service && passes ? { ...entry, working: passes[service].running, lastWorkedAt: passes[service].lastWorkedAt } : entry;
  });
}

/** What `/v1/capabilities` answers for these services. Sync's AI reads the same list. */
export function capabilityList(pool: Pool, given: Partial<Ports>, deployment?: DeploymentPort): Ports["capabilities"]["list"] {
  return async () => withWork(pool, [...Object.entries({
    conversation: true, preferences: true, "mandate.compile": deployment, identity: given.identity, account: given.account, sponsor: given.sponsor,
    "group.deployment": given.group, funding: given.funding, market: given.market, vault: given.vault, agent: given.agent, strategies: given.strategy, executions: true,
  }).map(([capability, wired]) => ({ capability, status: wired ? "ENABLED" as const : "NOT_RUN" as const })),
    ...(await given.funding?.capabilities?.() ?? []), ...(await (given.recurring ?? unavailableRecurring).capabilities()),
    ...(await (given.wallets ?? unavailableWallets).capabilities()),
    ...(await (given.payments ?? unavailablePayments).capabilities()), ...(await (given.requests ?? unavailableRequests).capabilities()),
    ...(await (given.invoices ?? unavailableInvoices).capabilities()),
    ...(await (given.swaps ?? unavailableSwaps).capabilities())]);
}

export interface ServerOptions {
  /** The web app's origin. It decides the origin check and whether the cookie is Secure. */
  readonly publicOrigin: string;
  readonly pool: Pool;
  readonly health: HealthPort;
  /** Services without an implementation yet refuse with CAPABILITY_UNAVAILABLE. */
  readonly ports?: Partial<Ports>;
  readonly deployment?: DeploymentPort;
  readonly logger?: false | { level: string; stream?: { write(line: string): void } };
  readonly rateLimits?: {
    ip?: RateLimitConfig;
    /** Requests carrying a session cookie already known to work, on session-authenticated routes only. */
    knownIp?: RateLimitConfig;
    anonymous?: RateLimitConfig;
    /** Signed-in requests, by session and by member: those that change something, and separately those that only read. */
    session?: RateLimitConfig; account?: RateLimitConfig; sessionReads?: RateLimitConfig; accountReads?: RateLimitConfig;
    /** Username checks by address, and person searches by member. */
    names?: RateLimitConfig; search?: RateLimitConfig;
    /** Attempts to link a wallet, by member. */
    walletLinks?: RateLimitConfig;
    /** Preparing and sending a guest's payment, by address. */
    guestPay?: RateLimitConfig;
    arrivalReports?: RateLimitConfig;
  };
  readonly bodyLimit?: number;
  /** Addresses or CIDRs of reverse proxies whose X-Forwarded-For is believed. None by default. */
  readonly trustedProxies?: readonly string[];
  readonly registrationsPerIpPerDay?: number;
  readonly stream?: { heartbeatMs?: number; drainTimeoutMs?: number; pollMs?: number; maxPerAccount?: number };
  /** Sync's AI. Without it, which is the default, none of its routes exist and nothing below differs. */
  readonly assistant?: Assistant | undefined;
  /** What Sync remembers. Also with the AI off. */
  readonly memory?: Memory | undefined;
  /** Registers POST /v1/webhooks/resend when configured with a Svix signing secret. */
  readonly emailWebhook?: ResendWebhookOptions;
}

interface Context<N extends RouteName> {
  readonly session: Session;
  readonly token: string;
  /** What this request says about which passkey signs. */
  readonly choice: SigningChoice;
  readonly params: RouteParams<N>;
  readonly query: RouteQuery<N>;
  readonly body: RouteBody<N>;
  /** Present on every mutation. */
  readonly key: string;
  readonly ip: string;
  /** The flow cookie's value, or null. */
  readonly flow: string | null;
  readonly platform: string | null;
  readonly reply: FastifyReply;
}
type Handlers = { [N in RouteName]: (ctx: Context<N>) => Promise<RouteResponse<N>> };

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** Stack frames name files under wherever the app is installed, which can name a user. Keep them relative. */
const withoutRoot = (failure: ReturnType<typeof describeError>) =>
  ({ ...failure, at: failure.at.map((frame) => frame.replaceAll(`file://${ROOT}`, "").replaceAll(ROOT, "")) });

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const stable = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v) ?? "";

/**
 * The calls a member makes, signed in, to leave or to take authority away: the reads on the way included. They are
 * counted apart and per account. `submitSignature` serves every group operation, so it is one of them only when the
 * stored operation is.
 */
export const EXIT_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>([
  "authSession", "listGroups", "getGroup", "account", "passkeys", "addRecovery", "passkeyChallenge", "passkeyVerify", "rotatePasskey",
  "submitAccountSignature", "execution", "vault", "redemptions", "redeem", "redemptionUnwind", "redemptionCancel", "consentOperation",
  "submitSignature", "acknowledgeEarlier", "repayDebt", "funding", "fundingCancellation", "strategies", "inKind", "redeemInKind", "listMandates", "pause", "revokeAgent",
  ...ASSET_EXIT_ROUTES,
  // A one-time address bringing money and its reserve home.
  "privateAddressCallPrepare", "privateAddressCall", "privateAddressClosePrepare", "privateAddressClose",
  // Euros moving on from the member's own account, the last step out of a euro group.
  "createAccountSend", "accountSend", "submitAccountSend",
  // Money back out of a goal.
  "goalsHeld", "goals", "goal", "takeBackFromGoal",
  // Waking data a step out needs (src/wake).
  "wakeQuote", "wakeWallet", "submitWakeWallet", "wakePayment", "submitWakePayment",
]);
/** Sessions found working lately, by the hash of their token. */
const KNOWN_SESSIONS = 50_000;
/**
 * AI routes registered outside `routes` that require a working session. `/v1/assistant/health` stays out because it is
 * unauthenticated, so it never gets the roomier known-session address bucket.
 */
const AI_SESSION_ROUTES: ReadonlySet<string> = new Set([
  "/v1/assistant",
  "/v1/assistant/me",
  "/v1/assistant/turns",
  "/v1/assistant/turns/:turnId",
  "/v1/assistant/turns/:turnId/stop",
  "/v1/assistant/turns/:turnId/wrong",
  "/v1/assistant/turns/:turnId/options/:option",
  "/v1/assistant/memory",
  "/v1/assistant/wishes",
  "/v1/assistant/wishes/:wishId",
  "/v1/assistant/wishes/:wishId/keep",
  "/v1/assistant/wishes/:wishId/undo",
  "/v1/groups/:id/assistant",
  "/v1/groups/:id/assistant/consent",
  "/v1/groups/:id/assistant/catch-up",
  "/v1/groups/:id/assistant/turns",
  "/v1/groups/:id/assistant/wishes",
  "/v1/assistant/turns/:turnId/understood",
  "/v1/groups/:id/assistant/marks",
  "/v1/groups/:id/assistant/marks/withdraw",
  "/v1/groups/:id/assistant/marks/fill",
]);

/** A session known to work never gets less room at its address than a request nobody knows. */
const knownIpDefault = (ip: RateLimitConfig | undefined): RateLimitConfig => ({
  capacity: Math.max(480, ip?.capacity ?? 0), refillPerSecond: Math.max(20, ip?.refillPerSecond ?? 0),
});

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function cookieValue(header: string | undefined, name: string): string | null {
  const values = (header ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`));
  // Two cookies of one name means someone planted one: trust neither.
  const value = values.length === 1 ? values[0]!.slice(name.length + 1) : "";
  return /^[A-Za-z0-9._~-]{16,512}$/.test(value) ? value : null;
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const origin = new URL(options.publicOrigin);
  const secure = !LOCAL_HOSTS.has(origin.hostname);
  if (secure && origin.protocol !== "https:") throw new Error("the public origin must be https outside localhost");
  const cookieName = secure ? "__Host-sync_session" : "sync_session";
  const cookie = (value: string, maxAge: number): string =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

  // Ties a code or a wallet challenge to the browser that asked for it. It signs nobody in.
  const flowName = secure ? "__Host-sync_flow" : "sync_flow";
  const flowCookie = (value: string): string => `${flowName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600${secure ? "; Secure" : ""}`;

  const hub = createEventHub(options.pool, options.stream?.pollMs === undefined ? {} : { pollMs: options.stream.pollMs });
  const conversation = options.ports?.conversation ?? conversationPort(options.pool, hub, options.ports?.standing);
  const people = peoplePort(options.pool, hub);
  const given = options.ports ?? {};
  const ports: Ports = {
    identity: given.identity ?? unavailableIdentity,
    emailSignIn: given.emailSignIn ?? unavailableEmailSignIn,
    walletSignIn: given.walletSignIn ?? unavailableWalletSignIn,
    loginMethods: given.loginMethods ?? unavailableLoginMethods,
    account: given.account ?? unavailableAccount,
    closing: given.closing ?? unavailableClosing,
    conversation,
    mandate: given.mandate ?? mandatePort(options.pool, conversation, options.deployment ?? unavailableDeployment),
    sponsor: given.sponsor ?? unavailableSponsor,
    group: given.group ?? unavailableGroup,
    assetGroups: given.assetGroups ?? unavailableAssetGroups,
    goals: given.goals ?? unavailableGoals,
    agent: given.agent ?? unavailableAgent,
    recurring: given.recurring ?? unavailableRecurring,
    strategy: given.strategy ?? unavailableStrategy,
    funding: given.funding ?? unavailableFunding,
    arrivals: given.arrivals ?? unavailableArrivals,
    departures: given.departures ?? unavailableDepartures,
    wallets: given.wallets ?? unavailableWallets,
    payments: given.payments ?? unavailablePayments,
    requests: given.requests ?? unavailableRequests,
    splits: given.splits ?? unavailableSplits,
    invoices: given.invoices ?? unavailableInvoices,
    swaps: given.swaps ?? unavailableSwaps,
    walletSends: given.walletSends ?? unavailableWalletSends,
    accountSends: given.accountSends ?? unavailableAccountSends,
    market: given.market ?? unavailableMarket,
    exitCheck: given.exitCheck ?? offExitCheck,
    alerts: given.alerts ?? offAlerts,
    wake: given.wake ?? offWake,
    private: given.private ?? offPrivate,
    vault: given.vault ?? unavailableVault,
    executions: given.executions ?? executionReadsPort(options.pool),
    capabilities: given.capabilities ?? {
      // Sync's AI reads `capabilityList` itself; the page's copy says one thing more, and only where the AI is wired in,
      // so that the page asks nothing about it anywhere else.
      list: async () => [...await capabilityList(options.pool, given, options.deployment)(),
        ...(options.assistant ? [{ capability: "assistant", status: "ENABLED" as const }] : []),
        ...(options.memory?.wishes ? [{ capability: "wishes", status: "ENABLED" as const }] : [])],
    },
  };

  const limiters = {
    ip: new TokenBucketLimiter(options.rateLimits?.ip ?? { capacity: 120, refillPerSecond: 4 }),
    // Signed-in sessions already seen to work, on session-authenticated routes only: keeps people behind one shared
    // address from blocking each other while still bounding the address (and per-session/per-account limits still apply).
    knownIp: new TokenBucketLimiter(options.rateLimits?.knownIp ?? knownIpDefault(options.rateLimits?.ip)),
    // Exit steps are counted by session and account, apart from everything else, so that nobody without this member's
    // session can use up theirs. What they cost before the session is known is bounded per address by `lookups`.
    exitSession: new TokenBucketLimiter(options.rateLimits?.session ?? { capacity: 60, refillPerSecond: 2 }),
    exitAccount: new TokenBucketLimiter(options.rateLimits?.account ?? { capacity: 90, refillPerSecond: 3 }),
    exitSessionReads: new TokenBucketLimiter(options.rateLimits?.sessionReads ?? { capacity: 240, refillPerSecond: 4 }),
    exitAccountReads: new TokenBucketLimiter(options.rateLimits?.accountReads ?? { capacity: 360, refillPerSecond: 6 }),
    // Session cookies not yet seen to work: each costs a database read before anything is known about who sent it.
    lookups: new TokenBucketLimiter(options.rateLimits?.ip ?? { capacity: 120, refillPerSecond: 4 }),
    // Routes anyone can call without a session: ceremonies cost a database row and signature checks.
    anonymous: new TokenBucketLimiter(options.rateLimits?.anonymous ?? { capacity: 20, refillPerSecond: 0.5 }),
    session: new TokenBucketLimiter(options.rateLimits?.session ?? { capacity: 60, refillPerSecond: 2 }),
    account: new TokenBucketLimiter(options.rateLimits?.account ?? { capacity: 90, refillPerSecond: 3 }),
    // A page reads several things at once and again when something changes, so reads are counted apart, 240 a minute.
    sessionReads: new TokenBucketLimiter(options.rateLimits?.sessionReads ?? { capacity: 240, refillPerSecond: 4 }),
    accountReads: new TokenBucketLimiter(options.rateLimits?.accountReads ?? { capacity: 360, refillPerSecond: 6 }),
    names: new TokenBucketLimiter(options.rateLimits?.names ?? { capacity: 40, refillPerSecond: 1 }),
    search: new TokenBucketLimiter(options.rateLimits?.search ?? { capacity: 30, refillPerSecond: 0.2 }),
    // Attempts to link a wallet: ten at once, then one a minute, per member.
    walletLinks: new TokenBucketLimiter(options.rateLimits?.walletLinks ?? { capacity: 10, refillPerSecond: 1 / 60 }),
    // Each hash named costs reads of the source chain for as long as it waits: twenty at once, then one in a quarter of
    // a minute, per member. A guest's is counted with their other requests.
    arrivalReports: new TokenBucketLimiter(options.rateLimits?.arrivalReports ?? { capacity: 20, refillPerSecond: 1 / 15 }),
    // A guest's payment holds an invoice and costs a simulation: ten at once, then one in half a minute.
    guestPay: new TokenBucketLimiter(options.rateLimits?.guestPay ?? { capacity: 10, refillPerSecond: 1 / 30 }),
  };
  const take = (limiter: TokenBucketLimiter, key: string, reply: FastifyReply): void => {
    if (limiter.take(key)) return;
    reply.header("retry-after", Math.ceil(1 / limiter.config.refillPerSecond));
    throw new Refusal("RATE_LIMITED");
  };
  const idempotency = idempotencyStore(options.pool);
  const rebuilds = invoiceReplays(ports);
  const streams = new Map<() => void, string>();

  /** Shared security headers on every API answer, refusal, error page and event stream. */
  const applySecurityHeaders = (reply: FastifyReply) => {
    for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) reply.header(name, value);
    return reply;
  };
  const sendError = (request: FastifyRequest, reply: FastifyReply, error: { code: ErrorCode; field?: string }) =>
    applySecurityHeaders(reply).code(statusOf(error.code)).send({ error: { ...error, requestId: request.id } });

  const app = fastify({
    bodyLimit: options.bodyLimit ?? 32 * 1024,
    trustProxy: options.trustedProxies?.length ? [...options.trustedProxies] : false,
    requestTimeout: 30_000,
    // A HEAD on the event stream would hold a stream open for nothing.
    exposeHeadRoutes: false,
    // Fastify's own request lines carry the URL, which can hold an invite token.
    logController: new LogController({ disableRequestLogging: true }),
    logger: options.logger === false ? false : {
      level: options.logger?.level ?? "info",
      redact: ["req.headers.cookie", "req.headers.authorization", "res.headers['set-cookie']"],
      // The default fields name the machine and the process; a host name can name its owner.
      base: null,
      serializers: { failure: withoutRoot },
      ...(options.logger?.stream ? { stream: options.logger.stream } : {}),
    },
    frameworkErrors: (error, request, reply) => void sendError(request, reply, publicError(error)),
  });
  app.removeContentTypeParser("text/plain");

  app.addHook("onRequest", async (request, reply) => {
    applySecurityHeaders(reply);
    const path = request.routeOptions.url;
    const [name, route] = Object.entries(routes as Record<string, RouteDef>).find(([, r]) => r.path === path && r.method === request.method) ?? [];
    const token = cookieValue(request.headers.cookie, cookieName);
    const sessionRoute = (route !== undefined && route.auth === "session") || (route === undefined && path !== undefined && AI_SESSION_ROUTES.has(path));
    // An exit step that carries a session is counted once the session is known; without one it is ordinary traffic.
    const later = name !== undefined && EXIT_ROUTES.has(name as RouteName) && token !== null;
    if (path !== "/healthz" && path !== "/readyz" && !later) {
      if (sessionRoute && token !== null && known.has(sha256(token))) {
        usedKnownIp.add(request);
        take(limiters.knownIp, addressGroup(request.ip), reply);
      } else {
        take(limiters.ip, addressGroup(request.ip), reply);
      }
    }
    // Typing a username asks often, so it is counted apart from the ceremonies.
    if (path === routes.usernameCheck.path) take(limiters.names, addressGroup(request.ip), reply);
    else if (route && route.auth !== "session" && path !== "/healthz" && path !== "/readyz") take(limiters.anonymous, addressGroup(request.ip), reply);
    // What a guest may start: each of these can cost this server a simulation or a receiver.
    const started = [routes.guestPayCheckout, routes.guestSubmitCheckout, routes.guestArrivalQuote, routes.guestArrivalBurn, routes.guestArrivalSource, routes.payLinkPrepare, routes.payLinkSubmit];
    if (started.some((r) => r.path === path)) take(limiters.guestPay, addressGroup(request.ip), reply);
    const isResendWebhook = request.method === "POST" && path === RESEND_WEBHOOK_PATH;
    if (!["GET", "HEAD"].includes(request.method) && !isResendWebhook && request.headers.origin !== origin.origin) throw new Refusal("ORIGIN_REFUSED");
  });
  app.addHook("onResponse", async (request, reply) => {
    request.log.info({ method: request.method, route: request.routeOptions.url ?? "unmatched", status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, "request");
  });
  app.setNotFoundHandler((request, reply) => sendError(request, reply, { code: "ROUTE_NOT_FOUND" }));
  // What one request asks of the chain passes one gate, whichever of its parts ask.
  app.addHook("onRequest", (_request, _reply, done) => asOneAction(done));
  app.setErrorHandler((error, request, reply) => {
    const shown = publicError(error);
    if (shown.code === "INTERNAL" || unanswered(error)) request.log.error({ failure: describeError(error) }, "request failed");
    return sendError(request, reply, shown);
  });
  wellKnown(app);
  if (options.emailWebhook) resendWebhook(app, options.pool, options.emailWebhook);
  app.addHook("preClose", async () => { for (const stop of [...streams.keys()]) stop(); });
  app.addHook("onClose", async () => { await hub.close(); });

  const known = new Map<string, string>();
  const usedKnownIp = new WeakSet<FastifyRequest>();
  /** Marks a session cookie as one that works, newest last, mapped to its member so sign-out-everywhere clears it. */
  const remember = (hash: string, userId: string) => {
    known.delete(hash);
    known.set(hash, userId);
    if (known.size > KNOWN_SESSIONS) known.delete(known.keys().next().value!);
  };
  const forgetUser = (userId: string) => {
    for (const [hash, owner] of known) if (owner === userId) known.delete(hash);
  };
  async function authenticate(request: FastifyRequest, reply: FastifyReply, name: RouteName | null): Promise<{ session: Session; token: string }> {
    const token = cookieValue(request.headers.cookie, cookieName);
    if (!token) throw new Refusal("UNAUTHENTICATED");
    const reads = request.method === "GET" || request.method === "HEAD";
    const exit = name !== null && EXIT_ROUTES.has(name);
    const bySession = (leaving: boolean) => (leaving ? (reads ? limiters.exitSessionReads : limiters.exitSession) : (reads ? limiters.sessionReads : limiters.session));
    const hash = sha256(token);
    take(bySession(exit), hash, reply);
    const unseen = exit && !known.has(hash);
    if (unseen) take(limiters.lookups, addressGroup(request.ip), reply);
    const session = await ports.identity.resolveSession(token);
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      known.delete(hash);
      // Nobody, as it turned out: charged to the address like any request without a session.
      if (usedKnownIp.has(request)) {
        limiters.knownIp.refund(addressGroup(request.ip));
        take(limiters.ip, addressGroup(request.ip), reply);
      } else if (exit) {
        limiters.ip.take(addressGroup(request.ip));
      }
      throw new Refusal("UNAUTHENTICATED");
    }
    if (unseen) limiters.lookups.refund(addressGroup(request.ip));
    remember(hash, session.user.id);
    let leaving = exit;
    if (name === "submitSignature") {
      leaving = await ports.sponsor.exitSignature?.(session.user.id, (request.params as { id: string }).id) ?? false;
      if (!leaving) {
        limiters.exitSession.refund(hash);
        take(limiters.ip, addressGroup(request.ip), reply);
        take(limiters.session, hash, reply);
      }
    }
    const byAccount = leaving ? (reads ? limiters.exitAccountReads : limiters.exitAccount) : (reads ? limiters.accountReads : limiters.account);
    take(byAccount, session.user.id, reply);
    return { session, token };
  }

  async function health(): Promise<Health> {
    const within = <T,>(run: () => Promise<T>, otherwise: T) =>
      Promise.race([run(), new Promise<T>((resolve) => setTimeout(resolve, 2000, otherwise).unref())]).catch(() => otherwise);
    const probe = (run: () => Promise<Health["checks"]["rpc"]>) => within(run, "DOWN");
    const unread = Object.fromEntries(WORKER_SERVICES.map((name) => [name, "UNKNOWN"])) as NonNullable<Health["services"]>;
    const { health: port } = options;
    const [database, temporal, rpc, services, feeAccount, watch] = await Promise.all([
      probe(() => port.database()), probe(() => port.temporal()), probe(() => port.rpc()),
      port.services && within(() => port.services!(), unread), port.feeAccount && within(() => port.feeAccount!(), "UNKNOWN" as const),
      // Left out where it cannot be read, so that silence is never taken for "nothing to report".
      port.watch && within<Health["watch"]>(() => port.watch!(), undefined),
    ]);
    return {
      status: database === "UP" && temporal === "UP" && rpc === "UP" ? "OK" : "DEGRADED", checks: { database, temporal, rpc },
      ...(services ? { services } : {}), ...(feeAccount ? { feeAccount } : {}), ...(watch ? { watch } : {}),
    };
  }
  let cached: { at: number; value: Promise<Health> } | null = null;
  const cachedHealth = (): Promise<Health> => {
    if (!cached || Date.now() - cached.at > 1000) cached = { at: Date.now(), value: health() };
    return cached.value;
  };

  /** Turns a server-built invocation into a prepared operation, and checks the sponsor did not change it. */
  async function prepare(ctx: { session: Session; choice: SigningChoice }, request: OperationRequest): Promise<PreparedOperation> {
    const prepared = await ports.sponsor.prepare(ctx.session.user.id, request, ctx.choice);
    const same = (k: OperationKind) => k === request.kind;
    if (!same(prepared.kind) || prepared.groupId !== request.groupId || prepared.summary !== request.summary
      || stable(prepared.invocation) !== stable(request.invocation)) {
      throw new Error("prepared operation differs from the requested invocation");
    }
    return prepared;
  }

  /** At most so many new users from one address in a UTC day. A registration that fails gives its place back. */
  async function registration<T>(ip: string, run: () => Promise<T>): Promise<T> {
    const limit = options.registrationsPerIpPerDay ?? 20;
    const key = [sha256(addressGroup(ip))];
    const taken = await options.pool.query<{ day: string }>(
      `INSERT INTO registration_usage AS u (ip_hash, day, registrations) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (ip_hash, day) DO UPDATE SET registrations = u.registrations + 1 WHERE u.registrations < $2
       RETURNING day::text AS day`, [...key, limit]);
    if (!taken.rows[0]) throw new Refusal("RATE_LIMITED");
    try {
      return await run();
    } catch (error) {
      await options.pool.query("UPDATE registration_usage SET registrations = registrations - 1 WHERE ip_hash = $1 AND day = $2", [...key, taken.rows[0].day]);
      throw error;
    }
  }

  const user = (ctx: { session: Session }): string => ctx.session.user.id;
  /** Drops absent values, for exact optional property types. */
  const defined = <T extends object>(value: T) =>
    Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
  const retired = (code: ErrorCode) => async (): Promise<never> => { throw new Refusal(code); };
  const ok = <C>(run: (ctx: C) => Promise<void>) => async (ctx: C): Promise<{ ok: true }> => {
    await run(ctx);
    return { ok: true };
  };
  /** Who asks, for the sign-in ports. Without the flow cookie nothing could be tied to this browser, so it gets one. */
  const browser = (ctx: { flow: string | null; ip: string; platform: string | null; reply: FastifyReply }): Browser => {
    const flow = ctx.flow ?? randomBytes(32).toString("base64url");
    if (!ctx.flow) ctx.reply.header("set-cookie", flowCookie(flow));
    return { flow: sha256(flow), ip: addressGroup(ctx.ip), origin: origin.origin, platform: ctx.platform };
  };
  const caller = (ctx: { session: Session; token: string }) => ({ userId: ctx.session.user.id, sessionHash: sha256(ctx.token) });
  const holder = (ctx: { session?: Session; token: string }): Holder | null => (ctx.session ? { userId: ctx.session.user.id, hash: sha256(ctx.token) } : null);
  /** A sign-in replaces the session and the flow cookie, so that nothing from before it is carried over. */
  const signedIn = (outcome: SignInOutcome, reply: FastifyReply): SignInResult => {
    if (outcome.result !== "SIGNED_IN") return outcome;
    const { token, user: who, expiresAt } = outcome.session;
    remember(sha256(token), who.id);
    reply.removeHeader("set-cookie");
    reply.header("set-cookie", [cookie(token, Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))), flowCookie(randomBytes(32).toString("base64url"))]);
    return { result: "SIGNED_IN", session: { user: who, expiresAt: expiresAt.toISOString() } };
  };
  const handlers: Handlers = {
    async signInOptions(ctx) {
      browser(ctx);
      return { email: ports.emailSignIn.enabled, wallet: ports.walletSignIn.enabled };
    },
    emailStart: (ctx) => ports.emailSignIn.start(browser(ctx), holder(ctx), ctx.body),
    emailResend: (ctx) => ports.emailSignIn.resend(browser(ctx), holder(ctx), ctx.body.challengeId),
    emailVerify: async (ctx) => signedIn(await ports.emailSignIn.verify(browser(ctx), holder(ctx), ctx.body), ctx.reply),
    walletLoginChallenge: (ctx) => ports.walletSignIn.challenge(browser(ctx), holder(ctx), ctx.body),
    walletLoginVerify: async (ctx) => signedIn(await ports.walletSignIn.verify(browser(ctx), holder(ctx), ctx.body), ctx.reply),
    stepUpChallenge: (ctx) => ports.loginMethods.stepUpChallenge(holder(ctx)!, origin.origin, ctx.body.step),
    stepUpVerify: ok((ctx) => ports.loginMethods.stepUpVerify(holder(ctx)!, origin.origin, ctx.body)),
    exitCheck: (ctx) => ports.exitCheck.view(user(ctx), ctx.params.id),
    askExitCheck: (ctx) => ports.exitCheck.ask(user(ctx), ctx.params.id),
    alertSettings: (ctx) => ports.alerts.settings(caller(ctx)),
    saveAlertPreferences: (ctx) => ports.alerts.save(user(ctx), ctx.body),
    addAlertDevice: (ctx) => ports.alerts.add(caller(ctx), ctx.body),
    removeAlertDevice: (ctx) => ports.alerts.remove(user(ctx), ctx.body.endpoint),
    testAlert: (ctx) => ports.alerts.test(caller(ctx)),
    wakeQuote: (ctx) => ports.wake.quote(user(ctx), ctx.params.id),
    wakeWallet: (ctx) => ports.wake.wallet(user(ctx), ctx.params.id),
    submitWakeWallet: (ctx) => ports.wake.submitWallet(user(ctx), ctx.params.id, ctx.body.transaction),
    wakePayment: (ctx) => ports.wake.pay(user(ctx), ctx.params.id),
    submitWakePayment: (ctx) => ports.wake.submitPayment(user(ctx), sha256(ctx.token), ctx.params.id, ctx.body),
    privateConfig: () => ports.private.config(),
    privateNotes: (ctx) => ports.private.notes(ctx.query.from ?? 0),
    myPrivateReceivingKey: (ctx) => ports.private.myKey(user(ctx)),
    putPrivateReceivingKey: (ctx) => ports.private.putKey(caller(ctx), ctx.body),
    contactPrivateReceivingKey: (ctx) => ports.private.contactKey(user(ctx), ctx.params.userId),
    privatePayIn: (ctx) => ports.private.payIn(caller(ctx), ctx.body),
    submitPrivatePayIn: (ctx) => ports.private.submitPayIn(caller(ctx), ctx.body),
    privateRelay: (ctx) => ports.private.relay(caller(ctx), ctx.body),
    privateSwapQuote: (ctx) => ports.private.quote(caller(ctx), ctx.body),
    privateSwap: (ctx) => ports.private.swap(caller(ctx), ctx.body),
    privateAddressPrepare: (ctx) => ports.private.prepareAddress(caller(ctx), ctx.body),
    privateAddress: (ctx) => ports.private.address(caller(ctx), ctx.body),
    privateAddressCallPrepare: (ctx) => ports.private.prepareAddressCall(caller(ctx), ctx.body),
    privateAddressCall: (ctx) => ports.private.addressCall(caller(ctx), ctx.body),
    privateAddressClosePrepare: (ctx) => ports.private.prepareAddressClose(caller(ctx), ctx.body),
    privateAddressClose: (ctx) => ports.private.closeAddress(caller(ctx), ctx.body),
    privateNotice: ok((ctx) => ports.private.notice(user(ctx), ctx.body.personId, ctx.key)),
    closingStatus: (ctx) => ports.closing.status(user(ctx)),
    closingCheck: (ctx) => ports.closing.check(user(ctx)),
    askClose: (ctx) => ports.closing.ask(holder(ctx)!, ctx.body),
    keepAccount: (ctx) => ports.closing.keep(user(ctx)),
    loginMethods: (ctx) => ports.loginMethods.view(user(ctx), holder(ctx)!.hash),
    removeLoginMethod: (ctx) => ports.loginMethods.remove(holder(ctx)!, ctx.params.id),
    mySessions: (ctx) => ports.loginMethods.sessions(holder(ctx)!),
    endSession: ok(async (ctx) => {
      const target = ctx.params.id;
      const found = ONE_ID.test(target)
        ? await options.pool.query<{ token_hash: string }>("SELECT token_hash FROM sessions WHERE id = $1 AND user_id = $2", [target, user(ctx)])
        : { rows: [] as { token_hash: string }[] };
      await ports.loginMethods.endSession(holder(ctx)!, target);
      if (found.rows[0]) known.delete(found.rows[0].token_hash);
    }),
    async logoutEverywhere(ctx) {
      await ports.loginMethods.endAllSessions(user(ctx));
      forgetUser(user(ctx));
      ctx.reply.header("set-cookie", cookie("", 0));
      return { ok: true };
    },
    async completeProfile(ctx) {
      await ports.loginMethods.completeProfile(user(ctx), ctx.body);
      return people.me(user(ctx));
    },
    ...arrivalHandlers(ports.arrivals),
    ...departureHandlers(ports.departures),
    signDeparture: (ctx) => departureHandlers(ports.departures).signDeparture(sha256(ctx.token), ctx),
    async arrivalSource(ctx) {
      take(limiters.arrivalReports, user(ctx), ctx.reply);
      return arrivalHandlers(ports.arrivals).arrivalSource(ctx);
    },
    authChallenge: ({ body, ip }) => ports.identity.challenge(body, origin.origin, sha256(addressGroup(ip))),
    async authVerify({ body, reply, ip }) {
      const verify = () => ports.identity.verify(body, origin.origin);
      const result = body.credential.type === "REGISTRATION" ? await registration(ip, verify) : await verify();
      const maxAge = Math.max(0, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000));
      // Just issued, so known to work: cookies that sign nobody in, sent from the same address, cannot keep it waiting.
      remember(sha256(result.token), result.user.id);
      reply.header("set-cookie", cookie(result.token, maxAge));
      return { user: result.user, expiresAt: result.expiresAt.toISOString() };
    },
    authSession: async ({ session }) => ({ user: session.user, expiresAt: session.expiresAt.toISOString() }),
    async authLogout({ token, reply }) {
      await ports.identity.revokeSession(token);
      known.delete(sha256(token));
      reply.header("set-cookie", cookie("", 0));
      return { ok: true };
    },

    account: (ctx) => ports.account.view(user(ctx)),
    deployAccount: (ctx) => ports.account.deploy(user(ctx), sha256(ctx.token)),
    passkeys: (ctx) => ports.account.passkeys(user(ctx), sha256(ctx.token)),
    passkeyChallenge: (ctx) => ports.account.passkeyChallenge(user(ctx), ctx.body.role),
    passkeyVerify: (ctx) => ports.account.passkeyVerify(user(ctx), ctx.body, sha256(ctx.token)),
    addRecovery: (ctx) => ports.account.addRecovery(user(ctx), ctx.body),
    rotatePasskey: (ctx) => ports.account.rotate(user(ctx), ctx.body),
    submitAccountSignature: (ctx) => ports.account.submit(user(ctx), sha256(ctx.token), ctx.params.id, ctx.body),

    listGroups: async (ctx) => ({ groups: await ports.conversation.listGroups(user(ctx)) }),
    createGroup: (ctx) => ports.conversation.createGroup(user(ctx), ctx.body.name, ctx.body.holds),
    setGroupHolds: (ctx) => ports.conversation.setGroupHolds(user(ctx), ctx.params.id, ctx.body.holds),
    getGroup: async (ctx) => ({
      group: await ports.conversation.getGroup(user(ctx), ctx.params.id),
      members: await ports.conversation.listMembers(user(ctx), ctx.params.id),
    }),
    // Links that join a group are retired. An old one reads like any other that does not work.
    createInvite: retired("ROUTE_NOT_FOUND"),
    revokeInvite: retired("ROUTE_NOT_FOUND"),
    acceptInvite: retired("INVITE_INVALID"),

    async listMessages(ctx) {
      const page = await ports.conversation.readEvents(user(ctx), ctx.params.id, defined(ctx.query));
      return { events: page.events.filter((e) => e.kind === "MESSAGE"), cursor: page.cursor };
    },
    async postMessage(ctx) {
      const event = await ports.conversation.postMessage(user(ctx), ctx.params.id, ctx.key, ctx.body.text);
      options.assistant?.afterMessage(user(ctx), ctx.params.id, event.id, ctx.body.text);
      return event;
    },
    checkLeave: (ctx) => ports.conversation.checkLeave(user(ctx), ctx.params.id),
    async leaveGroup(ctx) {
      const left = await ports.conversation.leaveGroup(user(ctx), ctx.params.id);
      options.assistant?.afterLeft(ctx.params.id, user(ctx));
      options.memory?.afterLeft(ctx.params.id, user(ctx));
      return left;
    },
    async removeMember(ctx) {
      const removed = await ports.conversation.removeMember(user(ctx), ctx.params.id, ctx.params.userId);
      options.assistant?.afterLeft(ctx.params.id, ctx.params.userId);
      options.memory?.afterLeft(ctx.params.id, ctx.params.userId);
      return removed;
    },
    async eraseMessage(ctx) {
      const erased = await ports.conversation.eraseMessage(user(ctx), ctx.params.id, ctx.params.messageId);
      options.assistant?.afterErased(ctx.params.messageId);
      options.memory?.afterErased(ctx.params.id, ctx.params.messageId);
      return erased;
    },
    events: (ctx) => ports.conversation.readEvents(user(ctx), ctx.params.id, defined(ctx.query)),

    getPreferences: (ctx) => ports.mandate.getPreferences(user(ctx), ctx.params.id),
    extractPreferences: (ctx) => ports.mandate.extractPreferences(user(ctx), ctx.params.id),
    confirmPreferences: (ctx) => ports.mandate.confirmPreferences(user(ctx), ctx.params.id, ctx.body),

    market: (ctx) => ports.market.snapshot(user(ctx), ctx.params.id),
    strategies: (ctx) => ports.strategy.strategies(user(ctx), ctx.params.id),
    proposal: async (ctx) => ({ proposal: await ports.strategy.proposal(user(ctx), ctx.params.id) }),
    recurringBuys: (ctx) => ports.recurring.list(user(ctx), ctx.params.id),
    proposeRecurringBuy: (ctx) => ports.recurring.propose(user(ctx), ctx.params.id, ctx.body),
    approveRecurringBuy: (ctx) => ports.recurring.approve(user(ctx), ctx.params.id, ctx.body),
    stopRecurringBuy: (ctx) => ports.recurring.stop(user(ctx), ctx.params.id),
    listMandates: async (ctx) => ({ mandates: await ports.mandate.list(user(ctx), ctx.params.id) }),
    compileMandate: (ctx) => ports.mandate.compile(user(ctx), ctx.params.id, ctx.body),
    proposeMandate: async (ctx) => prepare(ctx, await ports.mandate.proposalRequest(user(ctx), ctx.params.id)),
    activateMandate: async (ctx) => ports.sponsor.activate(user(ctx), await ports.mandate.activationTarget(user(ctx), ctx.params.id), sha256(ctx.token)),
    groupDeployment: (ctx) => ports.group.view(user(ctx), ctx.params.id),
    fundingOperation: async (ctx) => prepare(ctx, await ports.funding.operationRequest(user(ctx), ctx.params.id)),
    fundingCancellation: async (ctx) => prepare(ctx, await ports.funding.cancelRequest(user(ctx), ctx.params.id)),
    repayDebt: async (ctx) => prepare(ctx, await ports.vault.repayRequest(user(ctx), ctx.params.id, ctx.body)),
    fundingBurn: (ctx) => ports.funding.burnCalls(user(ctx), ctx.params.id),
    async fundingSource(ctx) {
      await ports.funding.recordSource(user(ctx), ctx.params.id, ctx.body);
      return { ok: true };
    },
    runAgent: (ctx) => ports.agent.run(user(ctx), ctx.params.id, ctx.key),
    agentRuns: async (ctx) => ({ runs: await ports.agent.list(user(ctx), ctx.params.id) }),
    approveMandate: async (ctx) => prepare(ctx, await ports.mandate.approvalRequest(user(ctx), ctx.params.id)),
    submitSignature: (ctx) => ports.sponsor.submit(user(ctx), ctx.params.id, ctx.body, sha256(ctx.token)),

    createDepositIntent: (ctx) => ports.funding.createDepositIntent(user(ctx), ctx.params.id, ctx.body, ctx.key),
    async funding(ctx) {
      const status = await ports.funding.status(user(ctx), ctx.params.id);
      if (!status) throw new Refusal("RESOURCE_NOT_FOUND");
      await visible(user(ctx), status.groupId);
      return status;
    },
    vault: (ctx) => ports.vault.view(user(ctx), ctx.params.id),
    vaultShares: (ctx) => ports.vault.shares(user(ctx), ctx.params.id),
    redemptions: async (ctx) => ({ redemptions: await ports.vault.redemptions(user(ctx), ctx.params.id) }),
    redemptionUnwind: async (ctx) => prepare(ctx, await ports.vault.unwindRequest(user(ctx), ctx.params.id, ctx.params.requestId)),
    redemptionCancel: async (ctx) => prepare(ctx, await ports.vault.cancelRequest(user(ctx), ctx.params.id, ctx.params.requestId)),
    async acknowledgeEarlier(ctx) {
      await ports.sponsor.acknowledge(user(ctx), ctx.body.earlier);
      return { ok: true };
    },
    async consentOperation(ctx) {
      await ports.sponsor.consent(user(ctx), ctx.params.id, ctx.body);
      return { ok: true };
    },
    inKind: (ctx) => ports.vault.inKind(user(ctx), ctx.params.id),
    redeemInKind: async (ctx) => prepare(ctx, await ports.vault.inKindRequest(user(ctx), ctx.params.id, ctx.body)),
    redeem: async (ctx) => prepare(ctx, await ports.vault.redeemRequest(user(ctx), ctx.params.id, ctx.body)),
    pause: async (ctx) => prepare(ctx, await ports.mandate.pauseRequest(user(ctx), ctx.params.id)),
    revokeAgent: async (ctx) => prepare(ctx, await ports.mandate.revokeAgentRequest(user(ctx), ctx.params.id)),
    async operationExecution(ctx) {
      const execution = await ports.executions.byOperation(user(ctx), ctx.params.id);
      if (!execution) throw new Refusal("RESOURCE_NOT_FOUND");
      if (!(await ports.assetGroups.holds(execution.groupId))) await visible(user(ctx), execution.groupId);
      return execution;
    },
    async execution(ctx) {
      const execution = await ports.executions.get(user(ctx), ctx.params.id);
      if (!execution) throw new Refusal("RESOURCE_NOT_FOUND");
      // In an asset group the read itself decides: a current member, or whoever sent it.
      if (!(await ports.assetGroups.holds(execution.groupId))) await visible(user(ctx), execution.groupId);
      return execution;
    },

    usernameCheck: ({ params, ip }) => people.usernameStatus(params.name, sha256(addressGroup(ip))),
    me: (ctx) => people.me(user(ctx)),
    setUsername: (ctx) => people.setUsername(user(ctx), ctx.body.username),
    setPhoto: (ctx) => people.setPhoto(user(ctx), ctx.body.image),
    removePhoto: (ctx) => people.removePhoto(user(ctx)),
    async userPhoto(ctx) {
      const photo = await people.photo(user(ctx), ctx.params.id);
      // Never anything but an image, whatever the bytes are.
      ctx.reply.type(photo.type).header("content-security-policy", PHOTO_CONTENT_SECURITY_POLICY).header("content-disposition", "inline");
      return photo.bytes;
    },
    async findPerson(ctx) {
      take(limiters.search, user(ctx), ctx.reply);
      return { person: await people.find(user(ctx), ctx.query.username) };
    },
    people: (ctx) => people.list(user(ctx)),
    sendRequest: async (ctx) => ({ person: await people.sendRequest(user(ctx), ctx.body.personId) }),
    acceptRequest: (ctx) => people.acceptRequest(user(ctx), ctx.params.id),
    declineRequest: ok((ctx: Context<"declineRequest">) => people.declineRequest(user(ctx), ctx.params.id)),
    blockRequest: ok((ctx: Context<"blockRequest">) => people.blockRequest(user(ctx), ctx.params.id)),
    cancelContactRequest: ok((ctx: Context<"cancelContactRequest">) => people.cancelRequest(user(ctx), ctx.params.id)),
    removeContact: ok((ctx: Context<"removeContact">) => people.removeContact(user(ctx), ctx.params.userId)),
    blockUser: ok((ctx: Context<"blockUser">) => people.block(user(ctx), ctx.params.userId)),
    unblockUser: ok((ctx: Context<"unblockUser">) => people.unblock(user(ctx), ctx.params.userId)),
    chatMessages: (ctx) => people.messages(user(ctx), ctx.params.id, defined(ctx.query)),
    postChatMessage: (ctx) => people.postMessage(user(ctx), ctx.params.id, ctx.key, ctx.body.text),
    eraseChatMessage: (ctx) => people.eraseMessage(user(ctx), ctx.params.id, ctx.params.messageId),
    readChat: ok((ctx: Context<"readChat">) => people.markRead(user(ctx), ctx.params.id, ctx.body.seq)),
    peopleEvents: (ctx) => people.events(user(ctx), defined(ctx.query)),
    inviteToGroup: (ctx) => people.invite(user(ctx), ctx.params.id, ctx.body.personId),
    withdrawInvitation: ok((ctx: Context<"withdrawInvitation">) => people.withdrawInvitation(user(ctx), ctx.params.id, ctx.params.invitationId)),
    acceptGroupInvitation: (ctx) => people.acceptInvitation(user(ctx), ctx.params.id),
    declineGroupInvitation: ok((ctx: Context<"declineGroupInvitation">) => people.declineInvitation(user(ctx), ctx.params.id)),
    inviteLink: (ctx) => people.inviteLink(user(ctx)),
    createInviteLink: (ctx) => people.createInviteLink(user(ctx)),
    revokeInviteLink: ok((ctx: Context<"revokeInviteLink">) => people.revokeInviteLink(user(ctx))),
    openInviteLink: async (ctx) => ({ person: await people.openInviteLink((ctx.session as Session | null)?.user.id ?? null, ctx.params.token) }),
    requestByInviteLink: async (ctx) => ({ person: await people.requestByInviteLink(user(ctx), ctx.params.token) }),

    myWallets: (ctx) => ports.wallets.view(user(ctx)),
    removeWallet: ok((ctx: Context<"removeWallet">) => ports.wallets.remove(user(ctx), ctx.params.id)),
    async walletChallenge(ctx) {
      take(limiters.walletLinks, user(ctx), ctx.reply);
      return ports.wallets.challenge(user(ctx), sha256(ctx.token), ctx.body);
    },
    async walletVerify(ctx) {
      take(limiters.walletLinks, user(ctx), ctx.reply);
      return ports.wallets.verify(user(ctx), sha256(ctx.token), ctx.body);
    },
    openIntents: (ctx) => openIntents(options.pool, user(ctx), ctx.query),
    walletSpendable: (ctx) => ports.walletSends.spendable(user(ctx), ctx.params.id),
    createAccountSend: (ctx) => ports.accountSends.create(caller(ctx), ctx.key, ctx.body),
    accountSend: (ctx) => ports.accountSends.get(user(ctx), ctx.params.id),
    submitAccountSend: (ctx) => ports.accountSends.submit(caller(ctx), ctx.params.id, ctx.body),
    createWalletSend: (ctx) => ports.walletSends.create(user(ctx), ctx.key, ctx.body),
    walletSend: (ctx) => ports.walletSends.get(user(ctx), ctx.params.id),
    submitWalletSend: (ctx) => ports.walletSends.submit(user(ctx), ctx.params.id, ctx.body),
    cancelWalletSend: (ctx) => ports.walletSends.cancel(user(ctx), ctx.params.id),
    listPayments: (ctx) => ports.payments.list(user(ctx)),
    createPayment: (ctx) => ports.payments.create(user(ctx), ctx.key, ctx.body),
    payment: (ctx) => ports.payments.get(user(ctx), ctx.params.id),
    quotePayment: (ctx) => ports.payments.quote(user(ctx), ctx.params.id),
    paymentSigningPayload: (ctx) => ports.payments.signingPayload(user(ctx), ctx.params.id, ctx.body, sha256(ctx.token)),
    authorisePayment: (ctx) => ports.payments.authorise(user(ctx), ctx.params.id, ctx.body),
    submitPayment: (ctx) => ports.payments.submit(user(ctx), ctx.params.id),
    cancelPayment: (ctx) => ports.payments.cancel(user(ctx), ctx.params.id),
    swapAvailability: () => ports.swaps.availability(),
    listSwaps: (ctx) => ports.swaps.list(user(ctx)),
    createSwap: (ctx) => ports.swaps.create(user(ctx), ctx.key, ctx.body),
    swap: (ctx) => ports.swaps.get(user(ctx), ctx.params.id),
    swapSigningPayload: (ctx) => ports.swaps.signingPayload(user(ctx), ctx.params.id, ctx.body, sha256(ctx.token)),
    authoriseSwap: (ctx) => ports.swaps.authorise(user(ctx), ctx.params.id, ctx.body),
    submitSwap: (ctx) => ports.swaps.submit(user(ctx), ctx.params.id),
    cancelSwap: (ctx) => ports.swaps.cancel(user(ctx), ctx.params.id),
    createPaymentRequest: (ctx) => ports.requests.create(user(ctx), ctx.params.userId, ctx.key, ctx.body),
    listPaymentRequests: (ctx) => ports.requests.list(user(ctx), ctx.query),
    paymentRequest: (ctx) => ports.requests.get(user(ctx), ctx.params.id),
    payPaymentRequest: (ctx) => ports.requests.pay(user(ctx), ctx.params.id, ctx.body),
    abandonPaymentRequest: (ctx) => ports.requests.abandon(user(ctx), ctx.params.id),
    declinePaymentRequest: (ctx) => ports.requests.decline(user(ctx), ctx.params.id),
    cancelPaymentRequest: (ctx) => ports.requests.cancel(user(ctx), ctx.params.id),
    createBill: (ctx) => ports.splits.bills().create(user(ctx), ctx.key, ctx.body),
    listBills: (ctx) => ports.splits.bills().list(user(ctx), defined(ctx.query)),
    groupBills: (ctx) => ports.splits.bills().list(user(ctx), { ...defined(ctx.query), groupId: ctx.params.id }),
    chatBills: (ctx) => ports.splits.bills().list(user(ctx), { ...defined(ctx.query), chatId: ctx.params.id }),
    bill: (ctx) => ports.splits.bills().get(user(ctx), ctx.params.id),
    billPartPaidOutside: (ctx) => ports.splits.bills().paidOutside(user(ctx), ctx.params.id),
    cancelBillPart: (ctx) => ports.splits.bills().cancel(user(ctx), ctx.params.id),
    declineBillPart: (ctx) => ports.splits.bills().decline(user(ctx), ctx.params.id),
    remindBillPart: (ctx) => ports.splits.bills().remind(user(ctx), ctx.params.id),
    claimPrivatePart: async (ctx) => {
      await ports.splits.strong(user(ctx), sha256(ctx.token));
      return ports.splits.bills().claim(user(ctx), ctx.params.id, ctx.body.claim);
    },
    sentPrivatePart: async (ctx) => {
      await ports.splits.strong(user(ctx), sha256(ctx.token));
      return ports.splits.bills().sent(user(ctx), ctx.params.id, ctx.body.claim);
    },
    privatePartReceived: (ctx) => ports.splits.bills().received(user(ctx), ctx.params.id, ctx.body.twice === true),
    newPayLink: (ctx) => ports.splits.links().create(user(ctx), ctx.params.id, defined(ctx.body)),
    revokePayLink: async (ctx) => ports.splits.bills().get(user(ctx), await ports.splits.links().revoke(user(ctx), ctx.params.id)),
    proofPool: async () => ({ pool: ports.splits.pool() }),
    payLink: ({ body }) => ports.splits.links().view(body.linkToken),
    payLinkPrepare: ({ body, ip }) => ports.splits.links().prepare(body.linkToken, body, addressGroup(ip)),
    payLinkSubmit: ({ body }) => ports.splits.links().submit(body.linkToken, body),
    payLinkStatus: ({ body }) => ports.splits.links().status(body.linkToken, body.attemptKey),
    listReceipts: (ctx) => ports.requests.receipts(user(ctx), ctx.query),
    async exportReceipts(ctx) {
      const csv = await ports.requests.exportReceipts(user(ctx), ctx.query);
      ctx.reply.type("text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="receipts.csv"');
      return csv;
    },
    receipt: (ctx) => ports.requests.receipt(user(ctx), ctx.params.id),

    createBusiness: (ctx) => ports.invoices.service().businesses.create(user(ctx), ctx.key, ctx.body),
    listBusinesses: (ctx) => ports.invoices.service().businesses.list(user(ctx)),
    business: (ctx) => ports.invoices.service().businesses.view(user(ctx), ctx.params.id),
    setBusinessRoles: (ctx) => ports.invoices.service().businesses.setRoles(user(ctx), sha256(ctx.token), ctx.params.id, ctx.body),
    setBusinessReceiving: (ctx) => ports.invoices.service().businesses.setReceiving(user(ctx), sha256(ctx.token), ctx.params.id),
    businessAudit: (ctx) => ports.invoices.service().businesses.auditLog(user(ctx), ctx.params.id),
    createInvoice: (ctx) => ports.invoices.service().create(user(ctx), ctx.params.id, ctx.key, ctx.body),
    listInvoices: (ctx) => ports.invoices.service().list(user(ctx), ctx.params.id, ctx.query),
    async exportInvoices(ctx) {
      const csv = await ports.invoices.service().exportCsv(user(ctx), ctx.params.id);
      ctx.reply.type("text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="invoices.csv"');
      return csv;
    },
    invoice: (ctx) => ports.invoices.service().get(user(ctx), ctx.params.id),
    refreshInvoice: (ctx) => ports.invoices.service().refresh(user(ctx), ctx.params.id),
    invoiceSigningPayload: (ctx) => ports.invoices.service().prepareIssue(user(ctx), ctx.params.id),
    issueInvoice: (ctx) => ports.invoices.service().issue(user(ctx), ctx.params.id, ctx.body),
    voidInvoice: (ctx) => ports.invoices.service().void(user(ctx), ctx.params.id),
    reviseInvoice: (ctx) => ports.invoices.service().revise(user(ctx), ctx.params.id, ctx.body),
    createInvoiceLink: (ctx) => ports.invoices.service().createLink(user(ctx), ctx.params.id),
    releaseInvoiceHold: (ctx) => ports.invoices.service().releaseHold(user(ctx), ctx.params.id),
    revokeInvoiceLink: (ctx) => ports.invoices.service().revokeLink(user(ctx), ctx.params.id, ctx.params.linkId),
    attachInvoicePayment: (ctx) => ports.invoices.service().attach(user(ctx), ctx.params.id, ctx.body),
    resolveInvoicePayment: (ctx) => ports.invoices.service().resolve(user(ctx), ctx.params.id, ctx.params.paymentId, ctx.body),
    checkout: ({ body }) => ports.invoices.service().checkout(body.checkoutToken),
    payCheckout: (ctx) => ports.invoices.service().pay(user(ctx), ctx.body.checkoutToken, ctx.body),
    guestPayCheckout: ({ body, ip }) => ports.invoices.service().guestPay(body.checkoutToken, body, addressGroup(ip)),
    guestSubmitCheckout: ({ body }) => ports.invoices.service().guestSubmit(body.checkoutToken, body),
    guestCheckoutStatus: ({ body }) => ports.invoices.service().guestStatus(body.checkoutToken, body.attemptKey),
    paymentNotices: (ctx) => ports.requests.notices(user(ctx)),
    readPaymentNotice: (ctx) => ports.requests.readNotice(user(ctx), ctx.params.id),
    chatCards: (ctx) => ports.requests.cards(user(ctx), ctx.params.id, ctx.query),
    myBalances: (ctx) => ports.payments.balances(user(ctx)),
    receiveAddress: (ctx) => ports.payments.receive(user(ctx)),
    activationQuote: (ctx) => ports.payments.activationQuote(user(ctx)),
    activateAccount: (ctx) => ports.payments.activate(user(ctx)),
    assetRegistry: async () => assetRegistrySchema.parse({ version: ASSET_REGISTRY_VERSION, assets: ASSETS }),

    capabilities: async () => ({ capabilities: await ports.capabilities.list() }),
    healthz: () => cachedHealth(),
    async readyz({ reply }) {
      const result = await cachedHealth();
      if (result.status !== "OK") reply.code(503);
      return result;
    },
    // Last: it also takes over deployGroup, to refuse a group that has an asset vault.
    ...assetGroupHandlers(ports.assetGroups, ports.group, (token) => sha256(token), (groupId) => ports.conversation.matchGroupHolds(groupId)),
    ...goalHandlers(ports.goals),
  };

  /** Membership of the group the response names, else of the group that owns the resource in the path. */
  async function mayReplay(userId: string, response: unknown, id: string | undefined): Promise<void> {
    const named = (response as { groupId?: unknown } | null)?.groupId;
    if (typeof named === "string") return visible(userId, named);
    if (id === undefined) return;
    const { rows } = await options.pool.query<{ group_id: string | null }>(
      `SELECT group_id FROM mandates WHERE hash = $1
       UNION ALL SELECT group_id FROM deposit_intents WHERE id = $1 AND user_id = $2
       UNION ALL SELECT group_id FROM operations WHERE id::text = $1 AND user_id = $2
       UNION ALL SELECT group_id FROM recurring_buys WHERE id::text = $1
       UNION ALL SELECT id FROM groups WHERE id::text = $1 LIMIT 1`, [id, userId]);
    if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
    // An account operation belongs to the user alone.
    if (rows[0].group_id !== null) await visible(userId, rows[0].group_id);
  }

  /** A second membership check on resources looked up by their own ID. */
  async function visible(userId: string, groupId: string): Promise<void> {
    try {
      await ports.conversation.getGroup(userId, groupId);
    } catch (error) {
      if (error instanceof Refusal && error.code === "GROUP_NOT_FOUND") throw new Refusal("RESOURCE_NOT_FOUND");
      throw error;
    }
  }

  /** A group's events, or (without a group) the member's own. */
  function openStream(request: FastifyRequest, reply: FastifyReply, session: Session, token: string, groupId: string | null, after: string | undefined) {
    const userId = session.user.id;
    // Counted apart, so that the member's own stream takes no place from the group streams.
    const slot = groupId === null ? `people:${userId}` : userId;
    if ([...streams.values()].filter((id) => id === slot).length >= (options.stream?.maxPerAccount ?? 5)) throw new Refusal("RATE_LIMITED");
    const header = request.headers["last-event-id"];
    const cursor = (Array.isArray(header) ? header[0] : header) || after;
    if (cursor !== undefined && !/^(0|[1-9][0-9]{0,17})$/.test(cursor)) throw new Refusal("CURSOR_INVALID");
    const from = cursor === undefined ? {} : { after: cursor };
    reply.hijack();
    const recheck = async (): Promise<void> => {
      const current = await ports.identity.resolveSession(token);
      if (!current || current.user.id !== userId || current.expiresAt.getTime() <= Date.now()) throw new Refusal("SESSION_EXPIRED");
      if (groupId !== null) await ports.conversation.getGroup(userId, groupId);
    };
    const stream = startStream({
      response: reply.raw,
      subscribe: (signal) => groupId === null ? people.subscribe(userId, { signal, ...from }) : ports.conversation.subscribe(userId, groupId, { signal, ...from }),
      recheck,
      expiresAt: session.expiresAt,
      heartbeatMs: options.stream?.heartbeatMs ?? 10_000,
      drainTimeoutMs: options.stream?.drainTimeoutMs ?? 15_000,
      onFailure: (error) => request.log.error({ failure: describeError(error) }, "stream failed"),
    });
    streams.set(stream.stop, slot);
    options.assistant?.watch(reply.raw, userId, groupId, recheck);
    options.memory?.watch(reply.raw, userId, groupId, recheck);
    void stream.done.finally(() => {
      streams.delete(stream.stop);
      request.log.info({ route: request.routeOptions.url }, "stream ended");
    });
  }

  for (const [name, route] of Object.entries(routes) as [RouteName, RouteDef][]) {
    const handler = handlers[name] as (ctx: Context<RouteName>) => Promise<unknown>;
    app.route({
      method: route.method,
      url: route.path,
      ...(route.bodyLimit ? { bodyLimit: route.bodyLimit } : {}),
      // The order matters: who, then which group, and only then what was sent.
      handler: async (request, reply) => {
        const auth = route.auth === "session" ? await authenticate(request, reply, name)
          // A session that no longer works reads as none; a limit still refuses.
          : route.auth === "optional" && cookieValue(request.headers.cookie, cookieName) ? await authenticate(request, reply, name).catch((error: unknown) => {
            if (error instanceof Refusal && error.code === "UNAUTHENTICATED") return null;
            throw error;
          }) : null;

        const params = route.params?.safeParse(request.params);
        if (params && !params.success) throw new Refusal(route.notFound ?? "REQUEST_INVALID");
        const pathParams = params?.data as { id: string } | undefined;
        if (route.group) {
          const [userId, groupId] = [auth!.session.user.id, pathParams!.id!];
          await ports.conversation.getGroup(userId, groupId).catch(async (error: unknown) => {
            // Reading and leaving an asset vault depend on holding shares, not on being in the chat.
            if (!(ASSET_EXIT_ROUTES as readonly string[]).includes(name) || !(await ports.assetGroups.stillHolds(userId, groupId))) throw error;
          });
        }

        const query = (route.query ?? null)?.safeParse(request.query);
        if (query && !query.success) throw invalid(query.error.issues[0]?.path);
        const mutation = route.method !== "GET";
        // Before any schema: the validation library is never handed an arbitrarily large or deep value. A route with a
        // larger body limit (a photo) may have one string that long.
        const bounds = route.bounded ? BOUNDS : { ...GENERAL_BOUNDS, stringLength: route.bodyLimit ?? GENERAL_BOUNDS.stringLength };
        if (!withinBounds(request.body, bounds)) throw new Refusal("REQUEST_INVALID");
        const body = route.body?.safeParse(request.body ?? (route.method === "DELETE" ? {} : undefined));
        if (body && !body.success) throw invalid(body.error.issues[0]?.path);
        const key = request.headers["idempotency-key"];
        if (mutation && (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key))) throw new Refusal("IDEMPOTENCY_KEY_REQUIRED");

        const context = {
          session: auth?.session as Session, token: auth?.token ?? "", reply,
          choice: signingChoice(auth?.token ?? "", request.headers),
          params: params?.data, query: query?.data, body: body?.data, key: typeof key === "string" ? key : "", ip: request.ip,
          flow: cookieValue(request.headers.cookie, flowName), platform: platformOf(request.headers["user-agent"]),
        } as Context<RouteName>;

        if (route.stream && request.headers.accept?.includes("text/event-stream")) {
          openStream(request, reply, auth!.session, auth!.token, pathParams?.id ?? null, (query?.data as { after?: string } | undefined)?.after);
          return reply;
        }
        // Parsing the response against the contract also strips anything a service added by accident.
        const run = async () => route.image || route.file ? await handler(context) : route.response.parse(await handler(context));
        // "none": a stored digest of the request would tie the person to what the ledger later shows.
        if (!mutation || route.replay === "none") return reply.send(await run());

        const scope = auth ? `user:${auth.session.user.id}` : `ip:${sha256(addressGroup(request.ip))}`;
        // "rebuild": only a reference is stored, and a repeat reads what was made, as the caller may read it now.
        const rebuild = route.replay === "rebuild" ? rebuilds[name] : undefined;
        const claim = await idempotency.claim(scope, context.key, sha256(stable([route.method, request.url, body?.data ?? null])), route.replay === "rerun");
        if (!claim.fresh && route.replay !== "rerun") {
          if (rebuild) return reply.header("idempotent-replay", "true").send(route.response.parse(await rebuild.read(context as never, claim.response as never)) as object);
          // The stored response is only as readable as the thing it is about is now.
          // What names the caller's own request, chat or invitation is not looked up as a group's resource.
          // What a link showed is shown again only while the link would still show it: a block since then ends that.
          if (name === "requestByInviteLink") await people.openInviteLink(auth!.session.user.id, (pathParams as unknown as { token: string }).token);
          if (auth && !route.group) await mayReplay(auth.session.user.id, claim.response, route.personal ? undefined : pathParams?.id);
          // A message is saved before Sync's turn for it is made. The same one arriving again makes the turn it lacks, never a second.
          if (name === "postMessage") {
            const { id } = claim.response as { readonly id: string };
            options.assistant?.afterMessage(auth!.session.user.id, pathParams!.id, id, (body!.data as { readonly text: string }).text);
          }
          return reply.header("idempotent-replay", "true").send(claim.response);
        }
        let result: unknown;
        try {
          result = await run();
        } catch (error) {
          const refused = error instanceof Refusal && publicError(error).code !== "INTERNAL";
          // A repeat that runs again did not take the key, so it does not give it back.
          const made = madeBy(error);
          if (claim.fresh) {
            await (made ? idempotency.complete(scope, context.key, made)
              : refused ? idempotency.release(scope, context.key) : idempotency.unknown(scope, context.key));
          }
          throw error;
        }
        await idempotency.complete(scope, context.key, rebuild ? rebuild.ref(result as never, context as never) : route.replay === undefined ? result : null);
        return reply.send(result);
      },
    });
  }
  const aiSignedIn = {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => authenticate(request, reply, null),
    member: (userId: string, groupId: string) => ports.conversation.getGroup(userId, groupId),
  };
  options.assistant?.register(app, aiSignedIn, (who) => options.memory?.marksChanged(who));
  options.memory?.register(app, aiSignedIn, () => options.assistant?.turnsChanged());
  const document = openApiDocument();
  app.get("/v1/openapi.json", async () => document);

  await app.ready();
  return app;
}

/** The session's part comes from its cookie. A named passkey or operation is only what the browser asks, and is checked where used. */
function signingChoice(token: string, headers: Record<string, unknown>): SigningChoice {
  const one = (name: string): string | undefined => (typeof headers[name] === "string" ? headers[name].slice(0, 2000) : undefined);
  return { sessionHash: sha256(token), credentialId: one("x-sync-passkey"), replaces: ONE_ID.test(one("x-sync-replaces") ?? "") ? one("x-sync-replaces") : undefined };
}
const ONE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The kind of device, in a word, for the member's own list of sessions. Nothing finer is kept. */
export function platformOf(agent: string | undefined): string | null {
  const text = agent ?? "";
  return /iPhone|iPad/.test(text) ? "iPhone or iPad" : /Android/.test(text) ? "Android" : /Macintosh/.test(text) ? "Mac" : /Windows/.test(text) ? "Windows" : /Linux/.test(text) ? "Linux" : null;
}

/** One IPv6 subscriber usually holds a whole /64, so that is what is counted. */
function addressGroup(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array<string>(8 - front.length - back.length).fill("0"), ...back];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

function invalid(path: PropertyKey[] | undefined): Refusal {
  return new Refusal("REQUEST_INVALID", path?.length ? { field: path.map(String).join(".") } : {});
}
