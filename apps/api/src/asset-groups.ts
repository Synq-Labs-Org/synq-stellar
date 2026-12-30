/**
 * The asset group routes: what is wired, how a prepared call becomes an operation the member signs, and the handlers.
 * Signed operations go to the existing /v1/operations/:id/signature route, under the same rules as every other group
 * operation: passkey approval, the sponsor as fee payer only, one send, and reconciliation by hash.
 */
import type { ChainClient, EnvelopeSigner, ExecutionStore } from "@sync-stellar/chain-stellar";
import {
  assetCalls, contractError, createAssetGroups, operationIdFor, PINNED_ORACLE, PRICE_ERRORS, findGroup, splitDraft,
  type AssetGroupConfig, type AssetGroups, type CodeHashes, type OracleConfig, type Prepared,
} from "@sync-stellar/asset-groups";
import { Refusal } from "@sync-stellar/domain";
import { setAside, signingContext, type Approval, type Approvals, type SigningChoice } from "@sync-stellar/identity";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { ASSET_REGISTRY_VERSION, EURC, USDC, XLM } from "@sync-stellar/registry";
import {
  type Activation, type AssetOperation, type AssetOperationKind, type RouteBody, type RouteName, type RouteParams,
  type RouteQuery, type RouteResponse, releasedAssetGroups,
} from "@sync-stellar/schemas";
import { transactionOf } from "./adapters/executions.ts";
import { createPrivateMember, offPrivateMember, type MemberRelayer, type PrivateMemberPort, type PrivateMembers } from "./private-member.ts";
import { createContractDeployer } from "./contract-deployer.ts";
import { isPublicCode, sponsorRefusal } from "./errors.ts";
import type { MarketReader } from "./market.ts";
import type { GroupPort, SponsorPort } from "./ports.ts";
import type { Quota } from "@sync-stellar/sponsor";

export interface AssetGroupsOptions {
  /** The ASSET_GROUPS flag. */
  readonly enabled: boolean;
  /** Code new vaults are created with. There is no built-in value: nothing is uploaded until an operator says so. */
  readonly pins: CodeHashes | null;
  readonly pricedDeployment?: boolean;
  readonly oracle?: OracleConfig | null;
  /** The pools rules may name, where a test gives its own. No environment value sets it. */
  readonly reviewedPools?: AssetGroupConfig["reviewedPools"];
  /** The least a vault takes first, where a test or a test-network proof gives its own. No environment value sets it. */
  readonly minFirstDeposit?: AssetGroupConfig["minFirstDeposit"];
}

const HEX = /^[0-9a-f]{64}$/;
/** ASSET_GROUPS=1, ASSET_GROUP_WASM_HASHES="mandate=..,authority=..,vault=..", ASSET_GROUPS_PRICED=1. */
export function assetGroupOptions(env: Record<string, string | undefined>, released = releasedAssetGroups()): AssetGroupsOptions {
  // The released code, once there is one, is not configurable: a different one named here is refused.
  let pins: CodeHashes | null = released;
  if (env.ASSET_GROUP_WASM_HASHES) {
    const found = new Map(env.ASSET_GROUP_WASM_HASHES.split(",").map((part) => part.trim().split("=") as [string, string]));
    const [mandate, authority, vault] = ["mandate", "authority", "vault"].map((role) => found.get(role) ?? "");
    if (found.size !== 3 || ![mandate, authority, vault].every((h) => HEX.test(h!))) throw new Refusal("ENV_INVALID", { invalid: "ASSET_GROUP_WASM_HASHES" });
    if (released && (released.mandate !== mandate || released.authority !== authority || released.vault !== vault)) {
      throw new Refusal("ENV_INVALID", { invalid: "ASSET_GROUP_WASM_HASHES" });
    }
    pins = { mandate: mandate!, authority: authority!, vault: vault! };
  }
  return { enabled: env.ASSET_GROUPS === "1", pins, pricedDeployment: env.ASSET_GROUPS_PRICED === "1" };
}

