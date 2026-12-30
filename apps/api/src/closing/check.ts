/**
 * Everything that has to be finished before an account can close, read when it is asked for and again when it is done.
 * Balances and vault shares come from the ledger, the rest from our own records. What cannot be read is refused, never
 * taken to be empty. Nothing is sent, signed or changed.
 */
import type { PoolClient } from "pg";
import { readBalances, readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addressVal } from "@sync-stellar/ledger";
import { EURC, requireAsset, USDC, XLM } from "@sync-stellar/registry";
import type { CloseCheck, CloseItem, CloseLeftover } from "@sync-stellar/schemas";
import { readShares } from "../chain-reads.ts";
import { FEES } from "../payments/config.ts";
import { walletChain } from "../wallet-send/chain.ts";

/** At or below the least fee there is, sending it costs more than it is worth. */
const ASSETS = [
  { asset: "XLM", contract: () => requireAsset(XLM.id).contract, floor: FEES.xlm.floorAtoms },
  { asset: "USDC", contract: () => requireAsset(USDC.id).contract, floor: FEES.usdc.floorAtoms },
  // What a euro group paid back sits in the account and counts as money still there. The same dust floor as the dollar.
  { asset: "EURC", contract: () => EURC.contract, floor: FEES.usdc.floorAtoms },
] as const;

/** Every account address that is or was this person's here. Outside wallets are their own and stay theirs. */
async function addressesOf(db: PoolClient, userId: string): Promise<string[]> {
  const { rows } = await db.query<{ address: string }>(
    `SELECT smart_account AS address FROM users WHERE id = $1 AND smart_account IS NOT NULL
     UNION SELECT address FROM payment_new_accounts WHERE user_id = $1
     UNION SELECT address FROM wallet_bindings WHERE user_id = $1 AND kind = 'SYNC_ACCOUNT'
     UNION SELECT member_address FROM memberships WHERE user_id = $1 AND member_address IS NOT NULL
     ORDER BY address`, [userId]);
  return rows.map((r) => r.address);
}

const UNFINISHED = `
  SELECT 1 WHERE EXISTS (
    SELECT 1 FROM executions e WHERE e.state NOT IN ('CONFIRMED','RECONCILED','REJECTED','FAILED')
       AND (e.action_key LIKE 'sponsor:' || $1::text || ':%'
         OR e.action_key IN (SELECT 'activate:' || g.id::text FROM activation_grants g WHERE g.user_id = $1::uuid)))
  OR EXISTS (
    SELECT 1 FROM payment_intents p WHERE p.closed_at IS NULL
       AND (p.user_id = $1::uuid OR p.terms->'recipient'->>'address' = ANY($2::text[]))
       AND (p.state IN ('SIGNED','SUBMITTED','UNKNOWN')
         OR EXISTS (SELECT 1 FROM payment_authorisations a WHERE a.intent_id = p.id AND a.signed_entries IS NOT NULL)))
  OR EXISTS (SELECT 1 FROM private_operations o WHERE o.user_id = $1::uuid AND o.state = 'PENDING')
  OR EXISTS (
    SELECT 1 FROM wallet_sends w WHERE w.closed_at IS NULL AND w.state IN ('SIGNED','SUBMITTED','UNKNOWN')
       AND (w.user_id = $1::uuid OR w.person_id = $1::uuid OR w.destination = ANY($2::text[])))
  OR EXISTS (SELECT 1 FROM departures d WHERE d.user_id = $1::uuid AND d.state IN ('APPROVING','BURNING','BURNED','ATTESTED'))
  -- As for leaving a group: what nothing was ever sent for stops counting once it has expired.
  OR EXISTS (
    SELECT 1 FROM deposit_intents d WHERE d.user_id = $1::uuid AND d.credit_tx IS NULL
       AND d.state <> 'CREDITED' AND NOT ('FAILED_PRE_BURN' = ANY(d.flags))
       AND (d.body->'progress'->>'recoverDueAt' IS NOT NULL OR (d.body->'progress'->>'recoveredTx' IS NULL AND (
            'UNKNOWN' = ANY(d.flags)
         OR (d.route = 'CCTP' AND (d.state NOT IN ('CREATED','READY') OR d.body->'progress'->>'sourceTx' IS NOT NULL
               OR d.body->'progress'->>'signedBurn' IS NOT NULL OR (d.body->'progress'->>'burnIssuedAt' IS NOT NULL AND d.expires_at > now())))
         OR (d.route = 'REFERENCED' AND (d.expires_at > now() OR d.state NOT IN ('CREATED','READY')))
         OR (d.route = 'NATIVE' AND d.state NOT IN ('CREATED','READY') AND d.expires_at > now())))))
  OR EXISTS (SELECT 1 FROM redemption_requests r WHERE r.state = 'OPEN' AND r.member = ANY($2::text[]))
  OR EXISTS (SELECT 1 FROM asset_withdrawals a WHERE a.state = 'OPEN' AND (a.user_id = $1::uuid OR a.member = ANY($2::text[])))
  -- From another chain: a burn that was proven and has not landed, a hash named in the last week and not found yet, one
  -- that landed at a receiver and was neither credited nor taken back, or burn data given out in the last week for which
  -- no hash was named that may be the right one.
  OR EXISTS (
    SELECT 1 FROM bridge_arrivals b WHERE (b.user_id = $1::uuid OR b.payee = ANY($2::text[]) OR b.destination_address = ANY($2::text[]))
       AND (EXISTS (SELECT 1 FROM bridge_sources s WHERE s.arrival_id = b.id
                      AND (s.state IN ('SENT','CLAIMED') OR (s.state = 'SUBMITTED' AND s.updated_at > now() - interval '7 days'))
                      AND NOT EXISTS (SELECT 1 FROM bridge_credits c WHERE c.claim_id = b.claim_id))
         OR (b.destination_type = 'RECEIVER' AND EXISTS (SELECT 1 FROM bridge_sources s WHERE s.arrival_id = b.id AND s.state = 'MINTED')
               AND NOT EXISTS (SELECT 1 FROM bridge_credits c WHERE c.claim_id = b.claim_id)
               AND NOT EXISTS (SELECT 1 FROM bridge_recoveries x WHERE x.arrival_id = b.id))
         OR (b.burn_issued_at > extract(epoch FROM now()) - 7 * 86400
               AND NOT EXISTS (SELECT 1 FROM bridge_sources s WHERE s.arrival_id = b.id AND s.state <> 'REJECTED'))))`;

