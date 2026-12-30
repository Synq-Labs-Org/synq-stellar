/**
 * Money going into a group, and authority given over it, need the member's account to be theirs alone, by a read made
 * then: when the call is prepared and again before it is sent. Ways out are never checked: withdrawals and their
 * cancellation, pause, agent revocation, stopping a recurring buy, cancelling a deposit and every passkey change.
 *
 * A business is paid into a member's account, so that account is checked when it is chosen and when an invoice naming it
 * is signed. Voiding, reading, recording a payment, refunds and releasing a hold are never checked.
 */
import type { AccountBindings } from "@sync-stellar/identity";
import { recordedContracts, type Pool } from "@sync-stellar/ledger";
import { Refusal } from "@sync-stellar/domain";
import type { Invoices } from "@sync-stellar/invoices";
import type { AssetOperationKind, OperationKind } from "@sync-stellar/schemas";
import type { AssetGroupsPort } from "./asset-groups.ts";
import type { FundingPort, GroupPort, RecurringPort, SponsorPort } from "./ports.ts";
import type { WalletSendPort } from "./wallet-send/port.ts";

/** A kind that is not named here is checked. */
export const WAYS_OUT: ReadonlySet<string> = new Set<OperationKind | AssetOperationKind>([
  "PAUSE", "AGENT_REVOKE", "REDEEM_REQUEST", "REDEEM_CANCEL", "REDEEM_UNWIND", "REDEEM_IN_KIND", "CANCEL_INTENT",
  // Asset groups: freeing cash for one's own withdrawal, and paying a former holder's money to their own address.
  "ASSET_UNWIND", "ASSET_PAY_OUT",
  // A debt stands between a member and leaving in kind.
  "REPAY",
]);
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Only the caller's own row, while they are still in its group: anyone else is the port's to refuse, with nothing read. */
const OWN = (table: "operations" | "deposit_intents", column: string) =>
  `SELECT ${column} AS found FROM ${table} t JOIN memberships m ON m.group_id = t.group_id AND m.user_id = t.user_id AND m.status = 'ACTIVE'
    WHERE t.id::text = $1 AND t.user_id = $2`;

