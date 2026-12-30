/**
 * The goal routes: how a prepared call becomes an operation the member signs, and the handlers. Signed operations go to
 * the existing /v1/operations/:id/signature route under the same rules as every other group operation. The server only
 * prepares; the member's passkey signs.
 */
import { chainReads, findGroup, REVIEWED_POOLS } from "@sync-stellar/asset-groups";
import { createPipeline, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createGoals, goalChain, goalsPaying, heldGoals, TESTNET_GOALS, type GoalChain, type Goals, type NewGoalInput, type PreparedGoal } from "@sync-stellar/goals";
import { setAside, signingContext, type Approval, type Approvals, type SigningChoice } from "@sync-stellar/identity";
import { createExecutionStore, withTransaction, type Pool } from "@sync-stellar/ledger";
import { ASSETS, loadManifest } from "@sync-stellar/registry";
import type { GoalOperation, RouteBody, RouteName, RouteParams, RouteResponse } from "@sync-stellar/schemas";
import { toPublic as assetPublic } from "../asset-groups.ts";
import type { SponsorPort } from "../ports.ts";

export interface GoalOptions {
  /** A test's own reads and contract. */
  readonly chain?: GoalChain;
  readonly contract?: string;
}

const MANIFEST = new URL("../../../../config/testnet.manifest.json", import.meta.url);
/** The private pool on the test network (evidence/private-pool), refused as a payee whether or not it is switched on. */
const TESTNET_PRIVATE_POOL = "CCRURKW3BOZ4HMKIDWCO6FFDAJEPJQUZULNMVF5X2XGJ4B46EO6S4M6Z";

export interface GoalsPort {
  readonly service: Goals | null;
  /** Whether someone who has left the chat may still sign their take back. */
  mayTakeBack(userId: string, groupId: string): Promise<boolean>;
  /** Records a prepared call as an operation of this member. */
  operation(userId: string, prepared: PreparedGoal, choice: SigningChoice, input?: NewGoalInput): Promise<GoalOperation>;
}

const notWired = async (): Promise<never> => { throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "goals" }); };
export const unavailableGoals: GoalsPort = { service: null, mayTakeBack: async () => false, operation: notWired };

/** The contract's errors by number (contracts/goal-vault). */
const ERRORS: Record<string, string> = {
  1901: "BadMembers", 1902: "BadPayee", 1903: "BadTarget", 1904: "BadDeadline", 1905: "BadDecimals", 1906: "Exists", 1907: "NoGoal",
  1908: "NotOpen", 1909: "DeadlinePassed", 1910: "NotMember", 1911: "BadAmount", 1912: "OverTarget", 1913: "TransferMismatch",
  1914: "Committed", 1915: "NotEnough", 1916: "NotFull", 1917: "NotMissed", 1918: "Overflow",
};