const SOLE = `SELECT r.business_id FROM business_roles r WHERE r.user_id = $1::uuid AND r.role = 'OWNER'
  AND NOT EXISTS (SELECT 1 FROM business_roles o WHERE o.business_id = r.business_id AND o.role = 'OWNER' AND o.user_id <> r.user_id)`;

/** Drafts and void invoices stand in nobody's way. */
const INVOICES = `
  SELECT DISTINCT b.id, b.name FROM invoices i JOIN businesses b ON b.id = i.business_id
   WHERE (i.state = 'ISSUED' AND i.expires_at > now() AND (i.business_id IN (${SOLE}) OR i.recipient_address = ANY($2::text[])))
      OR (i.business_id IN (${SOLE}) AND EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.id AND p.exception IS NOT NULL AND p.resolution IS NULL))
      OR (i.state = 'ISSUED' AND i.expires_at > now() AND EXISTS (SELECT 1 FROM invoice_attempts a
            WHERE a.invoice_id = i.id AND a.payer = $1::uuid AND a.released_at IS NULL AND a.outcome IS NULL))`;

/** What they have in goals that have not paid, and the goals that would still pay them. */
export interface GoalMoney {
  held(db: PoolClient, userId: string): Promise<{ id: string; title: string; asset: string; atoms: string; checked: boolean }[]>;
  paying(db: PoolClient, userId: string, addresses: readonly string[]):
    Promise<{ id: string; title: string; asset: string; atoms: string; stage: "HELD" | "FULL" | "FILLING"; until: number | null }[]>;
}