type Kind = AssetOperationKind;
export interface AssetGroupsPort {
  /** Whether the group is one of these, which the routes of the earlier vaults must not touch. */
  holds(groupId: string): Promise<boolean>;
  /** Whether someone who is not in the chat may still read and leave: they hold shares. */
  stillHolds(userId: string, groupId: string): Promise<boolean>;
  readonly service: AssetGroups | null;
  /** Members known by a key account of their own. Switched off, only the way out of those there already is found. */
  readonly privateMembers: PrivateMemberPort;
  /** Records a prepared call as an operation of this member. */
  operation(userId: string, groupId: string, prepared: Prepared, choice?: SigningChoice): Promise<AssetOperation>;
  activate(userId: string, groupId: string, hash: string, sessionId: string): Promise<Activation>;
}

const notWired = async (): Promise<never> => { throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" }); };
export const unavailableAssetGroups: AssetGroupsPort = { holds: async () => false, stillHolds: async () => false, service: null, privateMembers: offPrivateMember, operation: notWired, activate: notWired };

export interface AssetGroupsDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly origin: string;
  readonly sponsor: EnvelopeSigner;
  /** The store that keeps the sponsor's reserve: deployments are ordinary spending. */
  readonly store: ExecutionStore;
  readonly approvals: Approvals;
  readonly limits: { maxFeeStroops: bigint; perSession: Quota; perAccount: Quota; global: Quota };
  readonly inner: SponsorPort;
  readonly options: AssetGroupsOptions;
  readonly agent: string | null;
  readonly market: () => MarketReader;
  readonly poll?: { attempts: number; intervalMs: number };
  /** PRIVATE_PREVIEW=1, and the private relayer once it is there. The way out needs the relayer with the switch off too. */
  readonly privateMembers?: { readonly enabled: boolean; readonly relayer: () => MemberRelayer | null } | undefined;
}

