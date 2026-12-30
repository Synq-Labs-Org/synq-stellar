/**
 * The exit check: once a day for each group with an asset vault, and when a member asks, every holder's way out is
 * rehearsed (packages/exit-check) and the group is shown what came of it. Off unless `EXIT_CHECK=1`. It reads, it
 * simulates and it writes its own two tables. It holds no key, one rehearsal runs at a time, and it has its own database
 * connections, so that no withdrawal ever waits for it.
 */
import { accountsOf, findGroup, memberGroup, type AssetGroup } from "@sync-stellar/asset-groups";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { rehearseGroup, type GroupRehearsal, type RehearsalInput } from "@sync-stellar/exit-check";
import { listCredentials } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { EXIT_NOT_PROVEN, type ExitCheck } from "@sync-stellar/schemas";
import * as store from "./store.ts";

/** A result older than this says how things were, not how they are. */
export const OLD_AFTER_MS = 26 * 3600_000;

export interface ExitCheckPort {
  view(userId: string, groupId: string): Promise<ExitCheck>;
  ask(userId: string, groupId: string): Promise<ExitCheck>;
}

const empty = (status: ExitCheck["status"]): ExitCheck => ({ status, checking: false, canAskAt: null, result: null, notProven: [] });
/** What the server answers where nothing wires the check. The route has already refused anyone but a member. */
export const offExitCheck: ExitCheckPort = { view: async () => empty("OFF"), ask: async () => empty("OFF") };

export interface ExitCheckDeps {
  readonly enabled: boolean;
  /** For what a member reads. */
  readonly pool: Pool;
  /** For the rehearsals: a small pool of their own, so that they can never use up the connections of a withdrawal. */
  readonly work: Pool;
  readonly client: ChainClient;
  readonly webauthnVerifier: string;
  readonly payer: string | null;
  /** The private relayer's address, once there is one. It pays for a private member's way out. */
  readonly privatePayer?: () => string | null;
  readonly maxFeeStroops: bigint;
  readonly intervalMs?: number;
  readonly rehearse?: (input: RehearsalInput) => Promise<GroupRehearsal>;
  readonly log?: (line: string) => void;
}

const LOCK = "sync-stellar:exit-check";