export async function checkClosing(db: PoolClient, client: ChainClient | null, userId: string, goals?: GoalMoney): Promise<CloseCheck> {
  const ledger = async <T>(read: (c: ChainClient) => Promise<T>): Promise<T> => {
    if (!client) throw new Refusal("READ_UNAVAILABLE", { field: "account" });
    try {
      return await read(client);
    } catch {
      throw new Refusal("READ_UNAVAILABLE", { field: "account" });
    }
  };
  const open: CloseItem[] = [];
  const leftovers: CloseLeftover[] = [];
  const addresses = await addressesOf(db, userId);
  const forGroups = new Set((await db.query<{ member_address: string }>(
    "SELECT member_address FROM memberships WHERE user_id = $1 AND member_address IS NOT NULL", [userId])).rows.map((r) => r.member_address));

  for (const address of addresses) {
    // A key account made for one group. It may not be open yet, or be closed again, and it holds no Circle USDC line.
    if (forGroups.has(address)) {
      const atoms = await ledger(async (c) => (await walletChain(c).account(address))?.spendableXlm ?? 0n);
      if (atoms > FEES.xlm.floorAtoms) open.push({ what: "MONEY", asset: "XLM", amountAtoms: atoms.toString() });
      else if (atoms > 0n) leftovers.push({ asset: "XLM", address, amountAtoms: atoms.toString() });
      continue;
    }
    for (const { asset, contract, floor } of ASSETS) {
      const atoms = await ledger(async (c) => (await readBalances(c, [{ token: contract(), holder: address }]))[0]!.atoms);
      if (atoms === 0n) continue;
      if (atoms < 0n) throw new Refusal("READ_UNAVAILABLE", { field: "account" });
      const amountAtoms = atoms.toString();
      // Only what its issuer has frozen cannot be sent. Anything unread counts as money still there.
      const sendable = atoms > floor
        && await ledger(async (c) => (await readContract(c, contract(), "authorized", [addressVal(address)])).value) !== false;
      if (sendable) open.push({ what: "MONEY", asset, amountAtoms });
      else leftovers.push({ asset, address, amountAtoms });
    }
  }

  const groups = await db.query<{ id: string; name: string }>(
    `SELECT g.id, g.name FROM memberships m JOIN groups g ON g.id = m.group_id WHERE m.user_id = $1 AND m.status = 'ACTIVE' ORDER BY g.name, g.id`, [userId]);
  for (const g of groups.rows) open.push({ what: "GROUP", id: g.id, name: g.name.slice(0, 80) });

  // Every group money of theirs could ever have gone into, also those left long ago.
  const vaults = await db.query<{ id: string; name: string; vault: string }>(
    `WITH seen AS (
       SELECT group_id AS id FROM memberships WHERE user_id = $1::uuid
       UNION SELECT group_id FROM asset_withdrawals WHERE user_id = $1::uuid
       UNION SELECT group_id FROM deposit_intents WHERE user_id = $1::uuid
       UNION SELECT group_id FROM operations WHERE user_id = $1::uuid AND group_id IS NOT NULL)
     SELECT g.id, g.name, v.vault FROM seen JOIN groups g ON g.id = seen.id LEFT JOIN asset_groups a ON a.group_id = g.id
       CROSS JOIN LATERAL (SELECT g.vault UNION SELECT a.vault WHERE a.ready_at IS NOT NULL) AS v(vault)
      WHERE v.vault IS NOT NULL ORDER BY g.name, g.id`, [userId]);
  const held = new Set<string>();
  for (const { id, name, vault } of vaults.rows) {
    for (const address of addresses) {
      const [shares, locked] = await ledger((c) => Promise.all([readShares(c, vault, address), readShares(c, vault, address, "locked")]));
      if (shares > 0n || locked > 0n) held.add(id);
    }
    if (held.has(id) && !open.some((i) => i.what === "GROUP_MONEY" && i.id === id)) open.push({ what: "GROUP_MONEY", id, name: name.slice(0, 80) });
  }

  for (const goal of goals ? await goals.held(db, userId) : []) {
    if (!goal.checked || (goal.asset !== "USDC" && goal.asset !== "XLM")) throw new Refusal("READ_UNAVAILABLE", { field: "account" });
    open.push({ what: "GOAL_MONEY", id: goal.id, name: goal.title.slice(0, 80), asset: goal.asset, amountAtoms: goal.atoms });
  }

  // A full goal would pay an account nobody looks at, so it is waited for, but only while nobody can take it apart.
  const stopping: NonNullable<CloseCheck["stopping"]> = [];
  for (const goal of goals ? await ledger(() => goals.paying(db, userId, addresses)) : []) {
    const about = { id: goal.id, name: goal.title.slice(0, 80) };
    if (goal.stage !== "HELD") stopping.push({ ...about, full: goal.stage === "FULL" });
    else if (goal.asset !== "USDC" && goal.asset !== "XLM") throw new Refusal("READ_UNAVAILABLE", { field: "account" });
    else open.push({ what: "GOAL_PAYS_YOU", ...about, asset: goal.asset, amountAtoms: goal.atoms, until: new Date(goal.until! * 1000).toISOString() });
  }

  if ((await db.query(UNFINISHED, [userId, addresses])).rowCount) open.push({ what: "MOVING" });

  const requests = await db.query(
    `SELECT 1 FROM payment_requests WHERE $1::uuid IN (requester, payer) AND (state = 'paying' OR (state = 'open' AND expires_at > now())) LIMIT 1`, [userId]);
  // A private request still out, on either side, and a pay link's transaction that could still land.
  const bills = await db.query(
    `SELECT 1 FROM bill_parts p JOIN bill_splits s ON s.id = p.split_id
      WHERE $1::uuid IN (s.creator, p.debtor)
        AND ((p.sealed IS NOT NULL AND p.state IN ('open','paying','sent') AND p.expires_at > now())
          OR EXISTS (SELECT 1 FROM bill_attempts a WHERE a.part_id = p.id AND a.released_at IS NULL)) LIMIT 1`, [userId]);
  if (requests.rowCount || bills.rowCount) open.push({ what: "REQUEST" });

  const invoices = await db.query<{ id: string; name: string }>(`${INVOICES} ORDER BY b.name, b.id`, [userId, addresses]);
  for (const b of invoices.rows) open.push({ what: "INVOICE", id: b.id, name: b.name });

  const shared = await db.query<{ id: string; name: string }>(
    `SELECT b.id, b.name FROM businesses b WHERE b.id IN (${SOLE})
        AND EXISTS (SELECT 1 FROM business_roles o WHERE o.business_id = b.id AND o.user_id <> $1::uuid) ORDER BY b.name, b.id`, [userId]);
  for (const b of shared.rows) open.push({ what: "BUSINESS", id: b.id, name: b.name });

  return { open, leftovers, ...(stopping.length ? { stopping } : {}) };
}

/** Whether everything left behind was named when the closing was asked for, and is no more than it was then. */
export const accepted = (found: readonly CloseLeftover[], agreed: readonly CloseLeftover[]): boolean =>
  found.every((now) => agreed.some((then) => then.asset === now.asset && then.address === now.address && BigInt(now.amountAtoms) <= BigInt(then.amountAtoms)));
