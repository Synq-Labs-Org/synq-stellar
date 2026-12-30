/**
 * What a member of an asset group may read and what may be prepared for their signature. Nothing here signs or sends.
 * Every entry checks membership first; exits, pause and revoke never read a price, a balance or the feature flag.
 */
import { createHash } from "node:crypto";
import { xdr } from "@stellar/stellar-sdk";
import { createPipeline, readContractIdentity, type ChainClient, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createExecutionStore, readLastVersion, withTransaction, type Pool } from "@sync-stellar/ledger";
import { pricedDepositConsent, type AssetVaultSnapshot } from "@sync-stellar/kernel";
import { ASSET_MODE_CODE, assetParamsToScVal, compareAddresses } from "@sync-stellar/mandate";
import { ASSET_REFUSALS } from "@sync-stellar/schemas";
import type {
  AssetTermsDto, AssetBalances, AssetDepositPreview, AssetDepositPreviewQuery, AssetDepositRequest, AssetExitRequest, AssetGroupDto, AssetHeld, AssetPoolFacts, AssetReviewedPools, AssetHolders, AssetOperation,
  AssetTermsView, AssetWithdrawalList, AssetWithdrawalRequest, CreateAssetGroupRequest, ProposeAssetTermsRequest, Transaction,
} from "@sync-stellar/schemas";
import * as calls from "./calls.ts";
import * as chain from "./chain.ts";
import { verifyCoins } from "./coins.ts";
import { walletGroupMoves } from "./wallet-moves.ts";
import { PRICE_ERRORS } from "./errors.ts";
import { readSources, sourcesMatch, verifyPools, verifySources, type OracleConfig } from "./pinned.ts";
import { readPoolFacts } from "./pool-facts.ts";
import { readReviewedPools, requireReviewed, REVIEWED_POOLS, type ReviewedPool } from "./reviewed-pools.ts";
import { accountsOf, addressIn, findGroup, memberGroup, usersByAccount } from "./store.ts";
import { buildParams, sealParams, termsDto } from "./terms.ts";
import {
  ASSET_INDEX, assetOfIndex, assetsOf, baseAssetOf, INTERFACE_VERSION, requireAsset, ROLES, tokenOf,
  type AssetGroup, type CodeHashes, type GroupAsset, type Role,
} from "./types.ts";

export interface Deployer {
  addressOf(salt: Buffer): string;
  deploy(request: {
    sessionId: string; accountId: string; groupId: string; wasmHash: string; salt: Buffer; constructorArgs: readonly xdr.ScVal[];
  }, attempt: number): Promise<{ exists: boolean }>;
  reconcile(executionId: string): Promise<ExecutionRecord>;
}
export interface AssetGroupConfig {
  /** The ASSET_GROUPS flag. Off stops new groups and new deposits, and nothing else. */
  readonly enabled: boolean;
  /** The code new vaults are created with. Null refuses creation; existing groups keep their own record. */
  readonly pins: CodeHashes | null;
  readonly tokens: { readonly usdc: string; readonly xlm: string; readonly eurc: string; readonly registryVersion: number };
  /** Null refuses new MIXED groups. */
  readonly oracle: OracleConfig | null;
  readonly pricedDeployment: boolean;
  /** The agent's public key that terms name. Null refuses proposals. */
  readonly agent: string | null;
  readonly minFirstDeposit: { readonly usdc: bigint; readonly xlm: bigint; readonly eurc: bigint };
  pools(): Promise<readonly { pool: string; wasmHash: string }[]>;
  /** The lending pools rules may name. This build's own list unless a test gives another; never read from anywhere. */
  readonly reviewedPools?: readonly ReviewedPool[];
}
export interface ServiceDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly config: AssetGroupConfig;
  readonly deployer?: Deployer;
  /** How an execution is shown to clients. */
  readonly transactionOf: (record: ExecutionRecord) => Transaction;
}

/** A call ready for the member's signature, the sentence that describes it, and its plain fields. */
export interface Prepared {
  readonly call: calls.Call;
  readonly summary: string;
  readonly consent: Omit<AssetOperation["consent"], "signatureExpirationLedger">;
  /** The terms a proposal or approval is about. */
  readonly terms?: AssetTermsDto;
  /** Recorded once the operation has an ID. */
  readonly after?: (operationId: string) => Promise<void>;
  /** The proposal this call is meant to throw away. Kept with the operation, and checked again before it is sent. */
  readonly discards?: string;
}

const NOTHING = {
  deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null, minSharesAtoms: null, minAmounts: null,
  rulesHash: null, allowPriced: null,
} as const;
const iso = (secs: bigint) => new Date(Number(secs) * 1000).toISOString();
const UNRESOLVED = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
export const contractPrefix = (address: string) => `contract:${address}:`;
const pair = (usdc: bigint, xlm: bigint) => ({ usdcAtoms: usdc.toString(), xlmAtoms: xlm.toString() });
const DEPOSIT_SECS = 600n;
/** The vault's FORMER_PAYOUT_WAIT. */
const FORMER_PAYOUT_WAIT = 7n * 86_400n;

/** A contract's refusal under a public code, with its name; a price refusal says the price is the problem. */
export async function refusedByContract<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const name = chain.contractError(error);
    if (!name) throw error;
    if (PRICE_ERRORS.has(name)) throw new Refusal("READ_UNAVAILABLE", { field: "price", reason: name });
    throw new Refusal("REQUEST_INVALID", { field: name });
  }
}

