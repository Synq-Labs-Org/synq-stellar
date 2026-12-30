/**
 * Business profiles and roles. A role is a permission in this application only: it never gives anyone a key, and money
 * is held by whoever controls the receiving address. Every action reads the role again from the database.
 */
import { randomUUID } from "node:crypto";
import { areContacts, notFound, requireId, requireUser } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { spendStepUp, stepTarget } from "@sync-stellar/identity";
import { withTransaction } from "@sync-stellar/ledger";
import { businessReceivingStepTarget, businessRolesStepTarget } from "@sync-stellar/schemas";
import type { Pool, PoolClient } from "pg";
import type { ReceivingPort } from "./ports.ts";
import { ROLES, type BusinessDto, type Role } from "./wire.ts";

export const BUSINESSES_PER_USER = 5;

export type Db = Pick<Pool | PoolClient, "query">;
export interface BusinessRow {
  id: string; name: string; created_by: string; client_key: string; receiving_kind: "CLASSIC_G" | "CONTRACT_C" | null;
  receiving_address: string | null; receiving_binding: number | null; receiving_by: string | null; created_at: Date;
}
export const receivingOf = (b: BusinessRow) =>
  b.receiving_address ? { kind: b.receiving_kind!, address: b.receiving_address, bindingVersion: b.receiving_binding! } : null;

export async function rolesOf(db: Db, userId: string, businessId: string): Promise<Role[]> {
  const { rows } = await db.query<{ role: Role }>("SELECT role FROM business_roles WHERE business_id = $1 AND user_id = $2", [businessId, userId]);
  return ROLES.filter((r) => rows.some((row) => row.role === r));
}
/** Without any role the business does not exist for the caller. With one but not one of `allowed`, it is refused. */
export async function requireRole(db: Db, userId: string, businessId: string, allowed: readonly Role[] = ROLES): Promise<Role[]> {
  requireUser(userId);
  const roles = await rolesOf(db, userId, requireId(businessId));
  if (!roles.length) throw notFound();
  if (!roles.some((r) => allowed.includes(r))) throw new Refusal("ROLE_REQUIRED", { role: allowed.join(" or ") });
  return roles;
}
export const audit = (db: Db, businessId: string, actor: string, action: string, subject: string | null = null, detail: Record<string, string> = {}) =>
  db.query("INSERT INTO business_audit (business_id, actor, action, subject, detail) VALUES ($1,$2,$3,$4,$5)",
    [businessId, actor, action, subject, JSON.stringify(detail)]);

/**
 * Reads the answer to a change already made. A failure here is marked with what was made, so that the request's key is
 * kept and a repeat of it reads that again, not makes the change again.
 */
export async function committed<T>(made: { businessId: string } | { invoiceId: string }, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (typeof error === "object" && error) Object.assign(error, { made });
    throw error;
  }
}