export function goalPublic(cause: unknown): unknown {
  const text = cause instanceof Refusal ? String((cause.detail as { error?: unknown } | undefined)?.error ?? "") : "";
  const own = ERRORS[/Error\(Contract, #(\d+)\)/.exec(text)?.[1] ?? ""];
  return own ? new Refusal("REQUEST_INVALID", { field: own }) : assetPublic(cause);
}

/** What a member still has in goals, and which goals would still pay them, for closing their account. */
export const goalMoney = (client: ChainClient, options?: GoalOptions) => {
  const chain = options?.chain ?? goalChain(client, { contract: options?.contract ?? TESTNET_GOALS.contract, wasmHash: TESTNET_GOALS.wasmHash });
  return {
    held: (db: Pick<Pool, "query">, userId: string) => heldGoals(db, chain, userId),
    paying: (db: Pick<Pool, "query">, userId: string, addresses: readonly string[]) => goalsPaying(db, chain, userId, addresses),
  };
};

export function composeGoals(deps: {
  pool: Pool; client: ChainClient; origin: string; approvals: Approvals; inner: SponsorPort; options?: GoalOptions;
  /** Contracts in use that no group's rows name, asked at each new goal: the private pool is only known once it starts. */
  contracts?: () => readonly string[];
  /** The fee payer's address, only so that sends can be looked up: nothing here can sign with it. */
  payer: string;
}): { goals: GoalsPort; sponsor: SponsorPort } {
  const { pool, client, approvals, inner } = deps;
  const refuseToSign = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "api" }); };
  const lookup = createPipeline({ client, store: createExecutionStore(pool), envelopeSigner: { publicKey: deps.payer, signEnvelope: refuseToSign } });
  const contract = deps.options?.contract ?? TESTNET_GOALS.contract;
  const listed = [
    ...loadManifest(MANIFEST).plugins.flatMap((p) => p.contracts.map((c) => c.address)),
    ...ASSETS.map((a) => a.contract), ...REVIEWED_POOLS.map((p) => p.pool), TESTNET_PRIVATE_POOL,
  ];
  const service = createGoals({
    settle: (id) => lookup.reconcileById(id),
    ourContracts: () => [...listed, ...(deps.contracts?.() ?? [])],
    pool, contract, chain: deps.options?.chain ?? goalChain(client, { contract, wasmHash: TESTNET_GOALS.wasmHash }),
    async groupVault(groupId) {
      const group = await findGroup(pool, groupId);
      // Not a euro vault: a goal is in USDC or XLM, and a yes from it would hand over euros and take the goal's coin from the wallet.
      if (!group?.ready || group.mode === "EURC_ONLY") return null;
      await chainReads.verifyCode(client, group, ["vault"]);
      return group.addresses.vault;
    },
  });

  async function operation(userId: string, prepared: PreparedGoal, choice: SigningChoice, input?: NewGoalInput): Promise<GoalOperation> {
    const { groupId } = prepared;
    const credential = await approvals.choose(userId, choice);
    if (!credential) throw new Refusal("SIGNATURE_INVALID");
    let approval: Approval;
    try {
      approval = await approvals.prepare({
        userId, credentialId: credential.credentialId, contract: prepared.contract, fn: prepared.fn, args: prepared.args, sub: prepared.sub,
      }, deps.origin);
    } catch (error) {
      throw goalPublic(error);
    }
    // The operation first: the worker drops a goal that has none.
    await withTransaction(pool, async (db) => {
      await db.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1, $2, $3, $4, $5)",
        [approval.challengeId, approval.userId, groupId, prepared.kind, JSON.stringify(approval)]);
    });
    if (input) await service.keep(userId, approval.challengeId, prepared, input);
    await service.record(userId, approval.challengeId, prepared);
    if (choice.replaces) await setAside(pool, userId, choice.replaces);
    return {
      operationId: approval.challengeId, kind: prepared.kind, groupId, goalId: prepared.goalId, networkId: client.network.networkId,
      invocation: prepared.invocation, summary: prepared.summary, signingPayload: Buffer.from(approval.authDigest, "hex").toString("base64url"),
      expiresAt: approval.expiresAt, credentialId: credential.credentialId, ...signingContext(approval),
      terms: prepared.terms, warnings: prepared.warnings, signatureExpirationLedger: approval.signatureExpirationLedger,
    };
  }

  const sponsor: SponsorPort = {
    ...inner,
    /** Signing a take back is a step out, and counted as one. */
    async exitSignature(userId, operationId) {
      const found = await service.operationOf(userId, operationId);
      return found ? found.kind === "GOAL_TAKE_BACK" : (await inner.exitSignature?.(userId, operationId)) ?? false;
    },
    async submit(userId, operationId, signature, sessionId) {
      if (!(await service.operationOf(userId, operationId))) return inner.submit(userId, operationId, signature, sessionId);
      try {
        return await service.sendOnce(userId, operationId, () => inner.submit(userId, operationId, signature, sessionId));
      } catch (error) {
        // Looked up by its own ID: the answer names no group to someone who has left it.
        throw error instanceof Refusal && error.code === "GROUP_NOT_FOUND" ? new Refusal("RESOURCE_NOT_FOUND") : goalPublic(error);
      }
    },
  };

  return { goals: { service, operation, mayTakeBack: (userId, groupId) => service.mayTakeBack(userId, groupId) }, sponsor };
}

/* ---- routes ---- */

export type GoalRouteName = Extract<RouteName, "goalsHeld" | "goals" | "createGoal" | "goal" | "giveToGoal" | "giveToGoalFromVault" | "takeBackFromGoal" | "cancelGoal" | "declineGoal">;
interface Context<N extends RouteName> {
  readonly session: { readonly user: { readonly id: string } };
  readonly choice: SigningChoice;
  readonly params: RouteParams<N>;
  readonly body: RouteBody<N>;
  readonly key: string;
}
export type GoalHandlers = { [N in GoalRouteName]: (ctx: Context<N>) => Promise<RouteResponse<N>> };

export function goalHandlers(port: GoalsPort): GoalHandlers {
  const service = (): Goals => {
    if (!port.service) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "goals" });
    return port.service;
  };
  /** Reads of the chain made while preparing refuse with the contract's name. */
  const named = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw goalPublic(error);
    }
  };
  const prepare = async (ctx: { session: { user: { id: string } }; choice: SigningChoice }, build: (s: Goals) => Promise<PreparedGoal>, input?: NewGoalInput) =>
    port.operation(ctx.session.user.id, await named(() => build(service())), ctx.choice, input);

  return {
    goalsHeld: (ctx) => named(async () => ({ goals: await service().heldOutside(ctx.session.user.id) })),
    goals: (ctx) => named(() => service().list(ctx.session.user.id, ctx.params.id)),
    goal: (ctx) => named(() => service().detail(ctx.session.user.id, ctx.params.id)),
    createGoal: (ctx) => prepare(ctx, (s) => s.create(ctx.session.user.id, ctx.params.id, ctx.key, ctx.body), ctx.body),
    giveToGoal: (ctx) => prepare(ctx, (s) => s.give(ctx.session.user.id, ctx.params.id, ctx.body.amountAtoms)),
    giveToGoalFromVault: (ctx) => prepare(ctx, (s) => s.giveFromVault(ctx.session.user.id, ctx.params.id, ctx.key, ctx.body)),
    takeBackFromGoal: (ctx) => prepare(ctx, (s) => s.takeBack(ctx.session.user.id, ctx.params.id, ctx.body.amountAtoms)),
    declineGoal: (ctx) => named(() => service().decline(ctx.session.user.id, ctx.params.id)),
    cancelGoal: (ctx) => prepare(ctx, (s) => s.cancel(ctx.session.user.id, ctx.params.id)),
  };
}