export function createExitCheck(deps: ExitCheckDeps) {
  const { pool, work } = deps;
  const rehearse = deps.rehearse ?? rehearseGroup;
  const log = deps.log ?? (() => {});
  let stopped = false;
  /** Groups waiting or being rehearsed in this process. */
  const waiting = new Set<string>();
  let lane: Promise<void> = Promise.resolve();

  async function run(runId: string, group: AssetGroup): Promise<void> {
    const members = await Promise.all((await accountsOf(work, group.groupId)).map(async (m) => ({
      userId: m.userId, account: m.account,
      passkeys: m.account ? (await listCredentials(work, m.userId)).map((c) => ({ credentialId: c.credentialId, publicKey: c.publicKey })) : [],
    })));
    // Left members too: what they still hold is rehearsed the same way.
    const own = await work.query<{ member_address: string }>(
      "SELECT member_address FROM memberships WHERE group_id = $1 AND member_address IS NOT NULL", [group.groupId]);
    const found = await rehearse({
      client: deps.client, group, members, webauthnVerifier: deps.webauthnVerifier, payer: deps.payer, maxFeeStroops: deps.maxFeeStroops,
      privateAccounts: own.rows.map((r) => r.member_address), privatePayer: deps.privatePayer?.() ?? null,
      stopped: () => stopped,
    });
    // After a stop the database may be closing. The row stays unfinished, and the group is rehearsed again.
    if (!stopped) await store.finish(work, runId, group.groupId, found);
  }

  /** One at a time, however many groups ask. The line names no group and no person. */
  function enqueue(runId: string, group: AssetGroup): Promise<void> {
    waiting.add(group.groupId);
    lane = lane.then(async () => {
      if (!stopped) await run(runId, group);
    }).catch(() => log("exit-check: a rehearsal failed")).finally(() => { waiting.delete(group.groupId); });
    return lane;
  }

  async function view(userId: string, groupId: string): Promise<ExitCheck> {
    await memberGroup(pool, userId, groupId);
    if (!deps.enabled) return empty("OFF");
    const group = await findGroup(pool, groupId);
    if (!group?.ready) {
      const older = await pool.query("SELECT 1 FROM group_contracts WHERE group_id = $1 UNION ALL SELECT 1 FROM groups WHERE id = $1 AND vault IS NOT NULL", [groupId]);
      return empty(older.rowCount ? "OLDER_VAULT" : "NO_VAULT");
    }
    const [last, state, members] = await Promise.all([store.latest(pool, groupId), store.standing(pool, groupId), accountsOf(pool, groupId)]);
    const answer: ExitCheck = {
      status: "ON", checking: waiting.has(groupId) || state.unfinished, canAskAt: state.canAskAt?.toISOString() ?? null, result: null,
      notProven: [...EXIT_NOT_PROVEN],
    };
    if (!last) return answer;
    const byUser = new Map(last.rows.flatMap((r) => (r.user_id ? [[r.user_id, r] as const] : [])));
    const current = new Set(members.map((m) => m.userId));
    const mine = byUser.get(userId);
    answer.result = {
      checkedAt: last.run.startedAt.toISOString(), old: Date.now() - last.run.startedAt.getTime() > OLD_AFTER_MS, failed: last.run.failed,
      members: [
        ...members.map((m) => ({ userId: m.userId, me: m.userId === userId, state: byUser.get(m.userId)?.state ?? "NOT_CHECKED" as const })),
        ...last.rows.filter((r) => !r.user_id || !current.has(r.user_id)).map((r) => ({ userId: null, me: false, state: r.state })),
      ],
      // Only ever the reader's own row: nobody else's figures or reasons are read into the answer.
      mine: mine ? {
        state: mine.state, reasons: mine.reasons, why: mine.why,
        amounts: mine.usdc !== null && mine.xlm !== null ? { usdcAtoms: mine.usdc, xlmAtoms: mine.xlm } : null,
        sharesAtoms: mine.shares, lockedSharesAtoms: mine.locked, ledger: mine.ledger === null ? null : Number(mine.ledger), warnings: mine.warnings,
      } : {
        state: "NOT_CHECKED", reasons: [], why: last.run.failed ?? "NOT_YET", amounts: null, sharesAtoms: null, lockedSharesAtoms: null, ledger: null, warnings: [],
      },
    };
    return answer;
  }

  async function ask(userId: string, groupId: string): Promise<ExitCheck> {
    await memberGroup(pool, userId, groupId);
    const group = deps.enabled && !stopped ? await findGroup(pool, groupId) : null;
    if (group?.ready) {
      // Within five minutes of the last one its answer is shared and nothing is read again; one minute, if money has
      // gone into the group or out of it since it began.
      const runId = await store.claim(pool, groupId);
      if (runId) void enqueue(runId, group);
    }
    return view(userId, groupId);
  }

  /** The daily pass: at most one group each time, the most overdue, and in one copy of the API only. */
  async function tick(): Promise<void> {
    if (!deps.enabled || stopped || waiting.size) return;
    // The lock is let go before the rehearsal: the claim is what keeps a second copy off this group.
    let next: { runId: string; group: AssetGroup } | null = null;
    const lock = await work.connect();
    let broken = false;
    try {
      const { rows } = await lock.query<{ got: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [LOCK]);
      if (!rows[0]!.got) return;
      try {
        await store.forgetOld(work);
        const groupId = await store.due(work);
        const group = groupId ? await findGroup(work, groupId) : null;
        const runId = group ? await store.claim(work, group.groupId) : null;
        if (group && runId) next = { runId, group };
      } finally {
        await lock.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK]).catch(() => { broken = true; });
      }
    } finally {
      lock.release(broken);
    }
    if (next) await enqueue(next.runId, next.group);
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let passing: Promise<void> | undefined;
  return {
    view, ask, tick,
    /** Resolves when nothing is being rehearsed in this process. */
    idle: () => lane,
    start(): void {
      if (!deps.enabled) return;
      timer ??= setInterval(() => {
        passing ??= tick().catch(() => log("exit-check: a pass failed")).finally(() => { passing = undefined; });
      }, deps.intervalMs ?? 60_000);
    },
    /** Does not wait for the node: a rehearsal under way is left behind and written nowhere. */
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
    },
  };
}
export type ExitCheckService = ReturnType<typeof createExitCheck>;
