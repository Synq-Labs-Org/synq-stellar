/**
 * Goals as the app knows them: who is in one, what the ledger says it holds, and the calls a member may be asked to
 * sign. Nothing here signs or sends. Every prepared call is built from `expectedInvocation`, the same code the browser
 * checks it with, and the contract refuses what these reads miss.
 */
import { createHash } from "node:crypto";
import type { xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { withAdvisoryLockIfFree, type Pool } from "@sync-stellar/ledger";
import { USDC } from "@sync-stellar/registry";
import { scValOf, type GoalChain } from "./chain.ts";
import { heldGoals, type HeldGoal } from "./held.ts";
import {
  coinContract, coinSymbol, expectedInvocation, goalId, isAddress, newGoalProblems, noteHash, GOAL_COINS, MAX_MEMBERS, TESTNET_GOALS,
  type GoalAction, type GoalCoin, type Terms,
} from "./terms.ts";
import type { Invocation } from "./wire.ts";

export type GoalKind = "GOAL_CREATE" | "GOAL_GIVE" | "GOAL_GIVE_FROM_VAULT" | "GOAL_TAKE_BACK" | "GOAL_CANCEL";
/** Which calls stand for the same intention: while one of a kind has no answer, no other of that kind is made. */
export type GoalSlot = "create" | "in" | "out" | "cancel";
export const SLOT: Record<GoalKind, GoalSlot> = {
  GOAL_CREATE: "create", GOAL_GIVE: "in", GOAL_GIVE_FROM_VAULT: "in", GOAL_TAKE_BACK: "out", GOAL_CANCEL: "cancel",
};
export interface Unsettled { operationId: string; goalId: string; slot: GoalSlot }
export type GoalState = "PREPARED" | "OPEN" | "PAID" | "CANCELLED" | "DROPPED";
export type PayeeWarning = "CANNOT_RECEIVE" | "NO_SUCH_ADDRESS";

/** The terms as kept and sent: amounts and times as strings. */
export interface TermsDto {
  creator: string; members: string[]; token: string; payee: string; target: string; deadline: string; noteHash: string; salt: string;
}
export const termsToDto = (t: Terms): TermsDto => ({ ...t, members: [...t.members], target: String(t.target), deadline: String(t.deadline) });
export const termsFromDto = (t: TermsDto): Terms => ({ ...t, target: BigInt(t.target), deadline: BigInt(t.deadline) });

export interface PreparedGoal {
  kind: GoalKind;
  groupId: string;
  goalId: string;
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  sub: { contract: string; fn: string; args: xdr.ScVal[] }[];
  invocation: Invocation;
  summary: string;
  warnings: PayeeWarning[];
  terms: TermsDto;
}

export interface GoalRow {
  id: string; group_id: string; contract: string; creator_id: string; title: string; note: string; terms: TermsDto;
  member_ids: Record<string, string>; payee_user: string | null; state: GoalState; raised: string; full_at: string;
  givers: Record<string, string>; from_vault: boolean; declined: string[]; returned: Record<string, string>; synced_ledger: string; synced_at: Date | null; operation_id: string; created_at: Date;
}

export interface GoalView {
  id: string; groupId: string; contract: string; title: string; note: string; creatorId: string; asset: GoalCoin;
  terms: TermsDto;
  members: { address: string; personId: string | null }[];
  payeeId: string | null;
  state: "OPEN" | "PAID" | "CANCELLED";
  raisedAtoms: string;
  /** Unix seconds; "0" while the target is not reached. */
  fullAt: string;
  givers: { address: string; personId: string | null; atoms: string }[];
  /** The reader's own address if they are one of the goal's members, else null. */
  myAddress: string | null;
  /** False when the ledger could not be asked just now: the figures are the ones last seen. */
  current: boolean;
  fromVault: boolean;
  /** The transaction that created it: how its card is found in the chat. */
  createdTx: string | null;
  /** The payment to the payee, when Sync's worker sent it. */
  payment: { txHash: string; at: string } | null;
  /** What the reader has sent for this goal and the ledger has not answered: no second one is made meanwhile. */
  pending: Exclude<GoalSlot, "create">[];
  /** Members who said "not me". */
  declinedIds: string[];
  /** What went back to whom after it was missed or cancelled, as far as was seen. */
  returned: { address: string; personId: string | null; atoms: string }[];
  /** Who the money cannot reach just now: the payee of a full goal, givers of a closed one. */
  blocked: { payee: boolean; members: string[] };
  /** The member this pays has closed their account since: nothing more can be given to it. */
  payeeClosed?: boolean;
}

export interface NewGoalInput {
  title: string; note: string; asset: string; targetAtoms: string; deadline: number;
  payee: { type: "PERSON"; personId: string } | { type: "ADDRESS"; address: string };
  fromVault?: boolean | undefined;
}
export interface VaultGift { amountAtoms: string; sharesAtoms: string; minUsdcAtoms: string; minXlmAtoms: string }

export interface GoalsDeps {
  readonly pool: Pool;
  readonly chain: GoalChain;
  readonly contract?: string;
  /** The group's vault that can hand over a goal's coin (never a euro vault), its code already checked; null when it has none. */
  readonly groupVault: (groupId: string) => Promise<string | null>;
  /**
   * Contracts of ours that no group's rows name: the manifest's, the lending pools, the private pool. Coins sent
   * straight to one stay there for good, so none of them can be a payee.
   */
  readonly ourContracts?: () => readonly string[];
  /** Looks one send up by its hash and records what it finds. It never sends. */
  readonly settle?: (executionId: string) => Promise<unknown>;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{64}$/;
const sha = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const refuse = (field: string): never => { throw new Refusal("REQUEST_INVALID", { field }); };
/** At most `most` of these run at once; the rest wait their turn. */
function limiter(most: number) {
  let free = most;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (free > 0) free -= 1;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}
/** Reads of the ledger at once, across every request. */
const READS_AT_ONCE = 8;
/** How long a list trusts what it last read, unless one of the goal's own transactions has moved since. */
const FRESH_SECONDS = 5;
const UNRESOLVED = "'SIGNED_PERSISTED','SUBMITTED','UNKNOWN'";
const FINAL = ["CONFIRMED", "RECONCILED", "REJECTED", "FAILED"];
/** Past a transaction's time bound by this much, a ledger that has not taken it never will. */
const PAST_BOUND_SECONDS = 60;

/** Nothing about it can change any more: paid, or closed with nothing in it, as read after it closed. */
function finished(goal: GoalRow): boolean {
  if (goal.state === "PAID" || goal.state === "DROPPED") return true;
  if (goal.raised !== "0" || goal.synced_ledger === "0" || !goal.synced_at) return false;
  // Five minutes past, for the database's clock against the ledger's.
  return goal.state === "CANCELLED" || (goal.state === "OPEN" && goal.synced_at.getTime() / 1000 > Number(goal.terms.deadline) + 300);
}

const shown = (atoms: bigint): string => {
  const whole = atoms / 10_000_000n, part = String(atoms % 10_000_000n).padStart(7, "0").replace(/0+$/, "");
  return part ? `${whole}.${part}` : String(whole);
};

export function createGoals(deps: GoalsDeps) {
  const { pool, chain } = deps;
  const contract = deps.contract ?? TESTNET_GOALS.contract;

  async function row(id: string): Promise<GoalRow | null> {
    if (!HEX.test(id)) return null;
    return (await pool.query<GoalRow>("SELECT * FROM goals WHERE id = $1", [id])).rows[0] ?? null;
  }

  async function activeIn(userId: string, groupId: string): Promise<boolean> {
    if (!UUID.test(groupId)) return false;
    return ((await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId])).rowCount ?? 0) > 0;
  }

  /** The address this user is in the goal under, if any. */
  const addressOf = (goal: GoalRow, userId: string): string | null =>
    Object.entries(goal.member_ids).find(([, id]) => id === userId)?.[0] ?? null;

  const read = limiter(READS_AT_ONCE);

  /**
   * What this member has sent in one group that has no answer yet. Read from the database, so it holds after a reload,
   * on another device and after a restart. Each is looked up by its hash; it stops counting once it is settled or its
   * time bound has passed, so that it can no longer land.
   */
  async function unsettled(userId: string, groupId: string): Promise<Unsettled[]> {
    const { rows } = await pool.query<{ operation_id: string; goal_id: string; kind: GoalKind; id: string; state: string; signable: boolean; until: string | null }>(
      `SELECT o.operation_id, o.goal_id, o.kind, e.id, e.state, extract(epoch FROM e.valid_until)::bigint AS until,
              (p.approval->>'expiresAt')::timestamptz > now() - interval '2 minutes' AS signable
         FROM goal_operations o JOIN goals g ON g.id = o.goal_id JOIN operations p ON p.id = o.operation_id
         JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.operation_id
        WHERE o.user_id = $1 AND g.group_id = $2 AND NOT e.state = ANY($3)`, [userId, groupId, FINAL]);
    const found = await Promise.all(rows.map(async (r) => {
      // Never put into an envelope: once the approval is over, nothing of it can be sent.
      let open = r.signable;
      if (UNRESOLVED.includes(`'${r.state}'`)) {
        await deps.settle?.(r.id).catch(() => null);
        const state = (await pool.query<{ state: string }>("SELECT state FROM executions WHERE id = $1", [r.id])).rows[0]!.state;
        // A ledger that cannot be asked proves nothing, so it still counts.
        open = !FINAL.includes(state) && (await chain.now().then((at) => at <= Number(r.until) + PAST_BOUND_SECONDS, () => true));
      }
      return open ? { operationId: r.operation_id, goalId: r.goal_id, slot: SLOT[r.kind] } : null;
    }));
    return found.filter((f) => f !== null);
  }

  /** Refused while an earlier one of the same kind has no answer. A new goal has no id yet: its kind is the group's. */
  async function requireSettled(userId: string, groupId: string, slot: GoalSlot, goalId: string | null): Promise<void> {
    const open = await unsettled(userId, groupId);
    if (open.some((o) => o.slot === slot && (goalId === null || o.goalId === goalId))) refuse("StillChecking");
  }

  /**
   * Copies what the ledger says into the row. Never goes back to an older ledger, and never keeps a list of givers that
   * does not add up to what was raised. The move to PAID reads the givers once more (the contract keeps their records),
   * so whoever called `pay`, nobody is missing from it.
   */
  async function sync(goal: GoalRow): Promise<GoalRow> {
    if (goal.state === "DROPPED" || goal.state === "PAID") return goal;
    // Taken before reading: a transaction that lands meanwhile is newer than this.
    const at = (await pool.query<{ at: string }>("SELECT clock_timestamp()::text AS at")).rows[0]!.at;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await read(() => chain.goal(goal.id));
      if (!found) {
        await pool.query("UPDATE goals SET synced_at = $2 WHERE id = $1", [goal.id, at]);
        return goal;
      }
      // The goal and each record are separate reads, so money may have moved between them.
      const amounts = await Promise.all(goal.terms.members.map((m) => read(() => chain.given(goal.id, m))));
      if (found.state !== "PAID" && amounts.reduce((sum, n) => sum + n, 0n) !== found.raised) continue;
      const givers: Record<string, string> = {};
      goal.terms.members.forEach((m, i) => { if (amounts[i]! > 0n) givers[m] = String(amounts[i]); });
      // What a closed goal no longer holds of someone's has gone back to them.
      const closed = found.state === "CANCELLED"
        || (found.state === "OPEN" && found.raised < BigInt(goal.terms.target) && (await chain.now()) > Number(goal.terms.deadline));
      const returned: Record<string, string> = {};
      if (closed) {
        goal.terms.members.forEach((m, i) => { if (amounts[i] === 0n && goal.givers[m]) returned[m] = goal.givers[m]; });
      }
      const { rows } = await pool.query<GoalRow>(
        `UPDATE goals SET returned = returned || $8::jsonb, state = $2, raised = $3, full_at = $4, givers = $5::jsonb, synced_ledger = $6, synced_at = $7, updated_at = now()
          WHERE id = $1 AND state <> 'PAID' AND synced_ledger <= $6 RETURNING *`,
        [goal.id, found.state, String(found.raised), String(found.fullAt), JSON.stringify(givers), found.ledger, at, JSON.stringify(returned)]);
      return rows[0] ?? (await row(goal.id))!;
    }
    return goal;
  }

  /** The goal as the ledger has it now, or else as last seen, said to be so. */
  const seen = (goal: GoalRow) => sync(goal).then((found) => ({ goal: found, current: true }), () => ({ goal, current: false }));

  /** The goal, only for someone in its group, its creator, or one whose money is in it. Else it does not exist. */
  async function visible(userId: string, id: string): Promise<GoalRow> {
    const found = await row(id);
    const none = () => new Refusal("RESOURCE_NOT_FOUND");
    if (!found || found.state === "DROPPED") throw none();
    if (await activeIn(userId, found.group_id)) return found;
    const mine = addressOf(found, userId);
    if (found.creator_id === userId || (mine && (found.givers[mine] || (await read(() => chain.given(found.id, mine))) > 0n))) return found;
    throw none();
  }

  /** The confirmed transaction behind an action key pattern, if there is one. */
  async function confirmed(pattern: string): Promise<{ txHash: string; at: string } | null> {
    const { rows } = await pool.query<{ tx_hash: string; updated_at: Date }>(
      "SELECT tx_hash, updated_at FROM executions WHERE action_key LIKE $1 AND state IN ('CONFIRMED','RECONCILED') AND tx_hash IS NOT NULL LIMIT 1", [pattern]);
    return rows[0] ? { txHash: rows[0].tx_hash, at: rows[0].updated_at.toISOString() } : null;
  }

  /** Asked only where money is waiting to move by itself: a full goal not paid, a closed one not emptied. */
  async function blocked(goal: GoalRow): Promise<GoalView["blocked"]> {
    const none = { payee: false, members: [] as string[] };
    const { token, payee, target, deadline } = goal.terms;
    const full = goal.state === "OPEN" && goal.raised === target;
    const closed = goal.state === "CANCELLED" || (goal.state === "OPEN" && !full && (await chain.now()) > Number(deadline));
    if (full) return { ...none, payee: !(await read(() => chain.canReceive(token, payee))) };
    if (!closed) return none;
    const holding = Object.keys(goal.givers);
    const can = await Promise.all(holding.map((m) => read(() => chain.canReceive(token, m))));
    return { ...none, members: holding.filter((_, i) => !can[i]) };
  }

  /** Money sent to a closed account would arrive where nobody looks any more. */
  const closedPayee = async (goal: GoalRow): Promise<boolean> =>
    !!goal.payee_user && (await pool.query("SELECT 1 FROM users WHERE id = $1 AND closed_at IS NOT NULL", [goal.payee_user])).rowCount! > 0;

  async function view(goal: GoalRow, userId: string, current: boolean, open?: Unsettled[]): Promise<GoalView> {
    const list = (from: Record<string, string>) =>
      goal.terms.members.filter((m) => from[m]).map((address) => ({ address, personId: goal.member_ids[address] ?? null, atoms: from[address]! }));
    return {
      current, id: goal.id, groupId: goal.group_id, contract: goal.contract, title: goal.title, note: goal.note, creatorId: goal.creator_id,
      asset: coinSymbol(goal.terms.token)!, terms: goal.terms,
      members: goal.terms.members.map((address) => ({ address, personId: goal.member_ids[address] ?? null })),
      payeeId: goal.payee_user, state: goal.state as GoalView["state"], raisedAtoms: goal.raised, fullAt: goal.full_at,
      givers: list(goal.givers), myAddress: addressOf(goal, userId), fromVault: goal.from_vault, declinedIds: goal.declined,
      returned: list(goal.returned),
      pending: (open ?? (await unsettled(userId, goal.group_id))).filter((o) => o.goalId === goal.id && o.slot !== "create").map((o) => o.slot as Exclude<GoalSlot, "create">),
      createdTx: (await confirmed(`sponsor:${goal.creator_id}:${goal.operation_id}`))?.txHash ?? null,
      payment: goal.state === "PAID" ? await confirmed(`goal:${goal.id}:pay:%`) : null,
      // Unknown is not "cannot": the screen then only says the money is still in the vault.
      blocked: await blocked(goal).catch(() => ({ payee: false, members: [] })),
      payeeClosed: goal.state === "OPEN" && await closedPayee(goal),
    };
  }

  /** Active members of the group with an account on the ledger. A private address is never put in a goal. */
  async function members(groupId: string): Promise<{ userId: string; account: string }[]> {
    const { rows } = await pool.query<{ user_id: string; account: string }>(
      `SELECT m.user_id, u.smart_account AS account FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.group_id = $1 AND m.status = 'ACTIVE' AND m.member_address IS NULL AND u.smart_account IS NOT NULL
        ORDER BY m.joined_at, m.user_id`, [groupId]);
    const there = await Promise.all(rows.map((r) => read(() => chain.contractExists(r.account))));
    return rows.flatMap((r, i) => there[i] ? [{ userId: r.user_id, account: r.account }] : []);
  }

  async function payee(userId: string, groupId: string, input: NewGoalInput["payee"]): Promise<{ address: string; userId: string | null }> {
    if (input.type === "ADDRESS") {
      return isAddress(input.address) ? { address: input.address, userId: null } : refuse("BadAddress");
    }
    // Someone of the group, under the address the group knows them by, or a contact of the person asking.
    const { rows } = await pool.query<{ account: string | null }>(
      `SELECT COALESCE(m.member_address, u.smart_account) AS account FROM users u
         LEFT JOIN memberships m ON m.user_id = u.id AND m.group_id = $2 AND m.status = 'ACTIVE'
        WHERE u.id = $3 AND (m.user_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, $3::uuid) AND c.b = greatest($1::uuid, $3::uuid)))`,
      [userId, groupId, input.personId]);
    if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
    return rows[0].account ? { address: rows[0].account, userId: input.personId } : refuse("PayeeHasNoAccount");
  }

  /**
   * Whether coins sent to this address would stay there for good. The asset vault "counts only money the vault moved
   * itself. A donation is never counted" and the donated tokens stay forever (docs/ASSET_VAULT.md), and nothing else
   * of ours hands out what was simply sent to it either.
   */
  async function swallows(address: string): Promise<boolean> {
    if (address === contract || address === USDC.issuer || GOAL_COINS.some((c) => c.contract === address)) return true;
    if (deps.ourContracts?.().includes(address)) return true;
    const { rows } = await pool.query(
      `SELECT 1 FROM (
          SELECT vault AS a FROM groups UNION ALL SELECT mandate FROM groups UNION ALL SELECT authority FROM groups
          UNION ALL SELECT vault FROM group_contracts UNION ALL SELECT mandate FROM group_contracts UNION ALL SELECT authority FROM group_contracts
          UNION ALL SELECT vault FROM asset_groups UNION ALL SELECT mandate FROM asset_groups UNION ALL SELECT authority FROM asset_groups
          UNION ALL SELECT venue FROM recurring_workers
          UNION ALL SELECT receiver FROM deposit_intents
          UNION ALL SELECT destination_address FROM bridge_arrivals WHERE destination_type = 'RECEIVER'
        ) ours WHERE a = $1 LIMIT 1`, [address]);
    return rows.length > 0;
  }

  async function warnings(token: string, address: string): Promise<PayeeWarning[]> {
    if (address.startsWith("C") && !(await chain.contractExists(address))) return ["NO_SUCH_ADDRESS"];
    return (await chain.canReceive(token, address)) ? [] : ["CANNOT_RECEIVE"];
  }

  function prepared(kind: GoalKind, goal: { group_id: string; id: string; terms: TermsDto }, action: GoalAction, summary: string, warned: PayeeWarning[] = []): PreparedGoal {
    const invocation = expectedInvocation(action, contract);
    return {
      kind, groupId: goal.group_id, goalId: goal.id, contract, fn: action.fn,
      args: invocation.args.map(scValOf),
      sub: invocation.subInvocations.map((s) => ({ contract: s.contract, fn: s.function, args: s.args.map(scValOf) })),
      invocation, summary, warnings: warned, terms: goal.terms,
    };
  }

  /** A goal of a group the user is in now, and their address in it: what putting money in needs. */
  async function giving(userId: string, id: string) {
    const goal = await visible(userId, id);
    if (!(await activeIn(userId, goal.group_id))) throw new Refusal("RESOURCE_NOT_FOUND");
    const member = addressOf(goal, userId) ?? refuse("NotMember");
    // It would arrive in an account nobody looks at any more. What is already in the goal can be taken back.
    if (await closedPayee(goal)) refuse("PayeeClosed");
    await chain.verifyCode();
    return { goal, member };
  }
  const amountOf = (atoms: string): bigint => {
    const n = BigInt(atoms);
    return n > 0n ? n : refuse("BadAmount");
  };

  return {
    contract,
    row,
    sync,
    verifyCode: () => chain.verifyCode(),
    now: () => chain.now(),

    unsettled,

    /** The reader's money in goals of groups they are no longer in: their way back to it. */
    async heldOutside(userId: string): Promise<HeldGoal[]> {
      const held = await heldGoals(pool, chain, userId);
      const inside = await Promise.all(held.map((g) => activeIn(userId, g.groupId)));
      return held.filter((_, i) => !inside[i]);
    },

    async list(userId: string, groupId: string): Promise<{ goals: GoalView[]; creating: boolean }> {
      if (!(await activeIn(userId, groupId))) throw new Refusal("GROUP_NOT_FOUND");
      // First, so that what has landed is in the figures read below.
      const open = await unsettled(userId, groupId);
      // Read just now, and none of its own transactions has moved since or is still unanswered: a member's own
      // confirmed action shows at once.
      const { rows } = await pool.query<GoalRow & { fresh: boolean | null }>(
        `SELECT g.*, (g.synced_at > now() - make_interval(secs => $2) AND NOT EXISTS (
              SELECT 1 FROM executions e WHERE (e.action_key IN (
                  SELECT 'sponsor:' || o.user_id || ':' || o.operation_id FROM goal_operations o WHERE o.goal_id = g.id)
                OR e.action_key LIKE 'goal:' || g.id || ':%') AND (e.updated_at >= g.synced_at OR e.state IN (${UNRESOLVED})))) AS fresh
           FROM goals g WHERE g.group_id = $1 AND g.state <> 'DROPPED' ORDER BY g.created_at DESC LIMIT 50`, [groupId, FRESH_SECONDS]);
      // One goal the ledger cannot be asked about just now is shown as last seen, not left out.
      const synced = await Promise.all(rows.map(async (r) => r.fresh || finished(r) ? { goal: r, current: true } : seen(r)));
      const goals = await Promise.all(synced.filter(({ goal }) => goal.state !== "PREPARED").map(({ goal, current }) => view(goal, userId, current, open)));
      return { goals, creating: open.some((o) => o.slot === "create") };
    },

    async detail(userId: string, id: string): Promise<GoalView> {
      const found = await visible(userId, id);
      const open = await unsettled(userId, found.group_id);
      const { goal, current } = await seen(found);
      if (goal.state === "PREPARED") throw new Refusal("RESOURCE_NOT_FOUND");
      return view(goal, userId, current, open);
    },

    /** "Not me": said by a member of the goal about a question they were asked. */
    async decline(userId: string, id: string): Promise<GoalView> {
      const goal = await visible(userId, id);
      if (!(await activeIn(userId, goal.group_id))) throw new Refusal("RESOURCE_NOT_FOUND");
      if (!addressOf(goal, userId)) refuse("NotMember");
      await pool.query("UPDATE goals SET declined = declined || $2::jsonb, updated_at = now() WHERE id = $1 AND NOT declined ? $3",
        [goal.id, JSON.stringify([userId]), userId]);
      const { goal: found, current } = await seen((await row(goal.id))!);
      return view(found, userId, current);
    },

    /** Keeps the goal's title and members and prepares `create`. The same key prepares the same goal again. */
    async create(userId: string, groupId: string, key: string, input: NewGoalInput): Promise<PreparedGoal> {
      if (!(await activeIn(userId, groupId))) throw new Refusal("GROUP_NOT_FOUND");
      await requireSettled(userId, groupId, "create", null);
      await chain.verifyCode();
      const title = input.title.trim(), note = input.note.trim();
      // A euro group has no goals, also before it is set up and whatever a screen offers.
      if ((await pool.query(
        `SELECT 1 FROM groups g LEFT JOIN asset_groups a ON a.group_id = g.id WHERE g.id = $1 AND COALESCE(a.mode, g.intended_holds) = 'EURC_ONLY'`, [groupId])).rowCount) refuse("EuroGroup");
      const all = await members(groupId);
      const creator = all.find((m) => m.userId === userId)?.account ?? refuse("MemberAccountMissing");
      if (all.length > MAX_MEMBERS) refuse("TooManyMembers");
      const to = await payee(userId, groupId, input.payee);
      const token = coinContract(input.asset) ?? refuse("Coin");
      if (input.fromVault && !(await deps.groupVault(groupId))) refuse("NoVault");
      const target = BigInt(input.targetAtoms);
      const [problem] = newGoalProblems({ title, note, asset: input.asset, target, deadline: input.deadline, payee: to.address, members: all.length }, await chain.now());
      if (problem) refuse(problem);
      if (await swallows(to.address)) refuse("BadPayee");
      const terms: Terms = {
        creator, members: all.map((m) => m.account), token, payee: to.address, target, deadline: BigInt(input.deadline),
        noteHash: await noteHash(title, note), salt: sha("goal", userId, groupId, key),
      };
      const id = await goalId(contract, terms);
      const dto = termsToDto(terms);
      const action: GoalAction = { fn: "create", terms };
      const summary = `Start the goal "${title}": ${shown(target)} ${input.asset}.`;
      return prepared("GOAL_CREATE", { group_id: groupId, id, terms: dto }, action, summary, await warnings(token, to.address));
    },

    /** The row of a goal about to be signed for: written with its operation. */
    async keep(userId: string, operationId: string, p: PreparedGoal, input: NewGoalInput): Promise<void> {
      const { rows } = await pool.query<{ id: string; smart_account: string }>(
        "SELECT id, smart_account FROM users WHERE smart_account = ANY($1)", [p.terms.members]);
      const payeeUser = input.payee.type === "PERSON" ? input.payee.personId : null;
      await pool.query(
        `INSERT INTO goals (id, group_id, contract, creator_id, title, note, terms, member_ids, payee_user, state, operation_id, from_vault)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PREPARED', $10, $11)
         ON CONFLICT (id) DO UPDATE SET operation_id = EXCLUDED.operation_id, updated_at = now(),
                state = CASE WHEN goals.state = 'DROPPED' THEN 'PREPARED' ELSE goals.state END`,
        [p.goalId, p.groupId, p.contract, userId, input.title.trim(), input.note.trim(), JSON.stringify(p.terms),
          JSON.stringify(Object.fromEntries(rows.map((r) => [r.smart_account, r.id]))), payeeUser, operationId, input.fromVault ?? false]);
    },

    async give(userId: string, id: string, amountAtoms: string): Promise<PreparedGoal> {
      const { goal, member } = await giving(userId, id);
      await requireSettled(userId, goal.group_id, "in", goal.id);
      const amount = amountOf(amountAtoms);
      return prepared("GOAL_GIVE", goal, { fn: "give", member, id: goal.id, token: goal.terms.token, amount },
        `Put ${shown(amount)} ${coinSymbol(goal.terms.token)} into "${goal.title}".`);
    },

    /** Takes the member's own shares out of the group's vault and puts the amount into the goal, in one signature. */
    async giveFromVault(userId: string, id: string, key: string, gift: VaultGift): Promise<PreparedGoal> {
      const { goal, member } = await giving(userId, id);
      await requireSettled(userId, goal.group_id, "in", goal.id);
      const amount = amountOf(gift.amountAtoms), shares = amountOf(gift.sharesAtoms);
      const minUsdc = BigInt(gift.minUsdcAtoms), minXlm = BigInt(gift.minXlmAtoms);
      const symbol = coinSymbol(goal.terms.token)!;
      // The vault must hand over at least what the goal takes, so that none of it comes from the wallet unasked.
      if ((symbol === "USDC" ? minUsdc : symbol === "XLM" ? minXlm : 0n) < amount) refuse("MinimumTooLow");
      const vault = (await deps.groupVault(goal.group_id)) ?? refuse("NoVault");
      return prepared("GOAL_GIVE_FROM_VAULT", goal, {
        fn: "give_from_vault", member, id: goal.id, token: goal.terms.token, amount, vault, shares, minUsdc, minXlm, opId: sha("gift", userId, goal.id, key),
      }, `Take your share out of the vault and put ${shown(amount)} ${symbol} of it into "${goal.title}".`);
    },

    /** Open to anyone whose money is in it, in the group or not. */
    async takeBack(userId: string, id: string, amountAtoms: string): Promise<PreparedGoal> {
      const goal = await visible(userId, id);
      const member = addressOf(goal, userId) ?? refuse("NotMember");
      await requireSettled(userId, goal.group_id, "out", goal.id);
      const amount = amountOf(amountAtoms);
      return prepared("GOAL_TAKE_BACK", goal, { fn: "take_back", member, id: goal.id, amount },
        `Take ${shown(amount)} ${coinSymbol(goal.terms.token)} back from "${goal.title}".`);
    },

    async cancel(userId: string, id: string): Promise<PreparedGoal> {
      const goal = await visible(userId, id);
      if (goal.creator_id !== userId) refuse("NotCreator");
      await requireSettled(userId, goal.group_id, "cancel", goal.id);
      return prepared("GOAL_CANCEL", goal, { fn: "cancel", id: goal.id }, `Cancel "${goal.title}". Everyone gets their own back.`);
    },

    async record(userId: string, operationId: string, p: PreparedGoal): Promise<void> {
      await pool.query("INSERT INTO goal_operations (operation_id, goal_id, user_id, kind) VALUES ($1, $2, $3, $4)",
        [operationId, p.goalId, userId, p.kind]);
    },

    /** The goal operation behind an ID, if it is one of this user's. */
    async operationOf(userId: string, operationId: string): Promise<{ goalId: string; kind: GoalKind } | null> {
      if (!UUID.test(operationId)) return null;
      const { rows } = await pool.query<{ goal_id: string; kind: GoalKind }>(
        "SELECT goal_id, kind FROM goal_operations WHERE operation_id = $1 AND user_id = $2", [operationId, userId]);
      return rows[0] ? { goalId: rows[0].goal_id, kind: rows[0].kind } : null;
    },

    /**
     * The one send of a kind a member may have out at a time, whatever was prepared where. Held while it is sent; refused
     * while another has no answer, when this one was prepared again since, or when another landed after it was prepared
     * (the member has not seen that yet). An operation that already has a send of its own is left to the usual rules.
     */
    async sendOnce<T>(userId: string, operationId: string, send: () => Promise<T>): Promise<T> {
      const { rows } = await pool.query<{ goal_id: string; kind: GoalKind; group_id: string; sent: boolean }>(
        `SELECT o.goal_id, o.kind, g.group_id,
                EXISTS (SELECT 1 FROM executions e WHERE e.action_key = 'sponsor:' || o.user_id || ':' || o.operation_id) AS sent
           FROM goal_operations o JOIN goals g ON g.id = o.goal_id WHERE o.operation_id = $1 AND o.user_id = $2`, [operationId, userId]);
      const own = rows[0];
      if (!own || own.sent) return send();
      const slot = SLOT[own.kind];
      const goalId = slot === "create" ? null : own.goal_id;
      /** Prepared again since, or another of the kind landed since: the member has not seen that yet. */
      const current = async () => {
        const overtaken = await pool.query(
          `SELECT 1 FROM goal_operations o JOIN goals g ON g.id = o.goal_id
             JOIN goal_operations mine ON mine.operation_id = $1
             LEFT JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.operation_id
            WHERE o.user_id = $2 AND o.operation_id <> $1 AND o.kind = ANY($3) AND g.group_id = $4 AND ($5::text IS NULL OR o.goal_id = $5)
              AND (o.created_at > mine.created_at OR (e.state IN ('CONFIRMED','RECONCILED') AND e.updated_at >= mine.created_at)) LIMIT 1`,
          [operationId, userId, (Object.keys(SLOT) as GoalKind[]).filter((k) => SLOT[k] === slot), own.group_id, goalId]);
        if (overtaken.rowCount) refuse("Replaced");
      };
      // Before the lock too, so that an older one asked at the same moment does not stand in the newer one's way.
      await current();
      const locked = await withAdvisoryLockIfFree(pool, `sync-stellar:goal-send:${userId}:${slot}:${goalId ?? own.group_id}`, async () => {
        await requireSettled(userId, own.group_id, slot, goalId);
        await current();
        return send();
      });
      if (!locked.free) throw locked.reason === "HELD" ? new Refusal("REQUEST_INVALID", { field: "StillChecking" }) : new Refusal("RATE_LIMITED", { field: "PASSKEY_SERVER_BUSY" });
      return locked.value;
    },

    /**
     * Whether someone out of the chat may still sign a take back here: they are a member of a goal of this group that
     * has not paid. What is in it is deliberately not looked at, so that a stale or unreadable copy never keeps anybody
     * from their own money; the contract refuses a take back of more than they gave.
     */
    async mayTakeBack(userId: string, groupId: string): Promise<boolean> {
      if (!UUID.test(groupId)) return false;
      const { rows } = await pool.query(
        `SELECT 1 FROM goals g, jsonb_each_text(g.member_ids) m
          WHERE g.group_id = $1 AND m.value = $2 AND g.state IN ('PREPARED','OPEN','CANCELLED') LIMIT 1`, [groupId, userId]);
      return rows.length > 0;
    },
  };
}
export type Goals = ReturnType<typeof createGoals>;
