/** Vault view and redemption requests from confirmed contract state. A value that cannot be read is absent, never zero. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { listRedemptions } from "@sync-stellar/redemption";
import type { Redemption, TransactionState } from "@sync-stellar/schemas";
import { readShares, readValuation, type Valuation } from "../chain-reads.ts";
import type { VaultPort } from "../ports.ts";
import { transactionOf } from "./executions.ts";
import { inKind } from "./in-kind.ts";

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function vaultPort(deps: { pool: Pool; client: ChainClient; pins: WasmPins }): VaultPort {
  const { pool, client, pins } = deps;

  async function member(userId: string, groupId: string): Promise<string> {
    if (!UUID.test(groupId)) throw new Refusal("GROUP_NOT_FOUND");
    const { rows } = await pool.query<{ smart_account: string | null }>(
      "SELECT u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE'", [groupId, userId]);
    if (!rows[0]) throw new Refusal("GROUP_NOT_FOUND");
    if (!rows[0].smart_account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    return rows[0].smart_account;
  }

  /** The actor's own request that is still open, as the redemption worker last read it. */
  async function ownOpen(userId: string, groupId: string, requestId: string) {
    const account = await member(userId, groupId);
    const { vault } = await verifiedContracts(pool, client, pins, groupId);
    const found = /^[1-9][0-9]{0,18}$/.test(requestId)
      ? (await listRedemptions(pool, groupId)).find((r) => r.requestId === requestId && r.member === account) : undefined;
    if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
    if (found.state !== "OPEN") throw new Refusal("REQUEST_INVALID", { field: "state" });
    const secondsLeft = Number(found.deadline) - Math.floor(Date.now() / 1000);
    // Past its deadline a request needs nobody's signature: the worker releases it.
    if (secondsLeft < 60) throw new Refusal("REQUEST_INVALID", { field: "deadline" });
    return { account, vault, found, secondsLeft };
  }
  const arg = (name: string, type: "address" | "u64", value: string) => ({ name, type, value });
  const kind = inKind(client);

  return {
    async redemptions(userId, groupId) {
      const account = await member(userId, groupId);
      const { rows: people } = await pool.query<{ id: string; smart_account: string }>(
        "SELECT u.id, u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 AND u.smart_account IS NOT NULL", [groupId]);
      return (await listRedemptions(pool, groupId)).map((r) => ({
        requestId: r.requestId, memberId: people.find((p) => p.smart_account === r.member)?.id ?? null, mine: r.member === account,
        state: r.state, reason: r.reason as Redemption["reason"], estimatedAtoms: r.estimatedAtoms, setAsideAtoms: r.earmarkedAtoms,
        payoutAtoms: r.payoutAtoms, unwindFrom: r.unwindPool, txHash: r.closingTx, deadline: new Date(Number(r.deadline) * 1000).toISOString(), updatedAt: r.updatedAt.toISOString(),
      }));
    },

    async unwindRequest(userId, groupId, requestId) {
      const { account, vault, found, secondsLeft } = await ownOpen(userId, groupId, requestId);
      const sale = found.reason === "SALE_SIGNATURE_NEEDED";
      if ((!sale && found.reason !== "MEMBER_SIGNATURE_NEEDED") || !found.unwindPool) throw new Refusal("REQUEST_INVALID", { field: "reason" });
      const later = "\nNothing is sent now: the redemption worker uses this signature once, until the request's deadline";
      return {
        kind: "REDEEM_UNWIND", groupId, validForSeconds: secondsLeft, subject: requestId,
        invocation: {
          contract: vault, function: "unwind_for_exit", subInvocations: [],
          args: [arg("member", "address", account), arg("id", "u64", requestId), arg("pool", "address", found.unwindPool)],
        },
        summary: sale
          ? `Allow vault ${vault} to sell what it holds through venue ${found.unwindPool} for its asset, at the market price when it is sold, for what redemption request ${requestId} of ${account} still lacks plus the 0.1% exit buffer\nIt sells somewhat more to allow for a worse price, within the limit of the mandate; a price difference is shared by every member's share${later}`
          : `Allow vault ${vault} to withdraw from pool ${found.unwindPool} what redemption request ${requestId} of ${account} still lacks, plus the 0.1% exit buffer${later}`,
      };
    },

    async cancelRequest(userId, groupId, requestId) {
      const { account, vault } = await ownOpen(userId, groupId, requestId);
      return {
        kind: "REDEEM_CANCEL", groupId, subject: requestId,
        invocation: { contract: vault, function: "cancel_redeem", subInvocations: [], args: [arg("member", "address", account), arg("id", "u64", requestId)] },
        summary: `Cancel redemption request ${requestId} of ${account} from vault ${vault}\nThe shares are unlocked and nothing is paid`,
      };
    },

    async inKind(userId, groupId) {
      const account = await member(userId, groupId);
      const { vault } = await verifiedContracts(pool, client, pins, groupId);
      return kind.preview(vault, account);
    },

    async inKindRequest(userId, groupId, input) {
      const account = await member(userId, groupId);
      const { vault } = await verifiedContracts(pool, client, pins, groupId);
      return kind.request(groupId, vault, account, input);
    },

    async view(userId, groupId) {
      const account = await member(userId, groupId);
      const { vault } = await verifiedContracts(pool, client, pins, groupId);
      let value: Valuation | null = null;
      try {
        value = await readValuation(client, vault);
      } catch (error) {
        // Debt in another asset leaves NAV unpriced: the contract refuses the whole valuation.
        if (!(error instanceof Refusal)) throw error;
      }
      const [mine, locked] = await Promise.all([readShares(client, vault, account), readShares(client, vault, account, "locked")]);
      const { rows } = await pool.query<{ state: TransactionState; tx_hash: string | null; effect: Record<string, unknown> | null }>(
        "SELECT state, tx_hash, effect FROM executions WHERE group_id = $1 AND state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN') ORDER BY updated_at DESC LIMIT 20", [groupId]);
      return {
        groupId, quality: value ? "OK" : "INVALID", evidence: client.evidence,
        confirmed: value && {
          ledger: value.ledger, observedAt: new Date().toISOString(), navAtoms: value.nav.toString(), liquidAtoms: value.idle.toString(),
          reservedExitAtoms: value.reserved_exits.toString(), totalShares: value.total_shares.toString(),
          myShares: mine.toString(), myLockedShares: locked.toString(),
        },
        pending: rows.map((r) => transactionOf({ state: r.state, txHash: r.tx_hash, effect: r.effect })),
      };
    },

    // Membership alone: a member with no account yet may still see who holds what.
    async shares(userId, groupId) {
      const found = UUID.test(groupId)
        ? (await pool.query<{ id: string; smart_account: string | null }>(
          `SELECT u.id, u.smart_account FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.group_id = $1 AND m.status = 'ACTIVE' ORDER BY u.id`, [groupId])).rows
        : [];
      if (!found.some((r) => r.id === userId)) throw new Refusal("GROUP_NOT_FOUND");
      const { vault } = await verifiedContracts(pool, client, pins, groupId);
      const total = () => readValuation(client, vault).then((v) => v.total_shares, (error: unknown) => {
        if (!(error instanceof Refusal)) throw error;
        return null;
      });
      const before = await total();
      const members = await Promise.all(found.map(async (r) => ({
        userId: r.id, shares: r.smart_account ? (await readShares(client, vault, r.smart_account)).toString() : "0",
      })));
      const after = await total();
      return { groupId, evidence: client.evidence, totalShares: before !== null && before === after ? after.toString() : null, members };
    },

    async repayRequest(userId, groupId, input) {
      const account = await member(userId, groupId);
      const { vault, asset, founders } = await verifiedContracts(pool, client, pins, groupId);
      // Debt exists only in a vault one member founded, and only that member repays it here.
      if (founders.length !== 1 || founders[0] !== account) throw new Refusal("REQUEST_INVALID", { field: "debt" });
      if (BigInt(input.amountAtoms) === 0n) throw new Refusal("ZERO_AMOUNT");
      const arg = (name: string, type: "address" | "i128" | "bool", value: string) => ({ name, type, value });
      return {
        kind: "REPAY", groupId,
        invocation: {
          contract: vault, function: "repay_debt",
          args: [arg("member", "address", account), arg("pool", "address", input.pool), arg("asset", "address", asset),
            arg("amount", "i128", input.amountAtoms), arg("from_wallet", "bool", String(input.fromWallet))],
          subInvocations: input.fromWallet
            ? [{ contract: asset, function: "transfer", args: [arg("from", "address", account), arg("to", "address", vault), arg("amount", "i128", input.amountAtoms)] }]
            : [],
        },
        summary: `Repay ${input.amountAtoms} atoms of ${asset} borrowed from pool ${input.pool} by vault ${vault}\nPaid from ${input.fromWallet ? account : "the vault's cash"}`,
      };
    },

    async redeemRequest(userId, groupId, input) {
      const account = await member(userId, groupId);
      const { vault } = await verifiedContracts(pool, client, pins, groupId);
      const shares = BigInt(input.shares);
      if (shares === 0n) throw new Refusal("ZERO_AMOUNT");
      if (shares > (await readShares(client, vault, account)) - (await readShares(client, vault, account, "locked"))) throw new Refusal("INSUFFICIENT_SHARES");
      const latest = await (await client.rpc()).getLatestLedger();
      const deadline = (BigInt(latest.closeTime) + BigInt(input.deadlineSeconds)).toString();
      return {
        kind: "REDEEM_REQUEST", groupId,
        invocation: {
          contract: vault, function: "request_redeem", subInvocations: [],
          args: [
            { name: "member", type: "address", value: account }, { name: "shares", type: "i128", value: input.shares },
            { name: "min_out", type: "i128", value: input.minOutAtoms }, { name: "deadline", type: "u64", value: deadline },
          ],
        },
        summary: `Lock ${input.shares} shares of ${account} for redemption from vault ${vault}\nPayout at least ${input.minOutAtoms} atoms, or the request stays pending\nDeadline ${deadline} (Unix seconds)`,
      };
    },
  };
}
