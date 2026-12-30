/**
 * What a member still has in goals that have not paid, wherever they are now: in the group, gone from it, or closing
 * their account. The ledger is asked; a goal it cannot be asked about is reported as not known, never as empty.
 */
import type { Pool } from "@sync-stellar/ledger";
import type { GoalChain } from "./chain.ts";
import { coinSymbol, type GoalCoin } from "./terms.ts";
import type { TermsDto } from "./service.ts";

export interface HeldGoal { id: string; groupId: string; title: string; asset: GoalCoin; atoms: string; checked: boolean }

export async function heldGoals(db: Pick<Pool, "query">, chain: GoalChain, userId: string): Promise<HeldGoal[]> {
  const { rows } = await db.query<{ id: string; group_id: string; title: string; terms: TermsDto; member_ids: Record<string, string>; givers: Record<string, string> }>(
    `SELECT g.id, g.group_id, g.title, g.terms, g.member_ids, g.givers FROM goals g
      WHERE g.state IN ('PREPARED','OPEN','CANCELLED') AND EXISTS (SELECT 1 FROM jsonb_each_text(g.member_ids) m WHERE m.value = $1)
      ORDER BY g.created_at, g.id`, [userId]);
  const found: HeldGoal[] = [];
  // One at a time: a closing asks this inside its own transaction, and a member is in few goals.
  for (const goal of rows) {
    const address = Object.entries(goal.member_ids).find(([, id]) => id === userId)![0];
    const item = { id: goal.id, groupId: goal.group_id, title: goal.title, asset: coinSymbol(goal.terms.token)! };
    try {
      const on = await chain.goal(goal.id);
      // Not made yet, or paid: the contract keeps the record of who gave after it has paid, and none of it is theirs.
      if (!on || on.state === "PAID") continue;
      const atoms = await chain.given(goal.id, address);
      if (atoms > 0n) found.push({ ...item, atoms: String(atoms), checked: true });
    } catch {
      found.push({ ...item, atoms: goal.givers[address] ?? "0", checked: false });
    }
  }
  return found;
}

/** The contract's: how long a full goal is its payee's alone, after which its givers may take theirs back. */
const COMMIT_SECS = 7 * 86_400;

/**
 * A goal that may still pay a member. HELD: full and not paid, and nobody can take from it before `until`. FULL: full,
 * not paid, and that time is over. FILLING: still taking money.
 */
export interface PayingGoal { id: string; title: string; asset: GoalCoin; atoms: string; stage: "HELD" | "FULL" | "FILLING"; until: number | null }

/** The goals that would pay this person, as the ledger has them now. One that cannot be read throws. */
export async function goalsPaying(db: Pick<Pool, "query">, chain: GoalChain, userId: string, addresses: readonly string[]): Promise<PayingGoal[]> {
  const { rows } = await db.query<{ id: string; title: string; terms: TermsDto }>(
    `SELECT g.id, g.title, g.terms FROM goals g
      WHERE g.state IN ('PREPARED','OPEN') AND (g.payee_user = $1::uuid OR g.terms->>'payee' = ANY($2::text[])) ORDER BY g.created_at, g.id`,
    [userId, addresses]);
  const found: PayingGoal[] = [];
  for (const goal of rows) {
    const on = await chain.goal(goal.id);
    // Not made, paid or cancelled: nothing more comes from it.
    if (!on || on.state !== "OPEN") continue;
    const now = await chain.now();
    const item = { id: goal.id, title: goal.title, asset: coinSymbol(goal.terms.token)!, atoms: goal.terms.target };
    if (on.raised === BigInt(goal.terms.target)) {
      const until = Number(on.fullAt) + COMMIT_SECS;
      found.push({ ...item, stage: now <= until ? "HELD" : "FULL", until: now <= until ? until : null });
    } else if (now <= Number(goal.terms.deadline)) {
      found.push({ ...item, stage: "FILLING", until: null });
    }
  }
  return found;
}
