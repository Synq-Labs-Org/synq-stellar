/** The group's contracts: sponsored creation, recorded ids, and the compile context read from the chain. */
import { createHash } from "node:crypto";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContractIdentity, type ChainClient, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addressVal, assertWiring, bytes32Val, createExecutionStore, readLastVersion, recordedContracts, syncMandates, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import type { PoolIdentity } from "@sync-stellar/mandate";
import { ASSET_REFUSALS, type GroupDeployment } from "@sync-stellar/schemas";
import { contractActionPrefix, type ContractDeployer } from "../contract-deployer.ts";
import { sponsorRefusal } from "../errors.ts";
import type { DeploymentPort, GroupPort } from "../ports.ts";
import { transactionOf } from "./executions.ts";

export interface VaultParameters { readonly maxQuoteAgeLedgers: number; readonly minFirstDeposit: bigint }
export const DEFAULT_VAULT: VaultParameters = { maxQuoteAgeLedgers: 60, minFirstDeposit: 10_000_000n };

export interface GroupAdapterDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly pins: WasmPins;
  readonly asset: string;
  /** Without it the contracts cannot be created; existing ones are still shown. */
  readonly deployer?: ContractDeployer;
  readonly vault?: VaultParameters;
}

const ROLES = ["mandate", "authority", "vault"] as const;
type Role = (typeof ROLES)[number];
const saltFor = (chainGroupId: string, role: Role): Buffer => createHash("sha256").update(`sync-stellar/group/${chainGroupId}/${role}`).digest();

interface Plan { founders: string[]; asset: string; mandate: string; authority: string; vault: string }

