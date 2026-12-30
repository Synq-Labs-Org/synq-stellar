/**
 * What still ties a member to a group, for leaving and removal. Shares, waiting withdrawals and the rules in force are
 * read from the ledger; signatures and money on their way from our own records. Nothing is sent, signed or changed. What
 * cannot be read is refused, never taken to be empty.
 */
import type { PoolClient } from "pg";
import { addressIn } from "@sync-stellar/asset-groups";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import type { NamedIn, Removal, Standing, StillOpen } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { readActive } from "@sync-stellar/ledger";
import { readShares } from "../chain-reads.ts";

/** Both are given the transaction that holds the group's membership lock. */
export interface StandingPort {
  leaving(db: PoolClient, userId: string, groupId: string): Promise<Standing>;
  removing(db: PoolClient, actorId: string, groupId: string, targetId: string): Promise<Removal>;
}

interface Contracts {
  /** A vault has been recorded, whether or not it is ready to hold anything. */
  set: boolean;
  /** Null until the contracts can hold anything, and then nothing is read from them. */
  vault: string | null;
  mandate: string | null;
  founders: string[];
}

async function contractsOf(db: PoolClient, groupId: string): Promise<Contracts> {
  const { rows } = await db.query<{ vault: string | null; mandate: string | null; founders: string[] | null; set: boolean }>(
    `SELECT COALESCE(CASE WHEN a.ready_at IS NOT NULL THEN a.vault END, g.vault) AS vault,
            COALESCE(CASE WHEN a.ready_at IS NOT NULL THEN a.mandate END, g.mandate) AS mandate,
            COALESCE(a.founders, c.founders) AS founders,
            (g.vault IS NOT NULL OR a.group_id IS NOT NULL OR c.group_id IS NOT NULL) AS set
       FROM groups g LEFT JOIN group_contracts c ON c.group_id = g.id LEFT JOIN asset_groups a ON a.group_id = g.id
      WHERE g.id = $1`, [groupId]);
  const r = rows[0];
  return { set: r?.set ?? false, vault: r?.vault ?? null, mandate: r?.mandate ?? null, founders: r?.founders ?? [] };
}

/** Our own records of anything of theirs that could still change what they hold in this group. */
const IN_FLIGHT = `
  SELECT CASE WHEN o.kind IN ('DEPOSIT','REGISTER_INTENT') THEN 'DEPOSIT' ELSE 'SIGNATURE' END AS what
    FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
   WHERE o.user_id = $1::uuid AND o.group_id = $2::uuid AND o.kind <> 'WAKE_PAYMENT' AND e.state NOT IN ('CONFIRMED','RECONCILED','REJECTED','FAILED')
  UNION SELECT CASE WHEN p.kind = 'DEPOSIT' THEN 'DEPOSIT' ELSE 'SIGNATURE' END FROM private_operations p
   WHERE p.user_id = $1::uuid AND p.group_id = $2::uuid AND p.state = 'PENDING'
  UNION SELECT 'PAYMENT' FROM payment_intents p WHERE p.user_id = $1::uuid AND p.terms->'deposit'->>'groupId' = $2::text AND p.closed_at IS NULL
     AND (p.state IN ('SIGNED','SUBMITTED','UNKNOWN')
       OR EXISTS (SELECT 1 FROM payment_authorisations a WHERE a.intent_id = p.id AND a.signed_entries IS NOT NULL))
  -- A deposit from another chain or by transfer: what nothing was ever sent for stops counting once it has expired.
  UNION SELECT 'DEPOSIT' FROM deposit_intents d WHERE d.user_id = $1::uuid AND d.group_id = $2::uuid AND d.credit_tx IS NULL
     AND d.state <> 'CREDITED' AND NOT ('FAILED_PRE_BURN' = ANY(d.flags))
     AND (d.body->'progress'->>'recoverDueAt' IS NOT NULL OR (d.body->'progress'->>'recoveredTx' IS NULL AND (
          'UNKNOWN' = ANY(d.flags)
       OR (d.route = 'CCTP' AND (d.state NOT IN ('CREATED','READY') OR d.body->'progress'->>'sourceTx' IS NOT NULL
             OR d.body->'progress'->>'signedBurn' IS NOT NULL OR (d.body->'progress'->>'burnIssuedAt' IS NOT NULL AND d.expires_at > now())))
       OR (d.route = 'REFERENCED' AND (d.expires_at > now() OR d.state NOT IN ('CREATED','READY')))
       OR (d.route = 'NATIVE' AND d.state NOT IN ('CREATED','READY') AND d.expires_at > now()))))
  UNION SELECT 'WITHDRAWAL' FROM redemption_requests r WHERE r.group_id = $2::uuid AND r.member = $3 AND r.state = 'OPEN'`;

/** Without a ledger reader, a group that has a vault cannot be left: what it holds is unknown. */
export function standingPort(client: ChainClient | null): StandingPort {
  const ledger = async <T>(read: (c: ChainClient) => Promise<T>): Promise<T> => {
    if (!client) throw new Refusal("READ_UNAVAILABLE", { field: "group" });
    try {
      return await read(client);
    } catch {
      throw new Refusal("READ_UNAVAILABLE", { field: "group" });
    }
  };

  async function open(db: PoolClient, contracts: Contracts, userId: string, groupId: string, account: string | null): Promise<StillOpen[]> {
    const found = new Set<StillOpen>((await db.query<{ what: StillOpen }>(IN_FLIGHT, [userId, groupId, account])).rows.map((r) => r.what));
    const vault = contracts.vault;
    if (vault && account) {
      const [shares, locked] = await ledger((c) => Promise.all([readShares(c, vault, account), readShares(c, vault, account, "locked")]));
      if (shares > 0n) found.add("SHARES");
      if (locked > 0n) found.add("WITHDRAWAL");
    }
    return [...found].sort();
  }

  /** The members the rules in force name; null while there are no rules in force. */
  async function ruleMembers(contracts: Contracts): Promise<string[] | null> {
    const mandate = contracts.mandate;
    if (!contracts.vault || !mandate) return null;
    return (await ledger((c) => readActive(c, mandate)))?.params.members ?? null;
  }

  /** Before there are rules in force, the founders are who can make them, and the contracts want exactly those. */
  const named = (members: string[] | null, contracts: Contracts, account: string | null): NamedIn | null =>
    account !== null && (members ?? contracts.founders).includes(account) ? (members ? "IN_FORCE" : "FIRST") : null;

  return {
    async leaving(db, userId, groupId) {
      const [contracts, account] = [await contractsOf(db, groupId), await addressIn(db, userId, groupId)];
      return {
        open: await open(db, contracts, userId, groupId, account),
        namedInRules: named(await ruleMembers(contracts), contracts, account),
      };
    },

    async removing(db, actorId, groupId, targetId) {
      const contracts = await contractsOf(db, groupId);
      const account = await addressIn(db, targetId, groupId);
      const actor = await addressIn(db, actorId, groupId);
      const members = await ruleMembers(contracts);
      return {
        vault: contracts.set,
        actorInRules: actor !== null && (members?.includes(actor) ?? false),
        namedInRules: named(members, contracts, account),
        open: await open(db, contracts, targetId, groupId, account),
      };
    },
  };
}