export function createAssetGroups(deps: ServiceDeps) {
  const { pool, client, config } = deps;
  const reviewed = config.reviewedPools ?? REVIEWED_POOLS;
  const store = createExecutionStore(pool);
  // Looks transactions up by hash. It holds no key.
  const lookup = createPipeline({
    client, store, envelopeSigner: {
      publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      signEnvelope: async () => { throw new Refusal("SIGN_REFUSED", { field: "api" }); },
    },
  });

  const off = () => new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" });

  /** The member's own ready group. An old group has no row here, so nothing of it is ever read with these calls. */
  async function ready(userId: string, groupId: string) {
    const member = await memberGroup(pool, userId, groupId);
    const group = await findGroup(pool, groupId);
    if (!group?.ready) throw new Refusal("NOT_DEPLOYED");
    return { group, ...member };
  }
  async function acting(userId: string, groupId: string) {
    const found = await ready(userId, groupId);
    if (!found.account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    return { ...found, account: found.account };
  }

  /** Whether this user's account holds shares of the group's vault, in the chat or not. */
  async function stillHolds(userId: string, groupId: string): Promise<boolean> {
    // Asked about whatever the address said, before anything has checked it.
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(groupId)) return false;
    const group = await findGroup(pool, groupId);
    if (!group?.ready) return false;
    const account = await addressIn(pool, userId, groupId);
    if (!account) return false;
    await chain.verifyCode(client, group, ["vault"]);
    return (await chain.readShares(client, group.addresses.vault, account)) > 0n;
  }
  /** For reading and leaving: a chat member, or someone who holds shares. Leaving the chat takes no money hostage. */
  /** Left chats whose vault this user still holds shares of. An unreadable one is listed rather than lost. */
  async function held(userId: string): Promise<AssetHeld["groups"]> {
    const { rows } = await pool.query<{ id: string; name: string }>(
      `SELECT g.id, g.name FROM memberships m JOIN groups g ON g.id = m.group_id JOIN asset_groups a ON a.group_id = g.id
        WHERE m.user_id = $1 AND m.status = 'LEFT' AND a.ready_at IS NOT NULL ORDER BY g.name, g.id LIMIT 20`, [userId]);
    const found: AssetHeld["groups"] = [];
    for (const { id, name } of rows) {
      const holds = await stillHolds(userId, id).then((yes) => yes, () => null);
      if (holds !== false) found.push({ groupId: id, name, checked: holds === true });
    }
    return found;
  }

  async function admitted(userId: string, groupId: string) {
    try {
      return await memberGroup(pool, userId, groupId);
    } catch (error) {
      if (!(error instanceof Refusal && error.code === "GROUP_NOT_FOUND") || !(await stillHolds(userId, groupId))) throw error;
      const { rows } = await pool.query<{ chain_group_id: string }>("SELECT chain_group_id FROM groups WHERE id = $1", [groupId]);
      return { chainGroupId: rows[0]!.chain_group_id, account: await addressIn(pool, userId, groupId) };
    }
  }
  async function open(userId: string, groupId: string) {
    const member = await admitted(userId, groupId);
    const group = await findGroup(pool, groupId);
    if (!group?.ready) throw new Refusal("NOT_DEPLOYED");
    return { group, ...member };
  }

  async function latestDeploy(address: string): Promise<ExecutionRecord | null> {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM executions WHERE action_key LIKE $1 ORDER BY split_part(action_key, ':', 3)::int DESC LIMIT 1", [`${contractPrefix(address)}%`]);
    return rows[0] ? store.get(rows[0].id) : null;
  }

  async function markReady(group: AssetGroup): Promise<boolean> {
    for (const role of ROLES) {
      try {
        await readContractIdentity(client, group.addresses[role]);
      } catch (error) {
        if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return false;
        throw error;
      }
    }
    await chain.verifyLinks(client, group);
    await pool.query("UPDATE asset_groups SET ready_at = now() WHERE group_id = $1 AND ready_at IS NULL", [group.groupId]);
    return true;
  }

  async function view(userId: string, groupId: string): Promise<AssetGroupDto> {
    await admitted(userId, groupId);
    const group = await findGroup(pool, groupId);
    const base = { groupId, newDepositsEnabled: config.enabled };
    if (!group) {
      return {
        ...base, status: "NOT_STARTED", mode: null, baseAsset: null, interfaceVersion: null, registryVersion: null, assets: [], founders: [],
        pricedDepositDeployed: false, contracts: [],
      };
    }
    const contracts: AssetGroupDto["contracts"] = [];
    for (const role of ROLES) {
      let found = await latestDeploy(group.addresses[role]);
      if (deps.deployer && found && UNRESOLVED.includes(found.state)) found = await deps.deployer.reconcile(found.id).catch(() => found);
      contracts.push({ role, address: group.addresses[role], wasmHash: group.hashes[role], transaction: found ? deps.transactionOf(found) : null });
    }
    const isReady = group.ready || (await markReady(group).catch(() => false));
    return {
      ...base, status: isReady ? "READY" : "PENDING", mode: group.mode, baseAsset: baseAssetOf(group.mode),
      interfaceVersion: group.interfaceVersion, registryVersion: group.registryVersion,
      assets: assetsOf(group.mode).map((asset) => ({ asset, contract: tokenOf(group, asset) })),
      founders: [...group.founders], pricedDepositDeployed: group.pricedAllowed, contracts,
    };
  }

  const saltFor = (chainGroupId: string, role: Role) => createHash("sha256").update(`sync-stellar/asset-group/${chainGroupId}/${role}`).digest();

  function constructorArgs(group: AssetGroup): Record<Role, xdr.ScVal[]> {
    const { mandate, authority, vault } = group.addresses;
    const mode = chain.u32Val(ASSET_MODE_CODE[group.mode]);
    // The least the vault takes first, in the coin of its first slot.
    const minFirst = group.mode === "EURC_ONLY" ? config.minFirstDeposit.eurc : config.minFirstDeposit.usdc;
    const usdc = chain.addressVal(group.usdc);
    const xlm = chain.addressVal(group.xlm);
    const oracle = group.mode === "MIXED" ? config.oracle! : null;
    const entry = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
    // Fields of a contract struct are a map in name order.
    const struct = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(fields).sort().map((name) => entry(name, fields[name]!)));
    return {
      mandate: [chain.bytes32Val(group.chainGroupId), chain.addressVal(vault), chain.bytes32Val(group.hashes.vault), chain.addressVal(authority),
        chain.bytes32Val(group.hashes.authority), mode, usdc, xlm, xdr.ScVal.scvVec(group.founders.map(chain.addressVal))],
      authority: [chain.addressVal(mandate), chain.addressVal(vault)],
      vault: [struct({
        mode, mandate: chain.addressVal(mandate), authority: chain.addressVal(authority), usdc, xlm,
        min_first: xdr.ScVal.scvVec([chain.i128Val(minFirst), chain.i128Val(config.minFirstDeposit.xlm)]),
        allow_priced_deposit: xdr.ScVal.scvBool(group.pricedAllowed),
        oracle: xdr.ScVal.scvVec(oracle ? [struct({
          chainlink: chain.addressVal(oracle.chainlink), chainlink_hash: chain.bytes32Val(oracle.chainlinkHash),
          feed_usdc: chain.bytes32Val(oracle.feedUsdc), feed_xlm: chain.bytes32Val(oracle.feedXlm),
          reflector: chain.addressVal(oracle.reflector), reflector_hash: chain.bytes32Val(oracle.reflectorHash),
        })] : []),
      })],
    };
  }

  async function create(userId: string, groupId: string, sessionId: string, input: CreateAssetGroupRequest): Promise<AssetGroupDto> {
    const member = await memberGroup(pool, userId, groupId);
    let group = await findGroup(pool, groupId);
    if (group && (group.mode !== input.mode || (input.allowPricedDeposit ?? false) !== group.pricedAllowed)) {
      throw new Refusal("TERMS_MISMATCH", { field: "mode" });
    }
    if (group?.ready) return view(userId, groupId);
    if (!config.enabled) throw off();
    if (!deps.deployer) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" });
    const firstSlot = input.mode === "EURC_ONLY" ? config.tokens.eurc : config.tokens.usdc;
    await verifyCoins(client, group ?? { mode: input.mode, usdc: firstSlot, xlm: config.tokens.xlm });
    if (!group) {
      // What the group holds and who its founders are is fixed here for good, so it is its maker's to do. Anyone may finish it.
      const maker = await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE' AND role = 'CREATOR'", [groupId, userId]);
      if (!maker.rowCount) throw new Refusal("SCHEDULE_REFUSED", { field: "maker_only" });
      const old = await pool.query(
        "SELECT 1 FROM group_contracts WHERE group_id = $1 UNION ALL SELECT 1 FROM groups WHERE id = $1 AND vault IS NOT NULL", [groupId]);
      if (old.rowCount) throw new Refusal("SCHEDULE_REFUSED", { field: "group_has_vault" });
      if (!config.pins) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
      if (input.mode === "MIXED" && !config.oracle) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "oracle" });
      const priced = input.allowPricedDeposit ?? false;
      if (priced && (input.mode !== "MIXED" || !config.pricedDeployment)) throw new Refusal("TERMS_MISMATCH", { field: "allowPriced" });
      const pins = config.pins;
      await withTransaction(pool, async (db) => {
        // Setting a member's address takes the same lock.
        await db.query("SELECT 1 FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
        const members = await accountsOf(db, groupId);
        // Founders are fixed for good, so someone who joined or left since the maker looked stops it.
        if (input.founderIds && [...input.founderIds].sort().join() !== members.map((m) => m.userId).sort().join()) {
          throw new Refusal("TERMS_MISMATCH", { field: "founders" });
        }
        if (members.some((m) => !m.account)) throw new Refusal("MEMBER_ACCOUNT_MISSING");
        // Circle's test dollar never enters the private pool, so only a group of XLM alone has a private member.
        if (input.mode !== "XLM_ONLY" && members.some((m) => m.private)) throw new Refusal("REQUEST_INVALID", { field: "PrivateMemberXlmOnly" });
        if (members.length < 1 || members.length > 16) throw new Refusal("MEMBER_COUNT_INVALID");
        const founders = members.map((m) => m.account!).sort(compareAddresses);
        const address = (role: Role) => deps.deployer!.addressOf(saltFor(member.chainGroupId, role));
        await db.query(
          `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
             mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (group_id) DO NOTHING`,
          [groupId, input.mode, baseAssetOf(input.mode), INTERFACE_VERSION, config.tokens.registryVersion, firstSlot, config.tokens.xlm,
            founders, priced, address("mandate"), address("authority"), address("vault"),
            pins.mandate, pins.authority, pins.vault, userId]);
        // Somebody invited from now on is told the coin before joining (packages/conversation).
        if (input.mode === "EURC_ONLY") await db.query("UPDATE groups SET intended_holds = 'EURC_ONLY' WHERE id = $1", [groupId]);
      });
      group = (await findGroup(pool, groupId))!;
      // Lost the race to a request for another mode or other price rules: that one stands.
      if (group.mode !== input.mode) throw new Refusal("TERMS_MISMATCH", { field: "mode" });
      if (group.pricedAllowed !== priced) throw new Refusal("TERMS_MISMATCH", { field: "allowPriced" });
    }
    if (group.mode === "MIXED" && !config.oracle) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "oracle" });
    const args = constructorArgs(group);
    for (const role of ROLES) {
      const address = group.addresses[role];
      const failed = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${contractPrefix(address)}%`]);
      const result = await deps.deployer.deploy(
        { sessionId, accountId: userId, groupId, wasmHash: group.hashes[role], salt: saltFor(group.chainGroupId, role), constructorArgs: args[role] },
        failed.rows[0]!.n + 1);
      // Later contracts wait: an unresolved transaction holds the sponsor's sequence number.
      if (!result.exists) break;
    }
    return view(userId, groupId);
  }

  /* ---- terms ---- */

  /** Terms as fields, words and signed bytes, with who has signed them according to the chain. */
  async function describe(group: AssetGroup, t: chain.Terms, active: chain.Terms | null, now: bigint, approvals: readonly boolean[]): Promise<AssetTermsDto> {
    const { rows } = await pool.query<{ terms_text: string }>("SELECT terms_text FROM asset_terms WHERE group_id = $1 AND hash = $2", [group.groupId, t.hash]);
    return termsDto(t, {
      active, approved: new Set(t.params.members.filter((_, i) => approvals[i])), users: await usersByAccount(pool, group.groupId, t.params.members),
      text: rows[0]?.terms_text ?? null, now,
    });
  }
  const approvalsOf = (group: AssetGroup, t: chain.Terms) =>
    Promise.all(t.params.members.map((m) => chain.readApproved(client, group.addresses.mandate, t.hash, m)));

  async function terms(userId: string, groupId: string): Promise<AssetTermsView> {
    const { group } = await open(userId, groupId);
    await chain.verifyCode(client, group, ["mandate"]);
    const vault = await readSources(client, group.addresses.vault).catch(() => null);
    const [active, proposal, now] = await Promise.all([
      chain.readActive(client, group.addresses.mandate), chain.readProposal(client, group.addresses.mandate), chain.closeTime(client),
    ]);
    const dto = async (t: chain.Terms) => describe(group, t, active, now, await approvalsOf(group, t));
    const since = active ? (await chain.readConsent(client, group.addresses.mandate, active.params.members[0]!)).active_since : 0n;
    return {
      vault: vault ? {
        pricedDepositSwitch: vault.pricedDeposit,
        priceSources: vault.oracles.map((o) => ({ reflector: o.reflector, chainlink: o.chainlink, feedXlm: o.feedXlm, feedUsdc: o.feedUsdc })),
        matchesRegistry: sourcesMatch(group, vault, config.oracle),
      } : null,
      active: active ? { ...await dto(active), paused: active.paused, agentRevoked: active.agentRevoked, epoch: active.epoch, activeSince: iso(since) } : null,
      proposal: proposal && proposal.hash !== active?.hash
        ? { ...await dto(proposal), outsideHolders: await chain.readOutsideHolders(client, group.addresses, proposal.hash, proposal.params.members) } : null,
    };
  }

  /**
   * The contract takes any key as the agent, so a member can put their own on the ledger. Such terms are neither signed
   * nor paid into from here. The hash in each signed call covers the agent, so what is checked when a call is prepared is
   * what is sent. Nothing on the way out asks.
   */
  function requireOwnAgent(t: chain.Terms): void {
    if (t.params.agent !== config.agent) throw new Refusal(ASSET_REFUSALS.otherAgent.code, { field: ASSET_REFUSALS.otherAgent.field });
  }

  /**
   * Every new proposal replaces the open one and voids its signatures, so a member being left out could block it for ever.
   * Only this server's preparing and sponsoring is held back: the contract still takes the same call sent to it directly.
   */
  async function refuseLeftOut(group: AssetGroup, account: string): Promise<void> {
    const open = await chain.readProposal(client, group.addresses.mandate);
    if (!open || open.proposer === account || open.params.members.includes(account)) return;
    if (await chain.closeTime(client) < open.params.approvalDeadline) {
      throw new Refusal(ASSET_REFUSALS.leftOut.code, { field: ASSET_REFUSALS.leftOut.field });
    }
  }
  /** The pools of rules that may still be signed or started: each on the reviewed list, and running the listed code. */
  async function verifyListedPools(group: AssetGroup, pools: readonly { pool: string; asset: number; wasmHash: string }[]): Promise<void> {
    requireReviewed(reviewed, pools.map((p) => ({ pool: p.pool, token: p.asset === ASSET_INDEX.XLM ? group.xlm : group.usdc, wasmHash: p.wasmHash })));
    await verifyPools(client, pools);
  }
  async function mayPropose(userId: string, groupId: string): Promise<void> {
    const { group, account } = await acting(userId, groupId);
    await refuseLeftOut(group, account);
  }

  async function propose(userId: string, groupId: string, input: ProposeAssetTermsRequest): Promise<Prepared> {
    const { group, account } = await acting(userId, groupId);
    await chain.verifyLinks(client, group);
    await verifySources(client, group, config.oracle);
    await verifyCoins(client, group);
    // The contracts take only a key account as the agent.
    if (!config.agent?.startsWith("G")) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "agent" });
    await refuseLeftOut(group, account);
    const people = new Map((await accountsOf(pool, groupId)).map((m) => [m.userId, m.account]));
    const members = input.memberIds.map((id) => {
      if (!people.has(id)) throw new Refusal("REQUEST_INVALID", { field: "memberIds" });
      const found = people.get(id);
      if (!found) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      return found;
    });
    // The contract takes exactly the founders in the first rules, and says only "bad parameters" otherwise.
    const inForce = await chain.readActive(client, group.addresses.mandate);
    if (!inForce
      && [...members].sort(compareAddresses).join() !== group.founders.join()) {
      throw new Refusal("REQUEST_INVALID", { field: "FirstRulesFounders" });
    }
    // The contract waits 7 days for a holder whom neither the rules in force nor the new ones name, and no rules take
    // effect after their time to sign. A holder those in force name must sign whatever that time is.
    if (input.approvalDays < 8) {
      const named = new Set<string>([...members, ...(inForce?.params.members ?? group.founders)]);
      if ((await chain.readHolders(client, group.addresses.vault)).some((h) => !named.has(h))) {
        throw new Refusal(ASSET_REFUSALS.signTooShort.code, { field: ASSET_REFUSALS.signTooShort.field });
      }
    }
    for (const p of input.pools) requireAsset(group.mode, p.asset);
    // Asked before the market reader, so that nothing it knows can put a pool on the list.
    requireReviewed(reviewed, input.pools.map((p) => ({ pool: p.pool, token: tokenOf(group, p.asset) })));
    const observed = input.pools.length ? await config.pools() : [];
    const built = buildParams(input, {
      group, members, agent: config.agent, networkId: client.network.networkId, now: await chain.closeTime(client),
      version: (await readLastVersion(client, group.addresses.mandate)) + 1,
      pools: new Map(observed.map((p) => [p.pool, p.wasmHash])),
    });
    await verifyListedPools(group, built.params.pools);
    const sealed = sealParams(built.params);
    const [active, now] = await Promise.all([chain.readActive(client, group.addresses.mandate), chain.closeTime(client)]);
    await pool.query(
      "INSERT INTO asset_terms (group_id, hash, version, params_xdr, terms_text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [groupId, sealed.hash, sealed.params.version, sealed.xdrHex, built.text]);
    return {
      call: calls.propose(group, account, assetParamsToScVal(sealed.params)),
      // Nothing is approved yet: these terms are not on the chain.
      terms: await describe(group, sealed, active, now, []),
      summary: `Propose version ${sealed.params.version} of the group's terms (${sealed.hash})`,
      consent: { ...NOTHING, rulesHash: sealed.hash, deadline: iso(sealed.params.approvalDeadline) },
    };
  }

  async function approve(userId: string, groupId: string, hash: string): Promise<Prepared> {
    const { group, account } = await acting(userId, groupId);
    await chain.verifyCode(client, group, ["mandate"]);
    const proposal = await chain.readProposal(client, group.addresses.mandate);
    if (proposal?.hash !== hash) throw new Refusal("MANDATE_NOT_OPEN");
    requireOwnAgent(proposal);
    await chain.verifyCode(client, group, ["vault"]);
    await verifySources(client, group, config.oracle);
    await verifyCoins(client, group);
    await verifyListedPools(group, proposal.params.pools);
    const [active, now] = await Promise.all([chain.readActive(client, group.addresses.mandate), chain.closeTime(client)]);
    return {
      call: calls.approve(group, account, hash),
      terms: await describe(group, proposal, active, now, await approvalsOf(group, proposal)),
      summary: `Approve version ${proposal.params.version} of the group's terms (${hash})`,
      consent: { ...NOTHING, rulesHash: hash, deadline: iso(proposal.params.approvalDeadline) },
    };
  }

  /** The proposal that may be activated, after code and links are checked. */
  async function activation(userId: string, groupId: string, hash: string): Promise<{ contract: string; hash: string; groupId: string }> {
    const { group } = await ready(userId, groupId);
    await chain.verifyLinks(client, group);
    await verifySources(client, group, config.oracle);
    await verifyCoins(client, group);
    const proposal = await chain.readProposal(client, group.addresses.mandate);
    if (proposal?.hash === hash) {
      requireOwnAgent(proposal);
      await verifyListedPools(group, proposal.params.pools);
      return { contract: group.addresses.mandate, hash, groupId };
    }
    // An activation whose answer was lost may have landed already; let the retry look it up by hash and check the mandate back.
    const prior = await pool.query(
      "SELECT 1 FROM executions WHERE group_id = $1 AND action_key LIKE $2 AND state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN','CONFIRMED') LIMIT 1",
      [groupId, `sponsor:${userId}:activate-${hash}-%`]);
    if (!prior.rowCount) throw new Refusal("MANDATE_NOT_OPEN");
    return { contract: group.addresses.mandate, hash, groupId };
  }

  /* ---- money in ---- */

  async function quoteOne(group: AssetGroup, asset: GroupAsset, amount: bigint) {
    requireAsset(group.mode, asset);
    return refusedByContract(() => chain.previewDeposit(client, group.addresses.vault, ASSET_INDEX[asset], amount));
  }
  async function quoteBoth(group: AssetGroup, maxUsdc: bigint, maxXlm: bigint) {
    if (maxUsdc > 0n) requireAsset(group.mode, "USDC");
    if (maxXlm > 0n) requireAsset(group.mode, "XLM");
    const [shares, usdc, xlm] = await refusedByContract(() => chain.previewRatio(client, group.addresses.vault, maxUsdc, maxXlm));
    return { shares, usdc, xlm };
  }

  /**
   * Both coins are taken in the group's own proportion, worked out again when the transaction runs. While money is lent
   * that proportion moves with the pool's interest, so the amounts a member approved no longer match and the network
   * refuses them. Refused here, before anything is prepared or approved. What the ledger does not say is not "nothing
   * lent".
   */
  async function refuseBothWhileLent(group: AssetGroup): Promise<void> {
    const lent = await chain.readPools(client, group.addresses.vault).catch(() => {
      throw new Refusal(ASSET_REFUSALS.bothUnread.code, { field: ASSET_REFUSALS.bothUnread.field });
    });
    if (lent.length) throw new Refusal(ASSET_REFUSALS.bothWhileLent.code, { field: ASSET_REFUSALS.bothWhileLent.field });
  }

  async function depositPreview(userId: string, groupId: string, q: AssetDepositPreviewQuery): Promise<AssetDepositPreview> {
    const { group } = await ready(userId, groupId);
    const one = q.asset !== undefined && q.amountAtoms !== undefined && q.maxUsdcAtoms === undefined && q.maxXlmAtoms === undefined;
    const both = q.maxUsdcAtoms !== undefined && q.maxXlmAtoms !== undefined && q.asset === undefined && q.amountAtoms === undefined;
    if (!one && !both) throw new Refusal("REQUEST_INVALID", { field: "query" });
    if (one) requireAsset(group.mode, q.asset!);
    await chain.verifyCode(client, group, ["vault"]);
    await verifySources(client, group, config.oracle);
    await verifyCoins(client, group);
    if (both) {
      await refuseBothWhileLent(group);
      const r = await quoteBoth(group, BigInt(q.maxUsdcAtoms!), BigInt(q.maxXlmAtoms!));
      return { sharesAtoms: r.shares.toString(), takes: pair(r.usdc, r.xlm), priced: false, band: null, valueAtoms: null, heldAtoms: null };
    }
    const amount = BigInt(q.amountAtoms!);
    const r = await quoteOne(group, q.asset!, amount);
    return {
      sharesAtoms: r.shares.toString(), takes: pair(q.asset === "XLM" ? 0n : amount, q.asset === "XLM" ? amount : 0n), priced: r.priced,
      band: r.priced ? { loNum: String(r.lo_num), loDen: String(r.lo_den), hiNum: String(r.hi_num), hiDen: String(r.hi_den) } : null,
      valueAtoms: r.priced ? String(r.value) : null, heldAtoms: r.priced ? String(r.held) : null,
    };
  }

  /** An earlier deposit of this member with no answer is looked up by its hash. Until it has one, no other is prepared. */
  async function settleEarlierDeposit(userId: string, groupId: string, except: string | null = null): Promise<void> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT e.id FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
        WHERE o.user_id = $1 AND o.group_id = $2 AND o.kind = 'DEPOSIT' AND e.state = ANY($3) AND o.id::text IS DISTINCT FROM $4`,
      [userId, groupId, UNRESOLVED, except]);
    for (const row of rows) {
      const found = await lookup.reconcileById(row.id).catch(() => null);
      if (!found || UNRESOLVED.includes(found.state)) throw new Refusal("IDEMPOTENCY_OUTCOME_UNKNOWN", { field: "deposit" });
    }
  }

  async function deposit(userId: string, groupId: string, operationId: string, input: AssetDepositRequest): Promise<Prepared> {
    const { group, account } = await acting(userId, groupId);
    // The asset is refused before anything is read or prepared.
    if (input.kind === "ONE") requireAsset(group.mode, input.asset);
    else {
      if (BigInt(input.maxUsdcAtoms) > 0n) requireAsset(group.mode, "USDC");
      if (BigInt(input.maxXlmAtoms) > 0n) requireAsset(group.mode, "XLM");
      if (BigInt(input.maxUsdcAtoms) === 0n && BigInt(input.maxXlmAtoms) === 0n) throw new Refusal("ZERO_AMOUNT");
    }
    if (!config.enabled) throw off();
    await settleEarlierDeposit(userId, groupId);
    await chain.verifyLinks(client, group);
    await verifySources(client, group, config.oracle);
    await verifyCoins(client, group);
    const active = await chain.readActive(client, group.addresses.mandate);
    const now = await chain.closeTime(client);
    if (!active || active.paused || now >= active.params.expiresAt) throw new Refusal("MANDATE_NOT_OPEN");
    if (!active.params.members.includes(account)) throw new Refusal("NOT_A_VOTER");
    requireOwnAgent(active);
    if (input.kind === "BOTH") await refuseBothWhileLent(group);
    // The pools the rules allow, and any that still holds some of the group's money.
    await verifyPools(client, [...active.params.pools, ...await chain.readPools(client, group.addresses.vault)]);
    const deadline = now + DEPOSIT_SECS;
    const common = { member: account, mandateHash: active.hash, deadline, opId: operationId, minShares: BigInt(input.minSharesAtoms) };
    const consent = { ...NOTHING, deadline: iso(deadline), operationId, rulesHash: active.hash, minSharesAtoms: input.minSharesAtoms };
    const enough = (shares: bigint) => {
      if (shares < common.minShares) throw new Refusal("REQUEST_INVALID", { field: "MinShares" });
    };
    if (input.kind === "BOTH") {
      const max = { maxUsdc: BigInt(input.maxUsdcAtoms), maxXlm: BigInt(input.maxXlmAtoms) };
      const q = await quoteBoth(group, max.maxUsdc, max.maxXlm);
      enough(q.shares);
      return {
        call: calls.depositBoth(group, { ...common, ...max, take: [q.usdc, q.xlm] }),
        summary: `Deposit ${q.usdc} USDC atoms and ${q.xlm} XLM atoms for at least ${input.minSharesAtoms} shares, without a price`,
        consent: { ...consent, sharesAtoms: q.shares.toString(), amounts: pair(q.usdc, q.xlm), maxAmounts: pair(max.maxUsdc, max.maxXlm) },
      };
    }
    const amount = BigInt(input.amountAtoms);
    const q = await quoteOne(group, input.asset, amount);
    if (q.priced) {
      const terms = active.params.price[0];
      if (!input.allowPriced || !group.pricedAllowed || !terms?.pricedDeposit) throw new Refusal("TERMS_MISMATCH", { field: "allowPriced" });
      const holders = await chain.readHolders(client, group.addresses.vault);
      const snapshot = { holders, approvedHolders: await chain.readApprovedHolders(client, group.addresses.mandate, active.hash, holders) };
      if (pricedDepositConsent(snapshot as unknown as AssetVaultSnapshot) !== "OK") throw new Refusal("REQUEST_INVALID", { field: "HolderUnapproved" });
      await refusedByContract(() => chain.readPrice(client, group.addresses.vault));
    }
    enough(q.shares);
    return {
      call: calls.depositOne(group, { ...common, asset: input.asset, amount, allowPriced: input.allowPriced }),
      summary: `Deposit ${amount} ${input.asset} atoms for at least ${input.minSharesAtoms} shares${q.priced ? ", at a price" : ""}`,
      consent: { ...consent, sharesAtoms: q.shares.toString(), amounts: pair(input.asset === "XLM" ? 0n : amount, input.asset === "XLM" ? amount : 0n), allowPriced: input.allowPriced },
    };
  }

  /* ---- reads ---- */

  async function balances(userId: string, groupId: string): Promise<AssetBalances> {
    const { group, account } = await open(userId, groupId);
    await chain.verifyCode(client, group, ["vault"]);
    const vault = group.addresses.vault;
    const mixed = group.mode === "MIXED";
    // What does not wait for another answer is asked side by side: one after another, a group of both coins took so
    // long that Sync's cards gave up on it.
    // The reads need not be answered at one ledger, so the answer says the oldest: a page that waits for a transaction
    // must not take a figure read before it for one read after it.
    const ledgers: number[] = [];
    const seen = (ledger: number) => { ledgers.push(ledger); };
    const [book, valuation, pools, mine, locked, sources, frozen] = await Promise.all([
      chain.readBook(client, vault, seen), chain.readValuation(client, vault), chain.readPools(client, vault, seen),
      account ? chain.readShares(client, vault, account, "shares", seen) : 0n,
      account ? chain.readShares(client, vault, account, "locked", seen) : 0n,
      // Needed only once there is XLM to price, so a failure here counts only then.
      mixed ? readSources(client, vault).then((read) => ({ read }), (error: unknown) => ({ error })) : null,
      // A warning only, so a failed read leaves the balances as they are.
      group.mode === "EURC_ONLY" ? chain.readFrozen(client, tokenOf(group, "EURC"), vault).catch(() => undefined) : undefined,
    ]);
    const held = valuation.held;
    const base = baseAssetOf(group.mode);
    const valued = async (): Promise<AssetBalances["value"]> => {
      if (sources === null || held[1] === 0n) {
        const total = String(held[ASSET_INDEX[base]]);
        return { status: "OK", asset: base, lowAtoms: total, highAtoms: total, prices: [] };
      }
      if ("error" in sources) throw sources.error;
      const trusted = sourcesMatch(group, sources.read, config.oracle);
      const [prices, priced] = await Promise.all([
        trusted ? chain.readPriceFeeds(client, vault) : [],
        trusted ? refusedByContract(() => chain.readPrice(client, vault)).then((price) => ({ price }), (error: unknown) => {
          if (!(error instanceof Refusal)) throw error;
          return { reason: error.detail.reason ?? error.code };
        }) : { reason: "price_sources" },
      ]);
      if (!("price" in priced)) return { status: "UNAVAILABLE", reason: priced.reason, prices };
      const b = priced.price;
      return {
        status: "OK", asset: base, lowAtoms: String(held[0] + (held[1] * b.lo_num) / b.lo_den),
        highAtoms: String(held[0] + (held[1] * b.hi_num + b.hi_den - 1n) / b.hi_den), prices,
      };
    };
    const [claim, value] = await Promise.all([mine > 0n ? chain.previewRedeem(client, vault, mine, seen) : [0n, 0n] as const, valued()]);
    const assets = assetsOf(group.mode).map((asset) => {
      const i = ASSET_INDEX[asset];
      const cash = book.free[i] < held[i] ? book.free[i] : held[i];
      return { asset, heldAtoms: String(held[i]), cashAtoms: String(cash), reservedExitAtoms: String(book.earmarked[i]), inPoolsAtoms: String(held[i] - cash) };
    });
    return {
      groupId, ledger: Math.min(valuation.ledger, ...ledgers), mode: group.mode, baseAsset: base, totalShares: String(book.totalShares),
      lockedShares: String(book.locked), assets, positions: pools.map((p) => ({ pool: p.pool, asset: assetOfIndex(group.mode, p.asset) })),
      me: { sharesAtoms: String(mine), lockedSharesAtoms: String(locked), claim: pair(claim[0], claim[1]) }, value,
      ...(frozen === undefined ? {} : { frozen }),
    };
  }

  async function holders(userId: string, groupId: string): Promise<AssetHolders> {
    const { group } = await open(userId, groupId);
    await chain.verifyCode(client, group, ["vault"]);
    const list = await chain.readHolders(client, group.addresses.vault);
    const users = await usersByAccount(pool, groupId, list);
    return {
      holders: await Promise.all(list.map(async (address) => {
        // Without active terms, or with none that can be read, nobody counts as approved.
        const c = await chain.readConsent(client, group.addresses.mandate, address).catch(() => null);
        const former = c !== null && !c.member && !c.pending && !c.approved;
        return {
          address, userId: users.get(address) ?? null, sharesAtoms: String(await chain.readShares(client, group.addresses.vault, address)),
          member: c?.member ?? false, approved: c?.approved ?? false,
          // Queued withdrawals of the holder hold the payout back beyond this.
          payableAt: former ? iso(c.active_since + FORMER_PAYOUT_WAIT) : null,
        };
      })),
    };
  }

  async function reviewedPools(userId: string, groupId: string): Promise<AssetReviewedPools> {
    const { group } = await open(userId, groupId);
    const coins = assetsOf(group.mode).map((asset) => ({ asset, token: tokenOf(group, asset) }));
    return { coins: await readReviewedPools(client, coins, undefined, reviewed) };
  }

  /** For the way out: no read here may fail because a pool does. */
  async function poolFacts(userId: string, groupId: string, shares: bigint | null): Promise<AssetPoolFacts> {
    const { group, account } = await open(userId, groupId);
    await chain.verifyCode(client, group, ["vault"]);
    const found = await readPoolFacts(client, group, { shares, member: account }, Math.floor(Date.now() / 1000));
    const atoms = (n: bigint | null) => (n === null ? null : String(n));
    return {
      groupId, ledger: found.ledger, time: found.time === null ? null : iso(BigInt(found.time)), totalShares: String(found.totalShares),
      me: { sharesAtoms: String(found.me.shares), lockedSharesAtoms: String(found.me.locked) },
      coins: assetsOf(group.mode).map((asset) => ({ asset, cashAtoms: String(found.cash[ASSET_INDEX[asset]]), reservedExitAtoms: String(found.reserved[ASSET_INDEX[asset]]) })),
      pools: found.pools.map((p) => ({
        pool: p.pool, asset: assetOfIndex(group.mode, p.asset), state: p.state,
        positionAtoms: atoms(p.positionAtoms), freeAtoms: atoms(p.freeAtoms), partAtoms: atoms(p.partAtoms),
      })),
    };
  }

  /* ---- money out: the vault alone, no price, terms, flag or balance ---- */

  async function leaving(userId: string, groupId: string) {
    const found = await open(userId, groupId);
    if (!found.account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    await chain.verifyCode(client, found.group, ["vault"]);
    return { ...found, account: found.account };
  }

  async function exitPreview(userId: string, groupId: string, shares: bigint) {
    const { group } = await leaving(userId, groupId);
    const [usdc, xlm] = await refusedByContract(() => chain.previewRedeem(client, group.addresses.vault, shares));
    return { sharesAtoms: String(shares), claim: pair(usdc, xlm) };
  }

  async function exit(userId: string, groupId: string, operationId: string, input: AssetExitRequest): Promise<Prepared> {
    const { group, account } = await leaving(userId, groupId);
    const d = { member: account, shares: BigInt(input.sharesAtoms), minUsdc: BigInt(input.minUsdcAtoms), minXlm: BigInt(input.minXlmAtoms), opId: operationId };
    // A dollar and a euro share the first slot: giving one up by the other's name would sign for the wrong coin.
    for (const leg of input.forfeit) if (leg.asset !== "XLM") requireAsset(group.mode, leg.asset);
    const first = baseAssetOf(group.mode) === "EURC" ? "EURC" : "USDC";
    return {
      call: calls.redeemInKind(group, { ...d, forfeit: input.forfeit }),
      summary: `Leave with ${d.shares} shares for at least ${d.minUsdc} ${first} atoms and ${d.minXlm} XLM atoms`
        + (input.forfeit.length ? `, giving up ${input.forfeit.map((l) => (l.leg === "POOL" ? `the ${l.asset} position in ${l.pool}` : `${l.leg === "FREE" ? "all cash" : "the reserved cash"} of ${l.asset}`)).join(" and ")}` : ""),
      consent: { ...NOTHING, operationId, sharesAtoms: input.sharesAtoms, minAmounts: pair(d.minUsdc, d.minXlm) },
    };
  }

  async function withdraw(userId: string, groupId: string, operationId: string, input: AssetWithdrawalRequest): Promise<Prepared> {
    const { group, account } = await leaving(userId, groupId);
    const deadline = (await chain.closeTime(client)) + BigInt(input.deadlineSeconds) - 30n;
    const d = { member: account, shares: BigInt(input.sharesAtoms), minUsdc: BigInt(input.minUsdcAtoms), minXlm: BigInt(input.minXlmAtoms), deadline, opId: operationId };
    return {
      call: calls.requestRedeem(group, d),
      summary: `Queue a withdrawal of ${d.shares} shares for at least ${d.minUsdc} ${baseAssetOf(group.mode) === "EURC" ? "EURC" : "USDC"} atoms and ${d.minXlm} XLM atoms`,
      consent: { ...NOTHING, operationId, deadline: iso(deadline), sharesAtoms: input.sharesAtoms, minAmounts: pair(d.minUsdc, d.minXlm) },
      async after(prepared) {
        await pool.query(
          `INSERT INTO asset_withdrawals (group_id, vault, member, request_id, user_id, shares, min_usdc, min_xlm, deadline, operation_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (vault, member, request_id) DO UPDATE SET
             shares = excluded.shares, min_usdc = excluded.min_usdc, min_xlm = excluded.min_xlm, deadline = excluded.deadline,
             operation_id = excluded.operation_id, updated_at = now() WHERE asset_withdrawals.state IN ('PREPARED','DROPPED')`,
          [groupId, group.addresses.vault, account, operationId, userId, input.sharesAtoms, input.minUsdcAtoms, input.minXlmAtoms, deadline.toString(), prepared]);
      },
    };
  }

  /** The caller's own request, by the group, vault and account: another member's ID finds nothing. */
  async function ownRequest(group: AssetGroup, account: string, requestId: string) {
    if (!/^[0-9a-f]{64}$/.test(requestId)) throw new Refusal("RESOURCE_NOT_FOUND");
    const { rows } = await pool.query(
      "SELECT 1 FROM asset_withdrawals WHERE group_id = $1 AND vault = $2 AND member = $3 AND request_id = $4",
      [group.groupId, group.addresses.vault, account, requestId]);
    // A request made without this server is still the member's, if the vault has it.
    if (!rows.length && !(await chain.readRequest(client, group.addresses.vault, account, requestId)).request) throw new Refusal("RESOURCE_NOT_FOUND");
  }

  async function unwind(userId: string, groupId: string, requestId: string, target: { pool: string; asset: GroupAsset }): Promise<Prepared> {
    const { group, account } = await leaving(userId, groupId);
    requireAsset(group.mode, target.asset);
    await ownRequest(group, account, requestId);
    return {
      call: calls.unwindForExit(group, account, requestId, target.pool, target.asset),
      summary: `Take what withdrawal ${requestId} lacks in ${target.asset} out of pool ${target.pool} and hold it for that withdrawal`,
      consent: { ...NOTHING, operationId: requestId },
    };
  }

  async function cancel(userId: string, groupId: string, requestId: string): Promise<Prepared> {
    const { group, account } = await leaving(userId, groupId);
    await ownRequest(group, account, requestId);
    return {
      call: calls.cancelRedeem(group, account, account, requestId),
      summary: `Cancel queued withdrawal ${requestId}`,
      consent: { ...NOTHING, operationId: requestId },
      async after(prepared) {
        await pool.query("UPDATE asset_withdrawals SET cancel_operation_id = $4 WHERE vault = $1 AND member = $2 AND request_id = $3",
          [group.addresses.vault, account, requestId, prepared]);
      },
    };
  }

  async function payOut(userId: string, groupId: string, holder: string): Promise<Prepared> {
    const { group, account } = await acting(userId, groupId);
    await chain.verifyLinks(client, group);
    if (holder === account) throw new Refusal("REQUEST_INVALID", { field: "NotFormerHolder" });
    return {
      call: calls.payOutFormer(group, account, holder),
      summary: `Pay former holder ${holder} all their shares, in both assets, to their own address`,
      consent: NOTHING,
    };
  }

  /** Pause and revoke read the mandate's code and nothing else. */
  async function safety(userId: string, groupId: string, kind: "PAUSE" | "AGENT_REVOKE"): Promise<Prepared> {
    const { group, account: found } = await open(userId, groupId);
    if (!found) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    const account = found;
    await chain.verifyCode(client, group, ["mandate"]);
    return {
      call: kind === "PAUSE" ? calls.pause(group, account) : calls.revokeAgent(group, account),
      summary: kind === "PAUSE" ? "Pause the group: no new deposits, agent actions or expenses" : "Revoke the agent",
      consent: NOTHING,
    };
  }

  /**
   * The contract's `pause` names no proposal: it pauses rules in force, and removes whatever proposal is open. To throw
   * one proposal away it is therefore held to that one, when prepared and again just before it is sent. Between that
   * reading and the ledger taking the call a change can still slip in (docs/GAPS.md).
   */
  async function mayDiscard(userId: string, groupId: string, hash: string): Promise<void> {
    const { group } = await open(userId, groupId);
    const [active, proposal] = await Promise.all([chain.readActive(client, group.addresses.mandate), chain.readProposal(client, group.addresses.mandate)]);
    if (active) throw new Refusal("GROUP_OPENED");
    if (proposal?.hash !== hash) throw new Refusal("PROPOSAL_GONE");
  }

  async function discard(userId: string, groupId: string, hash: string): Promise<Prepared> {
    await mayDiscard(userId, groupId, hash);
    return { ...await safety(userId, groupId, "PAUSE"), summary: "Throw away the proposed rules", discards: hash };
  }

  async function withdrawals(userId: string, groupId: string): Promise<AssetWithdrawalList> {
    const { group, account } = await open(userId, groupId);
    const { rows } = await pool.query<{
      request_id: string; member: string; state: AssetWithdrawalList["withdrawals"][number]["state"]; reason: string | null; shares: string;
      min_usdc: string; min_xlm: string; deadline: string; estimate_usdc: string | null; estimate_xlm: string | null;
      set_aside_usdc: string | null; set_aside_xlm: string | null; paid_usdc: string | null; paid_xlm: string | null;
      closing_tx: string | null; updated_at: Date; unresolved: boolean;
    }>(
      `SELECT w.*, EXISTS (SELECT 1 FROM executions e WHERE e.action_key LIKE 'asset-withdrawal:' || w.vault || ':' || w.member || ':' || w.request_id || ':%'
           AND e.state = ANY($3)) AS unresolved
         FROM asset_withdrawals w WHERE w.group_id = $1 AND w.vault = $2 ORDER BY w.updated_at DESC, w.request_id LIMIT 500`,
      [groupId, group.addresses.vault, UNRESOLVED]);
    // The worker records a request as queued when it next looks. A member who has just signed one should not have to wait
    // for that: the vault is asked about those few, and nothing is written here.
    const onChain = new Map<string, chain.ChainRequest>();
    await Promise.all(rows.filter((r) => r.state === "PREPARED" && !r.unresolved).slice(0, 8).map(async (r) => {
      const found = await chain.readRequest(client, group.addresses.vault, r.member, r.request_id).catch(() => null);
      if (found?.request) onChain.set(`${r.member}:${r.request_id}`, found.request);
    }));
    return {
      withdrawals: rows.map((stored) => {
        const queued = onChain.get(`${stored.member}:${stored.request_id}`);
        const r = queued ? { ...stored, state: "OPEN" as const, set_aside_usdc: String(queued.earmark[0]), set_aside_xlm: String(queued.earmark[1]) } : stored;
        const amounts = assetsOf(group.mode).map((asset) => {
          const key = asset === "XLM" ? "xlm" : "usdc";
          if (r.state === "PAID") return { asset, status: "PAID" as const, atoms: r[`paid_${key}`] };
          if (r.state === "CANCELLED" || r.state === "DROPPED") return { asset, status: "NONE" as const, atoms: "0" };
          // Gone from the vault without an answer this server saw, or a payment in flight.
          if (r.state === "CLOSED" || r.unresolved) return { asset, status: "UNKNOWN" as const, atoms: null };
          return { asset, status: "WAITING" as const, atoms: r[`estimate_${key}`] };
        });
        return {
          requestId: r.request_id, member: r.member, mine: r.member === account, state: r.state,
          reason: (r.unresolved ? "TRANSACTION_UNRESOLVED" : r.reason) as AssetWithdrawalList["withdrawals"][number]["reason"],
          sharesAtoms: r.shares, minUsdcAtoms: r.min_usdc, minXlmAtoms: r.min_xlm, deadline: iso(BigInt(r.deadline)), amounts,
          setAside: r.set_aside_usdc === null ? null : { usdcAtoms: r.set_aside_usdc, xlmAtoms: r.set_aside_xlm! },
          txHash: r.closing_tx, updatedAt: r.updated_at.toISOString(),
        };
      }),
    };
  }

  return {
    view, create, terms, mayPropose, propose, approve, activation, depositPreview, deposit, balances, holders, reviewedPools, poolFacts, exitPreview, exit, withdraw, withdrawals,
    unwind, cancel, payOut, safety, discard, mayDiscard, settleEarlierDeposit, stillHolds, held,
    walletMoves: (userId: string, page: { before?: string | undefined; limit?: number | undefined }) => walletGroupMoves(pool, userId, page),
  };
}
export type AssetGroups = ReturnType<typeof createAssetGroups>;
