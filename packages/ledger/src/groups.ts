/**
 * What a group's own contracts say, and the database rows that follow them. Every mandate state here comes from a read
 * of confirmed ledger state; nothing a client or the API sent can move one.
 */
import { Address, Contract, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "./db.ts";

export const GROUP_ROLES = ["mandate", "authority", "vault", "deposit-receiver"] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];
export type WasmPins = Readonly<Record<GroupRole, string>>;

/** sha256 of contracts/target/wasm32v1-none/release/sync_*.wasm. The only group code the sponsor creates. */
export const GROUP_WASM_PINS: WasmPins = {
  mandate: "fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537",
  authority: "1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245",
  vault: "2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d",
  "deposit-receiver": "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf",
};

/** `mandate=<hash>,authority=<hash>,vault=<hash>,deposit-receiver=<hash>`; all four or the built-in pins. */
export function parseWasmPins(text: string | undefined): WasmPins {
  if (!text) return GROUP_WASM_PINS;
  const found = new Map(text.split(",").map((part) => part.trim().split("=") as [string, string]));
  if (found.size !== GROUP_ROLES.length || GROUP_ROLES.some((role) => !/^[0-9a-f]{64}$/.test(found.get(role) ?? ""))) {
    throw new Refusal("ENV_INVALID", { invalid: "GROUP_WASM_HASHES" });
  }
  return Object.fromEntries(GROUP_ROLES.map((role) => [role, found.get(role)!])) as WasmPins;
}

/** Roles for which a manifest names other code than the pins. Any at all disables the group capabilities. */
export function manifestConflicts(manifest: { plugins: readonly { pluginId: string; contracts: readonly { role: string; wasmHash: string | null }[] }[] }, pins: WasmPins): string[] {
  const listed = manifest.plugins.filter((p) => p.pluginId === "sync-vault").flatMap((p) => p.contracts);
  return listed.filter((c) => c.role in pins && c.wasmHash !== pins[c.role as GroupRole]).map((c) => c.role).sort();
}

export interface GroupContracts {
  readonly groupId: string;
  readonly chainGroupId: string;
  readonly mandate: string;
  readonly authority: string;
  readonly vault: string;
  readonly asset: string;
  readonly founders: readonly string[];
}

/** Null until all three contracts were read back and recorded on the group. */
export async function recordedContracts(db: Queryable, groupId: string): Promise<GroupContracts | null> {
  const { rows } = await db.query<{ chain_group_id: string; mandate: string; authority: string; vault: string; asset: string; founders: string[] }>(
    `SELECT g.chain_group_id, c.mandate, c.authority, c.vault, c.asset, c.founders FROM groups g JOIN group_contracts c ON c.group_id = g.id
      WHERE g.id = $1 AND g.vault IS NOT NULL`, [groupId]);
  const r = rows[0];
  return r ? { groupId, chainGroupId: r.chain_group_id, mandate: r.mandate, authority: r.authority, vault: r.vault, asset: r.asset, founders: r.founders } : null;
}

/** The vault must itself name the recorded mandate, authority and asset. */
export async function assertVaultConfig(client: ChainClient, c: { vault: string; mandate: string; authority: string; asset: string }): Promise<void> {
  const config = (await readContract(client, c.vault, "config")).value as { mandate: string; authority: string; asset: string } | null | undefined;
  if (config?.mandate !== c.mandate || config.authority !== c.authority || config.asset !== c.asset) {
    throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "group.vault.config" });
  }
}

type Wired = { vault: string; mandate: string; authority: string; asset: string };

/**
 * The agent's identity and limits hold only while the three contracts name each other: vault to authority and mandate,
 * authority to vault and mandate, mandate to vault, authority and asset, and to this network in the terms it holds. All
 * of it is read from chain, at the recorded addresses and under the pinned code. Anything unreadable refuses. For money
 * and authority going in only: no way out may depend on it.
 */