export function accountChecks(pool: Pool, bindings: AccountBindings) {
  const verified = async (userId: string): Promise<void> => { await bindings.requireVerified(userId); };

  /**
   * `planned` is the accounts already written down as founders; before that, every member with an account is one. A
   * founder known by a key account of their own has no usual account here to look at.
   */
  async function all(groupId: string, planned: readonly string[] | undefined): Promise<void> {
    const own = planned
      ? (await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND member_address = ANY($2::text[])", [groupId, planned])).rowCount! : 0;
    const { rows } = planned
      ? await pool.query<{ id: string }>("SELECT id FROM users WHERE smart_account = ANY($1::text[])", [planned])
      : await pool.query<{ id: string }>(
        `SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.group_id = $1 AND m.status = 'ACTIVE' AND m.member_address IS NULL AND u.smart_account IS NOT NULL`, [groupId]);
    if (planned && rows.length + own < planned.length) throw new Refusal("ACCOUNT_NOT_VERIFIED");
    for (const { id } of rows) await verified(id);
  }

  /** A member who pays from a wallet need not have an account here. One who has one is checked like any payer. */
  const ifAny = async (userId: string): Promise<void> => {
    if ((await pool.query("SELECT 1 FROM users WHERE id = $1 AND smart_account IS NOT NULL", [userId])).rowCount) await verified(userId);
  };

  /** Every account that is, or is about to be, one of the group's founders. */
  async function founders(groupId: string): Promise<void> {
    if (await recordedContracts(pool, groupId)) return;
    await all(groupId, (await pool.query<{ founders: string[] }>("SELECT founders FROM group_contracts WHERE group_id = $1", [groupId])).rows[0]?.founders);
  }

  /** The same for a group that holds USDC, XLM or both. Only for a member: anyone else is the port's to refuse. */
  async function assetFounders(userId: string, groupId: string): Promise<void> {
    const member = await pool.query("SELECT 1 FROM memberships WHERE group_id::text = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
    if (!member.rowCount) return;
    const group = (await pool.query<{ founders: string[]; ready: boolean }>(
      "SELECT founders, ready_at IS NOT NULL AS ready FROM asset_groups WHERE group_id = $1", [groupId])).rows[0];
    if (!group?.ready) await all(groupId, group?.founders);
  }

  return {
    walletSends: (port: WalletSendPort): WalletSendPort => ({
      ...port,
      async create(userId, key, input) {
        await ifAny(userId);
        return port.create(userId, key, input);
      },
      async submit(userId, id, input) {
        // Somebody else's is the port's to refuse, with nothing read or recorded.
        if ((await pool.query("SELECT 1 FROM wallet_sends WHERE id = $1 AND user_id = $2", [id, userId])).rowCount) await ifAny(userId);
        return port.submit(userId, id, input);
      },
    }),

    sponsor: (port: SponsorPort): SponsorPort => ({
      ...port,
      async prepare(userId, request, choice) {
        if (!WAYS_OUT.has(request.kind)) await verified(userId);
        return port.prepare(userId, request, choice);
      },
      async submit(userId, operationId, signature, sessionId) {
        // Before the approval is used up, so that a refusal or a failed read leaves it to be sent again.
        const own = UUID.test(operationId) ? (await pool.query<{ found: string }>(OWN("operations", "t.kind"), [operationId, userId])).rows[0] : undefined;
        if (own && !WAYS_OUT.has(own.found)) await verified(userId);
        return port.submit(userId, operationId, signature, sessionId);
      },
      async activate(userId, target, sessionId) {
        await verified(userId);
        return port.activate(userId, target, sessionId);
      },
    }),

    funding: (port: FundingPort): FundingPort => ({
      ...port,
      async createDepositIntent(userId, groupId, input, key) {
        await verified(userId);
        return port.createDepositIntent(userId, groupId, input, key);
      },
      async burnCalls(userId, intentId) {
        if ((await pool.query(OWN("deposit_intents", "1"), [intentId, userId])).rowCount) await verified(userId);
        return port.burnCalls(userId, intentId);
      },
    }),

    group: (port: GroupPort): GroupPort => ({
      ...port,
      async deploy(userId, groupId, sessionId) {
        await founders(groupId);
        return port.deploy(userId, groupId, sessionId);
      },
    }),

    /** Asset groups prepare and set up through their own port; sending and activating go through the sponsor's. */
    assetGroups: (port: AssetGroupsPort): AssetGroupsPort => ({
      ...port,
      async operation(userId, groupId, prepared, choice) {
        if (!WAYS_OUT.has(prepared.call.kind)) await verified(userId);
        return port.operation(userId, groupId, prepared, choice);
      },
      ...(port.service ? {
        service: {
          ...port.service,
          async create(userId, groupId, sessionId, input) {
            await assetFounders(userId, groupId);
            return port.service!.create(userId, groupId, sessionId, input);
          },
        },
      } : {}),
    }),

    invoices: (service: Invoices): Invoices => ({
      ...service,
      businesses: {
        ...service.businesses,
        async setReceiving(userId, sessionHash, businessId) {
          // Only for the wallet role with an account: anyone else is the service's to refuse, with nothing read.
          const own = await pool.query(
            `SELECT 1 FROM business_roles r JOIN users u ON u.id = r.user_id AND u.smart_account IS NOT NULL
              WHERE r.business_id::text = $1 AND r.user_id = $2 AND r.role = 'WALLET'`, [businessId, userId]);
          if (own.rowCount) await verified(userId);
          return service.businesses.setReceiving(userId, sessionHash, businessId);
        },
      },
      async issue(userId, invoiceId, input) {
        // The account that will be paid, which need not be the signer's. A repeat of an issue already made only reads.
        const { rows } = await pool.query<{ receiver: string; address: string }>(
          `SELECT b.receiving_by AS receiver, b.receiving_address AS address
             FROM invoices i JOIN businesses b ON b.id = i.business_id
             JOIN business_roles r ON r.business_id = b.id AND r.user_id = $2 AND r.role = 'BILLING'
            WHERE i.id::text = $1 AND i.state = 'DRAFT' AND b.receiving_by IS NOT NULL`, [invoiceId, userId]);
        const paid = rows[0];
        if (paid && await bindings.requireVerified(paid.receiver) !== paid.address) throw new Refusal("ACCOUNT_NOT_VERIFIED");
        return service.issue(userId, invoiceId, input);
      },
    }),

    // The address a pay link names is the one that will be paid.
    payee: (userId: string): Promise<void> => verified(userId),

    recurring: (port: RecurringPort): RecurringPort => ({
      ...port,
      async approve(userId, id, input) {
        const member = await pool.query(
          "SELECT 1 FROM recurring_buys b JOIN memberships m ON m.group_id = b.group_id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE b.id::text = $1", [id, userId]);
        if (member.rowCount) await verified(userId);
        return port.approve(userId, id, input);
      },
    }),
  };
}