/** Signed operations that take money out or take authority away. */
export const ASSET_EXIT_KINDS: ReadonlySet<string> = new Set<Kind>(["PAUSE", "AGENT_REVOKE", "REDEEM_IN_KIND", "REDEEM_REQUEST", "REDEEM_CANCEL", "ASSET_UNWIND", "ASSET_PAY_OUT"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Every refusal of a preparation under a public code; a contract's own error is named in `field`. */
export function toPublic(cause: unknown): unknown {
  const name = contractError(cause);
  if (name) return PRICE_ERRORS.has(name) ? new Refusal("READ_UNAVAILABLE", { field: "price" }) : new Refusal("REQUEST_INVALID", { field: name });
  const error = sponsorRefusal(cause);
  if (!(error instanceof Refusal) || isPublicCode(error.code)) return error;
  return new Refusal("REQUEST_INVALID", { field: error.code });
}

/** A private member signs no passkey request: their calls are prepared and relayed by the private routes. */
const PRIVATE_MEMBER = "SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND member_address IS NOT NULL";

/** Returns the port, and the sponsor port that also knows these operations. */
export function composeAssetGroups(deps: AssetGroupsDeps): { assetGroups: AssetGroupsPort; sponsor: SponsorPort; privateMembers: PrivateMembers | null } {
  const { pool, client, approvals, inner, options } = deps;
  const { maxFeeStroops, ...quotas } = deps.limits;
  const deployer = createContractDeployer({
    client, store: deps.store, signer: deps.sponsor, allowedWasm: options.pins ? Object.values(options.pins) : [], maxFeeStroops, quotas, pool: "group",
    ...(deps.poll ? { poll: deps.poll } : {}),
  });
  const config: AssetGroupConfig = {
    enabled: options.enabled, pins: options.pins, agent: deps.agent, pricedDeployment: options.pricedDeployment ?? false,
    tokens: { usdc: USDC.contract, xlm: XLM.contract, eurc: EURC.contract, registryVersion: ASSET_REGISTRY_VERSION },
    oracle: options.oracle === undefined ? PINNED_ORACLE : options.oracle,
    minFirstDeposit: options.minFirstDeposit ?? { usdc: 10_000_000n, xlm: 10_000_000n, eurc: 10_000_000n },
    pools: async () => (await deps.market().pools()).map((p) => ({ pool: p.pool, wasmHash: p.wasmHash })),
    ...(options.reviewedPools ? { reviewedPools: options.reviewedPools } : {}),
  };
  const service = createAssetGroups({ pool, client, config, deployer, transactionOf });

  async function operation(userId: string, groupId: string, prepared: Prepared, choice?: SigningChoice): Promise<AssetOperation> {
    const { call } = prepared;
    const notPrivate = async (db: Pick<Pool, "query">) => {
      if ((await db.query(PRIVATE_MEMBER, [groupId, userId])).rowCount) throw new Refusal("REQUEST_INVALID", { field: "PrivateMember" });
    };
    await notPrivate(pool);
    const credential = await approvals.choose(userId, choice);
    if (!credential) throw new Refusal("SIGNATURE_INVALID");
    let approval: Approval;
    try {
      approval = await approvals.prepare({
        userId, credentialId: credential.credentialId, contract: call.contract, fn: call.fn, args: call.args.map((a) => a.val),
        sub: call.transfers.map((t) => ({ contract: t.token, fn: "transfer", args: assetCalls.transferArgs(t).map((a) => a.val) })),
      }, deps.origin);
    } catch (error) {
      throw toPublic(error);
    }
    // `subject` of a group's operation: the proposal a throw-away is held to. Beside the approval, whose hash it must not change.
    // Setting a private address takes this row for itself, so no passkey call is left behind for the account left.
    await withTransaction(pool, async (db) => {
      await db.query("SELECT 1 FROM groups WHERE id = $1 FOR SHARE", [groupId]);
      await notPrivate(db);
      await db.query("INSERT INTO operations (id, user_id, group_id, kind, approval, subject) VALUES ($1, $2, $3, $4, $5, $6)",
        [approval.challengeId, approval.userId, groupId, call.kind, JSON.stringify(approval), prepared.discards ?? null]);
    });
    if (choice?.replaces) await setAside(pool, userId, choice.replaces);
    await prepared.after?.(approval.challengeId);
    return {
      operationId: approval.challengeId, kind: call.kind, groupId, networkId: client.network.networkId, invocation: assetCalls.invocationOf(call),
      summary: prepared.summary, signingPayload: Buffer.from(approval.authDigest, "hex").toString("base64url"), expiresAt: approval.expiresAt,
      credentialId: credential.credentialId, ...signingContext(approval), terms: prepared.terms ?? null,
      consent: { ...prepared.consent, signatureExpirationLedger: approval.signatureExpirationLedger },
    };
  }

  /** The asset group operation behind an ID, if it is one of this member's. */
  async function own(userId: string, operationId: string) {
    if (!UUID.test(operationId)) return null;
    const { rows } = await pool.query<{ kind: string; group_id: string; discards: string | null; execution_id: string | null }>(
      `SELECT o.kind, o.group_id, o.subject AS discards, e.id AS execution_id
         FROM operations o JOIN asset_groups g ON g.group_id = o.group_id
         LEFT JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
        WHERE o.id = $1 AND o.user_id = $2`,
      [operationId, userId]);
    return rows[0] ?? null;
  }

  const sponsor: SponsorPort = {
    ...inner,
    async exitSignature(userId, operationId) {
      const found = await own(userId, operationId);
      return found ? ASSET_EXIT_KINDS.has(found.kind) : (await inner.exitSignature?.(userId, operationId)) ?? false;
    },
    async submit(userId, operationId, signature, sessionId) {
      const found = await own(userId, operationId);
      // The operation was looked up by its own ID, so the answer does not name the group to someone who has left it.
      const unnamed = (error: unknown): never => {
        throw error instanceof Refusal && error.code === "GROUP_NOT_FOUND" ? new Refusal("RESOURCE_NOT_FOUND") : toPublic(error);
      };
      // A proposal prepared before another one that leaves this member out was opened is not sponsored after it.
      if (found?.kind === "MANDATE_PROPOSE") {
        await service.mayPropose(userId, found.group_id).catch(unnamed);
      }
      // What throws a proposal away is not sent once rules are in force or another proposal is open. One already sent
      // is only asked about: its own effect would otherwise read as a reason to refuse, including when a second tab
      // raced past the first check.
      if (found?.discards && !found.execution_id) {
        try {
          await service.mayDiscard(userId, found.group_id, found.discards);
        } catch (error) {
          const again = await own(userId, operationId);
          if (!again?.execution_id) unnamed(error);
          const record = await deps.store.get(again!.execution_id!);
          return { operationId, groupId: again!.group_id, executionId: record.id, transaction: transactionOf(record) };
        }
      }
      // A deposit is held back by the flag, or by an earlier one that has no answer yet.
      if (found?.kind === "DEPOSIT") {
        if (!options.enabled) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" });
        await service.settleEarlierDeposit(userId, found.group_id, operationId);
      }
      return inner.submit(userId, operationId, signature, sessionId);
    },
  };

  const members = deps.privateMembers ? createPrivateMember({
    pool, client, service, enabled: deps.privateMembers.enabled, reserved: [deps.sponsor.publicKey, ...(deps.agent ? [deps.agent] : [])], depositsOn: options.enabled,
    relayer: deps.privateMembers.relayer, exitKinds: ASSET_EXIT_KINDS, named: toPublic,
  }) : null;

  const assetGroups: AssetGroupsPort = {
    service, operation, privateMembers: members ?? offPrivateMember,
    holds: async (groupId) => (await findGroup(pool, groupId)) !== null,
    stillHolds: (userId, groupId) => service.stillHolds(userId, groupId),
    async activate(userId, groupId, hash, sessionId) {
      return inner.activate(userId, await service.activation(userId, groupId, hash), sessionId);
    },
  };
  return { assetGroups, sponsor, privateMembers: members };
}

/* ---- routes ---- */

export type AssetRouteName = Extract<RouteName,
  "assetHeld" | "walletGroupMoves" | "assetGroup" | "createAssetGroup" | "assetTerms" | "proposeAssetTerms" | "approveAssetTerms" | "activateAssetTerms" | "assetBalances"
  | "assetHolders" | "assetReviewedPools" | "assetSplitDraft" | "assetPoolFacts" | "assetDepositPreview" | "assetDeposit" | "assetExitPreview" | "assetExit" | "assetWithdrawals" | "assetWithdraw"
  | "assetUnwind" | "assetCancel" | "assetPayOut" | "assetPause" | "assetRevokeAgent" | "assetDiscardTerms" | "deployGroup"
  | "setPrivateMember" | "preparePrivateCall" | "relayPrivateCall">;
interface Context<N extends RouteName> {
  readonly session: { readonly user: { readonly id: string } };
  readonly token: string;
  readonly choice: SigningChoice;
  readonly params: RouteParams<N>;
  readonly query: RouteQuery<N>;
  readonly body: RouteBody<N>;
  readonly key: string;
}
export type AssetHandlers = { [N in AssetRouteName]: (ctx: Context<N>) => Promise<RouteResponse<N>> };

export function assetGroupHandlers(port: AssetGroupsPort, group: GroupPort, sessionOf: (token: string) => string,
  recorded: (groupId: string) => Promise<void>): AssetHandlers {
  const service = (): AssetGroups => {
    if (!port.service) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" });
    return port.service;
  };
  const who = (ctx: { session: { user: { id: string } }; params: { id: string } }) => [ctx.session.user.id, ctx.params.id] as const;
  /** Reads of the chain made while preparing refuse with the contract's name. */
  const named = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw toPublic(error);
    }
  };
  const prepare = async (choice: SigningChoice, userId: string, groupId: string, build: (s: AssetGroups) => Promise<Prepared>) =>
    port.operation(userId, groupId, await named(() => build(service())), choice);
  const keyed = (ctx: { session: { user: { id: string } }; params: { id: string }; key: string }) => operationIdFor(...who(ctx), ctx.key);

  return {
    setPrivateMember: (ctx) => port.privateMembers.set(ctx.session.user.id, sessionOf(ctx.token), ctx.params.id, ctx.body),
    preparePrivateCall: (ctx) => port.privateMembers.prepare(...who(ctx), ctx.key, ctx.body),
    relayPrivateCall: (ctx) => port.privateMembers.relay(...who(ctx), ctx.body),
    // A group with an asset vault gets no vault of the earlier kind.
    async deployGroup(ctx) {
      if (await port.holds(ctx.params.id)) throw new Refusal("SCHEDULE_REFUSED", { field: "group_has_vault" });
      return group.deploy(ctx.session.user.id, ctx.params.id, sessionOf(ctx.token));
    },
    async assetHeld(ctx) {
      return { groups: port.service ? await port.service.held(ctx.session.user.id) : [] };
    },
    walletGroupMoves: (ctx) => service().walletMoves(ctx.session.user.id, ctx.query),
    assetGroup: (ctx) => named(() => service().view(...who(ctx))),
    async createAssetGroup(ctx) {
      // The set-up may be recorded even where creating a contract then fails, so the colour is matched either way.
      try {
        return await named(() => service().create(...who(ctx), sessionOf(ctx.token), ctx.body));
      } finally {
        await recorded(ctx.params.id).catch(() => undefined);
      }
    },
    assetTerms: (ctx) => named(() => service().terms(...who(ctx))),
    proposeAssetTerms: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.propose(...who(ctx), ctx.body)),
    approveAssetTerms: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.approve(...who(ctx), ctx.params.hash)),
    activateAssetTerms: (ctx) => named(() => port.activate(...who(ctx), ctx.params.hash, sessionOf(ctx.token))),
    assetBalances: (ctx) => named(() => service().balances(...who(ctx))),
    assetHolders: (ctx) => named(() => service().holders(...who(ctx))),
    assetReviewedPools: (ctx) => named(() => service().reviewedPools(...who(ctx))),
    // The rules everybody would sign to move to two pools. A read: nothing is proposed by asking.
    assetSplitDraft: (ctx) => named(async () => {
      const { active } = await service().terms(...who(ctx));
      if (!active) throw new Refusal("MANDATE_NOT_OPEN");
      const draft = splitDraft(active, await service().reviewedPools(...who(ctx)), Date.now());
      if (draft === "NOTHING") throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "second_pool" });
      if (draft === "TOO_LITTLE_ROOM") throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "pool_limit" });
      return draft;
    }),
    assetPoolFacts: (ctx) => named(() => service().poolFacts(...who(ctx), ctx.query.sharesAtoms ? BigInt(ctx.query.sharesAtoms) : null)),
    assetDepositPreview: (ctx) => named(() => service().depositPreview(...who(ctx), ctx.query)),
    assetDeposit: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.deposit(...who(ctx), keyed(ctx), ctx.body)),
    assetExitPreview: (ctx) => named(() => service().exitPreview(...who(ctx), BigInt(ctx.query.sharesAtoms))),
    assetExit: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.exit(...who(ctx), keyed(ctx), ctx.body)),
    assetWithdrawals: (ctx) => named(() => service().withdrawals(...who(ctx))),
    assetWithdraw: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.withdraw(...who(ctx), keyed(ctx), ctx.body)),
    assetUnwind: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.unwind(...who(ctx), ctx.params.requestId, ctx.body)),
    assetCancel: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.cancel(...who(ctx), ctx.params.requestId)),
    assetPayOut: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.payOut(...who(ctx), ctx.body.holder)),
    assetDiscardTerms: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.discard(...who(ctx), ctx.params.hash)),
    assetPause: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.safety(...who(ctx), "PAUSE")),
    assetRevokeAgent: (ctx) => prepare(ctx.choice, ...who(ctx), (s) => s.safety(...who(ctx), "AGENT_REVOKE")),
  };
}