export async function assertWiring(client: ChainClient, pins: WasmPins, c: Wired): Promise<void> {
  const roles = ["vault", "authority", "mandate"] as const;
  const keys = roles.map((role) => new Contract(c[role]).getFootprint());
  const response = await (await client.rpc()).getLedgerEntries(...keys).catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
  const found = new Map((response.entries ?? []).map((e) => [e.key.toXdr("base64"), e.val]));
  const refuse = (role: string): never => { throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: `group.${role}.wiring` }); };

  const expected: Record<(typeof roles)[number], Record<string, string>> = {
    vault: { "Config.mandate": c.mandate, "Config.authority": c.authority, "Config.asset": c.asset },
    authority: { Mandate: c.mandate, Vault: c.vault },
    mandate: { "Config.vault": c.vault, "Config.authority": c.authority, "Config.asset": c.asset },
  };
  for (const [i, role] of roles.entries()) {
    const entry = found.get(keys[i]!.toXdr("base64"));
    const value = entry?.type === "contractData" ? entry.contractData.val : undefined;
    if (value?.type !== "scvContractInstance") return refuse(role);
    const { executable, storage } = value.instance;
    if (executable.type !== "contractExecutableWasm" || Buffer.from(executable.wasmHash.toXdr()).toString("hex") !== pins[role]) return refuse(role);
    const held = new Map((storage ?? []).map((e) => [String((scValToNative(e.key) as unknown[])[0]), scValToNative(e.val) as unknown]));
    for (const [path, address] of Object.entries(expected[role])) {
      const [name, field] = path.split(".") as [string, string?];
      const stored = field ? (held.get(name) as Record<string, unknown> | undefined)?.[field] : held.get(name);
      if (stored !== address) refuse(role);
    }
  }
  for (const fn of ["proposal", "active"] as const) {
    const terms = (await readContract(client, c.mandate, fn)).value as { params: ChainMandateParams } | null | undefined;
    const p = terms?.params;
    if (p && (hexOf(p.network_id) !== client.network.networkId || p.vault !== c.vault || p.authority !== c.authority || p.asset !== c.asset)) refuse("mandate");
  }
}

/** The number of the last version proposed. It outlives a deleted or replaced proposal. */
export async function readLastVersion(client: ChainClient, mandate: string): Promise<number> {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(mandate).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("LastVersion")]),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const entry = (await ledgerEntries(client, key)).entries[0]?.val;
  return entry?.type === "contractData" ? Number(scValToNative(entry.contractData.val)) : 0;
}

/** The recorded contracts, only while the chain shows the pinned code at each address. */
export async function verifiedContracts(db: Queryable, client: ChainClient, pins: WasmPins, groupId: string): Promise<GroupContracts> {
  const found = await recordedContracts(db, groupId);
  if (!found) throw new Refusal("NOT_DEPLOYED");
  for (const role of ["mandate", "authority", "vault"] as const) {
    if ((await readContractIdentity(client, found[role])).wasmHash !== pins[role]) {
      throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: `group.${role}.wasm` });
    }
  }
  await assertVaultConfig(client, found);
  return found;
}

const hexOf = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");
export const bytes32Val = (hex: string): xdr.ScVal => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
export const addressVal = (a: string): xdr.ScVal => Address.fromString(a).toScVal();

export interface ChainMandateParams {
  version: number; members: string[]; pools: { pool: string; wasm_hash: Uint8Array; max_exposure_bps: number }[];
  group_id: Uint8Array; network_id: Uint8Array; vault: string; authority: string; asset: string; agent: string;
  debt: { asset: string; max_debt: bigint; min_health_bps: number } | null; min_liquid_bps: number; max_action: bigint; max_period_spend: bigint;
  period_secs: bigint; agent_budget: bigint; agent_expires_at: bigint; oracle_max_age: bigint; oracle_max_dev_bps: number;
  approval_deadline: bigint; expires_at: bigint; terms_hash: Uint8Array;
}
export interface ChainActive { params: ChainMandateParams; hash: Uint8Array; epoch: number; paused: boolean; agent_revoked: boolean }

/**
 * Ledger entries, refusing an answer without the expected shape: the SDK turns `{}` into "no entries", which would
 * read as an unused nonce or an unspent limit.
 */
export async function ledgerEntries(client: ChainClient, key: xdr.LedgerKey) {
  const response = await (await client.rpc()).getLedgerEntries(key);
  if (!Number.isInteger(response?.latestLedger) || !Array.isArray(response.entries)) throw new Refusal("READ_FAILED", { fn: "getLedgerEntries" });
  return response;
}

export async function readActive(client: ChainClient, mandate: string): Promise<ChainActive | null> {
  return ((await readContract(client, mandate, "active")).value as ChainActive | null | undefined) ?? null;
}

type State = "AWAITING_APPROVAL" | "APPROVED" | "ACTIVE" | "PAUSED" | "SUPERSEDED" | "EXPIRED" | "REJECTED";
/** A lagging read can never move a mandate backwards. */
const RANK: Record<string, number> = { DRAFT: 0, PROPOSED: 0, AWAITING_APPROVAL: 1, APPROVED: 2, ACTIVE: 3, PAUSED: 4, EXPIRED: 5, SUPERSEDED: 6, REJECTED: 6 };

