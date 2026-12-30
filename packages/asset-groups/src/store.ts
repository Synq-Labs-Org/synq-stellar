import { Refusal } from "@sync-stellar/domain";
import type { Pool, Queryable } from "@sync-stellar/ledger";
import { ROLES, type AssetGroup, type Role } from "./types.ts";

export interface GroupRow {
  group_id: string; chain_group_id: string; mode: AssetGroup["mode"]; interface_version: number; registry_version: number;
  usdc: string; xlm: string; founders: string[]; priced_allowed: boolean; mandate: string; authority: string; vault: string;
  mandate_wasm: string; authority_wasm: string; vault_wasm: string; ready_at: Date | null;
}

const toGroup = (r: GroupRow): AssetGroup => ({
  groupId: r.group_id, chainGroupId: r.chain_group_id, mode: r.mode, interfaceVersion: r.interface_version, registryVersion: r.registry_version,
  usdc: r.usdc, xlm: r.xlm, founders: r.founders, pricedAllowed: r.priced_allowed,
  addresses: Object.fromEntries(ROLES.map((role) => [role, r[role]])) as Record<Role, string>,
  hashes: Object.fromEntries(ROLES.map((role) => [role, r[`${role}_wasm`]])) as Record<Role, string>,
  ready: r.ready_at !== null,
});

const SELECT = "SELECT a.*, g.chain_group_id FROM asset_groups a JOIN groups g ON g.id = a.group_id";

export async function findGroup(db: Queryable, groupId: string): Promise<AssetGroup | null> {
  const { rows } = await db.query<GroupRow>(`${SELECT} WHERE a.group_id = $1`, [groupId]);
  return rows[0] ? toGroup(rows[0]) : null;
}

export async function listReadyGroups(db: Queryable): Promise<AssetGroup[]> {
  return (await db.query<GroupRow>(`${SELECT} WHERE a.ready_at IS NOT NULL ORDER BY a.created_at`)).rows.map(toGroup);
}

/**
 * The address a group knows a member by: their own for this group where they set one (a plain key account), else their
 * usual account. Every read of "which address is this member" goes through this.
 */
export const MEMBER_ADDRESS = "COALESCE(m.member_address, u.smart_account)";

/** The group row, only for one of its active members. Anything else reads as a group that does not exist. */
export async function memberGroup(pool: Pool, userId: string, groupId: string): Promise<{ chainGroupId: string; account: string | null }> {
  const { rows } = await pool.query<{ chain_group_id: string; smart_account: string | null }>(
    `SELECT g.chain_group_id, ${MEMBER_ADDRESS} AS smart_account FROM groups g
       JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE' JOIN users u ON u.id = m.user_id
      WHERE g.id = $1`, [groupId, userId]);
  if (!rows[0]) throw new Refusal("GROUP_NOT_FOUND");
  return { chainGroupId: rows[0].chain_group_id, account: rows[0].smart_account };
}

/** A user's address in a group, whether they are still in it or not. */
export async function addressIn(db: Queryable, userId: string, groupId: string): Promise<string | null> {
  const { rows } = await db.query<{ smart_account: string | null }>(
    `SELECT ${MEMBER_ADDRESS} AS smart_account FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.group_id = $2 WHERE u.id = $1`, [userId, groupId]);
  return rows[0]?.smart_account ?? null;
}

/** Active chat members who have an account, by user ID and by account. */
export async function accountsOf(db: Queryable, groupId: string): Promise<{ userId: string; account: string | null; private: boolean }[]> {
  const { rows } = await db.query<{ user_id: string; account: string | null; private: boolean }>(
    `SELECT m.user_id, ${MEMBER_ADDRESS} AS account, m.member_address IS NOT NULL AS private
       FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 AND m.status = 'ACTIVE' ORDER BY m.user_id`,
    [groupId]);
  return rows.map((r) => ({ userId: r.user_id, account: r.account, private: r.private }));
}

/** Who holds an address, for showing a name beside what the chain lists. A group's own addresses name people there only. */
export async function usersByAccount(db: Queryable, groupId: string, accounts: readonly string[]): Promise<Map<string, string>> {
  const { rows } = await db.query<{ id: string; account: string }>(
    `SELECT id, smart_account AS account FROM users WHERE smart_account = ANY($2)
     UNION ALL SELECT user_id, member_address FROM memberships WHERE group_id = $1 AND member_address = ANY($2)`, [groupId, accounts]);
  return new Map(rows.map((r) => [r.account, r.id]));
}