export function groupPort(deps: GroupAdapterDeps): GroupPort {
  const { pool, client, pins, deployer } = deps;
  const store = createExecutionStore(pool);
  const parameters = deps.vault ?? DEFAULT_VAULT;

  async function groupRow(userId: string, groupId: string) {
    const { rows } = await pool.query<{ chain_group_id: string; intended_holds: string | null; role: string }>(
      "SELECT g.chain_group_id, g.intended_holds, m.role FROM groups g JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE g.id = $1", [groupId, userId]);
    if (!rows[0]) throw new Refusal("GROUP_NOT_FOUND");
    return rows[0];
  }

  const planned = async (groupId: string): Promise<Plan | null> =>
    (await pool.query<Plan>("SELECT founders, asset, mandate, authority, vault FROM group_contracts WHERE group_id = $1", [groupId])).rows[0] ?? null;

  async function latestAttempt(address: string): Promise<ExecutionRecord | null> {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM executions WHERE action_key LIKE $1 ORDER BY split_part(action_key, ':', 3)::int DESC LIMIT 1", [`${contractActionPrefix(address)}%`]);
    return rows[0] ? store.get(rows[0].id) : null;
  }

  /** A new attempt only after every earlier one ended without creating anything. */
  async function attemptNumber(address: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${contractActionPrefix(address)}%`]);
    return rows[0]!.n + 1;
  }

  /** Records the ids on the group once the chain shows all three with the pinned code. */
  async function record(groupId: string, plan: Plan): Promise<boolean> {
    for (const role of ROLES) {
      try {
        if ((await readContractIdentity(client, plan[role])).wasmHash !== pins[role]) return false;
      } catch (error) {
        if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return false;
        throw error;
      }
    }
    await assertWiring(client, pins, plan);
    await pool.query("UPDATE groups SET mandate = $2, authority = $3, vault = $4 WHERE id = $1 AND vault IS NULL", [groupId, plan.mandate, plan.authority, plan.vault]);
    return true;
  }

  async function view(userId: string, groupId: string): Promise<GroupDeployment> {
    await groupRow(userId, groupId);
    const plan = await planned(groupId);
    if (!plan) return { status: "NOT_STARTED", mandate: null, authority: null, vault: null, asset: null, founders: [], contracts: [] };
    const contracts: GroupDeployment["contracts"] = [];
    for (const role of ROLES) {
      let found = await latestAttempt(plan[role]);
      if (deployer && (found?.state === "SUBMITTED" || found?.state === "UNKNOWN")) found = await deployer.reconcile(found.id).catch(() => found!);
      contracts.push({ role, address: plan[role], transaction: found ? transactionOf(found) : null });
    }
    const ready = (await recordedContracts(pool, groupId)) !== null || (await record(groupId, plan).catch(() => false));
    return {
      status: ready ? "READY" : "PENDING",
      mandate: ready ? plan.mandate : null, authority: ready ? plan.authority : null, vault: ready ? plan.vault : null,
      asset: plan.asset, founders: plan.founders, contracts,
    };
  }

  return {
    view,
    async deploy(userId, groupId, sessionId) {
      const { chain_group_id: chainGroupId, intended_holds: holds, role: memberRole } = await groupRow(userId, groupId);
      if (await recordedContracts(pool, groupId)) return view(userId, groupId);
      if (!deployer) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "group.deployment" });
      let plan = await planned(groupId);
      if (!plan) {
        // Starting one would rule out setting this group up as what it was made to hold, so nobody may. A stored choice
        // is only ever set as a group is made, so this cannot turn true between here and the insert below.
        if (holds) throw new Refusal(ASSET_REFUSALS.heldForCoins.code, { field: ASSET_REFUSALS.heldForCoins.field });
        // Who the founders are is fixed here for good, so it is the maker's to do. Anyone may finish it.
        if (memberRole !== "CREATOR") throw new Refusal("SCHEDULE_REFUSED", { field: "maker_only" });
        const { rows } = await pool.query<{ smart_account: string | null }>(
          "SELECT u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 AND m.status = 'ACTIVE'", [groupId]);
        // This kind of vault would list their usual account.
        if ((await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND member_address IS NOT NULL", [groupId])).rowCount) {
          throw new Refusal("SCHEDULE_REFUSED", { field: "private_member" });
        }
        if (rows.some((r) => r.smart_account === null)) throw new Refusal("MEMBER_ACCOUNT_MISSING");
        if (rows.length < 1 || rows.length > 16) throw new Refusal("MEMBER_COUNT_INVALID");
        // Byte order of the address values, which is what the contract requires.
        const founders = rows.map((r) => r.smart_account!).sort((a, b) => Buffer.compare(addressVal(a).toXdr(), addressVal(b).toXdr()));
        const addresses = Object.fromEntries(ROLES.map((role) => [role, deployer.addressOf(saltFor(chainGroupId, role))])) as Record<Role, string>;
        await pool.query(
          "INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (group_id) DO NOTHING",
          [groupId, founders, deps.asset, addresses.mandate, addresses.authority, addresses.vault]);
        plan = (await planned(groupId))!;
      }
      const args: Record<Role, xdr.ScVal[]> = {
        mandate: [bytes32Val(chainGroupId), addressVal(plan.vault), addressVal(plan.authority), addressVal(plan.asset), xdr.ScVal.scvVec(plan.founders.map(addressVal))],
        authority: [addressVal(plan.mandate), addressVal(plan.vault)],
        vault: [addressVal(plan.mandate), addressVal(plan.authority), addressVal(plan.asset),
          nativeToScVal(parameters.maxQuoteAgeLedgers, { type: "u32" }), nativeToScVal(parameters.minFirstDeposit, { type: "i128" })],
      };
      for (const role of ROLES) {
        const result = await deployer.deploy(
          { sessionId, accountId: userId, groupId, wasmHash: pins[role], salt: saltFor(chainGroupId, role), constructorArgs: args[role] },
          await attemptNumber(plan[role])).catch((error: unknown) => { throw sponsorRefusal(error); });
        // Later contracts wait: an unresolved transaction holds the sponsor's sequence number.
        if (!result.exists) break;
      }
      return view(userId, groupId);
    },
  };
}

/** Pools the group may name, as observed on chain. */
export type PoolReader = () => Promise<readonly PoolIdentity[]>;

export function deploymentPort(deps: { pool: Pool; client: ChainClient; pins: WasmPins; agent: string; pools: PoolReader }): DeploymentPort {
  return {
    async compileContext(groupId) {
      const contracts = await verifiedContracts(deps.pool, deps.client, deps.pins, groupId);
      await syncMandates(deps.pool, deps.client, groupId);
      const now = BigInt((await (await deps.client.rpc()).getLatestLedger()).closeTime);
      return {
        vault: contracts.vault, authority: contracts.authority, asset: contracts.asset, agent: deps.agent, networkId: deps.client.network.networkId, now,
        pools: await deps.pools(),
        // The contract accepts only the number after the last one proposed on chain.
        nextVersion: (await readLastVersion(deps.client, contracts.mandate)) + 1,
        founders: contracts.founders.length,
      };
    },
  };
}