/** Brings a group's mandate rows up to what the mandate contract says now, with one group event per change. */
export async function syncMandates(pool: Pool, client: ChainClient, groupId: string): Promise<void> {
  const contracts = await recordedContracts(pool, groupId);
  if (!contracts) return;
  const { rows } = await pool.query<{ version: number; hash: string; state: string; params: { members: string[]; approvalDeadline: string; expiresAt: string } }>(
    "SELECT version, hash, state, params FROM mandates WHERE group_id = $1 AND state <> 'SUPERSEDED' ORDER BY version", [groupId]);
  if (!rows.length) return;
  // In this order, an activation between the two reads is never mistaken for a deleted proposal.
  const proposal = ((await readContract(client, contracts.mandate, "proposal")).value as { params: ChainMandateParams; hash: Uint8Array } | null | undefined) ?? null;
  const active = await readActive(client, contracts.mandate);
  const now = BigInt((await (await client.rpc()).getLatestLedger()).closeTime);

  const next: { version: number; hash: string; state: State | null; approved: string[]; revoked: boolean }[] = [];
  for (const row of rows) {
    let state: State | null = null;
    const approved: string[] = [];
    let revoked = false;
    if (active && hexOf(active.hash) === row.hash) {
      state = now >= active.params.expires_at ? "EXPIRED" : active.paused ? "PAUSED" : "ACTIVE";
      revoked = active.agent_revoked;
    } else if (proposal && hexOf(proposal.hash) === row.hash) {
      for (const member of row.params.members) {
        if ((await readContract(client, contracts.mandate, "approved", [bytes32Val(row.hash), addressVal(member)])).value === true) approved.push(member);
      }
      state = now >= BigInt(row.params.approvalDeadline) ? "EXPIRED" : approved.length === row.params.members.length ? "APPROVED" : "AWAITING_APPROVAL";
    } else if (active && row.version < active.params.version) {
      state = row.state === "DRAFT" ? null : "SUPERSEDED";
    } else if (proposal && row.version <= proposal.params.version && row.state !== "DRAFT") {
      state = "SUPERSEDED";
    } else if (!proposal && (row.state === "AWAITING_APPROVAL" || row.state === "APPROVED")) {
      // Pause and revoke_agent delete the open proposal.
      state = "REJECTED";
    }
    next.push({ version: row.version, hash: row.hash, state, approved, revoked });
  }

  await withTransaction(pool, async (db) => {
    await db.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [groupId]);
    const event = (kind: string, payload: Record<string, unknown>, key: string) =>
      db.query("SELECT append_system_event($1, $2, $3::jsonb, $4)", [groupId, kind, JSON.stringify(payload), key]);
    for (const n of next) {
      const payload = { version: n.version, mandateHash: n.hash };
      const current = (await db.query<{ state: string }>("SELECT state FROM mandates WHERE group_id = $1 AND version = $2 AND hash = $3 FOR UPDATE", [groupId, n.version, n.hash])).rows[0];
      if (!current) continue;
      // REJECTED was concluded from a proposal not being there, which a lagging node can say too. Reading the
      // proposal or the active mandate with this hash disproves it.
      const revived = current.state === "REJECTED" && n.state !== null && n.state !== "REJECTED" && n.state !== "SUPERSEDED";
      if (n.state && (revived || RANK[n.state]! > RANK[current.state]!)) {
        await db.query("UPDATE mandates SET state = $3 WHERE group_id = $1 AND version = $2", [groupId, n.version, n.state]);
        if (n.state === "AWAITING_APPROVAL" || n.state === "APPROVED") await event("MANDATE_PROPOSED", payload, `mandate:${n.hash}:proposed`);
        if (n.state === "ACTIVE" || n.state === "PAUSED") await event("MANDATE_ACTIVE", payload, `mandate:${n.hash}:active`);
        if (n.state === "PAUSED") await event("MANDATE_PAUSED", payload, `mandate:${n.hash}:paused`);
      }
      for (const member of n.approved) await event("MANDATE_APPROVED", { ...payload, member }, `mandate:${n.hash}:approved:${member}`);
      if (n.revoked) await event("AGENT_REVOKED", payload, `mandate:${n.hash}:revoked`);
    }
  });
}