/** The business row, locked: every change to a business or to its invoices is ordered by it. */
export async function lockBusiness(client: PoolClient, businessId: string): Promise<BusinessRow> {
  const { rows } = await client.query<BusinessRow>("SELECT * FROM businesses WHERE id = $1 FOR UPDATE", [businessId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

export function createBusinesses(deps: { pool: Pool; directory: ReceivingPort; writable: () => void }) {
  const { pool, directory, writable } = deps;

  async function view(userId: string, businessId: string): Promise<BusinessDto> {
    const roles = await requireRole(pool, userId, businessId);
    const b = (await pool.query<BusinessRow>("SELECT * FROM businesses WHERE id = $1", [businessId])).rows[0]!;
    const members = roles.includes("OWNER")
      ? (await pool.query<{ user_id: string; roles: Role[] }>(
        "SELECT user_id, array_agg(role ORDER BY role) AS roles FROM business_roles WHERE business_id = $1 GROUP BY user_id ORDER BY user_id", [b.id])).rows
      : [];
    return {
      id: b.id, name: b.name, roles, createdAt: b.created_at.toISOString(), receiving: receivingOf(b), verified: false,
      members: members.map((m) => ({ userId: m.user_id, roles: m.roles })),
    };
  }

  return {
    view,
    async create(userId: string, clientKey: string, input: { name: string }): Promise<BusinessDto> {
      writable();
      requireUser(userId);
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey)) throw new Refusal("IDEMPOTENCY_KEY_INVALID");
      const name = input.name.trim().normalize("NFC");
      if (!name || name.length > 80 || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new Refusal("REQUEST_INVALID", { field: "name" });
      const id = await withTransaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`business:${userId}`]);
        const old = (await client.query<BusinessRow>("SELECT * FROM businesses WHERE created_by = $1 AND client_key = $2", [userId, clientKey])).rows[0];
        if (old) {
          if (old.name !== name) throw new Refusal("IDEMPOTENCY_CONFLICT");
          return old.id;
        }
        const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM businesses WHERE created_by = $1", [userId]);
        if (count.rows[0]!.n >= BUSINESSES_PER_USER) throw new Refusal("BUSINESS_LIMIT");
        const next = randomUUID();
        await client.query("INSERT INTO businesses (id, name, created_by, client_key) VALUES ($1,$2,$3,$4)", [next, name, userId, clientKey]);
        await client.query("INSERT INTO business_roles (business_id, user_id, role) SELECT $1, $2, r FROM unnest($3::text[]) AS r",
          [next, userId, ["OWNER", "BILLING", "WALLET"]]);
        await audit(client, next, userId, "BUSINESS_CREATED", userId, { roles: "OWNER,BILLING,WALLET" });
        return next;
      });
      return committed({ businessId: id }, () => view(userId, id));
    },

    async list(userId: string): Promise<{ businesses: BusinessDto[] }> {
      const { rows } = await pool.query<{ business_id: string }>("SELECT DISTINCT business_id FROM business_roles WHERE user_id = $1", [requireUser(userId)]);
      const businesses = await Promise.all(rows.map((r) => view(userId, r.business_id)));
      return { businesses: businesses.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
    },

    /**
     * Owners only. A role goes to oneself or to a contact. There is always an owner. Whoever loses WALLET takes their
     * address with them: nothing more is paid to it for this business.
     */
    async setRoles(userId: string, sessionHash: string, businessId: string, input: { personId: string; roles: readonly Role[] }): Promise<BusinessDto> {
      const businessUuid = requireId(businessId);
      await requireRole(pool, userId, businessUuid, ["OWNER"]);
      const target = requireId(input.personId);
      const wanted = ROLES.filter((r) => input.roles.includes(r));
      const proofTarget = stepTarget("BUSINESS_ROLES", businessRolesStepTarget(businessUuid, target, wanted));
      await withTransaction(pool, async (client) => {
        const business = await lockBusiness(client, businessUuid);
        await requireRole(client, userId, business.id, ["OWNER"]);
        const proof = await spendStepUp(client, userId, sessionHash, "BUSINESS_ROLES", proofTarget);
        const before = await rolesOf(client, target, business.id);
        // A stranger, someone who blocked you and nobody read the same. Removing needs no contact.
        if (!before.length && wanted.length && target !== userId && !(await areContacts(client, userId, target))) throw new Refusal("CANNOT_GRANT");
        await client.query("DELETE FROM business_roles WHERE business_id = $1 AND user_id = $2", [business.id, target]);
        await client.query("INSERT INTO business_roles (business_id, user_id, role) SELECT $1, $2, r FROM unnest($3::text[]) AS r", [business.id, target, wanted]);
        if (!(await client.query("SELECT 1 FROM business_roles WHERE business_id = $1 AND role = 'OWNER' LIMIT 1", [business.id])).rowCount) {
          throw new Refusal("LAST_OWNER");
        }
        await audit(client, business.id, userId, "ROLES_SET", target, { from: before.join(","), to: wanted.join(","), proof });
        if (business.receiving_by === target && !wanted.includes("WALLET")) {
          await client.query("UPDATE businesses SET receiving_kind = NULL, receiving_address = NULL, receiving_binding = NULL, receiving_by = NULL WHERE id = $1", [business.id]);
          await audit(client, business.id, userId, "RECEIVING_CLEARED", target, { address: business.receiving_address!, proof });
        }
      });
      // The caller may have given up their own place.
      return committed({ businessId: businessUuid }, () => view(userId, businessUuid));
    },

    /** The wallet controller's own verified address, read by the server; no address is ever taken from a request. */
    async setReceiving(userId: string, sessionHash: string, businessId: string): Promise<BusinessDto> {
      writable();
      const businessUuid = requireId(businessId);
      await requireRole(pool, userId, businessUuid, ["WALLET"]);
      const receiving = await directory.receiving(userId);
      if (!receiving) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      const proofTarget = stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(businessUuid, receiving.kind, receiving.address));
      await withTransaction(pool, async (client) => {
        const business = await lockBusiness(client, businessUuid);
        await requireRole(client, userId, business.id, ["WALLET"]);
        const proof = await spendStepUp(client, userId, sessionHash, "BUSINESS_RECEIVING", proofTarget);
        await client.query("UPDATE businesses SET receiving_kind = $2, receiving_address = $3, receiving_binding = $4, receiving_by = $5 WHERE id = $1",
          [business.id, receiving.kind, receiving.address, receiving.bindingVersion, userId]);
        await audit(client, business.id, userId, "RECEIVING_SET", null, { from: business.receiving_address ?? "", to: receiving.address, proof });
      });
      return committed({ businessId: businessUuid }, () => view(userId, businessUuid));
    },

    async auditLog(userId: string, businessId: string) {
      await requireRole(pool, userId, businessId);
      const { rows } = await pool.query<{ action: string; actor: string; subject: string | null; detail: Record<string, string>; at: Date }>(
        "SELECT action, actor, subject, detail, at FROM business_audit WHERE business_id = $1 ORDER BY id DESC LIMIT 500", [businessId]);
      return { entries: rows.map((r) => ({ action: r.action, actorId: r.actor, subjectId: r.subject, detail: r.detail, at: r.at.toISOString() })) };
    },
  };
}
